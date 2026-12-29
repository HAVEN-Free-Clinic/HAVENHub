// @vitest-environment jsdom
/**
 * Finding someone on the Epic generator, by department or by name, and the cover
 * email it hands back. The property that matters most: the request goes out for
 * the person whose box was ticked, however they were found.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DepartmentWithMembers, MemberLite, PendingDeactivation } from "@/modules/support/services/itcm";
import { EpicRequestForm } from "./epic-request-form";
import { EpicPersonPicker } from "./epic-person-picker";
import { runEpicGeneration } from "./epic-generate-client";

vi.mock("./epic-generate-client", () => ({ runEpicGeneration: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const person = (id: string, name: string, kind: MemberLite["kind"], epicId: string | null = null): MemberLite => ({
  id, name, kind, epicId, netId: `${id}1`, contactEmail: `${id}@example.org`,
});
const ada = person("ada", "Ada Lovelace", "VOLUNTEER", "LOVEA");
const grace = person("grace", "Grace Hopper", "DIRECTOR");
const jose = person("jose", "José Hernández", "VOLUNTEER");
const dept = (id: string, code: string, directors: MemberLite[], volunteers: MemberLite[]) =>
  ({ department: { id, code, name: `${code} name` }, directors, volunteers }) as unknown as DepartmentWithMembers;
const DEPARTMENTS = [dept("d1", "AAAA", [grace], [ada]), dept("d2", "BBBB", [], [ada, jose])];
const PENDING = [person("ada", "Ada Lovelace", "VOLUNTEER", "LOVEA"), jose] as unknown as PendingDeactivation[];

let container: HTMLDivElement;
let root: Root;

function mount(ui: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(ui));
}
const form = () =>
  mount(
    <EpicRequestForm
      departments={DEPARTMENTS}
      pendingDeactivations={PENDING}
      authorizers={[{ id: "a", name: "Katherine Johnson", initials: "KJ", phone: "", email: "" }]}
      termStart="2026-10-03"
      termEnd="2027-01-16"
    />
  );

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
beforeEach(() => {
  vi.mocked(runEpicGeneration).mockReset();
  vi.mocked(runEpicGeneration).mockResolvedValue({ subject: "Subject line", body: "Hello,\nBody text", trackingWarning: null });
});

const setValue = (el: HTMLInputElement | HTMLSelectElement, value: string) =>
  act(() => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
const searchBox = () => container.querySelector<HTMLInputElement>('input[type="search"]')!;
const selectWith = (text: string) =>
  [...container.querySelectorAll("select")].find((s) => s.textContent!.includes(text))!;
const boxes = () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
const listed = () => boxes().map((b) => b.closest("label")!.textContent!);
const tick = (name: string) =>
  act(() => boxes().find((b) => b.closest("label")!.textContent!.includes(name))!.click());
const generate = () =>
  act(async () => {
    [...container.querySelectorAll("button")].find((b) => b.textContent!.startsWith("Generate"))!.click();
  });

describe("finding a person on the Epic generator", () => {
  it("finds someone by name with no department chosen, once, with every department", () => {
    form();
    expect(listed()).toEqual([]);
    setValue(searchBox(), "lovelace");
    expect(listed()).toHaveLength(1);
    expect(listed()[0]).toContain("Ada Lovelace");
    expect(listed()[0]).toContain("AAAA, BBBB");
  });

  it("matches without accents, in any word order, and by NetID or Epic ID", () => {
    form();
    for (const [query, name] of [["hernandez jose", "José"], ["grace1", "Grace"], ["lovea", "Ada"]]) {
      setValue(searchBox(), query);
      expect(listed()).toHaveLength(1);
      expect(listed()[0]).toContain(name);
    }
  });

  it("says so when nobody matches", () => {
    form();
    setValue(searchBox(), "zzz");
    expect(container.textContent).toContain("No one matches that search.");
  });

  it("still lists a department, and switches cleanly between the two", () => {
    form();
    setValue(selectWith("Choose a department"), "d1");
    expect(listed().map((t) => t.slice(0, 5))).toEqual(["Grace", "Ada L"]);
    setValue(searchBox(), "jose");
    expect(selectWith("Choose a department").value).toBe("");
    expect(listed()).toHaveLength(1);
    setValue(selectWith("Choose a department"), "d2");
    expect(searchBox().value).toBe("");
    expect(listed()).toHaveLength(2);
  });

  it("generates for the person picked, and names them after the list changes", async () => {
    form();
    setValue(searchBox(), "ada");
    tick("Ada Lovelace");
    setValue(searchBox(), "grace");
    expect(container.textContent).toContain("Selected: Ada Lovelace");
    await generate();
    expect(vi.mocked(runEpicGeneration).mock.calls[0][0].personIds).toEqual(["ada"]);
  });

  it("keeps bulk picks made from different searches", async () => {
    form();
    setValue(selectWith("Bulk"), "bulk");
    expect(listed()).toHaveLength(4);
    setValue(searchBox(), "ada");
    tick("Ada Lovelace");
    setValue(searchBox(), "jose");
    tick("José");
    await generate();
    expect(vi.mocked(runEpicGeneration).mock.calls[0][0].personIds).toEqual(["ada", "jose"]);
  });

  it("filters the people awaiting deactivation", () => {
    form();
    setValue(selectWith("Deactivate"), "deactivate");
    expect(listed()).toHaveLength(2);
    setValue(searchBox(), "jose");
    expect(listed()).toHaveLength(1);
  });
});

describe("the cover email", () => {
  it("is black text, and copies as plain text with no page styling", async () => {
    form();
    setValue(searchBox(), "ada");
    tick("Ada Lovelace");
    await generate();
    const draft = container.querySelector<HTMLElement>('[data-testid="epic-email-draft"]')!;
    expect(draft.className).toContain("text-black");
    expect(draft.textContent).toContain("Body text");

    vi.spyOn(window, "getSelection").mockReturnValue({ toString: () => "Body text" } as Selection);
    const written: Record<string, string> = {};
    const copy = new Event("copy", { bubbles: true, cancelable: true });
    Object.assign(copy, { clipboardData: { setData: (type: string, v: string) => (written[type] = v) } });
    act(() => void draft.dispatchEvent(copy));
    expect(copy.defaultPrevented).toBe(true);
    expect(written).toEqual({ "text/plain": "Body text" });
  });
});

describe("attaching people to a support ticket", () => {
  it("finds by name and posts the picked id", () => {
    mount(<EpicPersonPicker departments={DEPARTMENTS} />);
    setValue(searchBox(), "hernandez");
    expect(listed()).toHaveLength(1);
    tick("José");
    setValue(searchBox(), "");
    expect(
      [...container.querySelectorAll<HTMLInputElement>('input[name="personIds"]')].map((i) => i.value)
    ).toEqual(["jose"]);
  });
});
