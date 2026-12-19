"use server";
import { redirect } from "next/navigation";
import { requirePermission } from "@/platform/auth/session";
import { captureEvent } from "@/platform/posthog/capture";
import { termGroup, termGroupForCycle } from "@/platform/posthog/groups";
import { parseZonedInput } from "@/platform/dates";
import { getDisplayTimeZone } from "@/platform/dates/resolve";
import { isUniqueConstraintError, prisma } from "@/platform/db";
import { runAction } from "@/platform/actions";
import {
  createCycle, publishCycle, closeCycle, reopenCycle, archiveCycle, unarchiveCycle, setAcceptsRenewals,
  setApplicationWindow, setCycleDepartments, setRenewalOnlyDepartments, CyclePublishError,
} from "@/modules/recruitment/services/cycles";
import { setTrainingCycle, updateQuizSettings, TrainingStateError } from "@/modules/recruitment/services/training";
import { RecruitmentAuthError } from "@/modules/recruitment/services/review";
import { isReservedSlug } from "@/modules/recruitment/services/portal-routing";
import { createTestCycle, deleteTestCycle, resyncTestCycle, TestCycleError } from "@/modules/recruitment/services/test-cycles";
import { addSampleApplicants, setTestPreviewEmail, SampleApplicantsError } from "@/modules/recruitment/services/sample-applicants";

function slugify(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export async function createCycleAction(formData: FormData) {
  const person = await requirePermission("recruitment.manage_cycles");
  const title = String(formData.get("title") ?? "").trim();
  const track = String(formData.get("track") ?? "VOLUNTEER") as "VOLUNTEER" | "DIRECTOR";
  const termId = String(formData.get("termId") ?? "");
  // The Departments field is a multi-select that submits one value per chosen
  // department (mirrors setCycleDepartmentsAction); read them all back.
  const departments = formData.getAll("departments").map(String).map((d) => d.trim()).filter(Boolean);
  const slug = slugify(String(formData.get("publicSlug") || title));
  // Default on (the New-cycle form ships the checkbox checked); unchecked seeds the
  // minimal name+email form so an admin can build from scratch.
  const seedDefaultForm = formData.get("seedDefaultForm") === "on";
  if (!title || !slug) {
    redirect(`/recruitment/cycles/new?error=${encodeURIComponent("Title is required.")}`);
  }
  if (isReservedSlug(slug)) {
    redirect(`/recruitment/cycles/new?error=${encodeURIComponent(`"${slug}" is a reserved word. Choose a different public link.`)}`);
  }
  let cycle;
  try {
    cycle = await createCycle({ track, termId, title, publicSlug: slug, departments, acceptsRenewals: false, createdById: person.personId }, seedDefaultForm);
    await captureEvent({
      distinctId: person.personId,
      event: "recruitment_cycle_created",
      properties: { track, term_id: termId, department_count: departments.length },
      groups: termGroup(termId),
    });
  } catch (err) {
    // publicSlug is unique. A colliding slug throws P2002; surface the same
    // friendly reserved-word flow instead of the generic error page (audit3 L2).
    // Only claim a slug collision when the failing constraint is actually
    // publicSlug -- any other unique violation (e.g. a duplicate template field
    // key) must not be mislabeled as "public link already taken".
    if (isUniqueConstraintError(err)) {
      const target = String(err.meta?.target ?? "");
      if (!target || target.includes("publicSlug")) {
        redirect(`/recruitment/cycles/new?error=${encodeURIComponent(`"${slug}" is already taken as a public link. Choose a different one.`)}`);
      }
      redirect(`/recruitment/cycles/new?error=${encodeURIComponent("Could not create the cycle. Please review the departments and try again.")}`);
    }
    throw err;
  }
  redirect(`/recruitment/cycles/${cycle.id}/builder`);
}

export async function publishCycleAction(cycleId: string) {
  const person = await requirePermission("recruitment.manage_cycles");
  await runAction({
    work: () => publishCycle(cycleId, person.personId),
    domainErrors: [CyclePublishError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
  });
  await captureEvent({ distinctId: person.personId, event: "recruitment_cycle_published", properties: { cycle_id: cycleId }, groups: await termGroupForCycle(cycleId) });
}

export async function closeCycleAction(cycleId: string) {
  const person = await requirePermission("recruitment.manage_cycles");
  await runAction({
    work: () => closeCycle(cycleId, person.personId),
    domainErrors: [CyclePublishError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
  });
  await captureEvent({ distinctId: person.personId, event: "recruitment_cycle_closed", properties: { cycle_id: cycleId }, groups: await termGroupForCycle(cycleId) });
}

export async function reopenCycleAction(cycleId: string) {
  const person = await requirePermission("recruitment.manage_cycles");
  await runAction({
    work: () => reopenCycle(cycleId, person.personId),
    domainErrors: [CyclePublishError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
  });
}

export async function archiveCycleAction(cycleId: string) {
  const person = await requirePermission("recruitment.manage_cycles");
  await runAction({
    work: () => archiveCycle(cycleId, person.personId),
    domainErrors: [CyclePublishError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
  });
}

/** The reverse of archiveCycleAction, so an SRR who archived a cycle with someone
 *  still mid-pipeline can get back to the actions archiving blocks (release,
 *  onboarding links, waitlist promote) instead of stranding that applicant
 *  (audit 14, archived-cycle-is-a-one-way-door). */
export async function unarchiveCycleAction(cycleId: string) {
  const person = await requirePermission("recruitment.manage_cycles");
  await runAction({
    work: () => unarchiveCycle(cycleId, person.personId),
    domainErrors: [CyclePublishError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
  });
}

export async function toggleRenewalsAction(cycleId: string, value: boolean) {
  const person = await requirePermission("recruitment.manage_cycles");
  await runAction({
    work: () => setAcceptsRenewals(cycleId, value, person.personId),
    domainErrors: [CyclePublishError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
  });
}

export async function setCycleDepartmentsAction(cycleId: string, formData: FormData) {
  const person = await requirePermission("recruitment.manage_cycles");
  const departments = formData.getAll("departments").map(String).map((d) => d.trim()).filter(Boolean);
  let warn = "";
  try {
    const { removedWithApplicants } = await setCycleDepartments(cycleId, departments, person.personId);
    if (removedWithApplicants.length > 0) {
      warn = removedWithApplicants.map((r) => `${r.code} (${r.applicantCount})`).join(", ");
    }
  } catch (err) {
    if (err instanceof CyclePublishError) {
      redirect(`/recruitment/cycles/${cycleId}?error=${encodeURIComponent(err.message)}`);
    }
    throw err;
  }
  redirect(`/recruitment/cycles/${cycleId}?${warn ? `deptwarn=${encodeURIComponent(warn)}` : "deptsaved=1"}`);
}

export async function setRenewalOnlyDepartmentsAction(cycleId: string, formData: FormData) {
  const person = await requirePermission("recruitment.manage_cycles");
  // One select per department: "open", "transfers" (renewals and transfers, no
  // brand-new applicants) or "renewals" (renewals only).
  const codes: string[] = [];
  const transferCodes: string[] = [];
  for (const [key, raw] of formData.entries()) {
    if (!key.startsWith("mode_")) continue;
    const code = key.slice("mode_".length).trim();
    const mode = String(raw);
    if (!code) continue;
    if (mode === "renewals" || mode === "transfers") codes.push(code);
    if (mode === "transfers") transferCodes.push(code);
  }
  await runAction({
    work: () => setRenewalOnlyDepartments(cycleId, codes, person.personId, transferCodes),
    domainErrors: [CyclePublishError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
  });
}

export async function setApplicationWindowAction(cycleId: string, formData: FormData) {
  const person = await requirePermission("recruitment.manage_cycles");
  const rawOpens = String(formData.get("opensAt") ?? "").trim();
  const rawCloses = String(formData.get("closesAt") ?? "").trim();
  const zone = await getDisplayTimeZone();
  const opensAt = rawOpens ? parseZonedInput(rawOpens, zone) : null;
  const closesAt = rawCloses ? parseZonedInput(rawCloses, zone) : null;
  if ((rawOpens && !opensAt) || (rawCloses && !closesAt)) {
    redirect(`/recruitment/cycles/${cycleId}?error=${encodeURIComponent("Enter valid dates for the application window.")}`);
  }
  try {
    await setApplicationWindow(cycleId, { opensAt, closesAt }, person.personId);
  } catch (err) {
    if (err instanceof CyclePublishError) {
      redirect(`/recruitment/cycles/${cycleId}?error=${encodeURIComponent(err.message)}`);
    }
    throw err;
  }
  redirect(`/recruitment/cycles/${cycleId}?windowsaved=1`);
}

export async function setTrainingCycleAction(cycleId: string, value: boolean) {
  const person = await requirePermission("recruitment.manage_cycles");
  await runAction({
    work: () => setTrainingCycle(cycleId, value, person.personId),
    domainErrors: [TrainingStateError, RecruitmentAuthError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
  });
}

export async function updateQuizSettingsAction(cycleId: string, formData: FormData) {
  const person = await requirePermission("recruitment.manage_cycles");
  // The quiz fields left this form with the quiz (retired 2026-09-19); absent
  // means "leave the stored value", which nothing reads any more.
  const quizPassPercent = formData.has("quizPassPercent") ? Number(formData.get("quizPassPercent")) : undefined;
  const quizMaxAttempts = formData.has("quizMaxAttempts") ? Number(formData.get("quizMaxAttempts")) : undefined;
  const rawDate = (formData.get("inPersonTrainingDate") as string | null) ?? "";
  // Anchor at noon UTC so the calendar day is timezone-stable (matches clinicDates).
  const inPersonTrainingDate = rawDate ? new Date(`${rawDate}T12:00:00Z`) : null;
  const rawLocation = ((formData.get("trainingLocation") as string | null) ?? "").trim();
  const trainingLocation = rawLocation || null;
  await runAction({
    work: () => updateQuizSettings(cycleId, { quizPassPercent, quizMaxAttempts, inPersonTrainingDate, trainingLocation }, person.personId),
    domainErrors: [TrainingStateError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
  });
}

/** Copy a cycle into a throwaway test run and open the copy. See
 *  services/test-cycles.ts for what is copied and what a test run cannot touch. */
export async function createTestCycleAction(sourceCycleId: string) {
  const person = await requirePermission("recruitment.manage_cycles");
  let copyId: string;
  try {
    const copy = await createTestCycle(sourceCycleId, person.personId);
    copyId = copy.id;
  } catch (err) {
    if (err instanceof TestCycleError) {
      redirect(`/recruitment/cycles/${sourceCycleId}?error=${encodeURIComponent(err.message)}`);
    }
    throw err;
  }
  await captureEvent({
    distinctId: person.personId,
    event: "recruitment_test_cycle_created",
    properties: { source_cycle_id: sourceCycleId, cycle_id: copyId },
    groups: await termGroupForCycle(copyId),
  });
  redirect(`/recruitment/cycles/${copyId}?testcreated=1`);
}

/** Delete a test run and everything made in it. Refuses a real cycle. */
export async function deleteTestCycleAction(cycleId: string) {
  const person = await requirePermission("recruitment.manage_cycles");
  let sourceCycleId: string | null = null;
  try {
    ({ sourceCycleId } = await deleteTestCycle(cycleId, person.personId));
  } catch (err) {
    if (err instanceof TestCycleError) {
      redirect(`/recruitment/cycles/${cycleId}?error=${encodeURIComponent(err.message)}`);
    }
    throw err;
  }
  // Back to the cycle it was a copy of, when that still exists; else the list.
  const source = sourceCycleId
    ? await prisma.recruitmentCycle.findUnique({ where: { id: sourceCycleId }, select: { id: true } })
    : null;
  redirect(source ? `/recruitment/cycles/${source.id}?testdeleted=1` : "/recruitment?testdeleted=1");
}

/** "Update from the real cycle": re-run the sync an edit to the real cycle
 *  runs automatically, for when that one did not land. */
export async function resyncTestCycleAction(cycleId: string) {
  const person = await requirePermission("recruitment.manage_cycles");
  await runAction({
    work: () => resyncTestCycle(cycleId, person.personId),
    domainErrors: [TestCycleError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
    successRedirect: `/recruitment/cycles/${cycleId}?testresynced=1`,
  });
}

/** "Add 20 sample applicants": saves the inbox their emails go to (blank keeps
 *  them in the email log only), then fills the test run. The inbox is saved
 *  first so the 20 confirmation emails already go to it. */
export async function addSampleApplicantsAction(cycleId: string, formData: FormData) {
  const person = await requirePermission("recruitment.manage_cycles");
  const previewEmail = (formData.get("previewEmail") as string | null) ?? "";
  await runAction({
    work: async () => {
      await setTestPreviewEmail(cycleId, previewEmail, person.personId);
      await addSampleApplicants(cycleId, person.personId);
    },
    domainErrors: [SampleApplicantsError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
    successRedirect: `/recruitment/cycles/${cycleId}?testsamples=${previewEmail.trim() ? "inbox" : "log"}`,
  });
}

/** Change where a test run's sample applicants' emails go, after they exist. */
export async function setTestPreviewEmailAction(cycleId: string, formData: FormData) {
  const person = await requirePermission("recruitment.manage_cycles");
  const previewEmail = (formData.get("previewEmail") as string | null) ?? "";
  await runAction({
    work: () => setTestPreviewEmail(cycleId, previewEmail, person.personId),
    domainErrors: [SampleApplicantsError],
    errorRedirect: (m) => `/recruitment/cycles/${cycleId}?error=${encodeURIComponent(m)}`,
    revalidate: `/recruitment/cycles/${cycleId}`,
    successRedirect: `/recruitment/cycles/${cycleId}?testpreview=1`,
  });
}
