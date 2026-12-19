import { lockedCycleView } from "@/modules/recruitment/components/cycle-locked-notice";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageBody } from "@/platform/ui/page-body";
import { requirePersonSession } from "@/platform/auth/session";
import { getCycle } from "@/modules/recruitment/services/cycles";
import { listApplicantsForReview, reviewScope, awaitingRoutingCount } from "@/modules/recruitment/services/review";
import { SetBreadcrumb } from "@/platform/ui/breadcrumb-context";
import { cycleTrail } from "@/modules/recruitment/breadcrumbs";
import { PageHeader } from "@/platform/ui/page-header";
import { Table, THead, TR, TH, TD, SortableTH } from "@/platform/ui/table";
import { Badge } from "@/platform/ui/badge";
import { Pagination } from "@/platform/ui/pagination";
import { applicantTypeLabel } from "@/modules/recruitment/engine/visibility";
import { serviceGapsForCycle } from "@/modules/recruitment/services/service-gap";
import { formatScoreSummary, scoreAverage, usesCommitteeScoring } from "@/modules/recruitment/engine/scoring";
import { applicationStage, applicationStageLabel, isHandledStage } from "@/modules/recruitment/engine/application-stage";
import { can } from "@/platform/rbac/engine";
import { SpeedScoreLauncher } from "@/modules/recruitment/components/speed-score-launcher";
import { ScoringAssignmentLauncher } from "@/modules/recruitment/components/scoring-assignment-launcher";
import { scorerQueueScope } from "@/modules/recruitment/services/score-assignment";
import { myCommitteeComments } from "@/modules/recruitment/services/committee-scoring";
import {
  speedScoreAction,
  loadReviewApplicationAction,
  loadScoringPanelAction,
  setCycleScoringAction,
  bulkRejectApplicantsAction,
  bulkWaitlistApplicantsAction,
  bulkReopenApplicantsAction,
} from "./actions";
import type { SpeedScoreItem } from "@/modules/recruitment/engine/speed-score-queue";
import { rosterDecision, type RosterDecisionStatus } from "@/modules/recruitment/engine/decision-summary";
import { DecisionFilter } from "@/modules/recruitment/components/decision-filter";
import { DepartmentFilter } from "@/modules/recruitment/components/department-filter";
import {
  departmentFilterOptions,
  filterApplicantsByDepartment,
} from "@/modules/recruitment/engine/applicant-department";
import {
  filterApplicantsByQuery,
  normalizeApplicantQuery,
} from "@/modules/recruitment/engine/applicant-search";
import { NavForm } from "@/platform/ui/nav-form";
import { Input } from "@/platform/ui/input";
import { Button } from "@/platform/ui/button";
import {
  nextSortDirection,
  parseApplicantSort,
  sortApplicants,
  type ApplicantSortKey,
} from "@/modules/recruitment/engine/applicant-sort";
import { FORM_ROW, FormRow } from "@/platform/ui/form";
import { FilterField } from "@/platform/ui/filter-bar";
import { ResultCount } from "@/platform/ui/result-count";
import { ListEmpty } from "@/platform/ui/list-empty";
import { LanguageFilter } from "@/modules/recruitment/components/language-filter";
import { InfoSessionFilter } from "@/modules/recruitment/components/info-session-filter";
import { infoSessionStatuses } from "@/modules/recruitment/services/info-session-flags";
import { INFO_SESSION_BADGE } from "@/modules/recruitment/engine/info-session";
import { flaggedPersonIdsForApplicants } from "@/modules/incidents/services/disciplinary";
import {
  RosterRowCheckbox,
  RosterSelectAll,
  RosterSelection,
  type RosterSelectableRow,
} from "@/modules/recruitment/components/roster-selection";
import { rosterLanguageStatus } from "@/modules/recruitment/services/applicant-language";
import {
  EMPTY_LANGUAGE_STATUS,
  filterApplicantsByLanguage,
  languageScoreOf,
  parseLanguageFilter,
  type RosterLanguageStatus,
} from "@/modules/recruitment/engine/applicant-language";
import { SPANISH, formatSpanishScore, languageLabel, spanishScoreTone } from "@/platform/languages/catalog";

const PAGE_SIZE = 50;

const DECISION_STATUSES = new Set<RosterDecisionStatus>(["ACCEPTED", "WAITLIST", "REJECTED", "NONE"]);

/** Builds the roster's query string from scratch each time. Every roster link
 *  (sort headers, pagination) carries the full state, so no param is dropped by
 *  navigating. Page 1 and the unsorted default are left implicit. */
function rosterQuery(parts: {
  query: string | null;
  decision: string | null;
  department: string | null;
  language: string | null;
  info?: string | null;
  sort: string | null;
  dir: string | null;
  page: number | null;
}): string {
  const q = new URLSearchParams();
  if (parts.query) q.set("q", parts.query);
  if (parts.decision) q.set("decision", parts.decision);
  if (parts.department) q.set("department", parts.department);
  if (parts.language) q.set("language", parts.language);
  if (parts.info) q.set("info", parts.info);
  if (parts.sort && parts.dir) {
    q.set("sort", parts.sort);
    q.set("dir", parts.dir);
  }
  if (parts.page && parts.page > 1) q.set("page", String(parts.page));
  const s = q.toString();
  return s ? `?${s}` : "";
}

export default async function ApplicantsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ page?: string; q?: string; decision?: string; department?: string; language?: string; info?: string; sort?: string; dir?: string }> }) {
  const { id } = await params;
  const { page: pageParam, q: queryParam, decision: decisionParam, department: departmentParam, language: languageParam, info: infoParam, sort: sortParam, dir: dirParam } = await searchParams;
  const [person, cycle] = await Promise.all([requirePersonSession(), getCycle(id)]);
  if (!cycle) notFound();
  const locked = await lockedCycleView(id);
  if (locked) return locked;
  const apps = await listApplicantsForReview(id, person.personId);
  // Only meaningful when the scoped list came back empty; see awaitingRoutingCount.
  const unrouted = apps.length === 0 ? await awaitingRoutingCount(id, person.personId) : 0;
  const [scope, canScorePerm, canOpenOverview, queueScope] = await Promise.all([
    reviewScope(person.personId),
    can(person.personId, "recruitment.score"),
    // This page admits committee scorers and scoped reviewers who lack
    // recruitment.access, but the cycle overview enforces it, so the breadcrumb
    // must not offer them a link that bounces to /no-access.
    can(person.personId, "recruitment.access"),
    // Which applications, if any, were divided out to this viewer. `pooled` is
    // false on a cycle that never set a scorer pool, and the queue below then
    // behaves exactly as it did before assignments existed.
    scorerQueueScope(id, person.personId),
  ]);
  const canScore = scope.all || canScorePerm;
  // Volunteer cycles only. A director cycle is never committee-scored, so it gets
  // no speed-score queue, no scorer-pool launcher and no Committee avg column.
  const committeeScoring = usesCommitteeScoring(cycle.track);
  // The viewer's own saved comments, which the speed-score modal starts each
  // comment box from. Read on its own rather than through the roster query, which
  // would put every reviewer's comments in front of every scorer.
  const myComments = canScore && committeeScoring ? await myCommitteeComments(id, person.personId) : new Map<string, string | null>();
  // Null on a cycle with no scorer pool. The column default would otherwise
  // read as a target nobody set and mark every under-two row short.
  const coverageTarget = queueScope.pooled ? cycle.scoresPerApplication : null;
  // Who is coming back after sitting terms out. Batched for the whole roster
  // (see serviceGapsForCycle) rather than per row: the Type column says
  // "Renewal" for a continuous returner and a lapsed one alike, and which of the
  // two an applicant is changes how the row reads.
  const serviceGaps = await serviceGapsForCycle(
    apps.map((a) => a.applicant.applicantPersonId).filter((p): p is string => Boolean(p)),
    cycle.termId,
  );
  // What the interpreting department has recorded for this roster, in one read
  // for the whole page (see services/applicant-language.ts). `inLane` is false
  // on a cycle whose departments do not assess before accepting, and the column,
  // its filter and its sort header all stay off the page in that case rather
  // than drawing a column of dashes.
  const language = await rosterLanguageStatus(apps);
  const languageStatusFor = (applicationId: string): RosterLanguageStatus =>
    language.byApplicationId.get(applicationId) ?? EMPTY_LANGUAGE_STATUS;
  // Attached to the row so the Language column sorts through the same
  // comparator as every other column, rather than needing its own pass.
  const rows = apps.map((a) => ({ ...a, languageScore: languageScoreOf(languageStatusFor(a.id)) }));
  // Derived once, used by the speed-score queue and the Stage column alike, so
  // the two can never disagree about where an application sits.
  const stageOf = (a: (typeof apps)[number]) =>
    applicationStage({
      track: cycle.track,
      scoreCount: a.committeeScores.length,
      routedDepartmentCode: a.routedDepartmentCode,
      returnedToRoutingAt: a.returnedToRoutingAt,
      applicationDecision: a.decision,
      interviews: a.interviews,
    });
  const speedItems: SpeedScoreItem[] = canScore && committeeScoring
    ? apps
        .filter((a) => !a.isOwnApplication) // never queue your own application, linked to your account or not
        // Already with a department, in interviews, or decided: a committee score
        // changes nothing for them. Renewals and first-choice auto-route
        // departments are routed AT SUBMISSION and documented as skipping
        // committee scoring (submissions.ts), so without this they filled the
        // queue with work that must never be done -- on a renewal-heavy cycle,
        // most of it.
        .filter((a) => !isHandledStage(stageOf(a)))
        // On a pooled cycle you get your own pile and nobody else's. That is
        // the whole point: nobody should have to read every application to
        // produce an average over a few of them.
        .filter((a) => !queueScope.pooled || queueScope.assignedIds.has(a.id))
        .map((a) => ({
          applicationId: a.id,
          name: `${a.applicant.firstName} ${a.applicant.lastName}`,
          typeLabel: applicantTypeLabel(a.applicantType),
          myScore: a.committeeScores.find((c) => c.scorerId === person.personId)?.score ?? null,
          myComment: myComments.get(a.id) ?? null,
        }))
    : [];
  const decisionFilter = decisionParam && DECISION_STATUSES.has(decisionParam as RosterDecisionStatus)
    ? (decisionParam as RosterDecisionStatus)
    : null;
  // Options come off the unfiltered roster so the Department menu holds still
  // while the Decision filter moves, and so a hand-edited ?department= that no
  // row answers for falls back to no filter rather than an empty table.
  const departmentOptions = departmentFilterOptions(apps);
  const departmentFilter = departmentParam && departmentOptions.includes(departmentParam)
    ? departmentParam
    : null;
  const query = normalizeApplicantQuery(queryParam);
  const languageFilter = parseLanguageFilter(languageParam);
  // Info-session attendance, for the whole roster in two queries. Empty on a
  // cycle with no info sessions, and the badge, filter and count stay off the
  // page in that case.
  const infoSessions = await infoSessionStatuses(id, apps);
  // Do-not-rehire, for the whole roster in one query. Advisory, like the notice
  // on the application itself: a badge for the reviewer, never a filter.
  const rehireFlagged = await flaggedPersonIdsForApplicants(
    apps.map((a) => ({ id: a.applicantId, applicantPersonId: a.applicant.applicantPersonId, emailLower: a.applicant.emailLower })),
  );
  const infoFilter = infoSessions.phase !== "NONE" && infoParam === "flagged" ? "flagged" : null;
  const byDecision = decisionFilter
    ? rows.filter((a) => rosterDecision({ acceptances: a.acceptances, applicationDecision: a.decision, interviews: a.interviews, dualAppointments: a.dualAppointments }).status === decisionFilter)
    : rows;
  // "Awaiting assessment" is the filter this column exists for: it is how a
  // lead finds everyone the interpreting department still owes a verdict on,
  // which is the cohort they then decide together with the bulk bar.
  const byInfo = infoFilter
    ? byDecision.filter((a) => infoSessions.byApplicationId.get(a.id) === "FLAGGED")
    : byDecision;
  // Assessment filters only mean something on a roster in the interpreting
  // lane; the Spanish filters read the applicant's own answers and work anywhere.
  const effectiveLanguageFilter =
    !language.inLane && (languageFilter === "awaiting" || languageFilter === "assessed") ? null : languageFilter;
  const byLanguage = filterApplicantsByLanguage(byInfo, (a) => languageStatusFor(a.id), effectiveLanguageFilter, (a) => a);
  // Search last in the chain, on the same rows the count and the pager read, so
  // "3 applicants" is always the number of rows the search actually returned.
  const filtered = filterApplicantsByQuery(filterApplicantsByDepartment(byLanguage, departmentFilter), query);
  const sort = parseApplicantSort(sortParam, dirParam);
  // Sort after filtering and before slicing, so page boundaries stay correct.
  const sorted = sort ? sortApplicants(filtered, sort, cycle.track) : filtered;
  const pageCount = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const page = Math.min(Math.max(1, Number(pageParam) || 1), pageCount);
  const pageApps = sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  // What each row on screen may be decided in bulk, resolved here so a control
  // is only offered for something this viewer can actually do. Reject and
  // Reopen are review_all-only (the services enforce it); a director may
  // waitlist an applicant routed to a department they direct. An emailed
  // acceptance or the viewer's own application is out of bounds for all three,
  // and once decisions are released nothing can be reopened. This is an
  // optimistic filter, not the authority: every service re-checks, and an
  // onboarding contract (which the roster does not load) still comes back as a
  // reported skip.
  const myDepartments = new Set(scope.departmentCodes);
  const decisionsReleased = cycle.decisionsReleasedAt != null;
  const selectableRows: RosterSelectableRow[] =
    cycle.track !== "VOLUNTEER"
      ? []
      : pageApps.map((a) => {
          const status = rosterDecision({ acceptances: a.acceptances, applicationDecision: a.decision, interviews: a.interviews, dualAppointments: a.dualAppointments }).status;
          const blocked = a.isOwnApplication || a.acceptances.some((x) => x.emailedAt !== null);
          const routedToMine =
            a.routedDepartmentCode !== null && (scope.all || myDepartments.has(a.routedDepartmentCode));
          return {
            applicationId: a.id,
            name: `${a.applicant.firstName} ${a.applicant.lastName}`,
            canReject: !blocked && scope.all && status !== "REJECTED",
            canWaitlist: !blocked && routedToMine && status !== "WAITLIST",
            canReopen: !blocked && scope.all && !decisionsReleased && status !== "NONE",
          };
        });
  const canBulk = selectableRows.some((r) => r.canReject || r.canWaitlist || r.canReopen);
  const sortHref = (key: ApplicantSortKey) =>
    // Omitting page returns to page 1, matching how DecisionFilter drops it.
    `/recruitment/cycles/${id}/applicants${rosterQuery({
      query,
      decision: decisionFilter,
      department: departmentFilter,
      language: effectiveLanguageFilter,
      info: infoFilter,
      sort: key,
      dir: nextSortDirection(sort, key),
      page: null,
    })}`;
  return (
    <PageBody>
      <SetBreadcrumb
        trail={cycleTrail({
          canOpenOverview,
          cycleId: id,
          cycleTitle: cycle.title,
          section: { label: "Applicants", slug: "applicants" },
        })}
      />
      {/* Through PageHeader's own action slot rather than a flex row wrapping
          it. The wrapper made the h1, the description and these launchers three
          siblings competing for one line, so the description wrapped under a
          heading that was no longer above it. The slot is what every other page
          puts its controls in. */}
      <PageHeader
        title="Applicants"
        description={cycle.title}
        action={
          <div className="flex flex-wrap items-center gap-2">
          {scope.all && committeeScoring && (
            <ScoringAssignmentLauncher
              cycleId={id}
              onLoad={loadScoringPanelAction}
              onSave={setCycleScoringAction}
            />
          )}
          {canScore && speedItems.length > 0 && (
            <SpeedScoreLauncher
              items={speedItems}
              onScore={speedScoreAction}
              onLoad={loadReviewApplicationAction}
            />
          )}
          </div>
        }
      />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <FormRow>
          {/* The other filters are selects that navigate on change; a search box
              cannot be, or it would push a navigation per keystroke. This is a
              GET form, so Enter submits. The hidden inputs keep the decision and
              department filters and the sort from being dropped by searching;
              `page` is deliberately absent, since the old page number may not
              exist in the narrowed result. */}
          <NavForm className={FORM_ROW}>
            {decisionFilter && <input type="hidden" name="decision" value={decisionFilter} />}
            {departmentFilter && <input type="hidden" name="department" value={departmentFilter} />}
            {infoFilter && <input type="hidden" name="info" value={infoFilter} />}
            {sort && <input type="hidden" name="sort" value={sort.key} />}
            {sort && <input type="hidden" name="dir" value={sort.dir} />}
            {/* Labelled like every other filter row in the app. The two
                controls beside this one (DecisionFilter, DepartmentFilter)
                already carry visible labels, so this row was labelling two of
                three. The aria-label stays: it is the fuller name, and the
                visible word is a substring of it. */}
            <FilterField label="Search" width="grow">
              <Input
                name="q"
                type="search"
                defaultValue={query ?? ""}
                placeholder="Name or email"
                aria-label="Search applicants by name or email"
              />
            </FilterField>
            <Button type="submit" variant="outline" size="sm">
              Search
            </Button>
          </NavForm>
          <DecisionFilter />
          <DepartmentFilter options={departmentOptions} />
          <LanguageFilter assessments={language.inLane} />
          {infoSessions.phase !== "NONE" && <InfoSessionFilter />}
        </FormRow>
        <ResultCount total={filtered.length} noun="applicant" />
      </div>
      {/* Always mounted, not gated on canBulk: the provider draws its bar only
          when a row on screen can actually be acted on, and each row's checkbox
          renders nothing unless that row can. */}
      <RosterSelection
        rows={selectableRows}
        onBulkReject={bulkRejectApplicantsAction.bind(null, id)}
        onBulkWaitlist={bulkWaitlistApplicantsAction.bind(null, id)}
        onBulkReopen={bulkReopenApplicantsAction.bind(null, id)}
      >
      <Table>
        <THead>
          <tr>
            {canBulk && (
              <TH className="w-10">
                <RosterSelectAll />
              </TH>
            )}
            <SortableTH columnKey="name" active={sort} hrefFor={sortHref}>Name</SortableTH>
            <SortableTH columnKey="email" active={sort} hrefFor={sortHref}>Email</SortableTH>
            <SortableTH columnKey="type" active={sort} hrefFor={sortHref}>Type</SortableTH>
            {committeeScoring && (
              <SortableTH columnKey="score" active={sort} hrefFor={sortHref}>Committee avg</SortableTH>
            )}
            {language.inLane && (
              <SortableTH columnKey="language" active={sort} hrefFor={sortHref}>Language</SortableTH>
            )}
            <SortableTH columnKey="stage" active={sort} hrefFor={sortHref}>Stage</SortableTH>
            <SortableTH columnKey="ranked" active={sort} hrefFor={sortHref}>Ranked</SortableTH>
            <SortableTH columnKey="decision" active={sort} hrefFor={sortHref}>Decision</SortableTH>
          </tr>
        </THead>
        <tbody>
          {pageApps.map((a) => {
            const d = rosterDecision({ acceptances: a.acceptances, applicationDecision: a.decision, interviews: a.interviews, dualAppointments: a.dualAppointments });
            // A dual appointment still in play: asked for (pending) or agreed (approved).
            const dual = a.dualAppointments.find((x) => x.status === "PENDING" || x.status === "APPROVED");
            const gap = a.applicant.applicantPersonId ? serviceGaps.get(a.applicant.applicantPersonId) : undefined;
            return (
              <TR key={a.id}>
                {canBulk && (
                  <TD>
                    <RosterRowCheckbox
                      applicationId={a.id}
                      name={`${a.applicant.firstName} ${a.applicant.lastName}`}
                    />
                  </TD>
                )}
                <TD>
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <Link
                      className="font-medium text-foreground hover:text-brand-fg"
                      href={`/recruitment/cycles/${id}/applicants/${a.id}`}
                    >
                      {a.applicant.firstName} {a.applicant.lastName}
                    </Link>
                    {/* Recruited by invite link rather than through the open
                        form, which usually means the application arrived after
                        the deadline. Reviewers are otherwise given no way to
                        tell, and it changes how the application reads. */}
                    {a.invited && (
                      <Badge tone="brand" title="Applied through an invitation link">
                        Invited
                      </Badge>
                    )}
                    {(() => {
                      const status = infoSessions.byApplicationId.get(a.id);
                      const badge = status ? INFO_SESSION_BADGE[status] : null;
                      return badge ? <Badge tone={badge.tone}>{badge.label}</Badge> : null;
                    })()}
                    {rehireFlagged.has(a.applicantId) && (
                      <Badge tone="warning" title="Flagged do-not-rehire. Open the application for the note and who set it.">
                        Do not rehire
                      </Badge>
                    )}
                    {dual && (
                      <Badge
                        tone={dual.status === "APPROVED" ? "success" : "warning"}
                        title={dual.status === "APPROVED" ? `Also accepted into ${dual.departmentCode} as a dual appointment` : `${dual.departmentCode} asked for a dual appointment`}
                      >
                        {dual.status === "APPROVED" ? `Dual: ${dual.departmentCode}` : `Dual requested: ${dual.departmentCode}`}
                      </Badge>
                    )}
                  </span>
                </TD>
                <TD className="text-foreground-soft">{a.applicant.email}</TD>
                <TD className="text-foreground-soft">
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    {applicantTypeLabel(a.applicantType)}
                    {/* "Renewal" alone hides the difference between someone who
                        worked last Saturday and someone back after a year off.
                        The detail page names the terms; this is the triage cue. */}
                    {gap && gap.missedTerms.length > 0 && (
                      <Badge
                        tone="warning"
                        title={`Last on the roster in ${gap.lastTerm.name}; not a member for ${gap.missedTerms
                          .map((t) => t.name)
                          .join(", ")}`}
                      >
                        {gap.missedTerms.length === 1
                          ? "1 term off"
                          : `${gap.missedTerms.length} terms off`}
                      </Badge>
                    )}
                  </span>
                </TD>
                {committeeScoring && (
                  <TD className="whitespace-nowrap text-foreground-soft">
                    {/* One line: "Not yet scored · 0 of 4" wrapped in every row,
                        doubling the table's height for a short label.
                        The target turns "3.7 avg" into "3.7 avg · 2 of 3
                        reviewers" while a row is short, because speed routing
                        ranks an average over two reads against one over three.
                        The viewer's own application arrives with no scores
                        (listApplicantsForReview), and says so rather than
                        reading as "Not yet scored". */}
                    {a.isOwnApplication
                      ? "Hidden: your application"
                      : formatScoreSummary(scoreAverage(a.committeeScores.map((c) => c.score)), coverageTarget)}
                  </TD>
                )}
                {language.inLane && (
                  <TD>
                    <LanguageCell status={languageStatusFor(a.id)} />
                  </TD>
                )}
                <TD>
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <Badge>{applicationStageLabel[stageOf(a)]}</Badge>
                    {/* A rejection passed this applicant to a dual-role department
                        they ticked (planDualFallback in services/routing.ts), so
                        the department now deciding should know why it has them. */}
                    {a.dualFallbackAt && a.routedDepartmentCode && (
                      <Badge title={`Passed to ${a.routedDepartmentCode} after a rejection, as their dual option`}>
                        Dual fallback
                      </Badge>
                    )}
                  </span>
                </TD>
                <TD className="text-foreground-soft">
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    {a.departmentChoices.join(", ")}
                    {/* Once routed, the routed department -- not the ranked ones
                        -- is what this row answers for, and routing off the
                        ranked choices is legal. Without this the Department
                        filter looks broken: a row routed to PCAR that ranked
                        SCTP shows up under PCAR with "SCTP" in this cell. */}
                    {a.routedDepartmentCode && (
                      <Badge tone="brand" title={`Routed to ${a.routedDepartmentCode}`}>
                        Routed: {a.routedDepartmentCode}
                      </Badge>
                    )}
                    {/* Director track: a department the applicant did not rank,
                        offered by a lead (services/director-offers.ts). Shown to
                        that department and to leads, like on the detail page. */}
                    {a.directorDepartmentOffers
                      .filter((o) => scope.all || myDepartments.has(o.departmentCode))
                      .map((o) => (
                        <Badge key={o.departmentCode} title={`Offered to ${o.departmentCode} by a recruitment lead`}>
                          Offered: {o.departmentCode}
                        </Badge>
                      ))}
                  </span>
                </TD>
                <TD>
                  {/* No decision is an absence, not a status: the house "-"
                      rather than a grey "None" badge in every undecided row. */}
                  {d.status === "NONE" ? (
                    <span className="text-subtle-foreground">-</span>
                  ) : (
                    <Badge tone={d.tone}>{d.label}</Badge>
                  )}
                </TD>
              </TR>
            );
          })}
          {filtered.length === 0 && (
            <TR>
              <TD colSpan={6 + (committeeScoring ? 1 : 0) + (canBulk ? 1 : 0) + (language.inLane ? 1 : 0)} className="py-10 text-center text-subtle-foreground">
                {/* The filtered case goes through ListEmpty so it says the same
                    thing every other filtered list in the app says. The two
                    non-filtered branches stay bespoke: they carry scope
                    information ("N waiting to be routed") that no shared copy
                    can express. */}
                {apps.length > 0 ? (
                  <ListEmpty filtered noun="applicants" />
                ) : (
                  unrouted > 0
                    ? `No applicants in your review scope yet. ${unrouted} submitted ${unrouted === 1 ? "application is" : "applications are"} waiting to be routed to a department, and will appear here once ${unrouted === 1 ? "it reaches" : "they reach"} yours.`
                    : "No applicants in your review scope."
                )}
              </TD>
            </TR>
          )}
        </tbody>
      </Table>
      </RosterSelection>
      <Pagination
        page={page}
        pageCount={pageCount}
        hrefFor={(p) =>
          `/recruitment/cycles/${id}/applicants${rosterQuery({
            query,
            decision: decisionFilter,
            department: departmentFilter,
            language: effectiveLanguageFilter,
            info: infoFilter,
            sort: sort?.key ?? null,
            dir: sort?.dir ?? null,
            page: p,
          })}`
        }
      />
    </PageBody>
  );
}

/**
 * One row's language verdicts, as the interpreting department left them.
 *
 * "Awaiting" reads as a word rather than as an empty cell, because it is the
 * state the department filters and acts on: an applicant nobody has assessed is
 * the reason this column was asked for. The three verdict states are kept
 * apart for the reason LanguageAssessmentCard documents on the detail page --
 * an imported history row can carry a human's involvement with no recorded
 * yes/no outcome, and that must never render as a verdict nobody made.
 *
 * Only Spanish carries a 1-5 score (see the catalog), so only Spanish takes the
 * score's tone; another language shows the outcome alone.
 */
function LanguageCell({ status }: { status: RosterLanguageStatus }) {
  if (status.entries.length === 0) return <span className="text-subtle-foreground">-</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {status.entries.map(({ language: code, verdict }) => {
        const label = languageLabel(code);
        if (!verdict) {
          return (
            <Badge key={code} title={`${label}: no verdict on file yet`}>
              {label}: awaiting
            </Badge>
          );
        }
        if (verdict.verified === null) {
          return (
            <Badge key={code} title={`${label}: assessed, but no outcome was recorded`}>
              {label}: no outcome
            </Badge>
          );
        }
        if (!verdict.verified) {
          return (
            <Badge key={code} tone="critical" title={`${label}: not verified`}>
              {label}: not verified
            </Badge>
          );
        }
        const scored = code === SPANISH && verdict.score !== null;
        return (
          <Badge
            key={code}
            tone={scored ? spanishScoreTone(verdict.score) : "success"}
            title={scored ? `${label}: verified, scored ${formatSpanishScore(verdict.score, null)} out of 5` : `${label}: verified`}
          >
            {label}: {scored ? formatSpanishScore(verdict.score, null) : "verified"}
          </Badge>
        );
      })}
    </span>
  );
}
