import { describe, expect, it } from 'vitest';
import {
  buildAppThreadFallbackTitle,
  getInitialChatGroupNameFromThreadTitle,
  getThreadTitleSourceMessage,
  getThreadUserMessageSources,
  isPlaceholderThreadTitle,
  sanitizeGeneratedThreadTitle,
} from '@/lib/thread-title';
import { appendAttachmentReferences } from '@/lib/chat-attachment-refs';

describe('thread title helpers', () => {
  it('builds the app fallback title from the script name', () => {
    expect(buildAppThreadFallbackTitle('my-todo-app')).toBe('Working on my-todo-app');
  });

  it('detects placeholder titles', () => {
    expect(isPlaceholderThreadTitle('New Chat')).toBe(true);
    expect(isPlaceholderThreadTitle('Working on my-todo-app')).toBe(true);
    expect(isPlaceholderThreadTitle('Fix the app auth flow')).toBe(false);
  });

  it('derives initial chat group names only from real thread titles', () => {
    expect(getInitialChatGroupNameFromThreadTitle('Fix the app auth flow')).toBe(
      'Fix the app auth flow',
    );
    expect(getInitialChatGroupNameFromThreadTitle('New Chat')).toBeUndefined();
    expect(
      getInitialChatGroupNameFromThreadTitle('Working on my-todo-app'),
    ).toBeUndefined();
    expect(getInitialChatGroupNameFromThreadTitle('')).toBeUndefined();
  });

  it('extracts a real user message from attributed content', () => {
    const content = '<camelai system message>Research the app first.</camelai system message>\n\n[Jane Doe (jane@example.com)]: Fix the broken login form';

    expect(getThreadTitleSourceMessage(content)).toBe('Fix the broken login form');
  });

  it('removes upload metadata annotations from title source text', () => {
    const content = appendAttachmentReferences('Follow up from this chat', [
      {
        path: 'uploads/planning-chat-transcript.md',
        kind: 'generated_transcript',
        sourceThreadId: 'thread_source',
      },
    ]);

    expect(getThreadTitleSourceMessage(content)).toBe(
      'Follow up from this chat\n\n(user uploaded file to uploads/planning-chat-transcript.md)',
    );
  });

  it('separates full metadata source text from bounded title source text', () => {
    const longMessage = `Build the dashboard ${'x'.repeat(700)}`;
    const content = `[Jane Doe (jane@example.com)]: ${longMessage}`;

    expect(getThreadUserMessageSources(content)).toEqual({
      metadataSourceMessage: longMessage,
      titleSourceMessage: longMessage.slice(0, 500),
    });
    expect(getThreadTitleSourceMessage(content)).toBe(longMessage.slice(0, 500));
  });

  it('can normalize generated titles to title case', () => {
    expect(sanitizeGeneratedThreadTitle('test delete flow', { titleCase: true })).toBe(
      'Test Delete Flow',
    );
    expect(sanitizeGeneratedThreadTitle('api oauth setup', { titleCase: true })).toBe(
      'API OAuth Setup',
    );
  });

  it('ignores system-only content and slash commands', () => {
    expect(
      getThreadTitleSourceMessage(
        '<camelai system message>Research the app first.</camelai system message>'
      )
    ).toBeNull();
    expect(getThreadTitleSourceMessage('[Jane Doe]: /compact')).toBeNull();
    expect(
      getThreadUserMessageSources(
        '<camelai system message>Research the app first.</camelai system message>'
      )
    ).toBeNull();
    expect(getThreadUserMessageSources('[Jane Doe]: /compact')).toBeNull();
  });

  it('titles a /goal thread from its objective', () => {
    expect(
      getThreadUserMessageSources(
        '<camelai system message>[camelai goal: start]\nGoal mode</camelai system message>\n\n/goal Make the signup tests pass',
      ),
    ).toEqual({
      metadataSourceMessage: '/goal Make the signup tests pass',
      titleSourceMessage: 'Make the signup tests pass',
    });
    expect(getThreadUserMessageSources('/goal')).toBeNull();
  });
});
