/**
 * High-quality karaoke instrumentals via HT-Demucs (ONNX).
 * Library / Lidarr / downloaded files only — streamed YouTube audio is not
 * a stable demucs source (wrong file, drift vs the live mix).
 * Cache: data/karaoke/{key}/instrumental-v2.m4a
 */
import { spawn } from "node:child_process";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { findTrack, getTrack, type TrackRow } from "./db";
import { resolvePlayableAudioPath } from "./audio-path";
import { dataDir } from "./paths";
import { resolveFfmpeg } from "./tools";
import { globalSingleton } from "./ttl-cache";

export type KaraokeStatus = "ready" | "processing" | "queued" | "unavailable" | "error" | "idle";

export type KaraokeInfo = {
  status: KaraokeStatus;
  streamUrl?: string;
  error?: string;
  progress?: number;
  quality: "demucs" | "none";
};

export type KaraokeRequestMeta = {
  artist?: string;
  title?: string;
  album?: string;
};

type JobState = {
  status: KaraokeStatus;
  error?: string;
  progress: number;
  /** Work-dir key for status + instrumental paths. */
  key: string;
  promise?: Promise<void>;
};

type ResolvedSource = {
  kind: "file";
  key: string;
  filePath: string;
  libraryId: string;
};

/**
 * One queue per server process. Next bundles this module separately into each
 * route, so plain module state would give every route its own job list.
 */
const state = globalSingleton("karaoke-stems", () => ({
  jobs: new Map<string, JobState>(),
  /** trackId / live id → stable cache key */
  idToKey: new Map<string, string>(),
  chain: Promise.resolve() as Promise<void>,
  /**
   * Identifies this server process in status.json. A "processing"/"queued"
   * status written by a previous (dead) process must not block a re-queue —
   * without this, a crash mid-separation leaves the track stuck forever.
   */
  bootId: randomUUID(),
}));
const jobs = state.jobs;
const idToKey = state.idToKey;
const BOOT_ID = state.bootId;

/** A separation that runs longer than this is treated as hung and killed. */
const SEPARATION_TIMEOUT_MS = 45 * 60_000;
const FFMPEG_TIMEOUT_MS = 10 * 60_000;

/**
 * Stems used to be written as MP3, whose encoder delay put the instrumental
 * 1105 samples (25 ms at 44.1 kHz) behind the original mix.
 */
const LEGACY_MP3_DELAY_SAMPLES = 1105;

function hasLiveJobForKey(key: string): boolean {
  for (const j of jobs.values()) {
    if (j.key === key) return true;
  }
  return false;
}

function requireFromApp() {
  return createRequire(path.join(process.cwd(), "package.json"));
}

function demucsCliPath(): string | null {
  try {
    const req = requireFromApp();
    const pkg = path.dirname(req.resolve("demucs/package.json"));
    const cli = path.join(pkg, "dist", "cli.js");
    const onnx = path.join(pkg, "htdemucs.onnx");
    if (fs.existsSync(cli) && fs.existsSync(onnx)) return cli;
  } catch {
    /* not installed */
  }
  return null;
}

function findFfmpeg(): string | null {
  return resolveFfmpeg();
}

function karaokeRoot(): string {
  const dir = path.join(dataDir(), "karaoke");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function hashKey(parts: string): string {
  return createHash("sha1").update(parts).digest("hex").slice(0, 24);
}

function libraryKey(trackId: string, filePath: string): string {
  const st = fs.statSync(filePath);
  return hashKey(`lib|${trackId}|${filePath}|${st.size}|${Math.floor(st.mtimeMs)}`);
}

function trackWorkDir(key: string): string {
  const dir = path.join(karaokeRoot(), key);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function instrumentalPathForKey(key: string): string {
  return path.join(trackWorkDir(key), "instrumental-v2.m4a");
}

/** Instrumental from before the stem-delay fix; 25 ms late. */
function legacyInstrumentalPathForKey(key: string): string {
  return path.join(trackWorkDir(key), "instrumental.m4a");
}

function usableFile(p: string): boolean {
  try {
    return fs.statSync(p).size > 1024;
  } catch {
    return false;
  }
}

function karaokeStreamUrl(trackId: string, meta?: KaraokeRequestMeta): string {
  const u = `/api/karaoke/${encodeURIComponent(trackId)}/stream`;
  const qs = new URLSearchParams();
  if (meta?.artist?.trim()) qs.set("artist", meta.artist.trim());
  if (meta?.title?.trim()) qs.set("title", meta.title.trim());
  if (meta?.album?.trim()) qs.set("album", meta.album.trim());
  const q = qs.toString();
  return q ? `${u}?${q}` : u;
}

export function vocalsPathForKey(key: string): string {
  return path.join(trackWorkDir(key), "vocals.m4a");
}

/** Vocal stem written before stems moved from MP3 to WAV. */
function legacyVocalsPathForKey(key: string): string {
  return path.join(trackWorkDir(key), "vocals.mp3");
}

function statusPathForKey(key: string): string {
  return path.join(trackWorkDir(key), "status.json");
}

function run(
  cmd: string,
  args: string[],
  onLine?: (line: string) => void,
  timeoutMs = FFMPEG_TIMEOUT_MS,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const watchdog: { timer?: NodeJS.Timeout } = {};
    const done = (result: { code: number; stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      if (watchdog.timer) clearTimeout(watchdog.timer);
      resolve(result);
    };
    const child = spawn(cmd, args, {
      shell: false,
      env: {
        ...process.env,
        // Ensure Demucs (spawned as a sibling node process) can resolve ORT
        // packages that live next to the Next standalone server.
        NODE_PATH: [path.join(process.cwd(), "node_modules"), process.env.NODE_PATH]
          .filter(Boolean)
          .join(path.delimiter),
      },
      windowsHide: true,
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Separation pins every core for minutes. Keep it behind playback so
    // streams and the UI stay responsive while it runs.
    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
      } catch {
        /* not permitted — run at normal priority */
      }
    }
    watchdog.timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      done({
        code: 1,
        stdout,
        stderr: `Timed out after ${Math.round(timeoutMs / 60_000)} min.`,
      });
    }, timeoutMs);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (buf: Buffer) => {
      const text = buf.toString();
      stdout += text;
      text.split(/\r?\n/).forEach((l) => l && onLine?.(l));
    });
    child.stderr?.on("data", (buf: Buffer) => {
      const text = buf.toString();
      stderr += text;
      text.split(/\r?\n/).forEach((l) => l && onLine?.(l));
    });
    child.on("error", (err) => {
      done({
        code: 1,
        stdout,
        stderr: err instanceof Error ? err.message : String(err),
      });
    });
    child.on("close", (code) => {
      done({ code: code ?? 1, stdout, stderr });
    });
  });
}

function parseDemucsProgress(line: string): number | null {
  const m = /^(\d+)\/(\d+)\s*$/.exec(line.trim());
  if (!m) return null;
  const step = Number(m[1]);
  const total = Number(m[2]);
  if (!total) return null;
  return Math.min(1, Math.max(0, step / total));
}

function writeStatus(key: string, job: JobState) {
  try {
    fs.writeFileSync(
      statusPathForKey(key),
      JSON.stringify({
        status: job.status,
        error: job.error,
        progress: job.progress,
        quality: job.status === "ready" ? "demucs" : "none",
        updatedAt: Date.now(),
        bootId: BOOT_ID,
      }),
    );
  } catch {
    /* ignore */
  }
}

function rememberKey(trackId: string, key: string) {
  idToKey.set(trackId, key);
  try {
    const p = path.join(karaokeRoot(), "aliases.json");
    let map: Record<string, string> = {};
    if (fs.existsSync(p)) {
      map = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, string>;
    }
    map[trackId] = key;
    fs.writeFileSync(p, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

function lookupKey(trackId: string): string | null {
  if (idToKey.has(trackId)) return idToKey.get(trackId)!;
  try {
    const p = path.join(karaokeRoot(), "aliases.json");
    if (!fs.existsSync(p)) return null;
    const map = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, string>;
    if (map[trackId]) {
      idToKey.set(trackId, map[trackId]);
      return map[trackId];
    }
  } catch {
    /* ignore */
  }
  return null;
}

function fileOnDisk(track: TrackRow | null | undefined): string | null {
  return resolvePlayableAudioPath(track?.path);
}

function artistTitleFromRequest(
  trackId: string,
  meta?: KaraokeRequestMeta,
  track?: TrackRow | null,
): { artist: string; title: string } {
  let artist = (meta?.artist || track?.artist || "").trim();
  let title = (meta?.title || track?.title || "").trim();
  if ((!artist || !title) && trackId.startsWith("stream:")) {
    const [a, t] = trackId.slice(7).split("|");
    if (!artist) {
      try {
        artist = decodeURIComponent(a || "").trim();
      } catch {
        artist = (a || "").trim();
      }
    }
    if (!title) {
      try {
        title = decodeURIComponent(t || "").trim();
      } catch {
        title = (t || "").trim();
      }
    }
  }
  return { artist, title };
}

/**
 * Library / Lidarr / fallback-download row with a real audio file.
 * Stream and live ids can still resolve when the same song is on disk.
 */
export function resolveKaraokeLibraryTrack(
  trackId: string,
  meta?: KaraokeRequestMeta,
): TrackRow | null {
  const id = (trackId || "").trim();
  const byId = id ? getTrack(id) : null;
  if (fileOnDisk(byId)) return byId;

  const { artist, title } = artistTitleFromRequest(id, meta, byId);
  if (!artist || !title) return null;
  const hit = findTrack(artist, title);
  return fileOnDisk(hit) ? hit : null;
}

const NO_LIBRARY_FILE = "Karaoke is only available for tracks saved on this server.";

/**
 * Demucs input: on-disk library file only (never yt-dlp / live CDN).
 */
function resolveSource(
  trackId: string,
  meta?: KaraokeRequestMeta,
): ResolvedSource | { error: string } {
  const track = resolveKaraokeLibraryTrack(trackId, meta);
  const filePath = fileOnDisk(track);
  if (!track || !filePath) {
    return { error: NO_LIBRARY_FILE };
  }
  const key = libraryKey(track.id, filePath);
  rememberKey(trackId, key);
  rememberKey(track.id, key);
  return { kind: "file", key, filePath, libraryId: track.id };
}

async function renderInstrumental(
  trackId: string,
  source: ResolvedSource,
  job: JobState,
): Promise<void> {
  const cli = demucsCliPath();
  if (!cli) {
    job.status = "unavailable";
    job.error = "HT-Demucs is not installed. Run npm install demucs and restart Polarr.";
    return;
  }
  const ffDecode = findFfmpeg();
  if (!ffDecode) {
    job.status = "unavailable";
    job.error = "ffmpeg is required to prepare high-quality instrumentals.";
    return;
  }

  const key = source.key;
  const work = trackWorkDir(key);
  const outInst = instrumentalPathForKey(key);
  if (usableFile(outInst)) {
    job.status = "ready";
    job.progress = 1;
    rememberKey(trackId, key);
    writeStatus(key, job);
    return;
  }

  job.status = "processing";
  job.progress = 0.02;
  writeStatus(key, job);

  // Older instrumental on disk: cut the stem delay off the front instead of
  // separating again (seconds, not minutes).
  const legacyInst = legacyInstrumentalPathForKey(key);
  if (usableFile(legacyInst)) {
    const tmp = path.join(work, "instrumental-v2.tmp.m4a");
    const fix = await run(ffDecode, [
      "-nostdin",
      "-hide_banner",
      "-y",
      "-i",
      legacyInst,
      "-af",
      `atrim=start_sample=${LEGACY_MP3_DELAY_SAMPLES},asetpts=PTS-STARTPTS`,
      "-c:a",
      "aac",
      "-b:a",
      "256k",
      "-movflags",
      "+faststart",
      tmp,
    ]);
    if (fix.code === 0 && usableFile(tmp)) {
      fs.renameSync(tmp, outInst);
      fs.rmSync(legacyInst, { force: true });
      job.status = "ready";
      job.progress = 1;
      rememberKey(trackId, key);
      writeStatus(key, job);
      return;
    }
    fs.rmSync(tmp, { force: true });
    // Could not repair it — fall through and separate from scratch.
  }

  const wavIn = path.join(work, "input.wav");
  job.progress = 0.05;
  const decodeArgs = (map: string[]) => [
    "-nostdin",
    "-hide_banner",
    "-y",
    "-i",
    source.filePath,
    ...map,
    "-ar",
    "44100",
    "-ac",
    "2",
    "-c:a",
    "pcm_s16le",
    wavIn,
  ];
  let dec = await run(ffDecode, decodeArgs(["-vn", "-map", "0:a:0"]));
  if (dec.code !== 0 || !fs.existsSync(wavIn)) {
    try {
      if (fs.existsSync(wavIn)) fs.unlinkSync(wavIn);
    } catch {
      /* retry */
    }
    dec = await run(ffDecode, decodeArgs(["-vn"]));
  }
  if (dec.code !== 0 || !fs.existsSync(wavIn)) {
    const msg = dec.stderr || "";
    if (/ENOENT|not found|cannot find the file/i.test(msg)) {
      job.status = "unavailable";
      job.error = "ffmpeg is required to prepare high-quality instrumentals.";
    } else {
      job.status = "error";
      job.error = `Failed to decode audio for separation.\n${msg.slice(-400)}`;
    }
    fs.rmSync(wavIn, { force: true });
    writeStatus(key, job);
    return;
  }

  job.progress = 0.1;
  writeStatus(key, job);

  const sepDir = path.join(work, "separated");
  // A failed earlier run can leave partial stems behind.
  fs.rmSync(sepDir, { recursive: true, force: true });
  fs.mkdirSync(sepDir, { recursive: true });
  /** Large intermediates; never leave them behind, success or failure. */
  const cleanup = () => {
    fs.rmSync(sepDir, { recursive: true, force: true });
    fs.rmSync(wavIn, { force: true });
  };
  const node = process.execPath;
  // WAV stems: sample-aligned with the source. MP3 stems added encoder delay
  // that put the instrumental 25 ms behind the mix.
  let lastWrite = 0;
  const sep = await run(
    node,
    [cli, wavIn, "--output", sepDir, "--overlap", "0.25"],
    (line) => {
      const p = parseDemucsProgress(line);
      if (p != null) {
        job.progress = 0.1 + p * 0.8;
        const now = Date.now();
        if (now - lastWrite > 2000) {
          lastWrite = now;
          writeStatus(key, job);
        }
      }
    },
    SEPARATION_TIMEOUT_MS,
  );

  if (sep.code !== 0) {
    cleanup();
    job.status = "error";
    const raw = (sep.stderr || sep.stdout).slice(-800);
    job.error = /MODULE_NOT_FOUND|Cannot find module ['"]onnxruntime/i.test(raw)
      ? "Stem separation failed: ONNX Runtime is missing from the server image. Redeploy Polarr with the karaoke runtime packages included."
      : `Stem separation failed.\n${raw.slice(-500)}`;
    writeStatus(key, job);
    return;
  }

  const base = path.basename(wavIn, path.extname(wavIn));
  const stemDir = path.join(sepDir, base);
  const drums = path.join(stemDir, "drums.wav");
  const bass = path.join(stemDir, "bass.wav");
  const other = path.join(stemDir, "other.wav");
  const vocalsSrc = path.join(stemDir, "vocals.wav");
  for (const p of [drums, bass, other]) {
    if (!fs.existsSync(p)) {
      cleanup();
      job.status = "error";
      job.error = `Separation finished but stem missing: ${path.basename(p)}`;
      writeStatus(key, job);
      return;
    }
  }

  job.progress = 0.92;
  writeStatus(key, job);

  const ff = findFfmpeg();
  if (!ff) {
    cleanup();
    job.status = "unavailable";
    job.error = "ffmpeg is required to prepare high-quality instrumentals.";
    writeStatus(key, job);
    return;
  }
  const outTmp = path.join(work, "instrumental-v2.tmp.m4a");
  const mix = await run(ff, [
    "-nostdin",
    "-hide_banner",
    "-y",
    "-i",
    drums,
    "-i",
    bass,
    "-i",
    other,
    "-filter_complex",
    "[0:a][1:a][2:a]amix=inputs=3:duration=longest:dropout_transition=0:normalize=0",
    "-c:a",
    "aac",
    "-b:a",
    "256k",
    "-movflags",
    "+faststart",
    outTmp,
  ]);

  if (mix.code !== 0 || !usableFile(outTmp)) {
    cleanup();
    fs.rmSync(outTmp, { force: true });
    job.status = "error";
    job.error = `Failed to mix instrumental stems.\n${mix.stderr.slice(-400)}`;
    writeStatus(key, job);
    return;
  }
  // Publish only a finished file: a half-written one would be served as ready.
  fs.renameSync(outTmp, outInst);

  // Keep vocals for the local lyrics aligner (envelope DTW)
  if (usableFile(vocalsSrc)) {
    const vocalsTmp = path.join(work, "vocals.tmp.m4a");
    const enc = await run(ff, [
      "-nostdin",
      "-hide_banner",
      "-y",
      "-i",
      vocalsSrc,
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      vocalsTmp,
    ]);
    if (enc.code === 0 && usableFile(vocalsTmp)) {
      fs.renameSync(vocalsTmp, vocalsPathForKey(key));
      fs.rmSync(legacyVocalsPathForKey(key), { force: true });
    } else {
      // aligner will fall back to the mix
      fs.rmSync(vocalsTmp, { force: true });
    }
  }

  cleanup();

  job.status = "ready";
  job.progress = 1;
  rememberKey(trackId, key);
  writeStatus(key, job);
}

function infoFromKey(
  trackId: string,
  key: string,
  job?: JobState,
  meta?: KaraokeRequestMeta,
): KaraokeInfo | null {
  const inst = instrumentalPathForKey(key);
  const instReady = usableFile(inst);
  if (instReady) {
    return {
      status: "ready",
      quality: "demucs",
      streamUrl: karaokeStreamUrl(trackId, meta),
      progress: 1,
    };
  }
  if (job && job.status !== "ready") {
    return {
      status: job.status,
      quality: "none",
      error: job.error,
      progress: job.progress,
    };
  }
  try {
    const raw = fs.readFileSync(statusPathForKey(key), "utf8");
    const parsed = JSON.parse(raw) as {
      status?: KaraokeStatus;
      error?: string;
      progress?: number;
      bootId?: string;
    };
    if (parsed.status === "processing" || parsed.status === "queued") {
      // Only trust in-flight statuses backed by a job in this process.
      // Otherwise it is a leftover from a dead server — report null so the
      // caller falls through to idle and can re-queue separation.
      if (parsed.bootId === BOOT_ID && hasLiveJobForKey(key)) {
        return {
          status: parsed.status,
          quality: "none",
          error: parsed.error,
          progress: parsed.progress ?? 0,
        };
      }
      return null;
    }
    if (parsed.status === "error") {
      return {
        status: "error",
        quality: "none",
        error: parsed.error,
        progress: parsed.progress ?? 0,
      };
    }
  } catch {
    /* none */
  }
  return null;
}

export function getKaraokeInfo(trackId: string, meta?: KaraokeRequestMeta): KaraokeInfo {
  if (!demucsCliPath()) {
    return {
      status: "unavailable",
      quality: "none",
      error: "HT-Demucs is not installed. Run npm install demucs and restart Polarr.",
    };
  }
  if (!findFfmpeg()) {
    return {
      status: "unavailable",
      quality: "none",
      error: "ffmpeg is required to prepare high-quality instrumentals.",
    };
  }

  const mem = jobs.get(trackId);
  if (mem) {
    const fromJob = infoFromKey(trackId, mem.key, mem, meta);
    if (fromJob) return fromJob;
  }

  const known = lookupKey(trackId);
  if (known) {
    const hit = infoFromKey(trackId, known, undefined, meta);
    if (hit) return hit;
  }

  const track = resolveKaraokeLibraryTrack(trackId, meta);
  if (track && track.id !== trackId) {
    const byLib = jobs.get(track.id);
    if (byLib) {
      const fromJob = infoFromKey(trackId, byLib.key, byLib, meta);
      if (fromJob) return fromJob;
    }
    const libAlias = lookupKey(track.id);
    if (libAlias) {
      const hit = infoFromKey(trackId, libAlias, undefined, meta);
      if (hit) return hit;
    }
  }
  const filePath = fileOnDisk(track);
  if (track && filePath) {
    const key = libraryKey(track.id, filePath);
    const hit = infoFromKey(trackId, key, undefined, meta);
    if (hit) return hit;
  }

  return { status: "idle", quality: "none", progress: 0 };
}

function karaokeKeysForTrack(trackId: string, meta?: KaraokeRequestMeta): string[] {
  const keys: string[] = [];
  const add = (k: string | null | undefined) => {
    if (k && !keys.includes(k)) keys.push(k);
  };
  add(lookupKey(trackId));
  add(jobs.get(trackId)?.key);

  const track = resolveKaraokeLibraryTrack(trackId, meta);
  if (track) {
    add(lookupKey(track.id));
    add(jobs.get(track.id)?.key);
    const filePath = fileOnDisk(track);
    if (filePath) add(libraryKey(track.id, filePath));
  }
  return keys;
}

export function getInstrumentalFile(trackId: string, meta?: KaraokeRequestMeta): string | null {
  for (const key of karaokeKeysForTrack(trackId, meta)) {
    const inst = instrumentalPathForKey(key);
    if (usableFile(inst)) return inst;
  }
  return null;
}

/** Isolated vocal stem when karaoke Demucs has already run for this track. */
export function getVocalsFile(trackId: string, meta?: KaraokeRequestMeta): string | null {
  for (const key of karaokeKeysForTrack(trackId, meta)) {
    const vocals = vocalsPathForKey(key);
    if (usableFile(vocals)) return vocals;
    const legacy = legacyVocalsPathForKey(key);
    if (usableFile(legacy)) return legacy;
  }
  return null;
}

/**
 * Ensure instrumental exists (queues Demucs for an on-disk library file).
 */
export function ensureKaraokeInstrumental(trackId: string, meta?: KaraokeRequestMeta): KaraokeInfo {
  const info = getKaraokeInfo(trackId, meta);
  if (info.status === "ready" || info.status === "unavailable") return info;
  if (info.status === "processing" || info.status === "queued") return info;

  if (!demucsCliPath()) {
    return {
      status: "unavailable",
      quality: "none",
      error: "HT-Demucs is not installed. Run npm install demucs and restart Polarr.",
    };
  }

  const source = resolveSource(trackId, meta);
  if ("error" in source) {
    return {
      status: "unavailable",
      quality: "none",
      error: source.error,
    };
  }

  const existing = jobs.get(trackId) || jobs.get(source.libraryId);
  if (existing?.promise) {
    return {
      status: existing.status,
      quality: "none",
      progress: existing.progress,
      error: existing.error,
    };
  }

  const job: JobState = {
    status: "queued",
    progress: 0,
    key: source.key,
  };
  jobs.set(trackId, job);
  jobs.set(source.libraryId, job);
  rememberKey(trackId, source.key);
  rememberKey(source.libraryId, source.key);

  job.promise = state.chain = state.chain
    .then(async () => {
      job.status = "processing";
      writeStatus(source.key, job);
      await renderInstrumental(trackId, source, job);
    })
    .catch((err) => {
      job.status = "error";
      job.error = err instanceof Error ? err.message : String(err);
      try {
        writeStatus(job.key, job);
      } catch {
        /* ignore */
      }
    })
    .finally(() => {
      setTimeout(() => {
        if (jobs.get(trackId) === job) jobs.delete(trackId);
        if (jobs.get(source.libraryId) === job) jobs.delete(source.libraryId);
      }, 60_000);
    });

  return {
    status: "queued",
    quality: "none",
    progress: 0,
  };
}
