import { useCallback, useEffect, useId, useRef, type ReactNode } from 'react';
import { Icon } from './Symbols';

interface PopconfirmProps {
  title: string;
  description?: string;
  confirmText?: string;
  cancelText?: string;
  triggerClassName?: string;
  triggerAriaLabel?: string;
  triggerDisabled?: boolean;
  triggerChildren: ReactNode;
  onConfirm: () => void | Promise<void>;
}

const SUPPORTS_ANCHOR_AREA =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area: block-end');

export function Popconfirm({
  title,
  description,
  confirmText = '确认删除',
  cancelText = '取消',
  triggerClassName = 'btn btn-danger',
  triggerAriaLabel,
  triggerDisabled = false,
  triggerChildren,
  onConfirm,
}: PopconfirmProps) {
  const popoverId = useId();
  const titleId = `${popoverId}-title`;
  const descId = `${popoverId}-desc`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const positionFallback = useCallback(() => {
    if (SUPPORTS_ANCHOR_AREA) return;
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;

    const triggerRect = trigger.getBoundingClientRect();
    const popRect = popover.getBoundingClientRect();
    const gap = 8;
    const margin = 12;

    let top = triggerRect.top - popRect.height - gap;
    if (top < margin) {
      top = Math.min(window.innerHeight - popRect.height - margin, triggerRect.bottom + gap);
    }
    let left = triggerRect.right - popRect.width;
    if (left < margin) {
      left = margin;
    } else if (left + popRect.width > window.innerWidth - margin) {
      left = window.innerWidth - popRect.width - margin;
    }

    popover.style.inset = 'auto';
    popover.style.margin = '0';
    popover.style.top = `${Math.max(margin, Math.round(top))}px`;
    popover.style.left = `${Math.round(left)}px`;
  }, []);

  useEffect(() => {
    const popover = popoverRef.current;
    if (!popover) return;

    const handleToggle = (event: Event) => {
      const toggleEvent = event as ToggleEvent;
      if (toggleEvent.newState === 'open') {
        positionFallback();
      }
    };

    popover.addEventListener('toggle', handleToggle);
    if (!SUPPORTS_ANCHOR_AREA) {
      const handleReposition = () => {
        if (popover.matches(':popover-open')) {
          positionFallback();
        }
      };
      window.addEventListener('resize', handleReposition);
      window.addEventListener('scroll', handleReposition, true);
      return () => {
        popover.removeEventListener('toggle', handleToggle);
        window.removeEventListener('resize', handleReposition);
        window.removeEventListener('scroll', handleReposition, true);
      };
    }

    return () => {
      popover.removeEventListener('toggle', handleToggle);
    };
  }, [positionFallback]);

  const handleCancel = () => {
    popoverRef.current?.hidePopover();
    triggerRef.current?.focus();
  };

  const handleConfirm = () => {
    popoverRef.current?.hidePopover();
    void onConfirm();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-label={triggerAriaLabel}
        disabled={triggerDisabled}
        popoverTarget={popoverId}
      >
        {triggerChildren}
      </button>
      <div
        ref={popoverRef}
        id={popoverId}
        popover="auto"
        role="dialog"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        className="popconfirm"
        data-testid="popconfirm"
      >
        <div className="popconfirm-body">
          <span className="popconfirm-icon" aria-hidden="true">
            <Icon name="trash" />
          </span>
          <div className="popconfirm-text">
            <p id={titleId} className="popconfirm-title">
              {title}
            </p>
            {description && (
              <p id={descId} className="popconfirm-desc">
                {description}
              </p>
            )}
          </div>
        </div>
        <div className="popconfirm-actions">
          <button
            type="button"
            className="btn btn-sm popconfirm-cancel"
            onClick={handleCancel}
          >
            {cancelText}
          </button>
          <button
            type="button"
            className="btn btn-sm popconfirm-confirm"
            onClick={handleConfirm}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </>
  );
}
