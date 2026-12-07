// Non-Latin text in PDFs (certificates, receipts).
//
// pdfkit's built-in fonts (Helvetica, Times) only cover WinAnsi (Western European)
// characters. unicodeFonts(doc) keeps the built-in fonts for text they can draw, so
// existing documents look the same, and switches to the bundled Noto fonts
// (assets/fonts, SIL Open Font License) for text they can't: Tamil, Greek, Cyrillic,
// Central European letters and so on. Text mixing Tamil with Latin letters is drawn in
// runs, because the Tamil font has no Latin letters.
const fs = require("fs");
const path = require("path");

const FONT_DIR = path.join(__dirname, "../../assets/fonts");
const FILES = {
  "U-Sans": "NotoSans-Regular.ttf",
  "U-SansBold": "NotoSans-Bold.ttf",
  "U-SerifBoldItalic": "NotoSerif-BoldItalic.ttf",
  "U-Tamil": "NotoSansTamil-Regular.ttf",
  "U-TamilBold": "NotoSansTamil-Bold.ttf",
};
const available = Object.fromEntries(
  Object.entries(FILES)
    .map(([name, file]) => [name, path.join(FONT_DIR, file)])
    .filter(([, file]) => fs.existsSync(file))
);

// WinAnsi = Latin-1 plus these extra characters (Windows-1252).
const WIN_ANSI_EXTRA = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");
const isWinAnsi = (s) => {
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c === 10 || c === 13 || c === 9) continue;
    if (c >= 0x20 && c <= 0x7e) continue;
    if (c >= 0xa0 && c <= 0xff) continue;
    if (WIN_ANSI_EXTRA.has(ch)) continue;
    return false;
  }
  return true;
};

const TAMIL = /[஀-௿]/;
const LATIN_LETTER = /[A-Za-zÀ-ɏ]/;

/** The bundled font to use instead of `builtIn` for this text, or null to keep `builtIn`. */
function fallbackFont(builtIn, text, { tamil } = {}) {
  const bold = /Bold/.test(builtIn);
  const pick = tamil ?? TAMIL.test(text) ? (bold ? "U-TamilBold" : "U-Tamil") : /^Times/.test(builtIn) && bold ? "U-SerifBoldItalic" : bold ? "U-SansBold" : "U-Sans";
  return available[pick] ? pick : null;
}

/**
 * Splits text that mixes Tamil and Latin letters into runs, each drawable by one font.
 * Spaces, digits and punctuation stay with the run they are in.
 */
function scriptRuns(text) {
  const runs = [];
  for (const ch of text) {
    const kind = TAMIL.test(ch) ? "tamil" : LATIN_LETTER.test(ch) ? "latin" : null;
    const last = runs[runs.length - 1];
    if (!last || (kind && last.kind && kind !== last.kind)) runs.push({ kind, text: ch });
    else {
      last.text += ch;
      last.kind ??= kind;
    }
  }
  return runs;
}

/**
 * Makes doc.text / widthOfString / heightOfString fall back to the bundled fonts when the
 * current built-in font can't draw the text. Call once, right after creating the document.
 * @param {import("pdfkit")} doc
 */
function unicodeFonts(doc) {
  for (const [name, file] of Object.entries(available)) doc.registerFont(name, file);
  const setFont = doc.font.bind(doc);
  let current = "Helvetica";
  doc.font = (name, ...rest) => {
    if (typeof name === "string") current = name;
    return setFont(name, ...rest);
  };

  // pdfkit measures text (widthOfString) while drawing it; while a fallback font is in
  // use, those inner calls must go straight through instead of switching fonts again.
  let busy = false;
  const inFont = (name, fn) => {
    const keep = current;
    busy = true;
    setFont(name);
    try {
      return fn();
    } finally {
      setFont(keep);
      busy = false;
    }
  };

  const text = doc.text.bind(doc);
  doc.text = (str, ...args) => {
    const s = str == null ? "" : String(str);
    if (busy || isWinAnsi(s) || !available["U-Sans"]) return text(str, ...args);
    const mixed = TAMIL.test(s) && LATIN_LETTER.test(s);
    if (!mixed) {
      const alt = fallbackFont(current, s);
      return alt ? inFont(alt, () => text(s, ...args)) : text(str, ...args);
    }
    // Mixed Tamil and Latin: draw run by run as one continued paragraph.
    const runs = scriptRuns(s);
    const optsIndex = args.findIndex((a) => a && typeof a === "object");
    const opts = optsIndex >= 0 ? args[optsIndex] : {};
    const position = args.slice(0, optsIndex >= 0 ? optsIndex : args.length);
    const finalContinued = Boolean(opts.continued);
    const fontOf = (run) => (run.kind === "tamil" ? fallbackFont(current, run.text, { tamil: true }) : isWinAnsi(run.text) ? current : fallbackFont(current, run.text, { tamil: false })) || current;

    // pdfkit misplaces centred / right-aligned text whose font changes mid-line, so a
    // line that fits is placed run by run here.
    const [x, y] = position;
    if ((opts.align === "center" || opts.align === "right") && typeof x === "number" && typeof y === "number" && opts.width && !finalContinued) {
      const sizes = runs.map((run) => inFont(fontOf(run), () => ({ w: width(run.text, opts), h: height(run.text, { ...opts, width: undefined }) })));
      const total = sizes.reduce((sum, s) => sum + s.w, 0);
      if (total <= opts.width) {
        let cx = x + (opts.align === "center" ? (opts.width - total) / 2 : opts.width - total);
        busy = true;
        try {
          runs.forEach((run, i) => {
            setFont(fontOf(run));
            text(run.text, cx, y, { lineBreak: false, characterSpacing: opts.characterSpacing });
            cx += sizes[i].w;
          });
        } finally {
          setFont(current);
          busy = false;
        }
        doc.x = x;
        doc.y = y + Math.max(...sizes.map((s) => s.h));
        return doc;
      }
    }

    busy = true;
    try {
      runs.forEach((run, i) => {
        const last = i === runs.length - 1;
        const font = run.kind === "tamil" ? fallbackFont(current, run.text, { tamil: true }) : isWinAnsi(run.text) ? current : fallbackFont(current, run.text, { tamil: false });
        const runOpts = i === 0 ? { ...opts, continued: last ? finalContinued : true } : { continued: last ? finalContinued : true };
        setFont(font || current);
        if (i === 0) text(run.text, ...position, runOpts);
        else text(run.text, runOpts);
      });
    } finally {
      setFont(current);
      busy = false;
    }
    return doc;
  };

  const width = doc.widthOfString.bind(doc);
  doc.widthOfString = (str, ...args) => {
    const s = str == null ? "" : String(str);
    if (busy || isWinAnsi(s) || !available["U-Sans"]) return width(str, ...args);
    return scriptRuns(s).reduce((sum, run) => {
      const font = run.kind === "tamil" ? fallbackFont(current, run.text, { tamil: true }) : isWinAnsi(run.text) ? current : fallbackFont(current, run.text, { tamil: false });
      return sum + inFont(font || current, () => width(run.text, ...args));
    }, 0);
  };

  const height = doc.heightOfString.bind(doc);
  doc.heightOfString = (str, ...args) => {
    const s = str == null ? "" : String(str);
    if (busy || isWinAnsi(s) || !available["U-Sans"]) return height(str, ...args);
    const alt = fallbackFont(current, s, { tamil: TAMIL.test(s) && !LATIN_LETTER.test(s) });
    return alt ? inFont(alt, () => height(s, ...args)) : height(str, ...args);
  };
  return doc;
}

module.exports = { unicodeFonts, isWinAnsi, scriptRuns };
