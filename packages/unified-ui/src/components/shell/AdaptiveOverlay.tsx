import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { useBackDismiss } from "@/lib/mobile-shell";

export interface AdaptiveOverlayProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  isMobile: boolean;
  kind?: "popover" | "dialog";
  widthClass?: string;
  align?: "left" | "right" | "center";
  placement?: "top" | "bottom";
  closeLabel?: string;
  className?: string;
  children: React.ReactNode;
}

export function AdaptiveOverlay({
  open,
  onClose,
  title,
  isMobile,
  kind = "dialog",
  widthClass = "w-[360px]",
  align = "right",
  placement = "top",
  closeLabel = "Close",
  className = "",
  children,
}: AdaptiveOverlayProps) {
  const dragStartY = useRef<number | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);

  useBackDismiss(open, onClose);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  if (isMobile) {
    return (
      <div
        className="fixed inset-0 z-50 flex items-end bg-black/55 backdrop-blur-[1px]"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div
          ref={sheetRef}
          className={`orca-sheet-animate flex max-h-[88%] w-full flex-col overflow-hidden rounded-t-2xl border-t border-border bg-popover text-popover-foreground pb-safe orca-floating ${className}`}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            className="flex shrink-0 cursor-grab items-center justify-center py-2.5 touch-none"
            onPointerDown={(e) => {
              dragStartY.current = e.clientY;
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (dragStartY.current === null || !sheetRef.current) return;
              const dy = Math.max(0, e.clientY - dragStartY.current);
              sheetRef.current.style.transform = `translateY(${dy}px)`;
            }}
            onPointerUp={(e) => {
              if (dragStartY.current === null || !sheetRef.current) return;
              const dy = e.clientY - dragStartY.current;
              dragStartY.current = null;
              sheetRef.current.style.transform = "";
              if (dy > 90) onClose();
            }}
            onPointerCancel={() => {
              dragStartY.current = null;
              if (sheetRef.current) sheetRef.current.style.transform = "";
            }}
          >
            <span className="h-1 w-9 rounded-full bg-muted-foreground/35" />
          </div>
          {title ? (
            <div className="flex shrink-0 items-center justify-between border-b border-border px-4 pb-2.5">
              <h3 className="truncate text-[14px] font-semibold text-foreground">{title}</h3>
              <button
                type="button"
                onClick={onClose}
                aria-label={closeLabel}
                className="orca-touch-target inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>
          ) : null}
          <div className="orca-scrollbar min-h-0 flex-1 overflow-y-auto">{children}</div>
        </div>
      </div>
    );
  }

  if (kind === "popover") {
    const posCls =
      placement === "top" ? "bottom-full mb-2" : "top-full mt-1.5";
    const alignCls =
      align === "left"
        ? "left-0"
        : align === "center"
          ? "left-1/2 -translate-x-1/2"
          : "right-0";
    return (
      <>
        <div className="fixed inset-0 z-40" onClick={onClose} aria-hidden="true" />
        <div
          className={`orca-popover-animate absolute ${posCls} ${alignCls} z-50 ${widthClass} max-w-[calc(100vw-24px)] overflow-hidden rounded-xl border border-(--floating-border-default) bg-popover text-popover-foreground orca-floating ${className}`}
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-label={title}
        >
          {title ? (
            <div className="flex items-center justify-between border-b border-border px-3 py-2">
              <span className="truncate text-[12.5px] font-semibold text-foreground">{title}</span>
              <button
                type="button"
                onClick={onClose}
                aria-label={closeLabel}
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ) : null}
          {children}
        </div>
      </>
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className={`orca-popover-animate flex max-h-[88dvh] ${widthClass} max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-xl border border-(--floating-border-default) bg-popover text-popover-foreground orca-floating ${className}`}
        onClick={(e) => e.stopPropagation()}
      >
        {title ? (
          <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
            <h3 className="truncate text-[14px] font-semibold text-foreground">{title}</h3>
            <button
              type="button"
              onClick={onClose}
              aria-label={closeLabel}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </div>
        ) : null}
        <div className="orca-scrollbar min-h-0 flex-1 overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}
