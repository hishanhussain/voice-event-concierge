import type { Lang } from "@/lib/lang";
import { UI_TEXT } from "@/lib/ui-text";

type Props = {
  lang: Lang;
  onChange: (lang: Lang) => void;
};

/** Switches the UI language. The button is labelled in the language it switches to. */
export function LanguageToggle({ lang, onChange }: Props) {
  const other: Lang = lang === "en" ? "ar" : "en";
  return (
    <button
      type="button"
      lang={other}
      aria-label={UI_TEXT[lang].switchLanguageLabel}
      onClick={() => onChange(other)}
      className="min-h-14 min-w-28 rounded-full border-2 border-teal-800 px-6 text-lg font-semibold text-teal-900 transition-colors hover:bg-teal-50 active:bg-teal-100 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
    >
      {UI_TEXT[lang].switchLanguage}
    </button>
  );
}
