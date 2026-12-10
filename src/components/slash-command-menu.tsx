'use client';

import { createContext, useEffect, useRef, type RefObject } from 'react';
import { ListChecks, Target, type LucideIcon } from 'lucide-react';
import { Command, CommandGroup, CommandItem, CommandList } from '@/components/ui/command';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import type { ComposerSlashCommand, SupportedSlashCommand } from '@/lib/slash-commands';
import type { WorkspaceSkillMenuItem } from '@/lib/workspace-skills';

/** Lets Chat opt its nested welcome composer into the same command catalog. */
export const ComposerSlashCommandsContext = createContext(false);

export type SlashMenuItem = ComposerSlashCommand | WorkspaceSkillMenuItem;

export function slashItemToken(item: SlashMenuItem): string {
  return 'command' in item ? item.command : `/${item.name}`;
}

export function slashItemValue(item: SlashMenuItem): string {
  return 'command' in item ? `command:${item.command}` : `skill:${item.name}`;
}

interface SlashCommandMenuProps {
  anchorRef: RefObject<HTMLElement | null>;
  side: 'top' | 'bottom';
  commands: ComposerSlashCommand[];
  skills: WorkspaceSkillMenuItem[];
  activeValue: string;
  onActiveValueChange: (value: string) => void;
  onSelect: (item: SlashMenuItem) => void;
  onClose: () => void;
}

export function SlashCommandMenu({
  anchorRef, side, commands, skills, activeValue, onActiveValueChange, onSelect, onClose,
}: SlashCommandMenuProps) {
  const commandIcons: Partial<Record<SupportedSlashCommand, LucideIcon>> = { '/goal': Target };
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [activeValue]);

  function renderItem(item: SlashMenuItem) {
    const value = slashItemValue(item);
    const Icon = 'command' in item ? commandIcons[item.command] : ListChecks;
    const { description } = item;
    return (
      <CommandItem
        key={value}
        value={value}
        onMouseDown={(event) => event.preventDefault()}
        onSelect={() => onSelect(item)}
        className="grid grid-cols-[1rem_minmax(0,12rem)_minmax(0,1fr)] items-center gap-x-2 px-3 py-1.5 text-sm cursor-pointer"
      >
        {Icon ? <Icon className="size-4 shrink-0 text-muted-foreground" /> : <span aria-hidden="true" />}
        <span className="truncate font-medium">{slashItemToken(item)}</span>
        <span className="truncate text-xs text-muted-foreground" title={description}>{description}</span>
      </CommandItem>
    );
  }

  return (
    <Popover open onOpenChange={(open) => { if (!open) onClose(); }}>
      <PopoverAnchor virtualRef={anchorRef as RefObject<HTMLElement>} />
      <PopoverContent
        side={side}
        align="start"
        sideOffset={6}
        avoidCollisions={false}
        collisionPadding={8}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => {
          if (anchorRef.current?.contains(event.target as Node)) event.preventDefault();
        }}
        className="w-(--radix-popover-trigger-width) max-w-[calc(100vw-2rem)] rounded-lg p-0 overflow-hidden ring-1 ring-foreground/10 dark:ring-foreground/15 bg-popover text-popover-foreground shadow-lg"
      >
        <Command
          shouldFilter={false}
          value={activeValue}
          onValueChange={onActiveValueChange}
          className="bg-transparent p-0 rounded-none"
        >
          {/* CommandItem appends a check icon. Keep it out of the three-column grid. */}
          <CommandList
            ref={listRef}
            className="py-1 [&_[data-slot=command-item]>svg:last-child]:hidden"
            style={{ maxHeight: 'min(320px, 40vh, var(--radix-popover-content-available-height, 320px))' }}
          >
            {commands.length > 0 && (
              <CommandGroup heading="Commands" className="p-0">
                {commands.map(renderItem)}
              </CommandGroup>
            )}
            {skills.length > 0 && (
              <CommandGroup heading="Workspace skills" className="p-0">
                {skills.map(renderItem)}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
