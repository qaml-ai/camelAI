'use client';

import { createContext, useEffect, useRef, type RefObject } from 'react';
import { Target, type LucideIcon } from 'lucide-react';
import { Command, CommandGroup, CommandItem, CommandList } from '@/components/ui/command';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import type { ComposerSlashCommand, SupportedSlashCommand } from '@/lib/slash-commands';

/** Lets Chat opt its nested welcome composer into the same command catalog. */
export const ComposerSlashCommandsContext = createContext(false);

interface SlashCommandMenuProps {
  anchorRef: RefObject<HTMLElement | null>;
  items: ComposerSlashCommand[];
  activeValue: string;
  onActiveValueChange: (value: string) => void;
  onSelect: (item: ComposerSlashCommand) => void;
  onClose: () => void;
}

export function SlashCommandMenu({
  anchorRef, items, activeValue, onActiveValueChange, onSelect, onClose,
}: SlashCommandMenuProps) {
  const commandIcons: Partial<Record<SupportedSlashCommand, LucideIcon>> = { '/goal': Target };
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [activeValue]);

  return (
    <Popover open onOpenChange={(open) => { if (!open) onClose(); }}>
      <PopoverAnchor virtualRef={anchorRef as RefObject<HTMLElement>} />
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        avoidCollisions={false}
        collisionPadding={8}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => {
          if (anchorRef.current?.contains(event.target as Node)) event.preventDefault();
        }}
        className="w-80 max-w-[calc(100vw-2rem)] rounded-lg p-0 overflow-hidden ring-1 ring-foreground/10 bg-popover text-popover-foreground shadow-lg"
      >
        <Command
          shouldFilter={false}
          value={activeValue}
          onValueChange={onActiveValueChange}
          className="bg-transparent p-0 rounded-none"
        >
          <CommandList
            ref={listRef}
            className="py-1"
            style={{ maxHeight: 'min(200px, var(--radix-popover-content-available-height, 200px))' }}
          >
            <CommandGroup className="p-0">
              {items.map((item) => {
                const Icon = commandIcons[item.command];
                return (
                  <CommandItem
                    key={item.command}
                    value={item.command}
                    onMouseDown={(event) => event.preventDefault()}
                    onSelect={() => onSelect(item)}
                    className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer"
                  >
                    {Icon && <Icon className="size-4 shrink-0 text-muted-foreground" />}
                    <span className="shrink-0 font-mono font-medium">{item.command}</span>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{item.description}</span>
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
