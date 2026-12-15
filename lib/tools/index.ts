import "server-only";
import { z } from "zod";
import type { ToolCall, ToolSpec } from "@/lib/llm/types";
import { findExhibitor } from "@/lib/tools/findExhibitor";
import { findSessions } from "@/lib/tools/findSessions";
import { getDirections } from "@/lib/tools/getDirections";
import { proposeBooking } from "@/lib/tools/proposeBooking";
import { ToolError, type ToolContext, type ToolDefinition, type ToolResult } from "@/lib/tools/types";

/**
 * The tools the model may call from /api/chat. The first three only read.
 * propose_booking writes one pending `booking_proposals` row and nothing else:
 * no tool can write to `bookings`. A seat is booked only by
 * /api/bookings/confirm, which the visitor triggers, never the model.
 */
export const TOOLS: ToolDefinition[] = [
  findSessions as unknown as ToolDefinition,
  findExhibitor as unknown as ToolDefinition,
  getDirections as unknown as ToolDefinition,
  proposeBooking as unknown as ToolDefinition,
];

/** A zod object schema as plain JSON Schema, the shape both providers accept. */
export function toJsonSchema(schema: z.ZodObject): Record<string, unknown> {
  // io "input": describe what the model sends, before coercion.
  const json = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export const TOOL_SPECS: ToolSpec[] = TOOLS.map((t) => ({
  name: t.name,
  description: t.description,
  parameters: toJsonSchema(t.schema),
}));

export type ToolOutcome =
  | { ok: true; name: string; result: ToolResult }
  | { ok: false; name: string; error: string };

/**
 * Models often send null or "" for filters they do not use; treat those as
 * left out so the zod check does not reject an otherwise good call.
 */
function dropEmpty(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null && v !== ""));
}

/**
 * Validates and runs one tool call. Never throws for a bad call or a failed
 * lookup: the error goes back to the model as the tool result, so it can fix
 * its input or answer without the tool.
 */
export async function runToolCall(
  call: ToolCall,
  ctx: ToolContext,
  tools: ToolDefinition[] = TOOLS,
): Promise<ToolOutcome> {
  const tool = tools.find((t) => t.name === call.name);
  if (!tool) return { ok: false, name: call.name, error: `Unknown tool "${call.name}".` };

  const parsed = tool.schema.safeParse(dropEmpty(call.input));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
    return { ok: false, name: tool.name, error: `Invalid input: ${issues}` };
  }
  try {
    return { ok: true, name: tool.name, result: await tool.run(parsed.data, ctx) };
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    const message = err instanceof ToolError ? err.message : err instanceof Error ? err.message : String(err);
    console.error(`tool ${tool.name} failed:`, message);
    return { ok: false, name: tool.name, error: "The lookup failed. Answer from the passages you have." };
  }
}

/** Tool rounds per question (PLAN.md M7); after these the model must answer. */
export const MAX_TOOL_ROUNDS = 3;
/** Calls run per round; extra calls in one round get an error result. */
export const MAX_CALLS_PER_ROUND = 4;
