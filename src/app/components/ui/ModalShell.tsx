import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';

export interface ModalShellProps {
  open?: boolean;
  role?: 'dialog' | 'alertdialog';
  ariaLabel: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  onClose?: () => void;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  escapeDisabled?: boolean;
  modalClassName?: string;
  backdropClassName?: string;
  modalStyle?: CSSProperties;
  backdropStyle?: CSSProperties;
  backdropDataProps?: Record<`data-${string}`, string>;
  modalDataProps?: Record<`data-${string}`, string>;
  children: ReactNode;
}

interface ModalStackEntry {
  id: number;
  getCanCloseOnEscape: () => boolean;
  getOnClose: () => (() => void) | undefined;
}

let nextModalId = 1;
const modalStack: ModalStackEntry[] = [];
const modalOpenListeners = new Set<() => void>();
let globalKeydownAttached = false;

function notifyModalListeners(): void {
  for (const listener of modalOpenListeners) {
    listener();
  }
}

function handleGlobalModalKeyDown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  if (e.key !== 'Escape') return;
  const top = modalStack[modalStack.length - 1];
  if (!top) return;
  if (!top.getCanCloseOnEscape()) return;
  const closeFn = top.getOnClose();
  if (!closeFn) return;
  e.preventDefault();
  e.stopPropagation();
  closeFn();
}

function syncGlobalKeydownListener(): void {
  if (typeof window === 'undefined') return;
  if (modalStack.length > 0 && !globalKeydownAttached) {
    window.addEventListener('keydown', handleGlobalModalKeyDown);
    globalKeydownAttached = true;
  } else if (modalStack.length === 0 && globalKeydownAttached) {
    window.removeEventListener('keydown', handleGlobalModalKeyDown);
    globalKeydownAttached = false;
  }
}

function pushModalEntry(entry: ModalStackEntry): void {
  modalStack.push(entry);
  syncGlobalKeydownListener();
  notifyModalListeners();
}

function removeModalEntry(id: number): void {
  const idx = modalStack.findIndex((item) => item.id === id);
  if (idx === -1) return;
  modalStack.splice(idx, 1);
  syncGlobalKeydownListener();
  notifyModalListeners();
}

export function hasOpenModal(): boolean {
  return modalStack.length > 0;
}

export function subscribeModalOpen(cb: () => void): () => void {
  modalOpenListeners.add(cb);
  return () => {
    modalOpenListeners.delete(cb);
  };
}

export function ModalShell({
  open = true,
  role = 'dialog',
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  onClose,
  closeOnBackdrop = true,
  closeOnEscape = true,
  escapeDisabled = false,
  modalClassName,
  backdropClassName,
  modalStyle,
  backdropStyle,
  backdropDataProps,
  modalDataProps,
  children,
}: ModalShellProps) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const canCloseOnEscapeRef = useRef(Boolean(closeOnEscape && !escapeDisabled));
  canCloseOnEscapeRef.current = Boolean(closeOnEscape && !escapeDisabled);

  useEffect(() => {
    if (!open) return;
    const entry: ModalStackEntry = {
      id: nextModalId++,
      getCanCloseOnEscape: () => canCloseOnEscapeRef.current,
      getOnClose: () => onCloseRef.current,
    };
    pushModalEntry(entry);
    return () => {
      removeModalEntry(entry.id);
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className={backdropClassName ? `zrjd-modal-backdrop ${backdropClassName}` : 'zrjd-modal-backdrop'}
      style={backdropStyle}
      {...backdropDataProps}
      onClick={(e) => {
        if (e.target === e.currentTarget && closeOnBackdrop) {
          onClose?.();
        }
      }}
    >
      <div
        className={modalClassName ? `zrjd-modal ${modalClassName}` : 'zrjd-modal'}
        style={modalStyle}
        role={role}
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        {...modalDataProps}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
