import { expect, it } from "vitest";
import { courseHasContent, coursesForMember, coursesRequiredForClearance, coursesSatisfiableInTerm, kindMatchesAudience, splitByRecurrence, toAssignable, type AssignableCourse, type MemberMembership } from "./assignment";

const course = (over: Partial<AssignableCourse> & { id: string }): AssignableCourse => ({
  isActive: true,
  assignToAll: false,
  departmentIds: [],
  hasPackage: true,
  isMakeup: false,
  audience: "EVERYONE",
  ...over,
});
const vol = (departmentId: string): MemberMembership => ({ departmentId, kind: "VOLUNTEER" });
const dir = (departmentId: string): MemberMembership => ({ departmentId, kind: "DIRECTOR" });

const courses: AssignableCourse[] = [
  course({ id: "all", assignToAll: true }),
  course({ id: "srhd", departmentIds: ["d-srhd"] }),
  course({ id: "pharm", departmentIds: ["d-pharm"] }),
  course({ id: "draft" }),
  course({ id: "inactive", assignToAll: true, isActive: false }),
];

it("includes assignToAll courses for any member", () => {
  expect(coursesForMember({ courses, memberships: [vol("d-pharm")] })).toContain("all");
});

it("includes a course assigned to a department the member belongs to", () => {
  expect(coursesForMember({ courses, memberships: [vol("d-srhd")] })).toContain("srhd");
});

it("excludes courses for departments the member is not in", () => {
  expect(coursesForMember({ courses, memberships: [vol("d-srhd")] })).not.toContain("pharm");
});

it("excludes draft courses (active, no departments, not assignToAll)", () => {
  expect(coursesForMember({ courses, memberships: [vol("d-srhd")] })).not.toContain("draft");
});

it("excludes inactive courses even when assignToAll", () => {
  expect(coursesForMember({ courses, memberships: [vol("d-srhd")] })).not.toContain("inactive");
});

it("returns ids with no duplicates when a course matches multiple departments", () => {
  const multi: AssignableCourse[] = [course({ id: "x", departmentIds: ["a", "b"] })];
  expect(coursesForMember({ courses: multi, memberships: [vol("a"), vol("b")] })).toEqual(["x"]);
});

it("excludes a course with no uploaded package even when assignToAll", () => {
  const list: AssignableCourse[] = [
    course({ id: "ready", assignToAll: true }),
    course({ id: "nopackage", assignToAll: true, hasPackage: false }),
  ];
  const ids = coursesForMember({ courses: list, memberships: [vol("d-any")] });
  expect(ids).toContain("ready");
  expect(ids).not.toContain("nopackage");
});

it("assigns a DIRECTORS course only to a director in the assigned department", () => {
  const list = [course({ id: "dir-srhd", departmentIds: ["d-srhd"], audience: "DIRECTORS" })];
  expect(coursesForMember({ courses: list, memberships: [dir("d-srhd")] })).toEqual(["dir-srhd"]);
  expect(coursesForMember({ courses: list, memberships: [vol("d-srhd")] })).toEqual([]);
});

it("assigns a VOLUNTEERS course only to a volunteer in the assigned department", () => {
  const list = [course({ id: "vol-srhd", departmentIds: ["d-srhd"], audience: "VOLUNTEERS" })];
  expect(coursesForMember({ courses: list, memberships: [vol("d-srhd")] })).toEqual(["vol-srhd"]);
  expect(coursesForMember({ courses: list, memberships: [dir("d-srhd")] })).toEqual([]);
});

it("an assignToAll DIRECTORS course reaches a director in any department", () => {
  const list = [course({ id: "all-dir", assignToAll: true, audience: "DIRECTORS" })];
  expect(coursesForMember({ courses: list, memberships: [dir("d-any")] })).toEqual(["all-dir"]);
  expect(coursesForMember({ courses: list, memberships: [vol("d-any")] })).toEqual([]);
});

it("mixed membership: a dept-A DIRECTORS course skips a volunteer-in-A who directs B", () => {
  const list = [course({ id: "dirA", departmentIds: ["A"], audience: "DIRECTORS" })];
  expect(coursesForMember({ courses: list, memberships: [vol("A"), dir("B")] })).toEqual([]);
});

it("mixed membership: an assignToAll DIRECTORS course reaches someone who directs any dept", () => {
  const list = [course({ id: "allDir", assignToAll: true, audience: "DIRECTORS" })];
  expect(coursesForMember({ courses: list, memberships: [vol("A"), dir("B")] })).toEqual(["allDir"]);
});

it("EVERYONE course reaches both directors and volunteers in the department", () => {
  const list = [course({ id: "evrA", departmentIds: ["A"], audience: "EVERYONE" })];
  expect(coursesForMember({ courses: list, memberships: [vol("A")] })).toEqual(["evrA"]);
  expect(coursesForMember({ courses: list, memberships: [dir("A")] })).toEqual(["evrA"]);
});

it("excludes an assignToAll course from a person with no active membership", () => {
  // Org-wide means all departments; a person in no department is not a member,
  // so they are assigned nothing. This matches the completion dashboard, which
  // only ever lists people who hold a TermMembership.
  const list = [course({ id: "all", assignToAll: true, audience: "EVERYONE" })];
  expect(coursesForMember({ courses: list, memberships: [] })).toEqual([]);
});

it("splitByRecurrence buckets PER_TERM and ONCE ids separately, defaulting anything else to unscoped", () => {
  const list = [
    { id: "a", recurrence: "ONCE" as const },
    { id: "b", recurrence: "PER_TERM" as const },
    { id: "c", recurrence: "PER_TERM" as const },
  ];
  expect(splitByRecurrence(list)).toEqual({ onceIds: ["a"], perTermIds: ["b", "c"], annualIds: [] });
});

it("splitByRecurrence puts ANNUAL ids in their own bucket, never in onceIds", () => {
  const list = [
    { id: "a", recurrence: "ONCE" as const },
    { id: "y", recurrence: "ANNUAL" as const },
    { id: "t", recurrence: "PER_TERM" as const },
  ];
  expect(splitByRecurrence(list)).toEqual({ onceIds: ["a"], perTermIds: ["t"], annualIds: ["y"] });
});

it("coursesRequiredForClearance drops courses that do not count toward clearance", () => {
  const list = [
    { id: "req", countsForClearance: true },
    { id: "opt", countsForClearance: false },
  ];
  expect(coursesRequiredForClearance(list).map((c) => c.id)).toEqual(["req"]);
});

it("splitByRecurrence returns empty buckets for an empty course list", () => {
  expect(splitByRecurrence([])).toEqual({ onceIds: [], perTermIds: [], annualIds: [] });
});

it("kindMatchesAudience maps plural audiences to singular kinds", () => {
  expect(kindMatchesAudience("DIRECTOR", "DIRECTORS")).toBe(true);
  expect(kindMatchesAudience("VOLUNTEER", "DIRECTORS")).toBe(false);
  expect(kindMatchesAudience("VOLUNTEER", "EVERYONE")).toBe(true);
  expect(kindMatchesAudience("DIRECTOR", "EVERYONE")).toBe(true);
  expect(kindMatchesAudience("DIRECTOR", "VOLUNTEERS")).toBe(false);
  expect(kindMatchesAudience("VOLUNTEER", "VOLUNTEERS")).toBe(true);
});

// Audit 14 (L1): a SCORM commit carries no term, so persistScoCmi always records
// against the ACTIVE term. A PER_TERM course therefore has no way to be completed
// FOR any other term, and asserting it as outstanding there is a requirement
// nobody can clear.
it("coursesSatisfiableInTerm keeps everything for the active term", () => {
  const list = [{ id: "a", recurrence: "ONCE" as const }, { id: "b", recurrence: "PER_TERM" as const }];
  expect(coursesSatisfiableInTerm(list, true)).toEqual(list);
});

it("coursesSatisfiableInTerm drops PER_TERM courses for a non-active term, keeping ONCE", () => {
  const list = [{ id: "a", recurrence: "ONCE" as const }, { id: "b", recurrence: "PER_TERM" as const }];
  expect(coursesSatisfiableInTerm(list, false)).toEqual([{ id: "a", recurrence: "ONCE" }]);
});

it("never assigns a training makeup course, whatever its scope", () => {
  const list: AssignableCourse[] = [
    course({ id: "ordinary", assignToAll: true }),
    course({ id: "makeup", assignToAll: true, isMakeup: true }),
  ];
  const ids = coursesForMember({ courses: list, memberships: [vol("d-any")] });
  expect(ids).toEqual(["ordinary"]);
});

it("courseHasContent reads a SCORM package or a ready VIDEO course", () => {
  expect(courseHasContent({ kind: "SCORM", scormEntryHref: "index.html", videoReady: false })).toBe(true);
  expect(courseHasContent({ kind: "SCORM", scormEntryHref: null, videoReady: true })).toBe(false);
  expect(courseHasContent({ kind: "VIDEO", scormEntryHref: null, videoReady: true })).toBe(true);
  expect(courseHasContent({ kind: "VIDEO", scormEntryHref: null, videoReady: false })).toBe(false);
});

it("toAssignable maps a course row, flagging a makeup course and VIDEO readiness", () => {
  const row = {
    id: "c1",
    isActive: true,
    assignToAll: true,
    audience: "EVERYONE" as const,
    kind: "VIDEO" as const,
    scormEntryHref: null,
    videoReady: true,
    makeupForCycleId: "cycle-1",
    departments: [{ departmentId: "d1" }],
  };
  expect(toAssignable(row)).toEqual({
    id: "c1",
    isActive: true,
    assignToAll: true,
    departmentIds: ["d1"],
    hasPackage: true,
    audience: "EVERYONE",
    isMakeup: true,
  });
});
