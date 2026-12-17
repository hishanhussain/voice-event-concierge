import { RichText } from "@/components/RichText";
import { detectLang, dirFor, type Lang } from "@/lib/lang";
import { describeSource } from "@/lib/sources";
import type { SourcePassage } from "@/lib/stream";

type Props = {
  passage: SourcePassage;
  /** UI language: labels follow it; the passage keeps its own language. */
  lang: Lang;
};

/** One source passage: number, data file, reference and the passage text. */
export function SourceCard({ passage, lang }: Props) {
  const { fileName, ref } = describeSource(passage, lang);
  const passageLang = detectLang(passage.content, "en");
  return (
    <article className="flex flex-col gap-4">
      <header className="flex items-start gap-4">
        <span
          aria-hidden="true"
          className="flex size-12 shrink-0 items-center justify-center rounded-full bg-teal-800 text-xl font-semibold text-white"
        >
          {passage.n}
        </span>
        <div className="flex min-w-0 flex-col">
          <h2 className="text-2xl font-semibold leading-tight">{fileName}</h2>
          <p className="text-lg text-stone-600">
            <RichText text={ref} />
          </p>
        </div>
      </header>
      <p
        lang={passageLang}
        dir={dirFor(passageLang)}
        className="whitespace-pre-line rounded-2xl bg-stone-100 p-5 text-xl leading-relaxed [overflow-wrap:anywhere]"
      >
        <RichText text={passage.content} />
      </p>
      <p className="text-sm text-stone-600">
        <bdi dir="ltr">{passage.file}</bdi>
      </p>
    </article>
  );
}
