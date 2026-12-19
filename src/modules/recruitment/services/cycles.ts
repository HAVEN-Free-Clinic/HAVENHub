import { cache } from "react";
import type { RecruitmentCycle, Track } from "@prisma/client";
import { prisma } from "@/platform/db";
import { recordAudit } from "@/platform/audit";
import { isSectionVisible } from "../engine/visibility";
import type { TemplateSection } from "../templates/types";
import { getApplicationTemplate, getSupplementSections } from "../templates";
import { getQuizTemplate } from "../templates/quiz";
import { materializeTemplate } from "../templates/materialize";
import { clinicDateOptions, resolveAvailabilityOptions } from "../templates/clinic-dates";
import { openClinicDates } from "@/platform/attendings/open-clinic-date";
import { normalizeDeptCode, SUPPLEMENT_DEPARTMENTS } from "../templates/application/supplements/dept-codes";
import { LANGUAGES_FIELD_KEY, LANGUAGE_QUESTION, languageCodeFromAnswer } from "@/platform/languages";
import { syncTestRunsOf, testRunLockMessage } from "./test-cycles";

export class CyclePublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CyclePublishError";
  }
}

export type CreateCycleInput = {
  track: Track;
  termId: string;
  title: string;
  publicSlug: string;
  departments: string[];
  acceptsRenewals: boolean;
  createdById: string;
};

/** Create a DRAFT cycle and seed the mandatory identity section/fields so the
 *  publish guard and the public form always have name + email. Two steps: the
 *  cycle+section first (so we have both ids), then the fields with cycleId set
 *  directly. FormField.cycleId is required, so it cannot be a nested create.
 *
 *  `seedDefaultForm` opts into materializing the full default track template
 *  (+ quiz + department supplement) instead of the minimal 3-field identity
 *  seed. It defaults to false because createCycle is used across ~9 test
 *  files (and internally) as a minimal, controllable primitive; unconditionally
 *  materializing the template would give those cycles a second
 *  DEPARTMENT_CHOICE field (publish throws) and duplicate identity keys. Only
 *  the real create-cycle UI action opts in. */
export async function createCycle(input: CreateCycleInput, seedDefaultForm = false): Promise<RecruitmentCycle> {
  // Canonicalize + de-duplicate departments. Free-text entry (and Airtable aliases
  // like "SR&R" -> "SRR", or "srhd" -> "SRHD") can list the same department twice,
  // which would emit two identical supplement sections whose per-department
  // FormField keys collide -- a P2002 that aborts the seed transaction and used to
  // surface as a misleading "public link already taken" error.
  const departments = [...new Set(input.departments.map(normalizeDeptCode))];
  let templateSections: TemplateSection[] | null = null;
  if (seedDefaultForm) {
    const term = await prisma.term.findUniqueOrThrow({ where: { id: input.termId }, select: { clinicDates: true } });
    const dates = clinicDateOptions(term.clinicDates);
    templateSections = [
      ...getApplicationTemplate(input.track, departments, dates),
      ...getQuizTemplate(input.track),
    ];
  }

  const cycle = await prisma.$transaction(async (tx) => {
    if (templateSections) {
      const created = await tx.recruitmentCycle.create({
        data: {
          track: input.track, termId: input.termId, title: input.title, publicSlug: input.publicSlug,
          departments, acceptsRenewals: input.acceptsRenewals, createdById: input.createdById,
        },
      });
      await materializeTemplate(tx, created.id, templateSections);
      return created;
    }
    // Default: the minimal identity seed (unchanged behavior).
    const created = await tx.recruitmentCycle.create({
      data: {
        track: input.track,
        termId: input.termId,
        title: input.title,
        publicSlug: input.publicSlug,
        departments,
        acceptsRenewals: input.acceptsRenewals,
        createdById: input.createdById,
        sections: { create: { title: "Your information", order: 0, appliesTo: "BOTH" } },
      },
      include: { sections: true },
    });
    const identity = created.sections[0];
    await tx.formField.createMany({
      data: [
        { sectionId: identity.id, cycleId: created.id, key: "first_name", label: "First name", type: "SHORT_TEXT", required: true, order: 0 },
        { sectionId: identity.id, cycleId: created.id, key: "last_name", label: "Last name", type: "SHORT_TEXT", required: true, order: 1 },
        // "Email address", not "Yale email": this is the applicant's identity in
        // the cycle (Applicant.emailLower) and a non-Yale-affiliated applicant has
        // no Yale address to put in it. Mirrors identitySection().
        { sectionId: identity.id, cycleId: created.id, key: "email", label: "Email address", type: "EMAIL", required: true, order: 2,
          helpText: "If you are a Yale affiliate, please use your Yale email address." },
        // Standard across every cycle, and guarded at publish (see
        // publishCycle): the answers feed the interpreting department's
        // verification queue at promotion, which only works if the question is
        // the same shape everywhere. Free text would not be mappable to a
        // language code, so this is a MULTI_SELECT over the shared catalog.
        //
        // Not required: a volunteer who speaks only English answers nothing,
        // and forcing a selection would produce noise in the review queue.
        { sectionId: identity.id, cycleId: created.id, ...LANGUAGE_QUESTION, options: [...LANGUAGE_QUESTION.options], order: 3 },
      ],
    });
    return created;
  });

  await recordAudit({ actorPersonId: input.createdById, action: "recruitment.cycle_create", entityType: "RecruitmentCycle", entityId: cycle.id });
  return cycle;
}

/** The uncached read. Call this from mutations; render paths want getCycle. */
async function loadCycle(id: string) {
  const cycle = await prisma.recruitmentCycle.findUnique({
    where: { id },
    include: {
      term: { select: { clinicDates: true } },
      sections: { include: { fields: { orderBy: { order: "asc" } } }, orderBy: { order: "asc" } },
    },
  });
  if (!cycle) return null;
  // Availability options are owned by the term's clinic calendar, not by the
  // stored snapshot, and a Saturday the admin closed is not on offer. Resolving
  // here covers the form builder and ApplyPreview.
  const clinicDates = await openClinicDates({ id: cycle.termId, clinicDates: cycle.term.clinicDates });
  return { ...cycle, sections: resolveAvailabilityOptions(cycle.sections, clinicDates) };
}

/**
 * The cycle plus its full form definition, memoized per render.
 *
 * This is the heaviest read in the module (term clinic dates, every section,
 * every field, plus a resolveAvailabilityOptions pass) and every one of the 12
 * pages under /recruitment/cycles/[id] needs it. cache() means the layout and
 * its page share one query instead of each paying for their own, so a server
 * component added to that tree later cannot quietly reintroduce the duplicate
 * (#512 / PR #510, where the layout was doing exactly that).
 *
 * Mutations must call loadCycle instead. React's cache lives for the request,
 * not the render, so a server action that read through here before writing
 * would leave the pre-write row memoized for the revalidated render that
 * follows it in the same request, and the page would paint stale.
 */
export const getCycle = cache(loadCycle);

/** A cycle with its full form definition (sections -> fields), as returned by getCycle. */
export type CycleWithForm = NonNullable<Awaited<ReturnType<typeof getCycle>>>;

export async function listCycles(): Promise<RecruitmentCycle[]> {
  return prisma.recruitmentCycle.findMany({
    where: { status: { not: "ARCHIVED" } },
    orderBy: { createdAt: "desc" },
  });
}

/** Archived (retired) cycles only, newest first. Kept separate from listCycles
 *  so the active list stays clean; the index page renders these in a collapsed
 *  "Archived" section. */
export async function listArchivedCycles(): Promise<RecruitmentCycle[]> {
  return prisma.recruitmentCycle.findMany({
    where: { status: "ARCHIVED" },
    orderBy: { createdAt: "desc" },
  });
}

export async function publishCycle(id: string, actorId: string): Promise<RecruitmentCycle> {
  // loadCycle, not getCycle: this reads the cycle and then writes it, so going
  // through the memoized read would leave the DRAFT row cached for the render
  // that publishCycleAction revalidates into, and the overview would keep
  // showing the DRAFT badge until a manual reload.
  const cycle = await loadCycle(id);
  if (!cycle) throw new CyclePublishError("Cycle not found.");
  if (cycle.status !== "DRAFT") throw new CyclePublishError("Only a DRAFT cycle can be published.");

  const allFields = cycle.sections.flatMap((s) => s.fields);
  const keys = new Set(allFields.map((f) => f.key));
  if (!keys.has("first_name") || !keys.has("last_name") || !keys.has("email")) {
    throw new CyclePublishError("Identity fields (first name, last name, email) are required before publishing.");
  }

  // The language question is standard and locked across cycles. Its answers are
  // what put a new member into the interpreting department's verification queue
  // at promotion, so a cycle that dropped it, renamed its key, or changed it to
  // free text would silently produce members whose languages are never verified.
  // Checked at publish rather than on every edit so a builder can reorder and
  // restructure freely, and finds out before the form goes live.
  const languageField = allFields.find((f) => f.key === LANGUAGES_FIELD_KEY);
  if (!languageField) {
    throw new CyclePublishError(
      `The standard language question ("${LANGUAGES_FIELD_KEY}") is required before publishing. It feeds language verification.`,
    );
  }
  if (languageField.type !== "MULTI_SELECT") {
    throw new CyclePublishError(
      "The language question must stay a multi-select so its answers map to known languages.",
    );
  }
  {
    // Options may be reordered or narrowed, but every one must resolve to a
    // known language: an unrecognized option is an answer nobody can verify.
    // Options are {value,label}; the value is what a submitted answer carries.
    const opts = Array.isArray(languageField.options) ? (languageField.options as unknown[]) : [];
    const unknown = opts
      .map((o) => String((o as { value?: unknown })?.value ?? o))
      .filter((o) => languageCodeFromAnswer(o) === null);
    if (unknown.length > 0) {
      throw new CyclePublishError(
        `The language question has options that are not known languages: ${unknown.join(", ")}.`,
      );
    }
  }

  const hasDeptSupplement = cycle.sections.some((s) => s.departmentCode !== null);
  const deptChoiceCount = allFields.filter((f) => f.type === "DEPARTMENT_CHOICE").length;
  if (hasDeptSupplement && deptChoiceCount !== 1) {
    throw new CyclePublishError("A cycle with department supplements needs exactly one department-choice field.");
  }

  if (cycle.acceptsRenewals) {
    const sectionInputs = cycle.sections.map((s) => ({ id: s.id, appliesTo: s.appliesTo, departmentCode: s.departmentCode }));
    const newVisible = sectionInputs.some((s) => isSectionVisible(s, { applicantType: "NEW", selectedDepartmentCodes: cycle.departments }));
    const renewalVisible = sectionInputs.some((s) => isSectionVisible(s, { applicantType: "RENEWAL", selectedDepartmentCodes: cycle.departments }));
    if (!newVisible || !renewalVisible) {
      throw new CyclePublishError("A renewals cycle must have at least one section visible to each applicant type.");
    }
  }

  const updated = await prisma.recruitmentCycle.update({ where: { id }, data: { status: "OPEN" } });
  await recordAudit({ actorPersonId: actorId, action: "recruitment.cycle_publish", entityType: "RecruitmentCycle", entityId: id });
  return updated;
}

export async function closeCycle(id: string, actorId: string): Promise<RecruitmentCycle> {
  const cycle = await prisma.recruitmentCycle.findUnique({ where: { id } });
  if (!cycle) throw new CyclePublishError("Cycle not found.");
  if (cycle.status !== "OPEN") throw new CyclePublishError("Only an OPEN cycle can be closed.");
  const updated = await prisma.recruitmentCycle.update({ where: { id }, data: { status: "CLOSED" } });
  await recordAudit({ actorPersonId: actorId, action: "recruitment.cycle_close", entityType: "RecruitmentCycle", entityId: id });
  return updated;
}

/** Reopen a CLOSED cycle (CLOSED -> OPEN), reversing an accidental or premature
 *  close. A pure status flip: the cycle was already valid when first published,
 *  so publish-time validation is not re-run. One exception: the application
 *  window is a live soft gate, so if closesAt is already in the past we clear it,
 *  otherwise the reopened public form would stay shut and reopen would appear to
 *  do nothing. opensAt and a future closesAt are left as-is. */
export async function reopenCycle(id: string, actorId: string): Promise<RecruitmentCycle> {
  const cycle = await prisma.recruitmentCycle.findUnique({ where: { id } });
  if (!cycle) throw new CyclePublishError("Cycle not found.");
  if (cycle.status !== "CLOSED") throw new CyclePublishError("Only a CLOSED cycle can be reopened.");

  const clearStaleClose = cycle.closesAt !== null && cycle.closesAt < new Date();
  const updated = await prisma.recruitmentCycle.update({
    where: { id },
    data: { status: "OPEN", ...(clearStaleClose ? { closesAt: null } : {}) },
  });
  await recordAudit({
    actorPersonId: actorId,
    action: "recruitment.cycle_reopen",
    entityType: "RecruitmentCycle",
    entityId: id,
    ...(clearStaleClose
      ? { before: { closesAt: cycle.closesAt?.toISOString() ?? null }, after: { closesAt: null } }
      : {}),
  });
  return updated;
}

/** Archive a CLOSED cycle (CLOSED -> ARCHIVED), the retire step. Drops the cycle
 *  out of listCycles and activates the ARCHIVED guards in setCycleDepartments,
 *  releaseDecisions, onboarding, and the waitlist promote. Reversible via
 *  unarchiveCycle. */
export async function archiveCycle(id: string, actorId: string): Promise<RecruitmentCycle> {
  const cycle = await prisma.recruitmentCycle.findUnique({ where: { id } });
  if (!cycle) throw new CyclePublishError("Cycle not found.");
  if (cycle.status !== "CLOSED") throw new CyclePublishError("Only a CLOSED cycle can be archived.");
  const updated = await prisma.recruitmentCycle.update({ where: { id }, data: { status: "ARCHIVED" } });
  await recordAudit({ actorPersonId: actorId, action: "recruitment.cycle_archive", entityType: "RecruitmentCycle", entityId: id });
  return updated;
}

/**
 * Un-archive a cycle (ARCHIVED -> CLOSED), the reverse of archiveCycle.
 *
 * Archiving used to be a one-way door, and it does not merely hide a cycle: it
 * hard-blocks releaseDecisions, createOrResendContract (onboarding links), the
 * waitlist promote, and setCycleDepartments. So archiving a cycle that still had
 * anyone mid-pipeline -- an un-released decision, an acceptance with no onboarding
 * link sent, a waitlisted applicant a department later wanted -- stranded that
 * person permanently, with no in-app way back and no warning at the moment of
 * archiving (audit 14, archived-cycle-is-a-one-way-door).
 *
 * A reverse is the smaller fix than refusing to archive with people mid-pipeline:
 * refusing helps nobody already archived (there is still no way out for them), it
 * needs a definition of "mid-pipeline" that would go stale as the pipeline grows,
 * and it would block the ordinary, legitimate case of retiring a cycle whose
 * stragglers were resolved outside the hub. Returning to CLOSED (not OPEN) is the
 * exact state the cycle was archived from, so nothing about the public form or the
 * application window changes: the only effect is that the blocked SRR actions work
 * again, and the cycle can be archived a second time when they are done.
 */
export async function unarchiveCycle(id: string, actorId: string): Promise<RecruitmentCycle> {
  const cycle = await prisma.recruitmentCycle.findUnique({ where: { id } });
  if (!cycle) throw new CyclePublishError("Cycle not found.");
  if (cycle.status !== "ARCHIVED") throw new CyclePublishError("Only an ARCHIVED cycle can be un-archived.");
  const updated = await prisma.recruitmentCycle.update({ where: { id }, data: { status: "CLOSED" } });
  await recordAudit({ actorPersonId: actorId, action: "recruitment.cycle_unarchive", entityType: "RecruitmentCycle", entityId: id });
  return updated;
}

export async function setAcceptsRenewals(id: string, value: boolean, actorId: string): Promise<RecruitmentCycle> {
  const cycle = await prisma.recruitmentCycle.findUnique({ where: { id } });
  if (!cycle) throw new CyclePublishError("Cycle not found.");
  if (cycle.status !== "DRAFT" && cycle.status !== "OPEN") throw new CyclePublishError("Renewals can only be changed on a draft or open cycle.");
  const locked = await testRunLockMessage(id);
  if (locked) throw new CyclePublishError(locked);
  const updated = await prisma.recruitmentCycle.update({ where: { id }, data: { acceptsRenewals: value } });
  await recordAudit({ actorPersonId: actorId, action: "recruitment.cycle_set_renewals", entityType: "RecruitmentCycle", entityId: id, after: { acceptsRenewals: value } });
  await syncTestRunsOf(id);
  return updated;
}

/** Set (or clear) the application window for a cycle. The window is a soft gate
 *  *within* the OPEN status: when set, the public form only accepts applications
 *  while now falls inside [opensAt, closesAt]; a null bound is open-ended. It is
 *  evaluated live on every public read (apply pages, saveDraft, submit, the
 *  abandoned-draft sweep), so no scheduler is needed -- setting the dates auto-
 *  opens/closes the form. Allowed on a draft or open cycle (mirrors
 *  setAcceptsRenewals); a closed or archived cycle is already past the point
 *  where the window could matter. Passing opensAt after closesAt is rejected. */
export async function setApplicationWindow(
  id: string,
  window: { opensAt: Date | null; closesAt: Date | null },
  actorId: string
): Promise<RecruitmentCycle> {
  const cycle = await prisma.recruitmentCycle.findUnique({ where: { id } });
  if (!cycle) throw new CyclePublishError("Cycle not found.");
  if (cycle.status !== "DRAFT" && cycle.status !== "OPEN") {
    throw new CyclePublishError("The application window can only be set on a draft or open cycle.");
  }
  const { opensAt, closesAt } = window;
  if (opensAt && closesAt && opensAt > closesAt) {
    throw new CyclePublishError("The open date must be on or before the close date.");
  }
  const updated = await prisma.recruitmentCycle.update({ where: { id }, data: { opensAt, closesAt } });
  await recordAudit({
    actorPersonId: actorId,
    action: "recruitment.cycle_set_window",
    entityType: "RecruitmentCycle",
    entityId: id,
    before: { opensAt: cycle.opensAt?.toISOString() ?? null, closesAt: cycle.closesAt?.toISOString() ?? null },
    after: { opensAt: opensAt?.toISOString() ?? null, closesAt: closesAt?.toISOString() ?? null },
  });
  return updated;
}

export type RemovedDepartmentImpact = { code: string; applicantCount: number };

/** Replace a cycle's department list (add or remove). Allowed on any non-archived
 *  cycle. Removal is never blocked: the new list is always saved, and any removed
 *  department that still has applicants is reported back so the caller can warn.
 *  Codes are trimmed, de-duplicated, and emptied entries dropped (order preserved).
 *
 *  When the cycle already carries the materialized default template (detected by
 *  the presence of a DEPARTMENT_CHOICE field -- see createCycle's seedDefaultForm),
 *  the department-gated supplement sections are kept in sync: newly-added supplement
 *  departments get their section appended, and removed departments have their
 *  section dropped -- but only when nobody has applied under that department, so an
 *  applicant's existing answers are never orphaned. Minimal/primitive cycles (no
 *  DEPARTMENT_CHOICE field) never get sections synced, preserving prior behavior. */
export async function setCycleDepartments(
  id: string,
  departmentCodes: string[],
  actorId: string
): Promise<{ cycle: RecruitmentCycle; removedWithApplicants: RemovedDepartmentImpact[] }> {
  const cycle = await prisma.recruitmentCycle.findUnique({ where: { id } });
  if (!cycle) throw new CyclePublishError("Cycle not found.");
  if (cycle.status === "ARCHIVED") throw new CyclePublishError("Departments cannot be changed on an archived cycle.");
  const locked = await testRunLockMessage(id);
  if (locked) throw new CyclePublishError(locked);

  const next: string[] = [];
  for (const raw of departmentCodes) {
    const code = raw.trim();
    if (code && !next.includes(code)) next.push(code);
  }

  const added = next.filter((c) => !cycle.departments.includes(c));
  const removed = cycle.departments.filter((c) => !next.includes(c));

  const { updated, removedWithApplicants } = await prisma.$transaction(async (tx) => {
    // A department taken out of the cycle cannot stay renewal-only.
    const renewalOnlyDepartments = cycle.renewalOnlyDepartments.filter((c) => next.includes(c));
    const transferOpenDepartments = cycle.transferOpenDepartments.filter((c) => renewalOnlyDepartments.includes(c));
    const updatedCycle = await tx.recruitmentCycle.update({ where: { id }, data: { departments: next, renewalOnlyDepartments, transferOpenDepartments } });

    // Computed inside the transaction (not before it) so a concurrent application
    // submission can't slip in between the count and the delete below and have
    // its section removed out from under it.
    const removedWithApplicants: RemovedDepartmentImpact[] = [];
    for (const code of removed) {
      const applicantCount = await tx.application.count({ where: { cycleId: id, departmentChoices: { has: code } } });
      if (applicantCount > 0) removedWithApplicants.push({ code, applicantCount });
    }
    const removedWithApplicantCodes = new Set(removedWithApplicants.map((r) => r.code));
    const removedNoApplicants = removed.filter((c) => !removedWithApplicantCodes.has(c));

    const hasDefaultTemplate = (await tx.formField.count({ where: { cycleId: id, type: "DEPARTMENT_CHOICE" } })) > 0;
    if (hasDefaultTemplate) {
      if (added.length > 0) {
        const existingSupplementSections = await tx.formSection.findMany({
          where: { cycleId: id, departmentCode: { not: null } },
          select: { departmentCode: true },
        });
        const existingCodes = new Set(existingSupplementSections.map((s) => s.departmentCode));
        const toAdd = getSupplementSections(cycle.track, added).filter((s) => !existingCodes.has(s.departmentCode));
        if (toAdd.length > 0) {
          const maxOrderAgg = await tx.formSection.aggregate({ where: { cycleId: id }, _max: { order: true } });
          const maxOrder = maxOrderAgg._max.order ?? -1;
          await materializeTemplate(tx, id, toAdd.map((s, i) => ({ ...s, order: maxOrder + 1 + i })));
        }
      }
      // Only auto-delete a section this sync (or the default template) could
      // itself have created: departmentCode is free-text an admin can also set
      // on a hand-authored builder section, so the allowlist gate keeps a
      // removed-but-not-a-real-supplement-department (e.g. BVHD) from ever
      // deleting anything.
      const allowedSupplementCodes = SUPPLEMENT_DEPARTMENTS[cycle.track];
      const removableCodes = removedNoApplicants
        .map((c) => normalizeDeptCode(c))
        .filter((c) => allowedSupplementCodes.includes(c));
      if (removableCodes.length > 0) {
        await tx.formSection.deleteMany({
          where: { cycleId: id, departmentCode: { in: removableCodes } },
        });
      }
    }

    return { updated: updatedCycle, removedWithApplicants };
  });

  await recordAudit({
    actorPersonId: actorId,
    action: "recruitment.cycle_set_departments",
    entityType: "RecruitmentCycle",
    entityId: id,
    before: { departments: cycle.departments },
    after: { departments: next },
  });
  // Departments can add or drop supplement sections, so the whole followed
  // config is re-applied, not just the list.
  await syncTestRunsOf(id);
  return { cycle: updated, removedWithApplicants };
}

/** Mark which of a cycle's departments take no brand-new applicants. Their
 *  current members renew into them through the renewal branch, and new
 *  applicants cannot choose them (see engine/renewal-only.ts). Of those,
 *  `transferCodes` still take transfers from other HAVEN departments; any other
 *  takes renewals only. Every code must already be one of the cycle's
 *  departments, and a transfer code must also be marked renewal-only. Allowed on
 *  a draft or open cycle, like the renewal branch itself, and never on a test
 *  run, which follows the real cycle. Applications already submitted are left
 *  as they are. */
export async function setRenewalOnlyDepartments(
  id: string,
  departmentCodes: string[],
  actorId: string,
  transferCodes: string[] = [],
): Promise<RecruitmentCycle> {
  const cycle = await prisma.recruitmentCycle.findUnique({ where: { id } });
  if (!cycle) throw new CyclePublishError("Cycle not found.");
  if (cycle.status !== "DRAFT" && cycle.status !== "OPEN") {
    throw new CyclePublishError("Returning-only departments can only be changed on a draft or open cycle.");
  }
  const locked = await testRunLockMessage(id);
  if (locked) throw new CyclePublishError(locked);

  const next: string[] = [];
  for (const raw of departmentCodes) {
    const code = raw.trim();
    if (!code || next.includes(code)) continue;
    if (!cycle.departments.includes(code)) {
      throw new CyclePublishError(`${code} is not one of this cycle's departments.`);
    }
    next.push(code);
  }
  // Kept in the cycle's own department order so the list reads the same way
  // everywhere it is shown.
  const ordered = cycle.departments.filter((c) => next.includes(c));
  const transfers = [...new Set(transferCodes.map((c) => c.trim()).filter(Boolean))];
  for (const code of transfers) {
    if (!ordered.includes(code)) {
      throw new CyclePublishError(`${code} has to be closed to new applicants before it can be set to take transfers only.`);
    }
  }
  const orderedTransfers = ordered.filter((c) => transfers.includes(c));

  const updated = await prisma.recruitmentCycle.update({
    where: { id },
    data: { renewalOnlyDepartments: ordered, transferOpenDepartments: orderedTransfers },
  });
  await recordAudit({
    actorPersonId: actorId,
    action: "recruitment.cycle_set_renewal_only_departments",
    entityType: "RecruitmentCycle",
    entityId: id,
    before: { renewalOnlyDepartments: cycle.renewalOnlyDepartments, transferOpenDepartments: cycle.transferOpenDepartments },
    after: { renewalOnlyDepartments: ordered, transferOpenDepartments: orderedTransfers },
  });
  await syncTestRunsOf(id);
  return updated;
}
