// Reusable zod field schemas.
const { z } = require("zod");

const email = z.string().trim().toLowerCase().max(255).pipe(z.email("Enter a valid email address"));

// bcrypt only uses the first 72 bytes, so longer passwords are rejected.
const password = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .refine((p) => Buffer.byteLength(p, "utf8") <= 72, "Password is too long")
  .refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), "Password must contain letters and numbers");

const name = z.string().trim().min(1, "Required").max(100);
const phone = z.string().trim().max(30).regex(/^[+\d\s()-]*$/, "Invalid phone number");
const uuid = z.uuid("Invalid id");
const languageCode = z.string().trim().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/, "Invalid language code");
const token = z.string().min(20).max(200);

module.exports = { email, password, name, phone, uuid, token, languageCode };
