/**
 * The "Request a change" link on a course page. Directors who see a course can
 * ask IT to change it without any course management access: the link opens
 * Submit a request with a starter message naming the course, and the director
 * types what should change and sends it themselves.
 */

/** Where the link goes: Submit a request, ready-made with a message naming the course. */
export function changeRequestHref(courseTitle: string): string {
  const message = `Change request for the course "${courseTitle}"\n\nWhat should change:\n`;
  return `/support/new?message=${encodeURIComponent(message)}`;
}
