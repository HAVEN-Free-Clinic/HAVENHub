import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/platform/db";
import { resetDb } from "@/platform/test/db";
import {
  publicDirectorBoard,
  publicDirectorPhotoKey,
  publicYaleEmail,
} from "./public-directors";

// Stubbed for the same reason as public-clinic-days.test.ts: getActiveTerm is
// wrapped in React cache(), and the term is an input here.
const mocks = vi.hoisted(() => ({ getActiveTerm: vi.fn() }));
vi.mock("./active-term", () => ({ getActiveTerm: mocks.getActiveTerm }));

async function makeTerm(code: string, status: "ACTIVE" | "PLANNING" | "ARCHIVED" = "ACTIVE") {
  return prisma.term.create({
    data: {
      code,
      name: `Term ${code}`,
      startDate: new Date("2026-08-29T12:00:00Z"),
      endDate: new Date("2027-01-09T12:00:00Z"),
      status,
      clinicDates: [],
    },
  });
}

async function seat(
  termId: string,
  departmentId: string,
  first: string,
  last: string,
  over: {
    person?: Record<string, unknown>;
    kind?: "DIRECTOR" | "VOLUNTEER";
    status?: "ACTIVE" | "REMOVED";
  } = {}
) {
  const person = await prisma.person.create({
    data: { legalFirstName: first, lastName: last, ...over.person },
  });
  return prisma.termMembership.create({
    data: {
      personId: person.id,
      termId,
      departmentId,
      kind: over.kind ?? "DIRECTOR",
      status: over.status ?? "ACTIVE",
    },
  });
}

describe("publicYaleEmail", () => {
  it.each(["ada.lovelace@yale.edu", "ada@med.yale.edu", " Ada@Yale.edu "])("keeps %s", (e) => {
    expect(publicYaleEmail(e)).toBe(e.trim());
  });
  it.each([null, "", "ada@gmail.com", "ada@notyale.edu", "ada@yale.edu.example.com"])(
    "withholds %s",
    (e) => {
      expect(publicYaleEmail(e)).toBeNull();
    }
  );
});

describe("the public director board", () => {
  let termId: string;
  let itcm: string;
  let educ: string;

  beforeEach(async () => {
    await resetDb();
    const term = await makeTerm("FA26");
    termId = term.id;
    mocks.getActiveTerm.mockResolvedValue(term);
    itcm = (await prisma.department.create({ data: { code: "ITCM", name: "IT" } })).id;
    educ = (await prisma.department.create({ data: { code: "EDUC", name: "Education" } })).id;
  });

  it("is empty when no term is active", async () => {
    mocks.getActiveTerm.mockResolvedValue(null);
    expect(await publicDirectorBoard()).toEqual({ term: null, departments: [] });
  });

  it("groups directors by department, both in name order", async () => {
    await seat(termId, itcm, "Zed", "Zulu");
    await seat(termId, itcm, "Ann", "Alpha");
    await seat(termId, educ, "Mia", "Mike");
    const board = await publicDirectorBoard();
    expect(board.term).toBe("Term FA26");
    expect(board.departments.map((d) => [d.code, d.directors.map((p) => p.name)])).toEqual([
      ["EDUC", ["Mia Mike"]],
      ["ITCM", ["Ann Alpha", "Zed Zulu"]],
    ]);
  });

  it("leaves out volunteers, removed seats, offboarded people, and other terms", async () => {
    const next = await makeTerm("SP27", "PLANNING");
    const closed = await prisma.department.create({
      data: { code: "OLD", name: "Closed", isActive: false },
    });
    const hidden = await Promise.all([
      seat(termId, itcm, "Vol", "Unteer", { kind: "VOLUNTEER", person: { photoKey: "k1" } }),
      seat(termId, itcm, "Re", "Moved", { status: "REMOVED", person: { photoKey: "k2" } }),
      seat(termId, itcm, "Off", "Boarded", { person: { status: "OFFBOARDED", photoKey: "k3" } }),
      seat(next.id, itcm, "In", "Coming", { person: { photoKey: "k4" } }),
      seat(termId, closed.id, "Closed", "Dept", { person: { photoKey: "k5" } }),
    ]);
    expect((await publicDirectorBoard()).departments).toEqual([]);
    // The photo route must agree, or it would serve faces the feed withholds.
    for (const s of hidden) expect(await publicDirectorPhotoKey(s.id)).toBeNull();
  });

  it("publishes exactly name, Yale email, and photo", async () => {
    const s = await seat(termId, itcm, "Ada", "Lovelace", {
      person: {
        netId: "al123",
        phone: "2035550100",
        contactEmail: "ada.lovelace@yale.edu",
        photoKey: "people/ada",
        photoSource: "yalies",
        photoVersion: 3,
      },
    });
    const board = await publicDirectorBoard();
    expect(board.departments).toEqual([
      {
        code: "ITCM",
        name: "IT",
        directors: [
          {
            name: "Ada Lovelace",
            email: "ada.lovelace@yale.edu",
            photo: `/api/public/directors/${s.id}/photo?v=3`,
          },
        ],
      },
    ]);
    expect(JSON.stringify(board)).not.toContain(s.personId);
    expect(await publicDirectorPhotoKey(s.id)).toBe("people/ada");
  });

  it("withholds a personal email rather than falling back to the NetID address", async () => {
    await seat(termId, itcm, "Ada", "Lovelace", {
      person: { netId: "al123", contactEmail: "ada@gmail.com" },
    });
    const [dept] = (await publicDirectorBoard()).departments;
    expect(dept?.directors).toEqual([{ name: "Ada Lovelace", email: null, photo: null }]);
  });

  it("finds no photo for an unknown seat", async () => {
    expect(await publicDirectorPhotoKey("nope")).toBeNull();
  });
});
