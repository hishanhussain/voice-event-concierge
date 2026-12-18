import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ env: vi.fn(), insert: vi.fn() }));
vi.mock("@/lib/env", () => ({ getEnv: mocks.env }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => ({ from: () => ({ insert: mocks.insert }) }) }));

const { debugLogEnabled, writeDebugLog } = await import("@/lib/debugLog");

const ROW = {
  kind: "stt" as const,
  lang: "ar" as const,
  heard: "وين غرفة الصلاة؟",
  detected: "English",
  hint: "en" as const,
  scores: { en: -0.6, ar: -0.2 },
  stt_ms: 410,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.insert.mockResolvedValue({ error: null });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("debug_log", () => {
  it("is off unless DEBUG_LOG=1", async () => {
    mocks.env.mockReturnValue({ DEBUG_LOG: false });
    expect(debugLogEnabled()).toBe(false);
    await writeDebugLog(ROW);
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("writes the row when DEBUG_LOG=1 on a preview or local server", async () => {
    mocks.env.mockReturnValue({ DEBUG_LOG: true });
    vi.stubEnv("VERCEL_ENV", "preview");
    await writeDebugLog(ROW);
    expect(mocks.insert).toHaveBeenCalledWith(ROW);
  });

  it("never writes on Vercel production, whatever DEBUG_LOG says", async () => {
    mocks.env.mockReturnValue({ DEBUG_LOG: true });
    vi.stubEnv("VERCEL_ENV", "production");
    expect(debugLogEnabled()).toBe(false);
    await writeDebugLog(ROW);
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("is off when the env cannot be read", () => {
    mocks.env.mockImplementation(() => {
      throw new Error("missing keys");
    });
    expect(debugLogEnabled()).toBe(false);
  });

  it("never throws when the insert fails", async () => {
    mocks.env.mockReturnValue({ DEBUG_LOG: true });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.insert.mockResolvedValueOnce({ error: { message: "relation does not exist" } });
    await expect(writeDebugLog(ROW)).resolves.toBeUndefined();
    mocks.insert.mockRejectedValueOnce(new Error("network"));
    await expect(writeDebugLog(ROW)).resolves.toBeUndefined();
    expect(errors).toHaveBeenCalledTimes(2);
  });
});
