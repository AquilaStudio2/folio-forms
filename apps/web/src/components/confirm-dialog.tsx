import { useEffect, useId, useRef } from "react";

import { Button } from "@/components/ui";

interface ConfirmDialogProps {
  /** Omit for an acknowledgement dialog with only the cancel button. */
  confirmLabel?: string;
  cancelLabel: string;
  description?: string;
  onCancel: () => void;
  onConfirm?: () => void;
  open: boolean;
  title: string;
}

export const ConfirmDialog = ({
  cancelLabel,
  confirmLabel,
  description,
  onCancel,
  onConfirm,
  open,
  title,
}: ConfirmDialogProps) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);
  return (
    <dialog
      ref={dialogRef}
      aria-describedby={description ? descriptionId : undefined}
      aria-labelledby={titleId}
      className="m-auto w-full max-w-lg rounded-[var(--radius)] border border-[var(--line)] bg-[var(--paper)] p-6 text-[var(--ink)] shadow-xl backdrop:bg-black/35"
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <h2 id={titleId} className="text-lg font-semibold">
        {title}
      </h2>
      {description ? (
        <p id={descriptionId} className="mt-2 text-sm text-[var(--ink-soft)]">
          {description}
        </p>
      ) : null}
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <Button
          autoFocus
          type="button"
          variant={onConfirm ? "secondary" : "primary"}
          onClick={onCancel}
        >
          {cancelLabel}
        </Button>
        {onConfirm && confirmLabel ? (
          <Button type="button" onClick={onConfirm}>
            {confirmLabel}
          </Button>
        ) : null}
      </div>
    </dialog>
  );
};
