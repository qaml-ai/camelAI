import type { Env } from './types.js';
import type { SlackEventQueueMessage } from './slack-types.js';
import {
  processSlackEventCallback,
  resolveSlackInstallationForEvent,
  SlackChannelBusyError,
} from './routes/integrations.js';
import { recordErrorEvent, recordObservabilityEvent } from './observability.js';

/**
 * A busy channel thread is backpressure, not a failure, but every `retry()`
 * still counts against the consumer's `max_retries` (5 in wrangler). The delay
 * grows with the attempt so a thread busy for a few minutes does not exhaust
 * the budget: 30 + 60 + 90 + 120 + 150 s ≈ 7.5 min before the message is
 * dead-lettered.
 */
export const SLACK_BUSY_RETRY_DELAY_SECONDS = 30;
export const SLACK_BUSY_RETRY_DELAY_MAX_SECONDS = 300;

/** One "couldn't process" notice per channel per minute. */
const SLACK_DEAD_LETTER_NOTICE_KV_PREFIX = 'slack_dlq_notice:';
const SLACK_DEAD_LETTER_NOTICE_TTL_SECONDS = 60;
export const SLACK_DEAD_LETTER_NOTICE_TEXT =
  "Camel couldn't process this message after several retries. Please try again.";

export function slackBusyRetryDelaySeconds(attempt: number): number {
  const safeAttempt = Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) : 1;
  return Math.min(SLACK_BUSY_RETRY_DELAY_SECONDS * safeAttempt, SLACK_BUSY_RETRY_DELAY_MAX_SECONDS);
}

function isValidSlackQueueMessage(body: unknown): body is SlackEventQueueMessage {
  if (!body || typeof body !== 'object') return false;
  const candidate = body as Partial<SlackEventQueueMessage>;
  if (!candidate.payload || typeof candidate.payload !== 'object') return false;
  return true;
}

function slackEventScope(body: SlackEventQueueMessage) {
  return {
    sampleIndex: body.payload.event_id ?? body.payload.event?.ts ?? undefined,
  };
}

/**
 * Consumer for the Slack events queue.
 *
 * A failure is never acked here: the message is retried until the platform
 * moves it to the dead-letter queue (`max_retries` + `dead_letter_queue` in
 * wrangler), where handleSlackEventsDeadLetterQueue records the drop and
 * tells the Slack channel. Acking after N attempts in code would preempt the
 * DLQ and discard the message with nothing but a console line.
 */
export async function handleSlackEventsQueue(
  batch: MessageBatch<SlackEventQueueMessage>,
  env: Env
): Promise<void> {
  for (const message of batch.messages) {
    const attempt = message.attempts ?? 1;

    if (!isValidSlackQueueMessage(message.body)) {
      recordObservabilityEvent(env, {
        event: 'slack_event_invalid',
        severity: 'warn',
        component: 'slack_events_queue',
        operation: 'queue_consume',
        status: 'invalid_queue_message',
        count: 1,
      });
      message.ack();
      continue;
    }

    try {
      await processSlackEventCallback(env, message.body.payload);
      message.ack();
    } catch (error) {
      if (error instanceof SlackChannelBusyError) {
        recordObservabilityEvent(env, {
          event: 'slack_event_retried',
          severity: 'warn',
          component: 'slack_events_queue',
          operation: 'chat_enqueue',
          status: 'busy',
          count: attempt,
          ...slackEventScope(message.body),
        });
        message.retry({ delaySeconds: slackBusyRetryDelaySeconds(attempt) });
        continue;
      }

      recordErrorEvent(env, {
        event: 'slack_event_retried',
        component: 'slack_events_queue',
        operation: 'queue_consume',
        status: 'failed',
        count: attempt,
        ...slackEventScope(message.body),
        error,
      });
      console.error('[slack-events-queue] failed to process message', {
        error: error instanceof Error ? error.name : String(error),
        attempt,
      });
      message.retry();
    }
  }
}

/**
 * Consumer for the Slack events dead-letter queue: the message exhausted the
 * main consumer's retries. Record the drop in ERROR_ANALYTICS and tell the
 * channel, then ack — a dead letter is terminal, so a failure to post the
 * notice is recorded, not retried.
 */
export async function handleSlackEventsDeadLetterQueue(
  batch: MessageBatch<SlackEventQueueMessage>,
  env: Env,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  for (const message of batch.messages) {
    if (!isValidSlackQueueMessage(message.body)) {
      message.ack();
      continue;
    }
    const scope = slackEventScope(message.body);
    recordErrorEvent(env, {
      event: 'slack_event_dead_lettered',
      component: 'slack_events_queue',
      operation: 'dead_letter',
      status: 'dropped',
      count: message.attempts ?? undefined,
      ...scope,
      error: new Error('Slack event exhausted its queue retries'),
    });
    try {
      const posted = await postSlackDeadLetterNotice(env, message.body, fetchFn);
      recordObservabilityEvent(env, {
        event: 'slack_event_dead_letter_notice',
        severity: 'warn',
        component: 'slack_events_queue',
        operation: 'dead_letter',
        status: posted,
        ...scope,
      });
    } catch (error) {
      recordErrorEvent(env, {
        event: 'slack_event_dead_letter_notice',
        component: 'slack_events_queue',
        operation: 'dead_letter',
        status: 'notice_failed',
        ...scope,
        error,
      });
    }
    message.ack();
  }
}

async function postSlackDeadLetterNotice(
  env: Env,
  body: SlackEventQueueMessage,
  fetchFn: typeof fetch,
): Promise<'sent' | 'suppressed' | 'no_channel'> {
  const event = body.payload.event;
  const channelId = event?.channel?.trim() || '';
  const teamId = body.payload.team_id?.trim() || '';
  if (!channelId || !teamId || (event?.type !== 'message' && event?.type !== 'app_mention')) {
    return 'no_channel';
  }
  const rateLimitKey = `${SLACK_DEAD_LETTER_NOTICE_KV_PREFIX}${teamId}:${channelId}`;
  if (await env.APP_KV.get(rateLimitKey)) return 'suppressed';
  await env.APP_KV.put(rateLimitKey, '1', { expirationTtl: SLACK_DEAD_LETTER_NOTICE_TTL_SECONDS });

  const installation = await resolveSlackInstallationForEvent(env, body.payload);
  const threadTs = event.channel_type === 'im' ? undefined : (event.thread_ts || event.ts || undefined);
  const response = await fetchFn('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${installation.accessToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      channel: channelId,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      text: SLACK_DEAD_LETTER_NOTICE_TEXT,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const result = (await response.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
  if (!response.ok || result?.ok !== true) {
    throw new Error(`Slack dead-letter notice failed: ${result?.error || response.statusText}`);
  }
  return 'sent';
}
