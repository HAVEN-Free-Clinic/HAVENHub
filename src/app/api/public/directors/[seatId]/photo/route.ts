/**
 * GET /api/public/directors/[seatId]/photo -- a current director's photo, for
 * the public website.
 *
 * Serves only somebody the directors feed is publishing right now, so this is
 * not a way to fetch any member's face by id. Like the public credential photo,
 * it reads stored bytes and NEVER triggers a Yalies pull: an anonymous endpoint
 * must not be able to drive our traffic to a third party.
 */
import { isDbUnreachableError } from "@/platform/db";
import { log, errorAttrs } from "@/platform/logging";
// The leaf module, not the "@/platform/photos" barrel, which would pull sharp in.
import { PHOTO_CONTENT_TYPE } from "@/platform/photos/shared";
import { getObject } from "@/platform/storage";
import { publicDirectorPhotoKey } from "@/platform/terms/public-directors";

type RouteContext = { params: Promise<{ seatId: string }> };

function unavailable(): Response {
  return new Response("Service Unavailable", {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function GET(_request: Request, context: RouteContext): Promise<Response> {
  const { seatId } = await context.params;

  let key: string | null;
  try {
    key = await publicDirectorPhotoKey(seatId);
  } catch (err) {
    if (isDbUnreachableError(err)) {
      log.warn("[public-director-photo] database unreachable", errorAttrs(err));
      return unavailable();
    }
    throw err;
  }
  if (!key) return new Response("Not found", { status: 404 });

  // getObject returns null only for a genuine not-found and rethrows the rest,
  // so an outage stays a 503 instead of a cacheable 404.
  let bytes: Buffer | null;
  try {
    bytes = await getObject(key);
  } catch (err) {
    log.warn("[public-director-photo] object storage unreachable", errorAttrs(err));
    return unavailable();
  }
  if (!bytes) return new Response("Not found", { status: 404 });

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      "Content-Type": PHOTO_CONTENT_TYPE,
      // Short even though the URL is versioned, so a photo somebody removes, or
      // a director who leaves, is gone from public caches within minutes.
      // s-maxage lets the CDN answer for a page that shows the whole board.
      "Cache-Control": "public, max-age=300, s-maxage=300, must-revalidate",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      // The website is another origin and embeds this in an <img>.
      "Cross-Origin-Resource-Policy": "cross-origin",
    },
  });
}
