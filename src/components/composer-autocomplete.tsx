'use client';

import {
  Children,
  Fragment,
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type Ref,
  type TextareaHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';
import {
  GhostText,
  useTypeahead,
  type AutocompleteProps,
} from '@hyperwrite/autocomplete/react';
import { ArrowRight } from 'lucide-react';
import { useCoarsePointer } from '@/hooks/use-coarse-pointer';
import {
  continueVisibleSuggestion,
  getSpaceAcceptText,
  isPointNearRects,
  replaceTextareaRange,
  type VisibleSuggestion,
} from '@/lib/autocomplete-touch';
import { cn } from '@/lib/utils';

type ChildProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
  ref?: Ref<HTMLTextAreaElement>;
};

export interface ComposerAutocompleteProps
  extends Omit<AutocompleteProps, 'children' | 'inputRef'> {
  children: ReactElement<ChildProps>;
  /**
   * Where to render the touch-only accept pill. It is portaled here so the
   * host can place it without shifting its own layout.
   */
  acceptControlContainer?: HTMLElement | null;
}

/** Remembers one acceptance so Backspace right after it restores the draft. */
interface LastAcceptance {
  before: string;
  after: string;
}

/** Read a React 18/19 ref without triggering either version's ref warning. */
function elementRef(element: ReactElement<ChildProps>): Ref<HTMLTextAreaElement> | undefined {
  const propsRef = Object.getOwnPropertyDescriptor(element.props, 'ref');
  if (propsRef && 'value' in propsRef) return propsRef.value;
  const legacyRef = Object.getOwnPropertyDescriptor(element, 'ref');
  return legacyRef && 'value' in legacyRef ? legacyRef.value : undefined;
}

const visuallyHidden: CSSProperties = {
  position: 'absolute', width: 1, height: 1, padding: 0, margin: -1,
  overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap', border: 0,
};

const TAP_DEDUPE_MS = 700;

/**
 * The SDK's `<Autocomplete>` (same props, same desktop behavior: Tab accepts a
 * word, Right Arrow the rest), rebuilt on `useTypeahead` + `GhostText` because
 * `<Autocomplete>` does not expose its suggestion or acceptance. On a coarse
 * pointer it adds: tap the gray text to accept it, an accept pill, iOS-style
 * space-to-complete-the-word, Backspace-right-after to undo an acceptance, and
 * clearing stale predictions when the keyboard replaces text. All touch edits
 * go through the browser's editing path so native undo keeps working.
 */
export function ComposerAutocomplete({
  children,
  acceptControlContainer,
  ghostColor,
  ghostClassName,
  theme,
  ...options
}: ComposerAutocompleteProps) {
  const child = Children.only(children);
  if (
    !isValidElement(child)
    || child.type === Fragment
    || (typeof child.type === 'string' && child.type !== 'textarea')
    || typeof child.props.value !== 'string'
  ) {
    throw new Error('ComposerAutocomplete requires one controlled textarea.');
  }
  const coarsePointer = useCoarsePointer();
  const ownRef = useRef<HTMLTextAreaElement | null>(null);
  const [input, setInput] = useState<HTMLTextAreaElement | null>(null);
  const refCleanups = useRef<(() => void)[]>([]);
  const childRef = elementRef(child);
  const attachRef = useCallback((element: HTMLTextAreaElement | null) => {
    refCleanups.current.splice(0).forEach((cleanup) => cleanup());
    ownRef.current = element;
    setInput(element);
    if (!element || !childRef) return;
    if (typeof childRef === 'function') {
      const cleanup = childRef(element);
      refCleanups.current.push(typeof cleanup === 'function' ? () => cleanup() : () => childRef(null));
    } else {
      childRef.current = element;
      refCleanups.current.push(() => { childRef.current = null; });
    }
  }, [childRef]);

  const enabled = options.enabled !== false && !child.props.disabled && !child.props.readOnly;
  const typeahead = useTypeahead({ ...options, inputRef: ownRef, enabled });
  const overlayRef = useMemo(() => ({ current: input }), [input]);
  const descriptionId = `autocomplete-${useId()}-instructions`;

  // Latest values for native listeners (attached once per textarea).
  const live = useRef({ suggestion: typeahead.suggestion, enabled, dismiss: typeahead.dismiss, clear: typeahead.clear });
  live.current = { suggestion: typeahead.suggestion, enabled, dismiss: typeahead.dismiss, clear: typeahead.clear };
  const lastVisible = useRef<VisibleSuggestion | null>(null);
  const composedSinceVisible = useRef(false);
  const lastAcceptance = useRef<LastAcceptance | null>(null);
  const applying = useRef(false);

  useEffect(() => {
    if (!typeahead.suggestion) return;
    lastVisible.current = { value: typeahead.value, suggestion: typeahead.suggestion, shownAt: Date.now() };
    composedSinceVisible.current = false;
  }, [typeahead.value, typeahead.suggestion]);

  useEffect(() => {
    lastVisible.current = null;
    lastAcceptance.current = null;
  }, [options.contextKey, enabled]);

  const applyEdit = useCallback((
    element: HTMLTextAreaElement,
    start: number,
    end: number,
    text: string,
    before: string,
  ) => {
    applying.current = true;
    try {
      replaceTextareaRange(element, start, end, text);
    } finally {
      applying.current = false;
    }
    lastAcceptance.current = { before, after: element.value };
    lastVisible.current = null;
  }, []);

  /** Accept the whole visible suggestion (tap on the gray text or the pill). */
  const acceptAllByTouch = useCallback(() => {
    const element = ownRef.current;
    const { suggestion, enabled: isEnabled } = live.current;
    if (!element || !isEnabled || !suggestion) return false;
    const value = element.value;
    if (element.selectionStart !== value.length || element.selectionEnd !== value.length) return false;
    applyEdit(element, value.length, value.length, suggestion, value);
    return true;
  }, [applyEdit]);

  useEffect(() => {
    if (!input || !coarsePointer) return;
    let lastTap: { at: number; x: number; y: number } | null = null;
    let pendingComposition = 0;

    const suggestionFor = (value: string) => {
      const visible = live.current.suggestion;
      if (visible) return visible;
      return composedSinceVisible.current
        ? continueVisibleSuggestion(lastVisible.current, value, Date.now())
        : '';
    };

    const onBeforeInput = (event: InputEvent) => {
      if (applying.current || !live.current.enabled) return;
      if (event.inputType === 'insertText' && event.data === ' ' && !event.isComposing && event.cancelable) {
        const value = input.value;
        const text = getSpaceAcceptText({
          value,
          selectionStart: input.selectionStart,
          selectionEnd: input.selectionEnd,
          suggestion: suggestionFor(value),
        });
        if (!text) return;
        event.preventDefault();
        applyEdit(input, value.length, value.length, text, value);
        return;
      }
      const accepted = lastAcceptance.current;
      if (
        event.inputType === 'deleteContentBackward'
        && event.cancelable
        && accepted
        && input.value === accepted.after
        && input.selectionStart === accepted.after.length
        && input.selectionEnd === accepted.after.length
      ) {
        event.preventDefault();
        applying.current = true;
        try {
          replaceTextareaRange(input, accepted.before.length, accepted.after.length, '');
        } finally {
          applying.current = false;
        }
        lastAcceptance.current = null;
        lastVisible.current = null;
        // Like rejecting an iOS correction: keep what was typed, hide the ghost.
        live.current.dismiss();
      }
    };

    const onInput = (event: Event) => {
      if (applying.current) return;
      lastAcceptance.current = null;
      if ((event as InputEvent).inputType === 'insertReplacementText') {
        // Autocorrect/predictive replacement: predictions for the old word are stale.
        lastVisible.current = null;
        live.current.clear();
      }
    };

    const onCompositionStart = () => {
      composedSinceVisible.current = true;
    };

    // Android keyboards often commit "word " as one composition; there is no
    // cancelable space to intercept, so complete the word right after it.
    const onCompositionEnd = (event: CompositionEvent) => {
      if (!live.current.enabled || !event.data?.endsWith(' ')) return;
      const value = input.value;
      if (!value.endsWith(' ') || input.selectionStart !== value.length || input.selectionEnd !== value.length) return;
      const draft = value.slice(0, -1);
      const text = getSpaceAcceptText({
        value: draft,
        selectionStart: draft.length,
        selectionEnd: draft.length,
        suggestion: continueVisibleSuggestion(lastVisible.current, draft, Date.now()),
      });
      if (!text) return;
      window.clearTimeout(pendingComposition);
      pendingComposition = window.setTimeout(() => {
        if (input.value !== value || input.ownerDocument.activeElement !== input) return;
        applyEdit(input, draft.length, value.length, text, draft);
      }, 0);
    };

    const tryTapAccept = (event: Event, x: number, y: number) => {
      if (lastTap && Date.now() - lastTap.at < TAP_DEDUPE_MS
        && Math.abs(lastTap.x - x) < 4 && Math.abs(lastTap.y - y) < 4) {
        // Second event of the same tap (pointerdown + touchstart).
        event.preventDefault();
        return;
      }
      if (!live.current.suggestion || !live.current.enabled) return;
      const ghost = input.parentElement?.querySelector('[data-typeahead-ghost]');
      const span = ghost?.querySelector('[data-typeahead-suggestion]');
      if (!ghost || !span || getComputedStyle(ghost).visibility !== 'visible') return;
      if (!isPointNearRects(Array.from(span.getClientRects()), x, y)) return;
      // Keep focus and the caret where they are; the tap is an acceptance.
      event.preventDefault();
      if (acceptAllByTouch()) lastTap = { at: Date.now(), x, y };
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse') return;
      tryTapAccept(event, event.clientX, event.clientY);
    };
    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (event.touches.length !== 1 || !touch) return;
      tryTapAccept(event, touch.clientX, touch.clientY);
    };

    input.addEventListener('beforeinput', onBeforeInput);
    input.addEventListener('input', onInput);
    input.addEventListener('compositionstart', onCompositionStart);
    input.addEventListener('compositionend', onCompositionEnd);
    input.addEventListener('pointerdown', onPointerDown);
    input.addEventListener('touchstart', onTouchStart, { passive: false });
    return () => {
      window.clearTimeout(pendingComposition);
      input.removeEventListener('beforeinput', onBeforeInput);
      input.removeEventListener('input', onInput);
      input.removeEventListener('compositionstart', onCompositionStart);
      input.removeEventListener('compositionend', onCompositionEnd);
      input.removeEventListener('pointerdown', onPointerDown);
      input.removeEventListener('touchstart', onTouchStart);
    };
  }, [input, coarsePointer, applyEdit, acceptAllByTouch]);

  const field = cloneElement(child, {
    ref: attachRef,
    'aria-describedby': [child.props['aria-describedby'], descriptionId].filter(Boolean).join(' '),
    onKeyDown(event) {
      child.props.onKeyDown?.(event);
      if (event.currentTarget.disabled || event.currentTarget.readOnly) return;
      typeahead.inputProps.onKeyDown?.(event);
    },
    onFocus(event) { child.props.onFocus?.(event); typeahead.inputProps.onFocus?.(event); },
    onBlur(event) { child.props.onBlur?.(event); typeahead.inputProps.onBlur?.(event); },
    onSelect(event) { child.props.onSelect?.(event); typeahead.inputProps.onSelect?.(event); },
    onCompositionStart(event) { child.props.onCompositionStart?.(event); typeahead.inputProps.onCompositionStart?.(event); },
    onCompositionEnd(event) { child.props.onCompositionEnd?.(event); typeahead.inputProps.onCompositionEnd?.(event); },
  });

  const showAcceptControl = coarsePointer && enabled && Boolean(typeahead.suggestion);

  return (
    <>
      {field}
      {input?.parentElement && createPortal(
        <>
          <GhostText
            inputRef={overlayRef}
            value={options.value}
            suggestion={typeahead.suggestion}
            enabled={options.enabled}
            color={ghostColor}
            theme={theme}
            // Phones have no Tab key: hide the "tab" hint on touch screens.
            className={cn('pointer-coarse:[&_[data-typeahead-tab-hint]]:hidden!', ghostClassName)}
          />
          <span id={descriptionId} style={visuallyHidden}>
            {coarsePointer
              ? 'Tap the gray suggestion or the accept button to insert it. Space completes the word you are typing. Backspace right after undoes it.'
              : 'Tab accepts one suggested word. Right Arrow accepts the rest. Option/Alt plus Up or Down chooses a suggestion. Escape dismisses. Shift Tab moves focus.'}
          </span>
          <span role="status" aria-live="polite" aria-atomic="true" style={visuallyHidden}>
            {typeahead.suggestion
              ? coarsePointer
                ? 'Suggestion available. Tap it to accept.'
                : 'Suggestion available. Press Tab to accept one word.'
              : ''}
          </span>
        </>,
        input.parentElement,
      )}
      {showAcceptControl && acceptControlContainer && createPortal(
        <button
          type="button"
          aria-label="Accept suggestion"
          data-autocomplete-accept=""
          // Keep focus (and the keyboard) in the textarea. Cancel only the
          // mousedown: WebKit drops the click when pointerdown is cancelled.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            ownRef.current?.focus({ preventScroll: true });
            acceptAllByTouch();
          }}
          className={cn(
            'flex h-8 min-w-11 items-center justify-center gap-1 rounded-full border border-border bg-muted px-3',
            'text-xs font-medium text-muted-foreground shadow-xs',
            'active:bg-accent active:text-foreground',
            // Extend the hit area to ~44px without changing the visual size.
            'relative before:absolute before:-inset-1.5 before:content-[""]',
          )}
        >
          <ArrowRight className="size-4" aria-hidden="true" />
        </button>,
        acceptControlContainer,
      )}
    </>
  );
}
