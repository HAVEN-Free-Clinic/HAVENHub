/**
 * Departments that take no brand-new applicants.
 *
 * A cycle can mark some of its departments as renewal-only: the department is
 * renewing its current members this cycle and is not taking anyone new. Its
 * members still renew into it through the renewal branch, but it is left out of
 * the department choice new applicants pick from, and the submit rejects a
 * crafted post that names it.
 *
 * A renewal-only department can also be left open to transfers: people who
 * already volunteer in another HAVEN department and want to move. Those are
 * listed in transferOpenDepartments, always a subset of the renewal-only list.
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

/** The renewal-only departments that still take transfers. */
export function transferOpenIn(
  departments: readonly string[],
  renewalOnly: readonly string[] | null | undefined,
  transferOpen: readonly string[] | null | undefined,
): string[] {
  const closed = new Set(renewalOnlyIn(departments, renewalOnly));
  return [...new Set(transferOpen ?? [])].filter((code) => closed.has(code));
}

/** The departments a new applicant may choose, in the cycle's order: every
 *  cycle department except the renewal-only ones. */
export function openToNewApplicants(departments: readonly string[], renewalOnly: readonly string[] | null | undefined): string[] {
  const closed = new Set(renewalOnlyIn(departments, renewalOnly));
  return departments.filter((code) => !closed.has(code));
}

/** The departments a transfer may choose: the ones open to new applicants plus
 *  the renewal-only ones that still take transfers. */
export function openToTransfers(
  departments: readonly string[],
  renewalOnly: readonly string[] | null | undefined,
  transferOpen: readonly string[] | null | undefined,
): string[] {
  const closed = new Set(renewalOnlyIn(departments, renewalOnly));
  const reopened = new Set(transferOpenIn(departments, renewalOnly, transferOpen));
  return departments.filter((code) => !closed.has(code) || reopened.has(code));
}
