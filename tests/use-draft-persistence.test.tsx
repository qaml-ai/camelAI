import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook } from '@testing-library/react';
import { useEffect } from 'react';
import type { Attachment } from '@/components/attachment-list';
import {
  deliveryDraftKey,
  draftKey,
  isComposerVisiblyEmpty,
  loadDeliveryDraft,
  loadOwnDeliveryDraft,
  loadDraft,
  markDeliveryDraftAccepted,
  removeDeliveryDraft,
  removeDraft,
  rememberDeliverySend,
  replaceSubmittedDraft,
  useDraftPersistence,
  writeDeliveryDraft,
  writeDraft,
} from '@/hooks/use-draft-persistence';

function DraftSaver({
  workspaceId,
  threadId,
  text,
  attachments,
}: {
  workspaceId: string;
  threadId: string | null;
  text: string;
  attachments: Attachment[];
}) {
  const { saveDraft } = useDraftPersistence(workspaceId, threadId);

  useEffect(() => {
    saveDraft(text, attachments);
  }, [attachments, saveDraft, text]);

  return null;
}

function DraftSaveThenClear({
  workspaceId,
  threadId,
  text,
  attachments,
}: {
  workspaceId: string;
  threadId: string | null;
  text: string;
  attachments: Attachment[];
}) {
  const { saveDraft, clearDraft } = useDraftPersistence(workspaceId, threadId);

  useEffect(() => {
    saveDraft(text, attachments);
    clearDraft({ text, attachments });
  }, [attachments, clearDraft, saveDraft, text]);

  return null;
}

describe('use-draft-persistence', () => {
  it("can restore a queued message only into a composer with no visible text or attachments", () => {
    expect(isComposerVisiblyEmpty(' \n ', [])).toBe(true);
    expect(isComposerVisiblyEmpty('next', [])).toBe(false);
    expect(isComposerVisiblyEmpty('', [{ id: 'a', name: 'a.csv', path: 'a.csv', status: 'complete' }])).toBe(false);
  });
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('round-trips text and completed attachments', () => {
    const attachments: Attachment[] = [
      {
        id: 'complete-1',
        name: 'report.csv',
        path: 'uploads/report.csv',
        size: 1024,
        contentType: 'text/csv',
        originalName: 'report.csv',
        status: 'complete',
        previewUrl: 'blob:preview',
      },
      {
        id: 'uploading-1',
        name: 'draft.png',
        path: '',
        size: 2048,
        contentType: 'image/png',
        status: 'uploading',
        progress: 50,
      },
    ];

    writeDraft('ws-1', 'thread-1', 'hello world', attachments);

    expect(loadDraft('ws-1', 'thread-1')).toEqual({
      text: 'hello world',
      attachments: [
        {
          id: 'complete-1',
          name: 'report.csv',
          path: 'uploads/report.csv',
          size: 1024,
          contentType: 'text/csv',
          originalName: 'report.csv',
          status: 'complete',
        },
      ],
      savedAt: expect.any(Number),
    });
  });

  it('preserves transcript attachment metadata in normal and delivery drafts', () => {
    const attachments: Attachment[] = [
      {
        id: 'transcript-1',
        name: 'planning-chat-transcript.md',
        path: 'uploads/planning-chat-transcript.md',
        size: 2048,
        contentType: 'text/markdown',
        originalName: 'planning-chat-transcript.md',
        status: 'complete',
        kind: 'transcript',
        sourceThreadId: 'thread-source',
        sourceTitle: 'Planning chat',
        snippet: 'Plan the rollout',
      },
    ];

    writeDraft('ws-1', 'thread-1', 'use this', attachments);
    writeDeliveryDraft(
      'ws-1',
      'thread-1',
      'client-1',
      'use this',
      attachments,
      null,
    );

    const expectedAttachment = {
      id: 'transcript-1',
      name: 'planning-chat-transcript.md',
      path: 'uploads/planning-chat-transcript.md',
      size: 2048,
      contentType: 'text/markdown',
      originalName: 'planning-chat-transcript.md',
      status: 'complete',
      kind: 'transcript',
      sourceThreadId: 'thread-source',
      sourceTitle: 'Planning chat',
      snippet: 'Plan the rollout',
    };

    expect(loadDraft('ws-1', 'thread-1')?.attachments).toEqual([
      expectedAttachment,
    ]);
    expect(loadDeliveryDraft('ws-1', 'thread-1')?.attachments).toEqual([
      expectedAttachment,
    ]);
  });

  it('preserves completed reused upload attachments without requiring a file size', () => {
    const attachments: Attachment[] = [
      {
        id: 'recent-attachment-1',
        name: 'report.csv',
        path: 'uploads/report.csv',
        originalName: 'report.csv',
        status: 'complete',
      },
    ];

    writeDraft('ws-1', 'thread-1', 'reuse this file', attachments);

    expect(loadDraft('ws-1', 'thread-1')?.attachments).toEqual([
      {
        id: 'recent-attachment-1',
        name: 'report.csv',
        path: 'uploads/report.csv',
        size: undefined,
        originalName: 'report.csv',
        contentType: undefined,
        status: 'complete',
        kind: undefined,
        sourceThreadId: undefined,
        sourceTitle: undefined,
        snippet: undefined,
      },
    ]);
  });

  it('removes the stored draft when text and attachments are empty', () => {
    writeDraft('ws-1', 'thread-1', 'hello', []);
    expect(loadDraft('ws-1', 'thread-1')?.text).toBe('hello');

    writeDraft('ws-1', 'thread-1', '   ', []);
    expect(loadDraft('ws-1', 'thread-1')).toBeNull();

    removeDraft('ws-1', 'thread-1');
    expect(localStorage.getItem(draftKey('ws-1', 'thread-1'))).toBeNull();
  });

  it('evicts the oldest drafts once the limit is exceeded', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-14T00:00:00.000Z'));

    for (let index = 0; index <= 50; index += 1) {
      writeDraft('ws-1', `thread-${index}`, `draft ${index}`, []);
      vi.setSystemTime(Date.now() + 1000);
    }

    expect(localStorage.length).toBe(50);
    expect(loadDraft('ws-1', 'thread-0')).toBeNull();
    expect(loadDraft('ws-1', 'thread-1')?.text).toBe('draft 1');
    expect(loadDraft('ws-1', 'thread-50')?.text).toBe('draft 50');
  });

  it('returns null instead of throwing when localStorage writes fail', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });

    expect(writeDraft('ws-1', null, 'hello world', [])).toBeNull();
    expect(loadDraft('ws-1', null)).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      'Failed to persist draft',
      expect.any(DOMException)
    );

    setItemSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('flushes a pending debounced save during unmount', () => {
    vi.useFakeTimers();

    const { unmount } = render(
      <DraftSaver
        workspaceId="ws-1"
        threadId="thread-1"
        text="typed but not yet debounced"
        attachments={[]}
      />
    );

    expect(loadDraft('ws-1', 'thread-1')).toBeNull();

    act(() => {
      unmount();
    });

    expect(loadDraft('ws-1', 'thread-1')).toEqual({
      text: 'typed but not yet debounced',
      attachments: [],
      savedAt: expect.any(Number),
    });
  });

  it('clearDraft cancels a pending debounced save so unmount does not restore it', () => {
    const { unmount } = render(
      <DraftSaveThenClear
        workspaceId="ws-1"
        threadId={null}
        text="submitted prompt"
        attachments={[]}
      />,
    );

    expect(loadDraft('ws-1', null)).toBeNull();

    act(() => {
      unmount();
    });

    expect(loadDraft('ws-1', null)).toBeNull();
  });

  it('keeps delivery backups separate from normal drafts', () => {
    writeDeliveryDraft('ws-1', 'thread-1', 'client-1', 'in flight', [], null);

    expect(loadDraft('ws-1', 'thread-1')).toBeNull();
    expect(loadDeliveryDraft('ws-1', 'thread-1')).toMatchObject({
      text: 'in flight',
      clientMessageId: 'client-1',
      acceptedAt: null,
    });

    const accepted = markDeliveryDraftAccepted('ws-1', 'thread-1', 'client-1');
    expect(accepted).toMatchObject({
      text: 'in flight',
      clientMessageId: 'client-1',
      acceptedAt: expect.any(Number),
    });

    removeDeliveryDraft('ws-1', 'thread-1', 'client-1');
    expect(localStorage.getItem(deliveryDraftKey('ws-1', 'thread-1'))).toBeNull();
  });

  it("only restores, acknowledges and removes the matching tab's delivery backup", () => {
    rememberDeliverySend('my-send');
    writeDeliveryDraft('ws', 'thread', 'my-send', 'mine', []);
    expect(loadOwnDeliveryDraft('ws', 'thread')?.text).toBe('mine');
    writeDeliveryDraft('ws', 'thread', 'peer-send', 'theirs', []);
    expect(loadOwnDeliveryDraft('ws', 'thread')).toBeNull();
    expect(markDeliveryDraftAccepted('ws', 'thread', 'my-send')).toBeNull();
    removeDeliveryDraft('ws', 'thread', 'my-send');
    expect(loadDeliveryDraft('ws', 'thread')).toMatchObject({ clientMessageId: 'peer-send', acceptedAt: null });
  });

  it.each(['thread', null])('compares the exact submitted text before removing or replacing draft %s', thread => {
    writeDraft('ws', thread, ' a ', []);
    replaceSubmittedDraft('ws', thread, { text: 'a', attachments: [] }, '', []);
    replaceSubmittedDraft('ws', thread, { text: 'a', attachments: [] }, 'other', []);
    expect(loadDraft('ws', thread)?.text).toBe(' a ');
    replaceSubmittedDraft('ws', thread, { text: ' a ', attachments: [] }, 'next', []);
    expect(loadDraft('ws', thread)?.text).toBe('next');
    replaceSubmittedDraft('ws', thread, { text: 'next', attachments: [] }, '', []);
    expect(loadDraft('ws', thread)).toBeNull();
  });

  it("keeps another tab's attachment draft on acknowledgement and clears an exact match", () => {
    const file: Attachment = { id: 'a', name: 'report.csv', path: 'uploads/a', status: 'complete' };
    const submitted = { text: 'Review', attachments: [file] };
    writeDraft('ws', 'thread', submitted.text, submitted.attachments);
    const peer = writeDraft('ws', 'thread', 'Review', [{ ...file, id: 'b', path: 'uploads/b' }]);

    replaceSubmittedDraft('ws', 'thread', submitted, '', []);
    expect(loadDraft('ws', 'thread')).toEqual(peer);

    writeDraft('ws', 'thread', 'Review', [{ ...file, previewUrl: 'blob:restored' }]);
    replaceSubmittedDraft('ws', 'thread', submitted, '', []);
    expect(loadDraft('ws', 'thread')).toBeNull();
  });

  it("preserves the other tab's newer new-chat draft when cancelling a pending save", () => {
    writeDraft('ws', null, 'newer', []);
    const page = render(<DraftSaveThenClear workspaceId="ws" threadId={null} text="sent" attachments={[]} />);
    page.unmount();
    expect(loadDraft('ws', null)?.text).toBe('newer');
  });

  it.each([false, true])('clears its saved prefix on submit unless a peer replaced it: %s', peerEdited => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useDraftPersistence('ws', null));
    act(() => {
      result.current.saveDraft('first', []);
      vi.advanceTimersByTime(500);
      result.current.saveDraft('first and last', []);
    });
    expect(loadDraft('ws', null)?.text).toBe('first');
    if (peerEdited) writeDraft('ws', null, 'from another tab', []);
    act(() => result.current.clearDraft({ text: 'first and last', attachments: [] }));
    unmount();
    expect(loadDraft('ws', null)?.text ?? null).toBe(peerEdited ? 'from another tab' : null);
  });

  it('removes a restored draft edited and submitted before its first debounced write', () => {
    writeDraft('ws', null, 'restored', []);
    const { result } = renderHook(() => useDraftPersistence('ws', null));
    act(() => {
      result.current.saveDraft('restored', []);
      result.current.saveDraft('restored with edits', []);
      result.current.clearDraft({ text: 'restored with edits', attachments: [] });
    });
    expect(loadDraft('ws', null)).toBeNull();
  });

  it("checks attachments on both the submitted and last saved new-chat drafts", () => {
    const mine: Attachment = { id: 'a', name: 'report.csv', path: 'uploads/a', status: 'complete' };
    const { result, unmount } = renderHook(() => useDraftPersistence('ws', null));
    act(() => {
      result.current.saveDraft('Review', [mine]);
      result.current.flushSave();
    });
    const peer = writeDraft('ws', null, 'Review', [{ ...mine, id: 'b', path: 'uploads/b' }]);
    act(() => {
      result.current.saveDraft('Review', [mine]);
      result.current.clearDraft({ text: 'Review', attachments: [mine] });
    });
    unmount();
    expect(loadDraft('ws', null)).toEqual(peer);
  });
});
