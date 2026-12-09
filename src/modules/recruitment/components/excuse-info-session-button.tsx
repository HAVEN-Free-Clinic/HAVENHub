"use client";

import { useState } from "react";
import { Button } from "@/platform/ui/button";
import { Modal } from "@/platform/ui/modal";
import { Field, Textarea } from "@/platform/ui/input";
import { SubmitButton } from "@/platform/ui/submit-button";

/**
 * Opens the reason form for excusing one applicant from the info session
 * requirement. Same shape as ExcuseAbsenceButton: the form posts straight to the
 * bound server action, which redirects, and the flash toast reports the outcome.
 */
export function ExcuseInfoSessionButton({
  name,
  currentReason,
  action,
}: {
  name: string;
  /** The reason already on file, if this is an edit rather than a first excuse. */
  currentReason: string | null;
  /** excuseInfoSessionAction, already bound to its cycle and application. */
  action: (formData: FormData) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        {currentReason ? "Edit excuse" : "Excuse from info session"}
      </Button>
      {open && (
        <Modal open onClose={() => setOpen(false)} title={`Excuse ${name} from the info session`}>
          <form action={action} className="space-y-4">
            <Field label="Reason" hint="Who excused them and why, for example what the department said." required>
              <Textarea name="reason" rows={4} defaultValue={currentReason ?? ""} required />
            </Field>
            <p className="text-sm text-foreground-soft">
              They will no longer be flagged for missing the info session, and rejecting flagged
              applicants will skip them. It does not record a check-in.
            </p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <SubmitButton size="sm" pendingLabel="Saving…">
                Save excuse
              </SubmitButton>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
