import { useRef, type ReactNode } from "react";
import { useGT } from "gt-react";

import { Button } from "./ui/button";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";

/**
 * A confirmation laid out like an Apple alert: narrow and centred, one plain line, two equal
 * buttons. It opens with focus on itself, so no ring shows until the keyboard moves it, and that
 * ring is grey: the only colour is a destructive action's red.
 */
export function AlertConfirm({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  destructive = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  confirmLabel: ReactNode;
  destructive?: boolean;
  onConfirm: () => void;
}) {
  const gt = useGT();
  const body = useRef<HTMLDivElement>(null);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogPopup
        bottomStickOnMobile={false}
        initialFocus={body}
        className="max-w-72 overflow-hidden text-center [--contrast-ring:var(--muted-foreground)] [--ring:var(--muted-foreground)]"
      >
        <div ref={body} tabIndex={-1} className="flex flex-col gap-1.5 px-5 pt-5 pb-4 outline-none">
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description ? <AlertDialogDescription>{description}</AlertDialogDescription> : null}
        </div>
        <div className="grid grid-cols-2 gap-2 px-4 pb-4">
          <AlertDialogClose render={<Button variant="alert" />}>{gt`Cancel`}</AlertDialogClose>
          <Button
            variant={destructive ? "alert-destructive" : "alert"}
            onClick={() => {
              onOpenChange(false);
              onConfirm();
            }}
          >
            {confirmLabel}
          </Button>
        </div>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
