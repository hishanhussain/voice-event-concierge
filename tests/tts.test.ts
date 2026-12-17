import { beforeEach, describe, expect, it, vi } from "vitest";

// Groq and Supabase (for the rate limit) are mocked; lib/tts.ts and lib/ratelimit.ts run for real.
const mocks = vi.hoisted(() => ({ create: vi.fn(), rpc: vi.fn(), env: vi.fn() }));

vi.mock("groq-sdk", () => {
  class APIConnectionError extends Error {}
  class APIConnectionTimeoutError extends APIConnectionError {}
  return {
    APIConnectionError,
    APIConnectionTimeoutError,
    default: class {
      audio = { speech: { create: mocks.create } };
    },
  };
});
vi.mock("@/lib/supabase", () => ({ getSupabase: () => ({ rpc: mocks.rpc }) }));
vi.mock("@/lib/env", () => ({ getEnv: mocks.env }));

const { POST } = await import("@/app/api/tts/route");
const { concatWav, parseWav } = await import("@/lib/tts");

const ENV = {
  GROQ_API_KEY: "gsk_test",
  GROQ_TTS_EN_MODEL: "canopylabs/orpheus-v1-english",
  GROQ_TTS_AR_MODEL: "canopylabs/orpheus-arabic-saudi",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
  RATE_LIMIT_PER_MIN: 10,
};

/** A 16-bit mono 24 kHz WAV holding these sample bytes. */
function wav(samples: number[], dataSize?: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(44 + samples.length);
  const v = new DataView(out.buffer);
  const w = (at: number, s: string) => [...s].forEach((c, i) => (out[at + i] = c.charCodeAt(0)));
  w(0, "RIFF");
  v.setUint32(4, out.length - 8, true);
  w(8, "WAVE");
  w(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 24_000, true);
  v.setUint32(28, 48_000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  w(36, "data");
  v.setUint32(40, dataSize ?? samples.length, true);
  out.set(samples, 44);
  return out;
}

function post(body: unknown): Promise<Response> {
  return POST(
    new Request("http://localhost/api/tts", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.env.mockReturnValue(ENV);
  mocks.rpc.mockResolvedValue({ data: true, error: null });
  mocks.create.mockImplementation(async () => new Response(wav([1, 2, 3, 4])));
});

describe("WAV helpers", () => {
  it("joins pieces into one valid WAV", () => {
    const joined = concatWav([wav([1, 2]), wav([3, 4, 5, 6])]);
    const parsed = parseWav(joined);
    expect([...parsed.data]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new DataView(joined.buffer).getUint32(4, true)).toBe(joined.length - 8);
  });

  it("reads a streamed WAV whose data size is unknown", () => {
    expect([...parseWav(wav([7, 8], 0xffffffff)).data]).toEqual([7, 8]);
  });

  it("refuses something that is not a WAV", () => {
    expect(() => parseWav(new TextEncoder().encode("not audio at all"))).toThrow(/not a WAV/);
  });
});

describe("POST /api/tts", () => {
  it("speaks English with the English model and returns WAV, without the markers", async () => {
    const res = await post({ text: "The keynote is in Hall A [1].", lang: "en" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({
      model: "canopylabs/orpheus-v1-english",
      input: "The keynote is in Hall A.",
      response_format: "wav",
    });
    expect([...parseWav(new Uint8Array(await res.arrayBuffer())).data]).toEqual([1, 2, 3, 4]);
  });

  it("uses the Arabic model for Arabic", async () => {
    await post({ text: "الكلمة الرئيسية في القاعة A.", lang: "ar" });
    expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ model: "canopylabs/orpheus-arabic-saudi", voice: "lulwa" });
  });

  it("splits text over 200 characters into pieces and joins the audio", async () => {
    const text = `${"The summit has many rooms and halls to visit. ".repeat(7).trim()}`;
    const res = await post({ text, lang: "en" });
    expect(res.status).toBe(200);
    const inputs = mocks.create.mock.calls.map((c) => (c[0] as { input: string }).input);
    expect(inputs.length).toBe(2);
    for (const input of inputs) expect(input.length).toBeLessThanOrEqual(200);
    expect(parseWav(new Uint8Array(await res.arrayBuffer())).data.length).toBe(8);
  });

  it.each([
    [{ text: "", lang: "en" }, 400],
    [{ text: "hi", lang: "fr" }, 400],
    [{ text: "x".repeat(401), lang: "en" }, 400],
    [{ text: "[1]", lang: "en" }, 400],
    ["not json", 400],
  ])("rejects a bad body %j", async (body, status) => {
    const res = await post(body);
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error: expect.any(String) as unknown, code: "invalid" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("answers 429 when the per-IP limit is reached", async () => {
    mocks.rpc.mockResolvedValue({ data: false, error: null });
    const res = await post({ text: "Hello.", lang: "en" });
    expect(res.status).toBe(429);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("reports Groq's free limit and billing errors without working around them", async () => {
    mocks.create.mockRejectedValueOnce(Object.assign(new Error("Rate limit reached"), { status: 429 }));
    expect((await post({ text: "Hello.", lang: "en" })).status).toBe(429);
    mocks.create.mockRejectedValueOnce(Object.assign(new Error("insufficient credit, billing"), { status: 402 }));
    const res = await post({ text: "Hello.", lang: "en" });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: "billing" });
  });

  it("says when the Orpheus terms are not accepted yet", async () => {
    mocks.create.mockRejectedValueOnce(
      Object.assign(new Error("400 model_terms_required: accept the terms"), { status: 400 }),
    );
    const res = await post({ text: "Hello.", lang: "en" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "not_configured" });
  });
});
