import { Suspense } from "react";
import { ArtistClient } from "@/components/artist-client";

/** Clean artist link: /artist/{slug}. */
export default async function ArtistSlugPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <Suspense fallback={null}>
      <ArtistClient slug={slug} />
    </Suspense>
  );
}
