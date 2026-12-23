import { isDbUnreachableError, isSchemaMissingError } from "@/platform/db";
import { log, errorAttrs } from "@/platform/logging";
import { publicDirectorBoard } from "@/platform/terms/public-directors";

export const dynamic = "force-dynamic";

/**
 * Same caching and CORS posture as /api/public/clinic-days, for the reasons
 * written out there: the CDN absorbs repeat traffic, and `*` is right for a
 * response that is already published on a public web page.
 */
const HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600",
  "Access-Control-Allow-Origin": "*",
  "X-Content-Type-Options": "nosniff",
};

/**
 * GET /api/public/directors -- the live term's directors, by department.
 *
 * Unauthenticated and public by design: it feeds the Leadership Board page on
 * havenfreeclinic.org, a static site whose fetch happens in a visitor's browser
 * and cannot carry a credential. See platform/terms/public-directors.ts for
 * exactly what is published and what is held back.
 *
 * Response: { "term": "Fall 2026", "departments": [ { "code": "ITCM",
 *   "name": "...", "directors": [ { "name": "...", "email": "...@yale.edu",
 *   "photo": "/api/public/directors/<seat>/photo?v=1" } ] } ] }
 */
export async function GET(): Promise<Response> {
  try {
    return new Response(JSON.stringify(await publicDirectorBoard()), {
      status: 200,
      headers: HEADERS,
    });
  } catch (err) {
    if (isDbUnreachableError(err) || isSchemaMissingError(err)) {
      log.warn("[public-directors] database unavailable serving the board", errorAttrs(err));
      return new Response(JSON.stringify({ error: "unavailable" }), {
        status: 503,
        headers: { ...HEADERS, "Cache-Control": "no-store" },
      });
    }
    throw err;
  }
}
