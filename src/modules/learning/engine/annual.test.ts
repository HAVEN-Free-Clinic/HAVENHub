import { expect, it } from "vitest";
import { annualExpiresAt, annualStatus, currentAnnualRow, isAnnualCompletionCurrent, isExpiredAnnualCompletion } from "./annual";

const done = (iso: string) => ({ lessonStatus: "completed", completedAt: new Date(iso) });
const open = (lessonStatus: string | null = "incomplete") => ({ lessonStatus, completedAt: null });

it("a pass expires on the same calendar day 12 months later", () => {
  expect(annualExpiresAt(new Date("2026-03-15T14:00:00Z")).toISOString()).toBe("2027-03-15T14:00:00.000Z");
});

it("a pass counts up to, but not at, its expiry instant", () => {
  const passed = new Date("2026-03-15T14:00:00Z");
  expect(isAnnualCompletionCurrent(passed, new Date("2027-03-15T13:59:59Z"))).toBe(true);
  expect(isAnnualCompletionCurrent(passed, new Date("2027-03-15T14:00:00Z"))).toBe(false);
});

it("a completed row with no date counts rather than blocking on a missing timestamp", () => {
  expect(isAnnualCompletionCurrent(null, new Date("2030-01-01"))).toBe(true);
  expect(isExpiredAnnualCompletion({ completedAt: null }, new Date("2030-01-01"))).toBe(false);
});

it("annualStatus: no rows is NOT_STARTED", () => {
  expect(annualStatus([], new Date("2026-12-10"))).toBe("NOT_STARTED");
});

it("annualStatus: a pass from the last 12 months is COMPLETE", () => {
  expect(annualStatus([done("2026-06-01")], new Date("2026-12-10"))).toBe("COMPLETE");
});

it("annualStatus: a pass older than 12 months is due again (NOT_STARTED)", () => {
  expect(annualStatus([done("2025-06-01")], new Date("2026-12-10"))).toBe("NOT_STARTED");
});

it("annualStatus: an expired pass plus a new open attempt reads IN_PROGRESS", () => {
  expect(annualStatus([done("2025-06-01"), open()], new Date("2026-12-10"))).toBe("IN_PROGRESS");
});

it("annualStatus: a current pass wins over an open row, in any order", () => {
  expect(annualStatus([open(), done("2026-06-01")], new Date("2026-12-10"))).toBe("COMPLETE");
  expect(annualStatus([done("2026-06-01"), open()], new Date("2026-12-10"))).toBe("COMPLETE");
});

it("currentAnnualRow picks the newest current pass", () => {
  const older = done("2026-02-01");
  const newer = done("2026-09-01");
  expect(currentAnnualRow([older, newer], new Date("2026-12-10"))).toBe(newer);
});

it("isExpiredAnnualCompletion is false for an open attempt and for a current pass", () => {
  const now = new Date("2026-12-10");
  expect(isExpiredAnnualCompletion(open(), now)).toBe(false);
  expect(isExpiredAnnualCompletion(done("2026-06-01"), now)).toBe(false);
  expect(isExpiredAnnualCompletion(done("2025-06-01"), now)).toBe(true);
  expect(isExpiredAnnualCompletion(null, now)).toBe(false);
});
