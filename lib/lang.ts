/**
 * Minimal language check for M4: Arabic script means Arabic, anything else
 * English. M5 extends this file and adds tests/lang.test.ts.
 */

export type Lang = "en" | "ar";

const ARABIC_SCRIPT = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/;

export function detectLang(text: string): Lang {
  return ARABIC_SCRIPT.test(text) ? "ar" : "en";
}
