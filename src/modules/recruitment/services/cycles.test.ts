import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDb } from "@/platform/test/db";
import { prisma } from "@/platform/db";
import {
  createCycle, publishCycle, closeCycle, listCycles, listArchivedCycles, CyclePublishError, setCycleDepartments, setApplicationWindow, reopenCycle, archiveCycle, unarchiveCycle, setRenewalOnlyDepartments,
} from "./cycles";

async function seedTermAndPerson() {
  const person = await prisma.person.create({ data: { name: "Lead", status: "ACTIVE" } });
  const term = await prisma.term.create({
    data: { code: "FA26", name: "Fall 2026", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-15") },
  });
  return { person, term };
}

beforeEach(async () => { await resetDb(); });
afterEach(async () => { await resetDb(); });

describe("createCycle", () => {
  it("creates a DRAFT cycle with a unique slug and seeded identity fields", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "VOLUNTEER", termId: term.id, title: "Volunteer SU26",
      publicSlug: "volunteer-su26", departments: ["SRHD", "MDIC"], acceptsRenewals: false,
      createdById: person.id,
    });
    expect(cycle.status).toBe("DRAFT");
    const fields = await prisma.formField.findMany({ where: { cycleId: cycle.id } });
    // The standard language question is seeded alongside identity on every
    // cycle: its answers feed language verification at promotion, so it cannot
    // be opt-in per cycle.
    expect(fields.map((f) => f.key).sort()).toEqual(
      ["email", "first_name", "languages_spoken", "last_name"],
    );
  });

  it("canonicalizes + de-duplicates departments so seedDefaultForm never collides on a repeated/alias code", async () => {
    const { person, term } = await seedTermAndPerson();
    // "EXEC" twice and the "SR&R" -> "SRR" alias: without de-duping, each would
    // emit a second identical director supplement section with colliding field
    // keys and crash materialize (P2002).
    const cycle = await createCycle({
      track: "DIRECTOR", termId: term.id, title: "Director SU26",
      publicSlug: "director-su26", departments: ["EXEC", "exec", "SRR", "SR&R"], acceptsRenewals: false,
      createdById: person.id,
    }, true);
    expect(cycle.departments).toEqual(["EXEC", "SRR"]);
    // Exactly one supplement section per department (department-scoped sections
    // carry a non-null departmentCode).
    const suppSections = await prisma.formSection.findMany({ where: { cycleId: cycle.id, departmentCode: { not: null } } });
    const codes = suppSections.map((s) => s.departmentCode).sort();
    expect(codes).toEqual(["EXEC", "SRR"]);
  });

  it("seeds availability options from the term's clinic dates, not its Saturdays", async () => {
    const person = await prisma.person.create({ data: { name: "Lead", status: "ACTIVE" } });
    const term = await prisma.term.create({
      data: {
        code: "SU26", name: "Summer 2026",
        startDate: new Date("2026-06-01"), endDate: new Date("2026-06-30"),
        clinicDates: [new Date("2026-06-06T12:00:00.000Z"), new Date("2026-06-10T12:00:00.000Z")],
      },
    });
    const cycle = await createCycle({
      track: "VOLUNTEER", termId: term.id, title: "Volunteer SU26",
      publicSlug: "volunteer-su26-dates", departments: [], acceptsRenewals: false,
      createdById: person.id,
    }, true);

    const field = await prisma.formField.findFirstOrThrow({ where: { cycleId: cycle.id, key: "availability" } });
    expect(field.options).toEqual([
      { value: "2026-06-06", label: "Sat, Jun 6" },
      { value: "2026-06-10", label: "Wed, Jun 10" },
    ]);
  });
});

describe("publishCycle", () => {
  it("moves DRAFT to OPEN when identity fields exist and there are no dept supplements", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "VOLUNTEER", termId: term.id, title: "V", publicSlug: "v1",
      departments: [], acceptsRenewals: false, createdById: person.id,
    });
    const published = await publishCycle(cycle.id, person.id);
    expect(published.status).toBe("OPEN");
  });

  it("rejects publishing when a dept supplement exists but no DEPARTMENT_CHOICE field", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "VOLUNTEER", termId: term.id, title: "V", publicSlug: "v2",
      departments: ["SRHD"], acceptsRenewals: false, createdById: person.id,
    });
    await prisma.formSection.create({
      data: { cycleId: cycle.id, title: "SRHD Supplement", order: 1, departmentCode: "SRHD", appliesTo: "NEW" },
    });
    await expect(publishCycle(cycle.id, person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("publishes a renewals cycle whose identity section is visible to both applicant types", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "VOLUNTEER", termId: term.id, title: "V", publicSlug: "v3",
      departments: [], acceptsRenewals: true, createdById: person.id,
    });
    const published = await publishCycle(cycle.id, person.id);
    expect(published.status).toBe("OPEN");
  });
});

describe("closeCycle / listCycles", () => {
  it("closes an open cycle and lists it", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "DIRECTOR", termId: term.id, title: "D", publicSlug: "d1",
      departments: [], acceptsRenewals: false, createdById: person.id,
    });
    await publishCycle(cycle.id, person.id);
    const closed = await closeCycle(cycle.id, person.id);
    expect(closed.status).toBe("CLOSED");
    const all = await listCycles();
    expect(all.find((c) => c.id === cycle.id)?.status).toBe("CLOSED");
  });
});

describe("listArchivedCycles", () => {
  async function makeClosed(termId: string, personId: string, slug: string) {
    const cycle = await createCycle({
      track: "DIRECTOR", termId, title: slug, publicSlug: slug,
      departments: [], acceptsRenewals: false, createdById: personId,
    });
    await publishCycle(cycle.id, personId);
    await closeCycle(cycle.id, personId);
    return cycle;
  }

  it("returns only archived cycles and excludes active (non-archived) ones", async () => {
    const { person, term } = await seedTermAndPerson();
    const active = await makeClosed(term.id, person.id, "arch-active");
    const a1 = await makeClosed(term.id, person.id, "arch-one");
    await archiveCycle(a1.id, person.id);
    const a2 = await makeClosed(term.id, person.id, "arch-two");
    await archiveCycle(a2.id, person.id);

    const archived = await listArchivedCycles();
    expect(archived.map((c) => c.id).sort()).toEqual([a1.id, a2.id].sort());
    expect(archived.every((c) => c.status === "ARCHIVED")).toBe(true);
    expect(archived.some((c) => c.id === active.id)).toBe(false);
  });

  it("returns an empty array when nothing is archived", async () => {
    const { person, term } = await seedTermAndPerson();
    await makeClosed(term.id, person.id, "arch-none");
    expect(await listArchivedCycles()).toEqual([]);
  });
});

describe("setCycleDepartments", () => {
  async function makeCycle(departments: string[]) {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "VOLUNTEER", termId: term.id, title: "V", publicSlug: `v-${departments.join("-").toLowerCase() || "none"}`,
      departments, acceptsRenewals: false, createdById: person.id,
    });
    return { person, cycle };
  }

  it("adds a department and records the new list", async () => {
    const { person, cycle } = await makeCycle(["SRHD"]);
    const { cycle: updated, removedWithApplicants } = await setCycleDepartments(cycle.id, ["SRHD", "MDIC"], person.id);
    expect(updated.departments).toEqual(["SRHD", "MDIC"]);
    expect(removedWithApplicants).toEqual([]);
  });

  it("removes a department with no applicants without warning", async () => {
    const { person, cycle } = await makeCycle(["SRHD", "MDIC"]);
    const { cycle: updated, removedWithApplicants } = await setCycleDepartments(cycle.id, ["SRHD"], person.id);
    expect(updated.departments).toEqual(["SRHD"]);
    expect(removedWithApplicants).toEqual([]);
  });

  it("removes a department that has applicants, saving but reporting the impact", async () => {
    const { person, cycle } = await makeCycle(["SRHD", "MDIC"]);
    const applicant = await prisma.applicant.create({ data: { cycleId: cycle.id, firstName: "A", lastName: "A", email: "a@yale.edu", emailLower: "a@yale.edu" } });
    await prisma.application.create({ data: { cycleId: cycle.id, applicantId: applicant.id, answers: {}, applicantType: "NEW", departmentChoices: ["MDIC"] } });
    const { cycle: updated, removedWithApplicants } = await setCycleDepartments(cycle.id, ["SRHD"], person.id);
    expect(updated.departments).toEqual(["SRHD"]);
    expect(removedWithApplicants).toEqual([{ code: "MDIC", applicantCount: 1 }]);
  });

  it("trims and dedupes the input", async () => {
    const { person, cycle } = await makeCycle(["SRHD"]);
    const { cycle: updated } = await setCycleDepartments(cycle.id, [" SRHD ", "SRHD", "MDIC", ""], person.id);
    expect(updated.departments).toEqual(["SRHD", "MDIC"]);
  });

  it("rejects a missing cycle", async () => {
    const { person } = await seedTermAndPerson();
    await expect(setCycleDepartments("missing", ["SRHD"], person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("rejects an archived cycle", async () => {
    const { person, cycle } = await makeCycle(["SRHD"]);
    await prisma.recruitmentCycle.update({ where: { id: cycle.id }, data: { status: "ARCHIVED" } });
    await expect(setCycleDepartments(cycle.id, ["SRHD", "MDIC"], person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("records an audit entry with before and after departments", async () => {
    const { person, cycle } = await makeCycle(["SRHD"]);
    await setCycleDepartments(cycle.id, ["SRHD", "MDIC"], person.id);
    const audit = await prisma.auditLog.findFirst({ where: { entityId: cycle.id, action: "recruitment.cycle_set_departments" } });
    expect(audit).not.toBeNull();
    expect((audit!.before as { departments: string[] }).departments).toEqual(["SRHD"]);
    expect((audit!.after as { departments: string[] }).departments).toEqual(["SRHD", "MDIC"]);
  });

  it("does not add a supplement section on a minimal (non-templated) cycle", async () => {
    const { person, cycle } = await makeCycle([]);
    await setCycleDepartments(cycle.id, ["MDIC"], person.id);
    const section = await prisma.formSection.findFirst({ where: { cycleId: cycle.id, departmentCode: "MDIC" } });
    expect(section).toBeNull();
  });
});

describe("setRenewalOnlyDepartments", () => {
  async function makeCycle(departments: string[]) {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "VOLUNTEER", termId: term.id, title: "V", publicSlug: "v-renewal-only",
      departments, acceptsRenewals: true, createdById: person.id,
    });
    return { person, cycle };
  }

  it("saves the marked departments in the cycle's own order and audits it", async () => {
    const { person, cycle } = await makeCycle(["SRHD", "FOOD", "PHRM", "MDIC"]);
    const updated = await setRenewalOnlyDepartments(cycle.id, ["MDIC", "FOOD", " PHRM ", "FOOD"], person.id);
    expect(updated.renewalOnlyDepartments).toEqual(["FOOD", "PHRM", "MDIC"]);
    const audit = await prisma.auditLog.findFirst({ where: { action: "recruitment.cycle_set_renewal_only_departments", entityId: cycle.id } });
    expect(audit).not.toBeNull();
  });

  it("clears the list when nothing is checked", async () => {
    const { person, cycle } = await makeCycle(["SRHD", "MDIC"]);
    await setRenewalOnlyDepartments(cycle.id, ["MDIC"], person.id);
    const updated = await setRenewalOnlyDepartments(cycle.id, [], person.id);
    expect(updated.renewalOnlyDepartments).toEqual([]);
  });

  it("refuses a department that is not in the cycle", async () => {
    const { person, cycle } = await makeCycle(["SRHD"]);
    await expect(setRenewalOnlyDepartments(cycle.id, ["MDIC"], person.id)).rejects.toBeInstanceOf(CyclePublishError);
    const fresh = await prisma.recruitmentCycle.findUniqueOrThrow({ where: { id: cycle.id } });
    expect(fresh.renewalOnlyDepartments).toEqual([]);
  });

  it("refuses a closed cycle", async () => {
    const { person, cycle } = await makeCycle(["SRHD", "MDIC"]);
    await prisma.recruitmentCycle.update({ where: { id: cycle.id }, data: { status: "CLOSED" } });
    await expect(setRenewalOnlyDepartments(cycle.id, ["MDIC"], person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("saves which closed departments still take transfers", async () => {
    const { person, cycle } = await makeCycle(["SRHD", "FOOD", "MDIC"]);
    const updated = await setRenewalOnlyDepartments(cycle.id, ["FOOD", "MDIC"], person.id, ["MDIC"]);
    expect(updated.renewalOnlyDepartments).toEqual(["FOOD", "MDIC"]);
    expect(updated.transferOpenDepartments).toEqual(["MDIC"]);
  });

  it("refuses transfers-only for a department that is still open to everyone", async () => {
    const { person, cycle } = await makeCycle(["SRHD", "MDIC"]);
    await expect(setRenewalOnlyDepartments(cycle.id, [], person.id, ["MDIC"])).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("drops a department from the list when it is removed from the cycle", async () => {
    const { person, cycle } = await makeCycle(["SRHD", "FOOD", "MDIC"]);
    await setRenewalOnlyDepartments(cycle.id, ["FOOD", "MDIC"], person.id, ["MDIC"]);
    const { cycle: updated } = await setCycleDepartments(cycle.id, ["SRHD", "FOOD"], person.id);
    expect(updated.renewalOnlyDepartments).toEqual(["FOOD"]);
    expect(updated.transferOpenDepartments).toEqual([]);
  });
});

describe("setCycleDepartments supplement section sync", () => {
  async function makeTemplatedCycle(departments: string[]) {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle(
      {
        track: "VOLUNTEER", termId: term.id, title: "V",
        publicSlug: `v-sync-${departments.join("-").toLowerCase() || "none"}`,
        departments, acceptsRenewals: false, createdById: person.id,
      },
      true
    );
    return { person, cycle };
  }

  it("adds a supplement section with fields when a supplement department is added to a templated cycle", async () => {
    const { person, cycle } = await makeTemplatedCycle([]);
    await setCycleDepartments(cycle.id, ["MDIC"], person.id);
    const section = await prisma.formSection.findFirst({
      where: { cycleId: cycle.id, departmentCode: "MDIC" },
      include: { fields: true },
    });
    expect(section).not.toBeNull();
    expect(section!.fields.length).toBeGreaterThan(0);
  });

  it("removes a supplement section when its department is later removed with no applications", async () => {
    const { person, cycle } = await makeTemplatedCycle([]);
    await setCycleDepartments(cycle.id, ["MDIC"], person.id);
    await setCycleDepartments(cycle.id, [], person.id);
    const section = await prisma.formSection.findFirst({ where: { cycleId: cycle.id, departmentCode: "MDIC" } });
    expect(section).toBeNull();
  });

  it("preserves a supplement section when its department is removed but has an application", async () => {
    const { person, cycle } = await makeTemplatedCycle([]);
    await setCycleDepartments(cycle.id, ["MDIC"], person.id);
    const applicant = await prisma.applicant.create({
      data: { cycleId: cycle.id, firstName: "A", lastName: "A", email: "sync-a@yale.edu", emailLower: "sync-a@yale.edu" },
    });
    await prisma.application.create({
      data: { cycleId: cycle.id, applicantId: applicant.id, answers: {}, applicantType: "NEW", departmentChoices: ["MDIC"] },
    });
    await setCycleDepartments(cycle.id, [], person.id);
    const section = await prisma.formSection.findFirst({ where: { cycleId: cycle.id, departmentCode: "MDIC" } });
    expect(section).not.toBeNull();
  });

  it("does not add a section for a non-supplement department on a templated cycle", async () => {
    const { person, cycle } = await makeTemplatedCycle([]);
    await setCycleDepartments(cycle.id, ["BVHD"], person.id);
    const sections = await prisma.formSection.findMany({ where: { cycleId: cycle.id, departmentCode: { not: null } } });
    expect(sections).toEqual([]);
  });

  it("never deletes a hand-authored section whose departmentCode is not a real supplement department", async () => {
    const { person, cycle } = await makeTemplatedCycle(["BVHD"]);
    // BVHD is not in SUPPLEMENT_DEPARTMENTS.VOLUNTEER, so the admin authored this
    // section by hand (free-text departmentCode on the builder), not via the
    // template. Removing BVHD from the cycle's department list must not touch it.
    const handAuthored = await prisma.formSection.create({
      data: { cycleId: cycle.id, title: "BVHD Custom Section", order: 99, departmentCode: "BVHD", appliesTo: "NEW" },
    });
    await setCycleDepartments(cycle.id, [], person.id);
    const stillThere = await prisma.formSection.findUnique({ where: { id: handAuthored.id } });
    expect(stillThere).not.toBeNull();
  });

  it("re-adding a removed supplement department creates exactly one section with no unique-key error", async () => {
    const { person, cycle } = await makeTemplatedCycle([]);
    await setCycleDepartments(cycle.id, ["MDIC"], person.id);
    await setCycleDepartments(cycle.id, [], person.id);
    await setCycleDepartments(cycle.id, ["MDIC"], person.id);
    const sections = await prisma.formSection.findMany({ where: { cycleId: cycle.id, departmentCode: "MDIC" } });
    expect(sections.length).toBe(1);
  });
});

describe("setApplicationWindow", () => {
  async function draftCycle(slug: string) {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "VOLUNTEER", termId: term.id, title: "V", publicSlug: slug,
      departments: [], acceptsRenewals: false, createdById: person.id,
    });
    return { person, cycle };
  }

  it("sets the open and close dates on a draft cycle", async () => {
    const { person, cycle } = await draftCycle("win-draft");
    const opensAt = new Date("2026-07-01T13:00:00.000Z");
    const closesAt = new Date("2026-07-15T13:00:00.000Z");
    const updated = await setApplicationWindow(cycle.id, { opensAt, closesAt }, person.id);
    expect(updated.opensAt?.getTime()).toBe(opensAt.getTime());
    expect(updated.closesAt?.getTime()).toBe(closesAt.getTime());
  });

  it("sets the window on an open cycle and clears it back to null", async () => {
    const { person, cycle } = await draftCycle("win-open");
    await publishCycle(cycle.id, person.id);
    await setApplicationWindow(cycle.id, { opensAt: new Date("2026-07-01T13:00:00.000Z"), closesAt: new Date("2026-07-15T13:00:00.000Z") }, person.id);
    const cleared = await setApplicationWindow(cycle.id, { opensAt: null, closesAt: null }, person.id);
    expect(cleared.opensAt).toBeNull();
    expect(cleared.closesAt).toBeNull();
  });

  it("rejects an open date later than the close date", async () => {
    const { person, cycle } = await draftCycle("win-inverted");
    await expect(
      setApplicationWindow(cycle.id, { opensAt: new Date("2026-07-15T13:00:00.000Z"), closesAt: new Date("2026-07-01T13:00:00.000Z") }, person.id),
    ).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("rejects a missing cycle", async () => {
    const { person } = await seedTermAndPerson();
    await expect(setApplicationWindow("missing", { opensAt: null, closesAt: null }, person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("rejects setting a window on a closed cycle", async () => {
    const { person, cycle } = await draftCycle("win-closed");
    await publishCycle(cycle.id, person.id);
    await closeCycle(cycle.id, person.id);
    await expect(setApplicationWindow(cycle.id, { opensAt: null, closesAt: null }, person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("records an audit entry with the before and after window", async () => {
    const { person, cycle } = await draftCycle("win-audit");
    const closesAt = new Date("2026-07-15T13:00:00.000Z");
    await setApplicationWindow(cycle.id, { opensAt: null, closesAt }, person.id);
    const audit = await prisma.auditLog.findFirst({ where: { entityId: cycle.id, action: "recruitment.cycle_set_window" } });
    expect(audit).not.toBeNull();
    expect((audit!.after as { closesAt: string | null }).closesAt).toBe(closesAt.toISOString());
  });
});

describe("reopenCycle", () => {
  async function closedCycle(slug: string, overrides: { opensAt?: Date | null; closesAt?: Date | null } = {}) {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "DIRECTOR", termId: term.id, title: "R", publicSlug: slug,
      departments: [], acceptsRenewals: false, createdById: person.id,
    });
    await publishCycle(cycle.id, person.id);
    await closeCycle(cycle.id, person.id);
    if (Object.keys(overrides).length > 0) {
      await prisma.recruitmentCycle.update({ where: { id: cycle.id }, data: overrides });
    }
    return { person, cycle };
  }

  it("reopens a CLOSED cycle back to OPEN", async () => {
    const { person, cycle } = await closedCycle("reopen-basic");
    const reopened = await reopenCycle(cycle.id, person.id);
    expect(reopened.status).toBe("OPEN");
  });

  it("writes a recruitment.cycle_reopen audit entry", async () => {
    const { person, cycle } = await closedCycle("reopen-audit");
    await reopenCycle(cycle.id, person.id);
    const audit = await prisma.auditLog.findFirst({ where: { entityId: cycle.id, action: "recruitment.cycle_reopen" } });
    expect(audit).not.toBeNull();
  });

  it("records the cleared closesAt in the reopen audit before/after", async () => {
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const { person, cycle } = await closedCycle("reopen-audit-payload", { closesAt: past });
    await reopenCycle(cycle.id, person.id);
    const audit = await prisma.auditLog.findFirst({ where: { entityId: cycle.id, action: "recruitment.cycle_reopen" } });
    expect((audit!.before as { closesAt: string | null }).closesAt).toBe(past.toISOString());
    expect((audit!.after as { closesAt: string | null }).closesAt).toBeNull();
  });

  it("clears a closesAt that is already in the past on reopen", async () => {
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const { person, cycle } = await closedCycle("reopen-stale", { closesAt: past });
    const reopened = await reopenCycle(cycle.id, person.id);
    expect(reopened.status).toBe("OPEN");
    expect(reopened.closesAt).toBeNull();
  });

  it("leaves a future closesAt untouched on reopen", async () => {
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const { person, cycle } = await closedCycle("reopen-future", { closesAt: future });
    const reopened = await reopenCycle(cycle.id, person.id);
    expect(reopened.closesAt?.getTime()).toBe(future.getTime());
  });

  it("leaves opensAt untouched on reopen", async () => {
    const opens = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const { person, cycle } = await closedCycle("reopen-opens", { opensAt: opens });
    const reopened = await reopenCycle(cycle.id, person.id);
    expect(reopened.opensAt?.getTime()).toBe(opens.getTime());
  });

  it("rejects reopening a DRAFT cycle", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "DIRECTOR", termId: term.id, title: "D", publicSlug: "reopen-draft",
      departments: [], acceptsRenewals: false, createdById: person.id,
    });
    await expect(reopenCycle(cycle.id, person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("rejects reopening an OPEN cycle", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "DIRECTOR", termId: term.id, title: "O", publicSlug: "reopen-open",
      departments: [], acceptsRenewals: false, createdById: person.id,
    });
    await publishCycle(cycle.id, person.id);
    await expect(reopenCycle(cycle.id, person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("rejects reopening an ARCHIVED cycle (terminal state)", async () => {
    const { person, cycle } = await closedCycle("reopen-archived");
    await prisma.recruitmentCycle.update({ where: { id: cycle.id }, data: { status: "ARCHIVED" } });
    await expect(reopenCycle(cycle.id, person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("rejects a missing cycle", async () => {
    const { person } = await seedTermAndPerson();
    await expect(reopenCycle("missing", person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });
});

describe("archiveCycle", () => {
  async function closedCycle(slug: string) {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "DIRECTOR", termId: term.id, title: "A", publicSlug: slug,
      departments: [], acceptsRenewals: false, createdById: person.id,
    });
    await publishCycle(cycle.id, person.id);
    await closeCycle(cycle.id, person.id);
    return { person, cycle };
  }

  it("archives a CLOSED cycle", async () => {
    const { person, cycle } = await closedCycle("archive-basic");
    const archived = await archiveCycle(cycle.id, person.id);
    expect(archived.status).toBe("ARCHIVED");
  });

  it("writes a recruitment.cycle_archive audit entry", async () => {
    const { person, cycle } = await closedCycle("archive-audit");
    await archiveCycle(cycle.id, person.id);
    const audit = await prisma.auditLog.findFirst({ where: { entityId: cycle.id, action: "recruitment.cycle_archive" } });
    expect(audit).not.toBeNull();
  });

  it("drops the archived cycle out of listCycles", async () => {
    const { person, cycle } = await closedCycle("archive-listed");
    await archiveCycle(cycle.id, person.id);
    const all = await listCycles();
    expect(all.find((c) => c.id === cycle.id)).toBeUndefined();
  });

  it("rejects archiving a DRAFT cycle", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "DIRECTOR", termId: term.id, title: "D", publicSlug: "archive-draft",
      departments: [], acceptsRenewals: false, createdById: person.id,
    });
    await expect(archiveCycle(cycle.id, person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("rejects archiving an OPEN cycle", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({
      track: "DIRECTOR", termId: term.id, title: "O", publicSlug: "archive-open",
      departments: [], acceptsRenewals: false, createdById: person.id,
    });
    await publishCycle(cycle.id, person.id);
    await expect(archiveCycle(cycle.id, person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("rejects archiving an already-ARCHIVED cycle (terminal state)", async () => {
    const { person, cycle } = await closedCycle("archive-archived");
    await archiveCycle(cycle.id, person.id);
    await expect(archiveCycle(cycle.id, person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  it("rejects a missing cycle", async () => {
    const { person } = await seedTermAndPerson();
    await expect(archiveCycle("missing", person.id)).rejects.toBeInstanceOf(CyclePublishError);
  });

  /**
   * Audit 14 (archived-cycle-is-a-one-way-door): archiving does not merely hide a
   * cycle, it hard-blocks releaseDecisions, onboarding links and the waitlist
   * promote. Archiving with anyone still mid-pipeline stranded them permanently,
   * because there was no transition out of ARCHIVED at all.
   */
  describe("unarchiveCycle", () => {
    it("returns an ARCHIVED cycle to CLOSED, the state it was archived from", async () => {
      const { person, cycle } = await closedCycle("unarchive-basic");
      await archiveCycle(cycle.id, person.id);

      const restored = await unarchiveCycle(cycle.id, person.id);

      expect(restored.status).toBe("CLOSED");
      // Back in the active list, and archivable again once the stragglers are done.
      expect((await listCycles()).find((c) => c.id === cycle.id)).toBeDefined();
      expect((await listArchivedCycles()).find((c) => c.id === cycle.id)).toBeUndefined();
      expect((await archiveCycle(cycle.id, person.id)).status).toBe("ARCHIVED");
    });

    it("writes a recruitment.cycle_unarchive audit entry", async () => {
      const { person, cycle } = await closedCycle("unarchive-audit");
      await archiveCycle(cycle.id, person.id);
      await unarchiveCycle(cycle.id, person.id);
      const audit = await prisma.auditLog.findFirst({ where: { entityId: cycle.id, action: "recruitment.cycle_unarchive" } });
      expect(audit).not.toBeNull();
    });

    it("rejects un-archiving a cycle that is not ARCHIVED", async () => {
      const { person, cycle } = await closedCycle("unarchive-closed");
      await expect(unarchiveCycle(cycle.id, person.id)).rejects.toBeInstanceOf(CyclePublishError);
    });

    it("rejects a missing cycle", async () => {
      const { person } = await seedTermAndPerson();
      await expect(unarchiveCycle("missing", person.id)).rejects.toBeInstanceOf(CyclePublishError);
    });
  });
});

describe("createCycle seedDefaultForm", () => {
  it("default (no flag) keeps only the minimal identity fields plus the standard language question", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({ track: "VOLUNTEER", termId: term.id, title: "V", publicSlug: "v-min", departments: ["MDIC"], acceptsRenewals: false, createdById: person.id });
    const keys = (await prisma.formField.findMany({ where: { cycleId: cycle.id } })).map((f) => f.key).sort();
    expect(keys).toEqual(["email", "first_name", "languages_spoken", "last_name"]);
  });

  it("with the flag materializes the full track template + quiz + dept supplement", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({ track: "VOLUNTEER", termId: term.id, title: "V", publicSlug: "v-tmpl", departments: ["MDIC"], acceptsRenewals: false, createdById: person.id }, true);
    const sections = await prisma.formSection.findMany({ where: { cycleId: cycle.id }, include: { fields: true } });
    const keys = sections.flatMap((s) => s.fields.map((f) => f.key));
    expect(keys).toEqual(expect.arrayContaining(["first_name", "last_name", "email", "spanish_proficiency", "volunteer_agreement"]));
    expect(sections.some((s) => s.purpose === "QUIZ")).toBe(true);
    expect(sections.some((s) => s.departmentCode === "MDIC")).toBe(true);
    expect(sections.filter((s) => s.fields.some((f) => f.type === "DEPARTMENT_CHOICE"))).toHaveLength(1);
  });

  it("publishes a flag-seeded default cycle with no manual edits", async () => {
    const { person, term } = await seedTermAndPerson();
    const cycle = await createCycle({ track: "VOLUNTEER", termId: term.id, title: "V", publicSlug: "v-pub", departments: ["MDIC"], acceptsRenewals: false, createdById: person.id }, true);
    expect((await publishCycle(cycle.id, person.id)).status).toBe("OPEN");
  });
});
