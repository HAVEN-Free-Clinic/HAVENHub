import type { DepartmentWithMembers, MemberLite } from "@/modules/support/services/itcm";

/** A person found by search, with every department they were listed under. */
export type MemberMatch = { person: MemberLite; departmentCodes: string[] };

/** Lowercase and drop accents, so "Diaz" finds "Díaz". */
function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/**
 * True when every word of the query appears in the person's name, NetID, email
 * or Epic ID. Words match in any order, so "lovelace ada" finds Ada Lovelace.
 */
export function memberMatches(
  person: Pick<MemberLite, "name" | "netId" | "contactEmail" | "epicId">,
  query: string
): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = fold(
    [person.name, person.netId, person.contactEmail, person.epicId].filter(Boolean).join(" ")
  );
  return words.every((word) => haystack.includes(word));
}

/**
 * Search people across every department. Someone in two departments comes back
 * once, with both codes, so they cannot be picked twice. A blank query returns
 * nothing.
 */
export function searchMembers(departments: DepartmentWithMembers[], query: string): MemberMatch[] {
  if (!query.trim()) return [];
  const found = new Map<string, MemberMatch>();
  for (const d of departments) {
    for (const person of [...d.directors, ...d.volunteers]) {
      if (!memberMatches(person, query)) continue;
      const match = found.get(person.id);
      if (!match) found.set(person.id, { person, departmentCodes: [d.department.code] });
      else if (!match.departmentCodes.includes(d.department.code)) match.departmentCodes.push(d.department.code);
    }
  }
  return [...found.values()].sort((a, b) => a.person.name.localeCompare(b.person.name));
}
