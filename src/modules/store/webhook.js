// Stripe webhook: POST /api/webhooks/stripe with the raw body (needed to check the signature).
// Stripe retries until it gets a 2xx, and may send an event more than once; every handler is
// safe to repeat. Events are logged in stripe_events.
const express = require("express");
const env = require("../../config/env");
const { query } = require("../../config/db");
const { stripe } = require("./stripe");
const orders = require("./orders.service");

const SESSION_EVENTS = {
  "checkout.session.completed": "completed",
  "checkout.session.async_payment_succeeded": "async_succeeded",
  "checkout.session.async_payment_failed": "async_failed",
  "checkout.session.expired": "expired",
};

async function handleEvent(event) {
  const kind = SESSION_EVENTS[event.type];
  if (kind) {
    await orders.applySession(event.data.object, kind);
  } else if (event.type === "charge.refunded") {
    const charge = event.data.object;
    const pi = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
    if (pi) await orders.applyRefund(pi, charge.amount_refunded);
  }
  await query("INSERT INTO stripe_events (id, type) VALUES ($1, $2) ON CONFLICT DO NOTHING", [event.id, event.type]);
}

const router = express.Router();

router.post("/", express.raw({ type: "application/json", limit: "1mb" }), async (req, res) => {
  if (!env.stripeEnabled || !env.STRIPE_WEBHOOK_SECRET) {
    return res.status(503).json({ error: { code: "PAYMENTS_NOT_CONFIGURED", message: "Stripe webhooks are not configured" } });
  }
  let event;
  try {
    event = stripe().webhooks.constructEvent(req.body, req.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).json({ error: { code: "INVALID_SIGNATURE", message: `Webhook signature check failed: ${err.message}` } });
  }
  try {
    await handleEvent(event);
    res.json({ received: true });
  } catch (err) {
    console.error(`Stripe event ${event.id} (${event.type}) failed:`, err);
    // 500 makes Stripe retry later.
    res.status(500).json({ error: { code: "WEBHOOK_FAILED", message: "Could not process the event" } });
  }
});

module.exports = { webhookRoutes: router, handleEvent };
