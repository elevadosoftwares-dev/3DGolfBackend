// Coupons: percentage or fixed-amount discounts, optionally limited to some courses, a date
// range, a number of uses, or students who have not bought anything yet ("new signup").
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { AppError, conflict, notFound } = require("../../lib/errors");

/** Orders that used up a coupon (a pending checkout does not count until it is paid). */
const USED_STATUSES = ["paid", "processing", "partially_refunded", "refunded"];

const couponError = (message) => new AppError(400, "COUPON_INVALID", message, [{ location: "body", field: "couponCode", message }]);

const normalizeCode = (code) => String(code ?? "").trim().toUpperCase();

function toCoupon(r) {
  return {
    id: r.id,
    code: r.code,
    description: r.description,
    discountType: r.discount_type,
    percentOff: r.percent_off,
    amountOffMinor: r.amount_off_minor == null ? null : Number(r.amount_off_minor),
    currency: r.currency,
    courseIds: r.course_ids,
    newCustomersOnly: r.new_customers_only,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    maxRedemptions: r.max_redemptions,
    redemptions: r.redemptions == null ? undefined : Number(r.redemptions),
    isActive: r.is_active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const SELECT_SQL = `SELECT k.*, (SELECT COUNT(*) FROM orders o WHERE o.coupon_id = k.id AND o.status = ANY($1)) AS redemptions
  FROM coupons k`;

async function listCoupons() {
  const { rows } = await query(`${SELECT_SQL} ORDER BY k.created_at DESC`, [USED_STATUSES]);
  return { data: rows.map(toCoupon) };
}

async function getCoupon(id) {
  const { rows } = await query(`${SELECT_SQL} WHERE k.id = $2`, [USED_STATUSES, id]);
  if (!rows[0]) throw notFound("Coupon not found");
  return toCoupon(rows[0]);
}

const COLUMNS = {
  code: "code",
  description: "description",
  discountType: "discount_type",
  percentOff: "percent_off",
  amountOffMinor: "amount_off_minor",
  currency: "currency",
  courseIds: "course_ids",
  newCustomersOnly: "new_customers_only",
  startsAt: "starts_at",
  endsAt: "ends_at",
  maxRedemptions: "max_redemptions",
  isActive: "is_active",
};

/** Keeps the type-specific fields consistent (the table checks this too). */
function shape(input) {
  const out = { ...input };
  if (out.code !== undefined) out.code = normalizeCode(out.code);
  if (out.discountType === "percent") {
    out.amountOffMinor = null;
    out.currency = null;
  } else if (out.discountType === "amount") {
    out.percentOff = null;
  }
  if (out.courseIds !== undefined && out.courseIds !== null && out.courseIds.length === 0) out.courseIds = null;
  return out;
}

function translateDbError(err) {
  if (err.code === "23505") return conflict("COUPON_CODE_TAKEN", "A coupon with this code already exists");
  if (err.code === "23514") return new AppError(400, "VALIDATION_ERROR", "Check the discount fields: a percentage, or an amount with its currency, and an end date after the start date");
  return err;
}

async function createCoupon(actor, input, ctx) {
  const data = shape(input);
  try {
    return await withTransaction(async (db) => {
      const keys = Object.keys(COLUMNS).filter((k) => data[k] !== undefined);
      const { rows } = await db.query(
        `INSERT INTO coupons (${keys.map((k) => COLUMNS[k]).join(", ")}, created_by)
         VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}, $${keys.length + 1}) RETURNING id`,
        [...keys.map((k) => data[k]), actor.id]
      );
      await audit(db, { actor, action: "coupon.created", entityType: "coupon", entityId: rows[0].id, after: data, ctx });
      return rows[0].id;
    }).then(getCoupon);
  } catch (err) {
    throw translateDbError(err);
  }
}

async function updateCoupon(actor, id, input, ctx) {
  const data = shape(input);
  try {
    await withTransaction(async (db) => {
      const before = (await db.query("SELECT * FROM coupons WHERE id = $1 FOR UPDATE", [id])).rows[0];
      if (!before) throw notFound("Coupon not found");
      const keys = Object.keys(COLUMNS).filter((k) => data[k] !== undefined);
      if (keys.length) {
        await db.query(
          `UPDATE coupons SET ${keys.map((k, i) => `${COLUMNS[k]} = $${i + 2}`).join(", ")} WHERE id = $1`,
          [id, ...keys.map((k) => data[k])]
        );
      }
      await audit(db, { actor, action: "coupon.updated", entityType: "coupon", entityId: id, before: toCoupon(before), after: data, ctx });
    });
  } catch (err) {
    throw translateDbError(err);
  }
  return getCoupon(id);
}

/** Coupons that were used are only deactivated, so order history keeps its reference. */
async function deleteCoupon(actor, id, ctx) {
  await withTransaction(async (db) => {
    const before = (await db.query("SELECT * FROM coupons WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!before) throw notFound("Coupon not found");
    const used = (await db.query("SELECT 1 FROM orders WHERE coupon_id = $1 LIMIT 1", [id])).rowCount > 0;
    if (used) throw conflict("COUPON_USED", "This coupon has been used in orders. Deactivate it instead.");
    await db.query("DELETE FROM coupons WHERE id = $1", [id]);
    await audit(db, { actor, action: "coupon.deleted", entityType: "coupon", entityId: id, before: toCoupon(before), ctx });
  });
}

/**
 * Checks a coupon for a cart and works out the discount on each course.
 * Throws COUPON_INVALID with a message the student can read.
 * @param {{ query: Function }} db
 * @param {{ code: string, userId: string, currency: string, items: { courseId: string, unitAmountMinor: number }[] }} p
 * @returns {Promise<{ coupon: object, discounts: Map<string, number> }>}
 */
async function applyCoupon(db, { code, userId, currency, items }) {
  const normalized = normalizeCode(code);
  const row = (await db.query("SELECT * FROM coupons WHERE code = $1", [normalized])).rows[0];
  if (!row || !row.is_active) throw couponError("This coupon code is not valid");
  const now = new Date();
  if (row.starts_at && now < row.starts_at) throw couponError("This coupon is not active yet");
  if (row.ends_at && now >= row.ends_at) throw couponError("This coupon has expired");
  if (row.max_redemptions) {
    const used = Number((await db.query("SELECT COUNT(*) AS n FROM orders WHERE coupon_id = $1 AND status = ANY($2)", [row.id, USED_STATUSES])).rows[0].n);
    if (used >= row.max_redemptions) throw couponError("This coupon has been fully used");
  }
  if (row.new_customers_only) {
    const bought = (await db.query("SELECT 1 FROM orders WHERE user_id = $1 AND status = ANY($2) LIMIT 1", [userId, USED_STATUSES])).rowCount > 0;
    if (bought) throw couponError("This coupon is for first purchases only");
  }
  const sameUser = (await db.query("SELECT 1 FROM orders WHERE user_id = $1 AND coupon_id = $2 AND status = ANY($3) LIMIT 1", [userId, row.id, USED_STATUSES])).rowCount > 0;
  if (sameUser) throw couponError("You have already used this coupon");
  if (row.discount_type === "amount" && row.currency !== currency) {
    throw couponError(`This coupon can only be used for payments in ${row.currency}`);
  }

  const eligible = items.filter((i) => !row.course_ids || row.course_ids.includes(i.courseId));
  if (!eligible.length) throw couponError("This coupon does not apply to the courses in your cart");

  const discounts = new Map();
  if (row.discount_type === "percent") {
    for (const i of eligible) discounts.set(i.courseId, Math.round((i.unitAmountMinor * row.percent_off) / 100));
  } else {
    // Spread the fixed amount over the eligible courses in proportion to their price.
    const base = eligible.reduce((s, i) => s + i.unitAmountMinor, 0);
    const total = Math.min(Number(row.amount_off_minor), base);
    let left = total;
    eligible.forEach((i, index) => {
      const share = index === eligible.length - 1 ? left : Math.floor((total * i.unitAmountMinor) / (base || 1));
      const d = Math.min(share, i.unitAmountMinor);
      discounts.set(i.courseId, d);
      left -= d;
    });
  }
  return { coupon: toCoupon(row), discounts };
}

module.exports = { listCoupons, getCoupon, createCoupon, updateCoupon, deleteCoupon, applyCoupon, normalizeCode };
