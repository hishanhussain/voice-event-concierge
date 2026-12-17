"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { bookingQrPayload } from "@/lib/booking";
import type { Lang } from "@/lib/lang";
import { UI_TEXT } from "@/lib/ui-text";

type Props = {
  code: string;
  sessionId: string;
  room: string;
  lang: Lang;
};

/**
 * A confirmed booking: the code in large type and a QR code of the code and
 * session. The QR is drawn in the browser by the `qrcode` package as an SVG,
 * so no image service is called and the code never leaves the kiosk.
 */
export function BookingDone({ code, sessionId, room, lang }: Props) {
  const t = UI_TEXT[lang].booking;
  const [svg, setSvg] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    QRCode.toString(bookingQrPayload(code, sessionId), { type: "svg", margin: 1, errorCorrectionLevel: "M" })
      .then((out) => {
        if (live) setSvg(out);
      })
      .catch((err: unknown) => console.error("QR code failed:", err));
    return () => {
      live = false;
    };
  }, [code, sessionId]);

  return (
    <div className="flex flex-wrap items-center gap-6">
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p role="status" className="text-2xl font-semibold text-teal-900">
          {t.bookedTitle}
        </p>
        <p className="text-base font-semibold uppercase tracking-wide text-stone-600">{t.codeLabel}</p>
        <p dir="ltr" className="self-start font-mono text-5xl font-bold sm:text-6xl tracking-[0.2em] text-stone-900 tabular-nums">
          <span aria-hidden="true">{code}</span>
          {/* Letter by letter for screen readers, so "K7M3PX" is not read as a word. */}
          <span className="sr-only">{code.split("").join(" ")}</span>
        </p>
        <p className="text-lg text-stone-600">{t.codeHint(room)}</p>
      </div>
      <div className="flex size-44 shrink-0 items-center justify-center rounded-2xl border border-stone-200 bg-white p-2">
        {svg ? (
          // eslint-disable-next-line @next/next/no-img-element -- a data: URL drawn on the kiosk, nothing to optimise
          <img
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`}
            alt={t.qrAlt(code)}
            className="size-full"
          />
        ) : (
          <span aria-hidden="true" className="size-full animate-pulse rounded-xl bg-stone-100" />
        )}
      </div>
    </div>
  );
}
