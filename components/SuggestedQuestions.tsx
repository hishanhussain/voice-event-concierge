import { dirFor, type Lang } from "@/lib/lang";
import { SUGGESTED_QUESTIONS, UI_TEXT } from "@/lib/ui-text";

type Props = {
  lang: Lang;
  onAsk: (question: string) => void;
};

/** Six tappable starter questions in the UI language. On a phone they are one row that scrolls sideways. */
export function SuggestedQuestions({ lang, onAsk }: Props) {
  return (
    <section aria-labelledby="suggestions-title" className="flex flex-col gap-3">
      <h2 id="suggestions-title" className="text-sm font-semibold uppercase tracking-wide text-stone-600">
        {UI_TEXT[lang].suggestionsTitle}
      </h2>
      <ul className="-mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:mx-0 sm:grid sm:grid-cols-2 sm:overflow-visible sm:px-0 sm:pb-0 landscape:grid-cols-1">
        {SUGGESTED_QUESTIONS[lang].map((q) => (
          <li key={q} className="flex shrink-0 snap-start sm:shrink">
            <button
              type="button"
              lang={lang}
              dir={dirFor(lang)}
              onClick={() => onAsk(q)}
              className="min-h-14 w-full rounded-2xl border border-stone-300 bg-white px-4 py-2 text-start text-base leading-snug max-sm:max-w-[70vw] sm:px-5 sm:py-3 sm:text-lg shadow-sm transition-colors hover:border-teal-700 active:bg-teal-50 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
            >
              {q}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
