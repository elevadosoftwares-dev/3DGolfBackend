const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env"), quiet: true });
const { z } = require("zod");

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  // A port number, or a Windows named pipe (\\.\pipe\...) when hosted in IIS through iisnode.
  PORT: z
    .union([z.string().regex(/^\\\\\.\\pipe\\/), z.coerce.number().int().positive()])
    .default(3000),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0), // number of proxies in front of the app

  DB_HOST: z.string().default("localhost"),
  DB_PORT: z.coerce.number().int().positive().default(5432),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().default(""),
  DB_NAME: z.string().min(1),
  DB_SSL: z.enum(["true", "false"]).default("false"),

  JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().int().positive().default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  // Seconds after a refresh during which the replaced refresh token still works (0 = off).
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).max(300).default(30),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20), // per IP per 15 minutes

  CORS_ORIGINS: z.string().default("http://localhost:5173,http://localhost:5174"),
  ADMIN_APP_URL: z.string().url().default("http://localhost:5173"),
  USER_APP_URL: z.string().url().default("http://localhost:5174"),
  // Public page that verifies a certificate; the certificate number is appended
  // (<url>/<number>). Printed on certificates as a link and QR code. Default: USER_APP_URL/verify.
  CERTIFICATE_VERIFY_URL: z.string().url().optional(),

  TERMS_VERSION: z.string().default("1.0"),
  PRIVACY_POLICY_VERSION: z.string().default("1.0"),

  // Public base URL of this API, used to build media links (no trailing slash).
  API_PUBLIC_URL: z.string().url().default("http://localhost:3000"),
  // Where uploaded files are kept. Only "local" exists today; S3/R2 can be added as a driver.
  STORAGE_DRIVER: z.enum(["local"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().default("storage"),
  MEDIA_URL_SECRET: z.string().min(32, "MEDIA_URL_SECRET must be at least 32 characters"),
  MEDIA_URL_TTL_MINUTES: z.coerce.number().int().positive().default(240),
  // Lesson videos/documents opened by a student: short-lived and tied to their login.
  MEDIA_VIDEO_URL_TTL_MINUTES: z.coerce.number().int().positive().default(30),
  MAX_VIDEO_UPLOAD_MB: z.coerce.number().int().positive().default(2048),
  MAX_DOCUMENT_UPLOAD_MB: z.coerce.number().int().positive().default(50),
  // Photos and videos students upload as answers to evidence questions.
  MAX_EVIDENCE_VIDEO_MB: z.coerce.number().int().positive().default(200),
  // Automatic captions (OpenAI speech-to-text). Empty key = the feature is switched off.
  OPENAI_API_KEY: z.string().optional().default(""),
  OPENAI_TRANSCRIBE_MODEL: z.string().default("whisper-1"),
  // ffmpeg takes the audio out of long videos before sending; optional (see lib/transcribe.js).
  FFMPEG_PATH: z.string().optional().default(""),
  // ISO 4217 codes admins may price courses in. Change once the payment gateway is chosen.
  SUPPORTED_CURRENCIES: z.string().default("GBP,USD,EUR"),

  // Online payments (Stripe Checkout). Without a secret key the store shows courses but
  // checkout is turned off. Use test keys (sk_test_…) outside production.
  STRIPE_SECRET_KEY: z.string().optional(),
  // Signing secret of the webhook endpoint (whsec_…): Stripe dashboard, or `stripe listen`.
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  // Let Stripe Tax calculate tax at checkout (needs Stripe Tax set up in the dashboard).
  STRIPE_AUTOMATIC_TAX: z.enum(["true", "false"]).default("false"),
  // Development only: checkout skips Stripe and marks the order paid at once. Ignored in production.
  PAYMENTS_TEST_MODE: z.enum(["true", "false"]).default("false"),

  MAIL_TRANSPORT: z.enum(["console", "smtp"]).default("console"),
  MAIL_FROM: z.string().default("3D Golf <no-reply@example.com>"),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().optional(),
  SMTP_SECURE: z.enum(["true", "false"]).default("false"),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  // Background email sending and reminder checks in the API process. Set to "off" and run
  // `npm run notifications:run` on a schedule instead, e.g. when IIS stops idle processes.
  NOTIFICATIONS_WORKER: z.enum(["on", "off"]).default("on"),
  NOTIFICATION_REMINDER_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment configuration:");
  for (const issue of parsed.error.issues) {
    console.error(`  ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}

const env = parsed.data;
env.corsOrigins = env.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean);
env.isProduction = env.NODE_ENV === "production";
env.supportedCurrencies = env.SUPPORTED_CURRENCIES.split(",").map((c) => c.trim().toUpperCase()).filter(Boolean);
env.stripeEnabled = Boolean(env.STRIPE_SECRET_KEY);
env.paymentsTestMode = env.PAYMENTS_TEST_MODE === "true" && !env.isProduction;
if (env.PAYMENTS_TEST_MODE === "true" && env.isProduction) {
  console.warn("PAYMENTS_TEST_MODE is ignored in production.");
}
env.certificateVerifyUrl = (env.CERTIFICATE_VERIFY_URL ?? `${env.USER_APP_URL}/verify`).replace(/\/+$/, "");
env.storageLocalDir =path.resolve(__dirname, "../..", env.STORAGE_LOCAL_DIR);

module.exports = env;
