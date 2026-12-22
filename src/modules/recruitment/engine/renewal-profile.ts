/**
 * Personal details for a renewal, read from the Hub instead of the form.
 *
 * The application form's Personal details section is shown to new applicants
 * and transfers only: a renewal is already a member, so the form does not ask
 * them for their name, NetID, phone and so on again. That left a renewal's
 * review page with no personal details at all. These rows fill that gap from
 * what the Hub already has: the applicant record made at submission, then the
 * member's own profile.
 *
 * Client-safe: no server imports.
 */

export type RenewalProfileSource = {
  applicant: {
    firstName: string;
    lastName: string;
    preferredFirstName?: string | null;
    email: string;
    netId?: string | null;
    phone?: string | null;
  };
  person?: {
    pronouns?: string | null;
    yaleAffiliation?: string | null;
    netId?: string | null;
    phone?: string | null;
    contactEmail?: string | null;
    gradYear?: string | null;
  } | null;
};

export type ProfileRow = { label: string; value: string };

function first(...values: (string | null | undefined)[]): string {
  for (const v of values) {
    const t = (v ?? "").trim();
    if (t) return t;
  }
  return "";
}

/** The rows a reviewer sees, in the same order as the form's own section.
 *  A value the Hub does not have comes back as "" so the page shows its
 *  usual "Not provided". */
export function renewalProfileRows({ applicant, person }: RenewalProfileSource): ProfileRow[] {
  return [
    { label: "First name", value: first(applicant.firstName) },
    { label: "Last name", value: first(applicant.lastName) },
    { label: "Preferred first name", value: first(applicant.preferredFirstName) },
    { label: "Pronouns", value: first(person?.pronouns) },
    { label: "Yale affiliation", value: first(person?.yaleAffiliation) },
    { label: "Yale NetID", value: first(applicant.netId, person?.netId) },
    { label: "Email address", value: first(applicant.email, person?.contactEmail) },
    { label: "Phone number", value: first(applicant.phone, person?.phone) },
    { label: "Graduation year", value: first(person?.gradYear) },
  ];
}
