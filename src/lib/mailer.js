// Mail transport. MAIL_TRANSPORT=console prints emails to the terminal (development and
// tests); MAIL_TRANSPORT=smtp sends through any SMTP provider. Emails are not sent from here
// directly: they are queued (src/modules/notifications) and the worker calls sendMail.
const nodemailer = require("nodemailer");
const env = require("../config/env");

let transporter = null;
if (env.MAIL_TRANSPORT === "smtp") {
  transporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE === "true",
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
  });
}

/**
 * Sends one email. Throws when the provider refuses it, so the worker can retry.
 * @returns {Promise<{ messageId: string | null, response: string | null }>}
 */
async function sendMail({ to, subject, text }) {
  if (!transporter) {
    console.log(`\n--- email (console transport) ---\nTo: ${to}\nSubject: ${subject}\n\n${text}\n---------------------------------\n`);
    return { messageId: null, response: "console" };
  }
  const info = await transporter.sendMail({ from: env.MAIL_FROM, to, subject, text });
  if (info.rejected?.length) throw new Error(`Rejected by the mail server: ${info.rejected.join(", ")}`);
  return { messageId: info.messageId ?? null, response: info.response ?? null };
}

module.exports = { sendMail };
