'use client';

import { useCallback, useEffect, useRef } from 'react';
import type { Attachment } from '@/components/attachment-list';

const DRAFT_PREFIX = 'draft-v2:';
const LEGACY_OWNER_KEY = 'camelai:legacy-drafts-owner';
const MAX_DRAFTS = 50;

export function isComposerVisiblyEmpty(text: string, attachments: readonly Attachment[]): boolean {
  return text.trim().length === 0 && attachments.length === 0;
}

export interface SerializedAttachment {
  id: string;
  name: string;
  path: string;
  size?: number;
  contentType?: string;
  originalName?: string;
  kind?: 'transcript';
  sourceThreadId?: string;
  sourceTitle?: string;
  snippet?: string;
  status: 'complete';
}

export interface DraftData {
  text: string;
  attachments: SerializedAttachment[];
  savedAt: number;
}

export interface DeliveryDraftData extends DraftData {
  clientMessageId: string;
  acceptedAt: number | null;
}

// Pre-deploy drafts have no owner: they belong to the first account that uses
// drafts in this browser afterwards, and no other account reads or removes them.
function getStorage(userId: string | null | undefined): Storage | null {
  if (!userId || typeof window === 'undefined') {
    return null;
  }

  try {
    const storage = window.localStorage;
    try {
      if (storage.getItem(LEGACY_OWNER_KEY) === null) storage.setItem(LEGACY_OWNER_KEY, userId);
    } catch {
      // Scoped drafts remain readable when the browser is at its storage quota.
    }
    return storage;
  } catch {
    return null;
  }
}

export function draftKey(userId: string, workspaceId: string, threadId: string | null): string {
  return `${DRAFT_PREFIX}${encodeURIComponent(userId)}:${encodeURIComponent(workspaceId)}:${encodeURIComponent(threadId ?? 'new')}`;
}

export function deliveryDraftKey(userId: string, workspaceId: string, threadId: string | null): string {
  return `delivery-${draftKey(userId, workspaceId, threadId)}`;
}

export function serializeAttachments(attachments: Attachment[]): SerializedAttachment[] {
  return attachments
    .filter((attachment) => attachment.status === 'complete')
    .map(({
      id,
      name,
      path,
      size,
      contentType,
      originalName,
      kind,
      sourceThreadId,
      sourceTitle,
      snippet,
    }) => ({
      id,
      name,
      path,
      size,
      contentType,
      originalName,
      kind,
      sourceThreadId,
      sourceTitle,
      snippet,
      status: 'complete',
    }));
}

function parseSerializedAttachment(value: unknown): SerializedAttachment | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    typeof record.name !== 'string' ||
    typeof record.path !== 'string' ||
    (record.size !== undefined &&
      (typeof record.size !== 'number' || !Number.isFinite(record.size)))
  ) {
    return null;
  }

  return {
    id: record.id,
    name: record.name,
    path: record.path,
    size: typeof record.size === 'number' ? record.size : undefined,
    contentType: typeof record.contentType === 'string' ? record.contentType : undefined,
    originalName: typeof record.originalName === 'string' ? record.originalName : undefined,
    kind: record.kind === 'transcript' ? 'transcript' : undefined,
    sourceThreadId:
      typeof record.sourceThreadId === 'string' ? record.sourceThreadId : undefined,
    sourceTitle:
      typeof record.sourceTitle === 'string' ? record.sourceTitle : undefined,
    snippet: typeof record.snippet === 'string' ? record.snippet : undefined,
    status: 'complete',
  };
}

function parseDraft(raw: string): DraftData | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') {
    return null;
  }

  const text = typeof parsed.text === 'string' ? parsed.text : '';
  const attachments = Array.isArray(parsed.attachments)
    ? parsed.attachments
        .map(parseSerializedAttachment)
        .filter((attachment): attachment is SerializedAttachment => attachment !== null)
    : [];
  const savedAt = typeof parsed.savedAt === 'number' && Number.isFinite(parsed.savedAt)
    ? parsed.savedAt
    : 0;

  if (!text.trim() && attachments.length === 0) {
    return null;
  }

  return { text, attachments, savedAt };
}

function parseDeliveryDraft(raw: string): DeliveryDraftData | null {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object') {
    return null;
  }

  const draft = parseDraft(raw);
  if (!draft) {
    return null;
  }

  const clientMessageId =
    typeof parsed.clientMessageId === 'string' ? parsed.clientMessageId : '';
  if (!clientMessageId) {
    return null;
  }

  const acceptedAt =
    typeof parsed.acceptedAt === 'number' && Number.isFinite(parsed.acceptedAt)
      ? parsed.acceptedAt
      : null;

  return { ...draft, clientMessageId, acceptedAt };
}

/** Caps one account's drafts; never touches another account's. */
function evictOldDrafts(storage: Storage, userId: string, maxDrafts: number) {
  const drafts: Array<{ key: string; savedAt: number }> = [];
  const ownPrefix = `${DRAFT_PREFIX}${encodeURIComponent(userId)}:`;

  for (const key of Object.keys(storage)) {
    if (!key.startsWith(ownPrefix)) {
      continue;
    }

    const raw = storage.getItem(key);
    if (!raw) {
      continue;
    }

    try {
      const draft = parseDraft(raw);
      if (!draft) {
        storage.removeItem(key);
        continue;
      }
      drafts.push({ key, savedAt: draft.savedAt });
    } catch {
      storage.removeItem(key);
    }
  }

  if (drafts.length <= maxDrafts) {
    return;
  }

  drafts.sort((left, right) => left.savedAt - right.savedAt);
  for (const draft of drafts.slice(0, drafts.length - maxDrafts)) {
    storage.removeItem(draft.key);
  }
}

function readScopedDraft(storage: Storage, key: string, legacyKey: string, userId: string) {
  const scoped = storage.getItem(key);
  if (scoped !== null || storage.getItem(LEGACY_OWNER_KEY) !== userId) return scoped;
  const legacy = storage.getItem(legacyKey);
  if (legacy !== null) {
    try {
      storage.setItem(key, legacy);
      storage.removeItem(legacyKey);
    } catch {
      // Keep the original available if there is no room to copy it.
    }
  }
  return legacy;
}

export function loadDraft(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
  threadId: string | null
): DraftData | null {
  const storage = getStorage(userId);
  if (!userId || !workspaceId || !storage) {
    return null;
  }

  const key = draftKey(userId, workspaceId, threadId);

  try {
    const raw = readScopedDraft(storage, key, `draft:${workspaceId}:${threadId ?? 'new'}`, userId);
    if (!raw) {
      return null;
    }

    const draft = parseDraft(raw);
    if (!draft) {
      storage.removeItem(key);
      return null;
    }

    return draft;
  } catch {
    storage.removeItem(key);
    return null;
  }
}

export function writeDraft(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
  threadId: string | null,
  text: string,
  attachments: Attachment[]
): DraftData | null {
  const storage = getStorage(userId);
  if (!userId || !workspaceId || !storage) {
    return null;
  }

  const key = draftKey(userId, workspaceId, threadId);
  const serializedAttachments = serializeAttachments(attachments);
  if (!text.trim() && serializedAttachments.length === 0) {
    storage.removeItem(key);
    return null;
  }

  const draft: DraftData = {
    text,
    attachments: serializedAttachments,
    savedAt: Date.now(),
  };

  try {
    storage.setItem(key, JSON.stringify(draft));
    evictOldDrafts(storage, userId, MAX_DRAFTS);
    return draft;
  } catch (error) {
    console.warn('Failed to persist draft', error);
    return null;
  }
}

export function removeDraft(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
  threadId: string | null,
) {
  const storage = getStorage(userId);
  if (!userId || !workspaceId || !storage) {
    return;
  }

  storage.removeItem(draftKey(userId, workspaceId, threadId));
}

type DraftContent = { text: string; attachments: Attachment[] };

export function draftsMatch(left: DraftContent, right: DraftContent): boolean {
  // Compare the same ordered fields we persist, excluding browser-only preview URLs.
  return left.text === right.text &&
    JSON.stringify(serializeAttachments(left.attachments)) === JSON.stringify(serializeAttachments(right.attachments));
}

/** An acknowledgement can arrive after another tab edited the shared draft. */
export function replaceSubmittedDraft(
  userId: string | null | undefined,
  workspaceId: string | null | undefined, threadId: string | null,
  submitted: DraftContent, text: string, attachments: Attachment[],
) {
  const stored = loadDraft(userId, workspaceId, threadId);
  if (stored && draftsMatch(stored, submitted)) {
    writeDraft(userId, workspaceId, threadId, text, attachments);
  }
}

// Browser sends populate this set. Ownership survives a chat component remount
// in this tab, and is never copied to another tab through storage.
const sentDeliveryIds = new Set<string>();
export function rememberDeliverySend(userId: string | null | undefined, clientMessageId: string) {
  if (!userId) return;
  getStorage(userId);
  sentDeliveryIds.add(`${encodeURIComponent(userId)}:${clientMessageId}`);
}

export function loadOwnDeliveryDraft(
  userId: string | null | undefined,
  workspaceId: string,
  threadId: string | null,
) {
  const draft = loadDeliveryDraft(userId, workspaceId, threadId);
  return draft && userId && sentDeliveryIds.has(`${encodeURIComponent(userId)}:${draft.clientMessageId}`) ? draft : null;
}

export function loadDeliveryDraft(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
  threadId: string | null
): DeliveryDraftData | null {
  const storage = getStorage(userId);
  if (!userId || !workspaceId || !storage) {
    return null;
  }

  const key = deliveryDraftKey(userId, workspaceId, threadId);

  try {
    const raw = readScopedDraft(storage, key, `delivery-draft:${workspaceId}:${threadId ?? 'new'}`, userId);
    if (!raw) {
      return null;
    }

    const draft = parseDeliveryDraft(raw);
    if (!draft) {
      storage.removeItem(key);
      return null;
    }

    return draft;
  } catch {
    storage.removeItem(key);
    return null;
  }
}

export function writeDeliveryDraft(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
  threadId: string | null,
  clientMessageId: string,
  text: string,
  attachments: Attachment[],
  acceptedAt: number | null = null
): DeliveryDraftData | null {
  const storage = getStorage(userId);
  if (!userId || !workspaceId || !storage || !clientMessageId) {
    return null;
  }

  const key = deliveryDraftKey(userId, workspaceId, threadId);
  const serializedAttachments = serializeAttachments(attachments);
  if (!text.trim() && serializedAttachments.length === 0) {
    storage.removeItem(key);
    return null;
  }

  const draft: DeliveryDraftData = {
    text,
    attachments: serializedAttachments,
    savedAt: Date.now(),
    clientMessageId,
    acceptedAt,
  };

  try {
    storage.setItem(key, JSON.stringify(draft));
    return draft;
  } catch (error) {
    console.warn('Failed to persist delivery draft', error);
    return null;
  }
}

export function markDeliveryDraftAccepted(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
  threadId: string | null,
  clientMessageId: string
): DeliveryDraftData | null {
  const draft = loadDeliveryDraft(userId, workspaceId, threadId);
  if (!draft || draft.clientMessageId !== clientMessageId) {
    return null;
  }

  return writeDeliveryDraft(
    userId,
    workspaceId,
    threadId,
    clientMessageId,
    draft.text,
    draft.attachments,
    Date.now()
  );
}

export function removeDeliveryDraft(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
  threadId: string | null,
  clientMessageId: string,
) {
  const storage = getStorage(userId);
  if (!userId || !workspaceId || !storage || loadDeliveryDraft(userId, workspaceId, threadId)?.clientMessageId !== clientMessageId) {
    return;
  }

  storage.removeItem(deliveryDraftKey(userId, workspaceId, threadId));
}

export function useDraftPersistence(
  userId: string | null | undefined,
  workspaceId: string | undefined,
  threadId: string | null,
) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSave = useRef<(() => void) | null>(null);
  const lastSaved = useRef<{ key: string; draft: DraftData } | null>(null);

  const cancelSave = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    pendingSave.current = null;
  }, []);

  const flushSave = useCallback(() => {
    const pending = pendingSave.current;
    cancelSave();
    pending?.();
  }, [cancelSave]);

  const saveDraft = useCallback((text: string, attachments: Attachment[]) => {
    if (!userId || !workspaceId) {
      return;
    }

    cancelSave();
    const storage = getStorage(userId);
    const key = draftKey(userId, workspaceId, threadId);
    const before = storage?.getItem(key);
    // A restored draft can be edited again before its first debounce fires.
    const restored = before ? parseDraft(before) : null;
    if (restored && draftsMatch(restored, { text, attachments })) lastSaved.current = { key, draft: restored };
    pendingSave.current = () => {
      // Another tab can save between the keystroke and this debounce (or unmount).
      if (storage?.getItem(key) !== before) return;
      const saved = writeDraft(userId, workspaceId, threadId, text, attachments);
      if (saved) lastSaved.current = { key, draft: saved };
      else if (!storage?.getItem(key)) lastSaved.current = null;
    };
    timerRef.current = setTimeout(flushSave, 500);
  }, [userId, threadId, workspaceId, cancelSave, flushSave]);

  const clearDraft = useCallback((submitted: DraftContent) => {
    cancelSave();
    if (!userId || !workspaceId) return;
    const key = draftKey(userId, workspaceId, threadId);
    const stored = loadDraft(userId, workspaceId, threadId);
    if (stored && (draftsMatch(stored, submitted) ||
        (lastSaved.current?.key === key && draftsMatch(stored, lastSaved.current.draft)))) {
      removeDraft(userId, workspaceId, threadId);
    }
    lastSaved.current = null;
  }, [cancelSave, userId, threadId, workspaceId]);

  useEffect(() => {
    // Reloading the document can skip React cleanup during the 500ms debounce.
    // Reuse the pending save so a newer edit from another tab still wins.
    window.addEventListener('pagehide', flushSave);
    return () => {
      window.removeEventListener('pagehide', flushSave);
      flushSave();
    };
  }, [userId, threadId, workspaceId, flushSave]);

  return { saveDraft, flushSave, cancelSave, clearDraft };
}
