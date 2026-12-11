import { useRef, type ReactNode } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import { cn } from '../lib/cn';
export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  className,
  dismissible = true,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
  className?: string;
  dismissible?: boolean | (() => boolean);
}) {
  const popup = useRef<HTMLDivElement>(null);
  // A live predicate can guard an operation before its pending render reaches the dialog.
  const canDismiss = typeof dismissible === 'function' ? dismissible : () => dismissible;
  return (
    <Dialog.Root
      open={open}
      disablePointerDismissal={!canDismiss()}
      onOpenChange={(next, details) => {
        if (!next && !canDismiss()) details.cancel();
        else onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="dialog-backdrop" />
        <Dialog.Viewport className="dialog-viewport">
          <Dialog.Popup
            ref={popup}
            initialFocus={() =>
              popup.current?.querySelector<HTMLElement>('[data-autofocus]') ?? true
            }
            className={cn('dialog-popup', className)}
          >
            <div className="dialog-heading">
              <Dialog.Title className="dialog-title">{title}</Dialog.Title>
              {canDismiss() && (
                <Dialog.Close className="button button-ghost button-icon" aria-label="Close dialog">
                  <X size={16} />
                </Dialog.Close>
              )}
            </div>
            {description ? (
              <Dialog.Description className="dialog-description">{description}</Dialog.Description>
            ) : (
              <Dialog.Description className="sr-only">{title}</Dialog.Description>
            )}
            {children}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
