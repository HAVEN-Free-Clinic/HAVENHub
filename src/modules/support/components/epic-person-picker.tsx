"use client";

/**
 * EpicPersonPicker: pick one or more active people to attach an Epic request to.
 * Search every department by name, or choose one from the Select; selections persist across
 * department switches and render as removable chips. Selected ids are emitted
 * as hidden inputs named "personIds" for the enclosing server-action form.
 *
 * `quickAdd` (optional) offers the ticket requester as a one-click add.
 */
import { useMemo, useState } from "react";
import { X } from "lucide-react";
import type { DepartmentWithMembers } from "@/modules/support/services/itcm";
import { Select } from "@/platform/ui/select";
import { Field, Input } from "@/platform/ui/input";
import { searchMembers, type MemberMatch } from "@/modules/support/member-search";
import { Checkbox, CheckboxGroup } from "@/platform/ui/checkbox";
import { Button } from "@/platform/ui/button";
import { EmptyState } from "@/platform/ui/empty-state";

type QuickAdd = { id: string; name: string | null };

export function EpicPersonPicker({
  departments,
  quickAdd,
}: {
  departments: DepartmentWithMembers[];
  quickAdd?: QuickAdd;
}) {
  const [deptId, setDeptId] = useState<string>("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Map<string, string>>(new Map());

  const dept = useMemo(
    () => departments.find((d) => d.department.id === deptId),
    [departments, deptId]
  );
  const searching = search.trim() !== "";
  const members: MemberMatch[] = useMemo(() => {
    if (searching) return searchMembers(departments, search);
    if (!dept) return [];
    return [...dept.directors, ...dept.volunteers].map((person) => ({ person, departmentCodes: [] }));
  }, [departments, dept, search, searching]);

  function toggle(id: string, name: string | null) {
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(id)) next.delete(id);
      else next.set(id, name ?? "Unknown");
      return next;
    });
  }

  return (
    <div className="space-y-3">
      {quickAdd && !selected.has(quickAdd.id) && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => toggle(quickAdd.id, quickAdd.name)}
        >
          + Add requester ({quickAdd.name ?? "requester"})
        </Button>
      )}

      <Field label="Search by name">
        <Input
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setDeptId("");
          }}
          // Enter would submit the form around this picker.
          onKeyDown={(e) => {
            if (e.key === "Enter") e.preventDefault();
          }}
          placeholder="Name, NetID, email, or Epic ID"
          autoComplete="off"
        />
      </Field>

      <Field label="Or choose a department">
        <Select
          value={deptId}
          onChange={(e) => {
            setDeptId(e.target.value);
            setSearch("");
          }}
        >
          <option value="">Select a department…</option>
          {departments.map((d) => (
            <option key={d.department.id} value={d.department.id}>
              {d.department.name}
            </option>
          ))}
        </Select>
      </Field>

      {searching && members.length === 0 && (
        <EmptyState inline>No one matches that search.</EmptyState>
      )}

      {members.length > 0 && (
        // hideLegend: the search box and Select above are the only things on screen
        // that hint at what this list is, and it names nothing to a screen
        // reader. The styled scroll box stays the untouched child so none of
        // its classes meet the primitive's.
        <CheckboxGroup legend="Members to add" hideLegend>
          <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-border p-2">
            {members.map(({ person: m, departmentCodes }) => (
              <Checkbox
                key={m.id}
                checked={selected.has(m.id)}
                onChange={() => toggle(m.id, m.name)}
                label={
                  <span className="flex items-center gap-2">
                    {m.name}
                    {departmentCodes.length > 0 && (
                      <span className="text-xs text-subtle-foreground">{departmentCodes.join(", ")}</span>
                    )}
                    {m.epicId && (
                      <span className="text-xs text-subtle-foreground">{m.epicId}</span>
                    )}
                  </span>
                }
              />
            ))}
          </div>
        </CheckboxGroup>
      )}

      {selected.size > 0 && (
        <div className="flex flex-wrap gap-2">
          {[...selected.entries()].map(([id, name]) => (
            <span
              key={id}
              className="inline-flex items-center gap-1 rounded-full bg-muted py-0.5 pl-2 pr-0.5 text-xs"
            >
              {name}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Remove ${name}`}
                onClick={() => toggle(id, name)}
              >
                <X className="h-4 w-4" aria-hidden />
              </Button>
            </span>
          ))}
        </div>
      )}

      {[...selected.keys()].map((id) => (
        <input key={id} type="hidden" name="personIds" value={id} />
      ))}
    </div>
  );
}
