import { describe, expect, it } from "vitest";
import { parseEnv } from "@/lib/env";

const minimal = {
  GROQ_API_KEY: "gsk_test",
  ANTHROPIC_API_KEY: "sk-ant-test",
  VOYAGE_API_KEY: "pa-test",
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
};

describe("parseEnv", () => {
  it("applies the defaults from CLAUDE.md", () => {
    const env = parseEnv(minimal);
    expect(env.LLM_PROVIDER).toBe("groq");
    expect(env.GROQ_LLM_MODEL).toBe("openai/gpt-oss-120b");
    expect(env.ANTHROPIC_MODEL).toBe("claude-haiku-5-5");
    expect(env.EMBEDDINGS_PROVIDER).toBe("voyage");
    expect(env.TTS_PROVIDER).toBe("browser");
    expect(env.RATE_LIMIT_PER_MIN).toBe(10);
  });

  it("treats empty strings from .env.example as unset", () => {
    const env = parseEnv({ ...minimal, LLM_PROVIDER: "", RATE_LIMIT_PER_MIN: "" });
    expect(env.LLM_PROVIDER).toBe("groq");
    expect(env.RATE_LIMIT_PER_MIN).toBe(10);
  });

  it("lists every missing variable in one error", () => {
    expect(() => parseEnv({})).toThrow(
      /SUPABASE_URL[\s\S]*SUPABASE_SERVICE_ROLE_KEY[\s\S]*GROQ_API_KEY/,
    );
  });

  it("only requires the key of the selected provider", () => {
    const { ANTHROPIC_API_KEY: _a, VOYAGE_API_KEY: _v, ...rest } = minimal;
    void _a;
    void _v;
    expect(() => parseEnv({ ...rest, LLM_PROVIDER: "groq" })).toThrow(/VOYAGE_API_KEY/);
    const env = parseEnv({
      ...rest,
      LLM_PROVIDER: "groq",
      EMBEDDINGS_PROVIDER: "cloudflare",
      CLOUDFLARE_ACCOUNT_ID: "acc",
      CLOUDFLARE_API_TOKEN: "tok",
    });
    expect(env.LLM_PROVIDER).toBe("groq");
  });

  it("fails clearly when anthropic is picked without a key", () => {
    const { ANTHROPIC_API_KEY: _a, ...rest } = minimal;
    void _a;
    expect(parseEnv(rest).LLM_PROVIDER).toBe("groq");
    expect(() => parseEnv({ ...rest, LLM_PROVIDER: "anthropic" })).toThrow(
      /ANTHROPIC_API_KEY: required when LLM_PROVIDER=anthropic/,
    );
  });

  it("rejects an unknown provider", () => {
    expect(() => parseEnv({ ...minimal, LLM_PROVIDER: "openai" })).toThrow(/LLM_PROVIDER/);
  });
});
