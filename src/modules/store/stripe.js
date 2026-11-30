// The Stripe client. Created on first use, so the API starts (and the catalogue works)
// without Stripe keys; checkout then answers 503 PAYMENTS_NOT_CONFIGURED.
const Stripe = require("stripe");
const env = require("../../config/env");
const { AppError } = require("../../lib/errors");

let client = null;

/** @returns {import('stripe').Stripe} */
function stripe() {
  if (!env.stripeEnabled) {
    throw new AppError(503, "PAYMENTS_NOT_CONFIGURED", "Online payments are not available at the moment");
  }
  client ??= new Stripe(env.STRIPE_SECRET_KEY, { maxNetworkRetries: 2, timeout: 20_000 });
  return client;
}

/** For tests: replace the client. */
function setStripeClient(c) {
  client = c;
}

module.exports = { stripe, setStripeClient };
