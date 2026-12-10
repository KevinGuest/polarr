/**
 * Clean artist links: /artist/{slug}
 *
 * The URL only carries the name. Ids and artwork known while building a link
 * are remembered in the browser for the session, so an in-app click still
 * sends them; a cold or shared link is resolved from the slug by the server.
 */

import { deslug, slugify } from "@/lib/album-ref";

export type ArtistRef = {
  name: string;
  foreignArtistId?: string;
  image?: string;
};

export type SluggedArtistRef = ArtistRef & {
  /** Set when the name is only the slug's words and still needs resolving. */
  slug?: string;
};

const REMEMBER_MAX = 2000;
const remembered = new Map<string, ArtistRef>();

function remember(slug: string, ref: ArtistRef) {
  if (typeof window === "undefined") return;
  const prev = remembered.get(slug);
  // Keep the richest version: never drop an id or image already known.
  const next: ArtistRef = {
    name: ref.name,
    foreignArtistId: ref.foreignArtistId || prev?.foreignArtistId,
    image: ref.image || prev?.image,
  };
  if (!prev && remembered.size >= REMEMBER_MAX) {
    const oldest = remembered.keys().next().value;
    if (oldest !== undefined) remembered.delete(oldest);
  }
  remembered.set(slug, next);
}

/**
 * Artist link. `/artist/{slug}` whenever the name produces a slug; names made
 * only of symbols keep the legacy `/artist?name=` form, which still works.
 */
export function artistHref(ref: ArtistRef): string {
  const name = (ref.name || "").trim();
  const slug = slugify(name);
  if (slug) {
    remember(slug, { ...ref, name });
    return `/artist/${encodeURIComponent(slug)}`;
  }
  const qs = new URLSearchParams({ name });
  if (ref.foreignArtistId) qs.set("foreignArtistId", ref.foreignArtistId);
  return `/artist?${qs.toString()}`;
}

/** Artist identity for /artist/{slug}. */
export function artistRefFromSlug(raw: string): SluggedArtistRef | null {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    /* keep raw */
  }
  const slug = slugify(decoded);
  if (!slug) return null;
  const known = remembered.get(slug);
  if (known) return known;
  return { name: deslug(slug), slug };
}

/** True for both the clean and the legacy artist page paths. */
export function isArtistPath(pathname: string): boolean {
  return pathname === "/artist" || pathname.startsWith("/artist/");
}
