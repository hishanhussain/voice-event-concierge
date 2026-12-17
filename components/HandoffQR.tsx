"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import QRCode from "qrcode";
import { handoffUrl } from "@/lib/handoff";
import type { Lang } from "@/lib/lang";
import { UI_TEXT } from "@/lib/ui-text";

const noSubscribe = () => () => {};

type Props = {
  /** The question of the last answer on screen. */
  question: string;
  /** Its language, so the phone opens in the same language. */
  lang: Lang;
  /** UI language, for the card's own text. */
  uiLang: Lang;
};

/**
 * "Continue on your phone": a QR code that opens this kiosk's site on a phone
 * with the last question in the input box (lib/handoff.ts). The URL holds the
 * question and its language only, and the code is drawn on the kiosk by the
 * `qrcode` package, so nothing is sent anywhere to make it. A question that
 * looks like it has contact details gets no card.
 */
export function HandoffQR({ question, lang, uiLang }: Props) {
  // This deployment's own address, so the code works on Vercel and on a LAN IP in dev.
  const origin = useSyncExternalStore(noSubscribe, () => window.location.origin, () => null);
  const url = origin ? handoffUrl(origin, question, lang) : null;
  const [qr, setQr] = useState<{ url: string; svg: string } | null>(null);
  const t = UI_TEXT[uiLang].handoff;

  useEffect(() => {
    if (!url) return;
    let live = true;
    QRCode.toString(url, { type: "svg", margin: 2, errorCorrectionLevel: "L" })
      .then((svg) => {
        if (live) setQr({ url, svg });
      })
      .catch((err: unknown) => console.error("Hand-off QR failed:", err));
    return () => {
      live = false;
    };
  }, [url]);

  if (!url) return null;
  const svg = qr?.url === url ? qr.svg : null;

  return (
    <section aria-labelledby="handoff-title" className="flex items-center gap-4 rounded-2xl border border-stone-300 bg-white p-4">
      <div className="flex size-40 shrink-0 items-center justify-center">
        {svg ? (
          // eslint-disable-next-line @next/next/no-img-element -- a data: URL drawn on the kiosk, nothing to optimise
          <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`} alt={t.qrAlt} className="size-full" />
        ) : (
          <span aria-hidden="true" className="size-full animate-pulse rounded-xl bg-stone-100" />
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id="handoff-title" className="text-xl font-semibold text-stone-900">
          {t.title}
        </h2>
        <p className="text-base leading-snug text-stone-600">{t.body}</p>
      </div>
    </section>
  );
}
