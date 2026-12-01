/**
 * Incidents module disciplinary service.
 *
 * Permission split:
 *   - issueAction: enforces scope internally. Actor needs
 *     can(actor, "incidents.manage") OR target has an ACTIVE
 *     membership in the ACTIVE term in one of the actor's manageableDepartmentIds.
 *     No active term + no permission -> DisciplinaryForbiddenError.
 *   - deleteAction: requires can(actor, "incidents.manage").
 *     Directors cannot delete. Enforced internally.
 *   - listActions: central (incidents.manage) sees all. Others see rows for
 *     people in their manageable departments, with confidential rows filtered
 *     to only rows they issued. No manageable depts + no permission -> Forbidden.
 *   - issuablePeople / strikeCount: no permission enforcement; callers gate via
 *     the page layer.
 *
 * All mutations are audited.
 */

import type { DisciplinaryAction, Prisma } from "@prisma/client";
import { prisma, isUniqueConstraintError, type TransactionClient } from "@/platform/db";
import { recordAudit } from "@/platform/audit";
import { can } from "@/platform/rbac/engine";
import { manageableDepartmentIds } from "@/platform/departments";
import { getActiveTerm } from "@/platform/terms/active-term";
import { isStrikeSubject, isReportSubject } from "./self-exclusion";
import { personNameSearchClauses, comparePersonName } from "@/platform/person-name";
import { PERSON_NAME_ORDER } from "@/platform/person-name";
import { yaleEmailForNetId } from "@/platform/auth/match-person";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DISCIPLINARY_CATEGORIES = [
  "Attendance",
  "Professionalism",
  "Privacy & HIPAA Violations",
  "Patient Safety",
  "Other",
] as const;

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

export class DisciplinaryForbiddenError extends Error {
  constructor(message = "You do not have permission to perform this disciplinary action.") {
    super(message);
    this.name = "DisciplinaryForbiddenError";
  }
}

export class DisciplinaryNotFoundError extends Error {
  constructor(message = "Disciplinary action not found.") {
    super(message);
    this.name = "DisciplinaryNotFoundError";
  }
}

export class DisciplinaryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DisciplinaryValidationError";
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DisciplinaryInput = {
  personId: string;
  occurredAt: Date;
  category: string;
  description: string;
  followUpActions?: string | null;
  policyReference?: string | null;
  notes?: string | null;
  confidential?: boolean;
  patientInvolved?: boolean;
  /** Links this strike back to the incident report whose request it fulfills. */
  reportId?: string | null;
};

export type ActionRow = {
  action: DisciplinaryAction;
  personName: string;
  issuedByName: string;
  /** The person's total, scoped to what this viewer may see. */
  strikes: number;
  /**
   * Where THIS row falls in that person's sequence: 1 for their first, 2 for
   * their second. Distinct from `strikes`, which is the running total and is
   * identical on every row for the same person -- so a strike issued two years
   * ago used to display as "3" purely because they have three now.
   *
   * Scoped through the same visibility predicate as `strikes`, so the two always
   * agree (a director never sees "3 of 2" because a confidential row they cannot
   * open was counted in one but not the other).
   */
  ordinal: number;
};

// ---------------------------------------------------------------------------
// Internal: scope helpers
// ---------------------------------------------------------------------------

/**
 * Returns true if the actor may issue a disciplinary action against the target.
 * Requires either incidents.manage OR the target having an ACTIVE
 * membership in the ACTIVE term in one of the actor's manageable departments.
 */
async function actorCanManageTarget(
  actorPersonId: string,
  targetPersonId: string,
  activeTerm: { id: string }
): Promise<boolean> {
  if (await can(actorPersonId, "incidents.manage")) return true;

  const deptIds = await manageableDepartmentIds(actorPersonId);
  if (deptIds.length === 0) return false;

  const membership = await prisma.termMembership.findFirst({
    where: {
      personId: targetPersonId,
      termId: activeTerm.id,
      departmentId: { in: deptIds },
      status: "ACTIVE",
    },
  });

  return membership !== null;
}

/**
 * Records a disciplinary action against a person.
 *
 * Scope: incidents.manage OR target has ACTIVE membership in
 * ACTIVE term in one of the actor's manageable departments. No active term +
 * no permission -> DisciplinaryForbiddenError.
 *
 * Validation (DisciplinaryValidationError):
 *   - category must be in DISCIPLINARY_CATEGORIES
 *   - description must be non-blank
 *   - occurredAt must not be in the future
 *   - input.reportId, if given, must not already carry a strike for this
 *     person (the composite unique on [reportId, personId])
 *
 * input.reportId not found -> DisciplinaryNotFoundError.
 *
 * Audits disciplinary.issue (entityType "DisciplinaryAction", after:
 * { personId, category, confidential }).
 *
 * `client` lets a caller run the person lookup and the DisciplinaryAction
 * create inside an existing interactive transaction (e.g. decideStrike's
 * atomic strike claim). It defaults to the shared prisma client.
 */
export async function issueAction(
  actorPersonId: string,
  input: DisciplinaryInput,
  client: TransactionClient = prisma
): Promise<DisciplinaryAction> {
  // --- Validation first (fail fast) ---
  if (!(DISCIPLINARY_CATEGORIES as readonly string[]).includes(input.category)) {
    throw new DisciplinaryValidationError(
      `Invalid category "${input.category}". Must be one of: ${DISCIPLINARY_CATEGORIES.join(", ")}.`
    );
  }

  if (!input.description.trim()) {
    throw new DisciplinaryValidationError("Description must not be blank.");
  }

  if (input.occurredAt > new Date()) {
    throw new DisciplinaryValidationError("occurredAt must not be in the future.");
  }

  // --- Person existence check ---
  const person = await client.person.findUnique({ where: { id: input.personId } });
  if (!person) throw new DisciplinaryNotFoundError(`Person ${input.personId} not found.`);

  // --- Report existence check (only when a reportId is supplied) ---
  // Mirrors linkActionToReport's own check, so a stale id surfaces as a
  // readable DisciplinaryNotFoundError instead of a raw P2003 foreign-key
  // error out of the create below. Uses `client`, not the module-level
  // prisma, so this still works when called inside decideStrike's transaction.
  if (input.reportId) {
    const report = await client.incidentReport.findUnique({
      where: { id: input.reportId },
      select: { id: true },
    });
    if (!report) throw new DisciplinaryNotFoundError(`Incident report ${input.reportId} not found.`);
  }

  // --- Scope check ---
  // Central permission bypasses the active-term requirement.
  const isCentral = await can(actorPersonId, "incidents.manage");

  if (!isCentral) {
    const activeTerm = await getActiveTerm();
    if (!activeTerm) {
      throw new DisciplinaryForbiddenError("No active term -- cannot issue disciplinary action.");
    }
    const allowed = await actorCanManageTarget(actorPersonId, input.personId, activeTerm);
    if (!allowed) throw new DisciplinaryForbiddenError();
  }

  // --- Create the record ---
  // DisciplinaryAction is unique per (reportId, personId), so a reportId that
  // already carries a strike for this person surfaces as a readable
  // DisciplinaryValidationError rather than a raw 500 (mirrors linkActionToReport).
  let action: DisciplinaryAction;
  try {
    action = await client.disciplinaryAction.create({
      data: {
        personId: input.personId,
        issuedById: actorPersonId,
        occurredAt: input.occurredAt,
        category: input.category,
        description: input.description,
        followUpActions: input.followUpActions ?? null,
        policyReference: input.policyReference ?? null,
        notes: input.notes ?? null,
        confidential: input.confidential ?? false,
        patientInvolved: input.patientInvolved ?? false,
        reportId: input.reportId ?? null,
      },
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new DisciplinaryValidationError(
        "That incident report already has a strike for this person."
      );
    }
    throw err;
  }

  await recordAudit({
    actorPersonId,
    action: "disciplinary.issue",
    entityType: "DisciplinaryAction",
    entityId: action.id,
    after: {
      personId: input.personId,
      category: input.category,
      confidential: action.confidential,
    },
  });

  return action;
}

/**
 * Permanently deletes a disciplinary action.
 *
 * Requires incidents.manage (central only; directors cannot delete).
 * Missing row -> DisciplinaryNotFoundError.
 * Audits disciplinary.delete with the full row snapshot in before.
 */
export async function deleteAction(actorPersonId: string, id: string): Promise<void> {
  if (!(await can(actorPersonId, "incidents.manage"))) {
    throw new DisciplinaryForbiddenError(
      "incidents.manage is required to delete disciplinary actions."
    );
  }

  const row = await prisma.disciplinaryAction.findUnique({ where: { id } });
  if (!row) throw new DisciplinaryNotFoundError();

  // A subject may not delete the record about themselves. Without this, a holder
  // of incidents.manage could erase their own strike, and because the delete
  // reverts the source report's subject row to PENDING, the approved decision
  // against them silently un-decides itself (audit 14).
  if (await isStrikeSubject(actorPersonId, row)) {
    throw new DisciplinaryForbiddenError(
      "You cannot delete a disciplinary action concerning yourself."
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.disciplinaryAction.delete({ where: { id } });
    // If this strike was issued by approving an incident-report request, revert the
    // source subject to PENDING in the same transaction. Otherwise the report keeps
    // showing "Strike issued" with no matching ledger row, and it can never be
    // re-approved (decideStrike requires PENDING, not APPROVED). onDelete:SetNull only
    // nulls action.reportId when the *report* is deleted -- it does not touch the subject.
    if (row.reportId) {
      await tx.incidentReportSubject.updateMany({
        // Only an APPROVED row is reverted. A strike can be linked to an
        // arbitrary report after the fact (linkActionToReport), so an
        // unqualified match would resurrect a DECLINED request, or flip a
        // PENDING one, on deleting a strike that never came from that decision.
        where: { reportId: row.reportId, personId: row.personId, strikeDecision: "APPROVED" },
        data: { strikeDecision: "PENDING", strikeDecidedById: null, strikeDecidedAt: null },
      });
    }
  });

  await recordAudit({
    actorPersonId,
    action: "disciplinary.delete",
    entityType: "DisciplinaryAction",
    entityId: id,
    // Metadata only, deliberately mirroring disciplinary.issue's payload.
    //
    // This used to snapshot the whole row -- description, followUpActions, notes
    // -- and /admin/audit renders audit payloads verbatim to any holder of
    // admin.view_audit. That routed the confidential narrative around BOTH
    // guards that protect it: directorVisibility (which decides who may see a
    // confidential strike) and subjectFacingDetail (which decides what the
    // subject is told). Deleting a strike is not a reason to publish it to a
    // wider audience than could read it while it existed (audit 14).
    //
    // The tradeoff is that a deleted strike's text is not recoverable from the
    // audit log. That is the intended reading of "delete": the ledger row is the
    // record, and an operator who needs the text should read it before deleting.
    before: {
      id: row.id,
      personId: row.personId,
      issuedById: row.issuedById,
      occurredAt: row.occurredAt.toISOString(),
      category: row.category,
      confidential: row.confidential,
      patientInvolved: row.patientInvolved,
      createdAt: row.createdAt.toISOString(),
    },
  });
}

/**
 * Returns a paginated list of disciplinary actions visible to the viewer.
 *
 * Visibility:
 *   - Central (incidents.manage): sees all (canManageAll true).
 *   - Directors: rows where the person has an ACTIVE membership in the ACTIVE
 *     term in one of their manageable departments AND (NOT confidential OR
 *     issuedById === viewer).
 *   - No manageable depts and not central -> DisciplinaryForbiddenError.
 *
 * Filters: departmentId, q (person name contains, case-insensitive), category.
 * For non-central viewers, departmentId must be one of their manageable depts
 * or DisciplinaryForbiddenError is thrown.
 *
 * Page size 25. Sorted newest occurredAt first.
 * Strikes count the actions visible to the viewer: the full total for central
 * viewers, and only non-confidential-or-self-issued actions for directors, so
 * the column never reveals confidential records a director may not see.
 */
/**
 * Redact a strike row that is ABOUT the viewer before it reaches the ledger.
 *
 * Every other manage-gated read in this module refuses a viewer who is a linked
 * subject -- getReport, listReviewQueue, reviewReport, decideStrike, and the
 * attachment route all do it, because the narrative can identify an anonymous
 * reporter ("I was on triage with her Saturday morning..."). listActions' central
 * branch had no such guard, so a holder of incidents.manage who was themselves
 * the subject of a report read the reporter's verbatim words off their own row,
 * defeating the anonymity the reporting form promises (audit 14, finding 6).
 *
 * Redact rather than hide. The subject already knows the strike exists -- it is
 * on their own /my-info -- so removing the row would only desynchronise the
 * ledger's counts and ordinals from what everyone else sees. Substituting
 * subjectFacingDetail keeps this surface consistent with the two that already
 * show them this row (the strike_issued email and /my-info), which is the whole
 * point of that helper.
 *
 * reportId goes too: it is passed to the client StrikeRow, and it is the id the
 * forward form posts, so leaving it would keep the self-forward path reachable.
 */
function redactOwnRow(
  row: DisciplinaryAction,
  viewerPersonId: string
): DisciplinaryAction {
  if (row.personId !== viewerPersonId) return row;
  return {
    ...row,
    description: subjectFacingDetail(row),
    notes: null,
    followUpActions: null,
    policyReference: null,
    reportId: null,
  };
}

export async function listActions(
  viewerPersonId: string,
  q: { departmentId?: string; q?: string; category?: string; page?: number }
): Promise<{ rows: ActionRow[]; total: number; canManageAll: boolean }> {
  const PAGE_SIZE = 25;
  const page = Math.max(1, q.page ?? 1);
  const skip = (page - 1) * PAGE_SIZE;

  const isCentral = await can(viewerPersonId, "incidents.manage");

  if (isCentral) {
    // Central: see everything. Fetch active term so the dept filter scopes to
    // active-term memberships (consistent with the director path).
    const activeTerm = await getActiveTerm();
    const where = await buildCentralWhere(q, activeTerm);
    const [rows, total] = await Promise.all([
      prisma.disciplinaryAction.findMany({
        where,
        include: {
          person: { select: { id: true, name: true } },
          issuedBy: { select: { name: true } },
        },
        // #44: every strike from one incident report shares a UTC-midnight
        // occurredAt marker, so occurredAt alone is a massive tie group with no
        // stable Postgres order -- offset pages repeat and drop rows. `id` (a cuid)
        // is a total order within the tie. Matches the tiebreaker used elsewhere.
        orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
        skip,
        take: PAGE_SIZE,
      }),
      prisma.disciplinaryAction.count({ where }),
    ]);

    const personIds = rows.map((r) => r.personId);
    const [strikeCounts, ordinals] = await Promise.all([
      loadStrikeCounts(personIds),
      loadStrikeOrdinals(personIds),
    ]);

    return {
      rows: rows.map((r) => ({
        action: redactOwnRow(r, viewerPersonId),
        personName: r.person.name,
        issuedByName: r.issuedBy.name,
        strikes: strikeCounts.get(r.personId) ?? 0,
        ordinal: ordinals.get(r.id) ?? 0,
      })),
      total,
      canManageAll: true,
    };
  }

  // Non-central: need manageable departments.
  const activeTerm = await getActiveTerm();
  const deptIds = activeTerm ? await manageableDepartmentIds(viewerPersonId) : [];

  if (deptIds.length === 0) {
    throw new DisciplinaryForbiddenError();
  }

  // If departmentId filter provided, it must be one of the viewer's depts.
  if (q.departmentId && !deptIds.includes(q.departmentId)) {
    throw new DisciplinaryForbiddenError(
      "You can only filter by a department you manage."
    );
  }

  // The set of departments to scope to.
  const scopeDeptIds = q.departmentId ? [q.departmentId] : deptIds;

  // Find person ids who have ACTIVE memberships in ACTIVE term in scoped depts.
  const memberships = activeTerm
    ? await prisma.termMembership.findMany({
        where: {
          termId: activeTerm.id,
          departmentId: { in: scopeDeptIds },
          status: "ACTIVE",
        },
        select: { personId: true },
      })
    : [];

  const scopedPersonIds = [...new Set(memberships.map((m) => m.personId))];

  if (scopedPersonIds.length === 0) {
    return { rows: [], total: 0, canManageAll: false };
  }

  // Build where for non-central: person in scope + visibility rule.
  const where = buildDirectorWhere(viewerPersonId, scopedPersonIds, q);

  const [rows, total] = await Promise.all([
    prisma.disciplinaryAction.findMany({
      where,
      include: {
        person: { select: { id: true, name: true } },
        issuedBy: { select: { name: true } },
      },
      // #44: same tie-group hazard as the central path above -- add the `id`
      // tiebreaker so the director's paginated register is stable.
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      skip,
      take: PAGE_SIZE,
    }),
    prisma.disciplinaryAction.count({ where }),
  ]);

  // Count and rank strikes through the same visibility predicate as the rows so
  // the Strikes column does not leak confidential actions raised by others, and
  // so the ordinal and the total describe the same set.
  const visibility = directorVisibility(viewerPersonId);
  const visiblePersonIds = rows.map((r) => r.personId);
  const [strikeCounts, ordinals] = await Promise.all([
    loadStrikeCounts(visiblePersonIds, visibility),
    loadStrikeOrdinals(visiblePersonIds, visibility),
  ]);

  return {
    // Same self-redaction as the central branch: a director can be the subject of
    // a strike in a department they manage, and buildDirectorWhere scopes by
    // person, not by "not me".
    rows: rows.map((r) => ({
      action: redactOwnRow(r, viewerPersonId),
      personName: r.person.name,
      issuedByName: r.issuedBy.name,
      strikes: strikeCounts.get(r.personId) ?? 0,
      ordinal: ordinals.get(r.id) ?? 0,
    })),
    total,
    canManageAll: false,
  };
}

/**
 * Resolves the set of person ids that have an ACTIVE membership in the given
 * department in the ACTIVE term. Used to support the departmentId filter for
 * central viewers without relying on a nested relation filter that Prisma
 * doesn't support on count().
 *
 * When there is no active term, returns an empty array so the caller produces
 * zero rows rather than crashing.
 */
async function personIdsInDepartment(
  departmentId: string,
  activeTerm: { id: string } | null
): Promise<string[]> {
  if (!activeTerm) return [];
  const memberships = await prisma.termMembership.findMany({
    where: { departmentId, termId: activeTerm.id, status: "ACTIVE" },
    select: { personId: true },
  });
  return [...new Set(memberships.map((m) => m.personId))];
}

/** Build Prisma where clause for central viewers. */
async function buildCentralWhere(
  q: { departmentId?: string; q?: string; category?: string },
  activeTerm: { id: string } | null
): Promise<Prisma.DisciplinaryActionWhereInput> {
  const where: Prisma.DisciplinaryActionWhereInput = {};

  if (q.category) where.category = q.category;

  if (q.q) {
    where.person = { OR: personNameSearchClauses(q.q) };
  }

  if (q.departmentId) {
    // Resolve person ids in the department's active term (count() doesn't
    // support nested relation filters on the person side).
    // When both q and departmentId are set, `person` (relation filter) and
    // `personId` (FK filter) are ANDed together by Prisma, so only actions
    // whose person matches the name search AND is in the department appear.
    const personIds = await personIdsInDepartment(q.departmentId, activeTerm);
    where.personId = { in: personIds };
  }

  return where;
}

/**
 * Visibility predicate for non-central viewers: a director may see a row only
 * if it is NOT confidential OR they issued it themselves. Shared between the
 * row query (buildDirectorWhere) and the strike count (loadStrikeCounts) so the
 * Strikes column never reveals confidential actions raised by others.
 */
function directorVisibility(viewerPersonId: string): Prisma.DisciplinaryActionWhereInput {
  return { OR: [{ confidential: false }, { issuedById: viewerPersonId }] };
}

/** Build Prisma where clause for non-central viewers. */
function buildDirectorWhere(
  viewerPersonId: string,
  scopedPersonIds: string[],
  q: { q?: string; category?: string }
): Prisma.DisciplinaryActionWhereInput {
  const where: Prisma.DisciplinaryActionWhereInput = {
    personId: { in: scopedPersonIds },
    ...directorVisibility(viewerPersonId),
  };

  if (q.category) where.category = q.category;

  if (q.q) {
    where.person = { OR: personNameSearchClauses(q.q) };
  }

  return where;
}

/**
 * Returns a Map<personId, count> for the given person ids.
 * One groupBy query; no N+1.
 *
 * Pass `visibility` to scope the count to the rows the viewer is permitted to
 * see (e.g. the director visibility predicate). Central viewers pass nothing
 * and get the unfiltered total.
 */
async function loadStrikeCounts(
  personIds: string[],
  visibility?: Prisma.DisciplinaryActionWhereInput
): Promise<Map<string, number>> {
  if (personIds.length === 0) return new Map();

  const groups = await prisma.disciplinaryAction.groupBy({
    by: ["personId"],
    where: { personId: { in: personIds }, ...visibility },
    _count: { _all: true },
  });

  return new Map(groups.map((g) => [g.personId, g._count._all]));
}

/**
 * Map of actionId -> that action's position in its person's sequence.
 *
 * Needs every one of the person's actions, not just the ones on the current
 * page, so this cannot be derived from the paginated rows: a row on page 2 has
 * to know how many precede it on page 1. One query for all the people on the
 * page, ranked in memory.
 *
 * Ordered by occurredAt then id, the same tiebreaker the ledger's own query uses
 * (#44), so the numbering agrees with the order rows are displayed in. Pass the
 * same `visibility` predicate the caller used for counts, so both describe the
 * same set of rows.
 */
async function loadStrikeOrdinals(
  personIds: string[],
  visibility?: Prisma.DisciplinaryActionWhereInput
): Promise<Map<string, number>> {
  if (personIds.length === 0) return new Map();

  const all = await prisma.disciplinaryAction.findMany({
    where: { personId: { in: personIds }, ...visibility },
    orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
    select: { id: true, personId: true },
  });

  const seen = new Map<string, number>();
  const ordinals = new Map<string, number>();
  for (const row of all) {
    const next = (seen.get(row.personId) ?? 0) + 1;
    seen.set(row.personId, next);
    ordinals.set(row.id, next);
  }
  return ordinals;
}

/**
 * Returns the set of people against whom the actor may issue a disciplinary
 * action via the UI form.
 *
 * Central (incidents.manage): { all: true, people: [] } -- the UI shows a
 * free-text search instead.
 *
 * Directors: ACTIVE members (all membership kinds: VOLUNTEER and DIRECTOR alike) of manageable departments in the
 * active term, deduped, each with departmentNames, sorted by name. The actor
 * is excluded from their own picker (self-issue prevention in the UI); note
 * that issueAction itself does not block self-issue, so central roles can
 * still issue against themselves via the free search.
 *
 * No directorships -> { all: false, people: [] }.
 */
export async function issuablePeople(actorPersonId: string): Promise<{
  all: boolean;
  people: Array<{ id: string; name: string | null; departmentNames: string[] }>;
}> {
  if (await can(actorPersonId, "incidents.manage")) {
    return { all: true, people: [] };
  }

  const activeTerm = await getActiveTerm();
  if (!activeTerm) return { all: false, people: [] };

  const deptIds = await manageableDepartmentIds(actorPersonId);
  if (deptIds.length === 0) return { all: false, people: [] };

  const memberships = await prisma.termMembership.findMany({
    where: {
      termId: activeTerm.id,
      departmentId: { in: deptIds },
      status: "ACTIVE",
      // Exclude the actor themselves; you cannot issue against yourself.
      personId: { not: actorPersonId },
    },
    include: {
      person: { select: { id: true, name: true, legalFirstName: true, lastName: true } },
      department: { select: { name: true } },
    },
  });

  // Dedupe by personId; collect all dept names per person.
  const peopleMap = new Map<
    string,
    {
      id: string;
      name: string | null;
      legalFirstName: string;
      lastName: string;
      departmentNames: Set<string>;
    }
  >();

  for (const m of memberships) {
    const existing = peopleMap.get(m.personId);
    if (existing) {
      existing.departmentNames.add(m.department.name);
    } else {
      peopleMap.set(m.personId, {
        id: m.personId,
        name: m.person.name,
        legalFirstName: m.person.legalFirstName,
        lastName: m.person.lastName,
        departmentNames: new Set([m.department.name]),
      });
    }
  }

  const people = [...peopleMap.values()]
    .sort(comparePersonName)
    .map((p) => ({
      id: p.id,
      name: p.name,
      departmentNames: [...p.departmentNames].sort(),
    }));

  return { all: false, people };
}

/**
 * What a strike's SUBJECT may be told about it.
 *
 * A confidential strike must never carry the reporter's verbatim narrative to
 * the person it is about: a first-person account ("I was working triage with him
 * on Saturday when he...") identifies the reporter to anyone who knows that
 * shift's roster, defeating the anonymity promise on the reporting form.
 * decideStrike sets `confidential` from `report.anonymous`, so every
 * anonymous-report strike is covered (#45).
 *
 * Order of preference:
 *   1. The reviewer's decision notes, authored as a record the subject may see.
 *   2. For a NON-confidential strike, the raw description.
 *   3. Otherwise a pointer to a human, never the narrative.
 *
 * Shared by the strike_issued email and the member's own strike list on
 * /my-info. Both show the subject the same text by construction; a fix to one
 * cannot leave the other leaking.
 */
export function subjectFacingDetail(action: {
  notes: string | null;
  description: string | null;
  confidential: boolean;
}): string {
  return (
    action.notes?.trim() ||
    (action.confidential
      ? "Contact your department directors or the HAVEN Executive Directors for the details of this decision."
      : (action.description ?? ""))
  );
}

/** One strike as its subject sees it. */
export type MyStrike = {
  id: string;
  occurredAt: Date;
  category: string;
  /** Redacted per subjectFacingDetail. Never the raw narrative on a confidential row. */
  detail: string;
  /** Ordinal at the time of this strike: 1 for their first, 2 for their second. */
  ordinal: number;
};

/**
 * A person's own strikes, oldest first, as they are permitted to see them.
 *
 * Confidential rows ARE included. Confidentiality on a strike hides it from
 * OTHER directors (see directorVisibility), not from the person it is against,
 * who was already emailed about it at issue time. Withholding it here would
 * leave a member unable to see a strike that counts toward their standing, which
 * is precisely what this view exists to fix. What confidentiality removes is the
 * narrative, and subjectFacingDetail handles that.
 *
 * The ordinal is computed here rather than stored: deleteAction exists, and a
 * stored ordinal would be wrong for every later row the moment one is deleted.
 * Ordered by occurredAt then id, matching the ledger's tiebreaker (#44), so the
 * numbering a member sees agrees with the order reviewers see.
 */
export async function listMyStrikes(personId: string): Promise<MyStrike[]> {
  const rows = await prisma.disciplinaryAction.findMany({
    where: { personId },
    orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
    select: { id: true, occurredAt: true, category: true, notes: true, description: true, confidential: true },
  });
  return rows.map((r, i) => ({
    id: r.id,
    occurredAt: r.occurredAt,
    category: r.category,
    detail: subjectFacingDetail(r),
    ordinal: i + 1,
  }));
}

/** The do-not-rehire flag as a reviewer sees it. */
export type RehireFlag = {
  doNotRehire: boolean;
  note: string | null;
  setAt: Date | null;
  setByName: string | null;
};

/**
 * Sets or clears the do-not-rehire flag on a person.
 *
 * Requires incidents.manage. Directors cannot set it, mirroring deleteAction:
 * this is a clinic-wide judgment about someone's future, not a departmental one.
 *
 * Clearing it wipes the note and attribution too, so a stale reason can never
 * outlive the flag it explained. Both directions are audited.
 */
export async function setDoNotRehire(
  actorPersonId: string,
  personId: string,
  input: { doNotRehire: boolean; note?: string | null }
): Promise<void> {
  if (!(await can(actorPersonId, "incidents.manage"))) {
    throw new DisciplinaryForbiddenError(
      "incidents.manage is required to set the do-not-rehire flag."
    );
  }

  const before = await prisma.person.findUnique({
    where: { id: personId },
    select: { doNotRehire: true, doNotRehireNote: true },
  });
  if (!before) throw new DisciplinaryNotFoundError(`Person ${personId} not found.`);

  const setting = input.doNotRehire;
  await prisma.person.update({
    where: { id: personId },
    data: {
      doNotRehire: setting,
      doNotRehireNote: setting ? (input.note?.trim() || null) : null,
      doNotRehireSetById: setting ? actorPersonId : null,
      doNotRehireSetAt: setting ? new Date() : null,
    },
  });

  await recordAudit({
    actorPersonId,
    action: setting ? "person.do_not_rehire_set" : "person.do_not_rehire_cleared",
    entityType: "Person",
    entityId: personId,
    before: { doNotRehire: before.doNotRehire, note: before.doNotRehireNote },
    after: { doNotRehire: setting, note: setting ? (input.note?.trim() || null) : null },
  });
}

/**
 * The do-not-rehire flag for a person, for display to a recruitment reviewer.
 *
 * Returns a flag with `doNotRehire: false` for an unflagged or unknown person,
 * so callers render "no flag" rather than having to distinguish the two. The
 * setter's name is resolved for attribution: a flag nobody can trace is one
 * nobody can question.
 *
 * ADVISORY ONLY. Callers must surface this to a human, never use it to filter an
 * applicant out of a list. See the field's doc comment on Person.
 */
export async function getRehireFlag(personId: string): Promise<RehireFlag> {
  const person = await prisma.person.findUnique({
    where: { id: personId },
    select: { doNotRehire: true, doNotRehireNote: true, doNotRehireSetAt: true, doNotRehireSetById: true },
  });
  if (!person?.doNotRehire) {
    return { doNotRehire: false, note: null, setAt: null, setByName: null };
  }
  // Bare id, not an FK (mirrors PersonLanguage.verifiedById), so resolve it separately
  // and tolerate a setter who has since been deleted.
  const setter = person.doNotRehireSetById
    ? await prisma.person.findUnique({ where: { id: person.doNotRehireSetById }, select: { name: true } })
    : null;
  return {
    doNotRehire: true,
    note: person.doNotRehireNote,
    setAt: person.doNotRehireSetAt,
    setByName: setter?.name ?? null,
  };
}

/**
 * Which applicants belong to someone flagged do-not-rehire, as applicant id ->
 * the flagged Person's id.
 *
 * An applicant matches on their account link, or on the email they applied
 * with: the flagged person's contact address or their NetID's Yale address.
 * The email match is what catches a returning member who applied signed out,
 * or before the hub linked them, and would otherwise show no flag at all. Only
 * the application email is compared, because it is verified by SSO or a magic
 * link; the NetID typed into the form is not, and is ignored.
 *
 * One query however many applicants are asked about. ADVISORY ONLY, exactly as
 * getRehireFlag: callers show it to a reviewer and never filter on it.
 */
export async function flaggedPersonIdsForApplicants(
  applicants: { id: string; applicantPersonId: string | null; emailLower: string }[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (applicants.length === 0) return result;
  const flagged = await prisma.person.findMany({
    where: { doNotRehire: true },
    select: { id: true, netId: true, contactEmail: true },
  });
  if (flagged.length === 0) return result;
  const flaggedIds = new Set(flagged.map((p) => p.id));
  const personIdByEmail = new Map<string, string>();
  for (const p of flagged) {
    const contact = p.contactEmail?.trim().toLowerCase();
    if (contact) personIdByEmail.set(contact, p.id);
    const netId = p.netId?.trim().toLowerCase();
    if (netId) personIdByEmail.set(yaleEmailForNetId(netId), p.id);
  }
  for (const a of applicants) {
    if (a.applicantPersonId && flaggedIds.has(a.applicantPersonId)) {
      result.set(a.id, a.applicantPersonId);
      continue;
    }
    const byEmail = personIdByEmail.get(a.emailLower.trim().toLowerCase());
    if (byEmail) result.set(a.id, byEmail);
  }
  return result;
}

/**
 * Returns the total count of DisciplinaryAction rows for a person.
 * Visibility-independent: counts all records regardless of confidentiality.
 */
export async function strikeCount(personId: string): Promise<number> {
  return prisma.disciplinaryAction.count({ where: { personId } });
}

/**
 * Counts a person's strikes as `viewerPersonId` is permitted to see them:
 * non-confidential rows, plus confidential rows the viewer issued. Mirrors
 * directorVisibility, the same predicate the ledger's Strikes column uses, so a
 * count shown to a director never reveals a confidential row they cannot open.
 *
 * Use this for anything director-facing. strikeCount is the unscoped total and
 * is only correct for central viewers.
 */
export async function visibleStrikeCount(
  personId: string,
  viewerPersonId: string
): Promise<number> {
  return prisma.disciplinaryAction.count({
    where: { personId, ...directorVisibility(viewerPersonId) },
  });
}

/**
 * The people a central reviewer may pick in the Record Disciplinary Action
 * combobox. Central (incidents.manage) only; returns [] otherwise, since
 * directors use the scoped issuablePeople select instead.
 *
 * Returns EVERY person, not just ACTIVE ones. The free-text NetID/email lookup
 * this replaces had no status filter, so restricting to ACTIVE would silently
 * remove the ability to record a strike against someone who has since
 * offboarded. OFFBOARDED people sort last and carry an "offboarded" hint.
 *
 * `hint` mirrors listSubjectOptions' convention (active-term department codes
 * plus volunteer/director) so same-named people are distinguishable.
 */
export async function strikeablePeople(actorPersonId: string): Promise<
  Array<{ id: string; name: string; hint: string | null }>
> {
  if (!(await can(actorPersonId, "incidents.manage"))) return [];

  const activeTerm = await getActiveTerm();
  const [persons, memberships] = await Promise.all([
    prisma.person.findMany({
      select: { id: true, name: true, legalFirstName: true, lastName: true, status: true },
      orderBy: PERSON_NAME_ORDER,
    }),
    activeTerm
      ? prisma.termMembership.findMany({
          where: { termId: activeTerm.id, status: "ACTIVE" },
          select: { personId: true, kind: true, department: { select: { code: true } } },
        })
      : [],
  ]);

  const hints = new Map<string, { depts: Set<string>; kinds: Set<string> }>();
  for (const m of memberships) {
    const entry = hints.get(m.personId) ?? { depts: new Set<string>(), kinds: new Set<string>() };
    if (m.department?.code) entry.depts.add(m.department.code);
    if (m.kind) entry.kinds.add(m.kind === "DIRECTOR" ? "director" : "volunteer");
    hints.set(m.personId, entry);
  }

  return persons
    .map((p) => {
      const h = hints.get(p.id);
      const parts = h
        ? [[...h.depts].sort().join(", "), [...h.kinds].sort().join("/")].filter(Boolean)
        : [];
      // PersonStatus is ACTIVE | OFFBOARDED -- there is no INACTIVE value.
      if (p.status !== "ACTIVE") parts.push("offboarded");
      return {
        id: p.id,
        name: p.name,
        legalFirstName: p.legalFirstName,
        lastName: p.lastName,
        hint: parts.join(" ") || null,
        active: p.status === "ACTIVE",
      };
    })
    .sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return comparePersonName(a, b);
    })
    .map(({ id, name, hint }) => ({ id, name, hint }));
}

/**
 * Attaches a strike to an incident report, or detaches it when reportId is null.
 * The only field on an existing strike this module lets a reviewer change.
 *
 * Requires incidents.manage -> DisciplinaryForbiddenError. Directors may not
 * relink, mirroring deleteAction.
 *
 * DisciplinaryAction is unique per (reportId, personId), so a report that
 * already carries a strike for this person surfaces as a readable
 * DisciplinaryValidationError rather than a raw 500.
 *
 * When this moves the action off a previously-linked report (unlink, or
 * relink to a different report), the old report's subject row is reverted the
 * same way deleteAction does, in the same transaction as the update -- see
 * that function's comment for why the revert is scoped to APPROVED rows only.
 *
 * Audits disciplinary.link_report with the before/after reportId.
 */
export async function linkActionToReport(
  actorPersonId: string,
  actionId: string,
  reportId: string | null
): Promise<DisciplinaryAction> {
  if (!(await can(actorPersonId, "incidents.manage"))) {
    throw new DisciplinaryForbiddenError(
      "incidents.manage is required to link a disciplinary action to a report."
    );
  }

  const row = await prisma.disciplinaryAction.findUnique({ where: { id: actionId } });
  if (!row) throw new DisciplinaryNotFoundError();

  // Refuse on both ends: a subject may neither re-link the strike about
  // themselves, nor attach any strike to a report they are a subject of (which
  // would otherwise pull that report's number onto a row they can read).
  if (await isStrikeSubject(actorPersonId, row)) {
    throw new DisciplinaryForbiddenError(
      "You cannot re-link a disciplinary action concerning yourself."
    );
  }

  if (reportId) {
    const report = await prisma.incidentReport.findUnique({
      where: { id: reportId },
      select: { id: true },
    });
    if (!report) throw new DisciplinaryNotFoundError(`Incident report ${reportId} not found.`);
    if (await isReportSubject(actorPersonId, reportId)) {
      throw new DisciplinaryForbiddenError(
        "You cannot link a disciplinary action to a report concerning yourself."
      );
    }
  }

  let updated: DisciplinaryAction;
  try {
    updated = await prisma.$transaction(async (tx) => {
      const next = await tx.disciplinaryAction.update({
        where: { id: actionId },
        data: { reportId },
      });

      // This action is being moved off a previously-linked report (unlinked,
      // or relinked to a different one): revert that report's subject the same
      // way deleteAction does, in the same transaction, so the two can never
      // diverge. Otherwise the old report keeps showing "Strike issued" with no
      // matching ledger row, and it can never be re-decided (decideStrike
      // requires PENDING, not APPROVED).
      if (row.reportId && row.reportId !== reportId) {
        await tx.incidentReportSubject.updateMany({
          // Only an APPROVED row is reverted, for the same reason deleteAction
          // scopes it: a strike can be linked to an arbitrary report after the
          // fact, so an unqualified match would resurrect a DECLINED request.
          where: { reportId: row.reportId, personId: row.personId, strikeDecision: "APPROVED" },
          data: { strikeDecision: "PENDING", strikeDecidedById: null, strikeDecidedAt: null },
        });
      }

      return next;
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new DisciplinaryValidationError(
        "That incident report already has a strike for this person."
      );
    }
    throw err;
  }

  await recordAudit({
    actorPersonId,
    action: "disciplinary.link_report",
    entityType: "DisciplinaryAction",
    entityId: actionId,
    before: { reportId: row.reportId },
    after: { reportId },
  });

  return updated;
}
