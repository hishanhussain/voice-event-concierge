import { beforeEach, describe, expect, it, vi } from "vitest";

// Groq and Supabase (for the rate limit) are mocked; lib/stt.ts and
// lib/ratelimit.ts run for real.
const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  groqOptions: [] as unknown[],
  rpc: vi.fn(),
  env: vi.fn(),
  insert: vi.fn(),
}));

vi.mock("groq-sdk", () => {
  class APIConnectionError extends Error {
    constructor() {
      super("Connection error.");
    }
  }
  class APIConnectionTimeoutError extends APIConnectionError {}
  return {
    APIConnectionError,
    APIConnectionTimeoutError,
    default: class {
    audio = { transcriptions: { create: mocks.create } };
    constructor(options: unknown) {
      mocks.groqOptions.push(options);
    }
  },
  };
});
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({ rpc: mocks.rpc, from: () => ({ insert: mocks.insert }) }),
}));
vi.mock("@/lib/env", () => ({ getEnv: mocks.env }));

const { POST } = await import("@/app/api/stt/route");
const { MAX_AUDIO_BYTES } = await import("@/lib/stt");
const { APIConnectionError, APIConnectionTimeoutError } = await import("groq-sdk");

const ENV = {
  GROQ_API_KEY: "gsk_test",
  GROQ_STT_MODEL: "whisper-large-v3-turbo",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
  RATE_LIMIT_PER_MIN: 10,
};

function clip(bytes = 4_000, type = "audio/webm;codecs=opus"): Blob {
  return new Blob([new Uint8Array(bytes)], { type });
}

function post(
  fields: { audio?: Blob | string; duration_ms?: string; lang?: string } = { audio: clip(), duration_ms: "3200" },
  headers: Record<string, string> = {},
): Promise<Response> {
  const form = new FormData();
  if (fields.audio !== undefined) {
    if (typeof fields.audio === "string") form.append("audio", fields.audio);
    else form.append("audio", fields.audio, "clip");
  }
  if (fields.duration_ms !== undefined) form.append("duration_ms", fields.duration_ms);
  if (fields.lang !== undefined) form.append("lang", fields.lang);
  return POST(
    new Request("http://localhost/api/stt", {
      method: "POST",
      body: form,
      headers: { "x-forwarded-for": "203.0.113.7", ...headers },
    }),
  );
}

function verbose(text: string, language: string, extra: Record<string, unknown> = {}) {
  return { text, language, duration: 3.2, segments: [{ text, no_speech_prob: 0.01 }], ...extra };
}

function groqError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.groqOptions.length = 0;
  mocks.env.mockReturnValue(ENV);
  mocks.rpc.mockResolvedValue({ data: true, error: null });
  mocks.create.mockResolvedValue(verbose(" When are the closing remarks?", "English"));
});

describe("POST /api/stt", () => {
  it("sends the clip to Groq Whisper with verbose_json and returns { text, lang, ms }", async () => {
    const res = await post();

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ text: "When are the closing remarks?", lang: "en", ms: expect.any(Number) });

    // An English result is checked once more as Arabic (see "when Whisper says English" below).
    expect(mocks.create).toHaveBeenCalledTimes(2);
    const [params, options] = mocks.create.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(params).toMatchObject({ model: "whisper-large-v3-turbo", response_format: "verbose_json", temperature: 0 });
    expect(params).not.toHaveProperty("language"); // Whisper detects it
    expect(mocks.create.mock.calls[1]?.[0]).toMatchObject({ language: "ar" });
    const file = params.file as File;
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe("clip.webm"); // Groq reads the format from the name
    expect(file.size).toBe(4_000);
    expect(options.signal).toBeInstanceOf(AbortSignal);
    // No SDK retries: a 429 goes straight back (no retry loops on free limits).
    expect(mocks.groqOptions[0]).toMatchObject({ apiKey: "gsk_test", maxRetries: 0 });
  });

  it("names a Safari mp4 clip .m4a", async () => {
    await post({ audio: clip(4_000, "audio/mp4") });
    const file = (mocks.create.mock.calls[0]?.[0] as { file: File }).file;
    expect(file.name).toBe("clip.m4a");
  });

  it("returns lang ar when Whisper detects Arabic", async () => {
    mocks.create.mockResolvedValue(verbose("متى الكلمة الختامية؟", "Arabic"));
    const body = (await (await post()).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ text: "متى الكلمة الختامية؟", lang: "ar" });
  });

  it.each([
    ["Persian", "وين المسرح الرئيسي؟", "ar"],
    ["Urdu", "أين غرفة الصلاة؟", "ar"],
    ["Welsh", "Where is the main stage?", "en"],
    ["ar", "أين الغداء؟", "ar"],
  ])("maps Whisper language %s with the text to our language", async (language, text, lang) => {
    mocks.create.mockResolvedValue(verbose(text, language));
    const body = (await (await post()).json()) as Record<string, unknown>;
    expect(body.lang).toBe(lang);
  });

  describe("when Whisper guesses a language the kiosk does not take", () => {
    const seg = (text: string, avg_logprob: number) => ({ text, no_speech_prob: 0.02, avg_logprob });
    /** What came back for spoken "متى الكلمة الختامية؟" on a laptop mic. */
    const HINDI = verbose("मता अल्कलिमात अल्कितामियत।", "Hindi", {
      segments: [seg("मता अल्कलिमात अल्कितामियत।", -0.9)],
    });

    beforeEach(() => {
      vi.spyOn(console, "info").mockImplementation(() => {});
    });

    function byLanguage(answers: Record<string, unknown>) {
      mocks.create.mockImplementation(async (params: { language?: string }) => {
        const answer = answers[params.language ?? "auto"];
        if (answer instanceof Error) throw answer;
        return answer;
      });
    }

    it("rechecks a Devanagari transcript as Arabic and English and keeps the surer one (Arabic)", async () => {
      byLanguage({
        auto: HINDI,
        ar: verbose("متى الكلمة الختامية؟", "Arabic", { segments: [seg("متى الكلمة الختامية؟", -0.18)] }),
        en: verbose("Mata alkalimat alkhitamiya.", "English", { segments: [seg("Mata alkalimat alkhitamiya.", -1.4)] }),
      });

      const res = await post();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ text: "متى الكلمة الختامية؟", lang: "ar" });

      const languages = mocks.create.mock.calls.map((c) => (c[0] as { language?: string }).language);
      expect(languages).toEqual([undefined, "ar", "en"]);
    });

    it("keeps English when English is the surer recheck", async () => {
      byLanguage({
        auto: verbose("वेन आर द क्लोज़िंग रिमार्क्स?", "Hindi", { segments: [seg("वेन आर द क्लोज़िंग रिमार्क्स?", -0.7)] }),
        ar: verbose("وين آر ذا كلوزنغ ريماركس", "Arabic", { segments: [seg("وين آر ذا كلوزنغ ريماركس", -1.2)] }),
        en: verbose("When are the closing remarks?", "English", { segments: [seg("When are the closing remarks?", -0.15)] }),
      });

      expect(await (await post()).json()).toMatchObject({ text: "When are the closing remarks?", lang: "en" });
    });

    it("uses the recheck that worked when the other one fails", async () => {
      byLanguage({
        auto: HINDI,
        ar: groqError(429, "Rate limit reached"),
        en: verbose("Mata alkalimat.", "English", { segments: [seg("Mata alkalimat.", -1.4)] }),
      });

      expect(await (await post()).json()).toMatchObject({ lang: "en" });
    });

    it("does not recheck Latin or Arabic script as both languages, whatever language Whisper names", async () => {
      byLanguage({ auto: verbose("وين المسرح الرئيسي؟", "Persian") });
      await post();
      expect(mocks.create).toHaveBeenCalledTimes(1);
      // Latin script counts as English, which only gets the Arabic check.
      mocks.create.mockClear();
      byLanguage({ auto: verbose("Where is the main stage?", "Welsh"), ar: verbose("", "Arabic") });
      await post();
      expect(mocks.create.mock.calls.map((c) => (c[0] as { language?: string }).language)).toEqual([undefined, "ar"]);
    });

    it("never prints the words, only languages and scores", async () => {
      byLanguage({
        auto: HINDI,
        ar: verbose("متى الكلمة الختامية؟", "Arabic", { segments: [seg("متى الكلمة الختامية؟", -0.18)] }),
        en: verbose("Mata.", "English", { segments: [seg("Mata.", -1.4)] }),
      });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      await post();
      const printed = JSON.stringify(info.mock.calls);
      expect(printed).toContain("Hindi");
      expect(printed).not.toContain("الختامية");
      expect(printed).not.toContain("मता");
    });
  });

  describe("when Whisper says English (Gulf Arabic on a phone mic is often heard as English and translated)", () => {
    const seg = (text: string, avg_logprob: number) => ({ text, no_speech_prob: 0.02, avg_logprob });
    const answer = (auto: unknown, ar: unknown) =>
      mocks.create.mockImplementation(async (params: { language?: string }) => {
        const a = params.language === "ar" ? ar : auto;
        if (a instanceof Error) throw a;
        return a;
      });
    const enOf = (text: string, p: number) => verbose(text, "English", { segments: [seg(text, p)] });
    const arOf = (text: string, p: number) => verbose(text, "Arabic", { segments: [seg(text, p)] });

    beforeEach(() => {
      vi.spyOn(console, "info").mockImplementation(() => {});
    });

    it("keeps the Arabic transcript when Whisper is surer of it than of the English", async () => {
      answer(enOf("Where is the prayer room?", -0.62), arOf("وين غرفة الصلاة؟", -0.21));
      expect(await (await post()).json()).toMatchObject({ text: "وين غرفة الصلاة؟", lang: "ar" });
    });

    it("keeps real English", async () => {
      answer(enOf("Where is the prayer room?", -0.12), arOf("وير إز ذا بريير روم", -1.1));
      expect(await (await post()).json()).toMatchObject({ text: "Where is the prayer room?", lang: "en" });
    });

    it("settles a close call with the screen's language", async () => {
      answer(enOf("Where is lunch?", -0.3), arOf("وين الغداء؟", -0.36));
      expect(await (await post({ audio: clip(), lang: "ar" })).json()).toMatchObject({ lang: "ar" });
      expect(await (await post({ audio: clip(), lang: "en" })).json()).toMatchObject({ lang: "en" });
      expect(await (await post({ audio: clip() })).json()).toMatchObject({ lang: "en" });
    });

    it("ignores a forced-Arabic pass with no Arabic letters in it", async () => {
      answer(enOf("Where is lunch?", -0.5), arOf("Where is lunch?", -0.1));
      expect(await (await post({ audio: clip(), lang: "ar" })).json()).toMatchObject({ lang: "en" });
    });

    it("keeps the English result when the Arabic check fails (e.g. a limit)", async () => {
      answer(enOf("Where is lunch?", -0.5), groqError(429, "Rate limit reached"));
      const res = await post();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ text: "Where is lunch?", lang: "en" });
    });

    it("does not check again when Whisper already said Arabic", async () => {
      answer(arOf("وين الغداء؟", -0.2), arOf("وين الغداء؟", -0.2));
      await post({ audio: clip(), lang: "en" });
      expect(mocks.create).toHaveBeenCalledTimes(1);
    });

    // Real phone clips of «متى الكلمة الختامية» with the screen on EN (debug_log, 18 Dec 2026).
    // Scores here are raw mean avg_logprob, before bonuses.
    it.each([
      ["Icelandic", "Mata alkalimat alketeimiat.", -0.567, -0.758],
      ["Hindi", "Mata al-khalimat al-khitamiyat", -0.431, -0.406],
    ])("turns Arabic that Whisper called %s (in Latin letters) into Arabic", async (detected, latin, enP, arP) => {
      answer(
        verbose(latin, detected, { segments: [seg(latin, enP)] }),
        arOf("متى الكلمة الختامية؟", arP),
      );
      expect(await (await post({ audio: clip(), lang: "en" })).json()).toMatchObject({
        text: "متى الكلمة الختامية؟",
        lang: "ar",
      });
    });

    // Real clip of «أين جناح Lumen Displays؟» on the Arabic screen (debug_log, 18 Dec 2026):
    // Whisper said English, the Arabic pass was 0.15 behind (raw scores).
    it("lets an Arabic screen decide a mixed Arabic + brand-name question", async () => {
      answer(enOf("Ina Jana Lumen displays", -0.437), arOf("أين جناح لومن ديسبليس", -0.59));
      expect(await (await post({ audio: clip(), lang: "ar" })).json()).toMatchObject({ lang: "ar" });
      // On the English screen (where everyone starts) it stays English: a known limit.
      expect(await (await post({ audio: clip(), lang: "en" })).json()).toMatchObject({ lang: "en" });
    });

    // Real clip: an English question on the Arabic screen that Whisper called Indonesian, its
    // Arabic pass ("where is the house?") 0.72 behind. Both bonuses together made it Arabic.
    it("keeps English on an Arabic screen even when Whisper names another language", async () => {
      answer(verbose("Where is the hall?", "Indonesian", { segments: [seg("Where is the hall?", -0.441)] }), arOf("أين يوجد المنزل؟", -1.159));
      expect(await (await post({ audio: clip(), lang: "ar" })).json()).toMatchObject({ lang: "en" });
    });

    it("keeps real English on an Arabic screen", async () => {
      // Real English clip: English -0.22, Arabic pass -1.28 (debug_log).
      answer(enOf("When does the opening keynote start?", -0.222), arOf("وين دز ذا أوبننغ كينوت ستارت", -1.278));
      expect(await (await post({ audio: clip(), lang: "ar" })).json()).toMatchObject({ lang: "en" });
    });

    it("writes Persian letter forms as Arabic (ک -> ك, ی -> ي)", async () => {
      answer(enOf("Mata alkalimat.", -1.377), arOf("مطا الکلمات الختامیة", -0.555));
      expect(await (await post({ audio: clip(), lang: "en" })).json()).toMatchObject({ text: "مطا الكلمات الختامية", lang: "ar" });
    });

    it("keeps English that Whisper called another language when English is far surer", async () => {
      answer(verbose("Where is the main stage?", "Welsh", { segments: [seg("Where is the main stage?", -0.15)] }), arOf("وير إز ذا مين ستيج", -1.2));
      expect(await (await post({ audio: clip(), lang: "en" })).json()).toMatchObject({ lang: "en" });
    });

    it("ignores an unknown lang field", async () => {
      answer(enOf("Where is lunch?", -0.3), arOf("وين الغداء؟", -0.36));
      const res = await post({ audio: clip(), lang: "fr" });
      expect(res.status).toBe(200);
    });

    it("prints scores and languages only, never the words", async () => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      answer(enOf("Where is the prayer room?", -0.62), arOf("وين غرفة الصلاة؟", -0.21));
      await post({ audio: clip(), lang: "en" });
      const printed = JSON.stringify(info.mock.calls);
      expect(printed).toContain("-> ar");
      expect(printed).not.toContain("prayer");
      expect(printed).not.toContain("الصلاة");
    });
  });

  describe("debug_log (test deployments only)", () => {
    it("writes nothing when DEBUG_LOG is off", async () => {
      await post();
      expect(mocks.insert).not.toHaveBeenCalled();
    });

    it("keeps what was heard, the language guess, the hint and the scores when DEBUG_LOG=1", async () => {
      mocks.env.mockReturnValue({ ...ENV, DEBUG_LOG: true });
      mocks.insert.mockResolvedValue({ error: null });
      vi.spyOn(console, "info").mockImplementation(() => {});
      const seg = (text: string, avg_logprob: number) => ({ text, no_speech_prob: 0.02, avg_logprob });
      mocks.create.mockImplementation(async (params: { language?: string }) =>
        params.language === "ar"
          ? verbose("وين الغداء؟", "Arabic", { segments: [seg("وين الغداء؟", -0.2)] })
          : verbose("Where is lunch?", "English", { segments: [seg("Where is lunch?", -0.6)] }),
      );
      await post({ audio: clip(), lang: "en" });
      expect(mocks.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "stt",
          lang: "ar",
          heard: "وين الغداء؟",
          detected: "English",
          hint: "en",
          scores: { en: expect.closeTo(-0.5, 5), ar: expect.closeTo(-0.2, 5) },
        }),
      );
    });
  });

  it("removes Arabic diacritics from the transcript", async () => {
    // What a laptop mic produced for spoken «متى الكلمة الختامية؟».
    mocks.create.mockResolvedValue(verbose("مَتَا الْكَلِمَاتِ الْكِتَامِيَاتِ", "Arabic"));
    const body = (await (await post()).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ text: "متا الكلمات الكتاميات", lang: "ar" });
  });

  it("sends Whisper no prompt (a vocabulary prompt made it echo the prompt back)", async () => {
    mocks.create.mockImplementation(async (params: { language?: string }) =>
      params.language
        ? verbose(params.language === "ar" ? "متى الكلمة الختامية؟" : "Mata.", params.language === "ar" ? "Arabic" : "English")
        : verbose("मता अल्कलिमात", "Hindi"),
    );
    vi.spyOn(console, "info").mockImplementation(() => {});
    await post();
    expect(mocks.create).toHaveBeenCalledTimes(3);
    for (const call of mocks.create.mock.calls) expect(call[0]).not.toHaveProperty("prompt");
  });

  it("drops segments Whisper marks as probably silence", async () => {
    mocks.create.mockResolvedValue(
      verbose("Thank you.", "English", { segments: [{ text: "Thank you.", no_speech_prob: 0.92 }] }),
    );
    const body = (await (await post()).json()) as Record<string, unknown>;
    expect(body.text).toBe("");
  });

  it("checks the per-IP rate limit under the stt route key, never with the raw IP", async () => {
    await post();
    expect(mocks.rpc).toHaveBeenCalledWith("hit_rate_limit", {
      key: expect.stringMatching(/^stt:[0-9a-f]{32}$/),
      window_seconds: 60,
      max_hits: 10,
    });
    expect(JSON.stringify(mocks.rpc.mock.calls)).not.toContain("203.0.113.7");
  });

  it("answers 429 rate_limited over the per-IP limit, without calling Groq", async () => {
    mocks.rpc.mockResolvedValue({ data: false, error: null });
    const res = await post();
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: "rate_limited" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("refuses a clip over 2 MB with 413, without calling Groq", async () => {
    const res = await post({ audio: clip(MAX_AUDIO_BYTES + 1) });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "too_large" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("refuses a body whose Content-Length is over the cap before reading it", async () => {
    const res = await post(undefined, { "content-length": String(5 * 1024 * 1024) });
    expect(res.status).toBe(413);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("refuses a recording over 15 seconds with 413 too_long", async () => {
    const res = await post({ audio: clip(), duration_ms: "20000" });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "too_long" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("refuses a clip Whisper measures at over 15 seconds", async () => {
    mocks.create.mockResolvedValue(verbose("A long ramble", "English", { duration: 21.4 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post({ audio: clip() });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "too_long" });
  });

  it.each([
    ["no audio field", { duration_ms: "1000" }],
    ["an empty file", { audio: clip(0) }],
    ["a text field instead of a file", { audio: "hello" }],
    ["a non-audio file", { audio: clip(100, "image/png") }],
    ["a bad duration", { audio: clip(), duration_ms: "soon" }],
  ])("answers 400 invalid for %s", async (_name, fields) => {
    const res = await post(fields);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid", error: expect.any(String) });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("answers 400 for a body that is not multipart", async () => {
    const res = await POST(
      new Request("http://localhost/api/stt", {
        method: "POST",
        body: JSON.stringify({ audio: "x" }),
        headers: { "Content-Type": "application/json" },
      }),
    );
    expect(res.status).toBe(400);
  });

  it.each([
    [429, "Rate limit reached for model whisper-large-v3-turbo on audio seconds per hour", 429, "rate_limited"],
    [402, "Payment required", 402, "billing"],
    [401, "Invalid API Key", 500, "not_configured"],
    [503, "Service unavailable", 502, "failed"],
  ])("maps a Groq %i to %i %s so the kiosk can fall back", async (groqStatus, message, status, code) => {
    mocks.create.mockRejectedValue(groqError(groqStatus, message));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post();
    expect(res.status).toBe(status);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ code });
    expect(String(body.error)).not.toContain("gsk_");
    expect(errors).toHaveBeenCalled(); // the developer sees the reason in the server log
  });

  it("retries once when the upload hits a dropped connection (stale keep-alive socket)", async () => {
    mocks.create
      .mockRejectedValueOnce(new APIConnectionError({ message: "Connection error." }))
      .mockResolvedValueOnce(verbose("متى الكلمة الختامية؟", "Arabic"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ lang: "ar" });
    expect(mocks.create).toHaveBeenCalledTimes(2);
  }, 10_000);

  it("does not retry a timeout or an HTTP error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.create.mockRejectedValue(new APIConnectionTimeoutError({ message: "timed out" }));
    expect((await post()).status).toBe(502);
    expect(mocks.create).toHaveBeenCalledTimes(1);

    mocks.create.mockReset().mockRejectedValue(groqError(429, "Rate limit reached"));
    expect((await post()).status).toBe(429);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("gives up after one retry and answers 502 so the kiosk can fall back", async () => {
    mocks.create.mockRejectedValue(new APIConnectionError({ message: "Connection error." }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post()).status).toBe(502);
    expect(mocks.create).toHaveBeenCalledTimes(2);
  }, 10_000);

  it("maps a network failure to 502 failed", async () => {
    mocks.create.mockRejectedValue(new TypeError("fetch failed"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post();
    expect(res.status).toBe(502);
  });

  it("answers 500 not_configured when the env is missing GROQ_API_KEY", async () => {
    mocks.env.mockImplementation(() => {
      throw new Error("Invalid environment variables:\n  - GROQ_API_KEY: required");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "not_configured" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("never logs or returns the transcript beyond the response body", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await post();
    const printed = JSON.stringify([...log.mock.calls, ...errors.mock.calls]);
    expect(printed).not.toContain("closing remarks");
  });
});
