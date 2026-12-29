import type { SupabaseClient } from "@supabase/supabase-js";
import type { z } from "zod";
import type { BookingProposal, BookingUnavailable } from "@/lib/booking";

/**
 * One item a tool found. The chat route numbers each one as a source, sends it
 * to the screen as a source card and to the model as "[n] (file, ref)". `file`
 * and `ref` follow ingest/chunkers.py, so a tool result about D1-11 and a search
 * passage about D1-11 share one number.
 */
export type ToolSource = {
  file: string;
  ref: string;
  /** The full text, for the source card on screen. */
  content: string;
  /**
   * A shorter text for the model, when the tool trims what goes back to it
   * (fewer tokens against Groq's free per-minute limit). The card keeps `content`.
   */
  modelContent?: string;
};

export type ToolResult = {
  sources: ToolSource[];
  /** A line for the model, e.g. "No sessions match" or "Showing the first 10 of 14". */
  note?: string;
  /**
   * propose_booking only: what to put on screen. The chat route sends it as a
   * `booking_proposal` or `booking_unavailable` event; the model sees only the note.
   */
  booking?: { kind: "proposal"; proposal: BookingProposal } | { kind: "unavailable"; info: BookingUnavailable };
};

export type ToolContext = {
  supabase: () => SupabaseClient;
  signal?: AbortSignal;
};

export type ToolDefinition<Schema extends z.ZodObject = z.ZodObject> = {
  name: string;
  /** Model-facing: when to call the tool and what it returns. */
  description: string;
  schema: Schema;
  run(input: z.infer<Schema>, ctx: ToolContext): Promise<ToolResult>;
};

/** Thrown by a tool when its data source fails; the model is told, the answer goes on. */
export class ToolError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ToolError";
  }
}
