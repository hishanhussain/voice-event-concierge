/**
 * Cleans the model's answer text before it reaches the screen, the log and the
 * conversation history. The prompt asks for plain spoken sentences, but
 * gpt-oss still writes some markdown ("tap **Confirm**") and now and then cites
 * as "【1】" or "【1†L3-L5】" instead of "[1]", which the screen cannot turn into
 * a source card (seen in manual checks on 24 Dec 2026).
 *
 * Text arrives in small pieces, so a marker can be cut in two ("*" then
 * "*Confirm"). The streaming cleaner holds back only what could still be the
 * start of one and sends the rest at once; flush() at the end of each model
 * round lets the last held characters go.
 *
 * Pure: no server imports, so tests and the client can use it too.
 */

/** "【1】", "【1, 2】", "【１】", "【1†L3-L5】"; group 1 is the number list. */
const FULLWIDTH_CITE = /【\s*([0-9٠-٩０-９]{1,2}(?:\s*[,،、]\s*[0-9٠-٩０-９]{1,2})*)\s*(?:†[^】\n]{0,40})?】/g;

/** Longest "【..." held back while waiting for its "】". */
const MAX_HELD_CITE = 48;

function toPlainCiteList(list: string): string {
  return list
    .replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10))
    .replace(/[،、]/g, ",")
    .replace(/\s+/g, "")
    .replace(/,/g, ", ");
}

/**
 * Cleans a piece of answer text. `atLineStart` says whether the piece begins
 * a line (the start of the answer, or right after a newline), so a heading or
 * bullet marker there is removed, but "13:30 " + "- 15:00" is left alone.
 */
export function cleanAnswerPiece(text: string, atLineStart: boolean): string {
  const cited = text.replace(FULLWIDTH_CITE, (_m, list: string) => `[${toPlainCiteList(list)}]`);
  const lines = cited.split("\n").map((line, i) =>
    i === 0 && !atLineStart ? line : line.replace(/^[ \t]{0,3}(?:#{1,6}|[-*•])[ \t]+/, ""),
  );
  return lines.join("\n").replace(/\*\*|__|\*|`/g, "");
}

/** Cleans a whole answer at once. */
export function cleanAnswerText(text: string): string {
  return cleanAnswerPiece(text, true);
}

/** Where to stop sending: everything from here on could still become a marker. */
function holdFrom(buf: string, atLineStart: boolean): number {
  let cut = buf.length;
  const trailing = /[*_`]+$/.exec(buf);
  if (trailing) cut = trailing.index;
  const open = buf.lastIndexOf("【");
  if (open !== -1 && !buf.includes("】", open) && buf.length - open <= MAX_HELD_CITE) {
    cut = Math.min(cut, open);
  }
  // A line that so far is only "#", "-", "*", "•" or spaces may be a heading or bullet.
  const nl = buf.lastIndexOf("\n");
  const lineStart = nl !== -1 ? nl + 1 : atLineStart ? 0 : -1;
  if (lineStart !== -1 && buf.length - lineStart < 8 && /^[ \t#*•-]*$/.test(buf.slice(lineStart))) {
    cut = Math.min(cut, lineStart);
  }
  return cut;
}

export type AnswerCleaner = {
  /** Adds a streamed piece; returns the clean text that is safe to send now (may be ""). */
  push(delta: string): string;
  /** Returns whatever is still held back, cleaned. Call when a model round ends. */
  flush(): string;
};

export function createAnswerCleaner(): AnswerCleaner {
  let held = "";
  let atLineStart = true;

  function emit(piece: string): string {
    if (piece === "") return "";
    const out = cleanAnswerPiece(piece, atLineStart);
    atLineStart = piece.endsWith("\n");
    return out;
  }

  return {
    push(delta) {
      held += delta;
      const cut = holdFrom(held, atLineStart);
      const piece = held.slice(0, cut);
      held = held.slice(cut);
      return emit(piece);
    },
    flush() {
      const piece = held;
      held = "";
      return emit(piece);
    },
  };
}
