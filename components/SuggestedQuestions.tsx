import { dirFor, type Lang } from "@/lib/lang";
import { SUGGESTED_QUESTIONS, UI_TEXT } from "@/lib/ui-text";

type Props = {
  lang: Lang;
  onAsk: (question: string) => void;
};

/** Six tappable starter questions in the UI language. */
export function SuggestedQuestions({ lang, onAsk }: Props) {
  return (
    <section aria-labelledby="suggestions-title" className="flex flex-col gap-3">
      <h2 id="suggestions-title" className="text-sm font-semibold uppercase tracking-wide text-stone-600">
        {UI_TEXT[lang].suggestionsTitle}
      </h2>
      <ul className="grid grid-cols-2 gap-3 landscape:grid-cols-1">
        {SUGGESTED_QUESTIONS[lang].map((q) => (
          <li key={q} className="flex">
            <button
              type="button"
              lang={lang}
              dir={dirFor(lang)}
              onClick={() => onAsk(q)}
              className="min-h-14 w-full rounded-2xl border border-stone-300 bg-white px-5 py-3 text-start text-lg leading-snug shadow-sm transition-colors hover:border-teal-700 active:bg-teal-50 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
            >
              {q}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
