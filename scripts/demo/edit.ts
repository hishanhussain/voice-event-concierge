/**
 * Turns the raw recording into the demo video and the README GIF.
 *
 *   npx tsx scripts/demo/edit.ts [--cut]
 *
 * Reads scripts/demo/out/raw.mkv and markers.json from record.ts. By default
 * the video is one continuous take, from the start of the first shot to the
 * end of the last, with nothing cut out. With --cut, only each shot is kept
 * and the gaps between shots are dropped. Either way it is scaled to
 * 1920x1080 with one caption per shot burned in. Writes:
 *   scripts/demo/out/demo.mp4   the video (upload it; too big for git)
 *   docs/demo.gif               the English question shot, for the README
 * Prints the length; with --cut it also warns if that is over 90 seconds.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAPTIONS, OUT_DIR, type Marker } from "./shots";

const MAX_SECONDS = 90;
const CUT = process.argv.includes("--cut");
const GIF_SHOT = "en-parking";

const { markers } = JSON.parse(readFileSync(join(OUT_DIR, "markers.json"), "utf8")) as { markers: Marker[] };
if (markers.length === 0) throw new Error("markers.json has no shots: run record.ts first");

function srtTime(s: number): string {
  const ms = Math.round(s * 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

// The parts of raw.mkv that are kept: every shot (--cut), or one span from the first to the last.
const first = markers[0];
const last = markers[markers.length - 1];
const spans = CUT ? markers.map((m) => ({ start: m.start, end: m.end })) : [{ start: first.start, end: last.end }];

// Captions on the output timeline. In one take, a caption runs until the next shot starts.
const srt: string[] = [];
markers.forEach((m, i) => {
  const caption = CAPTIONS[m.shot];
  if (!caption) return;
  let from: number;
  let to: number;
  if (CUT) {
    from = markers.slice(0, i).reduce((sum, p) => sum + (p.end - p.start), 0);
    to = from + (m.end - m.start);
  } else {
    from = m.start - first.start;
    to = (markers[i + 1]?.start ?? last.end) - first.start;
  }
  srt.push(`${i + 1}\n${srtTime(from)} --> ${srtTime(to)}\n${caption}\n`);
});
writeFileSync(join(OUT_DIR, "captions.srt"), srt.join("\n"), "utf8");
const total = spans.reduce((sum, p) => sum + (p.end - p.start), 0);

// One trim per span, then concat, then scale and captions.
const parts = spans.map(
  (m, i) =>
    `[0:v]trim=${m.start.toFixed(3)}:${m.end.toFixed(3)},setpts=PTS-STARTPTS[v${i}];` +
    `[0:a]atrim=${m.start.toFixed(3)}:${m.end.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`,
);
const concatInputs = spans.map((_, i) => `[v${i}][a${i}]`).join("");
const style = "FontName=Segoe UI,FontSize=13,PrimaryColour=&H00FFFFFF,BackColour=&H99000000,BorderStyle=4,Outline=0,Shadow=0,MarginV=28";
const filter =
  parts.join(";") +
  `;${concatInputs}concat=n=${spans.length}:v=1:a=1[cv][ca]` +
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

console.log(`Video: ${join(OUT_DIR, "demo.mp4")} (${total.toFixed(1)} s, ${CUT ? "shots cut together" : "one continuous take"})`);
if (gifShot) console.log("GIF:   docs/demo.gif");
if (CUT && total > MAX_SECONDS) {
  console.warn(`Over ${MAX_SECONDS} s by ${(total - MAX_SECONDS).toFixed(1)} s: shorten a shot (the eval scroll or a long answer).`);
}
