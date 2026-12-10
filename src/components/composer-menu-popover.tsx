import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Command, CommandList } from '@/components/ui/command';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';

export interface ComposerMenuProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  side?: 'top' | 'bottom';
  activeValue: string | null;
  onActiveValueChange: (value: string | null) => void;
  onClose: () => void;
}

export function ComposerMenuPopover({
  open, anchorRef, side = 'top', activeValue, onActiveValueChange, onClose, children, maxListHeight = '200px',
}: ComposerMenuProps & { children: ReactNode; maxListHeight?: string }) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [anchorWidth, setAnchorWidth] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const el = anchorRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => setAnchorWidth(el.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, anchorRef]);

  useEffect(() => {
    if (!open || !activeValue) return;
    const list = listRef.current;
    if (!list) return;

    const activeEl = Array.from(
      list.querySelectorAll<HTMLElement>('[data-value]'),
    ).find((element) => element.getAttribute('data-value') === activeValue);

    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [open, activeValue]);

  if (!open) return null;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <PopoverAnchor virtualRef={anchorRef as RefObject<HTMLElement>} />
      <PopoverContent
        side={side}
        align="start"
        sideOffset={6}
        avoidCollisions={false}
        collisionPadding={8}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => {
          // Let clicks on the textarea / its toolbar pass through; closing on
          // outside-click is handled separately so we don't fight Radix's own
          // outside detection on the textarea itself.
          const target = e.target as Node | null;
          if (target && anchorRef.current?.contains(target)) {
            e.preventDefault();
          }
        }}
        style={anchorWidth ? { width: `${anchorWidth}px` } : undefined}
        className="min-w-[240px] p-0 overflow-hidden rounded-md ring-1 ring-foreground/10 dark:ring-foreground/15 bg-popover text-popover-foreground shadow-lg"
      >
        <Command
          shouldFilter={false}
          value={activeValue ?? undefined}
          onValueChange={(v) => onActiveValueChange(v)}
          className="bg-transparent p-0 rounded-none"
        >
          <CommandList
            ref={listRef}
            className="py-1"
            style={{
              maxHeight: `min(${maxListHeight}, var(--radix-popover-content-available-height, ${maxListHeight}))`,
            }}
          >
            {children}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
