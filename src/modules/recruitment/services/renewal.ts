import type { Track } from "@prisma/client";
import { prisma } from "@/platform/db";
import { findMemberRecordByClaim } from "@/platform/auth/match-person";
import { splitPersonName } from "@/platform/person-name";

/** The Entra claims behind a Yale SSO sign-in. Null for every other portal path
 *  (the applicant magic-link cookie, which proves only mailbox control). */
export type SsoClaim = { upn: string | null; email: string | null };

/**
 * The Person whose membership history decides the returning branch, for a visitor
 * who has already proven their identity to the portal.
 *
 * Normally that is the session's Person, and this returns it unchanged. It is not,
 * for exactly one group: a member offboarded at a term flip. resolveEntraLogin
 * (auth.ts) returns null for Person.status "OFFBOARDED", so they sign in
 * successfully and arrive with personId null, indistinguishable from a stranger to
 * everything downstream. Offboarding does not touch their TermMembership rows, so
 * the eligibility question still has a real answer; nothing was asking it.
 *
 * That is not a rare corner. The clinic's rule is continuity with summer excepted,
 * so a spring volunteer applying in the fall IS returning, and the spring-to-summer
 * offboarding sweep hits precisely that cohort: 253 of the 277 people whose last
 * active volunteer term was Spring 2026 were locked out of the Fall 2026 form's
 * returning branch, 230 of them from a renewal they qualified for. Having picked
 * "Renewing", they were then shown a Yale sign-in button they had just used.
 *
 * GRANTS NOTHING. findMemberRecordByClaim runs the same trust gate as sign-in (a
 * linked oid, a NetID from a Yale UPN, or a Yale-asserted email), so it can only
 * ever surface a record the caller has already proven they own, and the id returned
 * here is used only to read membership history, prefill the applicant's own stored
 * details, and stamp Application.applicantPersonId. Hub access still resolves
 * through resolvePersonForLogin + getActivePerson, both of which require
 * Person.status ACTIVE.
 *
 * SSO ONLY, deliberately. The claim must come from Entra, never from the applicant
 * magic-link cookie: that cookie proves control of a mailbox, and any @yale.edu
 * address can request one (portal-actions.ts does not reserve the domain). Treating
 * it as a Yale assertion would let mailbox possession stand in for SSO on the one
 * path that reads someone's membership record. Passing `sso: null` therefore falls
 * back to the session Person alone, which is what the pre-existing "sign in with
 * Yale to apply as a returning member" gate already told those visitors.
 */
export async function resolveReturningPersonId(
  sessionPersonId: string | null | undefined,
  sso: SsoClaim | null,
): Promise<string | null> {
  if (sessionPersonId) return sessionPersonId;
  // Both claims are offered because they reach a Person through different branches
  // of matchPersonByClaim and Yale sends them in different forms: the UPN is the
  // NetID-shaped one ("jc999@yale.edu"), the email claim is usually the alias
  // ("jack.carney@yale.edu"). 252 of the 253 people above are stored with an
  // alias-style contactEmail, so dropping either claim loses most of them.
  const upn = sso?.upn ?? sso?.email ?? null;
  const email = sso?.email ?? null;
  if (!upn && !email) return null;
  const person = await findMemberRecordByClaim({ upn, email });
  return person?.id ?? null;
}

export type RenewalContext = {
  personId: string;
  name: string | null;
  /**
   * The stored name PARTS, so a returning applicant's Applicant row is filled
   * from what the Person record actually holds. Splitting `name` at the first
   * space (what this used to do) turned "Maria de la Cruz" into "Maria" / "de la
   * Cruz" only by luck and "Jack Carney" into a first name of Jack with the
   * legal one lost. Null when there is no Person.
   */
  legalFirstName: string | null;
  lastName: string | null;
  preferredFirstName: string | null;
  email: string | null;
  netId: string | null;
  phone: string | null;
  currentDepartments: string[];
  /**
   * The subset of currentDepartments the person may RENEW in for the cycle asked
   * about. Equal to currentDepartments except on a DIRECTOR cycle, where a
   * department drops out while the director's one-year term in it still has time
   * to run (see directorTermIsUp, and RUN_CONTINUITY_GROUPS for the paired
   * departments whose terms count as one run). TRANSFER still reads
   * currentDepartments.
   */
  renewableDepartments: string[];
  /**
   * Departments left out of renewableDepartments, with the date the director's
   * year there is up, so the portal can say why Renew is not offered.
   */
  termNotUp: { department: string; termUpOn: Date }[];
  eligible: boolean;
};

/** A director appointment runs one year from the start of the term they began in. */
const DIRECTOR_TERM_YEARS = 1;
/**
 * Term start dates drift by a few weeks from one year to the next (Spring 2026
 * might start Jan 12 and Spring 2027 Jan 11), so "a year later" is measured
 * with this much give. Well under any gap between consecutive terms, so it can
 * never pull a term forward by a whole term.
 */
const TERM_DATE_SLACK_DAYS = 45;

/**
 * Department codes that count as ONE directorship when dating a director's run.
 *
 * Moving between the arms of a single program is a redeployment within that
 * program, not the start of a new appointment, so the one-year clock keeps
 * running across the move. Without this, a director who moved arms in the
 * summer looked to the Hub like a first-year director and lost Renew: three of
 * the five Patient Navigation directors renewing for Spring 2027 were blocked
 * that way, one of them after two unbroken years in the program.
 *
 * Only run DATING is affected. renewableDepartments is still drawn from
 * currentDepartments, so pairing two codes can never let someone renew into a
 * department they do not currently hold -- it only stops an internal move from
 * resetting the clock on the one they do.
 */
const RUN_CONTINUITY_GROUPS: readonly (readonly string[])[] = [
  ["PNLC", "PNTC"], // Patient Navigation: Longitudinal Care / Transfer of Care
];

/** The codes whose director terms count as the same run as `code`, itself included. */
export function runContinuityPeers(code: string): Set<string> {
  return new Set(RUN_CONTINUITY_GROUPS.find((g) => g.includes(code)) ?? [code]);
}

function addYears(d: Date, years: number): Date {
  const out = new Date(d);
  out.setUTCFullYear(out.getUTCFullYear() + years);
  return out;
}

/**
 * When a director's CURRENT, unbroken run in one department began, or null when
 * the Hub's records cannot say.
 *
 * Walks back from `fromTermId` through every term on file, newest first. A term
 * in which the person directed the department extends the run. A term in which
 * the Hub holds no director records at all says nothing either way (the Hub was
 * adopted recently, and not every past term was imported with its board), so it
 * is stepped over rather than read as a break. Only a term that HAS director
 * records without this person in this department ends the run.
 *
 * Reaching the oldest term on file without a break returns null: the run may
 * well have started before the Hub's records do, so its start is unknown. That
 * null is deliberate, and directorTermIsUp treats it as "up": missing history
 * must never take Renew away from someone it should be offered to.
 */
export function directorRunStart(input: {
  /** Every term on file, any order. */
  terms: { id: string; startDate: Date }[];
  /** Terms holding at least one DIRECTOR membership, anyone's, any department. */
  termsWithDirectorRecords: Set<string>;
  /** Terms where THIS person directed THIS department. */
  directedTermIds: Set<string>;
  /** The term the run is current in (the person's latest director term). */
  fromTermId: string;
}): Date | null {
  const ordered = [...input.terms].sort((a, b) => b.startDate.getTime() - a.startDate.getTime());
  const fromIndex = ordered.findIndex((t) => t.id === input.fromTermId);
  if (fromIndex === -1) return null;
  let start = ordered[fromIndex].startDate;
  for (const t of ordered.slice(fromIndex + 1)) {
    if (input.directedTermIds.has(t.id)) { start = t.startDate; continue; }
    if (!input.termsWithDirectorRecords.has(t.id)) continue;
    return start;
  }
  return null;
}

/**
 * Whether a director whose run began at `runStart` is due to renew for a cycle
 * whose term starts at `cycleTermStart`: true once a year has passed. Unknown
 * starts (null) count as due, for the reason given on directorRunStart.
 */
export function directorTermIsUp(runStart: Date | null, cycleTermStart: Date): boolean {
  if (!runStart) return true;
  return directorTermUpOn(runStart).getTime() <= cycleTermStart.getTime();
}

/** The earliest cycle-term start date at which the director's year counts as up. */
export function directorTermUpOn(runStart: Date): Date {
  return new Date(addYears(runStart, DIRECTOR_TERM_YEARS).getTime() - TERM_DATE_SLACK_DAYS * 86_400_000);
}

/**
 * Eligibility + identity for a returning applicant. `kind` is the cycle's track
 * (VOLUNTEER or DIRECTOR): a returning director renews against their director
 * membership, a returning volunteer against their volunteer membership. `email`
 * is the verified session (Entra) address, returned verbatim, never read from
 * Person.contactEmail. Departments are the codes from the person's active
 * memberships of that kind in their most-recent term (by term.startDate).
 *
 * `cycleTermStart` is the start date of the term the cycle recruits for. On a
 * DIRECTOR cycle it narrows renewableDepartments to the departments where the
 * director's one-year term is up by then. Omitted, nothing is narrowed.
 */
export async function getRenewalContext(
  personId: string,
  sessionEmail: string | null,
  kind: Track,
  cycleTermStart?: Date,
): Promise<RenewalContext> {
  const person = await prisma.person.findUnique({
    where: { id: personId },
    include: {
      memberships: {
        where: { kind, status: "ACTIVE" },
        include: { term: { select: { startDate: true } }, department: { select: { code: true } } },
      },
    },
  });
  if (!person) {
    return { personId, name: null, legalFirstName: null, lastName: null, preferredFirstName: null, email: sessionEmail, netId: null, phone: null, currentDepartments: [], renewableDepartments: [], termNotUp: [], eligible: false };
  }
  let latest = 0;
  for (const m of person.memberships) latest = Math.max(latest, m.term.startDate.getTime());
  const latestMemberships = latest ? person.memberships.filter((m) => m.term.startDate.getTime() === latest) : [];
  const currentDepartments = Array.from(new Set(latestMemberships.map((m) => m.department.code)));

  let renewableDepartments = currentDepartments;
  const termNotUp: RenewalContext["termNotUp"] = [];
  if (kind === "DIRECTOR" && cycleTermStart && currentDepartments.length > 0) {
    const [terms, directorTerms] = await Promise.all([
      prisma.term.findMany({ select: { id: true, startDate: true } }),
      prisma.termMembership.groupBy({ by: ["termId"], where: { kind: "DIRECTOR" } }),
    ]);
    const termsWithDirectorRecords = new Set(directorTerms.map((r) => r.termId));
    renewableDepartments = [];
    for (const code of currentDepartments) {
      // Peers, not the code alone: a move between the arms of one program
      // (RUN_CONTINUITY_GROUPS) extends the run instead of restarting it. The
      // run still STARTS from this department's own latest term.
      const peers = runContinuityPeers(code);
      const inDept = person.memberships.filter((m) => peers.has(m.department.code));
      const fromTermId = latestMemberships.find((m) => m.department.code === code)!.termId;
      const runStart = directorRunStart({
        terms,
        termsWithDirectorRecords,
        directedTermIds: new Set(inDept.map((m) => m.termId)),
        fromTermId,
      });
      if (directorTermIsUp(runStart, cycleTermStart)) renewableDepartments.push(code);
      else termNotUp.push({ department: code, termUpOn: addYears(runStart!, DIRECTOR_TERM_YEARS) });
    }
  }
  return {
    personId,
    name: person.name,
    legalFirstName: person.legalFirstName,
    lastName: person.lastName,
    preferredFirstName: person.preferredFirstName,
    email: sessionEmail,
    netId: person.netId,
    phone: person.phone,
    currentDepartments,
    renewableDepartments,
    termNotUp,
    eligible: currentDepartments.length > 0,
  };
}

/**
 * Maps a renewal context onto a cycle's field keys. Uses the guaranteed identity
 * keys plus field semantics (the same conventions submissions.ts relies on).
 * Fields that match nothing are left unset (off-convention forms simply do not
 * prefill). Department is handled by the form's renewal-department control.
 */
export function resolveRenewalPrefill(
  fields: { key: string; type: string }[],
  ctx: Omit<RenewalContext, "renewableDepartments" | "termNotUp">,
): { values: Record<string, string>; lockedKeys: string[] } {
  const values: Record<string, string> = {};
  const lockedKeys: string[] = [];

  // Read from the stored parts, and fall back to splitting the display name only
  // for a context that carries no parts (the ineligible branch above, and any
  // hand-built ctx in a test). The fallback goes through splitPersonName, the
  // same reader the backfill and every other derivation use, so it drops a
  // middle name out of the surname box and lifts a parenthetical nickname into
  // the preferred-name field instead of prefilling "Jonathan (Jack)" as a first
  // name -- which is the exact string this feature exists to stop sending to
  // YNHH.
  if (ctx.legalFirstName || ctx.lastName) {
    values.first_name = (ctx.legalFirstName ?? "").trim();
    values.last_name = (ctx.lastName ?? "").trim();
    if (ctx.preferredFirstName) values.preferred_first_name = ctx.preferredFirstName.trim();
  } else if ((ctx.name ?? "").trim()) {
    const parts = splitPersonName(ctx.name);
    values.first_name = parts.legalFirstName;
    values.last_name = parts.lastName;
    if (parts.preferredFirstName) values.preferred_first_name = parts.preferredFirstName;
  }

  for (const f of fields) {
    if ((f.type === "EMAIL" || f.key === "email") && ctx.email) {
      values[f.key] = ctx.email;
      lockedKeys.push(f.key);
    } else if ((f.type === "PHONE" || f.key === "phone") && ctx.phone) {
      values[f.key] = ctx.phone;
    } else if (f.key === "net_id" && ctx.netId) {
      // A person with an existing record cannot edit their NetID: lock it like the
      // verified email. Only locked when the record actually has one -- a record
      // without a NetID leaves the field editable so it can still be supplied.
      values[f.key] = ctx.netId;
      lockedKeys.push(f.key);
    }
  }
  return { values, lockedKeys };
}
