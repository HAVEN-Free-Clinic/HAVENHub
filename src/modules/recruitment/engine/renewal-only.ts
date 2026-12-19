/**
 * Departments that take returning members only.
 *
 * A cycle can mark some of its departments as renewal-only: the department is
 * renewing its current members this cycle and is not taking anyone new. Its
 * members still renew into it through the renewal branch, but it is left out of
 * the department choice that new applicants and transfers pick from, and the
 * submit rejects a crafted post that names it.
 *
 * Client-safe: no server imports.
 */

/** The cycle's renewal-only list, kept to departments the cycle still has. A
 *  department removed from the cycle drops out here too, so a stale entry can
 *  never hide anything. */
export function renewalOnlyIn(departments: readonly string[], renewalOnly: readonly string[] | null | undefined): string[] {
  if (!renewalOnly || renewalOnly.length === 0) return [];
  const inCycle = new Set(departments);
  return [...new Set(renewalOnly)].filter((code) => inCycle.has(code));
}

/** The departments a new applicant or a transfer may choose, in the cycle's
 *  order: every cycle department except the renewal-only ones. */
export function openToNewApplicants(departments: readonly string[], renewalOnly: readonly string[] | null | undefined): string[] {
  const closed = new Set(renewalOnlyIn(departments, renewalOnly));
  return departments.filter((code) => !closed.has(code));
}
