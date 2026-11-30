-- Phase 8: online store. Public course catalogue with free preview lessons, coupons,
-- orders paid online through Stripe Checkout, and refunds.
--
-- Flow: the student's cart becomes an order (pending) and a Stripe Checkout Session.
-- When Stripe reports the payment (webhook, or the success page asking Stripe directly),
-- the order is fulfilled once: each course gets an enrolment (source 'purchase') and a
-- payment row (method 'online'), in one transaction. Stripe event ids are stored so a
-- repeated notification is ignored.

-- Lessons anyone may watch before buying. Copied into published snapshots as `isPreview`.
ALTER TABLE lessons ADD COLUMN is_preview BOOLEAN NOT NULL DEFAULT FALSE;

-- ---------------------------------------------------------------------------
-- Coupons
-- ---------------------------------------------------------------------------
CREATE TABLE coupons (
  id                 UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  code               VARCHAR(40)  NOT NULL CHECK (code ~ '^[A-Z0-9_-]{3,40}$'),
  description        VARCHAR(200),
  discount_type      VARCHAR(10)  NOT NULL CHECK (discount_type IN ('percent', 'amount')),
  percent_off        INT          CHECK (percent_off BETWEEN 1 AND 100),
  amount_off_minor   BIGINT       CHECK (amount_off_minor > 0),
  currency           CHAR(3)      CHECK (currency ~ '^[A-Z]{3}$'),     -- required for 'amount'
  -- NULL = every course; otherwise only these courses are discounted.
  course_ids         UUID[],
  -- "New signup" offers: only for students who have not bought anything yet.
  new_customers_only BOOLEAN      NOT NULL DEFAULT FALSE,
  starts_at          TIMESTAMPTZ,
  ends_at            TIMESTAMPTZ,
  max_redemptions    INT          CHECK (max_redemptions > 0),         -- NULL = unlimited
  is_active          BOOLEAN      NOT NULL DEFAULT TRUE,
  created_by         UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CHECK ((discount_type = 'percent') = (percent_off IS NOT NULL)),
  CHECK ((discount_type = 'amount') = (amount_off_minor IS NOT NULL AND currency IS NOT NULL)),
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
);
CREATE UNIQUE INDEX coupons_code_idx ON coupons (code);
CREATE TRIGGER coupons_updated_at BEFORE UPDATE ON coupons
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------
CREATE SEQUENCE order_number_seq START 1001;

CREATE TABLE orders (
  id                          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  number                      VARCHAR(20)  NOT NULL UNIQUE
                              DEFAULT ('ORD-' || nextval('order_number_seq')::text),
  user_id                     UUID         NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  -- pending: waiting for payment; processing: paid with a delayed method, not confirmed yet;
  -- paid; failed; expired: checkout abandoned; refunded / partially_refunded.
  status                      VARCHAR(20)  NOT NULL DEFAULT 'pending'
                              CHECK (status IN ('pending', 'processing', 'paid', 'failed', 'expired',
                                                'refunded', 'partially_refunded')),
  currency                    CHAR(3)      NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  subtotal_minor              BIGINT       NOT NULL CHECK (subtotal_minor >= 0),
  discount_minor              BIGINT       NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  tax_minor                   BIGINT       NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor                 BIGINT       NOT NULL CHECK (total_minor >= 0),
  refunded_minor              BIGINT       NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  coupon_id                   UUID         REFERENCES coupons(id) ON DELETE SET NULL,
  coupon_code                 VARCHAR(40),
  stripe_checkout_session_id  VARCHAR(255) UNIQUE,
  stripe_payment_intent_id    VARCHAR(255),
  stripe_receipt_url          TEXT,
  failure_reason              VARCHAR(500),
  paid_at                     TIMESTAMPTZ,
  refunded_at                 TIMESTAMPTZ,
  created_at                  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX orders_user_idx    ON orders (user_id, created_at DESC);
CREATE INDEX orders_status_idx  ON orders (status, created_at DESC);
CREATE INDEX orders_coupon_idx  ON orders (coupon_id) WHERE coupon_id IS NOT NULL;
CREATE INDEX orders_intent_idx  ON orders (stripe_payment_intent_id) WHERE stripe_payment_intent_id IS NOT NULL;
CREATE TRIGGER orders_updated_at BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE order_items (
  id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id          UUID         NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  course_id         UUID         NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
  title             VARCHAR(200) NOT NULL,                 -- course title when bought
  unit_amount_minor BIGINT       NOT NULL CHECK (unit_amount_minor >= 0),   -- list price
  discount_minor    BIGINT       NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  amount_minor      BIGINT       NOT NULL CHECK (amount_minor >= 0),        -- price paid
  enrolment_id      UUID         REFERENCES enrolments(id) ON DELETE SET NULL,
  payment_id        UUID         REFERENCES payments(id) ON DELETE SET NULL,
  UNIQUE (order_id, course_id),
  CHECK (amount_minor = unit_amount_minor - discount_minor)
);
CREATE INDEX order_items_course_idx ON order_items (course_id);

-- Which order an online payment belongs to.
ALTER TABLE payments ADD COLUMN order_id UUID REFERENCES orders(id) ON DELETE SET NULL;
CREATE INDEX payments_order_idx ON payments (order_id) WHERE order_id IS NOT NULL;

-- Stripe webhook events already handled (Stripe may send an event more than once).
CREATE TABLE stripe_events (
  id           VARCHAR(255) PRIMARY KEY,
  type         VARCHAR(100) NOT NULL,
  received_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
