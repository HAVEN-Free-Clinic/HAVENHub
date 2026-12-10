import { describe, expect, it } from "vitest";
import { changeRequestHref } from "./change-request";

describe("changeRequestHref", () => {
  it("opens Submit a request with a message naming the course", () => {
    const href = changeRequestHref("CLIA Competency Test: Urine hCG");
    expect(href.startsWith("/support/new?message=")).toBe(true);
    const message = new URLSearchParams(href.split("?")[1]).get("message");
    expect(message).toBe('Change request for the course "CLIA Competency Test: Urine hCG"\n\nWhat should change:\n');
  });

  it("keeps characters like & and # inside the message", () => {
    const message = new URLSearchParams(changeRequestHref("Q&A #2").split("?")[1]).get("message");
    expect(message).toContain('"Q&A #2"');
  });
});
