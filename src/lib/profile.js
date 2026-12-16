// Student profile fields: country and profession (required for students).
const { z } = require("zod");

// ISO 3166-1 alpha-2 codes. The apps show the names in the student's language
// (Intl.DisplayNames), so only the codes are stored and validated here.
const COUNTRY_CODES = new Set(
  (
    "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW " +
    "BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI " +
    "FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN " +
    "IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME " +
    "MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF " +
    "PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV " +
    "SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE " +
    "YT ZA ZM ZW"
  ).split(" ")
);

// Stored keys; the apps show the labels in the student's language.
const PROFESSIONS = ["golf_coach", "fitness_coach", "golf_learner", "golf_enthusiast", "biomedical_expert", "other"];

const country = z
  .string()
  .trim()
  .toUpperCase()
  .refine((c) => COUNTRY_CODES.has(c), "Choose a country from the list");
const profession = z.enum(PROFESSIONS, { error: "Choose a profession from the list" });
const professionOther = z.string().trim().max(100);

/**
 * Adds the "Other: please specify" rule to an object schema holding
 * `profession` and `professionOther`. When `partial`, only checks fields that are sent.
 */
function withProfessionRule(schema) {
  return schema.superRefine((v, ctx) => {
    if (v.profession === "other" && !v.professionOther) {
      ctx.addIssue({ code: "custom", path: ["professionOther"], message: "Tell us your profession" });
    }
  });
}

/** True when a student has filled in both required fields. */
const profileComplete = (row) => Boolean(row.country_code && row.profession);

module.exports = { COUNTRY_CODES, PROFESSIONS, country, profession, professionOther, withProfessionRule, profileComplete };
