import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { GET } from "./route";
import { GET as GET_PHOTO } from "./[seatId]/photo/route";

// Who is published is covered against a real database in
// platform/terms/public-directors.test.ts. This file is the HTTP surface.
const mocks = vi.hoisted(() => ({
  publicDirectorBoard: vi.fn(),
  publicDirectorPhotoKey: vi.fn(),
  getObject: vi.fn(),
}));
vi.mock("@/platform/terms/public-directors", () => ({
  publicDirectorBoard: mocks.publicDirectorBoard,
  publicDirectorPhotoKey: mocks.publicDirectorPhotoKey,
}));
vi.mock("@/platform/storage", () => ({ getObject: mocks.getObject }));

const BOARD = { term: "Fall 2026", departments: [] };
const dbDown = () => new Prisma.PrismaClientInitializationError("unreachable", "0.0.0");
const photo = () =>
  GET_PHOTO(new Request("https://hub.example/x"), { params: Promise.resolve({ seatId: "s1" }) });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.publicDirectorBoard.mockResolvedValue(BOARD);
  mocks.publicDirectorPhotoKey.mockResolvedValue("people/p1");
  mocks.getObject.mockResolvedValue(Buffer.from("webp"));
});

describe("GET /api/public/directors", () => {
  it("returns the board, readable cross-origin and cacheable at the edge", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(BOARD);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cache-control")).toContain("s-maxage=300");
  });

  it("degrades to an uncached 503 when the database is unreachable", async () => {
    mocks.publicDirectorBoard.mockRejectedValue(dbDown());
    const res = await GET();
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("lets an unexpected error surface", async () => {
    mocks.publicDirectorBoard.mockRejectedValue(new Error("boom"));
    await expect(GET()).rejects.toThrow("boom");
  });
});

describe("GET /api/public/directors/[seatId]/photo", () => {
  it("serves the stored bytes with a short public cache", async () => {
    const res = await photo();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("cache-control")).toContain("max-age=300");
    expect(await res.text()).toBe("webp");
  });

  it("404s without touching storage when the seat is not published", async () => {
    mocks.publicDirectorPhotoKey.mockResolvedValue(null);
    expect((await photo()).status).toBe(404);
    expect(mocks.getObject).not.toHaveBeenCalled();
  });

  it("404s when the bytes are gone", async () => {
    mocks.getObject.mockResolvedValue(null);
    expect((await photo()).status).toBe(404);
  });

  it("503s, uncached, when the database or storage is unreachable", async () => {
    mocks.publicDirectorPhotoKey.mockRejectedValueOnce(dbDown());
    const db = await photo();
    mocks.getObject.mockRejectedValueOnce(new Error("r2 down"));
    const storage = await photo();
    for (const res of [db, storage]) {
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });
});
