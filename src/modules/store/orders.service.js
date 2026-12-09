// Orders paid online with Stripe Checkout.
//
// 1. quote()          prices a cart (and a coupon) without saving anything.
// 2. createCheckout() saves a pending order and opens a Stripe Checkout Session.
// 3. fulfilOrder()    runs once when Stripe confirms the payment: enrols the student in each
//                     course and records one payment per course, all in one transaction.
//                     It is called from the webhook and, as a backup, when the success page
//                     asks for the order (the session is then read from Stripe, never trusted
//                     from the browser). Repeated calls do nothing.
//
// createRetakeFeeCheckout() is the same flow for one retake fee of an assessment: the paid
// order records a retake-fee payment, which unlocks the student's next retake.
const env = require("../../config/env");
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { paginated } = require("../../lib/http");
const { AppError, conflict, notFound } = require("../../lib/errors");
const notify = require("../notifications/notify");
const { STATUS_SQL } = require("../enrolments/common");
const { purchasableCourses } = require("./catalog.service");
const { applyCoupon } = require("./coupons.service");
const { loadEligibility } = require("../assessments/common");
const { stripe } = require("./stripe");

const DAY_MS = 24 * 60 * 60 * 1000;
/** Labels the Checkout flow in the Stripe Dashboard. */
const INTEGRATION_IDENTIFIER = "3dgolf_course_checkout_qkzmrvta";
/** Who did it, in audit logs, for changes made by Stripe notifications. */
const SYSTEM = { id: null, role: "system" };
const FINAL = new Set(["paid", "refunded", "partially_refunded"]);

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

function toOrder(r, items = []) {
  return {
    id: r.id,
    number: r.number,
    status: r.status,
    currency: r.currency,
    subtotalMinor: Number(r.subtotal_minor),
    discountMinor: Number(r.discount_minor),
    taxMinor: Number(r.tax_minor),
    totalMinor: Number(r.total_minor) + Number(r.tax_minor),
    refundedMinor: Number(r.refunded_minor),
    couponCode: r.coupon_code,
    receiptUrl: r.stripe_receipt_url,
    paymentReference: r.stripe_payment_intent_id,
    failureReason: r.failure_reason,
    paidAt: r.paid_at,
    refundedAt: r.refunded_at,
    createdAt: r.created_at,
    student: r.email ? { id: r.user_id, email: r.email, firstName: r.first_name, lastName: r.last_name } : undefined,
    items: items.map((i) => ({
      purpose: i.purpose ?? "course",
      courseId: i.course_id,
      assessmentId: i.assessment_id ?? null,
      title: i.title,
      unitAmountMinor: Number(i.unit_amount_minor),
      discountMinor: Number(i.discount_minor),
      amountMinor: Number(i.amount_minor),
      enrolmentId: i.enrolment_id,
    })),
  };
}

const ORDER_SQL = `SELECT o.*, u.email, u.first_name, u.last_name FROM orders o JOIN users u ON u.id = o.user_id`;

async function loadOrder(db, where, values) {
  const order = (await db.query(`${ORDER_SQL} WHERE ${where}`, values)).rows[0];
  if (!order) return null;
  const items = (await db.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY title", [order.id])).rows;
  return { order, items };
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

const REASONS = {
  NOT_AVAILABLE: "This course is no longer available",
  NO_PRICE: "This course can't be bought in this currency",
  ALREADY_ENROLLED: "You already have access to this course",
};

/**
 * Prices a cart. Courses that can't be bought are listed in `unavailable` (not thrown), and a
 * coupon problem is returned as `couponError`, so the cart page can show both.
 * @param {{ userId: string, courseIds: string[], currency: string, couponCode?: string, language?: string }} p
 */
async function quote({ userId, courseIds, currency, couponCode, language }, db = { query }) {
  const ids = [...new Set(courseIds)];
  const courses = await purchasableCourses(ids, language);
  const active = new Set(
    (await db.query(
      `SELECT e.course_id FROM enrolments e WHERE e.user_id = $1 AND e.course_id = ANY($2) AND ${STATUS_SQL} = 'active'`,
      [userId, ids]
    )).rows.map((r) => r.course_id)
  );

  const items = [];
  const unavailable = [];
  for (const id of ids) {
    const course = courses.get(id);
    const price = course?.prices.find((p) => p.currency === currency);
    const reason = !course ? "NOT_AVAILABLE" : active.has(id) ? "ALREADY_ENROLLED" : !price ? "NO_PRICE" : null;
    if (reason) {
      unavailable.push({ courseId: id, title: course?.title ?? null, reason, message: REASONS[reason] });
    } else {
      items.push({ courseId: id, slug: course.slug, title: course.title, coverImage: course.coverImage, unitAmountMinor: price.amountMinor, discountMinor: 0 });
    }
  }

  let coupon = null;
  let couponError = null;
  if (couponCode && items.length) {
    try {
      const applied = await applyCoupon(db, { code: couponCode, userId, currency, items });
      coupon = { code: applied.coupon.code, description: applied.coupon.description };
      for (const i of items) i.discountMinor = applied.discounts.get(i.courseId) ?? 0;
    } catch (err) {
      if (err.code !== "COUPON_INVALID") throw err;
      couponError = err.message;
    }
  }
  for (const i of items) i.amountMinor = i.unitAmountMinor - i.discountMinor;

  const subtotalMinor = items.reduce((s, i) => s + i.unitAmountMinor, 0);
  const discountMinor = items.reduce((s, i) => s + i.discountMinor, 0);
  return {
    currency,
    items,
    unavailable,
    subtotalMinor,
    discountMinor,
    totalMinor: subtotalMinor - discountMinor,
    coupon,
    couponError,
    taxIncluded: false,
    taxAtCheckout: env.STRIPE_AUTOMATIC_TAX === "true",
    paymentsEnabled: env.stripeEnabled || env.paymentsTestMode,
    testMode: env.paymentsTestMode,
  };
}

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

/**
 * Saves a pending order and creates its Stripe Checkout Session.
 * A free order (100% coupon) is completed straight away without Stripe.
 * @returns {Promise<{ orderId: string, status: string, checkoutUrl: string | null }>}
 */
async function createCheckout(user, { courseIds, currency, couponCode, language }, ctx) {
  const priced = await quote({ userId: user.id, courseIds, currency, couponCode, language });
  if (priced.unavailable.length) {
    throw new AppError(409, "CART_CHANGED", "Some courses in your cart can't be bought. Review your cart and try again.", priced.unavailable);
  }
  if (!priced.items.length) throw new AppError(400, "CART_EMPTY", "Your cart is empty");
  if (priced.couponError) throw new AppError(400, "COUPON_INVALID", priced.couponError, [{ location: "body", field: "couponCode", message: priced.couponError }]);
  if (priced.totalMinor > 0 && !env.paymentsTestMode) stripe(); // fail early (503) when payments are not set up

  const orderId = await withTransaction(async (db) => {
    const couponId = priced.coupon
      ? (await db.query("SELECT id FROM coupons WHERE code = $1", [priced.coupon.code])).rows[0]?.id ?? null
      : null;
    const { rows } = await db.query(
      `INSERT INTO orders (user_id, currency, subtotal_minor, discount_minor, total_minor, coupon_id, coupon_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, number`,
      [user.id, currency, priced.subtotalMinor, priced.discountMinor, priced.totalMinor, couponId, priced.coupon?.code ?? null]
    );
    for (const i of priced.items) {
      await db.query(
        `INSERT INTO order_items (order_id, course_id, title, unit_amount_minor, discount_minor, amount_minor)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [rows[0].id, i.courseId, i.title, i.unitAmountMinor, i.discountMinor, i.amountMinor]
      );
    }
    await audit(db, { actor: user, action: "order.created", entityType: "order", entityId: rows[0].id, after: { number: rows[0].number, total: priced.totalMinor, currency, courses: priced.items.map((i) => i.courseId), coupon: priced.coupon?.code ?? null }, ctx });
    return rows[0].id;
  });

  if (priced.totalMinor === 0) {
    await fulfilOrder(orderId, { paymentReference: null, taxMinor: 0, receiptUrl: null, free: true });
    return { orderId, status: "paid", checkoutUrl: null };
  }

  if (env.paymentsTestMode) {
    // Development only: pretend Stripe took the payment.
    await fulfilOrder(orderId, { paymentReference: `test_${orderId.slice(0, 8)}`, taxMinor: 0, receiptUrl: null });
    return { orderId, status: "paid", checkoutUrl: null };
  }

  return openStripeCheckout(orderId, user, {
    successUrl: `${env.USER_APP_URL}/checkout/success?order=${orderId}`,
    cancelUrl: `${env.USER_APP_URL}/cart?cancelled=${orderId}`,
  });
}

/**
 * Creates the Stripe Checkout Session of a saved pending order.
 * @returns {Promise<{ orderId: string, status: 'pending', checkoutUrl: string }>}
 */
async function openStripeCheckout(orderId, user, { successUrl, cancelUrl }) {
  const { order, items } = await loadOrder({ query }, "o.id = $1", [orderId]);
  const currency = order.currency;
  let session;
  try {
    session = await stripe().checkout.sessions.create(
      {
        mode: "payment",
        client_reference_id: order.id,
        customer_email: user.email,
        line_items: items.map((i) => ({
          quantity: 1,
          price_data: {
            currency: currency.toLowerCase(),
            unit_amount: Number(i.amount_minor),
            product_data: {
              name: i.title,
              ...(Number(i.discount_minor) > 0 ? { description: `Includes coupon ${order.coupon_code}` } : {}),
              metadata: { courseId: i.course_id, ...(i.assessment_id ? { assessmentId: i.assessment_id } : {}) },
            },
          },
        })),
        metadata: { orderId: order.id, orderNumber: order.number, userId: user.id },
        payment_intent_data: {
          description: `3D Golf order ${order.number}`,
          metadata: { orderId: order.id, orderNumber: order.number, userId: user.id },
        },
        ...(env.STRIPE_AUTOMATIC_TAX === "true" ? { automatic_tax: { enabled: true } } : {}),
        success_url: successUrl,
        cancel_url: cancelUrl,
        integration_identifier: INTEGRATION_IDENTIFIER,
      },
      { idempotencyKey: `checkout-${order.id}` }
    );
  } catch (err) {
    await query("UPDATE orders SET status = 'failed', failure_reason = $2 WHERE id = $1", [order.id, String(err.message).slice(0, 500)]);
    console.error("Stripe checkout session failed:", err.message);
    throw new AppError(502, "PAYMENT_PROVIDER_ERROR", "We couldn't start the payment. Please try again in a moment.");
  }
  await query("UPDATE orders SET stripe_checkout_session_id = $2 WHERE id = $1", [order.id, session.id]);
  return { orderId: order.id, status: "pending", checkoutUrl: session.url };
}

/**
 * Pays the fee for the student's next retake of an assessment. Allowed only while the
 * assessment says a fee is needed (`fee_required`): the student has access, has attempts
 * left, and no waiver or unused payment covers the fee.
 * @returns {Promise<{ orderId: string, status: string, checkoutUrl: string | null }>}
 */
async function createRetakeFeeCheckout(user, { courseId, assessmentId }, ctx) {
  const orderId = await withTransaction(async (db) => {
    const assessment = (await db.query(
      "SELECT * FROM assessments WHERE id = $1 AND course_id = $2 AND status = 'published'",
      [assessmentId, courseId]
    )).rows[0];
    if (!assessment) throw notFound("Assessment not found");
    const { result } = await loadEligibility(db, assessment, user.id);
    if (result.status !== "fee_required") {
      throw conflict("RETAKE_FEE_NOT_NEEDED", "There is no retake fee to pay for this assessment right now");
    }
    const amount = Number(assessment.retake_fee_minor);
    const currency = assessment.retake_fee_currency;
    if (!env.paymentsTestMode) stripe(); // fail early (503) when payments are not set up

    const { rows } = await db.query(
      `INSERT INTO orders (user_id, currency, subtotal_minor, discount_minor, total_minor)
       VALUES ($1, $2, $3, 0, $3) RETURNING id, number`,
      [user.id, currency, amount]
    );
    await db.query(
      `INSERT INTO order_items (order_id, course_id, title, unit_amount_minor, discount_minor, amount_minor, purpose, assessment_id)
       VALUES ($1, $2, $3, $4, 0, $4, 'retake_fee', $5)`,
      [rows[0].id, courseId, `Retake fee: ${assessment.title}`.slice(0, 200), amount, assessment.id]
    );
    await audit(db, { actor: user, action: "order.created", entityType: "order", entityId: rows[0].id, after: { number: rows[0].number, total: amount, currency, retakeFee: { assessmentId, courseId } }, ctx });
    return rows[0].id;
  });

  if (env.paymentsTestMode) {
    // Development only: pretend Stripe took the payment.
    await fulfilOrder(orderId, { paymentReference: `test_${orderId.slice(0, 8)}`, taxMinor: 0, receiptUrl: null });
    return { orderId, status: "paid", checkoutUrl: null };
  }
  return openStripeCheckout(orderId, user, {
    successUrl: `${env.USER_APP_URL}/checkout/success?order=${orderId}`,
    cancelUrl: `${env.USER_APP_URL}/courses/${courseId}/assessments/${assessmentId}?payment=cancelled`,
  });
}

// ---------------------------------------------------------------------------
// Fulfilment
// ---------------------------------------------------------------------------

/** Grants (or extends) access bought in an order. Returns the enrolment id. */
async function grantPurchasedAccess(db, order, courseId, ctx) {
  const course = (await db.query("SELECT access_duration_days FROM courses WHERE id = $1", [courseId])).rows[0];
  const days = course?.access_duration_days ?? null;
  const existing = (await db.query(
    `SELECT e.*, ${STATUS_SQL} AS status FROM enrolments e WHERE user_id = $1 AND course_id = $2 FOR UPDATE`,
    [order.user_id, courseId]
  )).rows[0];
  const freshExpiry = days ? new Date(Date.now() + days * DAY_MS) : null;
  const note = `Bought in order ${order.number}`;

  let id;
  let action;
  if (!existing) {
    const { rows } = await db.query(
      `INSERT INTO enrolments (user_id, course_id, source, expires_at, note) VALUES ($1, $2, 'purchase', $3, $4) RETURNING id`,
      [order.user_id, courseId, freshExpiry, note]
    );
    id = rows[0].id;
    action = "enrolment.purchased";
  } else if (existing.status === "active") {
    // Bought again while still active (e.g. two tabs): add the time instead of losing it.
    const expiry = existing.expires_at && days ? new Date(new Date(existing.expires_at).getTime() + days * DAY_MS) : existing.expires_at && !days ? null : existing.expires_at;
    await db.query("UPDATE enrolments SET expires_at = $2, note = $3 WHERE id = $1", [existing.id, expiry, note]);
    id = existing.id;
    action = "enrolment.extended";
  } else {
    await db.query(
      `UPDATE enrolments SET granted_at = NOW(), granted_by = NULL, expires_at = $2, source = 'purchase',
         revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL, note = $3 WHERE id = $1`,
      [existing.id, freshExpiry, note]
    );
    id = existing.id;
    action = "enrolment.reactivated";
  }
  await audit(db, { actor: SYSTEM, action, entityType: "enrolment", entityId: id, after: { orderId: order.id, courseId, source: "purchase" }, ctx });
  return id;
}

/**
 * Completes a paid order once. Safe to call again (does nothing when already paid).
 * @param {string} orderId
 * @param {{ paymentReference: string | null, taxMinor: number, receiptUrl: string | null, free?: boolean }} payment
 */
async function fulfilOrder(orderId, { paymentReference, taxMinor, receiptUrl, free = false }, ctx = {}) {
  return withTransaction(async (db) => {
    const order = (await db.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId])).rows[0];
    if (!order) throw notFound("Order not found");
    if (FINAL.has(order.status)) return false;
    const items = (await db.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY title", [order.id])).rows;

    const retakePayments = [];
    for (const item of items) {
      if (item.purpose === "retake_fee") {
        // Records the fee as paid; the student's next retake uses it up.
        const enrolment = (await db.query("SELECT id FROM enrolments WHERE user_id = $1 AND course_id = $2", [order.user_id, item.course_id])).rows[0];
        const { rows } = await db.query(
          `INSERT INTO payments (user_id, purpose, course_id, enrolment_id, assessment_id, amount_minor, currency, method, reference, note, paid_at, order_id)
           VALUES ($1, 'retake_fee', $2, $3, $4, $5, $6, 'online', $7, $8, NOW(), $9) RETURNING *`,
          [order.user_id, item.course_id, enrolment?.id ?? null, item.assessment_id, Number(item.amount_minor), order.currency, paymentReference, `Order ${order.number}`, order.id]
        );
        await db.query("UPDATE order_items SET enrolment_id = $2, payment_id = $3 WHERE id = $1", [item.id, enrolment?.id ?? null, rows[0].id]);
        await audit(db, { actor: SYSTEM, action: "payment.retake_fee_paid", entityType: "payment", entityId: rows[0].id, after: { orderId: order.id, assessmentId: item.assessment_id }, ctx });
        retakePayments.push(rows[0]);
        continue;
      }
      const enrolmentId = await grantPurchasedAccess(db, order, item.course_id, ctx);
      // A course made free by a coupon is recorded as complimentary (the payments table
      // requires amount 0 exactly for that method).
      const amount = free ? 0 : Number(item.amount_minor);
      const method = amount === 0 ? "complimentary" : "online";
      const { rows } = await db.query(
        `INSERT INTO payments (user_id, purpose, course_id, enrolment_id, amount_minor, currency, method, reference, note, paid_at, order_id)
         VALUES ($1, 'course', $2, $3, $4, $5, $6, $7, $8, NOW(), $9) RETURNING id`,
        [order.user_id, item.course_id, enrolmentId, amount, order.currency, method, paymentReference ?? order.coupon_code, `Order ${order.number}`, order.id]
      );
      await db.query("UPDATE order_items SET enrolment_id = $2, payment_id = $3 WHERE id = $1", [item.id, enrolmentId, rows[0].id]);
      await notify.enrolmentConfirmed(db, enrolmentId);
    }

    const { rows } = await db.query(
      `UPDATE orders SET status = 'paid', paid_at = NOW(), failure_reason = NULL,
         stripe_payment_intent_id = COALESCE($2, stripe_payment_intent_id), tax_minor = $3, stripe_receipt_url = $4
       WHERE id = $1 RETURNING *`,
      [order.id, paymentReference, taxMinor ?? 0, receiptUrl]
    );
    await audit(db, { actor: SYSTEM, action: "order.paid", entityType: "order", entityId: order.id, before: { status: order.status }, after: { status: "paid", paymentReference }, ctx });
    if (!free) {
      // A retake-fee order gets the payment receipt (it names the assessment); course
      // orders get the order confirmation.
      if (retakePayments.length === items.length) {
        for (const p of retakePayments) await notify.paymentReceived(db, p);
      } else {
        await notify.orderPaid(db, rows[0], items);
      }
    }
    return true;
  });
}

/** Receipt link of the payment's charge (Stripe hosts the receipt page). */
async function receiptUrlOf(paymentIntentId) {
  if (!paymentIntentId) return null;
  try {
    const pi = await stripe().paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
    return typeof pi.latest_charge === "object" ? pi.latest_charge?.receipt_url ?? null : null;
  } catch (err) {
    console.error("Could not read the Stripe receipt link:", err.message);
    return null;
  }
}

const intentId = (session) => (typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null);

/**
 * Applies the state of a Checkout Session (from a webhook or read from Stripe) to its order.
 * @param {object} session Stripe Checkout Session
 * @param {'completed' | 'async_succeeded' | 'async_failed' | 'expired' | 'sync'} event
 */
async function applySession(session, event) {
  const orderId = session.metadata?.orderId ?? session.client_reference_id;
  if (!orderId) return;
  const order = (await query("SELECT * FROM orders WHERE id = $1", [orderId])).rows[0];
  if (!order) {
    console.warn(`Stripe session ${session.id} refers to unknown order ${orderId}`);
    return;
  }
  if (order.stripe_checkout_session_id && order.stripe_checkout_session_id !== session.id) {
    console.warn(`Stripe session ${session.id} does not match order ${order.number}`);
    return;
  }

  const paid = session.payment_status === "paid" || session.payment_status === "no_payment_required";
  if ((event === "completed" || event === "async_succeeded" || event === "sync") && paid) {
    if (FINAL.has(order.status)) return;
    if (session.currency?.toUpperCase() !== order.currency || Number(session.amount_subtotal) !== Number(order.total_minor)) {
      // Never grant access for a different amount than the order says.
      console.error(`Stripe amount mismatch for order ${order.number}: ${session.amount_subtotal} ${session.currency}`);
      await query("UPDATE orders SET status = 'failed', failure_reason = 'Amount mismatch, check in Stripe' WHERE id = $1 AND status IN ('pending', 'processing')", [order.id]);
      return;
    }
    const pi = intentId(session);
    await fulfilOrder(order.id, {
      paymentReference: pi,
      taxMinor: session.total_details?.amount_tax ?? 0,
      receiptUrl: await receiptUrlOf(pi),
    });
    return;
  }
  if (event === "completed" && !paid) {
    // Delayed payment method (e.g. bank debit): wait for async_payment_succeeded/failed.
    await query("UPDATE orders SET status = 'processing', stripe_payment_intent_id = $2 WHERE id = $1 AND status = 'pending'", [order.id, intentId(session)]);
    return;
  }
  if (event === "async_failed") {
    await query("UPDATE orders SET status = 'failed', failure_reason = 'The payment did not go through' WHERE id = $1 AND status IN ('pending', 'processing')", [order.id]);
    return;
  }
  if (event === "expired" || (event === "sync" && session.status === "expired")) {
    await query("UPDATE orders SET status = 'expired' WHERE id = $1 AND status = 'pending'", [order.id]);
  }
}

/**
 * Records a refund made in Stripe (from the dashboard or from the admin panel).
 * `amountRefunded` is the charge's total refunded so far, so repeated events are harmless.
 * A full refund voids the order's payments; access is left for staff to revoke if needed.
 */
async function applyRefund(paymentIntentId, amountRefunded) {
  return withTransaction(async (db) => {
    const order = (await db.query("SELECT * FROM orders WHERE stripe_payment_intent_id = $1 FOR UPDATE", [paymentIntentId])).rows[0];
    if (!order) return null;
    const before = Number(order.refunded_minor);
    if (amountRefunded <= before) return order;
    const charged = Number(order.total_minor) + Number(order.tax_minor);
    const full = amountRefunded >= charged;
    const { rows } = await db.query(
      `UPDATE orders SET refunded_minor = $2, status = $3, refunded_at = NOW() WHERE id = $1 RETURNING *`,
      [order.id, amountRefunded, full ? "refunded" : "partially_refunded"]
    );
    if (full) {
      await db.query(
        `UPDATE payments SET voided_at = NOW(), void_reason = 'Refunded through Stripe' WHERE order_id = $1 AND voided_at IS NULL`,
        [order.id]
      );
    }
    await audit(db, { actor: SYSTEM, action: "order.refunded", entityType: "order", entityId: order.id, before: { refundedMinor: before, status: order.status }, after: { refundedMinor: amountRefunded, status: rows[0].status } });
    await notify.orderRefunded(db, rows[0], amountRefunded - before);
    return rows[0];
  });
}

// ---------------------------------------------------------------------------
// Student
// ---------------------------------------------------------------------------

async function listMyOrders(userId) {
  const { rows } = await query(`${ORDER_SQL} WHERE o.user_id = $1 AND o.status <> 'expired' ORDER BY o.created_at DESC LIMIT 200`, [userId]);
  const items = rows.length
    ? (await query("SELECT * FROM order_items WHERE order_id = ANY($1) ORDER BY title", [rows.map((r) => r.id)])).rows
    : [];
  return { data: rows.map((r) => toOrder(r, items.filter((i) => i.order_id === r.id))) };
}

/**
 * One of the student's orders. A pending order is checked with Stripe first, so the success
 * page shows the real state even if the webhook has not arrived yet.
 */
async function getMyOrder(userId, id) {
  let found = await loadOrder({ query }, "o.id = $1 AND o.user_id = $2", [id, userId]);
  if (!found) throw notFound("Order not found");
  const { order } = found;
  if ((order.status === "pending" || order.status === "processing") && order.stripe_checkout_session_id && env.stripeEnabled) {
    try {
      const session = await stripe().checkout.sessions.retrieve(order.stripe_checkout_session_id);
      await applySession(session, "sync");
      found = await loadOrder({ query }, "o.id = $1", [id]);
    } catch (err) {
      console.error(`Could not check order ${order.number} with Stripe:`, err.message);
    }
  }
  return toOrder(found.order, found.items);
}

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

async function listOrders({ q, status, from, to, page, pageSize }) {
  const where = [];
  const values = [];
  /** Every `?` in `sql` refers to the same `value`. */
  const add = (sql, value) => {
    values.push(value);
    where.push(sql.replaceAll("?", `$${values.length}`));
  };
  if (status) add("o.status = ?", status);
  if (from) add("o.created_at >= ?", from);
  if (to) add("o.created_at < ?", to);
  if (q) add("(o.number ILIKE ? OR u.email ILIKE ? OR (u.first_name || ' ' || u.last_name) ILIKE ?)", `%${q}%`);
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = Number((await query(`SELECT COUNT(*) AS n FROM orders o JOIN users u ON u.id = o.user_id ${whereSql}`, values)).rows[0].n);
  const { rows } = await query(
    `${ORDER_SQL} ${whereSql} ORDER BY o.created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, pageSize, (page - 1) * pageSize]
  );
  const items = rows.length ? (await query("SELECT * FROM order_items WHERE order_id = ANY($1)", [rows.map((r) => r.id)])).rows : [];
  return paginated(rows.map((r) => toOrder(r, items.filter((i) => i.order_id === r.id))), total, { page, pageSize });
}

async function getOrder(id) {
  const found = await loadOrder({ query }, "o.id = $1", [id]);
  if (!found) throw notFound("Order not found");
  return toOrder(found.order, found.items);
}

/** Refunds a paid order in Stripe (all of it, or `amountMinor`). */
async function refundOrder(actor, id, { amountMinor, reason }, ctx) {
  const order = (await query("SELECT * FROM orders WHERE id = $1", [id])).rows[0];
  if (!order) throw notFound("Order not found");
  if (!["paid", "partially_refunded"].includes(order.status) || !order.stripe_payment_intent_id) {
    throw conflict("NOT_REFUNDABLE", "Only orders paid online can be refunded");
  }
  const remaining = Number(order.total_minor) + Number(order.tax_minor) - Number(order.refunded_minor);
  const amount = amountMinor ?? remaining;
  if (amount <= 0 || amount > remaining) {
    throw new AppError(400, "VALIDATION_ERROR", "The refund amount is more than what is left to refund", [{ location: "body", field: "amountMinor", message: "Too much" }]);
  }
  // Development only: orders "paid" in PAYMENTS_TEST_MODE never reached Stripe, so their
  // refunds are recorded straight away.
  if (env.paymentsTestMode && order.stripe_payment_intent_id.startsWith("test_")) {
    await audit({ query }, { actor, action: "order.refund_requested", entityType: "order", entityId: order.id, after: { amountMinor: amount, reason: reason ?? null }, ctx });
    await applyRefund(order.stripe_payment_intent_id, Number(order.refunded_minor) + amount);
    return getOrder(id);
  }
  await stripe().refunds.create(
    { payment_intent: order.stripe_payment_intent_id, amount, reason: "requested_by_customer", metadata: { orderId: order.id, note: reason ?? "" } },
    { idempotencyKey: `refund-${order.id}-${Number(order.refunded_minor) + amount}` }
  );
  await audit({ query }, { actor, action: "order.refund_requested", entityType: "order", entityId: order.id, after: { amountMinor: amount, reason: reason ?? null }, ctx });
  const pi = await stripe().paymentIntents.retrieve(order.stripe_payment_intent_id, { expand: ["latest_charge"] });
  const refunded = typeof pi.latest_charge === "object" ? pi.latest_charge.amount_refunded : Number(order.refunded_minor) + amount;
  await applyRefund(order.stripe_payment_intent_id, refunded);
  return getOrder(id);
}

module.exports = {
  quote,
  createCheckout,
  createRetakeFeeCheckout,
  fulfilOrder,
  applySession,
  applyRefund,
  listMyOrders,
  getMyOrder,
  listOrders,
  getOrder,
  refundOrder,
  loadOrder,
  toOrder,
};
