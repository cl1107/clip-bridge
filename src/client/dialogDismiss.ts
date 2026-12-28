import { useMemo, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';

const SUPPORTS_DIALOG_CLOSEDBY =
  typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;

export function useDialogLightDismiss(ref: RefObject<HTMLDialogElement | null>) {
  const pressedOutsideRef = useRef(false);
  return useMemo(() => {
    const base = { closedby: 'any' } as Record<string, unknown>;
    if (SUPPORTS_DIALOG_CLOSEDBY) return base;
    const isOutside = (e: ReactPointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    return {
      ...base,
      onPointerDown: (e: ReactPointerEvent<HTMLDialogElement>) => {
        const dialog = ref.current;
        pressedOutsideRef.current = dialog ? isOutside(e, dialog) : false;
      },
      onPointerUp: (e: ReactPointerEvent<HTMLDialogElement>) => {
        const dialog = ref.current;
        if (pressedOutsideRef.current && dialog && isOutside(e, dialog)) {
          dialog.close();
        }
        pressedOutsideRef.current = false;
      },
    };
  }, [ref]);
}
