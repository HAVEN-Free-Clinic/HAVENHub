"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requirePersonSession, requirePermission } from "@/platform/auth/session";
import { prisma } from "@/platform/db";
import { captureEvent, GROUP_DEPARTMENT } from "@/platform/posthog/capture";
import { termGroupForCycle } from "@/platform/posthog/groups";
import { RecruitmentAuthError, AcceptanceError, revokeAcceptance, canViewerOpenApplication, recordApplicationView } from "@/modules/recruitment/services/review";
import { createInterview, InterviewError } from "@/modules/recruitment/services/interviews";
import { decideWithoutInterview } from "@/modules/recruitment/services/interview-decisions";
import { submitCommitteeScore, CommitteeScoreError } from "@/modules/recruitment/services/committee-scoring";
import { routeApplication, decideRoutedApplication, returnToRouting, reopenDecision, applyTierRejects, applyBulkWaitlists, applyBulkReopens, RoutingError, type BatchResult } from "@/modules/recruitment/services/routing";
import { loadReviewApplication, type ReviewApplicationView } from "@/modules/recruitment/services/speed-score";
import {
  loadScoringPanel,
  setCycleScoring,
  ScoreAssignmentError,
  type ScoringPanel,
} from "@/modules/recruitment/services/score-assignment";
import { reopenWithdrawnApplication, WithdrawError } from "@/modules/recruitment/services/withdraw";
import {
  clearApplicantAbsenceExcuse,
  recordApplicantAbsenceExcuse,
  TrainingStateError,
} from "@/modules/recruitment/services/training";
import { recordApplicationLanguageAssessment } from "@/platform/languages";
import { LanguageValidationError } from "@/platform/languages/catalog";
import { normalizeScore } from "@/platform/languages/spanish-assessments";
import {
  DualAppointmentError,
  approveDualAppointment,
  cancelDualAppointment,
  declineDualAppointment,
  requestDualAppointment,
} from "@/modules/recruitment/services/dual-appointments";
import { excuseInfoSession, clearInfoSessionExcuse } from "@/modules/recruitment/services/info-session-flags";
import { DirectorOfferError, offerDirectorDepartment, revokeDirectorDepartmentOffer } from "@/modules/recruitment/services/director-offers";

// Each form on the applicant page carries its own error param so a failure renders
// in the card that produced it. A single shared `error` used to dump routing and
// scoring failures into the Department decision card, far from the button clicked.
function bounce(cycleId: string, applicationId: string, opts?: { error?: string; routeError?: string; scoreError?: string; excuseError?: string; saved?: string }) {
  const base = `/recruitment/cycles/${cycleId}/applicants/${applicationId}`;
  if (opts?.error) return `${base}?error=${encodeURIComponent(opts.error)}`;
  if (opts?.routeError) return `${base}?routeError=${encodeURIComponent(opts.routeError)}`;
  if (opts?.scoreError) return `${base}?scoreError=${encodeURIComponent(opts.scoreError)}`;
  if (opts?.excuseError) return `${base}?excuseError=${encodeURIComponent(opts.excuseError)}`;
  if (opts?.saved) return `${base}?saved=${encodeURIComponent(opts.saved)}`;
  return base;
}

export async function committeeScoreAction(cycleId: string, applicationId: string, formData: FormData) {
  const person = await requirePersonSession();
  const score = Number(formData.get("score"));
  const comments = String(formData.get("comments") ?? "").trim() || null;
  if (!Number.isInteger(score) || score < 1 || score > 5) {
    redirect(bounce(cycleId, applicationId, { scoreError: "Score must be 1 to 5." }));
  }
  try {
    await submitCommitteeScore(applicationId, person.personId, score, comments);
    await captureEvent({
      distinctId: person.personId,
      event: "application_committee_score_submitted",
      properties: { cycle_id: cycleId, application_id: applicationId, score },
      groups: await termGroupForCycle(cycleId),
    });
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof CommitteeScoreError) redirect(bounce(cycleId, applicationId, { scoreError: err.message }));
    throw err;
  }
  revalidatePath(bounce(cycleId, applicationId));
}

/**
 * Record the interpreting department's verdict on one language for this
 * application, from the form on LanguageAssessmentCard -- labeled "Assess
 * anyway" when the on-file verdict came from elsewhere, "Re-record" when it
 * already belongs to this application.
 *
 * Gated on volunteers.verify_spanish rather than requirePersonSession: this is
 * the same permission the review queue at /volunteers/spanish-review checks,
 * and a reviewer without it should land on /no-access, not a silent no-op.
 *
 * ADVISORY ONLY -- see LanguageAssessmentCard. This action does not touch the
 * application's decision, routing, or acceptance state in any way.
 */
export async function assessApplicantLanguageAction(cycleId: string, applicationId: string, formData: FormData) {
  const actor = await requirePermission("volunteers.verify_spanish");
  const language = String(formData.get("language") ?? "");
  const verified = formData.get("verified") === "true";
  const score = normalizeScore(formData.get("score"));
  try {
    await recordApplicationLanguageAssessment(actor.personId, { applicationId, language, verified, score });
  } catch (err) {
    if (err instanceof LanguageValidationError) redirect(bounce(cycleId, applicationId, { error: err.message }));
    throw err;
  }
  revalidatePath(bounce(cycleId, applicationId));
}

export async function routeAction(cycleId: string, applicationId: string, formData: FormData) {
  const person = await requirePersonSession();
  const departmentCode = String(formData.get("departmentCode") ?? "").trim();
  try {
    await routeApplication(applicationId, departmentCode, person.personId);
    await captureEvent({
      distinctId: person.personId,
      event: "application_routed",
      properties: { cycle_id: cycleId, application_id: applicationId, department_code: departmentCode },
      groups: await termGroupForCycle(cycleId, { [GROUP_DEPARTMENT]: departmentCode }),
    });
  } catch (err) {
    // AcceptanceError is expected here: re-routing away from a department whose
    // acceptance was already emailed (or has an onboarding contract) is blocked by
    // routeApplication. Surface it as an inline error like its sibling guards
    // instead of letting it escape as an uncaught server-action error, which
    // Next renders as a blank "Server Components render" crash.
    if (err instanceof RecruitmentAuthError || err instanceof RoutingError || err instanceof AcceptanceError) {
      redirect(bounce(cycleId, applicationId, { routeError: err.message }));
    }
    throw err;
  }
  revalidatePath(bounce(cycleId, applicationId));
}

export async function decideRoutedAction(cycleId: string, applicationId: string, formData: FormData) {
  const person = await requirePersonSession();
  const outcome = String(formData.get("outcome") ?? "");
  const notes = String(formData.get("notes") ?? "").trim() || null;
  // RETURN is not a decision: it hands the applicant back to the recruitment
  // lead with the application still PENDING. It shares this action because it
  // shares the form (one outcome picker, one notes box), but it routes to a
  // different service function.
  if (!["ACCEPT", "REJECT", "WAITLIST", "RETURN"].includes(outcome)) {
    redirect(bounce(cycleId, applicationId, { error: "Invalid outcome." }));
  }
  // Set only when the actor can no longer open the application they just acted on
  // -- see below. Resolved inside the try but acted on after it, so redirect()'s
  // NEXT_REDIRECT throw is never swallowed by the catch.
  let outOfView = false;
  // Set when a REJECT fell through to a dual-role department instead of standing
  // (planDualFallback in services/routing.ts).
  let passedToDual = false;
  try {
    if (outcome === "RETURN") {
      const updated = await returnToRouting(applicationId, person.personId, notes);
      // Returning clears routedDepartmentCode, and on a volunteer cycle that field
      // IS a scope-director's access to the application (canViewApplication, and
      // listApplicantsForReview which mirrors it). So the director succeeds and, in
      // the same instant, loses the page: bouncing them back to the detail page hit
      // its notFound(), and their confirmation was a 404. The recruitment lead sees
      // every application and stays put -- re-routing is their next move and the
      // Routing card is right there.
      outOfView = !(await canViewerOpenApplication(
        // returnToRouting refuses any cycle that is not VOLUNTEER, so a returned
        // application's track is known without re-reading the cycle.
        { ...updated, cycle: { track: "VOLUNTEER" } },
        person.personId,
      ));
    } else {
      const updated = await decideRoutedApplication(applicationId, outcome as "ACCEPT" | "REJECT" | "WAITLIST", person.personId, notes);
      // decideRoutedApplication only leaves a REJECT undecided when it fell
      // through. That re-routes the application, so the director can lose the page
      // exactly as on a return.
      if (outcome === "REJECT" && updated.decision === "PENDING") {
        passedToDual = true;
        outOfView = !(await canViewerOpenApplication({ ...updated, cycle: { track: "VOLUNTEER" } }, person.personId));
      }
    }
    await captureEvent({
      distinctId: person.personId,
      event: outcome === "RETURN" ? "application_returned_to_routing" : "application_decided",
      properties: { cycle_id: cycleId, application_id: applicationId, outcome, dual_fallback: passedToDual },
      groups: await termGroupForCycle(cycleId),
    });
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof RoutingError || err instanceof AcceptanceError) {
      redirect(bounce(cycleId, applicationId, { error: (err as Error).message }));
    }
    throw err;
  }
  // Neither a return nor a fallback is "Decision recorded.": both leave the
  // application PENDING. Both landing pages resolve saved=returned and
  // saved=dual_fallback to wording that says so (platform/ui/toast/flash.ts).
  const saved = outcome === "RETURN" ? "returned" : passedToDual ? "dual_fallback" : "decision";
  if (outOfView) {
    redirect(`/recruitment/cycles/${cycleId}/applicants?saved=${saved}`);
  }
  redirect(bounce(cycleId, applicationId, { saved }));
}

export async function scheduleInterviewAction(cycleId: string, applicationId: string, formData: FormData) {
  const person = await requirePersonSession();
  const departmentCode = String(formData.get("departmentCode") ?? "").trim();
  try {
    const iv = await createInterview(applicationId, departmentCode, person.personId);
    await captureEvent({
      distinctId: person.personId,
      event: "interview_scheduled",
      properties: { cycle_id: cycleId, application_id: applicationId, department_code: departmentCode, interview_id: iv.id },
      groups: await termGroupForCycle(cycleId, { [GROUP_DEPARTMENT]: departmentCode }),
    });
    redirect(`/recruitment/interviews/${iv.id}`);
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof InterviewError) {
      redirect(`/recruitment/cycles/${cycleId}/applicants/${applicationId}?error=${encodeURIComponent(err.message)}`);
    }
    throw err;
  }
}

/** Director cycles: record a department's outcome without extending an
 *  interview. The service creates or reuses that department's Interview row
 *  (never scheduled, never invited) and decides it like any other interview. */
export async function decideWithoutInterviewAction(cycleId: string, applicationId: string, formData: FormData) {
  const person = await requirePersonSession();
  const departmentCode = String(formData.get("departmentCode") ?? "").trim();
  const outcome = String(formData.get("outcome") ?? "");
  const notes = String(formData.get("notes") ?? "").trim() || null;
  if (outcome !== "ACCEPT" && outcome !== "REJECT" && outcome !== "WAITLIST") {
    redirect(bounce(cycleId, applicationId, { error: "Invalid outcome." }));
  }
  try {
    const iv = await decideWithoutInterview(applicationId, departmentCode, outcome, person.personId, notes);
    await captureEvent({
      distinctId: person.personId,
      event: "application_decided",
      properties: { cycle_id: cycleId, application_id: applicationId, outcome, department_code: departmentCode, interview_id: iv.id, without_interview: true },
      groups: await termGroupForCycle(cycleId, { [GROUP_DEPARTMENT]: departmentCode }),
    });
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof InterviewError || err instanceof AcceptanceError) {
      redirect(bounce(cycleId, applicationId, { error: err.message }));
    }
    throw err;
  }
  redirect(bounce(cycleId, applicationId, { saved: "decision" }));
}

/** Score an application and return a result object (no redirect): the speed-score
 *  modal stays open and advances client-side. Reuses the same validated,
 *  self-score-blocking, audited upsert as the detail-page form. */
export async function speedScoreAction(
  applicationId: string,
  score: number,
  comments: string | null,
): Promise<{ error?: string }> {
  const person = await requirePersonSession();
  if (!Number.isInteger(score) || score < 1 || score > 5) {
    return { error: "Score must be a whole number from 1 to 5." };
  }
  try {
    await submitCommitteeScore(applicationId, person.personId, score, comments && comments.trim() ? comments.trim() : null);
    return {};
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof CommitteeScoreError) return { error: err.message };
    throw err;
  }
}

/** Everything the scoring-assignment panel renders. review_all only, enforced in
 *  the service. */
export async function loadScoringPanelAction(
  cycleId: string,
): Promise<{ panel: ScoringPanel } | { error: string }> {
  const person = await requirePersonSession();
  try {
    return { panel: await loadScoringPanel(cycleId, person.personId) };
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof ScoreAssignmentError) return { error: err.message };
    throw err;
  }
}

/** Save who is scoring this cycle and how many reads each application needs,
 *  then divide the roster to match. Idempotent: pressing it again tops up what
 *  is short without disturbing what is settled.
 *
 *  Revalidates, unlike speedScoreAction: this changes whose queue holds what, so
 *  the roster behind the modal is stale the moment it returns. */
export async function setCycleScoringAction(
  cycleId: string,
  input: { scorerIds: string[]; target: number },
): Promise<{ added: number; removed: number; error?: string }> {
  const person = await requirePersonSession();
  try {
    const result = await setCycleScoring(cycleId, input, person.personId);
    revalidatePath(`/recruitment/cycles/${cycleId}/applicants`);
    return result;
  } catch (err) {
    // Counts alongside the message so this fits the { error?: string } shape
    // runAction requires, which is what turns a REJECTED action into a visible
    // banner rather than a silently-cleared spinner.
    if (err instanceof RecruitmentAuthError || err instanceof ScoreAssignmentError) {
      return { added: 0, removed: 0, error: err.message };
    }
    throw err;
  }
}

/** Load one applicant's condensed view model for the speed-score modal. */
export async function loadReviewApplicationAction(
  applicationId: string,
): Promise<{ view: ReviewApplicationView } | { error: string }> {
  const person = await requirePersonSession();
  const result = await loadReviewApplication(applicationId, person.personId, { forCommitteeScoring: true });
  // Speed scoring shows this applicant's answers, so it is a view of the record
  // like opening the detail page. Logged only when the load succeeded, i.e. the
  // access check inside loadReviewApplication passed; a refusal returns an error.
  if ("view" in result) await recordApplicationView(person.personId, applicationId);
  return result;
}

export async function reopenDecisionAction(cycleId: string, applicationId: string) {
  const person = await requirePersonSession();
  try {
    await reopenDecision(applicationId, person.personId);
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof RoutingError || err instanceof AcceptanceError) {
      redirect(bounce(cycleId, applicationId, { error: (err as Error).message }));
    }
    throw err;
  }
  redirect(bounce(cycleId, applicationId, { saved: "reopened" }));
}

/** Undo an applicant's self-withdrawal. Gated on recruitment.manage_cycles in
 *  the service, so a reviewer without it gets the refusal message, not a crash. */
export async function reopenWithdrawnAction(cycleId: string, applicationId: string) {
  const person = await requirePersonSession();
  try {
    await reopenWithdrawnApplication(applicationId, person.personId);
    // The inverse of application_withdrawn. Without it a reversed withdrawal still
    // counts as a permanent one in every trend, overstating the withdrawal rate.
    await captureEvent({
      distinctId: person.personId,
      event: "application_withdrawal_reopened",
      properties: { cycle_id: cycleId, application_id: applicationId },
      groups: await termGroupForCycle(cycleId),
    });
  } catch (err) {
    if (err instanceof WithdrawError) {
      redirect(bounce(cycleId, applicationId, { error: err.message }));
    }
    throw err;
  }
  redirect(bounce(cycleId, applicationId, { saved: "reopened" }));
}

// Rescind a notified acceptance from the applicant detail page. A routed decision
// taken without an interview has no interview screen, so before this existed the
// "rescind the acceptance first" guards pointed at a control the reviewer could not
// reach from anywhere in the app. revokeAcceptance self-authorizes: only review_all
// may delete an emailed acceptance, and an existing onboarding contract blocks it
// outright (deleting would cascade away signatures, DOB, and the HIPAA cert).
export async function rescindAcceptanceAction(cycleId: string, applicationId: string, acceptanceId: string) {
  const person = await requirePersonSession();
  try {
    await revokeAcceptance(acceptanceId, person.personId);
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof AcceptanceError) {
      redirect(bounce(cycleId, applicationId, { error: (err as Error).message }));
    }
    throw err;
  }
  redirect(bounce(cycleId, applicationId, { saved: "rescind" }));
}

/**
 * Write down a training absence this applicant excused by email.
 *
 * Lives here rather than only on the training roster because that roster lists
 * active memberships, and the people sending these emails have usually not been
 * promoted yet -- some have no hub account at all. The service resolves them to a
 * Person when it can and falls back to their email when it cannot.
 */
export async function excuseApplicantAbsenceAction(
  cycleId: string,
  applicationId: string,
  applicantId: string,
  formData: FormData,
) {
  const person = await requirePersonSession();
  try {
    await recordApplicantAbsenceExcuse(cycleId, applicantId, String(formData.get("reason") ?? ""), person.personId);
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof TrainingStateError) {
      redirect(bounce(cycleId, applicationId, { excuseError: (err as Error).message }));
    }
    throw err;
  }
  redirect(bounce(cycleId, applicationId, { saved: "excused" }));
}

export async function clearApplicantExcuseAction(cycleId: string, applicationId: string, applicantId: string) {
  const person = await requirePersonSession();
  try {
    await clearApplicantAbsenceExcuse(cycleId, applicantId, person.personId);
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof TrainingStateError) {
      redirect(bounce(cycleId, applicationId, { excuseError: (err as Error).message }));
    }
    throw err;
  }
  redirect(bounce(cycleId, applicationId, { saved: "excuse-cleared" }));
}

/**
 * The Dual appointment card on the applicant page: a director's request, or a
 * recruitment manager's add, approval, decline, or cancel. Every rule is in
 * services/dual-appointments.ts; a refusal lands in the page's error toast.
 */
export async function requestDualAppointmentFromApplicantAction(cycleId: string, applicationId: string, formData: FormData) {
  const person = await requirePersonSession();
  let saved: "dual_requested" | "dual_approved";
  try {
    const result = await requestDualAppointment(person.personId, {
      applicationId,
      cycleId,
      // Named apart from the Routing card's own departmentCode field, which
      // shares this page. See the comment beside the select.
      departmentCode: String(formData.get("dualDepartmentCode") ?? ""),
      reason: String(formData.get("dualReason") ?? ""),
    });
    saved = result.status === "PENDING" ? "dual_requested" : "dual_approved";
  } catch (err) {
    if (err instanceof DualAppointmentError || err instanceof RecruitmentAuthError) {
      redirect(bounce(cycleId, applicationId, { error: err.message }));
    }
    throw err;
  }
  redirect(bounce(cycleId, applicationId, { saved }));
}

export async function decideDualAppointmentFromApplicantAction(cycleId: string, applicationId: string, formData: FormData) {
  const person = await requirePersonSession();
  const id = String(formData.get("id") ?? "");
  const note = String(formData.get("note") ?? "");
  const outcome = String(formData.get("outcome") ?? "");
  let saved: "dual_approved" | "dual_declined" | "dual_cancelled";
  try {
    if (outcome === "approve") {
      await approveDualAppointment(person.personId, id, note);
      saved = "dual_approved";
    } else if (outcome === "decline") {
      await declineDualAppointment(person.personId, id, note);
      saved = "dual_declined";
    } else if (outcome === "cancel") {
      await cancelDualAppointment(person.personId, id, note);
      saved = "dual_cancelled";
    } else {
      throw new DualAppointmentError("Invalid action.");
    }
  } catch (err) {
    if (err instanceof DualAppointmentError || err instanceof RecruitmentAuthError) {
      redirect(bounce(cycleId, applicationId, { error: err.message }));
    }
    throw err;
  }
  revalidatePath(bounce(cycleId, applicationId));
  // Cancelling an approval can take away the only thing that let a director of
  // that department open this record, so land them somewhere they can still see.
  if (saved === "dual_cancelled" && !(await canViewerOpenApplication(await dualViewable(applicationId), person.personId))) {
    redirect(`/recruitment/cycles/${cycleId}/dual-appointments?ok=${encodeURIComponent("Dual appointment cancelled.")}`);
  }
  redirect(bounce(cycleId, applicationId, { saved }));
}

async function dualViewable(applicationId: string) {
  const app = await prisma.application.findUniqueOrThrow({
    where: { id: applicationId },
    select: {
      cycleId: true,
      applicantId: true,
      departmentChoices: true,
      routedDepartmentCode: true,
      cycle: { select: { track: true } },
      dualAppointments: { select: { departmentCode: true, status: true } },
    },
  });
  return app;
}

/**
 * Reject every applicant ticked on the roster (see components/roster-selection.tsx).
 *
 * Reuses applyTierRejects, the same batch the speed-route board's bottom tier
 * runs, so every guard is the one a single reject already enforces and a row
 * that fails one is skipped with its reason instead of aborting the rest. It
 * checks recruitment.review_all once up front, which is why the roster renders
 * the bulk bar only for a viewer who holds it.
 *
 * No redirect and no flash param: the bar stays where it is and reports the
 * batch's own counts (applied, passed to a dual department, skipped) inline,
 * which a `?saved=` value cannot carry.
 */
export async function bulkRejectApplicantsAction(
  cycleId: string,
  applicationIds: string[],
): Promise<BatchResult | { error: string }> {
  const person = await requirePersonSession();
  try {
    const result = await applyTierRejects(applicationIds, person.personId, null);
    await captureEvent({
      distinctId: person.personId,
      event: "applications_bulk_rejected",
      properties: {
        cycle_id: cycleId,
        selected: applicationIds.length,
        applied: result.applied,
        skipped: result.skipped.length,
        passed_to_dual: result.passedToDual ?? 0,
      },
      groups: await termGroupForCycle(cycleId),
    });
    revalidatePath(`/recruitment/cycles/${cycleId}/applicants`);
    return result;
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof RoutingError || err instanceof AcceptanceError) {
      return { error: err.message };
    }
    throw err;
  }
}

/**
 * Waitlist every applicant ticked on the roster: the hold a lead puts someone
 * on while the interpreting department still owes them an assessment, instead
 * of deciding them on the strength of an assessment nobody has done yet.
 *
 * applyBulkWaitlists skips an applicant with no routed department rather than
 * writing a waitlist nobody could later promote; see its comment. The skip
 * count comes back in the BatchResult and the bar reports it.
 */
export async function bulkWaitlistApplicantsAction(
  cycleId: string,
  applicationIds: string[],
): Promise<BatchResult | { error: string }> {
  const person = await requirePersonSession();
  try {
    const result = await applyBulkWaitlists(applicationIds, person.personId, null);
    await captureEvent({
      distinctId: person.personId,
      event: "applications_bulk_waitlisted",
      properties: {
        cycle_id: cycleId,
        selected: applicationIds.length,
        applied: result.applied,
        skipped: result.skipped.length,
      },
      groups: await termGroupForCycle(cycleId),
    });
    revalidatePath(`/recruitment/cycles/${cycleId}/applicants`);
    return result;
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof RoutingError || err instanceof AcceptanceError) {
      return { error: err.message };
    }
    throw err;
  }
}

/**
 * Un-reject every applicant ticked on the roster, back to undecided.
 *
 * The reverse of bulkRejectApplicantsAction and the reason the bulk bar exists
 * at all: a lead who rejected a cohort by hand needs to put some of them back
 * before deciding them properly. reopenDecision refuses once the cycle's
 * decisions have been released, so this cannot un-send anything.
 */
export async function bulkReopenApplicantsAction(
  cycleId: string,
  applicationIds: string[],
): Promise<BatchResult | { error: string }> {
  const person = await requirePersonSession();
  try {
    const result = await applyBulkReopens(applicationIds, person.personId);
    await captureEvent({
      distinctId: person.personId,
      event: "applications_bulk_reopened",
      properties: {
        cycle_id: cycleId,
        selected: applicationIds.length,
        applied: result.applied,
        skipped: result.skipped.length,
      },
      groups: await termGroupForCycle(cycleId),
    });
    revalidatePath(`/recruitment/cycles/${cycleId}/applicants`);
    return result;
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof RoutingError || err instanceof AcceptanceError) {
      return { error: err.message };
    }
    throw err;
  }
}

export async function excuseInfoSessionAction(cycleId: string, applicationId: string, formData: FormData) {
  const person = await requirePersonSession();
  try {
    await excuseInfoSession(applicationId, String(formData.get("reason") ?? ""), person.personId);
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof AcceptanceError) {
      redirect(bounce(cycleId, applicationId, { excuseError: (err as Error).message }));
    }
    throw err;
  }
  redirect(bounce(cycleId, applicationId, { saved: "info-excused" }));
}

/**
 * Director cycles: a recruitment lead puts the applicant in front of a
 * department they did not rank (services/director-offers.ts). The event is how
 * we learn whether offered departments go on to interview or decide.
 */
export async function offerDirectorDepartmentAction(cycleId: string, applicationId: string, formData: FormData) {
  const person = await requirePersonSession();
  // Named apart from the scheduling form's departmentCode select on the same card.
  const departmentCode = String(formData.get("offerDepartmentCode") ?? "").trim();
  try {
    await offerDirectorDepartment(person.personId, {
      applicationId,
      cycleId,
      departmentCode,
      reason: String(formData.get("offerReason") ?? ""),
    });
    await captureEvent({
      distinctId: person.personId,
      event: "director_department_offered",
      properties: { cycle_id: cycleId, application_id: applicationId, department_code: departmentCode },
      groups: await termGroupForCycle(cycleId, { [GROUP_DEPARTMENT]: departmentCode }),
    });
  } catch (err) {
    if (err instanceof DirectorOfferError || err instanceof RecruitmentAuthError) {
      redirect(bounce(cycleId, applicationId, { error: err.message }));
    }
    throw err;
  }
  redirect(bounce(cycleId, applicationId, { saved: "director-offered" }));
}

export async function revokeDirectorOfferAction(cycleId: string, applicationId: string, offerId: string) {
  const person = await requirePersonSession();
  try {
    const revoked = await revokeDirectorDepartmentOffer(person.personId, offerId, { applicationId });
    await captureEvent({
      distinctId: person.personId,
      event: "director_department_offer_revoked",
      properties: { cycle_id: cycleId, application_id: applicationId, department_code: revoked.departmentCode },
      groups: await termGroupForCycle(cycleId, { [GROUP_DEPARTMENT]: revoked.departmentCode }),
    });
  } catch (err) {
    if (err instanceof DirectorOfferError || err instanceof RecruitmentAuthError) {
      redirect(bounce(cycleId, applicationId, { error: err.message }));
    }
    throw err;
  }
  redirect(bounce(cycleId, applicationId, { saved: "director-offer-revoked" }));
}

export async function clearInfoSessionExcuseAction(cycleId: string, applicationId: string) {
  const person = await requirePersonSession();
  try {
    await clearInfoSessionExcuse(applicationId, person.personId);
  } catch (err) {
    if (err instanceof RecruitmentAuthError || err instanceof AcceptanceError) {
      redirect(bounce(cycleId, applicationId, { excuseError: (err as Error).message }));
    }
    throw err;
  }
  redirect(bounce(cycleId, applicationId, { saved: "info-excuse-cleared" }));
}
