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
  const { saveDraft } = useDraftPersistence('user-1', workspaceId, threadId);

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
  const { saveDraft, clearDraft } = useDraftPersistence('user-1', workspaceId, threadId);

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

    writeDraft('user-1', 'ws-1', 'thread-1', 'hello world', attachments);

    expect(loadDraft('user-1', 'ws-1', 'thread-1')).toEqual({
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

    writeDraft('user-1', 'ws-1', 'thread-1', 'use this', attachments);
    writeDeliveryDraft(
      'user-1',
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

    expect(loadDraft('user-1', 'ws-1', 'thread-1')?.attachments).toEqual([
      expectedAttachment,
    ]);
    expect(loadDeliveryDraft('user-1', 'ws-1', 'thread-1')?.attachments).toEqual([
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

    writeDraft('user-1', 'ws-1', 'thread-1', 'reuse this file', attachments);

    expect(loadDraft('user-1', 'ws-1', 'thread-1')?.attachments).toEqual([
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
    writeDraft('user-1', 'ws-1', 'thread-1', 'hello', []);
    expect(loadDraft('user-1', 'ws-1', 'thread-1')?.text).toBe('hello');

    writeDraft('user-1', 'ws-1', 'thread-1', '   ', []);
    expect(loadDraft('user-1', 'ws-1', 'thread-1')).toBeNull();

    removeDraft('user-1', 'ws-1', 'thread-1');
    expect(localStorage.getItem(draftKey('user-1', 'ws-1', 'thread-1'))).toBeNull();
  });

  it('evicts the oldest drafts once the limit is exceeded', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-14T00:00:00.000Z'));
    localStorage.setItem('draft:legacy-workspace:new', JSON.stringify({ text: 'legacy', savedAt: Date.now() }));
    localStorage.setItem('delivery-draft:legacy-workspace:new', JSON.stringify({ text: 'legacy send', clientMessageId: 'old' }));
    writeDraft('user-2', 'ws-1', null, 'another account', []);
    vi.setSystemTime(Date.now() + 1000);

    for (let index = 0; index <= 50; index += 1) {
      writeDraft('user-1', 'ws-1', `thread-${index}`, `draft ${index}`, []);
      vi.setSystemTime(Date.now() + 1000);
    }

    expect(Object.keys(localStorage).filter(key => key.startsWith('draft-v2:user-1:'))).toHaveLength(50);
    expect(loadDraft('user-2', 'ws-1', null)?.text).toBe('another account');
    expect(localStorage.getItem('draft:legacy-workspace:new')).toContain('legacy');
    expect(localStorage.getItem('delivery-draft:legacy-workspace:new')).toContain('legacy send');
    expect(loadDraft('user-1', 'ws-1', 'thread-0')).toBeNull();
    expect(loadDraft('user-1', 'ws-1', 'thread-1')?.text).toBe('draft 1');
    expect(loadDraft('user-1', 'ws-1', 'thread-50')?.text).toBe('draft 50');
  });

  it.each(['thread', null])('isolates drafts, deliveries and acknowledgements by account in %s', thread => {
    const attachments: Attachment[] = [{
      id: 'a', name: 'chat.md', path: 'uploads/chat.md',
      status: 'complete', kind: 'transcript', snippet: 'Private note',
    }];
    writeDraft('alice', 'ws', thread, 'private', attachments);
    writeDeliveryDraft('alice', 'ws', thread, 'send', 'private', attachments);
    rememberDeliverySend('alice', 'send');

    expect(loadDraft('bob', 'ws', thread)).toBeNull();
    expect(loadDeliveryDraft('bob', 'ws', thread)).toBeNull();
    expect(markDeliveryDraftAccepted('bob', 'ws', thread, 'send')).toBeNull();
    removeDraft('bob', 'ws', thread);
    removeDeliveryDraft('bob', 'ws', thread, 'send');
    writeDraft('bob', 'ws', thread, 'different draft', []);
    writeDeliveryDraft('bob', 'ws', thread, 'send', 'different delivery', []);
    expect(loadOwnDeliveryDraft('bob', 'ws', thread)).toBeNull();
    expect(loadOwnDeliveryDraft('alice', 'ws', thread)).toMatchObject({ text: 'private', attachments, acceptedAt: null });
    expect(loadDraft('alice', 'ws', thread)).toMatchObject({ text: 'private', attachments });
  });

  it('keeps pre-deploy drafts and deliveries for the first account to use drafts', () => {
    const legacy = JSON.stringify({ text: 'private', attachments: [], savedAt: 1, clientMessageId: 'old' });
    localStorage.setItem('draft:ws:new', legacy);
    localStorage.setItem('delivery-draft:ws:new', legacy);
    writeDraft('alice', 'ws', 'other', 'new message', []);
    expect(localStorage.getItem('camelai:legacy-drafts-owner')).toBe('alice');
    expect(loadDraft('bob', 'ws', null)).toBeNull();
    expect(loadDeliveryDraft('bob', 'ws', null)).toBeNull();
    expect(localStorage.getItem('delivery-draft:ws:new')).toBe(legacy);
    expect(loadDraft('alice', 'ws', null)?.text).toBe('private');
    expect(localStorage.getItem('draft:ws:new')).toBeNull();
    expect(localStorage.getItem(draftKey('alice', 'ws', null))).toBe(legacy);
    rememberDeliverySend('alice', 'old');
    expect(loadOwnDeliveryDraft('alice', 'ws', null)?.text).toBe('private');
    expect(localStorage.getItem('delivery-draft:ws:new')).toBeNull();
    expect(localStorage.getItem(deliveryDraftKey('alice', 'ws', null))).toBe(legacy);
    expect(loadDeliveryDraft('bob', 'ws', null)).toBeNull();
  });

  it('skips storage when signed out', () => {
    const read = vi.spyOn(Storage.prototype, 'getItem');
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    try {
      expect(writeDraft(null, 'ws', null, 'private', [])).toBeNull();
      expect(writeDeliveryDraft(undefined, 'ws', null, 'send', 'private', [])).toBeNull();
      expect(loadDraft(null, 'ws', null)).toBeNull();
      expect(loadDeliveryDraft(undefined, 'ws', null)).toBeNull();
      removeDraft(null, 'ws', null);
      removeDeliveryDraft(undefined, 'ws', null, 'send');
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      write.mockRestore();
      remove.mockRestore();
    }
  });

  it('returns null instead of throwing when localStorage writes fail', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });

    expect(writeDraft('user-1', 'ws-1', null, 'hello world', [])).toBeNull();
    expect(loadDraft('user-1', 'ws-1', null)).toBeNull();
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

    expect(loadDraft('user-1', 'ws-1', 'thread-1')).toBeNull();

    act(() => {
      unmount();
    });

    expect(loadDraft('user-1', 'ws-1', 'thread-1')).toEqual({
      text: 'typed but not yet debounced',
      attachments: [],
      savedAt: expect.any(Number),
    });
  });

  it('preserves the last edit on reload before the draft timer fires', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useDraftPersistence('user-1', 'ws', 'thread'));
    const file: Attachment = { id: 'a', name: 'notes.txt', path: 'uploads/notes.txt', status: 'complete' };
    act(() => {
      result.current.saveDraft('first', []);
      vi.advanceTimersByTime(500);
      result.current.saveDraft('first and last', [file]);
    });
    expect(loadDraft('user-1', 'ws', 'thread')?.text).toBe('first');
    window.dispatchEvent(new Event('pagehide'));
    const saved = loadDraft('user-1', 'ws', 'thread');
    expect(saved).toMatchObject({ text: 'first and last', attachments: [file] });
    vi.advanceTimersByTime(500);
    expect(loadDraft('user-1', 'ws', 'thread')).toEqual(saved);
  });

  it('leaves a newer draft from another tab intact on reload', () => {
    const { result } = renderHook(() => useDraftPersistence('user-1', 'ws', null));
    act(() => result.current.saveDraft('my edit', []));
    const peer = writeDraft('user-1', 'ws', null, 'another tab', []);
    window.dispatchEvent(new Event('pagehide'));
    expect(loadDraft('user-1', 'ws', null)).toEqual(peer);
  });

  it('does not restore a submitted draft on page exit or unmount', () => {
    const { unmount } = render(
      <DraftSaveThenClear
        workspaceId="ws-1"
        threadId={null}
        text="submitted prompt"
        attachments={[]}
      />,
    );

    expect(loadDraft('user-1', 'ws-1', null)).toBeNull();

    window.dispatchEvent(new Event('pagehide'));
    expect(loadDraft('user-1', 'ws-1', null)).toBeNull();

    act(() => {
      unmount();
    });

    expect(loadDraft('user-1', 'ws-1', null)).toBeNull();
  });

  it('keeps delivery backups separate from normal drafts', () => {
    writeDeliveryDraft('user-1', 'ws-1', 'thread-1', 'client-1', 'in flight', [], null);

    expect(loadDraft('user-1', 'ws-1', 'thread-1')).toBeNull();
    expect(loadDeliveryDraft('user-1', 'ws-1', 'thread-1')).toMatchObject({
      text: 'in flight',
      clientMessageId: 'client-1',
      acceptedAt: null,
    });

    const accepted = markDeliveryDraftAccepted('user-1', 'ws-1', 'thread-1', 'client-1');
    expect(accepted).toMatchObject({
      text: 'in flight',
      clientMessageId: 'client-1',
      acceptedAt: expect.any(Number),
    });

    removeDeliveryDraft('user-1', 'ws-1', 'thread-1', 'client-1');
    expect(localStorage.getItem(deliveryDraftKey('user-1', 'ws-1', 'thread-1'))).toBeNull();
  });

  it("only restores, acknowledges and removes the matching tab's delivery backup", () => {
    rememberDeliverySend('user-1', 'my-send');
    writeDeliveryDraft('user-1', 'ws', 'thread', 'my-send', 'mine', []);
    expect(loadOwnDeliveryDraft('user-1', 'ws', 'thread')?.text).toBe('mine');
    writeDeliveryDraft('user-1', 'ws', 'thread', 'peer-send', 'theirs', []);
    expect(loadOwnDeliveryDraft('user-1', 'ws', 'thread')).toBeNull();
    expect(markDeliveryDraftAccepted('user-1', 'ws', 'thread', 'my-send')).toBeNull();
    removeDeliveryDraft('user-1', 'ws', 'thread', 'my-send');
    expect(loadDeliveryDraft('user-1', 'ws', 'thread')).toMatchObject({ clientMessageId: 'peer-send', acceptedAt: null });
  });

  it.each(['thread', null])('compares the exact submitted text before removing or replacing draft %s', thread => {
    writeDraft('user-1', 'ws', thread, ' a ', []);
    replaceSubmittedDraft('user-1', 'ws', thread, { text: 'a', attachments: [] }, '', []);
    replaceSubmittedDraft('user-1', 'ws', thread, { text: 'a', attachments: [] }, 'other', []);
    expect(loadDraft('user-1', 'ws', thread)?.text).toBe(' a ');
    replaceSubmittedDraft('user-1', 'ws', thread, { text: ' a ', attachments: [] }, 'next', []);
    expect(loadDraft('user-1', 'ws', thread)?.text).toBe('next');
    replaceSubmittedDraft('user-1', 'ws', thread, { text: 'next', attachments: [] }, '', []);
    expect(loadDraft('user-1', 'ws', thread)).toBeNull();
  });

  it("keeps another tab's attachment draft on acknowledgement and clears an exact match", () => {
    const file: Attachment = { id: 'a', name: 'report.csv', path: 'uploads/a', status: 'complete' };
    const submitted = { text: 'Review', attachments: [file] };
    writeDraft('user-1', 'ws', 'thread', submitted.text, submitted.attachments);
    const peer = writeDraft('user-1', 'ws', 'thread', 'Review', [{ ...file, id: 'b', path: 'uploads/b' }]);

    replaceSubmittedDraft('user-1', 'ws', 'thread', submitted, '', []);
    expect(loadDraft('user-1', 'ws', 'thread')).toEqual(peer);

    writeDraft('user-1', 'ws', 'thread', 'Review', [{ ...file, previewUrl: 'blob:restored' }]);
    replaceSubmittedDraft('user-1', 'ws', 'thread', submitted, '', []);
    expect(loadDraft('user-1', 'ws', 'thread')).toBeNull();
  });

  it("preserves the other tab's newer new-chat draft when cancelling a pending save", () => {
    writeDraft('user-1', 'ws', null, 'newer', []);
    const page = render(<DraftSaveThenClear workspaceId="ws" threadId={null} text="sent" attachments={[]} />);
    page.unmount();
    expect(loadDraft('user-1', 'ws', null)?.text).toBe('newer');
  });

  it.each([false, true])('clears its saved prefix on submit unless a peer replaced it: %s', peerEdited => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useDraftPersistence('user-1', 'ws', null));
    act(() => {
      result.current.saveDraft('first', []);
      vi.advanceTimersByTime(500);
      result.current.saveDraft('first and last', []);
    });
    expect(loadDraft('user-1', 'ws', null)?.text).toBe('first');
    if (peerEdited) writeDraft('user-1', 'ws', null, 'from another tab', []);
    act(() => result.current.clearDraft({ text: 'first and last', attachments: [] }));
    unmount();
    expect(loadDraft('user-1', 'ws', null)?.text ?? null).toBe(peerEdited ? 'from another tab' : null);
  });

  it('removes a restored draft edited and submitted before its first debounced write', () => {
    writeDraft('user-1', 'ws', null, 'restored', []);
    const { result } = renderHook(() => useDraftPersistence('user-1', 'ws', null));
    act(() => {
      result.current.saveDraft('restored', []);
      result.current.saveDraft('restored with edits', []);
      result.current.clearDraft({ text: 'restored with edits', attachments: [] });
    });
    expect(loadDraft('user-1', 'ws', null)).toBeNull();
  });

  it("checks attachments on both the submitted and last saved new-chat drafts", () => {
    const mine: Attachment = { id: 'a', name: 'report.csv', path: 'uploads/a', status: 'complete' };
    const { result, unmount } = renderHook(() => useDraftPersistence('user-1', 'ws', null));
    act(() => {
      result.current.saveDraft('Review', [mine]);
      result.current.flushSave();
    });
    const peer = writeDraft('user-1', 'ws', null, 'Review', [{ ...mine, id: 'b', path: 'uploads/b' }]);
    act(() => {
      result.current.saveDraft('Review', [mine]);
      result.current.clearDraft({ text: 'Review', attachments: [mine] });
    });
    unmount();
    expect(loadDraft('user-1', 'ws', null)).toEqual(peer);
  });
});
