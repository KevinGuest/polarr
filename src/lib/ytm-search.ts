/**
 * YouTube Music song search over plain HTTPS (no yt-dlp process).
 *
 * A yt-dlp search costs a process launch plus a web search, several seconds on
 * a small server. This asks YouTube Music's own search endpoint for songs
 * only, which answers in a few hundred milliseconds and returns catalog audio
 * (the "Artist - Topic" uploads) rather than music videos.
 *
 * Best-effort: any failure returns an empty list and the caller falls back to
 * the yt-dlp search ladder.
 */

const SEARCH_URL = "https://music.youtube.com/youtubei/v1/search?prettyPrint=false";
/** Search filter: songs only. */
const SONGS_FILTER = "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D";
const CLIENT_VERSION = "1.20241211.01.00";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type YtmSongHit = {
  videoId: string;
  title: string;
  /** Credited artists, in order. */
  artists: string[];
  durationSec: number | null;
};

type Run = { text?: string };

function parseDuration(text: string): number | null {
  const parts = text.trim().split(":");
  if (parts.length < 2 || parts.length > 3) return null;
  let total = 0;
  for (const part of parts) {
    if (!/^\d{1,2}$/.test(part)) return null;
    total = total * 60 + Number(part);
  }
  return total > 0 ? total : null;
}

function columnRuns(column: unknown): Run[] {
  const runs = (
    column as {
      musicResponsiveListItemFlexColumnRenderer?: { text?: { runs?: Run[] } };
    }
  )?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
  return Array.isArray(runs) ? runs : [];
}

function toHit(renderer: Record<string, unknown>): YtmSongHit | null {
  const videoId = (renderer.playlistItemData as { videoId?: string } | undefined)?.videoId;
  if (!videoId || !/^[\w-]{6,}$/.test(videoId)) return null;

  const columns = Array.isArray(renderer.flexColumns) ? renderer.flexColumns : [];
  const title = columnRuns(columns[0])
    .map((r) => r.text || "")
    .join("")
    .trim();
  if (!title) return null;

  // Second column: "Artist & Artist • Album • 3:45". Sections split on " • ".
  const sections: string[][] = [[]];
  for (const run of columnRuns(columns[1])) {
    const text = run.text || "";
    if (text.trim() === "•") sections.push([]);
    else sections[sections.length - 1]!.push(text);
  }
  const artists = (sections[0] || [])
    .map((t) => t.trim())
    .filter((t) => t && t !== "&" && t !== "," && t !== "and");

  let durationSec: number | null = null;
  for (const section of sections.slice(1)) {
    const parsed = parseDuration(section.join(""));
    if (parsed) durationSec = parsed;
  }

  return { videoId, title, artists, durationSec };
}

function collectHits(node: unknown, out: YtmSongHit[], limit: number) {
  if (!node || typeof node !== "object" || out.length >= limit) return;
  if (Array.isArray(node)) {
    for (const child of node) collectHits(child, out, limit);
    return;
  }
  const obj = node as Record<string, unknown>;
  const renderer = obj.musicResponsiveListItemRenderer;
  if (renderer && typeof renderer === "object") {
    const hit = toHit(renderer as Record<string, unknown>);
    if (hit) out.push(hit);
    return;
  }
  for (const key in obj) collectHits(obj[key], out, limit);
}

/** Top song results for a free-text query. Empty on any failure. */
export async function searchYtmSongs(
  query: string,
  opts: { limit?: number; timeoutMs?: number } = {},
): Promise<YtmSongHit[]> {
  const q = query.trim();
  if (!q) return [];
  const limit = opts.limit ?? 8;
  try {
    const res = await fetch(SEARCH_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": BROWSER_UA,
        Origin: "https://music.youtube.com",
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: "WEB_REMIX",
            clientVersion: CLIENT_VERSION,
            hl: "en",
            gl: "US",
          },
        },
        query: q,
        params: SONGS_FILTER,
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 2_500),
    });
    if (!res.ok) return [];
    const hits: YtmSongHit[] = [];
    collectHits(await res.json(), hits, limit);
    return hits;
  } catch {
    return [];
  }
}
