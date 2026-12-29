"use client";

/**
 * The cover email that goes to YNHH with an Epic request. Shared by the Generate
 * and Term batch tabs.
 *
 * This text gets pasted into an email, and a browser copies the page's text
 * color along with the words. So the draft is black on white in both themes, and
 * copying a selection puts plain text on the clipboard, which takes on the
 * color and font of the email it lands in.
 */
import type { ClipboardEvent } from "react";
import { CopyButton } from "@/platform/ui/copy-button";

const EPIC_HELPDESK = "helpdesk@ynhh.org";

function copyAsPlainText(e: ClipboardEvent<HTMLDivElement>) {
  const text = window.getSelection()?.toString();
  if (!text) return;
  e.clipboardData.setData("text/plain", text);
  e.preventDefault();
}

export function EpicEmailDraft({ subject, body }: { subject: string; body: string }) {
  return (
    <div className="space-y-3">
      <div
        data-testid="epic-email-draft"
        onCopy={copyAsPlainText}
        className="space-y-2 rounded-xl border border-border bg-white p-4 text-sm text-black"
      >
        <p>To: {EPIC_HELPDESK}</p>
        <p>Subject: {subject}</p>
        <pre className="mt-3 whitespace-pre-wrap font-sans leading-relaxed">{body}</pre>
      </div>
      {/* The draft is long and generated, so a silent failure would leave the
          reader retyping it. It earns the errorMessage. */}
      <CopyButton
        label="Copy email"
        size="md"
        value={`To: ${EPIC_HELPDESK}\nSubject: ${subject}\n\n${body}`}
        errorMessage="Copy failed. Select the text above and copy manually."
      />
    </div>
  );
}
