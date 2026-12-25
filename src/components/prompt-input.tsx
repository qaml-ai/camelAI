'use client';

import { memo, useContext, useMemo, useRef, useState, useCallback, useEffect } from 'react';
import type {
  AvailabilityProvider,
  ChatMessage,
  CompletionProvider,
} from '@hyperwrite/autocomplete';
import { ArrowUp, Square, Loader2, Plus, Mic } from 'lucide-react';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from '@/components/ui/input-group';
import { AttachmentList, type Attachment } from '@/components/attachment-list';
import { ComposerAutocomplete } from '@/components/composer-autocomplete';
import { ContextIndicator } from '@/components/context-indicator';
import { VoiceRecorderBar } from '@/components/voice-recorder';
import { cn } from '@/lib/utils';
import { useVoiceRecording } from '@/hooks/use-voice-recording';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { LLM_MODEL_OPTIONS } from '@/lib/llm-provider-config';
import { ModelPicker } from '@/components/model-picker';
import {
  modelCatalogEntriesForIds,
} from '@/lib/model-catalog';
import type {
  ModelPausedReason,
  ModelPickerOption,
} from '@/lib/model-picker-access';
import type { RecentModelScope } from '@/lib/recent-model';
import type { AtMentionEntity, LlmModel } from '@/types';
import { AtMentionMenu, mentionItemValue } from '@/components/at-mention-menu';
import { ComposerSlashCommandsContext, SlashCommandMenu, slashItemToken, slashItemValue, type SlashMenuItem } from '@/components/slash-command-menu';
import { composerCommandAwaitingArgument, composerSlashQuery, matchComposerSlashCommands } from '@/lib/slash-commands';
import { ComposerMentionDecorations } from '@/components/at-mention-menu/composer-mention-overlay';
import { rankWorkspaceSkills } from '@/lib/workspace-skill-menu';
import type { WorkspaceSkillMenuItem } from '@/lib/workspace-skills';
import { useMentionTrigger } from '@/components/at-mention-menu/use-mention-trigger';
import {
  buildSlugMap,
  rankMentionables,
  slugForMentionable,
  filterMentionables,
} from '@/lib/mentions';

export interface PromptInputAutocompleteConfig {
  enabled: boolean;
  contextKey: string;
  messages?: readonly ChatMessage[];
  systemPrompt?: string;
  additionalContext?: string;
  getSuggestions: CompletionProvider;
  getAvailability?: AvailabilityProvider;
}

interface PromptInputProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop?: () => void;
  placeholder?: string;
  animatedPlaceholder?: string;
  disabled?: boolean;
  isLoading?: boolean;
  isAssistantRunning?: boolean;
  minHeight?: string;
  className?: string;
  autoFocus?: boolean;
  onFocus?: () => void;
  onBlur?: () => void;
  // File upload props
  attachments?: Attachment[];
  onFilesSelected?: (files: File[]) => void;
  onAttachmentRemove?: (id: string) => void;
  workspaceId?: string | null;
  // Voice recording props
  enableVoiceRecording?: boolean;
  // Context indicator props
  contextUsedPercent?: number | null;
  onCompact?: () => void;
  model?: LlmModel;
  onModelChange?: (model: LlmModel) => void;
  modelOptions?: ReadonlyArray<ModelPickerOption>;
  modelDisabled?: boolean;
  isOrgAdmin?: boolean;
  onLockedModelSelect?: (model: LlmModel) => void;
  onUnlockRequest?: () => void;
  showMoreModelsCta?: boolean;
  pausedSection?: { reason: ModelPausedReason } | null;
  recentModelScope?: RecentModelScope | null;
  // Ref for programmatic focus
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  // @-mention menu for configured connections and projects
  mentionables?: AtMentionEntity[];
  skills?: WorkspaceSkillMenuItem[];
  onMentionAddNewClick?: () => void;
  mentionMenuSide?: 'top' | 'bottom';
  slashMenuSide?: 'top' | 'bottom';
  onMentionMenuOpenChange?: (open: boolean) => void;
  slashCommands?: boolean;
  // Predictive text inline autocomplete (wraps textarea only)
  autocomplete?: PromptInputAutocompleteConfig | null;
}

interface SendButtonProps {
  showStopButton: boolean;
  isSubmitDisabled: boolean;
  isLoading: boolean;
  onClick: (e: React.MouseEvent) => void;
}

const LONG_PASTE_CHAR_THRESHOLD = 8_000;
const DEFAULT_MODEL_OPTIONS = modelCatalogEntriesForIds(
  LLM_MODEL_OPTIONS.map((option) => option.value),
);

const MemoizedSendButton = memo(function MemoizedSendButton({
  showStopButton,
  isSubmitDisabled,
  isLoading,
  onClick,
}: SendButtonProps) {
  return (
    <InputGroupButton
      type={showStopButton ? 'button' : 'submit'}
      size="icon-sm"
      variant={showStopButton ? 'destructive' : 'default'}
      disabled={isSubmitDisabled}
      onClick={onClick}
      className="rounded-full"
    >
      {isLoading ? (
        <Loader2 className="size-4 animate-spin" />
      ) : showStopButton ? (
        <Square className="size-3" />
      ) : (
        <ArrowUp className="size-4" />
      )}
    </InputGroupButton>
  );
});

export function PromptInput({
  value,
  onChange,
  onSubmit,
  onStop,
  placeholder = 'Type a message...',
  animatedPlaceholder,
  disabled = false,
  isLoading = false,
  isAssistantRunning = false,
  minHeight = '44px',
  className,
  autoFocus = false,
  onFocus,
  onBlur,
  attachments = [],
  onFilesSelected,
  onAttachmentRemove,
  workspaceId,
  enableVoiceRecording = true,
  contextUsedPercent,
  onCompact,
  model,
  onModelChange,
  modelOptions = DEFAULT_MODEL_OPTIONS,
  modelDisabled = false,
  isOrgAdmin = false,
  onLockedModelSelect,
  onUnlockRequest,
  showMoreModelsCta = false,
  pausedSection = null,
  recentModelScope,
  textareaRef,
  mentionables,
  skills,
  onMentionAddNewClick,
  mentionMenuSide = 'top',
  slashMenuSide = 'top',
  onMentionMenuOpenChange,
  slashCommands,
  autocomplete = null,
}: PromptInputProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const onStopRef = useRef(onStop);
  onStopRef.current = onStop;

  // @-mention state
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const effectiveTextareaRef = textareaRef ?? internalTextareaRef;
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const [caretPos, setCaretPos] = useState(0);
  const [isFocused, setIsFocused] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const [activeMentionValue, setActiveMentionValue] = useState<string | null>(null);
  const inheritedSlashCommands = useContext(ComposerSlashCommandsContext);
  const [activeSlashValue, setActiveSlashValue] = useState('');
  const [dismissedSlashValue, setDismissedSlashValue] = useState<string | null>(null);
  const textareaWrapperRef = useRef<HTMLDivElement | null>(null);
  const [textareaScroll, setTextareaScroll] = useState({ top: 0, left: 0 });
  // Touch-only autocomplete accept pill renders here, out of the toolbar's flow.
  const [autocompleteAcceptSlot, setAutocompleteAcceptSlot] = useState<HTMLSpanElement | null>(null);

  const mentionableItems = useMemo(
    () => filterMentionables(mentionables ?? []),
    [mentionables],
  );
  const mentionsEnabled = mentionableItems.length > 0
    || onMentionAddNewClick !== undefined;
  const mentionTrigger = useMentionTrigger({
    value,
    caretPos,
    enabled: mentionsEnabled && isFocused && !isComposing && !disabled,
  });
  const slugMap = useMemo(
    () => buildSlugMap(mentionableItems),
    [mentionableItems],
  );

  const rankedMentionables = useMemo(() => {
    return rankMentionables(
      mentionableItems,
      mentionTrigger.query,
    );
  }, [mentionableItems, mentionTrigger.query]);

  // Escape (or outside-click) closes the menu but the trigger conditions
  // still hold, so we lock out re-opening until the user types or moves the
  // caret away.
  const [menuLockout, setMenuLockout] = useState<{ value: string; caret: number } | null>(null);
  const closeMentionMenu = useCallback(() => {
    setActiveMentionValue(null);
    const ta = effectiveTextareaRef.current;
    if (ta) setMenuLockout({ value: ta.value, caret: ta.selectionStart });
  }, [effectiveTextareaRef]);
  const isLockedOut = menuLockout?.value === value && menuLockout.caret === caretPos;
  const hasAnyItems = mentionableItems.length > 0;
  const hasMatches = rankedMentionables.length > 0;
  // When the user has mentionable items but no match for their current query, hide
  // the menu — Slack-style.
  const matchesAvailable = !hasAnyItems || hasMatches;
  const mentionMenuOpen = mentionTrigger.open && !isLockedOut && matchesAvailable;
  const mentionRefreshActive = mentionTrigger.open && !isLockedOut;

  const lastReportedMentionRefreshActiveRef = useRef(false);
  useEffect(() => {
    if (lastReportedMentionRefreshActiveRef.current === mentionRefreshActive) return;
    lastReportedMentionRefreshActiveRef.current = mentionRefreshActive;
    onMentionMenuOpenChange?.(mentionRefreshActive);
  }, [mentionRefreshActive, onMentionMenuOpenChange]);

  const insertToken = useCallback((start: number, end: number, token: string) => {
    const nextValue = value.slice(0, start) + token + value.slice(end);
    const nextCaret = start + token.length;
    onChange(nextValue);
    setMenuLockout({ value: nextValue, caret: nextCaret });
    setCaretPos(nextCaret);
    requestAnimationFrame(() => {
      effectiveTextareaRef.current?.setSelectionRange(nextCaret, nextCaret);
    });
  }, [value, onChange, effectiveTextareaRef]);

  function insertMention(item: AtMentionEntity) {
    const slug = slugForMentionable(item, slugMap);
    if (mentionTrigger.open && slug) {
      insertToken(mentionTrigger.triggerStart, mentionTrigger.triggerEnd, `@${slug} `);
    }
  }

  const updateCaretPos = useCallback(() => {
    const ta = effectiveTextareaRef.current;
    if (!ta) return;
    const caret = ta.selectionStart;
    setCaretPos(caret);
    setMenuLockout((lock) => lock?.caret === caret ? lock : null);
  }, [effectiveTextareaRef]);

  const handleAutocompleteValueChange = useCallback((nextValue: string) => {
    onChange(nextValue);
    requestAnimationFrame(updateCaretPos);
    setMenuLockout(null);
  }, [onChange, updateCaretPos]);

  // Track latest value for voice recording callback
  const valueRef = useRef(value);
  valueRef.current = value;

  // Voice recording
  const {
    state: voiceState,
    startRecording,
    stopRecording,
    cancelRecording,
    isSupported: isVoiceSupported,
    analyser,
    recordingStartTime,
  } = useVoiceRecording({
    onTranscript: (text) => {
      // Use ref to get latest value, preserving any edits made during recording
      const currentValue = valueRef.current;
      const newValue = currentValue.trim() ? `${currentValue} ${text}` : text;
      onChange(newValue);
    },
    onError: (error) => {
      console.error('[PromptInput] Voice error:', error);
    },
  });

  const isWarmingUp = voiceState === 'warming_up';
  const isRecording = voiceState === 'recording';
  const isTranscribing = voiceState === 'transcribing';
  const isActiveRecording = isWarmingUp || isRecording;
  const showVoiceButton = enableVoiceRecording && isVoiceSupported;

  // Show stop button when assistant is running and input is empty
  const showStopButton = Boolean(isAssistantRunning && !value.trim() && onStop);
  const effectivePlaceholder = animatedPlaceholder ?? placeholder;
  const hasUploadingAttachments = attachments.some(a => a.status === 'uploading');
  const hasCompletedAttachments = attachments.some(a => a.status === 'complete');
  const commandsEnabled = slashCommands ?? inheritedSlashCommands;
  // A bare `/goal ` is not a message yet: hold the send until its argument is typed.
  const hasSendableText = Boolean(value.trim()) && !composerCommandAwaitingArgument(value, commandsEnabled);
  const slashTrigger = (commandsEnabled || skills?.length) && isFocused && !isComposing
    && !disabled && !isActiveRecording && !mentionMenuOpen && dismissedSlashValue !== value
    ? composerSlashQuery(value, caretPos, commandsEnabled)
    : null;
  const query = slashTrigger?.query;
  const commands = commandsEnabled && query !== undefined ? matchComposerSlashCommands(query) : [];
  const rankedSkills = useMemo(
    () => skills && query !== undefined ? rankWorkspaceSkills(skills, query) : [],
    [skills, query],
  );
  const slashItems = [...commands, ...rankedSkills];
  const activeSlashItem = slashItems.find((item) => slashItemValue(item) === activeSlashValue) ?? slashItems[0];
  const slashMenuOpen = Boolean(activeSlashItem);
  const navigatedSlashMenu = useRef(false);
  useEffect(() => {
    if (!slashMenuOpen) {
      setActiveSlashValue('');
      navigatedSlashMenu.current = false;
    }
  }, [slashMenuOpen]);
  useEffect(() => {
    setDismissedSlashValue(null);
  }, [value]);

  function insertSlashItem(item: SlashMenuItem) {
    if (!slashTrigger) return;
    const { end } = slashTrigger;
    const separator = value.slice(end, end + 1);
    const completion = 'command' in item ? item.insertText : `/${item.name} `;
    insertToken(0, end + separator.length, completion.trimEnd() + (separator || ' '));
  }

  const isAutocompleteEnabled = Boolean(
    autocomplete?.enabled
    && !disabled
    && !isActiveRecording
    && !isTranscribing
    && !mentionMenuOpen
    && !slashMenuOpen
  );

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    if (!onFilesSelected || disabled) return;

    const files = Array.from(e.clipboardData.files);
    if (files.length > 0) {
      e.preventDefault();
      onFilesSelected(files);
      return;
    }

    const pastedText = e.clipboardData.getData('text/plain');
    if (pastedText && pastedText.length > LONG_PASTE_CHAR_THRESHOLD) {
      e.preventDefault();
      onFilesSelected([
        new File([pastedText], 'pasted-text.txt', { type: 'text/plain' }),
      ]);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (isComposing || e.nativeEvent.isComposing) return;
    // A held Enter can outlast acknowledgement and turn Send into Stop.
    if (e.key === 'Enter' && !e.shiftKey && e.repeat) {
      e.preventDefault();
      return;
    }
    if (activeSlashItem && slashTrigger) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setDismissedSlashValue(value);
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        navigatedSlashMenu.current = true;
        const direction = e.key === 'ArrowDown' ? 1 : -1;
        const index = (slashItems.indexOf(activeSlashItem) + direction + slashItems.length) % slashItems.length;
        setActiveSlashValue(slashItemValue(slashItems[index]!));
        return;
      }
      // The token is already this item and the draft goes on after it: Enter sends
      // the draft as typed. A bare token still completes (`/goal` -> `/goal `), as before.
      const exact = value.slice(0, slashTrigger.end) === slashItemToken(activeSlashItem)
        && value.slice(slashTrigger.end).trim() !== '';
      if (e.key === 'Tab' || (e.key === 'Enter' && !exact && (
        'command' in activeSlashItem || navigatedSlashMenu.current || activeSlashItem.name.startsWith(slashTrigger.query)
      ))) {
        e.preventDefault();
        insertSlashItem(activeSlashItem);
        return;
      }
    }

    if (mentionMenuOpen) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMentionMenu();
        return;
      }
      if (rankedMentionables.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        const index = rankedMentionables.findIndex((item) => mentionItemValue(item) === activeMentionValue);
        const next = e.key === 'ArrowDown' ? index + 1 : (index <= 0 ? rankedMentionables.length : index) - 1;
        setActiveMentionValue(mentionItemValue(rankedMentionables[next % rankedMentionables.length]!));
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        const mention = rankedMentionables.find((item) => mentionItemValue(item) === activeMentionValue) ?? rankedMentionables[0];
        if (mention) {
          e.preventDefault();
          insertMention(mention);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          onMentionAddNewClick?.();
          closeMentionMenu();
          return;
        }
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (showStopButton) {
        onStopRef.current?.();
      } else if ((hasSendableText || hasCompletedAttachments) && !disabled) {
        onSubmit();
      }
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (showStopButton) {
      onStopRef.current?.();
    } else if ((hasSendableText || hasCompletedAttachments) && !disabled) {
      onSubmit();
    }
  }

  const handleButtonClick = useCallback((e: React.MouseEvent) => {
    if (showStopButton) {
      e.preventDefault();
      onStopRef.current?.();
    }
  }, [showStopButton]);

  function handleFileInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (files && files.length > 0 && onFilesSelected) {
      onFilesSelected(Array.from(files));
    }
    // Reset input so the same file can be selected again
    e.target.value = '';
  }

  function handlePlusClick(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    fileInputRef.current?.click();
  }

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!disabled && onFilesSelected) {
      setIsDragOver(true);
    }
  }, [disabled, onFilesSelected]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Only set drag over to false if we're leaving the container entirely
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX;
    const y = e.clientY;
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);

    if (disabled || !onFilesSelected) return;

    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      onFilesSelected(Array.from(files));
    }
  }, [disabled, onFilesSelected]);

  const isSubmitDisabled = disabled
    || isLoading
    || hasUploadingAttachments
    || isTranscribing
    || (!showStopButton && !hasSendableText && !hasCompletedAttachments);
  const showFileUpload = !!onFilesSelected;

  useEffect(() => {
    if (!isActiveRecording) return;

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelRecording();
      }
    };

    window.addEventListener('keydown', handleEscape);
    return () => {
      window.removeEventListener('keydown', handleEscape);
    };
  }, [isActiveRecording, cancelRecording]);

  function handleMicClick(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (isRecording) {
      stopRecording();
    } else if (isWarmingUp) {
      cancelRecording();
    } else {
      startRecording();
    }
  }

  return (
    <form onSubmit={handleSubmit} className={className}>
      {/* Hidden file input */}
      {showFileUpload && (
        <input
          ref={fileInputRef}
          type="file"
          multiple
          onChange={handleFileInputChange}
          className="hidden"
          aria-hidden="true"
        />
      )}

      <div
        ref={anchorRef}
        onDragOver={showFileUpload ? handleDragOver : undefined}
        onDragLeave={showFileUpload ? handleDragLeave : undefined}
        onDrop={showFileUpload ? handleDrop : undefined}
        className={cn(
          'relative rounded-2xl transition-all duration-200',
          isDragOver && 'ring-2 ring-primary ring-offset-2'
        )}
      >
        {mentionsEnabled && (
          <AtMentionMenu
            open={mentionMenuOpen}
            query={mentionTrigger.query}
            items={mentionableItems}
            anchorRef={anchorRef}
            side={mentionMenuSide}
            activeValue={activeMentionValue}
            onActiveValueChange={setActiveMentionValue}
            onSelect={insertMention}
            onClose={closeMentionMenu}
            onAddNewClick={() => onMentionAddNewClick?.()}
          />
        )}
        {activeSlashItem && (
          <SlashCommandMenu
            anchorRef={anchorRef}
            side={slashMenuSide}
            commands={commands}
            skills={rankedSkills}
            activeValue={slashItemValue(activeSlashItem)}
            onActiveValueChange={setActiveSlashValue}
            onSelect={insertSlashItem}
            onClose={() => setDismissedSlashValue(value)}
          />
        )}
        {/* Drag overlay */}
        {isDragOver && (
          <div className="absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-primary/10 border-2 border-dashed border-primary">
            <span className="text-sm font-medium text-primary">Drop files here</span>
          </div>
        )}

        <InputGroup className="rounded-2xl border-border bg-background cursor-text shadow-sm hover:shadow-md focus-within:shadow-md focus-within:border-ring transition-all duration-200">
          {/* Attachment list above textarea */}
          {attachments.length > 0 && onAttachmentRemove && (
            <InputGroupAddon align="block-start" className="border-b border-border">
              <AttachmentList
                attachments={attachments}
                onRemove={onAttachmentRemove}
                workspaceId={workspaceId ?? null}
                className="px-0"
              />
            </InputGroupAddon>
          )}

          <div ref={textareaWrapperRef} className="relative w-full">
            <ComposerMentionDecorations
              value={value}
              slugMap={slugMap}
              skills={skills}
              slashCommands={commandsEnabled}
              textareaRef={effectiveTextareaRef}
              wrapperRef={textareaWrapperRef}
              scrollTop={textareaScroll.top}
              scrollLeft={textareaScroll.left}
              onTextareaSelectionChange={updateCaretPos}
            />
            {(() => {
              const textareaElement = (
                <InputGroupTextarea
                  ref={effectiveTextareaRef}
                  value={value}
                  onChange={(e) => {
                    onChange(e.target.value);
                    // Caret state needs to track value changes — onChange fires before selectionStart settles.
                    requestAnimationFrame(updateCaretPos);
                    // Any text edit clears the lockout from a previous Escape.
                    setMenuLockout(null);
                  }}
                  onScroll={(e) => {
                    const nextTop = e.currentTarget.scrollTop;
                    const nextLeft = e.currentTarget.scrollLeft;
                    setTextareaScroll((current) => (
                      current.top === nextTop && current.left === nextLeft
                        ? current
                        : { top: nextTop, left: nextLeft }
                    ));
                  }}
                  onKeyDown={handleKeyDown}
                  onKeyUp={updateCaretPos}
                  onClick={updateCaretPos}
                  onSelect={updateCaretPos}
                  onCompositionStart={() => setIsComposing(true)}
                  onCompositionEnd={() => setIsComposing(false)}
                  onPaste={handlePaste}
                  placeholder={effectivePlaceholder}
                  disabled={disabled || isActiveRecording}
                  autoFocus={autoFocus}
                  onFocus={() => {
                    setIsFocused(true);
                    onFocus?.();
                  }}
                  onBlur={() => {
                    setIsFocused(false);
                    onBlur?.();
                  }}
                  className={cn(
                    'relative z-10 bg-transparent text-base md:text-base p-3.5 max-h-96 overflow-y-auto',
                    'selection:bg-primary/30',
                    isActiveRecording && 'opacity-50',
                  )}
                  style={{
                    minHeight,
                    caretColor: 'var(--foreground)',
                  }}
                />
              );

              if (!autocomplete) {
                return textareaElement;
              }

              return (
                <ComposerAutocomplete
                  value={value}
                  onValueChange={handleAutocompleteValueChange}
                  messages={autocomplete.messages}
                  systemPrompt={autocomplete.systemPrompt}
                  additionalContext={autocomplete.additionalContext}
                  contextKey={autocomplete.contextKey}
                  getSuggestions={autocomplete.getSuggestions}
                  getAvailability={autocomplete.getAvailability}
                  enabled={isAutocompleteEnabled}
                  acceptControlContainer={autocompleteAcceptSlot}
                >
                  {textareaElement}
                </ComposerAutocomplete>
              );
            })()}
          </div>

          <InputGroupAddon align="block-end" className="justify-between pb-3 px-3">
            {isActiveRecording || isTranscribing ? (
              <VoiceRecorderBar
                analyser={analyser}
                recordingStartTime={recordingStartTime}
                isWarmingUp={isWarmingUp}
                isTranscribing={isTranscribing}
                onCancel={cancelRecording}
                onConfirm={stopRecording}
              />
            ) : (
              <>
                <div className="flex items-center gap-1.5">
                  {/* Plus button for file upload */}
                  {showFileUpload && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <InputGroupButton
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          onClick={handlePlusClick}
                          disabled={disabled || isRecording || isTranscribing}
                          className="rounded-full text-muted-foreground hover:text-foreground hover:bg-muted"
                          aria-label="Upload file"
                        >
                          <Plus className="size-4" />
                        </InputGroupButton>
                      </TooltipTrigger>
                      <TooltipContent>Upload file</TooltipContent>
                    </Tooltip>
                  )}

                  {model && onModelChange && (
                    <ModelPicker
                      value={model}
                      onValueChange={onModelChange}
                      options={modelOptions}
                      isOrgAdmin={isOrgAdmin}
                      onLockedModelSelect={onLockedModelSelect}
                      onUnlockRequest={onUnlockRequest}
                      showMoreModelsCta={showMoreModelsCta}
                      pausedSection={pausedSection}
                      recentModelScope={recentModelScope}
                      disabled={modelDisabled || disabled}
                    />
                  )}

                  {contextUsedPercent != null && contextUsedPercent >= 50 && onCompact && (
                    <ContextIndicator usedPercent={contextUsedPercent} onCompact={onCompact} />
                  )}
                </div>

                <div className="relative flex items-center gap-1">
                  {autocomplete && (
                    <span
                      ref={setAutocompleteAcceptSlot}
                      className="absolute right-full top-1/2 mr-1.5 flex -translate-y-1/2"
                    />
                  )}
                  {/* Microphone button for voice recording */}
                  {showVoiceButton && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <InputGroupButton
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          onClick={handleMicClick}
                          disabled={disabled || isTranscribing}
                          className={cn(
                            'rounded-full text-muted-foreground hover:text-foreground hover:bg-muted',
                            isWarmingUp && 'text-amber-500 hover:text-amber-500 animate-pulse bg-amber-500/10',
                            isRecording && 'text-destructive hover:text-destructive animate-pulse bg-destructive/10'
                          )}
                          aria-label={isRecording ? 'Stop recording' : isWarmingUp ? 'Cancel' : 'Dictate'}
                        >
                          {isTranscribing || isWarmingUp ? (
                            <Loader2 className="size-4 animate-spin" />
                          ) : (
                            <Mic className="size-4" />
                          )}
                        </InputGroupButton>
                      </TooltipTrigger>
                      <TooltipContent>Dictate</TooltipContent>
                    </Tooltip>
                  )}

                  <MemoizedSendButton
                    showStopButton={showStopButton}
                    isSubmitDisabled={isSubmitDisabled}
                    isLoading={isLoading}
                    onClick={handleButtonClick}
                  />
                </div>
              </>
            )}
          </InputGroupAddon>
        </InputGroup>
      </div>
    </form>
  );
}
