// Helpers for content stored with a `translations` object ({ "<language code>": { ...fields } })
// next to its default text, and for the few fixed words the server itself prints (emails,
// certificate and receipt PDFs).
const { badRequest } = require("./errors");

/** The student's preferred language code, or null. */
async function userLanguage(db, userId) {
  if (!userId) return null;
  const { rows } = await db.query("SELECT language_code FROM user_preferences WHERE user_id = $1", [userId]);
  return rows[0]?.language_code ?? null;
}

/**
 * `base` with the translated `fields` for `lang` laid over it. A field without a translation
 * (missing or empty) keeps the default text.
 */
function localise(base, translations, lang, fields) {
  const t = lang && translations ? translations[lang] : null;
  if (!t) return base;
  const out = { ...base };
  for (const f of fields) {
    const v = t[f];
    if (typeof v === "string" && v.trim() !== "") out[f] = v;
  }
  return out;
}

/** Throws unless `code` is an active language. */
async function assertActiveLanguage(db, code) {
  const { rows } = await db.query("SELECT 1 FROM languages WHERE code = $1 AND is_active", [code]);
  if (!rows[0]) throw badRequest("LANGUAGE_NOT_FOUND", "This language isn't available. Add or activate it under Languages.");
}

// Fixed words printed by the server. Languages without an entry use English.
const PHRASES = {
  en: {
    true: "True",
    false: "False",
    passed: "Passed",
    notPassed: "Not passed",
    anyTime: "any time",
    noExpiry: "no expiry date",
    noDeadline: "no deadline",
    noEndDate: "no end date",
    unlimited: "unlimited",
    method_bank_transfer: "Bank transfer",
    method_cash: "Cash",
    method_card: "Card",
    method_cheque: "Cheque",
    method_complimentary: "Complimentary",
    method_other: "Other",
    method_online: "Online payment",
    retakeFee: "Retake fee",
    // Certificate PDF
    certifyThat: "This is to certify that",
    course: "Course",
    awarded: "Awarded",
    validUntil: "Valid until",
    noExpiryPdf: "No expiry",
    certificateId: "Certificate ID",
    verifyCertificate: "Verify this certificate:",
    // Receipt PDF
    receipt: "Receipt",
    receiptRefunded: "Receipt (refunded)",
    order: "Order",
    datePaid: "Date paid",
    billedTo: "Billed to",
    paymentReference: "Payment reference",
    freeWithCoupon: "Free with coupon",
    amount: "Amount",
    coupon: "Coupon",
    subtotal: "Subtotal",
    discount: "Discount",
    tax: "Tax",
    totalPaid: "Total paid",
    refunded: "Refunded",
    receiptFooter: "Thank you for learning with 3D Golf Decoded. Keep this receipt for your records. Card payments are processed by Stripe.",
    // Support "usually answer within …" ({n} = number)
    oneDay: "1 day",
    days: "{n} days",
    // Weekly progress email, one line per course
    progressLine: "{title}: {percent}% done ({done} of {total} lessons)",
    oneHour: "1 hour",
    hours: "{n} hours",
  },
  ta: {
    true: "சரி",
    false: "தவறு",
    passed: "தேர்ச்சி",
    notPassed: "தேர்ச்சி இல்லை",
    anyTime: "எப்போது வேண்டுமானாலும்",
    noExpiry: "காலாவதி தேதி இல்லை",
    noDeadline: "கடைசி தேதி இல்லை",
    noEndDate: "முடிவுத் தேதி இல்லை",
    unlimited: "வரம்பற்றது",
    method_bank_transfer: "வங்கிப் பரிமாற்றம்",
    method_cash: "ரொக்கம்",
    method_card: "அட்டை",
    method_cheque: "காசோலை",
    method_complimentary: "இலவசம்",
    method_other: "பிற",
    method_online: "ஆன்லைன் கட்டணம்",
    retakeFee: "மறுதேர்வுக் கட்டணம்",
    certifyThat: "இதன் மூலம் சான்றளிக்கப்படுவது",
    course: "பாடநெறி",
    awarded: "வழங்கப்பட்டது",
    validUntil: "செல்லுபடியாகும் வரை",
    noExpiryPdf: "காலாவதி இல்லை",
    certificateId: "சான்றிதழ் எண்",
    verifyCertificate: "இந்தச் சான்றிதழைச் சரிபார்க்க:",
    receipt: "ரசீது",
    receiptRefunded: "ரசீது (பணம் திருப்பித் தரப்பட்டது)",
    order: "ஆர்டர்",
    datePaid: "செலுத்திய தேதி",
    billedTo: "பெறுநர்",
    paymentReference: "கட்டணக் குறிப்பு எண்",
    freeWithCoupon: "கூப்பன் மூலம் இலவசம்",
    amount: "தொகை",
    coupon: "கூப்பன்",
    subtotal: "கூட்டுத்தொகை",
    discount: "தள்ளுபடி",
    tax: "வரி",
    totalPaid: "செலுத்திய மொத்தம்",
    refunded: "திருப்பித் தரப்பட்டது",
    receiptFooter: "3D Golf Decoded உடன் கற்றதற்கு நன்றி. இந்த ரசீதை உங்கள் பதிவுக்காக வைத்துக்கொள்ளுங்கள். அட்டைக் கட்டணங்கள் Stripe மூலம் செயலாக்கப்படுகின்றன.",
    // Tamil adds "within" to the word itself, so the Tamil template has no separate "within".
    oneDay: "1 நாளுக்குள்",
    days: "{n} நாட்களுக்குள்",
    progressLine: "{title}: {percent}% முடிந்தது ({total} பாடங்களில் {done})",
    oneHour: "1 மணி நேரத்திற்குள்",
    hours: "{n} மணி நேரத்திற்குள்",
  },
  hi: {
    true: "सही",
    false: "गलत",
    passed: "पास",
    notPassed: "पास नहीं",
    anyTime: "कभी भी",
    noExpiry: "कोई समाप्ति तिथि नहीं",
    noDeadline: "कोई अंतिम तिथि नहीं",
    noEndDate: "कोई अंतिम तिथि नहीं",
    unlimited: "असीमित",
    method_bank_transfer: "बैंक ट्रांसफ़र",
    method_cash: "नकद",
    method_card: "कार्ड",
    method_cheque: "चेक",
    method_complimentary: "निःशुल्क",
    method_other: "अन्य",
    method_online: "ऑनलाइन भुगतान",
    retakeFee: "पुनः परीक्षा शुल्क",
    certifyThat: "यह प्रमाणित किया जाता है कि",
    course: "कोर्स",
    awarded: "प्रदान किया गया",
    validUntil: "तक मान्य",
    noExpiryPdf: "कोई समाप्ति नहीं",
    certificateId: "प्रमाणपत्र आईडी",
    verifyCertificate: "इस प्रमाणपत्र को सत्यापित करें:",
    receipt: "रसीद",
    receiptRefunded: "रसीद (रिफ़ंड किया गया)",
    order: "ऑर्डर",
    datePaid: "भुगतान की तिथि",
    billedTo: "बिल प्राप्तकर्ता",
    paymentReference: "भुगतान संदर्भ",
    freeWithCoupon: "कूपन के साथ मुफ़्त",
    amount: "राशि",
    coupon: "कूपन",
    subtotal: "उप-योग",
    discount: "छूट",
    tax: "कर",
    totalPaid: "कुल भुगतान",
    refunded: "रिफ़ंड किया गया",
    receiptFooter: "3D Golf Decoded के साथ सीखने के लिए धन्यवाद। यह रसीद अपने रिकॉर्ड के लिए रखें। कार्ड भुगतान Stripe द्वारा प्रोसेस किए जाते हैं।",
    oneDay: "1 दिन",
    days: "{n} दिन",
    progressLine: "{title}: {percent}% पूरा ({total} में से {done} पाठ)",
    oneHour: "1 घंटे",
    hours: "{n} घंटे",
  },
};

/** A fixed phrase in `lang` (English when there is no translation). */
const phrase = (lang, key) => PHRASES[lang]?.[key] ?? PHRASES.en[key] ?? key;

/** Locale for Intl formatting of a language code (Tamil and Hindi use India's conventions). */
const locale = (lang) => ({ ta: "ta-IN", hi: "hi-IN", en: "en-GB" })[lang] ?? lang ?? "en-GB";

module.exports = { userLanguage, localise, assertActiveLanguage, phrase, locale, PHRASES };
