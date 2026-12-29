"use client";

import { useEffect, useState } from "react";
import { z } from "zod";
import type { Lang } from "@/lib/lang";
import { formatWait } from "@/lib/limits";
import { UI_TEXT } from "@/lib/ui-text";

const quotaSchema = z.object({
  daily_limit: z.number().nullable(),
  remaining: z.number().nullable(),
  reset_seconds: z.number().nullable(),
  read_at: z.string().nullable(),
  per_minute: z
    .object({
      service: z.enum(["groq", "voyage", "kiosk"]),
      unit: z.enum(["requests", "tokens"]),
      limit: z.number(),
      used: z.number(),
      reset_seconds: z.number(),
    })
    .nullable(),
});
export type QuotaReading = z.infer<typeof quotaSchema>;

const DAY_MS = 24 * 60 * 60 * 1000;

/** At or near a per-minute limit: within one of a small limit, or three quarters of a large one. */
function nearLimit(used: number, limit: number): boolean {
  if (used <= 0 || limit <= 0) return false;
  return limit <= 10 ? used >= limit - 1 : used >= limit * 0.75;
}

/**
 * The text of the quiet line, or null to hide it: hidden with no reading, or
 * one older than 24 hours. Pure, for tests.
 */
export function quotaLineText(q: QuotaReading | null, lang: Lang, now: number = Date.now()): string | null {
  if (!q) return null;
  const t = UI_TEXT[lang].limits;
  const parts: string[] = [];
  const readAt = q.read_at ? Date.parse(q.read_at) : NaN;
  if (q.daily_limit !== null && q.remaining !== null && Number.isFinite(readAt) && now - readAt <= DAY_MS) {
    if (q.remaining <= 0) {
      const left = q.reset_seconds === null ? null : q.reset_seconds - (now - readAt) / 1000;
      parts.push(t.quotaEmpty(formatWait(left === null || left <= 0 ? 60 : left, lang)));
    } else {
      parts.push(t.quotaLeft(q.remaining, q.daily_limit));
    }
  }
  if (parts.length === 0) return null;
  const pm = q.per_minute;
  if (pm && nearLimit(pm.used, pm.limit)) parts.push(t.perMinute(pm.used, pm.limit, pm.unit));
  return parts.join(" · ");
}

/**
 * "Free demo: 87 of 100 answers left today", from GET /api/quota (Groq's own
 * rate-limit headers). Fetched on load and whenever `refreshKey` changes (after
 * each answer). Quiet: small grey text, hidden when there is nothing to say.
 */
export function QuotaLine({ lang, refreshKey }: { lang: Lang; refreshKey: number }) {
  const [quota, setQuota] = useState<QuotaReading | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/quota", { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) return;
        const parsed = quotaSchema.safeParse(await res.json());
        if (parsed.success) setQuota(parsed.data);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [refreshKey]);

  const text = quotaLineText(quota, lang);
  if (!text) return null;
  return <p className="px-2 text-sm text-stone-600 sm:px-6">{text}</p>;
}
