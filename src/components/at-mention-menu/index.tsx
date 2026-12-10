'use client';

import {
  useEffect,
  useMemo,
  type MouseEvent,
} from 'react';
import { FolderGit2, Plus } from 'lucide-react';
import {
  CommandGroup,
  CommandItem,
} from '@/components/ui/command';
import { ComposerMenuPopover, type ComposerMenuProps } from '@/components/composer-menu-popover';
import { IntegrationIcon } from '@/lib/integration-icons';
import { getIntegrationDefinition } from '@/lib/integration-registry';
import {
  filterMentionables,
  rankMentionables,
} from '@/lib/mentions';
import type { AtMentionEntity } from '@/types';

export interface AtMentionMenuProps extends ComposerMenuProps {
  query: string;
  items: AtMentionEntity[];
  onSelect: (item: AtMentionEntity) => void;
  onAddNewClick: () => void;
}

const ADD_CONNECTION_VALUE = '__add_connection__';

function keepComposerFocused(event: MouseEvent<HTMLDivElement>) {
  // The textarea owns menu visibility, so preserve its focus until cmdk's
  // click handler can select the row.
  event.preventDefault();
}

export function mentionItemValue(item: Pick<AtMentionEntity, 'kind' | 'id'>): string {
  return `${item.kind}:${item.id}`;
}

export function AtMentionMenu({
  open,
  query,
  items,
  anchorRef,
  side = 'top',
  activeValue,
  onActiveValueChange,
  onSelect,
  onClose,
  onAddNewClick,
}: AtMentionMenuProps) {
  const mentionableItems = useMemo(
    () => filterMentionables(items),
    [items],
  );
  const filtered = useMemo(
    () => rankMentionables(mentionableItems, query),
    [mentionableItems, query],
  );

  const showAddRow = mentionableItems.length === 0;

  // Keep activeValue in sync with the visible list — pick the first match when
  // the current selection drops out, or when the list opens.
  useEffect(() => {
    if (!open) return;
    if (showAddRow) {
      if (activeValue !== ADD_CONNECTION_VALUE) {
        onActiveValueChange(ADD_CONNECTION_VALUE);
      }
      return;
    }
    if (filtered.length === 0) return;
    const stillVisible = activeValue &&
      filtered.some((item) => mentionItemValue(item) === activeValue);
    if (!stillVisible) {
      onActiveValueChange(mentionItemValue(filtered[0]!));
    }
  }, [open, filtered, activeValue, onActiveValueChange, showAddRow]);

  if (!open) return null;

  const renderItem = (item: AtMentionEntity) => {
    const itemValue = mentionItemValue(item);
    const def = item.kind === 'connection'
      ? getIntegrationDefinition(item.integration_type)
      : null;
    return (
      <CommandItem
        key={itemValue}
        value={itemValue}
        onMouseDown={keepComposerFocused}
        onSelect={() => onSelect(item)}
        className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer"
      >
        {item.kind === 'connection' ? (
          <IntegrationIcon
            type={item.integration_type}
            size={16}
            className="size-4 shrink-0"
          />
        ) : (
          <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
        <span className="shrink-0 pl-3 text-xs text-muted-foreground">
          {item.kind === 'connection'
            ? def?.displayName ?? item.integration_type
            : 'Project'}
        </span>
      </CommandItem>
    );
  };

  return (
    <ComposerMenuPopover open={open} anchorRef={anchorRef} side={side} activeValue={activeValue}
      onActiveValueChange={onActiveValueChange} onClose={onClose}>
      <CommandGroup className="p-0">
        {showAddRow ? (
          <CommandItem
            value={ADD_CONNECTION_VALUE}
            onMouseDown={keepComposerFocused}
            onSelect={() => {
              onAddNewClick();
              onClose();
            }}
            className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer"
          >
            <Plus className="size-4 shrink-0" />
            <span className="font-medium">Add a connection</span>
          </CommandItem>
        ) : filtered.map(renderItem)}
      </CommandGroup>
    </ComposerMenuPopover>
  );
}
