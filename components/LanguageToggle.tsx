import { LANGS, type Lang } from "@/lib/lang";
import { LANGUAGE_NAMES, UI_TEXT } from "@/lib/ui-text";

type Props = {
  lang: Lang;
  onChange: (lang: Lang) => void;
};

/**
 * EN / عربي. Switches the UI language: layout direction, labels, suggested
 * questions and the language the browser's speech recognition listens in.
 * Answers still follow the language of each question.
 */
export function LanguageToggle({ lang, onChange }: Props) {
  return (
    <div
      role="group"
      aria-label={UI_TEXT[lang].languageLabel}
      className="flex shrink-0 rounded-full border-2 border-teal-800 bg-white p-0.5"
    >
      {LANGS.map((l) => (
        <button
          key={l}
          type="button"
          lang={l}
          aria-pressed={l === lang}
          onClick={() => onChange(l)}
          className={`min-h-11 min-w-14 rounded-full px-3 text-base font-semibold sm:min-h-14 sm:min-w-20 sm:px-5 sm:text-lg transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700 ${
            l === lang ? "bg-teal-800 text-white" : "text-teal-900 hover:bg-teal-50 active:bg-teal-100"
          }`}
        >
          {LANGUAGE_NAMES[l]}
        </button>
      ))}
    </div>
  );
}
