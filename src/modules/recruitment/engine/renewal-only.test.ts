import { describe, it, expect } from "vitest";
import { renewalOnlyIn, openToNewApplicants, openToTransfers, transferOpenIn } from "./renewal-only";

describe("renewalOnlyIn", () => {
  it("is empty when nothing is marked", () => {
    expect(renewalOnlyIn(["SRHD", "FOOD"], [])).toEqual([]);
    expect(renewalOnlyIn(["SRHD", "FOOD"], null)).toEqual([]);
    expect(renewalOnlyIn(["SRHD", "FOOD"], undefined)).toEqual([]);
  });

  it("drops codes the cycle no longer has and repeats", () => {
    expect(renewalOnlyIn(["SRHD", "FOOD"], ["FOOD", "MDIC", "FOOD"])).toEqual(["FOOD"]);
  });
});

describe("openToNewApplicants", () => {
  it("keeps every department when none is renewal-only", () => {
    expect(openToNewApplicants(["SRHD", "FOOD", "MDIC"], [])).toEqual(["SRHD", "FOOD", "MDIC"]);
  });

  it("leaves out renewal-only departments and keeps the cycle's order", () => {
    expect(openToNewApplicants(["SRHD", "FOOD", "PHRM", "MDIC", "SCTP"], ["MDIC", "FOOD", "PHRM"])).toEqual(["SRHD", "SCTP"]);
  });

  it("ignores a renewal-only code that is not in the cycle", () => {
    expect(openToNewApplicants(["SRHD", "FOOD"], ["MDIC"])).toEqual(["SRHD", "FOOD"]);
  });

  it("can close every department to new applicants", () => {
    expect(openToNewApplicants(["FOOD", "MDIC"], ["FOOD", "MDIC"])).toEqual([]);
  });
});

describe("openToTransfers", () => {
  it("matches the new-applicant list when no department takes transfers", () => {
    expect(openToTransfers(["SRHD", "FOOD", "MDIC"], ["FOOD", "MDIC"], [])).toEqual(["SRHD"]);
  });

  it("adds back the renewal-only departments that take transfers", () => {
    expect(openToTransfers(["SRHD", "FOOD", "MDIC"], ["FOOD", "MDIC"], ["MDIC"])).toEqual(["SRHD", "MDIC"]);
  });

  it("ignores a transfer-open code that is not renewal-only", () => {
    expect(transferOpenIn(["SRHD", "MDIC"], ["MDIC"], ["SRHD", "MDIC"])).toEqual(["MDIC"]);
    expect(openToTransfers(["SRHD", "MDIC"], [], ["MDIC"])).toEqual(["SRHD", "MDIC"]);
  });
});
