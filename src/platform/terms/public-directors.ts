/**
 * The live term's directors, shaped for the public website.
 *
 * havenfreeclinic.org/about/leadership was a hand-typed list of names, so it was
 * wrong from the first day of every term until somebody remembered to edit it.
 * This is the Hub side of making the roster the only place that list is kept.
 *
 * WHAT IS PUBLISHED. The response is unauthenticated, so its shape is the
 * access-control boundary: a field added here is a field on the open internet.
 * Per director that is the display name, a Yale email address, and a photo, and
 * nothing else. Not the NetID, phone, pronouns, or Person id.
 *
 *   - Email only when the address the person entered is a Yale one. contactEmail
 *     is free text and some of the roster uses a personal account there, which
 *     was given to the clinic and not to the public. There is deliberately no
 *     netid@yale.edu fallback: that would publish a NetID nobody chose to share.
 *   - Photos from either source, uploaded or Yale's directory, because clinic
 *     leadership asked for both. Removing a photo in the Hub removes it here.
 *
 * WHO COUNTS. An ACTIVE person in an ACTIVE DIRECTOR seat, in an active
 * department, in the ACTIVE term. A removed seat or an offboarded person drops
 * off as soon as the cache expires, with no edit to the website.
 */

import { prisma } from "@/platform/db";
import { personNameOrderVia } from "@/platform/person-name";
import { getActiveTerm } from "./active-term";

export interface PublicDirector {
  name: string;
  /** A yale.edu address, or null when we hold none the public should see. */
  email: string | null;
  /** Path to the photo on this origin, or null when there is none. */
  photo: string | null;
}

export interface PublicDirectorDepartment {
  code: string;
  name: string;
  directors: PublicDirector[];
}

export interface PublicDirectorBoard {
  /** The live term's name ("Fall 2026"), or null when no term is active. */
  term: string | null;
  departments: PublicDirectorDepartment[];
}

/** The address if it is on yale.edu or a subdomain of it, else null. */
export function publicYaleEmail(contactEmail: string | null): string | null {
  const email = contactEmail?.trim() ?? "";
  return /^[^\s@]+@([a-z0-9-]+\.)*yale\.edu$/i.test(email) ? email : null;
}

/** The seats this feed may publish. Shared so a photo cannot outlive its entry. */
function publicSeats(termId: string) {
  return {
    termId,
    kind: "DIRECTOR" as const,
    status: "ACTIVE" as const,
    person: { status: "ACTIVE" as const },
    department: { isActive: true },
  };
}

/**
 * The live board, departments by name and people in the Hub's usual name order.
 *
 * Somebody directing two departments is listed under both, which is how the
 * clinic's own leadership page has always shown it. Database errors propagate,
 * so the route can tell an outage from a term with no directors yet.
 */
export async function publicDirectorBoard(): Promise<PublicDirectorBoard> {
  const term = await getActiveTerm();
  if (!term) return { term: null, departments: [] };

  const seats = await prisma.termMembership.findMany({
    where: publicSeats(term.id),
    select: {
      id: true,
      department: { select: { code: true, name: true } },
      person: {
        select: { name: true, contactEmail: true, photoKey: true, photoVersion: true },
      },
    },
    orderBy: [{ department: { name: "asc" } }, ...personNameOrderVia("person")],
  });

  const departments = new Map<string, PublicDirectorDepartment>();
  for (const { id, department, person } of seats) {
    const entry = departments.get(department.code) ?? { ...department, directors: [] };
    entry.directors.push({
      name: person.name,
      email: publicYaleEmail(person.contactEmail),
      // Keyed on the seat rather than the person, so no Person id is published
      // and the URL stops working when the seat does.
      photo: person.photoKey
        ? `/api/public/directors/${id}/photo?v=${person.photoVersion}`
        : null,
    });
    departments.set(department.code, entry);
  }

  return { term: term.name, departments: [...departments.values()] };
}

/** The storage key of a published director's photo, or null if there is none. */
export async function publicDirectorPhotoKey(seatId: string): Promise<string | null> {
  const term = await getActiveTerm();
  if (!term) return null;
  const seat = await prisma.termMembership.findFirst({
    where: { id: seatId, ...publicSeats(term.id) },
    select: { person: { select: { photoKey: true } } },
  });
  return seat?.person.photoKey ?? null;
}
