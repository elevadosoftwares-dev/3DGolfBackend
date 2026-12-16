const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const authenticate = require("../../middleware/authenticate");
const { authLimiter } = require("../../middleware/rateLimit");
const { requestContext } = require("../../lib/http");
const f = require("../../lib/schemas");
const profile = require("../../lib/profile");
const auth = require("./auth.service");

const OK = { message: "OK" };
// Same reply whether or not the email exists, so accounts cannot be discovered.
const IF_EXISTS = { message: "If an account exists for this email, we have sent instructions to it." };

/**
 * Auth routes for one portal. Mounted at /api/admin/auth (admins and instructors)
 * and /api/app/auth (students). Registration exists only on the student portal.
 */
function authRoutes(portal) {
  const router = Router();

  if (portal === "app") {
    router.post(
      "/register",
      authLimiter,
      validate({
        body: profile.withProfessionRule(
          z.object({
            firstName: f.name,
            lastName: f.name,
            email: f.email,
            password: f.password,
            country: profile.country,
            profession: profile.profession,
            professionOther: profile.professionOther.optional(),
            acceptTerms: z.literal(true, { error: "You must accept the terms and privacy policy" }),
            marketingConsent: z.boolean().default(false),
            languageCode: z.string().max(10).optional(),
            timezone: z.string().max(64).optional(),
          })
        ),
      }),
      async (req, res) => {
        const user = await auth.register(req.valid.body, requestContext(req));
        res.status(201).json({ user, message: "Account created. Check your email to verify your address." });
      }
    );

    router.post("/verify-email", authLimiter, validate({ body: z.object({ token: f.token }) }), async (req, res) => {
      await auth.verifyEmail(req.valid.body.token);
      res.json({ message: "Email verified. You can now log in." });
    });

    router.post("/resend-verification", authLimiter, validate({ body: z.object({ email: f.email }) }), async (req, res) => {
      await auth.resendVerification(req.valid.body.email);
      res.json(IF_EXISTS);
    });
  }

  router.post(
    "/login",
    authLimiter,
    validate({ body: z.object({ email: f.email, password: z.string().min(1).max(200) }) }),
    async (req, res) => {
      res.json(await auth.login(req.valid.body, portal, requestContext(req)));
    }
  );

  router.post("/refresh", validate({ body: z.object({ refreshToken: z.string().min(1).max(200) }) }), async (req, res) => {
    res.json(await auth.refresh(req.valid.body.refreshToken, requestContext(req)));
  });

  router.post("/logout", authenticate, async (req, res) => {
    await auth.logout(req.user.sessionId);
    res.json(OK);
  });

  router.post("/forgot-password", authLimiter, validate({ body: z.object({ email: f.email }) }), async (req, res) => {
    await auth.forgotPassword(req.valid.body.email, portal);
    res.json(IF_EXISTS);
  });

  router.post(
    "/reset-password",
    authLimiter,
    validate({ body: z.object({ token: f.token, password: f.password }) }),
    async (req, res) => {
      await auth.resetPassword(req.valid.body, requestContext(req));
      res.json({ message: "Password updated. Please log in with your new password." });
    }
  );

  router.post(
    "/accept-invite",
    authLimiter,
    validate({ body: z.object({ token: f.token, password: f.password }) }),
    async (req, res) => {
      await auth.acceptInvite(req.valid.body, requestContext(req));
      res.json({ message: "Password set. You can now log in." });
    }
  );

  router.post("/confirm-email-change", authLimiter, validate({ body: z.object({ token: f.token }) }), async (req, res) => {
    await auth.confirmEmailChange(req.valid.body.token, requestContext(req));
    res.json({ message: "Email address updated." });
  });

  return router;
}

module.exports = authRoutes;
