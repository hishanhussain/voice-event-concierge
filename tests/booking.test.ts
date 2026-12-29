import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  BOOKING_CODE,
  bookingQrPayload,
  canConfirm,
  formatCountdown,
  formatTime12,
  PROPOSAL_TTL_SECONDS,
  secondsLeft,
  type BookingCardState,
  type BookingProposal,
} from "@/lib/booking";
import { LlmError, type LlmEvent, type LlmProvider, type LlmRequest } from "@/lib/llm/types";
import { parseAgenda } from "@/scripts/agenda";

/**
 * Booking end to end against an in-memory database. The fake supports only the
 * query shapes the booking code uses, and its confirm_booking follows
 * supabase/migrations/0002_functions.sql step by step: proposal exists, is
 * pending, is unexpired; session takes bookings; a seat is left; insert; mark
 * confirmed. Every write is recorded, so the tests can prove that nothing but
 * /api/bookings/confirm ever writes to `bookings`.
 */

type Row = Record<string, unknown>;
type Write = { table: string; op: "insert" | "update" };

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function createFakeDb() {
  const sessions: Row[] = parseAgenda(readFileSync(join(process.cwd(), "data", "agenda.csv"), "utf8")).map((s) => ({
    ...s,
    start_time: `${s.start_time}:00`,
    end_time: `${s.end_time}:00`,
  }));
  const tables: Record<string, Row[]> = {
    sessions,
    booking_proposals: [],
    bookings: [],
    request_log: [],
  };
  const writes: Write[] = [];
  const rpcCalls: string[] = [];
  let rateLimitAllows: boolean | Error = true;
  let searchRows: Row[] = [];

  const err = (message: string) => ({ data: null, error: { message, details: "", hint: "", code: "P0001" } });

  function insertDefaults(table: string, row: Row): Row {
    const now = Date.now();
    if (table === "booking_proposals") {
      return {
        id: randomUUID(),
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + PROPOSAL_TTL_SECONDS * 1000).toISOString(),
        status: "pending",
        ...row,
      };
    }
    if (table === "bookings") return { id: tables.bookings.length + 1, created_at: new Date(now).toISOString(), ...row };
    return { ...row };
  }

  function from(table: string) {
    let op: "select" | "insert" | "update" = "select";
    let payload: Row = {};
    let head = false;
    const filters: [string, unknown][] = [];
    const rows = () => (tables[table] ?? []).filter((r) => filters.every(([c, v]) => r[c] === v));

    function exec(): { data: unknown; error: null; count?: number } {
      if (op === "insert") {
        const row = insertDefaults(table, payload);
        (tables[table] ??= []).push(row);
        writes.push({ table, op: "insert" });
        return { data: [{ ...row }], error: null };
      }
      if (op === "update") {
        for (const r of rows()) Object.assign(r, payload);
        writes.push({ table, op: "update" });
        return { data: null, error: null };
      }
      const found = rows();
      return head ? { data: null, error: null, count: found.length } : { data: found.map((r) => ({ ...r })), error: null };
    }

    const builder = {
      select(_cols?: string, opts?: { count?: string; head?: boolean }) {
        head = opts?.head ?? false;
        return builder;
      },
      insert(row: Row) {
        op = "insert";
        payload = row;
        return builder;
      },
      update(patch: Row) {
        op = "update";
        payload = patch;
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push([col, val]);
        return builder;
      },
      order() {
        return builder;
      },
      abortSignal() {
        return builder;
      },
      async single() {
        const out = exec();
        const first = (out.data as Row[] | null)?.[0];
        return first ? { data: first, error: null } : err("no rows");
      },
      async maybeSingle() {
        const out = exec();
        return { data: (out.data as Row[] | null)?.[0] ?? null, error: null };
      },
      then<T>(resolve: (v: ReturnType<typeof exec>) => T, reject?: (e: unknown) => T) {
        return Promise.resolve().then(exec).then(resolve, reject);
      },
    };
    return builder;
  }

  /** Mirrors public.confirm_booking (0002_functions.sql). */
  function confirmBooking(proposalId: string) {
    const prop = tables.booking_proposals.find((p) => p.id === proposalId);
    if (!prop) return err("proposal_not_found");
    if (prop.status !== "pending") return err("proposal_not_pending");
    if (Date.parse(prop.expires_at as string) <= Date.now()) return err("proposal_expired");
    const session = tables.sessions.find((s) => s.session_id === prop.session_id);
    const seats = session?.seat_limit as number | null | undefined;
    if (seats == null) return err("session_not_bookable");
    const taken = tables.bookings.filter((b) => b.session_id === prop.session_id).length;
    if (taken >= seats) return err("session_full");
    let code = "";
    do {
      code = Array.from({ length: 6 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join("");
    } while (tables.bookings.some((b) => b.booking_code === code));
    tables.bookings.push(insertDefaults("bookings", { session_id: prop.session_id, booking_code: code }));
    writes.push({ table: "bookings", op: "insert" });
    prop.status = "confirmed";
    return { data: code, error: null };
  }

  async function rpc(name: string, args: Row) {
    rpcCalls.push(name);
    if (name === "confirm_booking") return confirmBooking(args.proposal_id as string);
    if (name === "hit_rate_limit") {
      if (rateLimitAllows instanceof Error) return err(rateLimitAllows.message);
      return { data: rateLimitAllows, error: null };
    }
    if (name === "hybrid_search") return { data: searchRows, error: null };
    return err(`unknown function ${name}`);
  }

  return {
    client: { from, rpc } as unknown as SupabaseClient,
    tables,
    writes,
    rpcCalls,
    setRateLimit(v: boolean | Error) {
      rateLimitAllows = v;
    },
    setSearchRows(rows: Row[]) {
      searchRows = rows;
    },
  };
}

const mocks = vi.hoisted(() => ({
  db: undefined as unknown as ReturnType<typeof createFakeDb>,
  llm: undefined as unknown as LlmProvider,
}));

vi.mock("@/lib/supabase", () => ({ getSupabase: () => mocks.db.client }));
vi.mock("@/lib/env", () => ({
  getEnv: () => ({ SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key", RATE_LIMIT_PER_MIN: 10 }),
}));
vi.mock("@/lib/embed/provider", () => ({
  embedQuery: async () => ({ embedding: [0.1, 0.2], provider: "voyage", model: "voyage-4", ms: 5 }),
}));
vi.mock("@/lib/llm/provider", () => ({ getLlmProvider: () => mocks.llm }));

const { POST: confirmPost } = await import("@/app/api/bookings/confirm/route");
const { POST: chatPost } = await import("@/app/api/chat/route");
const { runToolCall, TOOLS } = await import("@/lib/tools");
const { normalizeSessionId } = await import("@/lib/tools/proposeBooking");
const { clientIp, rateLimitKey } = await import("@/lib/ratelimit");

const ctx = () => ({ supabase: () => mocks.db.client });

/** Runs propose_booking the way the chat route does, through runToolCall. */
async function propose(sessionId: string) {
  const out = await runToolCall({ id: "c1", name: "propose_booking", input: { session_id: sessionId } }, ctx());
  if (!out.ok) throw new Error(`propose_booking failed: ${out.error}`);
  return out.result;
}

async function proposalFor(sessionId: string): Promise<BookingProposal> {
  const result = await propose(sessionId);
  if (result.booking?.kind !== "proposal") throw new Error(`no proposal for ${sessionId}: ${result.note}`);
  return result.booking.proposal;
}

async function confirm(body: unknown, ip = "203.0.113.7") {
  const res = await confirmPost(
    new Request("http://localhost/api/bookings/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": `${ip}, 10.0.0.1` },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const bookingsFor = (id: string) => mocks.db.tables.bookings.filter((b) => b.session_id === id);

beforeEach(() => {
  mocks.db = createFakeDb();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe("propose_booking", () => {
  it("creates one pending 2-minute proposal for a workshop and writes nothing else", async () => {
    const result = await propose("D2-08");

    expect(result.booking).toMatchObject({
      kind: "proposal",
      proposal: {
        session_id: "D2-08",
        title: "Workshop: Prompt and eval clinic",
        day: 2,
        date: "2027-03-18",
        start_time: "13:30",
        end_time: "15:00",
        room: "Workshop Room",
        seat_limit: 30,
        seats_left: 30,
        expires_in_s: 120,
      },
    });
    expect(mocks.db.tables.booking_proposals).toHaveLength(1);
    expect(mocks.db.tables.booking_proposals[0]).toMatchObject({ session_id: "D2-08", status: "pending" });
    expect(mocks.db.writes).toEqual([{ table: "booking_proposals", op: "insert" }]);
    expect(mocks.db.tables.bookings).toHaveLength(0);
    expect(mocks.db.rpcCalls).toEqual([]);
    // The model is told nothing is booked, and gets the session as a source to cite.
    expect(result.note).toMatch(/Nothing is booked yet/);
    // Said next to the reply, as on main: with only the system prompt rule, a test answer said "reserved".
    expect(result.note).toMatch(/never say the seat is booked, reserved or confirmed/);
    expect(result.sources[0]).toMatchObject({ file: "agenda.csv", ref: "D2-08" });
    // The card keeps the full session text; the model gets only the proposal fields.
    expect(result.sources[0]?.content).toContain("Booking: registration required, 30 seats.");
    const forModel = result.sources[0]?.modelContent ?? "";
    expect(forModel).toMatch(/^proposal_id: [0-9a-f-]+ \| session_id: D2-08 \| title: Workshop: Prompt and eval clinic \| /);
    expect(forModel).toContain("room: Workshop Room");
    expect(forModel).toMatch(/expires_at: \S+$/);
    // The whole range, ready to say: with only the start time the model made up
    // "03:30 PM to 05:00 PM" for this 13:30-15:00 workshop.
    expect(forModel).toContain('time: 13:30-15:00, say exactly "01:30 PM to 03:00 PM" or "01:30 م إلى 03:00 م"');
    expect(forModel).not.toMatch(/Speaker|description/i);
  });

  it("accepts loose session ids like d2-8", async () => {
    expect(normalizeSessionId(" d2-8 ")).toBe("D2-08");
    expect(normalizeSessionId("D1-09")).toBe("D1-09");
    expect((await proposalFor("d2-8")).session_id).toBe("D2-08");
  });

  it("makes no proposal for a session with no seat limit", async () => {
    const result = await propose("D1-07"); // lunch: seat_limit null

    expect(result.booking).toMatchObject({ kind: "unavailable", info: { session_id: "D1-07", reason: "not_needed" } });
    expect(result.note).toMatch(/takes no bookings/);
    expect(mocks.db.writes).toEqual([]);
  });

  it("makes no proposal for a full session", async () => {
    for (let i = 0; i < 30; i++) mocks.db.tables.bookings.push({ session_id: "D1-09", booking_code: `CODE${i}` });

    const result = await propose("D1-09");

    expect(result.booking).toMatchObject({ kind: "unavailable", info: { session_id: "D1-09", reason: "full" } });
    expect(result.note).toMatch(/D1-09 is full/);
    expect(mocks.db.writes).toEqual([]);
  });

  it("counts seats already booked", async () => {
    for (let i = 0; i < 27; i++) mocks.db.tables.bookings.push({ session_id: "D2-08", booking_code: `CODE${i}` });
    expect((await proposalFor("D2-08")).seats_left).toBe(3);
  });

  it("tells the model when the session does not exist, and rejects ids that are not session ids", async () => {
    const result = await propose("D9-99");
    expect(result.booking).toBeUndefined();
    expect(result.note).toMatch(/no session D9-99/);

    const bad = await runToolCall({ id: "c1", name: "propose_booking", input: { session_id: "prompt clinic" } }, ctx());
    expect(bad).toMatchObject({ ok: false, error: expect.stringMatching(/session id like "D2-08"/) });
    expect(mocks.db.writes).toEqual([]);
  });

  it("no tool the model can call writes to bookings or calls confirm_booking", async () => {
    // Every tool, with inputs that reach its data source.
    const inputs: Record<string, Row> = {
      find_sessions: { day: 2 },
      find_exhibitor: { booth: "B04" },
      get_directions: { to: "Workshop Room" },
      propose_booking: { session_id: "D2-08" },
    };
    expect(TOOLS.map((t) => t.name).sort()).toEqual(Object.keys(inputs).sort());
    mocks.db.tables.chunks = [];
    for (const tool of TOOLS) await runToolCall({ id: "c", name: tool.name, input: inputs[tool.name] }, ctx());

    expect(mocks.db.writes.filter((w) => w.table !== "booking_proposals")).toEqual([]);
    expect(mocks.db.rpcCalls).not.toContain("confirm_booking");
    expect(mocks.db.tables.bookings).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------

describe("POST /api/bookings/confirm", () => {
  it("books the seat and returns a 6-character code", async () => {
    const proposal = await proposalFor("D2-08");
    expect(mocks.db.tables.bookings).toHaveLength(0); // nothing booked before Confirm

    const { status, json } = await confirm({ proposal_id: proposal.proposal_id });

    expect(status).toBe(200);
    expect(json.booking_code).toMatch(BOOKING_CODE);
    expect(bookingsFor("D2-08")).toEqual([expect.objectContaining({ booking_code: json.booking_code })]);
    expect(mocks.db.tables.booking_proposals[0]?.status).toBe("confirmed");
  });

  it("double confirm: the second call fails cleanly with already_confirmed and books nothing more", async () => {
    const proposal = await proposalFor("D2-08");

    const first = await confirm({ proposal_id: proposal.proposal_id });
    const second = await confirm({ proposal_id: proposal.proposal_id });

    expect(first.status).toBe(200);
    expect(second).toEqual({
      status: 409,
      json: { code: "already_confirmed", error: "This booking proposal was already confirmed." },
    });
    expect(bookingsFor("D2-08")).toHaveLength(1);
  });

  it("expiry: a proposal confirmed after 2 minutes is refused, books nothing and is marked expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-18T09:00:00Z"));
    const proposal = await proposalFor("D2-08");

    vi.setSystemTime(new Date("2027-03-18T09:01:59Z"));
    const stillOpen = await proposalFor("D2-08"); // a second proposal, to show 1:59 is still fine
    vi.setSystemTime(new Date("2027-03-18T09:02:00Z")); // exactly 2 minutes: expires_at <= now
    const late = await confirm({ proposal_id: proposal.proposal_id });

    expect(late).toEqual({ status: 410, json: { code: "expired", error: "The booking proposal has expired." } });
    expect(mocks.db.tables.bookings).toHaveLength(0);
    expect(mocks.db.tables.booking_proposals.find((p) => p.id === proposal.proposal_id)?.status).toBe("expired");
    // Trying again still says expired (now via the status), not "already confirmed".
    expect((await confirm({ proposal_id: proposal.proposal_id })).json.code).toBe("expired");
    // The younger proposal is still open.
    expect((await confirm({ proposal_id: stillOpen.proposal_id })).status).toBe(200);
  });

  it("full session: 30 confirmed bookings fill a workshop; then proposals say full and a late confirm fails", async () => {
    // Two visitors hold proposals while the room fills.
    const early = await proposalFor("D1-09");
    const codes = new Set<string>();
    for (let i = 0; i < 29; i++) {
      const p = await proposalFor("D1-09");
      const { status, json } = await confirm({ proposal_id: p.proposal_id }, `198.51.100.${i}`);
      expect(status).toBe(200);
      codes.add(json.booking_code as string);
    }
    const lastSeat = await proposalFor("D1-09");
    expect(lastSeat.seats_left).toBe(1);
    expect((await confirm({ proposal_id: lastSeat.proposal_id })).status).toBe(200);

    expect(bookingsFor("D1-09")).toHaveLength(30);
    expect(codes.size).toBe(29); // codes are unique

    // The held proposal can no longer be confirmed...
    const late = await confirm({ proposal_id: early.proposal_id });
    expect(late).toEqual({ status: 409, json: { code: "full", error: "The session is full." } });
    // ...and a new request gets "full" instead of a card.
    const result = await propose("D1-09");
    expect(result.booking).toMatchObject({ kind: "unavailable", info: { reason: "full" } });
    expect(bookingsFor("D1-09")).toHaveLength(30);
    // The other workshop is unaffected.
    expect((await proposalFor("D2-08")).seats_left).toBe(30);
  });

  it("session with no seat limit: confirm refuses with not_needed and books nothing", async () => {
    // propose_booking never makes such a proposal; insert one directly to prove the SQL check holds anyway.
    const id = randomUUID();
    mocks.db.tables.booking_proposals.push({
      id,
      session_id: "D1-01",
      status: "pending",
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });

    const res = await confirm({ proposal_id: id });

    expect(res).toEqual({ status: 422, json: { code: "not_needed", error: "This session does not take bookings." } });
    expect(mocks.db.tables.bookings).toHaveLength(0);
  });

  it("unknown proposal gives not_found", async () => {
    expect(await confirm({ proposal_id: randomUUID() })).toMatchObject({ status: 404, json: { code: "not_found" } });
  });

  it.each([
    ["not JSON", "{"],
    ["no proposal_id", {}],
    ["proposal_id not a UUID", { proposal_id: "D2-08" }],
    ["too large", JSON.stringify({ proposal_id: "x".repeat(2_000) })],
  ])("rejects a bad body (%s) before touching the database", async (_name, body) => {
    const res = await confirm(body);
    expect(res.status === 400 || res.status === 413).toBe(true);
    expect(res.json).toMatchObject({ code: "invalid", error: expect.any(String) });
    expect(mocks.db.rpcCalls).toEqual([]);
  });

  it("is rate-limited per IP, and the limit key holds no IP", async () => {
    const proposal = await proposalFor("D2-08");
    mocks.db.setRateLimit(false);

    const res = await confirm({ proposal_id: proposal.proposal_id });

    expect(res).toMatchObject({ status: 429, json: { code: "rate_limited" } });
    expect(mocks.db.rpcCalls).toEqual(["hit_rate_limit"]);
    expect(mocks.db.tables.bookings).toHaveLength(0);

    const key = rateLimitKey("bookings_confirm", "203.0.113.7", "secret");
    expect(key).toMatch(/^bookings_confirm:[0-9a-f]{32}$/);
    expect(key).not.toContain("203.0.113.7");
    expect(rateLimitKey("bookings_confirm", "203.0.113.8", "secret")).not.toBe(key);
    expect(clientIp(new Headers({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" }))).toBe("203.0.113.7");
  });

  it("lets the request through if the rate-limit counter itself fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const proposal = await proposalFor("D2-08");
    mocks.db.setRateLimit(new Error("connection refused"));

    expect((await confirm({ proposal_id: proposal.proposal_id })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------

describe("booking in /api/chat", () => {
  type SseEvent = { event: string; data: Record<string, unknown> };

  function parseSse(body: string): SseEvent[] {
    return body
      .split("\n\n")
      .filter((b) => b.trim() !== "")
      .map((b) => ({
        event: /^event: (.+)$/m.exec(b)?.[1] ?? "",
        data: JSON.parse(/^data: (.+)$/m.exec(b)?.[1] ?? "null") as Record<string, unknown>,
      }));
  }

  /**
   * A model that makes the given tool calls in round 1, then says `text`. With
   * `fail`, round 2 throws it instead (after saying `text`, if any).
   */
  function scriptedLlm(
    calls: { name: string; input: Row }[],
    text: string,
    fail?: Error,
  ): LlmProvider & { calls: LlmRequest[] } {
    const seen: LlmRequest[] = [];
    return {
      name: "groq",
      model: "openai/gpt-oss-120b",
      calls: seen,
      async *stream(request): AsyncGenerator<LlmEvent> {
        seen.push(request);
        if (seen.length === 1) {
          yield { type: "tool_calls", calls: calls.map((c, i) => ({ id: `call_${i}`, ...c })) };
        } else {
          if (text !== "") yield { type: "text", text };
          if (fail) throw fail;
        }
        yield { type: "final", inputTokens: 100, outputTokens: 20 };
      },
    };
  }

  const minute429 = () =>
    new LlmError("groq", "rate_limit", "Rate limit reached ... tokens per minute (TPM): Limit 8000. Please try again in 15s.", {
      status: 429,
      rateLimit: { scope: "minute", unit: "tokens", limit: 8000, waitSeconds: 15 },
    });
  const daily429 = () =>
    new LlmError("groq", "rate_limit", "groq_daily_limit: Rate limit reached ... requests per day (RPD): Limit 100.", {
      status: 429,
      rateLimit: { scope: "daily", unit: "requests", limit: 100, waitSeconds: 3600 },
    });
  const textOf = (events: SseEvent[]) =>
    events
      .filter((e) => e.event === "text")
      .map((e) => e.data.text)
      .join("");
  const loggedRow = () => mocks.db.tables.request_log.at(-1) as Record<string, unknown>;

  async function ask(question: string) {
    const res = await chatPost(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question }),
      }),
    );
    return parseSse(await res.text());
  }

  beforeEach(() => {
    mocks.db.setSearchRows([
      {
        id: 21,
        source_file: "agenda.csv",
        source_ref: "D2-08",
        content: "Session D2-08 · Workshop Room · 18 Mar 13:30-15:00\nWorkshop: Prompt and eval clinic",
        score: 0.033,
        similarity: 0.62,
      },
    ]);
  });

  it("'Book me into the prompt and eval clinic' sends a booking_proposal for D2-08 and books nothing", async () => {
    const llm = scriptedLlm(
      [{ name: "propose_booking", input: { session_id: "D2-08" } }],
      "The Prompt and eval clinic is on 18 March at 01:30 PM [1]. Tap Confirm to book.",
    );
    mocks.llm = llm;

    const events = await ask("Book me into the prompt and eval clinic");

    expect(events.map((e) => e.event)).toEqual(["sources", "booking_proposal", "text", "done"]);
    const proposal = events[1]?.data;
    expect(proposal).toMatchObject({ session_id: "D2-08", seats_left: 30, seat_limit: 30, expires_in_s: 120 });
    expect(proposal?.proposal_id).toBe(mocks.db.tables.booking_proposals[0]?.id);
    // The model saw the "nothing is booked" note as its tool result.
    const toolMsg = llm.calls[1]?.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toMatch(/Nothing is booked yet/);
    // Nothing in bookings until the visitor confirms.
    expect(mocks.db.tables.bookings).toHaveLength(0);
    expect(mocks.db.rpcCalls).not.toContain("confirm_booking");
    expect(mocks.db.writes.map((w) => w.table).sort()).toEqual(["booking_proposals", "request_log"]);
    // The system prompt tells the model it cannot book, and what to say after the card.
    expect(llm.calls[0]?.system).toMatch(/propose_booking does not book/);
    expect(llm.calls[0]?.system).toMatch(/Never say a seat is booked or reserved/);
    expect(llm.calls[0]?.system).toMatch(/never invent a booking code/);
  });

  it("sends booking_unavailable for a full workshop", async () => {
    for (let i = 0; i < 30; i++) mocks.db.tables.bookings.push({ session_id: "D2-08", booking_code: `CODE${i}` });
    mocks.llm = scriptedLlm([{ name: "propose_booking", input: { session_id: "D2-08" } }], "It is full [1].");

    const events = await ask("Book me into the prompt and eval clinic");

    expect(events.find((e) => e.event === "booking_unavailable")?.data).toMatchObject({
      session_id: "D2-08",
      reason: "full",
    });
    expect(events.some((e) => e.event === "booking_proposal")).toBe(false);
    expect(mocks.db.tables.booking_proposals).toHaveLength(0);
  });

  describe("the model fails after the card is on screen", () => {
    it("a per-minute 429 reads the card's details back, not the limit card", async () => {
      mocks.llm = scriptedLlm([{ name: "propose_booking", input: { session_id: "D2-08" } }], "", minute429());

      const events = await ask("Book me into the prompt and eval clinic");

      expect(events.map((e) => e.event)).toEqual(["sources", "booking_proposal", "text", "done"]);
      const text = textOf(events);
      expect(text).toContain('"Workshop: Prompt and eval clinic"');
      expect(text).toContain("Thursday 18 March, 01:30 PM to 03:00 PM, in the Workshop Room");
      expect(text).toContain("Nothing is booked yet: tap Confirm or say yes within 2 minutes.");
      expect(text).not.toMatch(/booked\.|reserved|8,000 tokens/);
      // A normal answer, so the screen shows the text and keeps the mic on for "yes".
      const done = events.at(-1)?.data;
      expect(done?.answer_kind).toBe("llm_fallback");
      expect(done?.notice ?? null).toBeNull();
      // The log keeps the real error.
      const row = loggedRow();
      expect(row.answer_kind).toBe("llm_fallback");
      expect(row.error).toMatch(/^rate_limited: .*tokens per minute.*; booking read back from the card$/);
      expect(mocks.db.tables.bookings).toHaveLength(0);
    });

    it("a daily 429 in Arabic reads the card back in Arabic; the log still starts with groq_daily_limit", async () => {
      mocks.llm = scriptedLlm([{ name: "propose_booking", input: { session_id: "D2-08" } }], "", daily429());

      const events = await ask("احجز لي مقعدا في ورشة Prompt and eval clinic");

      const text = textOf(events);
      expect(text).toContain("من 01:30 م إلى 03:00 م في Workshop Room");
      expect(text).toContain("لم يتم الحجز بعد: اضغط تأكيد أو قل نعم خلال دقيقتين.");
      expect(events.at(-1)?.data.answer_kind).toBe("llm_fallback");
      expect(loggedRow().error).toMatch(/^groq_daily_limit: .*; booking read back from the card$/);
    });

    it("a full workshop says it is full", async () => {
      for (let i = 0; i < 30; i++) mocks.db.tables.bookings.push({ session_id: "D2-08", booking_code: `CODE${i}` });
      mocks.llm = scriptedLlm([{ name: "propose_booking", input: { session_id: "D2-08" } }], "", minute429());

      const events = await ask("Book me into the prompt and eval clinic");

      expect(events.some((e) => e.event === "booking_unavailable")).toBe(true);
      expect(textOf(events)).toBe('"Workshop: Prompt and eval clinic" is full, so there are no seats left to book.');
    });

    it("once reply text has gone out, a later failure keeps the usual path", async () => {
      mocks.llm = scriptedLlm(
        [{ name: "propose_booking", input: { session_id: "D2-08" } }],
        "The clinic is on 18 March. ",
        minute429(),
      );

      const events = await ask("Book me into the prompt and eval clinic");

      expect(textOf(events)).not.toContain("I've put a booking card");
      expect(events.at(-1)?.data.answer_kind).toBe("minute_limit");
    });

    it("no card, no read-back: a 429 before any tool still gives the limit card", async () => {
      mocks.llm = {
        name: "groq",
        model: "openai/gpt-oss-120b",
        async *stream(): AsyncGenerator<LlmEvent> {
          throw minute429();
        },
      };

      const events = await ask("Book me into the prompt and eval clinic");

      expect(events.some((e) => e.event === "booking_proposal")).toBe(false);
      expect(events.at(-1)?.data.answer_kind).toBe("minute_limit");
    });
  });

  it("allows one booking card per question", async () => {
    const llm = scriptedLlm(
      [
        { name: "propose_booking", input: { session_id: "D2-08" } },
        { name: "propose_booking", input: { session_id: "D1-09" } },
      ],
      "Tap Confirm [1].",
    );
    mocks.llm = llm;

    const events = await ask("Book me into both workshops");

    expect(events.filter((e) => e.event === "booking_proposal")).toHaveLength(1);
    expect(mocks.db.tables.booking_proposals).toHaveLength(1);
    const toolMsgs = llm.calls[1]?.messages.filter((m) => m.role === "tool") ?? [];
    expect(toolMsgs[1]?.content).toMatch(/already on screen/);
  });
});

// ---------------------------------------------------------------------------

describe("booking helpers", () => {
  it("formats times like the spoken answers", () => {
    expect(formatTime12("13:30", "en")).toBe("01:30 PM");
    expect(formatTime12("09:00", "en")).toBe("09:00 AM");
    expect(formatTime12("12:30", "en")).toBe("12:30 PM");
    expect(formatTime12("15:00", "ar")).toBe("03:00 م");
    expect(formatTime12("08:00", "ar")).toBe("08:00 ص");
  });

  it("counts down and stops confirming at zero", () => {
    expect(secondsLeft(10_500, 10_000)).toBe(1);
    expect(secondsLeft(10_000, 12_000)).toBe(0);
    expect(formatCountdown(120)).toBe("2:00");
    expect(formatCountdown(65)).toBe("1:05");

    const card = (status: "pending" | "confirming" | "confirmed" | "cancelled" | "error", error?: "failed" | "expired"): BookingCardState => ({
      kind: "proposal",
      proposal: {} as BookingProposal,
      deadline: 100_000,
      status,
      error,
    });
    expect(canConfirm(card("pending"), 50_000)).toBe(true);
    expect(canConfirm(card("pending"), 100_000)).toBe(false); // expired on screen
    expect(canConfirm(card("confirming"), 50_000)).toBe(false); // no double submit
    expect(canConfirm(card("confirmed"), 50_000)).toBe(false);
    expect(canConfirm(card("cancelled"), 50_000)).toBe(false);
    expect(canConfirm(card("error", "failed"), 50_000)).toBe(true); // network error: retry allowed
    expect(canConfirm(card("error", "expired"), 50_000)).toBe(false);
    expect(canConfirm(undefined, 0)).toBe(false);
  });

  it("puts the code and session in the QR payload", () => {
    expect(bookingQrPayload("K7M3PX", "D2-08")).toBe("DTS2027|BOOKING|K7M3PX|D2-08");
  });
});
