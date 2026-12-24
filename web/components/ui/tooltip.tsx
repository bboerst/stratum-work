"use client"

import * as React from "react"
import * as TooltipPrimitive from "@radix-ui/react-tooltip"

import { clsx } from "clsx"
import { twMerge } from "tailwind-merge"

// Helper function since we're not using the one from lib/utils
function cn(...inputs: (string | undefined)[]) {
  return twMerge(clsx(inputs))
}

interface TooltipTouchContextValue {
  open: boolean;
  pinned: boolean;
  togglePinned: () => void;
  close: () => void;
  registerTrigger: (node: HTMLElement | null) => void;
  registerContent: (node: HTMLElement | null) => void;
}

const TooltipTouchContext = React.createContext<TooltipTouchContextValue | null>(null)

const TooltipProvider = TooltipPrimitive.Provider

export interface PinnedDismissOptions {
  doc: {
    addEventListener: (type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) => void;
    removeEventListener: (type: string, listener: EventListener, options?: boolean | EventListenerOptions) => void;
  };
  win: {
    addEventListener: (type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) => void;
    removeEventListener: (type: string, listener: EventListener, options?: boolean | EventListenerOptions) => void;
  };
  getTrigger: () => Node | null;
  getContent: () => Node | null;
  onDismiss: () => void;
}

/** Attach outside-tap, Escape, and scroll dismissal while a Radix Tooltip is touch-pinned. */
export function attachPinnedTooltipDismiss({
  doc,
  win,
  getTrigger,
  getContent,
  onDismiss,
}: PinnedDismissOptions): () => void {
  const onDown = (raw: Event) => {
    const node = (raw as PointerEvent).target as Node | null
    if (!node) return
    if (getTrigger()?.contains(node) || getContent()?.contains(node)) return
    onDismiss()
  }
  const onKey = (raw: Event) => {
    if ((raw as KeyboardEvent).key === "Escape") onDismiss()
  }
  const onScroll = (raw: Event) => {
    const node = raw.target as Node | null
    if (node && getContent()?.contains(node)) return
    onDismiss()
  }
  doc.addEventListener("pointerdown", onDown, true)
  doc.addEventListener("keydown", onKey)
  win.addEventListener("scroll", onScroll, { passive: true, capture: true })
  return () => {
    doc.removeEventListener("pointerdown", onDown, true)
    doc.removeEventListener("keydown", onKey)
    win.removeEventListener("scroll", onScroll, { capture: true })
  }
}

/**
 * Radix Tooltip extended for touch devices (#349): desktop hover and keyboard focus work as before; tapping on a
 * touch screen toggles the tooltip open, and tapping outside, tapping again, pressing Escape, or scrolling closes it.
 */
function Tooltip({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  children,
  ...props
}: React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const [pinned, setPinned] = React.useState(false)
  const triggerRef = React.useRef<HTMLElement | null>(null)
  const contentRef = React.useRef<HTMLElement | null>(null)
  const isControlled = controlledOpen !== undefined
  const open = isControlled ? controlledOpen : uncontrolledOpen

  const setOpen = React.useCallback((next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }, [isControlled, onOpenChange])

  const handleOpenChange = React.useCallback((next: boolean) => {
    // While pinned by a touch tap, ignore Radix's immediate hover/blur close until dismissed explicitly.
    if (!next && pinned) return
    setOpen(next)
  }, [pinned, setOpen])

  const close = React.useCallback(() => {
    setPinned(false)
    setOpen(false)
  }, [setOpen])

  const togglePinned = React.useCallback(() => {
    const next = !pinned
    setPinned(next)
    setOpen(next)
  }, [pinned, setOpen])

  const registerTrigger = React.useCallback((node: HTMLElement | null) => {
    triggerRef.current = node
  }, [])

  const registerContent = React.useCallback((node: HTMLElement | null) => {
    contentRef.current = node
  }, [])

  React.useEffect(() => {
    if (!pinned) return
    return attachPinnedTooltipDismiss({
      doc: document,
      win: window,
      getTrigger: () => triggerRef.current,
      getContent: () => contentRef.current,
      onDismiss: close,
    })
  }, [pinned, close])

  const ctx = React.useMemo<TooltipTouchContextValue>(
    () => ({ open, pinned, togglePinned, close, registerTrigger, registerContent }),
    [open, pinned, togglePinned, close, registerTrigger, registerContent],
  )

  return (
    <TooltipTouchContext.Provider value={ctx}>
      <TooltipPrimitive.Root open={open} onOpenChange={handleOpenChange} {...props}>
        {children}
      </TooltipPrimitive.Root>
    </TooltipTouchContext.Provider>
  )
}

const TooltipTrigger = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger>
>(({ onPointerDown, onClick, ...props }, ref) => {
  const ctx = React.useContext(TooltipTouchContext)
  const touchRef = React.useRef(false)
  const registerTrigger = ctx?.registerTrigger
  const setRefs = React.useCallback((node: HTMLButtonElement | null) => {
    registerTrigger?.(node)
    if (typeof ref === "function") ref(node)
    else if (ref) ref.current = node
  }, [registerTrigger, ref])

  return (
    <TooltipPrimitive.Trigger
      ref={setRefs}
      onPointerDown={(e) => {
        touchRef.current = e.pointerType === "touch" || e.pointerType === "pen"
        onPointerDown?.(e)
      }}
      onClick={(e) => {
        if (touchRef.current && ctx) {
          e.preventDefault()
          e.stopPropagation()
          ctx.togglePinned()
          touchRef.current = false
          return
        }
        onClick?.(e)
      }}
      {...props}
    />
  )
})
TooltipTrigger.displayName = "TooltipTrigger"

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 6, collisionPadding = 12, ...props }, ref) => {
  const ctx = React.useContext(TooltipTouchContext)
  const registerContent = ctx?.registerContent
  const setRefs = React.useCallback((node: HTMLDivElement | null) => {
    registerContent?.(node)
    if (typeof ref === "function") ref(node)
    else if (ref) ref.current = node
  }, [registerContent, ref])

  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        ref={setRefs}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "z-1000 max-w-[min(320px,calc(100vw-24px))] overflow-hidden rounded-none border border-sw-line-2 bg-sw-raise px-2.5 py-1.5 font-ui text-[11.5px] leading-[1.45] text-sw-text shadow-md animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
          className
        )}
        {...props}
      />
    </TooltipPrimitive.Portal>
  )
})
TooltipContent.displayName = "TooltipContent"

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }
