// Expiring, signed media links: <API>/api/media/<id>?exp=<unix seconds>&dl=<0|1>&sig=<hmac>
//
// <video>, <img> and download links cannot send an Authorization header, so access is
// granted by the signature instead. Links expire, which stops students sharing them.
// The expiry is rounded up to the next 15 minutes so the same file gets the same URL
// for a while, which lets browsers cache it.
const crypto = require("crypto");
const env = require("../config/env");

const ROUND_SECONDS = 15 * 60;

const sign = (id, exp, dl) =>
  crypto.createHmac("sha256", env.MEDIA_URL_SECRET).update(`${id}.${exp}.${dl}`).digest("base64url");

/**
 * @param {string} assetId
 * @param {{ download?: boolean }} [options] download: send as an attachment
 * @returns {{ url: string, expiresAt: string }}
 */
function signedMediaUrl(assetId, { download = false } = {}) {
  const min = Math.floor(Date.now() / 1000) + env.MEDIA_URL_TTL_MINUTES * 60;
  const exp = Math.ceil(min / ROUND_SECONDS) * ROUND_SECONDS;
  const dl = download ? 1 : 0;
  return {
    url: `${env.API_PUBLIC_URL}/api/media/${assetId}?exp=${exp}&dl=${dl}&sig=${sign(assetId, exp, dl)}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/** True when the signature matches and the link has not expired. */
function verifyMediaSignature(assetId, exp, dl, sig) {
  if (!Number.isInteger(exp) || exp * 1000 < Date.now()) return false;
  const expected = Buffer.from(sign(assetId, exp, dl));
  const given = Buffer.from(String(sig));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

module.exports = { signedMediaUrl, verifyMediaSignature };
