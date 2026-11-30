// Development check of the paid checkout flow without real Stripe keys: a fake Stripe client
// stands in for the API, and webhook events are passed straight to the handler.
//   node scripts/test-store-flow.js <studentEmail> <courseSlug> [couponCode]
// Uses the local database (creates a real order for that student). Never run in production.
const assert = require("node:assert/strict");
const env = require("../src/config/env");
const { query, pool } = require("../src/config/db");
const { setStripeClient } = require("../src/modules/store/stripe");
const orders = require("../src/modules/store/orders.service");
const { handleEvent } = require("../src/modules/store/webhook");
const catalog = require("../src/modules/store/catalog.service");
// The API process sends the queued emails; this script only queues them.
require("../src/modules/notifications/queue").setKick(() => {});

const [email, slug, couponCode] = process.argv.slice(2);
let refunded = 0;
let createdSession;

const fakeStripe = {
  checkout: {
    sessions: {
      create: async (params, opts) => {
        createdSession = { params, opts };
        return { id: "cs_test_fake_" + params.client_reference_id.slice(0, 8), url: "https://checkout.stripe.test/pay" };
      },
      retrieve: async (id) => ({ id, status: "open", payment_status: "unpaid", metadata: createdSession.params.metadata }),
    },
  },
  paymentIntents: {
    retrieve: async () => ({ latest_charge: { receipt_url: "https://pay.stripe.com/receipts/test", amount_refunded: refunded } }),
  },
  refunds: { create: async ({ amount }) => { refunded += amount; return { id: "re_test" }; } },
};

async function main() {
  if (env.isProduction) throw new Error("Not in production");
  env.stripeEnabled = true;
  setStripeClient(fakeStripe);

  const user = (await query("SELECT u.id, u.email, r.name AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = $1", [email])).rows[0];
  const course = await catalog.getCatalogCourse(slug, {});
  // Start from a clean slate for this course.
  await query("UPDATE enrolments SET revoked_at = NOW(), revoke_reason = 'test reset' WHERE user_id = $1 AND course_id = $2 AND revoked_at IS NULL", [user.id, course.id]);

  const started = await orders.createCheckout(user, { courseIds: [course.id], currency: "GBP", couponCode }, {});
  assert.equal(started.status, "pending");
  assert.ok(started.checkoutUrl);
  const p = createdSession.params;
  assert.equal(p.mode, "payment");
  assert.equal(p.payment_method_types, undefined, "never pass payment_method_types");
  assert.ok(p.success_url.includes(started.orderId));
  console.log("checkout session params ok:", p.line_items.map((l) => `${l.price_data.product_data.name} ${l.price_data.unit_amount} ${l.price_data.currency}`));

  const order = (await query("SELECT * FROM orders WHERE id = $1", [started.orderId])).rows[0];
  const session = {
    id: order.stripe_checkout_session_id,
    object: "checkout.session",
    client_reference_id: order.id,
    metadata: { orderId: order.id },
    payment_status: "paid",
    status: "complete",
    currency: "gbp",
    amount_subtotal: Number(order.total_minor),
    amount_total: Number(order.total_minor),
    total_details: { amount_tax: 0 },
    payment_intent: "pi_test_" + order.id.slice(0, 8),
  };
  const event = { id: "evt_test_" + order.id.slice(0, 8), type: "checkout.session.completed", data: { object: session } };
  await handleEvent(event);
  await handleEvent(event); // duplicates must be ignored

  const paid = await orders.getOrder(order.id);
  assert.equal(paid.status, "paid");
  assert.equal(paid.receiptUrl, "https://pay.stripe.com/receipts/test");
  const pays = (await query("SELECT * FROM payments WHERE order_id = $1", [order.id])).rows;
  assert.equal(pays.length, 1, "one payment per course, even with a repeated event");
  assert.equal(pays[0].method, "online");
  const enrol = (await query("SELECT source, revoked_at, expires_at FROM enrolments WHERE user_id = $1 AND course_id = $2", [user.id, course.id])).rows[0];
  assert.equal(enrol.source, "purchase");
  assert.equal(enrol.revoked_at, null);
  console.log(`paid ok: ${paid.number} total ${paid.totalMinor} ${paid.currency}, access until ${enrol.expires_at?.toISOString() ?? "no expiry"}`);

  // Partial refund from the admin panel, then the rest from a Stripe webhook.
  const half = Math.floor(paid.totalMinor / 2);
  const after = await orders.refundOrder({ id: null, role: "admin" }, order.id, { amountMinor: half }, {});
  assert.equal(after.status, "partially_refunded");
  refunded = paid.totalMinor;
  await handleEvent({ id: "evt_refund_" + order.id.slice(0, 8), type: "charge.refunded", data: { object: { payment_intent: session.payment_intent, amount_refunded: refunded } } });
  const done = await orders.getOrder(order.id);
  assert.equal(done.status, "refunded");
  const voided = (await query("SELECT COUNT(*)::int AS n FROM payments WHERE order_id = $1 AND voided_at IS NOT NULL", [order.id])).rows[0].n;
  assert.equal(voided, 1);
  console.log("refunds ok: partial then full; payment voided");
  console.log("ALL CHECKS PASSED");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
