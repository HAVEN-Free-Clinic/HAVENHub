import { describe, it, expect } from "vitest";
import { cycleNavItems } from "./cycle-nav";

const CYCLE_ID = "cyc_123";

describe("cycleNavItems", () => {
  it("shows Subcommittees and not Interviews for a full-permission VOLUNTEER cycle", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: true, canManage: true, canReviewAll: true });
    const labels = items.map((i) => i.label);
    expect(labels).toContain("Subcommittees");
    expect(labels).not.toContain("Interviews");
  });

  it("shows Interviews and not Subcommittees for a full-permission DIRECTOR cycle", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "DIRECTOR", canAccess: true, canManage: true, canReviewAll: true });
    const labels = items.map((i) => i.label);
    expect(labels).toContain("Interviews");
    expect(labels).not.toContain("Subcommittees");
  });

  it("hides Form, Contract, Emails, and Quiz when canManage is false", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: true, canManage: false, canReviewAll: true });
    const labels = items.map((i) => i.label);
    expect(labels).not.toContain("Form");
    expect(labels).not.toContain("Contract");
    expect(labels).not.toContain("Emails");
    expect(labels).not.toContain("Quiz");
  });

  it("hides Decisions and Onboarding when canReviewAll is false", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: true, canManage: true, canReviewAll: false });
    const labels = items.map((i) => i.label);
    expect(labels).not.toContain("Decisions");
    expect(labels).not.toContain("Onboarding");
  });

  it("still shows the always-on set for a canAccess viewer with neither manage nor review permission", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: true, canManage: false, canReviewAll: false });
    const labels = items.map((i) => i.label);
    expect(labels).toEqual(["Overview", "Applicants", "Waitlist", "Training"]);
  });

  it("gives a VOLUNTEER viewer with neither permission no Subcommittees tab either", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: true, canManage: false, canReviewAll: false });
    expect(items.map((i) => i.label)).not.toContain("Subcommittees");
  });

  it("shows Speed route for a canReviewAll VOLUNTEER cycle", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: true, canManage: false, canReviewAll: true });
    expect(items.map((i) => i.label)).toContain("Speed route");
  });

  it("hides Speed route when canReviewAll is false", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: true, canManage: true, canReviewAll: false });
    expect(items.map((i) => i.label)).not.toContain("Speed route");
  });

  it("hides Speed route on a DIRECTOR cycle even with canReviewAll", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "DIRECTOR", canAccess: true, canManage: true, canReviewAll: true });
    expect(items.map((i) => i.label)).not.toContain("Speed route");
  });

  it("gives every href a path under the cycle's own workspace", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "DIRECTOR", canAccess: true, canManage: true, canReviewAll: true });
    for (const item of items) {
      expect(item.href.startsWith(`/recruitment/cycles/${CYCLE_ID}`)).toBe(true);
    }
  });

  it("puts Overview first whenever canAccess is true, regardless of the other permissions", () => {
    const combos = [
      { track: "VOLUNTEER" as const, canAccess: true, canManage: true, canReviewAll: true },
      { track: "DIRECTOR" as const, canAccess: true, canManage: false, canReviewAll: false },
      { track: "VOLUNTEER" as const, canAccess: true, canManage: false, canReviewAll: true },
    ];
    for (const combo of combos) {
      const items = cycleNavItems({ cycleId: CYCLE_ID, ...combo });
      expect(items[0].label).toBe("Overview");
    }
  });

  it("shows the full tab set for a full-permission DIRECTOR cycle", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "DIRECTOR", canAccess: true, canManage: true, canReviewAll: true });
    expect(items.map((i) => i.label)).toEqual([
      "Overview",
      "Form",
      "Contract",
      "Applicants",
      "Waitlist",
      "Decisions",
      "Dual appointments",
      "Interviews",
      "Onboarding",
      "Emails",
      "Quiz",
      "Training",
    ]);
  });

  it("shows the full tab set for a full-permission VOLUNTEER cycle", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: true, canManage: true, canReviewAll: true });
    expect(items.map((i) => i.label)).toEqual([
      "Overview",
      "Form",
      "Contract",
      "Applicants",
      "Speed route",
      "Waitlist",
      "Decisions",
      "Dual appointments",
      "Subcommittees",
      "Onboarding",
      "Emails",
      "Quiz",
      "Training",
    ]);
  });

  it("files every tab under its workflow stage", () => {
    // The stage row is built from these, so a tab with the wrong stage would
    // appear under the wrong heading and a stage with none would vanish.
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: true, canManage: true, canReviewAll: true });
    const byGroup = (g: string) => items.filter((i) => i.group === g).map((i) => i.label);
    expect(byGroup("setup")).toEqual(["Form", "Contract", "Emails", "Quiz"]);
    expect(byGroup("review")).toEqual(["Applicants", "Speed route", "Waitlist", "Decisions", "Dual appointments"]);
    expect(byGroup("accepted")).toEqual(["Subcommittees", "Onboarding", "Training"]);
    expect(byGroup("settings")).toEqual(["Overview"]);

    const director = cycleNavItems({ cycleId: CYCLE_ID, track: "DIRECTOR", canAccess: true, canManage: true, canReviewAll: true });
    expect(director.filter((i) => i.group === "review").map((i) => i.label)).toEqual([
      "Applicants",
      "Waitlist",
      "Decisions",
      "Dual appointments",
      "Interviews",
    ]);
  });

  it("shows Interviews to a department director without recruitment.access on a DIRECTOR cycle", () => {
    const items = cycleNavItems({ cycleId: CYCLE_ID, track: "DIRECTOR", canAccess: false, canManage: false, canReviewAll: false, hasReviewScope: true });
    expect(items.map((i) => i.label)).toContain("Interviews");
    const scorer = cycleNavItems({ cycleId: CYCLE_ID, track: "DIRECTOR", canAccess: false, canManage: false, canReviewAll: false });
    expect(scorer.map((i) => i.label)).not.toContain("Interviews");
  });

  describe("Dual appointments", () => {
    it("shows for a department director with no recruitment.access, who asks for volunteers there", () => {
      const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: false, canManage: false, canReviewAll: false, hasReviewScope: true });
      expect(items.map((i) => i.label)).toEqual(["Applicants", "Dual appointments", "Training"]);
    });

    it("shows on a DIRECTOR cycle to a recruitment manager only", () => {
      const manager = cycleNavItems({ cycleId: CYCLE_ID, track: "DIRECTOR", canAccess: true, canManage: true, canReviewAll: true, hasReviewScope: true });
      expect(manager.map((i) => i.label)).toContain("Dual appointments");
      const director = cycleNavItems({ cycleId: CYCLE_ID, track: "DIRECTOR", canAccess: false, canManage: false, canReviewAll: false, hasReviewScope: true });
      expect(director.map((i) => i.label)).not.toContain("Dual appointments");
    });
  });

  describe("Training, for a department director holding no recruitment permission", () => {
    it("shows on a VOLUNTEER cycle, under the Accepted stage", () => {
      const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: false, canManage: false, canReviewAll: false, hasReviewScope: true });
      const training = items.find((i) => i.label === "Training");
      expect(training?.href).toBe(`/recruitment/cycles/${CYCLE_ID}/training`);
      // The stage row is what draws the tab; filed anywhere else it would not
      // appear for a viewer whose only other tabs are Review-stage ones.
      expect(training?.group).toBe("accepted");
    });

    it("shows on a DIRECTOR cycle too, where the roster is their own directors", () => {
      const items = cycleNavItems({ cycleId: CYCLE_ID, track: "DIRECTOR", canAccess: false, canManage: false, canReviewAll: false, hasReviewScope: true });
      // Interviews too: the director runs their department's interviews.
      expect(items.map((i) => i.label)).toEqual(["Applicants", "Interviews", "Training"]);
    });

    it("stays hidden from a committee scorer, who directs no department", () => {
      // The gate is the review SCOPE, not merely being admitted to the subtree:
      // a scorer reads applications clinic-wide and has no roster of their own.
      const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: false, canManage: false, canReviewAll: false });
      expect(items.map((i) => i.label)).not.toContain("Training");
    });
  });

  describe("committee scorer (recruitment.score only, no recruitment.access)", () => {
    it("gets ONLY Applicants when holding neither manage nor review permission", () => {
      const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: false, canManage: false, canReviewAll: false });
      expect(items.map((i) => i.label)).toEqual(["Applicants"]);
    });

    it("still gets only Applicants and Speed route even with canManage and canReviewAll true, proving canAccess actually gates the rest", () => {
      const items = cycleNavItems({ cycleId: CYCLE_ID, track: "VOLUNTEER", canAccess: false, canManage: true, canReviewAll: true });
      expect(items.map((i) => i.label)).toEqual(["Applicants", "Speed route"]);
    });

    it("gets nothing at all on a DIRECTOR cycle without canAccess (no track-VOLUNTEER Speed route either)", () => {
      const items = cycleNavItems({ cycleId: CYCLE_ID, track: "DIRECTOR", canAccess: false, canManage: true, canReviewAll: true });
      expect(items.map((i) => i.label)).toEqual(["Applicants"]);
    });
  });
});
