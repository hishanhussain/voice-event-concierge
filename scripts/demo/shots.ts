/**
 * The demo video's questions and captions (PLAN.md M16 shot list). Shared by
 * make-clips.ts, record.ts and edit.ts.
 *
 * Each clip is one spoken question, made once by the app's own /api/tts (Groq
 * Orpheus, free). record.ts plays it into the kiosk as if it were the mic.
 */
export type Lang = "en" | "ar";

export type Clip = { id: string; lang: Lang; text: string };

export const CLIPS: Clip[] = [
  { id: "en-parking", lang: "en", text: "Where can I park, and how much does it cost?" },
  { id: "en-book", lang: "en", text: "Please book me a seat at the Prompt clinic workshop." },
  { id: "en-yes", lang: "en", text: "Yes, please." },
  { id: "en-hotel", lang: "en", text: "Can you recommend a hotel near the venue?" },
  { id: "ar-doors", lang: "ar", text: "متى تفتح الأبواب يوم السابع عشر من مارس؟" },
];

/** Caption shown during each shot (burned in by edit.ts). */
export const CAPTIONS = {
  attract: "A voice concierge for a tech summit · English and Arabic",
  "en-parking": "Asked by voice → Whisper → hybrid search → spoken answer with sources",
  source: "Every fact is cited: tap [1] to see the passage it came from",
  "en-book": "The model can only propose a booking: it reads the details back",
  "en-yes": "The seat is booked only after the visitor says yes",
  "en-hotel": "Not in the event data → it says so and points to the Help Desk",
  "ar-doors": "Arabic: right-to-left screen, answer spoken in Arabic",
  eval: "40-question eval: 35/40 correct, 10/10 refusals, $0 per answer",
  end: "",
} as const;

export type ShotId = keyof typeof CAPTIONS;

export type Marker = { shot: ShotId; start: number; end: number };

/** A pause between questions, cut out by edit.ts. */
export type Gap = { start: number; end: number };

/**
 * Seconds of pause before each new question. Voyage allows 3 embedding
 * requests a minute without a card; 30 s apart keeps it at 2.
 */
export const QUESTION_GAP_SECONDS = 30;

export const OUT_DIR = "scripts/demo/out";
export const CLIP_DIR = "scripts/demo/clips";
