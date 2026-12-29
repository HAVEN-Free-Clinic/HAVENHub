import { notFound } from "next/navigation";
import { PageBody } from "@/platform/ui/page-body";
import { getApplication } from "@/modules/recruitment/services/submissions";
import { isDisplayOnlyNotice, noticeDisplayLabel } from "@/modules/recruitment/engine/notice";
import { formatAnswer, storedFileRef } from "@/modules/recruitment/engine/answer-display";
import { isFieldVisible, answersForConditions, mergeDepartmentAnswer } from "@/modules/recruitment/engine/field-visibility";
import { getApplicantHistory } from "@/modules/recruitment/services/history";
import { serviceGapForCycle } from "@/modules/recruitment/services/service-gap";
import { visibleSections, applicantTypeLabel } from "@/modules/recruitment/engine/visibility";
import { requirePersonSession } from "@/platform/auth/session";
import { reviewScope, listAcceptances, canViewApplication, recordApplicationView } from "@/modules/recruitment/services/review";
import { cycleReviewLock } from "@/modules/recruitment/services/review-lock";
import { CycleLockedNotice } from "@/modules/recruitment/components/cycle-locked-notice";
import { can } from "@/platform/rbac/engine";
import { scheduleInterviewAction, decideWithoutInterviewAction, committeeScoreAction, routeAction, decideRoutedAction, reopenDecisionAction, rescindAcceptanceAction, reopenWithdrawnAction, excuseApplicantAbsenceAction, clearApplicantExcuseAction, excuseInfoSessionAction, clearInfoSessionExcuseAction, assessApplicantLanguageAction, requestDualAppointmentFromApplicantAction, decideDualAppointmentFromApplicantAction, offerDirectorDepartmentAction, revokeDirectorOfferAction } from "../actions";
import { listDualAppointments, type DualAppointmentRow } from "@/modules/recruitment/services/dual-appointments";
import { MAX_APPOINTED_DEPARTMENTS } from "@/modules/recruitment/engine/dual-appointments";
import { getApplicantAbsenceExcuse } from "@/modules/recruitment/services/training";
import { languagesToAssessBeforeAcceptance, priorLanguageVerdicts } from "@/platform/languages";
import { nextDualFallback } from "@/platform/dual-roles/catalog";
import { LanguageAssessmentCard } from "@/modules/recruitment/components/language-assessment-card";
import { ExcuseAbsenceButton } from "@/modules/recruitment/components/excuse-absence-button";
import { ExcuseInfoSessionButton } from "@/modules/recruitment/components/excuse-info-session-button";
import { listApplicationInterviews } from "@/modules/recruitment/services/interviews";
import { DateTime } from "@/platform/dates/display";
import { committeeScoreSummary } from "@/modules/recruitment/services/committee-scoring";
import { formatScoreSummary, usesCommitteeScoring } from "@/modules/recruitment/engine/scoring";
import { scorerQueueScope } from "@/modules/recruitment/services/score-assignment";
import { reviewerIdentity } from "@/modules/recruitment/services/own-application";
import { isOwnApplication } from "@/modules/recruitment/engine/own-application";
import { SetBreadcrumb } from "@/platform/ui/breadcrumb-context";
import { cycleTrail } from "@/modules/recruitment/breadcrumbs";
import { PageHeader } from "@/platform/ui/page-header";
import { Input } from "@/platform/ui/input";
import { Select } from "@/platform/ui/select";
import { Badge } from "@/platform/ui/badge";
import { SubmitButton } from "@/platform/ui/submit-button";
import { Card } from "@/platform/ui/card";
import { SectionHeader } from "@/platform/ui/section-header";
import { DescriptionList, DetailRow } from "@/platform/ui/description-list";
import { Alert } from "@/platform/ui/alert";
import { getRehireFlag, flaggedPersonIdsForApplicants } from "@/modules/incidents/services/disciplinary";
import { ConfirmButton } from "@/platform/ui/confirm-button";
import { prisma } from "@/platform/db";
import { RescindAcceptanceNotice } from "@/modules/recruitment/components/rescind-acceptance-notice";
import { ApplicantHistory } from "@/modules/recruitment/components/applicant-history";
import { renewalProfileRows } from "@/modules/recruitment/engine/renewal-profile";
import { EmptyState } from "@/platform/ui/empty-state";
import { TextLink } from "@/platform/ui/text-link";
import { FormRow, RowField } from "@/platform/ui/form";
import { DECISION_LABELS, DecisionBadge } from "@/modules/recruitment/components/status-badge";
import { stripInlineFormatting } from "@/platform/ui/inline-markers";
import { directorDepartments, isDecidedWithoutInterview, isInterviewUnderWay, rankedDirectorDepartments } from "@/modules/recruitment/engine/interview-mode";
import { infoSessionStatuses } from "@/modules/recruitment/services/info-session-flags";
import { INFO_SESSION_BADGE } from "@/modules/recruitment/engine/info-session";


const DUAL_STATUS: Record<DualAppointmentRow["status"], { label: string; tone: "default" | "success" | "warning" }> = {
  PENDING: { label: "Waiting for approval", tone: "warning" },
  APPROVED: { label: "Approved", tone: "success" },
  DECLINED: { label: "Declined", tone: "default" },
  CANCELLED: { label: "Cancelled", tone: "default" },
};

export default async function ApplicationDetailPage({ params }: { params: Promise<{ id: string; applicationId: string }> }) {
  const { id, applicationId } = await params;
  const app = await getApplication(applicationId);
  if (!app) notFound();
  const person = await requirePersonSession();
  if (app.cycleId !== id) notFound();
  // Applied in this cycle: a calm notice, not a 404, and nothing else is read.
  const lock = await cycleReviewLock(id, person.personId);
  if (lock.state === "locked") return <CycleLockedNotice netIdOnly={lock.netIdOnly} />;
  const [scope, managesCycles, canScorePerm, canOpenOverview, acceptances, history] = await Promise.all([
    reviewScope(person.personId),
    can(person.personId, "recruitment.manage_cycles"),
    can(person.personId, "recruitment.score"),
    // This page admits committee scorers and scoped reviewers who lack
    // recruitment.access, but the cycle overview enforces it, so the breadcrumb
    // must not offer them a link that bounces to /no-access.
    can(person.personId, "recruitment.access"),
    listAcceptances(applicationId),
    getApplicantHistory({
      netId: app.applicant.netId,
      emails: [app.applicant.email],
      excludeApplicationId: applicationId,
      viewerId: person.personId,
    }),
  ]);
  const seeAll = scope.all || managesCycles;
  // Committee scoring is volunteer-only (usesCommitteeScoring): a director cycle
  // shows no Committee score card and offers no score form.
  const committeeScoring = usesCommitteeScoring(app.cycle.track);
  const canScore = committeeScoring && (scope.all || canScorePerm);
  // Shared with the file-download route: mirror listApplicantsForReview exactly so
  // access to the detail page and its files can never drift (routing drives a
  // director's queue on volunteer cycles; ranking on director-track cycles).
  // An excepted viewer opening their own application lands here: hidden, so 404.
  const canView = canViewApplication(app, { scope, managesCycles, canScore: canScorePerm, lock });
  if (!canView) notFound();
  // Past the access check, so this logs a permitted view. Repeats by the same
  // person inside ten minutes (every action on this page re-renders it) count once.
  await recordApplicationView(person.personId, applicationId);
  const reviewingDepartments = directorDepartments(app);
  const eligible = seeAll
    ? app.cycle.departments
    : app.cycle.departments.filter((d) => scope.departmentCodes.includes(d) && reviewingDepartments.includes(d));
  // Do-not-rehire, when this applicant is a known past member. Advisory: it is
  // rendered for the reviewer to weigh, and deliberately does not gate, filter,
  // or hide anything on this page. Resolved on the account link, or on the
  // email they applied with when they are not linked, so a returning member who
  // applied signed out still shows the flag.
  const rehirePersonId =
    (await flaggedPersonIdsForApplicants([app.applicant])).get(app.applicant.id) ?? null;
  const rehireFlag = rehirePersonId ? await getRehireFlag(rehirePersonId) : null;
  const rehireMatchedByEmail = rehirePersonId !== null && rehirePersonId !== app.applicant.applicantPersonId;
  // Whether a "returning" applicant is genuinely continuous, or coming back
  // after sitting terms out. Same limitation as the flag above: only resolvable
  // for an applicant already linked to a Person.
  const serviceGap = app.applicant.applicantPersonId
    ? await serviceGapForCycle(app.applicant.applicantPersonId, app.cycle.termId)
    : null;

  // Read for every viewer, not just leads: a director reading this page should
  // see that the absence was accounted for, the same way they see the badge on
  // the training roster.
  const excuse = await getApplicantAbsenceExcuse(id, app.applicant.id);

  // What the interpreting department already knows about this applicant's
  // languages, when this application touches a department that assesses before
  // it accepts (Department.assessLanguageBeforeAcceptance). ADVISORY ONLY: read
  // below to render LanguageAssessmentCard, never to gate anything on this page.
  const laneDepartments = await prisma.department.findMany({
    where: { assessLanguageBeforeAcceptance: true },
    select: { code: true, assessSpanishRegardlessOfClaim: true },
  });
  const laneCodes = new Set(laneDepartments.map((d) => d.code));
  const applicationDepartments = [
    ...app.departmentChoices,
    ...app.dualRoleDepartments,
    ...(app.routedDepartmentCode ? [app.routedDepartmentCode] : []),
    ...(app.renewalDepartment ? [app.renewalDepartment] : []),
  ];
  const inLane = applicationDepartments.some((c) => laneCodes.has(c));
  const languageVerdicts = inLane
    ? ((await priorLanguageVerdicts([app.applicant.id])).get(app.applicant.id) ?? new Map())
    : new Map();
  // Assessor names for the card: PersonLanguage.verifiedById and
  // ApplicationLanguageAssessment.verifiedById are bare ids (no FK), so this is
  // its own lookup. A history-sourced verdict carries no assessedById and is
  // naturally absent from the map.
  const assessorIds = [...new Set(
    [...languageVerdicts.values()].map((v) => v.assessedById).filter((id): id is string => id !== null),
  )];
  const assessors = assessorIds.length
    ? await prisma.person.findMany({ where: { id: { in: assessorIds } }, select: { id: true, name: true } })
    : [];
  const assessorNames = new Map(assessors.map((a) => [a.id, a.name]));
  // What this application is assessed on (the same rule as the review queue),
  // plus every language that already has a verdict, so a verdict on file is
  // still shown to the deciding department.
  const assessableLanguages = inLane
    ? [...new Set([
        ...languagesToAssessBeforeAcceptance(
          app,
          laneDepartments.filter((d) => d.assessSpanishRegardlessOfClaim).map((d) => d.code),
        ),
        ...languageVerdicts.keys(),
      ])]
    : [];
  const canAssessLanguages = await can(person.personId, "volunteers.verify_spanish");

  const accepted = new Set(acceptances.map((a) => a.departmentCode));
  const choices = eligible.filter((d) => !accepted.has(d));
  const rankIds = [...new Set([...app.subcommitteeRanking, app.assignedSubcommitteeId].filter((x): x is string => Boolean(x)))];
  const subRows = rankIds.length
    ? await prisma.subcommittee.findMany({ where: { id: { in: rankIds } }, select: { id: true, name: true } })
    : [];
  const subName = new Map(subRows.map((s) => [s.id, s.name]));
  const existingInterviews = app.cycle.track === "DIRECTOR"
    ? await listApplicationInterviews(applicationId) : [];
  // Director of the routed department (or SRR) may record the volunteer decision.
  const canDecideRouted = app.routedDepartmentCode
    ? (scope.all || scope.departmentCodes.includes(app.routedDepartmentCode)) : false;
  const emailedAcceptance = app.routedDepartmentCode
    ? acceptances.find((a) => a.departmentCode === app.routedDepartmentCode && a.emailedAt != null)
    : undefined;
  // Where a REJECT recorded here would send the applicant instead of ending the
  // application (planDualFallback in services/routing.ts). Stated on the Reject
  // option, so a director is never surprised that the applicant moved on.
  const rejectPassesTo = app.routedDepartmentCode
    ? nextDualFallback({
        declared: app.dualRoleDepartments,
        declinedBy: app.dualRoleDeclinedBy,
        rejectingDepartmentCode: app.routedDepartmentCode,
        cycleDepartments: app.cycle.departments,
      })
    : null;
  // Dual departments that declined before this one, for the fallback note.
  const declinedEarlier = app.dualRoleDeclinedBy.filter((c) => c !== app.routedDepartmentCode);
  const interviewedDepts = new Set(existingInterviews.map((i) => i.departmentCode));
  // Dual appointments (services/dual-appointments.ts). On a director cycle they
  // are made from the Decisions page, so this card only shows and undoes them.
  // Shown to recruitment managers and to directors; the list is already scoped
  // to what this viewer may see.
  const dualRows: DualAppointmentRow[] =
    scope.all || scope.departmentCodes.length > 0
      ? await listDualAppointments({ cycleId: id, applicationId }, person.personId)
      : [];
  // Departments already in play for them, and whether that plus the routed one
  // has reached the cap. Below the cap another department may still ask.
  const dualInPlayCodes = dualRows
    .filter((r) => r.status === "PENDING" || r.status === "APPROVED")
    .map((r) => r.departmentCode);
  const dualAtCap = (app.routedDepartmentCode ? 1 : 0) + dualInPlayCodes.length >= MAX_APPOINTED_DEPARTMENTS;
  // Where this viewer could put them as a second department: any active
  // department for a manager, their own for a director, never the routed one.
  const dualChoices =
    app.cycle.track === "VOLUNTEER" && app.status === "SUBMITTED" && !dualAtCap && (scope.all || scope.departmentCodes.length > 0)
      ? (
          await prisma.department.findMany({
            where: scope.all ? { isActive: true } : { isActive: true, code: { in: scope.departmentCodes } },
            select: { code: true, name: true },
            orderBy: { name: "asc" },
          })
        ).filter((d) => d.code !== app.routedDepartmentCode && !dualInPlayCodes.includes(d.code))
      : [];
  const scheduleChoices = choices.filter((d) => !interviewedDepts.has(d));
  const answers = (app.answers ?? {}) as Record<string, unknown>;
  // A renewal is never shown the form's Personal details section (it is for new
  // applicants and transfers), so their review page would have none. Show what
  // the Hub already has for them instead.
  const renewalProfile =
    app.applicantType === "RENEWAL"
      ? renewalProfileRows({
          applicant: app.applicant,
          person: app.applicant.applicantPersonId
            ? await prisma.person.findUnique({
                where: { id: app.applicant.applicantPersonId },
                select: { pronouns: true, yaleAffiliation: true, netId: true, phone: true, contactEmail: true, gradYear: true },
              })
            : null,
        })
      : null;

  const sections = visibleSections(app.cycle.sections, {
    applicantType: app.applicantType,
    selectedDepartmentCodes: app.departmentChoices,
  });
  // Which conditional questions this applicant was actually shown. Built exactly
  // as submitApplication and the speed-score view build it (see speed-score.ts
  // for why the two normalizers are needed), so all three agree on what was
  // asked. Used below only to drop a question that was never asked AND holds no
  // answer -- a row of "(none)" for a question about a licence the applicant
  // told us they do not hold. A field with an answer is always rendered,
  // whatever its condition says today.
  const deptChoiceKey = app.cycle.sections.flatMap((s) => s.fields).find((f) => f.type === "DEPARTMENT_CHOICE")?.key;
  const condAnswers = mergeDepartmentAnswer(answersForConditions(answers), deptChoiceKey, app.departmentChoices);
  // The routed-decision director is told to "decide from the committee score", so
  // they must be able to see it even without recruitment.score (they get the
  // read-only average below; only scorers get the entry form).
  //
  // A reviewer who also applied reads their own application like any other, but
  // never its scores or who gave them, and is offered no score form
  // (submitCommitteeScore refuses a self-score regardless).
  const ownApplication = isOwnApplication(app.applicant, await reviewerIdentity(person.personId));
  const seesCommitteeCard = committeeScoring && (canScore || canDecideRouted);
  const scoreSummary = !ownApplication && seesCommitteeCard ? await committeeScoreSummary(applicationId, person.personId) : null;
  const myScore = scoreSummary?.scores.find((s) => s.scorerId === person.personId) ?? null;
  // Every reviewer's score and comment, by name, for the people who act on them:
  // a lead (review_all) and the director deciding a routed application. A scorer
  // with neither sees the average and their own score, so each score is formed
  // before reading anyone else's.
  const showEveryScore = (scope.all || canDecideRouted) && (scoreSummary?.scores.length ?? 0) > 0;
  // Assignment shapes the speed-score QUEUE; it never gates this form. Scoring
  // an application nobody handed you still works and still counts, so the most
  // it does here is say you have wandered off your own pile.
  //
  // Read whenever the score card renders, not only for scorers: the
  // routed-decision director reads the same summary line, and `pooled` is what
  // keeps a target nobody set off a cycle that never opted in.
  const queueScope = scoreSummary ? await scorerQueueScope(id, person.personId) : null;
  const coverageTarget = queueScope?.pooled ? app.cycle.scoresPerApplication : null;
  const offMyPile = queueScope?.pooled === true && !queueScope.assignedIds.has(applicationId);
  const canRoute = scope.all && app.cycle.track === "VOLUNTEER"; // recruitment.review_all; routing is volunteer-only
  const routedOffChoice = app.routedDepartmentCode != null && !app.departmentChoices.includes(app.routedDepartmentCode);
  // Director cycles: one row per department the applicant ranked or a lead
  // offered them to (plus any department that already holds an interview row),
  // each either extending an interview or deciding without one. A department's
  // outcome is shown only to someone who could decide it, or who sees every
  // department, so one department's verdict is not read off this page by
  // another's director. The same goes for an offer and its reason: another
  // department's director does not see that the lead sent this applicant on.
  const interviewByDept = new Map(existingInterviews.map((iv) => [iv.departmentCode, iv]));
  const offerByDept = new Map(app.directorDepartmentOffers.map((o) => [o.departmentCode, o]));
  const directorDeptRows = app.cycle.track === "DIRECTOR"
    ? [...new Set([
        ...rankedDirectorDepartments(app, app.cycle.departments),
        ...[...offerByDept.keys()].filter((d) => app.cycle.departments.includes(d) && (seeAll || scope.departmentCodes.includes(d))),
        ...interviewByDept.keys(),
      ])].map((code) => {
        const iv = interviewByDept.get(code) ?? null;
        const inScope = scope.all || scope.departmentCodes.includes(code);
        return {
          code,
          iv,
          offer: offerByDept.get(code) ?? null,
          showOutcome: seeAll || inScope,
          canDecide: inScope && !ownApplication && app.status === "SUBMITTED",
          underWay: iv ? isInterviewUnderWay(iv) : false,
          withoutInterview: iv ? isDecidedWithoutInterview(iv) : false,
        };
      })
    : [];
  // Where a lead could still send a director-track applicant: a cycle
  // department the applicant neither ranked nor was already offered to.
  const offerChoices =
    app.cycle.track === "DIRECTOR" && scope.all && !ownApplication && app.status === "SUBMITTED"
      && (app.cycle.status === "OPEN" || app.cycle.status === "CLOSED")
      ? app.cycle.departments.filter((d) => !reviewingDepartments.includes(d))
      : [];
  // Info-session attendance (engine/info-session.ts). A flag for the reviewer,
  // never a decision: nothing on this page acts on it.
  const infoSession = (await infoSessionStatuses(id, [app])).byApplicationId.get(applicationId) ?? null;
  const infoSessionBadge = infoSession ? INFO_SESSION_BADGE[infoSession] : null;
  return (
    <PageBody width="full">
      <SetBreadcrumb
        trail={cycleTrail({
          canOpenOverview,
          cycleId: id,
          cycleTitle: app.cycle.title,
          section: { label: "Applicants", slug: "applicants" },
          leaf: `${app.applicant.firstName} ${app.applicant.lastName}`,
        })}
      />
      <PageHeader
        title={`${app.applicant.firstName} ${app.applicant.lastName}`}
        description={`${app.applicant.email} · ${applicantTypeLabel(app.applicantType)}${
          app.renewalDepartment ? ` · renewing in ${app.renewalDepartment}` : ""
        }${
          app.applicantType === "TRANSFER" && app.transferFromDepartments.length > 0
            ? ` · returning member, previously ${app.transferFromDepartments.join(", ")}`
            : ""
        }`}
      />

      {/* Advisory flag on a returning applicant. Placed above the application so
          a reviewer sees it before forming a view, not after. It is information
          for them to weigh, not a decision: nothing here rejects, filters, or
          hides the application, and the applicant is never told it exists. */}
      {rehireFlag?.doNotRehire && (
        <Alert tone="warning">
          <p className="font-medium">This person is flagged do-not-rehire.</p>
          {rehireFlag.note && <p className="mt-1">{rehireFlag.note}</p>}
          <p className="mt-1 text-xs">
            Flagged by {rehireFlag.setByName ?? "an unknown reviewer"}
            {rehireFlag.setAt ? <> on <DateTime value={rehireFlag.setAt} /></> : null}. Weigh it
            alongside the application; it does not decide the outcome on its own.
          </p>
          {rehireMatchedByEmail && (
            <p className="mt-1 text-xs">
              Matched on the email this application was submitted with; the application is not
              linked to their hub account.
            </p>
          )}
        </Alert>
      )}

      {/* Not a continuous renewal. "Returning" covers both someone who worked
          last Saturday and someone who last worked eighteen months ago, and the
          header above says the same word for each. This states the difference:
          the term they last served and the ones that ran without them. Like the
          flag above it is information to weigh, not a decision -- their
          clearance is checked at onboarding regardless. */}
      {serviceGap && serviceGap.missedTerms.length > 0 && (
        <Alert tone="info">
          <p className="font-medium">
            Returning after a break, not a continuous renewal.
          </p>
          <p className="mt-1">
            Last on the roster in {serviceGap.lastTerm.name}. They were not a member for{" "}
            {serviceGap.missedTerms.map((t) => t.name).join(", ")}.
          </p>
        </Alert>
      )}

      {app.status === "WITHDRAWN" && (
        <div className="space-y-3">
          <Alert tone="warning">
            This applicant withdrew themselves
            {app.withdrawnAt && <> on <DateTime value={app.withdrawnAt} /></>}. They are out of the
            review queue. Any acceptance or onboarding contract is untouched and still needs to be resolved
            separately.
          </Alert>
          {managesCycles && (
            <form action={reopenWithdrawnAction.bind(null, id, applicationId)}>
              <ConfirmButton label="Reopen" confirmLabel="Reopen this application?" size="sm" />
            </form>
          )}
        </div>
      )}

      {/* Two columns from lg: the application on the left, and the reviewer's
          own controls (score, routing, the decision) in a rail that stays in
          view while they read. It was one 672px column with every control below
          all the answers, about 3,600px down on a real application. The rail is
          capped to the viewport and scrolls on its own, so its last card is never
          out of reach under the sticky header. On a phone it stacks in reading
          order: answers first, then the controls. */}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_24rem] lg:items-start">
        <div className="min-w-0 space-y-6">
          <ApplicantHistory history={history} title="Past applications" pendingApplication />

          {renewalProfile && (
            <Card>
              <SectionHeader>Personal details</SectionHeader>
              <p className="mt-1 text-sm text-muted-foreground">
                From their HAVEN Hub profile. Returning members are not asked for these again when they renew.
              </p>
              <DescriptionList className="mt-3">
                {renewalProfile.map((row) => (
                  <DetailRow key={row.label} label={row.label}>{row.value}</DetailRow>
                ))}
              </DescriptionList>
            </Card>
          )}

          {sections.map((section) => {
            // The ranking is hoisted into its own column at submission (submissions.ts
            // deletes the answer key), so a rank field here only ever rendered
            // "(none)". The Subcommittee card below is the authoritative view; drop a
            // section that held nothing else rather than leaving an empty card.
            // A display-only notice joins the hoisted ranking in being dropped: it is
            // policy text the applicant read, not an answer, and it would render as a
            // wall of prose against "(none)". An ACKNOWLEDGING notice stays -- who
            // confirmed what is exactly the kind of thing a reviewer needs to see.
            const fields = section.fields.filter(
              (f) =>
                f.type !== "SUBCOMMITTEE_RANK" &&
                !isDisplayOnlyNotice(f) &&
                // Never asked and never answered: the applicant did not skip this,
                // they were not shown it. Keeping the row said "(none)" where the
                // truthful answer is "not applicable", and a form with a few
                // branches filled the grid with them.
                (isFieldVisible(f.visibleWhen, condAnswers) || formatAnswer(f, answers[f.key]) !== ""),
            );
            if (fields.length === 0) return null;
            return (
            <Card key={section.id}>
              <SectionHeader>{section.title}</SectionHeader>
              <DescriptionList className="mt-3">
                {fields.map((f) => {
                  const val = answers[f.key];
                  const label = f.type === "NOTICE" ? noticeDisplayLabel(f) : stripInlineFormatting(f.label);
                  const fileVal = f.type === "FILE" || f.type === "SIGNATURE" ? storedFileRef(val) : null;
                  // Option labels, Yes/No, language names and readable dates all
                  // resolve in formatAnswer -- the same resolution the applicant saw
                  // on the wizard's review step. It returns "" for an unanswered
                  // question, and DetailRow turns that into the house placeholder.
                  const display = formatAnswer(f, val);
                  const fileHref = `/api/recruitment/applications/${applicationId}/files/${encodeURIComponent(f.key)}?inline=1`;
                  return (
                    // An essay gets the full width and keeps its paragraph breaks --
                    // squeezed into one half-width column with the newlines collapsed,
                    // a 300-word answer was the least readable thing on the page.
                    <DetailRow
                      key={f.id}
                      label={label}
                      empty="Not answered"
                      wide={f.type === "LONG_TEXT"}
                      wrap
                    >
                      {f.type === "SIGNATURE" && fileVal?.storedName ? (
                        // eslint-disable-next-line @next/next/no-img-element -- authenticated same-origin file route, not a remote asset
                        <img src={fileHref} alt={`${f.label} signature`} className="h-20 max-w-full rounded border border-border-subtle bg-white" />
                      ) : fileVal?.storedName ? (
                        <TextLink href={fileHref} external className="font-medium">
                          {display}
                        </TextLink>
                      ) : (
                        display
                      )}
                    </DetailRow>
                  );
                })}
              </DescriptionList>
            </Card>
            );
          })}

          {assessableLanguages.length > 0 && (
            <LanguageAssessmentCard
              applicationId={applicationId}
              languages={assessableLanguages}
              verdicts={languageVerdicts}
              assessorNames={assessorNames}
              canAssess={canAssessLanguages}
              action={assessApplicantLanguageAction.bind(null, id, applicationId)}
            />
          )}

          {(app.subcommitteeRanking.length > 0 || app.assignedSubcommitteeId) && (
            <Card>
              <SectionHeader>Subcommittee</SectionHeader>
              <DescriptionList className="mt-3">
                <DetailRow label="Ranked preferences" empty="None ranked">
                  {app.subcommitteeRanking
                    .map((sid, i) => `${i + 1}. ${subName.get(sid) ?? "(removed)"}`)
                    .join("  ·  ")}
                </DetailRow>
                <DetailRow label="Assigned" empty="Not assigned">
                  {app.assignedSubcommitteeId && (subName.get(app.assignedSubcommitteeId) ?? "(removed)")}
                </DetailRow>
              </DescriptionList>
              <p className="mt-2 text-xs text-subtle-foreground">Assign from the cycle&apos;s Subcommittees view.</p>
            </Card>
          )}

          {/* Training absence. Rendered for a lead (who records these) and for anyone
              else only once there is something to read, so the card does not add a
              row of empty chrome to every reviewer's page. */}
          {(managesCycles || excuse) && (
            <Card>
              <SectionHeader>Training absence</SectionHeader>
              {excuse ? (
                <div className="mt-3 space-y-2">
                  <p className="text-sm text-foreground-soft">
                    <Badge tone="warning">Excused</Badge> from the in-person training session.
                  </p>
                  <p className="text-sm text-foreground">&ldquo;{excuse.reason}&rdquo;</p>
                  <p className="text-xs text-subtle-foreground">
                    Recorded {excuse.recordedByName ? `by ${excuse.recordedByName} ` : ""}
                    on <DateTime value={excuse.recordedAt} />. They still need to make up training.
                  </p>
                  {/* The training roster lists people accepted into the cycle, and
                      excuses arrive well before decisions do. Without this the
                      excuse simply was not on the roster and the page gave no
                      reason, which reads as the record having been lost. */}
                  {acceptances.length === 0 && (
                    <p className="text-xs text-subtle-foreground">
                      Not on the training roster yet: they have not been accepted into this cycle.
                      It appears there as soon as an acceptance is recorded.
                    </p>
                  )}
                  {excuse.unlinked && (
                    <p className="text-xs text-subtle-foreground">
                      Held against their email address for now: they have no hub account yet. It
                      follows them onto the training roster, and stays with them through promotion.
                    </p>
                  )}
                </div>
              ) : (
                <EmptyState inline className="mt-3">
                  No absence excused. Record one here when an applicant emails ahead to say they
                  cannot make the session, so their absence is not read as a no-show.
                </EmptyState>
              )}
              {managesCycles && (
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <ExcuseAbsenceButton
                    name={`${app.applicant.firstName} ${app.applicant.lastName}`}
                    currentReason={excuse?.reason ?? null}
                    action={excuseApplicantAbsenceAction.bind(null, id, applicationId, app.applicant.id)}
                  />
                  {excuse && (
                    <form action={clearApplicantExcuseAction.bind(null, id, applicationId, app.applicant.id)}>
                      <ConfirmButton label="Clear excuse" confirmLabel="Clear this excuse?" size="sm" />
                    </form>
                  )}
                </div>
              )}
            </Card>
          )}
        </div>

        {/* p-1/-m-1: the scroll box would otherwise clip the cards' shadows and
            focus rings at its edges. */}
        <aside
          aria-label="Review"
          className="space-y-6 lg:sticky lg:top-24 lg:-m-1 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto lg:p-1"
        >
          {infoSessionBadge && (
            <Alert tone={infoSession === "FLAGGED" ? "warning" : "info"}>
              {infoSessionBadge.label}.
              {infoSession === "FLAGGED"
                ? " No check-in at any of this cycle's info sessions, by account or by email. A flag, not a decision."
                : " Their check-in will show here once they attend."}
            </Alert>
          )}
          {/* Info session excuse. The lead (review_all) records it when a department
              or recruitment let the applicant skip every session; an excused
              application is not flagged and the flagged bulk reject skips it. Shown
              to anyone once recorded, so a reviewer sees why there is no flag. */}
          {infoSession === "EXCUSED" && (
            <Card>
              <SectionHeader>Info session</SectionHeader>
              <p className="mt-1 text-sm text-foreground-soft">
                <Badge tone="warning">Excused</Badge> from the info session requirement.
              </p>
              {app.infoSessionExcuseReason && (
                <p className="mt-2 text-sm text-foreground">&ldquo;{app.infoSessionExcuseReason}&rdquo;</p>
              )}
              {app.infoSessionExcusedAt && (
                <p className="mt-1 text-xs text-subtle-foreground">
                  Recorded on <DateTime value={app.infoSessionExcusedAt} />.
                </p>
              )}
              {scope.all && (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <ExcuseInfoSessionButton
                    name={`${app.applicant.firstName} ${app.applicant.lastName}`}
                    currentReason={app.infoSessionExcuseReason}
                    action={excuseInfoSessionAction.bind(null, id, applicationId)}
                  />
                  <form action={clearInfoSessionExcuseAction.bind(null, id, applicationId)}>
                    <ConfirmButton label="Clear excuse" confirmLabel="Clear this excuse?" size="sm" />
                  </form>
                </div>
              )}
            </Card>
          )}
          {scope.all && (infoSession === "FLAGGED" || infoSession === "NOT_YET") && (
            <div className="flex flex-wrap items-center gap-2">
              <ExcuseInfoSessionButton
                name={`${app.applicant.firstName} ${app.applicant.lastName}`}
                currentReason={null}
                action={excuseInfoSessionAction.bind(null, id, applicationId)}
              />
            </div>
          )}
          {ownApplication && seesCommitteeCard && (
            <Card>
              <SectionHeader>Committee score</SectionHeader>
              <p className="mt-1 text-sm text-foreground-soft">
                This is your application, so its scores and who gave them are hidden from you, and you
                can&apos;t score it.
              </p>
            </Card>
          )}
          {scoreSummary && seesCommitteeCard && (
            <Card>
              <SectionHeader>Committee score</SectionHeader>
              <p className="mt-1 text-xs text-subtle-foreground">
                {formatScoreSummary(scoreSummary, coverageTarget)}
              </p>
              {offMyPile && canScore && (
                <p className="mt-2 text-xs text-subtle-foreground">
                  Not assigned to you. Your score still counts.
                </p>
              )}
              {showEveryScore && (
                <ul className="mt-2 divide-y divide-border-subtle">
                  {scoreSummary.scores.map((s) => (
                    <li key={s.id} className="py-2 text-sm text-foreground-soft">
                      <strong className="text-foreground">{s.scorer.name}</strong>: {s.score}/5
                      {s.comments && <p className="mt-0.5 break-words [overflow-wrap:anywhere]">{s.comments}</p>}
                    </li>
                  ))}
                </ul>
              )}
              {canScore && (
                <>
                  <form action={committeeScoreAction.bind(null, id, applicationId)}>
                    <FormRow className={showEveryScore ? "mt-1 border-t border-border-subtle pt-3" : "mt-3"}>
                      <RowField label="Your score" width="numeric">
                        <Select name="score" required defaultValue={myScore ? String(myScore.score) : ""}>
                          <option value="" disabled>Select…</option>
                          {[1, 2, 3, 4, 5].map((s) => (
                            <option key={s} value={s}>{s}</option>
                          ))}
                        </Select>
                      </RowField>
                      <RowField label="Comments" hint="Optional." width="grow">
                        <Input name="comments" defaultValue={myScore?.comments ?? ""} />
                      </RowField>
                      <SubmitButton size="sm" pendingLabel="Saving…">{myScore ? "Update score" : "Submit score"}</SubmitButton>
                    </FormRow>
                  </form>
                </>
              )}
            </Card>
          )}

          {canRoute && (
            <Card>
              <SectionHeader>Routing</SectionHeader>
              {app.routedDepartmentCode ? (
                <p className="mt-3 text-sm text-foreground-soft">
                  Routed to <strong className="text-foreground">{app.routedDepartmentCode}</strong>
                  {routedOffChoice && <Badge tone="warning" className="ml-2">off-choice</Badge>}
                </p>
              ) : (
                <p className="mt-3 text-sm text-muted-foreground">Not routed yet. Applicant ranked: {app.departmentChoices.join(", ") || "(none)"}.</p>
              )}
              <form action={routeAction.bind(null, id, applicationId)}>
                <FormRow className="mt-4 border-t border-border-subtle pt-4">
                  <RowField label={app.routedDepartmentCode ? "Re-route to" : "Route to"}>
                    <Select name="departmentCode" required defaultValue={app.routedDepartmentCode ?? ""}>
                      <option value="" disabled>Select…</option>
                      {app.cycle.departments.map((d) => (
                        <option key={d} value={d}>
                          {d}{app.departmentChoices.includes(d) ? " (ranked)" : ""}
                        </option>
                      ))}
                    </Select>
                  </RowField>
                  <SubmitButton size="sm" pendingLabel="Routing…">Route</SubmitButton>
                </FormRow>
              </form>
            </Card>
          )}

          {app.cycle.track === "DIRECTOR" ? (
            <Card>
              <SectionHeader>Interviews and decisions</SectionHeader>
              <p className="mt-2 text-xs text-subtle-foreground">
                For each department this applicant ranked or was offered to, extend an interview or decide without
                one. Decisions stay confidential until they are released.
              </p>
              {directorDeptRows.length > 0 && (
                <ul className="mt-3 divide-y divide-border-subtle text-sm">
                  {directorDeptRows.map((row) => (
                    <li key={row.code} className="space-y-2 py-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="text-foreground">{row.code}</strong>
                        {row.showOutcome && row.iv && row.iv.decision !== "PENDING" && (
                          <DecisionBadge decision={row.iv.decision} />
                        )}
                        {row.showOutcome && (
                          <span className="text-xs text-subtle-foreground">
                            {!row.iv
                              ? "No interview or decision yet"
                              : row.withoutInterview
                                ? "Decided without interview"
                                : row.iv.decision !== "PENDING"
                                  ? "Decided after interview"
                                  : row.iv.scheduledAt
                                    ? "Interview scheduled"
                                    : "Interview not scheduled yet"}
                          </span>
                        )}
                        {row.iv && (
                          <TextLink className="text-xs" href={`/recruitment/interviews/${row.iv.id}`}>
                            {row.withoutInterview ? "Details" : "Open interview"}
                          </TextLink>
                        )}
                      </div>
                      {row.showOutcome && row.offer && (
                        <div className="space-y-1">
                          <p className="text-xs text-subtle-foreground">
                            <Badge>Offered</Badge> Not ranked by the applicant. Offered by {row.offer.offeredBy.name} ·{" "}
                            <DateTime value={row.offer.offeredAt} />
                          </p>
                          <p className="whitespace-pre-line text-foreground-soft">&ldquo;{row.offer.reason}&rdquo;</p>
                          {/* The offer leaves an undecided, unscheduled placeholder interview for
                              the department; revoking is offered until the department acts on it.
                              The service refuses if anything more has happened since. */}
                          {scope.all && (!row.iv || (!row.underWay && row.iv.decision === "PENDING")) && (
                            <form action={revokeDirectorOfferAction.bind(null, id, applicationId, row.offer.id)}>
                              <SubmitButton size="sm" variant="outline" pendingLabel="Revoking…">Revoke offer</SubmitButton>
                            </form>
                          )}
                        </div>
                      )}
                      {row.canDecide && !row.underWay && (
                        <form action={decideWithoutInterviewAction.bind(null, id, applicationId)}>
                          <input type="hidden" name="departmentCode" value={row.code} />
                          <FormRow>
                            <RowField label="Decide without interview">
                              <Select
                                name="outcome"
                                required
                                defaultValue={row.iv && row.iv.decision !== "PENDING" ? row.iv.decision : "ACCEPT"}
                              >
                                <option value="ACCEPT">Accept</option>
                                <option value="REJECT">Reject</option>
                                <option value="WAITLIST">Waitlist</option>
                              </Select>
                            </RowField>
                            <RowField label="Notes" hint="Optional. Internal only." width="grow">
                              <Input name="notes" />
                            </RowField>
                            <SubmitButton size="sm" pendingLabel="Recording…">Record decision</SubmitButton>
                          </FormRow>
                        </form>
                      )}
                      {row.canDecide && row.underWay && row.iv?.decision === "PENDING" && (
                        <p className="text-xs text-subtle-foreground">
                          An interview is under way. Record the decision on the interview page.
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {scheduleChoices.length > 0 ? (
                <form action={scheduleInterviewAction.bind(null, id, applicationId)}>
                  <FormRow className="mt-4 border-t border-border-subtle pt-4">
                    <RowField label="Extend an interview for">
                      <Select name="departmentCode" required>
                        {scheduleChoices.map((d) => (<option key={d} value={d}>{d}</option>))}
                      </Select>
                    </RowField>
                    <SubmitButton size="sm" pendingLabel="Scheduling…">Schedule interview</SubmitButton>
                  </FormRow>
                </form>
              ) : directorDeptRows.length === 0 ? (
                <EmptyState inline className="mt-3">No eligible department to interview for in your scope.</EmptyState>
              ) : null}
              {offerChoices.length > 0 && (
                <form action={offerDirectorDepartmentAction.bind(null, id, applicationId)}>
                  <FormRow className="mt-4 border-t border-border-subtle pt-4">
                    <RowField label="Offer to a department they didn't rank">
                      <Select name="offerDepartmentCode" required defaultValue="">
                        <option value="" disabled>Select…</option>
                        {offerChoices.map((d) => (<option key={d} value={d}>{d}</option>))}
                      </Select>
                    </RowField>
                    <RowField label="Why" hint="Required. That department's directors read it." width="grow">
                      <Input name="offerReason" required maxLength={500} />
                    </RowField>
                    <SubmitButton size="sm" pendingLabel="Offering…">Offer</SubmitButton>
                  </FormRow>
                </form>
              )}
            </Card>
          ) : (
            <Card>
              <SectionHeader>Department decision</SectionHeader>
              {!app.routedDepartmentCode ? (
                app.decision !== "PENDING" ? (
                  <div className="mt-3 space-y-2">
                    <p className="text-sm text-foreground-soft">
                      This applicant was <strong className="text-foreground">{DECISION_LABELS[app.decision as keyof typeof DECISION_LABELS]}</strong> without routing.
                      {app.decisionNotes ? ` ${app.decisionNotes}` : ""}
                    </p>
                    {scope.all && (
                      <form action={reopenDecisionAction.bind(null, id, applicationId)}>
                        <SubmitButton size="sm" variant="outline" pendingLabel="Reopening…">Reopen</SubmitButton>
                      </form>
                    )}
                  </div>
                ) : app.returnedToRoutingAt ? (
                  // Handed back by a department. The lead re-routes from the routing
                  // control above; this states who declined and why so that decision
                  // is not made blind.
                  <div className="mt-3 space-y-1">
                    <p className="text-sm text-foreground-soft">
                      <strong className="text-foreground">{app.returnedFromDepartmentCode}</strong> returned this
                      applicant for re-routing on <DateTime value={app.returnedToRoutingAt} />.
                    </p>
                    {app.returnedReason && (
                      <p className="text-sm text-foreground-soft">&ldquo;{app.returnedReason}&rdquo;</p>
                    )}
                    <p className="text-xs text-subtle-foreground">
                      Route them to another department above, or reject the application.
                    </p>
                  </div>
                ) : (
                  <p className="mt-3 text-sm text-muted-foreground">Awaiting committee routing.</p>
                )
              ) : canDecideRouted ? (
                <>
                  <p className="mt-3 text-sm text-foreground-soft">
                    Routed to <strong className="text-foreground">{app.routedDepartmentCode}</strong>. Decide directly from the committee score (no interview).
                  </p>
                  {app.dualFallbackAt && (
                    <p className="mt-2 text-sm text-foreground-soft">
                      <Badge>Dual-role fallback</Badge>{" "}
                      {app.dualFallbackFromDepartmentCode ?? "The recruitment lead"} did not select this applicant
                      {declinedEarlier.length > 0 ? `, and neither did ${declinedEarlier.join(" or ")}` : ""}. They ticked
                      the {app.routedDepartmentCode} dual option, so the decision is now {app.routedDepartmentCode}&apos;s.
                    </p>
                  )}
                  {emailedAcceptance && (
                    <RescindAcceptanceNotice
                      departmentCode={app.routedDepartmentCode}
                      canRescind={scope.all}
                      action={rescindAcceptanceAction.bind(null, id, applicationId, emailedAcceptance.id)}
                    />
                  )}
                  <form action={decideRoutedAction.bind(null, id, applicationId)}>
                    <FormRow className="mt-4 border-t border-border-subtle pt-4">
                      <RowField label="Outcome">
                        <Select name="outcome" required defaultValue={app.decision === "PENDING" ? "ACCEPT" : app.decision}>
                          <option value="ACCEPT">Accept</option>
                          <option value="REJECT">
                            {rejectPassesTo ? `Reject (passes to ${rejectPassesTo}, their dual option)` : "Reject"}
                          </option>
                          <option value="WAITLIST">Waitlist</option>
                          {/* Not a decision: hands the applicant back to the
                              recruitment lead with the application still open, for
                              routing to a different department. */}
                          <option value="RETURN">Not a fit for us, return for re-routing</option>
                        </Select>
                      </RowField>
                      <RowField label="Notes" hint="Optional. On a return, this tells the recruitment lead what to do differently." width="grow">
                        <Input name="notes" />
                      </RowField>
                      <SubmitButton size="sm" pendingLabel="Recording…">Record decision</SubmitButton>
                    </FormRow>
                  </form>
                  {app.decision !== "PENDING" && app.decidedAt && (
                    <p className="mt-2 text-xs text-subtle-foreground">
                      {DECISION_LABELS[app.decision as keyof typeof DECISION_LABELS]} · recorded <DateTime value={app.decidedAt} />
                      {app.decisionNotes ? ` · ${app.decisionNotes}` : ""}
                    </p>
                  )}
                </>
              ) : (
                <p className="mt-3 text-sm text-muted-foreground">Routed to {app.routedDepartmentCode}. Waiting on the department to decide.</p>
              )}
            </Card>
          )}

          {(dualRows.length > 0 || dualChoices.length > 0) && (
            <Card>
              <SectionHeader>Dual appointment</SectionHeader>
              <p className="mt-2 text-xs text-subtle-foreground">
                {app.cycle.track === "DIRECTOR"
                  ? "Accepted by two departments, and a recruitment manager kept both."
                  : "Accepting a strong volunteer into a second department as well. A director asks; a recruitment manager approves."}
              </p>
              {dualRows.length > 0 && (
                <ul className="mt-3 space-y-3 text-sm">
                  {dualRows.map((r) => (
                    <li key={r.id} className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="text-foreground">{r.departmentCode}</strong>
                        <Badge tone={DUAL_STATUS[r.status].tone}>{DUAL_STATUS[r.status].label}</Badge>
                      </div>
                      <p className="text-xs text-subtle-foreground">
                        Asked by {r.requestedByName} · <DateTime value={r.requestedAt} />
                      </p>
                      {r.reason && <p className="whitespace-pre-line text-foreground-soft">&ldquo;{r.reason}&rdquo;</p>}
                      {r.decidedByName && r.status !== "PENDING" && (
                        <p className="text-xs text-subtle-foreground">
                          {DUAL_STATUS[r.status].label} by {r.decidedByName}
                          {r.decisionNote ? ` · ${r.decisionNote}` : ""}
                        </p>
                      )}
                      {(r.canDecide || r.canCancel) && (
                        <form action={decideDualAppointmentFromApplicantAction.bind(null, id, applicationId)} className="flex flex-wrap items-center gap-2 pt-1">
                          <input type="hidden" name="id" value={r.id} />
                          {r.canDecide && <Input name="note" placeholder="Note (optional)" className="w-40" aria-label="Note" />}
                          {r.canDecide && (
                            <SubmitButton size="sm" name="outcome" value="approve" pendingLabel="Approving…">Approve</SubmitButton>
                          )}
                          {r.canDecide && (
                            <SubmitButton size="sm" variant="outline" name="outcome" value="decline" pendingLabel="Declining…">Decline</SubmitButton>
                          )}
                          {r.canCancel && !r.canDecide && (
                            <SubmitButton size="sm" variant="outline" name="outcome" value="cancel" pendingLabel="Cancelling…">
                              {r.status === "PENDING" ? "Withdraw request" : "Cancel"}
                            </SubmitButton>
                          )}
                        </form>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {dualChoices.length > 0 && (
                <form action={requestDualAppointmentFromApplicantAction.bind(null, id, applicationId)}>
                  <FormRow className="mt-4 border-t border-border-subtle pt-4">
                    {/* Deliberately NOT name="departmentCode": the Routing card on
                        this same page already has a select by that name, and a
                        second one makes every unscoped lookup of it ambiguous --
                        which is exactly how the e2e routing helper broke. */}
                    <RowField label="Second department">
                      <Select name="dualDepartmentCode" required defaultValue={dualChoices.length === 1 ? dualChoices[0].code : ""}>
                        {dualChoices.length > 1 && <option value="" disabled>Select…</option>}
                        {dualChoices.map((d) => (
                          <option key={d.code} value={d.code}>{d.code}</option>
                        ))}
                      </Select>
                    </RowField>
                    <RowField label="Why" hint={scope.all ? "Optional for a recruitment manager." : "Required. A recruitment manager reads it."} width="grow">
                      <Input name="dualReason" required={!scope.all} />
                    </RowField>
                    <SubmitButton size="sm" pendingLabel="Saving…">{scope.all ? "Add dual appointment" : "Ask"}</SubmitButton>
                  </FormRow>
                </form>
              )}
            </Card>
          )}
        </aside>
      </div>
    </PageBody>
  );
}
