import type { Lang } from "@/lib/lang";
import type { SourcePassage } from "@/lib/stream";
import { SOURCE_FILE_NAMES } from "@/lib/ui-text";

const REF_WORDS = {
  session: { en: "Session", ar: "الجلسة" },
  speaker: { en: "Speaker", ar: "المتحدث" },
  booth: { en: "Booth", ar: "الجناح" },
  exhibitor: { en: "Exhibitor", ar: "العارض" },
  question: { en: "Question", ar: "السؤال" },
  page: { en: "Page", ar: "صفحة" },
} as const;

/**
 * How a passage is labelled on its chip and card: the data file's friendly
 * name and a short reference (session id, booth, FAQ number, PDF page).
 * The ref formats come from ingest/chunkers.py.
 */
export function describeSource(p: Pick<SourcePassage, "file" | "ref" | "content">, lang: Lang) {
  const fileName = SOURCE_FILE_NAMES[p.file]?.[lang] ?? p.file;
  const w = (k: keyof typeof REF_WORDS) => REF_WORDS[k][lang];
  let ref = p.ref;
  switch (p.file) {
    case "agenda.csv":
      ref = `${w("session")} ${p.ref}`;
      break;
    case "speakers.md":
      ref = `${w("speaker")} ${p.ref}`;
      break;
    case "exhibitors.csv": {
      // The ref is the exhibitor id (E14); visitors look for the booth (B04).
      const booth = /\bbooth ([A-Z]{1,3}\d{1,3})\b/.exec(p.content)?.[1];
      ref = booth ? `${w("booth")} ${booth}` : `${w("exhibitor")} ${p.ref}`;
      break;
    }
    case "faqs.md": {
      const n = /^FAQ (\d+)$/.exec(p.ref)?.[1];
      if (n) ref = `${w("question")} ${n}`;
      break;
    }
    case "venue-guide.pdf": {
      const m = /^page (\d+): (.+)$/.exec(p.ref);
      if (m) ref = `${w("page")} ${m[1]} · ${m[2]}`;
      break;
    }
  }
  return { fileName, ref };
}
