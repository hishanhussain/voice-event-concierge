/**
 * Records the raw demo video: drives the real kiosk in full-screen Edge and
 * captures the screen and the system sound with ffmpeg.
 *
 *   npx tsx scripts/demo/record.ts [--base-url https://voice-event-concierge.vercel.app]
 *                                  [--eval-url <page with the eval table>]
 *
 * Needs: scripts/demo/clips/*.wav (make-clips.ts), Microsoft Edge, ffmpeg on PATH, and the
 * "virtual-audio-capturer" DirectShow device for system sound. Do not touch
 * the mouse or keyboard while it runs, and keep the sound on.
 *
 * The microphone is the only fake part: getUserMedia is replaced with a
 * stream that plays the next question clip, also out loud so the video has
 * it. Everything after that is the real pipeline: /api/stt (Whisper),
 * /api/chat (search + LLM), and the kiosk's spoken answer, in the Groq
 * Orpheus voice (?tts=orpheus) because an automated Edge has no Arabic voice.
 *
 * Cost on the free plans: about 5 LLM requests, 5 Whisper requests and 20 to
 * 30 Orpheus requests (one per spoken sentence, EN and AR each own a limit). The
 * booking shot writes one real booking; the script prints its code so it can
 * be removed with cleanup-booking.ts.
 *
 * Before each new question it pauses 30 s, so Voyage's 3-a-minute embedding
 * limit is never hit; markers.json lists the pauses and edit.ts cuts them.
 *
 * Writes scripts/demo/out/raw.mkv and scripts/demo/out/markers.json (when each
 * shot starts and ends, in seconds from the start of the recording).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { CLIP_DIR, OUT_DIR, QUESTION_GAP_SECONDS, type Gap, type Lang, type Marker, type ShotId } from "./shots";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const baseUrl = arg("--base-url", "https://voice-event-concierge.vercel.app").replace(/\/$/, "");
const evalUrl = arg("--eval-url", "https://github.com/hishanhussain/voice-event-concierge#eval-results");

/** UI labels the script clicks (lib/ui-text.ts). */
const LABEL = {
  startEn: "Start in English",
  mic: { en: "Talk: hold the button, or tap it and speak", ar: "تحدّث: اضغط مع الاستمرار، أو اضغط مرة وتكلّم" },
  listen: { en: "Listen", ar: "استمع" },
  openSource: (n: number) => `Open source ${n}`,
  close: "Close",
  arabic: "عربي",
};

/** Replaces the microphone with the clip named in window.__demoClip. Runs in the page. */
const FAKE_MIC = `(() => {
  // Track every audio element the kiosk plays (the Orpheus voice), so quiet() can tell when it stops.
  const media = new Set();
  window.__demoMedia = media;
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { media.add(this); return play.call(this); };
  const md = navigator.mediaDevices;
  const real = md.getUserMedia.bind(md);
  md.getUserMedia = async (constraints) => {
    if (!constraints || !constraints.audio) return real(constraints);
    const id = window.__demoClip;
    window.__demoClip = null;
    if (!id) throw new DOMException("no demo clip queued", "NotFoundError");
    const ctx = new AudioContext();
    const data = await (await fetch("/__demo/clips/" + id + ".wav")).arrayBuffer();
    const buffer = await ctx.decodeAudioData(data);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const dest = ctx.createMediaStreamDestination();
    source.connect(dest);
    source.connect(ctx.destination); // heard in the video
    setTimeout(() => source.start(), 200);
    for (const track of dest.stream.getTracks()) {
      const stop = track.stop.bind(track);
      track.stop = () => { stop(); try { source.stop(); } catch {} void ctx.close(); };
    }
    return dest.stream;
  };
})();`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let recordStart = 0;
const markers: Marker[] = [];
const gaps: Gap[] = [];
const now = () => (Date.now() - recordStart) / 1000;

/** Pauses before the next question (Voyage's 3-a-minute limit); edit.ts cuts the pause out. */
async function gap() {
  const start = now();
  console.log(`${start.toFixed(1)}s  (pause ${QUESTION_GAP_SECONDS} s, cut later)`);
  await sleep(QUESTION_GAP_SECONDS * 1000);
  gaps.push({ start, end: now() });
}

async function shot(id: ShotId, run: () => Promise<void>) {
  const start = now();
  console.log(`${start.toFixed(1)}s  ${id}`);
  await run();
  markers.push({ shot: id, start, end: now() });
}

/**
 * Taps the mic with the next clip queued; the kiosk sends after the pause that
 * follows it. Returns how many answers were on screen before, so answered()
 * can wait for the new one.
 */
async function ask(page: Page, clip: string, lang: Lang): Promise<number> {
  const before = await page.locator("article").count();
  await page.evaluate((id) => ((window as unknown as { __demoClip: string }).__demoClip = id), clip);
  await page.getByRole("button", { name: LABEL.mic[lang], exact: true }).last().click();
  return before;
}

/** Waits until answer number `index` (0-based) is complete and the kiosk has stopped talking. */
async function answered(page: Page, index: number, lang: Lang, timeoutMs = 60_000) {
  await page
    .locator("article")
    .nth(index)
    .getByRole("button", { name: LABEL.listen[lang], exact: true })
    .waitFor({ timeout: timeoutMs });
  await quiet(page);
}

/** Waits until the kiosk's voice (browser speech or an Orpheus audio clip) has been silent for a moment. */
async function quiet(page: Page, settleMs = 1_200, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  let silentSince = 0;
  while (Date.now() < until) {
    const speaking = await page.evaluate(() => {
      const media = (window as unknown as { __demoMedia?: Set<HTMLMediaElement> }).__demoMedia ?? new Set();
      const playing = [...media].some((m) => !m.paused && !m.ended && m.currentTime > 0);
      return playing || window.speechSynthesis.speaking || window.speechSynthesis.pending;
    });
    if (speaking) silentSince = 0;
    else if (!silentSince) silentSince = Date.now();
    else if (Date.now() - silentSince >= settleMs) return;
    await sleep(200);
  }
  throw new Error("the kiosk kept talking for over a minute");
}

function startCapture(width: number, height: number, out: string): ChildProcess {
  const ff = spawn(
    "ffmpeg",
    [
      "-y", "-loglevel", "error",
      "-f", "gdigrab", "-framerate", "30", "-offset_x", "0", "-offset_y", "0", "-video_size", `${width}x${height}`, "-draw_mouse", "0", "-i", "desktop",
      "-f", "dshow", "-audio_buffer_size", "50", "-i", "audio=virtual-audio-capturer",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "160k",
      out,
    ],
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  return ff;
}

async function stopCapture(ff: ChildProcess) {
  const done = new Promise<void>((r) => ff.once("exit", () => r()));
  ff.stdin?.write("q");
  ff.stdin?.end();
  await done;
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const browser = await chromium.launch({
    channel: "msedge",
    headless: false,
    ignoreDefaultArgs: ["--enable-automation", "--mute-audio"],
    args: ["--autoplay-policy=no-user-gesture-required", "--window-position=0,0", "--hide-scrollbars"],
  });
  const context = await browser.newContext({ viewport: null, locale: "en-US" });
  await context.addInitScript(FAKE_MIC);
  await context.route("**/__demo/clips/*.wav", (route) => {
    const name = new URL(route.request().url()).pathname.split("/").pop() ?? "";
    return route.fulfill({ path: resolve(CLIP_DIR, name), contentType: "audio/wav" });
  });
  const page = await context.newPage();
  // Full screen through the DevTools protocol: launch flags for it are ignored under Playwright.
  const cdp = await context.newCDPSession(page);
  const { windowId } = await cdp.send("Browser.getWindowForTarget");
  await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "fullscreen" } });
  // tts=orpheus: the kiosk's optional Groq voice. An automated Edge profile gets
  // only the local Windows voices, which have no Arabic.
  await page.goto(`${baseUrl}/?kiosk=1&tts=orpheus`, { waitUntil: "networkidle" });
  await sleep(2_000);

  const screen = await page.evaluate(() => ({
    w: Math.round(window.screen.width * window.devicePixelRatio),
    h: Math.round(window.screen.height * window.devicePixelRatio),
  }));
  const raw = join(OUT_DIR, "raw.mkv");
  const ff = startCapture(screen.w - (screen.w % 2), screen.h - (screen.h % 2), raw);
  recordStart = Date.now();
  await sleep(1_000);

  let bookingCode = "";
  try {
    await shot("attract", async () => {
      await sleep(4_000);
      await page.getByRole("button", { name: LABEL.startEn, exact: true }).click();
      await sleep(1_000);
    });
    await shot("en-parking", async () => {
      const n = await ask(page, "en-parking", "en");
      await answered(page, n, "en");
    });
    await shot("source", async () => {
      await page.locator("article").last().getByRole("button", { name: LABEL.openSource(1), exact: true }).first().click();
      await sleep(4_000);
      await page.getByRole("button", { name: LABEL.close, exact: true }).click();
      await sleep(500);
    });
    await gap();
    await shot("en-book", async () => {
      const n = await ask(page, "en-book", "en");
      await answered(page, n, "en");
    });
    await shot("en-yes", async () => {
      await ask(page, "en-yes", "en");
      const code = page.locator("p.font-mono span[aria-hidden=true]").last();
      await code.waitFor({ timeout: 30_000 });
      bookingCode = (await code.textContent())?.trim() ?? "";
      await quiet(page);
      await sleep(1_500);
    });
    await gap();
    await shot("en-hotel", async () => {
      const n = await ask(page, "en-hotel", "en");
      await answered(page, n, "en");
    });
    await gap();
    await shot("ar-doors", async () => {
      await page.getByRole("button", { name: LABEL.arabic, exact: true }).click();
      await sleep(1_500);
      const n = await ask(page, "ar-doors", "ar");
      await answered(page, n, "ar");
    });
    await shot("eval", async () => {
      await page.goto(evalUrl, { waitUntil: "domcontentloaded" });
      await sleep(2_000);
      for (let i = 0; i < 6; i++) {
        await page.mouse.wheel(0, 180);
        await sleep(900);
      }
      await sleep(1_500);
    });
    await shot("end", async () => {
      await page.setContent(
        `<body style="margin:0;height:100vh;display:grid;place-items:center;background:#134e4a;color:white;font:600 48px system-ui">
          <div style="text-align:center;line-height:1.6">Voice Event Concierge<br>
          <span style="font-weight:400;font-size:32px">voice-event-concierge.vercel.app<br>github.com/hishanhussain/voice-event-concierge</span></div></body>`,
      );
      await sleep(3_500);
    });
  } finally {
    await stopCapture(ff);
    await browser.close();
    writeFileSync(join(OUT_DIR, "markers.json"), JSON.stringify({ baseUrl, bookingCode, markers, gaps }, null, 2));
  }

  console.log(`\nRaw video: ${raw} (${now().toFixed(0)} s)`);
  console.log(`Markers:   ${join(OUT_DIR, "markers.json")}`);
  if (bookingCode) console.log(`Booking made: ${bookingCode}. Remove it with: npx tsx scripts/demo/cleanup-booking.ts ${bookingCode}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
