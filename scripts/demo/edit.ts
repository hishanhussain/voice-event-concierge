/**
 * Cuts the raw recording into the demo video and the README GIF.
 *
 *   npx tsx scripts/demo/edit.ts
 *
 * Reads scripts/demo/out/raw.mkv and markers.json from record.ts. Keeps each
 * shot from its start to its end (the waits between shots are dropped),
 * scales to 1920x1080, and burns in one caption per shot. Writes:
 *   scripts/demo/out/demo.mp4   the video (upload it; too big for git)
 *   docs/demo.gif               the English question shot, for the README
 * Prints the length and warns if it is over 90 seconds.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAPTIONS, OUT_DIR, type Marker } from "./shots";

const MAX_SECONDS = 90;
const GIF_SHOT = "en-parking";

const { markers } = JSON.parse(readFileSync(join(OUT_DIR, "markers.json"), "utf8")) as { markers: Marker[] };
if (markers.length === 0) throw new Error("markers.json has no shots: run record.ts first");

function srtTime(s: number): string {
  const ms = Math.round(s * 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

// Captions on the cut timeline.
let t = 0;
const srt: string[] = [];
markers.forEach((m, i) => {
  const length = m.end - m.start;
  const caption = CAPTIONS[m.shot];
  if (caption) srt.push(`${i + 1}\n${srtTime(t)} --> ${srtTime(t + length)}\n${caption}\n`);
  t += length;
});
writeFileSync(join(OUT_DIR, "captions.srt"), srt.join("\n"), "utf8");
const total = t;

// One trim per shot, then concat, then scale and captions.
const parts = markers.map(
  (m, i) =>
    `[0:v]trim=${m.start.toFixed(3)}:${m.end.toFixed(3)},setpts=PTS-STARTPTS[v${i}];` +
    `[0:a]atrim=${m.start.toFixed(3)}:${m.end.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`,
);
const concatInputs = markers.map((_, i) => `[v${i}][a${i}]`).join("");
const style = "FontName=Segoe UI,FontSize=20,PrimaryColour=&H00FFFFFF,BackColour=&H99000000,BorderStyle=4,Outline=0,Shadow=0,MarginV=28";
const filter =
  parts.join(";") +
  `;${concatInputs}concat=n=${markers.length}:v=1:a=1[cv][ca]` +
  `;[cv]scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,subtitles=captions.srt:force_style='${style}'[outv]`;

// Run from OUT_DIR so the subtitles path needs no escaping.
execFileSync(
  "ffmpeg",
  ["-y", "-loglevel", "error", "-i", "raw.mkv", "-filter_complex", filter, "-map", "[outv]", "-map", "[ca]",
    "-c:v", "libx264", "-preset", "slow", "-crf", "22", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "demo.mp4"],
  { cwd: OUT_DIR, stdio: "inherit" },
);

// The GIF: the English question shot, small enough for a README.
const gifShot = markers.find((m) => m.shot === GIF_SHOT);
if (gifShot) {
  const gifLength = Math.min(gifShot.end - gifShot.start, 14);
  const gifFilter = "fps=10,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer:bayer_scale=4";
  execFileSync(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-ss", gifShot.start.toFixed(3), "-t", gifLength.toFixed(3), "-i", "raw.mkv", "-filter_complex", gifFilter, "../../../docs/demo.gif"],
    { cwd: OUT_DIR, stdio: "inherit" },
  );
}

console.log(`Video: ${join(OUT_DIR, "demo.mp4")} (${total.toFixed(1)} s)`);
if (gifShot) console.log("GIF:   docs/demo.gif");
if (total > MAX_SECONDS) {
  console.warn(`Over ${MAX_SECONDS} s by ${(total - MAX_SECONDS).toFixed(1)} s: shorten a shot (the eval scroll or a long answer).`);
}
