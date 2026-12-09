const { Router } = require("express");
const { z } = require("zod");
const env = require("../../config/env");
const { query } = require("../../config/db");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext, paginationSchema } = require("../../lib/http");
const f = require("../../lib/schemas");
const { lang } = require("../cms/cms.routes");
const catalog = require("./catalog.service");
const coupons = require("./coupons.service");
const orders = require("./orders.service");
const { renderReceiptPdf } = require("./receipt");
const { forbidden } = require("../../lib/errors");

const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code")
  .refine((c) => env.supportedCurrencies.includes(c), "This currency is not supported");
const idParam = z.object({ id: f.uuid });

// ---------------------------------------------------------------------------
// Public catalogue: /api/public/catalog
// ---------------------------------------------------------------------------
const publicRoutes = Router();

publicRoutes.get(
  "/",
  validate({ query: z.object({ language: lang.optional(), q: z.string().trim().max(100).optional(), currency: currency.optional() }) }),
  async (req, res) => {
    res.set("Cache-Control", "public, max-age=60");
    res.json({ ...(await catalog.listCatalog(req.valid.query)), currencies: env.supportedCurrencies });
  }
);

publicRoutes.get(
  "/:slug",
  validate({ params: z.object({ slug: z.string().max(120) }), query: z.object({ language: lang.optional() }) }),
  async (req, res) => {
    res.json(await catalog.getCatalogCourse(req.valid.params.slug, req.valid.query));
  }
);

publicRoutes.get(
  "/:slug/preview/:lessonId",
  validate({ params: z.object({ slug: z.string().max(120), lessonId: f.uuid }), query: z.object({ language: lang.optional() }) }),
  async (req, res) => {
    res.json(await catalog.getPreviewLesson(req.valid.params.slug, req.valid.params.lessonId, req.valid.query));
  }
);

// ---------------------------------------------------------------------------
// Student: /api/app/checkout and /api/app/orders
// ---------------------------------------------------------------------------
const cartBody = z.object({
  courseIds: z.array(f.uuid).min(1).max(20),
  currency,
  couponCode: z.string().trim().max(40).optional().transform((c) => c || undefined),
  language: lang.optional(),
});

const checkoutRoutes = Router();

checkoutRoutes.post("/quote", validate({ body: cartBody }), async (req, res) => {
  res.json(await orders.quote({ userId: req.user.id, ...req.valid.body }));
});

checkoutRoutes.post("/", validate({ body: cartBody }), async (req, res) => {
  res.status(201).json(await orders.createCheckout(req.user, req.valid.body, requestContext(req)));
});

// Pays the fee for the next retake of an assessment (when its eligibility is `fee_required`).
checkoutRoutes.post(
  "/retake-fee",
  validate({ body: z.object({ courseId: f.uuid, assessmentId: f.uuid }).strict() }),
  async (req, res) => {
    res.status(201).json(await orders.createRetakeFeeCheckout(req.user, req.valid.body, requestContext(req)));
  }
);

const studentOrderRoutes = Router();

studentOrderRoutes.get("/", async (req, res) => {
  res.json(await orders.listMyOrders(req.user.id));
});

studentOrderRoutes.get("/:id", validate({ params: idParam }), async (req, res) => {
  res.json(await orders.getMyOrder(req.user.id, req.valid.params.id));
});

studentOrderRoutes.get("/:id/receipt", validate({ params: idParam }), async (req, res) => {
  const order = await orders.getMyOrder(req.user.id, req.valid.params.id);
  if (!["paid", "refunded", "partially_refunded"].includes(order.status)) {
    return res.status(409).json({ error: { code: "NOT_PAID", message: "A receipt is available once the order is paid" } });
  }
  const pref = (await query("SELECT timezone, language_code FROM user_preferences WHERE user_id = $1", [req.user.id])).rows[0];
  const pdf = await renderReceiptPdf(order, { timeZone: pref?.timezone || "UTC", lang: pref?.language_code || "en" });
  res.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": `attachment; filename="receipt-${order.number}.pdf"`,
    "Cache-Control": "private, no-store",
  });
  res.send(pdf);
});

// ---------------------------------------------------------------------------
// Staff: /api/admin/orders and /api/admin/coupons
// ---------------------------------------------------------------------------
const dateParam = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
// Orders and coupons can cover several courses, so staff limited to assigned courses
// (lib/scope) can't open them.
const allCoursesOnly = (req, res, next) => {
  if (req.courseIds) throw forbidden("FORBIDDEN", "Orders and coupons are only available to staff who can see every course");
  next();
};

const adminOrderRoutes = Router();
adminOrderRoutes.use(allCoursesOnly);

adminOrderRoutes.get(
  "/",
  requirePermission("payments.read"),
  validate({
    query: paginationSchema.extend({
      q: z.string().trim().max(100).optional(),
      status: z.enum(["pending", "processing", "paid", "failed", "expired", "refunded", "partially_refunded"]).optional(),
      from: dateParam.optional(),
      to: dateParam.optional(),
    }),
  }),
  async (req, res) => {
    // `online`: whether checkout can take payments here (Stripe keys set, or test mode).
    res.json({
      ...(await orders.listOrders(req.valid.query)),
      online: { enabled: env.stripeEnabled, testMode: env.paymentsTestMode },
    });
  }
);

adminOrderRoutes.get("/:id", requirePermission("payments.read"), validate({ params: idParam }), async (req, res) => {
  res.json(await orders.getOrder(req.valid.params.id));
});

adminOrderRoutes.post(
  "/:id/refund",
  requirePermission("payments.manage"),
  validate({
    params: idParam,
    body: z.object({ amountMinor: z.number().int().positive().optional(), reason: z.string().trim().max(500).optional() }),
  }),
  async (req, res) => {
    res.json(await orders.refundOrder(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);

const couponFields = {
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,40}$/, "Use 3–40 letters, numbers, - or _"),
  description: z.string().trim().max(200).nullable(),
  discountType: z.enum(["percent", "amount"]),
  percentOff: z.number().int().min(1).max(100).nullable(),
  amountOffMinor: z.number().int().positive().max(100_000_000).nullable(),
  currency: currency.nullable(),
  courseIds: z.array(f.uuid).max(200).nullable(),
  newCustomersOnly: z.boolean(),
  startsAt: dateParam.nullable(),
  endsAt: dateParam.nullable(),
  maxRedemptions: z.number().int().positive().nullable(),
  isActive: z.boolean(),
};

const adminCouponRoutes = Router();
adminCouponRoutes.use(allCoursesOnly);

adminCouponRoutes.get("/", requirePermission("payments.read"), async (req, res) => {
  res.json(await coupons.listCoupons());
});

adminCouponRoutes.get("/:id", requirePermission("payments.read"), validate({ params: idParam }), async (req, res) => {
  res.json(await coupons.getCoupon(req.valid.params.id));
});

adminCouponRoutes.post(
  "/",
  requirePermission("payments.manage"),
  validate({
    body: z.object(couponFields).partial().required({ code: true, discountType: true }).strict(),
  }),
  async (req, res) => {
    res.status(201).json(await coupons.createCoupon(req.user, req.valid.body, requestContext(req)));
  }
);

adminCouponRoutes.patch(
  "/:id",
  requirePermission("payments.manage"),
  validate({ params: idParam, body: z.object(couponFields).partial().strict() }),
  async (req, res) => {
    res.json(await coupons.updateCoupon(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);

adminCouponRoutes.delete("/:id", requirePermission("payments.manage"), validate({ params: idParam }), async (req, res) => {
  await coupons.deleteCoupon(req.user, req.valid.params.id, requestContext(req));
  res.status(204).end();
});

module.exports = { publicRoutes, checkoutRoutes, studentOrderRoutes, adminOrderRoutes, adminCouponRoutes };
