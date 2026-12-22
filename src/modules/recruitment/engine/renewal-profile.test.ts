import { describe, it, expect } from "vitest";
import { renewalProfileRows } from "./renewal-profile";

const value = (rows: { label: string; value: string }[], label: string) => rows.find((r) => r.label === label)?.value;

describe("renewalProfileRows", () => {
  it("takes names and contact details from the applicant record and the rest from the profile", () => {
    const rows = renewalProfileRows({
      applicant: { firstName: "Ana", lastName: "Ruiz", email: "ana.ruiz@yale.edu", netId: "ar123", phone: "(203) 555-0100" },
      person: { pronouns: "she/her", yaleAffiliation: "Yale College", gradYear: "2028", netId: "zz999", phone: "(203) 555-9999" },
    });
    expect(value(rows, "First name")).toBe("Ana");
    expect(value(rows, "Pronouns")).toBe("she/her");
    expect(value(rows, "Yale affiliation")).toBe("Yale College");
    expect(value(rows, "Graduation year")).toBe("2028");
    // The applicant record is what they confirmed when they applied, so it wins.
    expect(value(rows, "Yale NetID")).toBe("ar123");
    expect(value(rows, "Phone number")).toBe("(203) 555-0100");
  });

  it("falls back to the profile when the applicant record has no NetID or phone", () => {
    const rows = renewalProfileRows({
      applicant: { firstName: "Ana", lastName: "Ruiz", email: "ana.ruiz@yale.edu", netId: null, phone: " " },
      person: { netId: "ar123", phone: "(203) 555-0100" },
    });
    expect(value(rows, "Yale NetID")).toBe("ar123");
    expect(value(rows, "Phone number")).toBe("(203) 555-0100");
  });

  it("leaves a value blank when the Hub does not have it", () => {
    const rows = renewalProfileRows({ applicant: { firstName: "Ana", lastName: "Ruiz", email: "a@yale.edu" }, person: null });
    expect(value(rows, "Pronouns")).toBe("");
    expect(value(rows, "Graduation year")).toBe("");
    expect(rows.map((r) => r.label)).toEqual([
      "First name", "Last name", "Preferred first name", "Pronouns", "Yale affiliation",
      "Yale NetID", "Email address", "Phone number", "Graduation year",
    ]);
  });
});
