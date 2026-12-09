/**
 * SubmitPage branches entirely on isIntercomConfigured(): configured, the
 * page's only job is opening the Messenger (no competing form link);
 * unconfigured, it renders the intake form exactly as it did before this
 * change -- the requirement that every page behave unchanged for CI, e2e,
 * preview, and demo, none of which set NEXT_PUBLIC_INTERCOM_APP_ID.
 *
 * SubmitButton (inside SubmitForm) reads useFormStatus(), which needs a real
 * form-action runtime that renderToStaticMarkup does not provide -- mocked
 * the same way ticket-detail.test.tsx and request-list.test.tsx mock their
 * client-hook subcomponents.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/platform/auth/session", () => ({
  requireModuleAccess: async () => ({ personId: "person-1" }),
}));

vi.mock("@/platform/ui/submit-button", () => ({
  SubmitButton: ({ children }: { children: React.ReactNode }) => <button type="submit">{children}</button>,
}));

const { default: SubmitPage } = await import("./page");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("SubmitPage", () => {
  it("renders the intake form (unchanged) when Intercom is not configured", async () => {
    const html = renderToStaticMarkup(await SubmitPage());
    expect(html).toContain("Submit a request");
    // The form itself, not just the heading: the two branches are told apart by
    // what they render below the header, so each branch pins its own marker.
    expect(html).toContain('name="subject"');
    expect(html).toContain("Submit request");
    expect(html).not.toContain("Ask in Messenger");
  });

  it("renders only the Messenger CTA, no form, when Intercom is configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_INTERCOM_APP_ID", "unyx5lb2");
    vi.stubEnv("INTERCOM_MESSENGER_SECRET", "messenger-secret");
    const html = renderToStaticMarkup(await SubmitPage());
    // Both branches now carry the nav label as their H1. This branch used to
    // title itself "Get help", so the tab promised a request form and the page
    // announced something else; these two assertions are what hold that shut.
    expect(html).toContain("Submit a request");
    expect(html).not.toContain("Get help");
    expect(html).toContain("Ask in Messenger");
    expect(html).not.toContain('name="subject"');
  });

  it("puts a linked message in the form when Intercom is not configured", async () => {
    const message = "Change to CLIA Competency Test: Urine hCG\n\nQuestion 3: correct answer changed";
    const html = renderToStaticMarkup(await SubmitPage({ searchParams: Promise.resolve({ message }) }));
    expect(html).toContain('value="Change to CLIA Competency Test: Urine hCG"');
    expect(html).toContain("Question 3: correct answer changed");
  });

  it("shows a linked message and a button that opens the Messenger with it", async () => {
    vi.stubEnv("NEXT_PUBLIC_INTERCOM_APP_ID", "unyx5lb2");
    vi.stubEnv("INTERCOM_MESSENGER_SECRET", "messenger-secret");
    const html = renderToStaticMarkup(
      await SubmitPage({ searchParams: Promise.resolve({ message: "Please change <b>this</b>" }) })
    );
    expect(html).toContain("Open Messenger with this message");
    // shown as text, never as markup
    expect(html).toContain("Please change &lt;b&gt;this&lt;/b&gt;");
    expect(html).not.toContain('name="subject"');
  });

  it("cuts a very long linked message", async () => {
    const html = renderToStaticMarkup(await SubmitPage({ searchParams: Promise.resolve({ message: "x".repeat(5000) }) }));
    expect(html).toContain("x".repeat(4000));
    expect(html).not.toContain("x".repeat(4001));
  });
});
