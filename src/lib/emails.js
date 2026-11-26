// Account emails. Called once the account change is saved; each one is queued (the text is
// the editable template, see src/modules/notifications) and the worker sends it straight away.
// Links point at the frontend for the user's portal, which reads the token from the URL and
// calls the matching API endpoint.
const { query } = require("../config/db");
const { appUrlFor } = require("../modules/notifications/queue");
const { account } = require("../modules/notifications/notify");

const db = { query };
const link = (role, page, token) => `${appUrlFor(role)}/${page}?token=${encodeURIComponent(token)}`;

module.exports = {
  verification: (user, token) => account.verification(db, user, link(user.role, "verify-email", token)),
  passwordReset: (user, token) => account.passwordReset(db, user, link(user.role, "reset-password", token)),
  passwordChanged: (user) => account.passwordChanged(db, user),
  invitation: (user, token) => account.invitation(db, user, link(user.role, "accept-invite", token)),
  emailChange: (user, newEmail, token) => account.emailChange(db, user, newEmail, link(user.role, "confirm-email-change", token)),
  emailChanged: (user, oldEmail) => account.emailChanged(db, user, oldEmail),
};
