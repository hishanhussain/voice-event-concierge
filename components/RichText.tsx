import type { ReactNode } from "react";
import { segmentAnswer } from "@/lib/stream";

type Props = {
  text: string;
  /** Hold back a half-streamed [n] marker at the end. */
  streaming?: boolean;
  /** Renders one citation chip. Without it, markers are dropped (e.g. in labels). */
  renderCite?: (n: number, key: string) => ReactNode;
};

/**
 * Text with times and codes isolated left-to-right. In an Arabic (RTL)
 * paragraph, "12:30-13:30" or "D1-09" would otherwise be reordered by the
 * bidi algorithm ("13:30-12:30", "09-D1"); <bdi dir="ltr"> keeps them as
 * written without touching the direction of the words around them.
 */
export function RichText({ text, streaming = false, renderCite }: Props) {
  return segmentAnswer(text, { streaming }).map((seg, i) => {
    const key = `${i}`;
    if (seg.kind === "text") return <span key={key}>{seg.text}</span>;
    if (seg.kind === "ltr")
      return (
        <bdi key={key} dir="ltr" className="whitespace-nowrap">
          {seg.text}
        </bdi>
      );
    return renderCite ? renderCite(seg.n, key) : null;
  });
}
