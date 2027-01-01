/**
 * Makes the spoken questions for the demo video, once.
 *
 *   npx tsx scripts/demo/make-clips.ts [--base-url http://localhost:3000] [--force]
 *
 * Calls the app's own /api/tts (Groq Orpheus, free plan, about 100 requests a
 * day), so the app must be running. One request per clip, a few seconds
 * apart to stay under the route's 10-a-minute limit. Existing clips are kept
 * unless --force. Each WAV gets 0.3 s of silence in front so the kiosk's
 * level meter starts from quiet.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLIP_DIR, CLIPS } from "./shots";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const baseUrl = arg("--base-url", "http://localhost:3000").replace(/\/$/, "");
const force = process.argv.includes("--force");

async function main() {
  mkdirSync(CLIP_DIR, { recursive: true });
  for (const clip of CLIPS) {
    const out = join(CLIP_DIR, `${clip.id}.wav`);
    if (existsSync(out) && !force) {
      console.log(`${clip.id}: kept`);
      continue;
    }
    const res = await fetch(`${baseUrl}/api/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: clip.text, lang: clip.lang }),
    });
    if (!res.ok) {
      // A free-limit or billing error: stop here (CLAUDE.md no-spend rule).
      throw new Error(`${clip.id}: /api/tts answered ${res.status}: ${await res.text()}`);
    }
    const raw = join(CLIP_DIR, `${clip.id}.raw.wav`);
    writeFileSync(raw, Buffer.from(await res.arrayBuffer()));
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", raw, "-af", "adelay=300:all=1", "-ar", "48000", "-ac", "1", out]);
    unlinkSync(raw);
    console.log(`${clip.id}: ${out}`);
    await new Promise((r) => setTimeout(r, 7_000));
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
