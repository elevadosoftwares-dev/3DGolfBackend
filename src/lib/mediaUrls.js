// Expiring, signed media links:
//   <API>/api/media/<id>?exp=<unix seconds>&dl=<0|1>&sig=<hmac>
//   <API>/api/media/<id>?exp=...&dl=0&s=<session id>&sig=<hmac>   (student lesson media)
//
// <video>, <img> and download links cannot send an Authorization header, so access is
// granted by the signature instead. Links expire, which stops students sharing them.
// Lesson videos and documents opened by a student also carry their login session (`s`):
// the link stops working as soon as that session ends (log out, "sign out everywhere",
// account deactivated), and it lives only MEDIA_VIDEO_URL_TTL_MINUTES.
// The expiry is rounded up to the next 15 minutes so the same file gets the
// same URL for a while, which lets browsers cache it.
const crypto = require("crypto");
const env = require("../config/env");

const ROUND_SECONDS = 15 * 60;

const sign = (id, exp, dl, sid) =>
  crypto
    .createHmac("sha256", env.MEDIA_URL_SECRET)
    .update(sid ? `${id}.${exp}.${dl}.${sid}` : `${id}.${exp}.${dl}`)
    .digest("base64url");

/**
 * @param {string} assetId
 * @param {{ download?: boolean, sessionId?: string }} [options]
 *   download: send as an attachment; sessionId: tie the link to this login session
 * @returns {{ url: string, expiresAt: string }}
 */
function signedMediaUrl(assetId, { download = false, sessionId } = {}) {
  const ttl = sessionId ? env.MEDIA_VIDEO_URL_TTL_MINUTES : env.MEDIA_URL_TTL_MINUTES;
  const min = Math.floor(Date.now() / 1000) + ttl * 60;
  const exp = Math.ceil(min / ROUND_SECONDS) * ROUND_SECONDS;
  const dl = download ? 1 : 0;
  const s = sessionId ? `&s=${sessionId}` : "";
  return {
    url: `${env.API_PUBLIC_URL}/api/media/${assetId}?exp=${exp}&dl=${dl}${s}&sig=${sign(assetId, exp, dl, sessionId)}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/** True when the signature matches and the link has not expired. */
function verifyMediaSignature(assetId, exp, dl, sig, sessionId) {
  if (!Number.isInteger(exp) || exp * 1000 < Date.now()) return false;
  const expected = Buffer.from(sign(assetId, exp, dl, sessionId));
  const given = Buffer.from(String(sig));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

module.exports = { signedMediaUrl, verifyMediaSignature };
