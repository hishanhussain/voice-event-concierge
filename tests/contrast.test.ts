import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WCAG AA contrast for the kiosk's colour pairs (M11). Colours are read from
 * Tailwind's own theme.css (oklch), converted to sRGB, and checked with the
 * WCAG 2 formula: 4.5:1 for text, 3:1 for icons, borders and focus rings.
 * When a component gets a new text colour on a new background, add the pair.
 */

const THEME = readFileSync(fileURLToPath(new URL("../node_modules/tailwindcss/theme.css", import.meta.url)), "utf8");

type Rgb = [number, number, number]; // gamma-encoded sRGB, 0..1

function oklchToRgb(l: number, c: number, hDeg: number): Rgb {
  const h = (hDeg * Math.PI) / 180;
  const a = c * Math.cos(h);
  const b = c * Math.sin(h);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ];
  const encode = (x: number) => {
    const v = Math.min(1, Math.max(0, x));
    return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  };
  return linear.map(encode) as Rgb;
}

function hex(value: string): Rgb {
  const n = Number.parseInt(value.slice(1), 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** A Tailwind colour name ("teal-800", "white") or a hex value. */
function color(name: string): Rgb {
  if (name.startsWith("#")) return hex(name);
  if (name === "white") return [1, 1, 1];
  const m = THEME.match(new RegExp(`--color-${name}:\\s*oklch\\(([\\d.]+)%\\s+([\\d.]+)\\s+([\\d.]+)\\)`));
  if (!m) throw new Error(`colour ${name} not in theme.css`);
  return oklchToRgb(Number(m[1]) / 100, Number(m[2]), Number(m[3]));
}

/** "white/70 over #f7f3ec": alpha blending as the browser does it, in sRGB. */
function resolve(spec: string): Rgb {
  const over = spec.split(" over ");
  if (over.length === 1) return color(spec);
  const [top, base] = over as [string, string];
  const [name, pct] = top.split("/") as [string, string];
  const alpha = Number(pct) / 100;
  const fg = color(name);
  const bg = resolve(base);
  return fg.map((v, i) => v * alpha + (bg[i] as number) * (1 - alpha)) as Rgb;
}

function luminance([r, g, b]: Rgb): number {
  const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrast(fg: string, bg: string): number {
  const [hi, lo] = [luminance(resolve(fg)), luminance(resolve(bg))].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const PAGE = "#f7f3ec";
const HEADER = `white/70 over ${PAGE}`;
const BOOKING = "teal-50/60 over white";
const TEXT = 4.5;
const UI = 3;

/** [foreground, background, minimum, where] */
const PAIRS: [string, string, number, string][] = [
  // chat screen
  ["stone-900", PAGE, TEXT, "body text, welcome title"],
  ["stone-600", PAGE, TEXT, "welcome body, suggestions heading"],
  ["teal-800", HEADER, TEXT, "Concierge label"],
  ["stone-600", HEADER, TEXT, "event dates"],
  ["stone-700", HEADER, TEXT, "Start over"],
  ["teal-900", "white", TEXT, "language toggle (off), fullscreen button"],
  ["white", "teal-800", TEXT, "language toggle (on), Ask, question bubble, source numbers"],
  ["stone-900", "white", TEXT, "answer text, suggestions"],
  ["stone-600", "white", TEXT, "searching / writing, sources heading, source file"],
  ["stone-500", "white", TEXT, "input placeholder"],
  ["stone-700", "white", TEXT, "voice status line"],
  ["amber-800", "white", TEXT, "question too long"],
  ["teal-900", "teal-50", TEXT, "citation chip"],
  ["amber-950", "amber-50", TEXT, "error message"],
  ["white", "amber-900", TEXT, "Try again"],
  ["white", "stone-950", TEXT, "speaking caption"],
  ["teal-100", "stone-950", TEXT, "caption label"],
  // booking card
  ["teal-800", BOOKING, TEXT, "booking title"],
  ["stone-600", BOOKING, TEXT, "booking labels and hints"],
  ["stone-900", BOOKING, TEXT, "booking details"],
  ["amber-950", "amber-100", TEXT, "booking error"],
  ["white", "teal-700", TEXT, "Confirm while booking"],
  ["stone-800", "white", TEXT, "Cancel"],
  ["teal-900", "white", TEXT, "You're booked"],
  // hand-off card
  ["stone-900", "white", TEXT, "hand-off title"],
  ["stone-600", "white", TEXT, "hand-off text"],
  // attract screen
  ["white", "teal-950", TEXT, "attract title and questions"],
  ["teal-100", "teal-950", TEXT, "attract hint and status"],
  ["white", "teal-900", TEXT, "attract example question"],
  ["teal-950", "white", TEXT, "attract start buttons"],
  // icons, borders, focus rings (3:1)
  ["white", "teal-800", UI, "mic icon"],
  ["white", "rose-700", UI, "mic icon while recording"],
  ["white", "stone-500", UI, "mic icon while transcribing"],
  ["teal-700", PAGE, UI, "focus ring"],
  ["teal-800", "white", UI, "language toggle border"],
  ["white", "teal-950", UI, "attract mic ring"],
];

describe("WCAG AA contrast", () => {
  it("reads colours from Tailwind's theme", () => {
    expect(contrast("white", "#000000")).toBeCloseTo(21, 5);
    expect(contrast("white", "white")).toBeCloseTo(1, 5);
    // stone-400 placeholder text was too light before M11
    expect(contrast("stone-400", "white")).toBeLessThan(TEXT);
  });

  it.each(PAIRS)("%s on %s is at least %s:1 (%s)", (fg, bg, min) => {
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(min);
  });
});
