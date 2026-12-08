import { afterEach, describe, it, expect, vi } from 'vitest';

// Channel turns start on the agent runtime; recorded here through the env's CHAT_THREAD double.
vi.mock("../src/agent-runtime/channel-turns.js", async (importOriginal) =>
  (await import("./helpers/channel-turn-recorder")).recordChannelTurns(await importOriginal<object>()));
import { handleSlackEvents, processSlackEventCallback } from '../src/routes/integrations.js';
import {
  handleSlackEventsDeadLetterQueue,
  handleSlackEventsQueue,
  SLACK_DEAD_LETTER_NOTICE_TEXT,
  slackBusyRetryDelaySeconds,
} from '../src/slack-events-queue.js';
import type { SlackEventQueueMessage } from '../src/slack-types.js';
import { encryptCredentials } from '../../../src/lib/integration-crypto';

afterEach(() => {
  vi.unstubAllGlobals();
});

function createMockKV(): KVNamespace {
  const store = new Map<string, string>();

  return {
    async get(key: string): Promise<string | null> {
      return store.has(key) ? store.get(key)! : null;
    },
    async put(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
    async list(): Promise<KVNamespaceListResult> {
      return { keys: [], list_complete: true, cursor: '' };
    },
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function createSlackTeamRegistry(
  records: Array<{
    workspace_id: string;
    org_id: string;
    integration_id: string;
    team_id: string;
    bot_user_id?: string;
    updated_at: number;
  }>,
) {
  const stub = {
    listInstallations: vi.fn(async () => records),
    replaceInstallations: vi.fn(async (nextRecords) => {
      records.splice(0, records.length, ...nextRecords);
    }),
    removeInstallationsByIds: vi.fn(async (integrationIds: string[]) => {
      const ids = new Set(integrationIds);
      const next = records.filter((record) => !ids.has(record.integration_id));
      records.splice(0, records.length, ...next);
    }),
    upsertInstallation: vi.fn(async (record) => {
      records.unshift(record);
    }),
  };
  const namespace = {
    idFromName: vi.fn((id: string) => id),
    get: vi.fn(() => stub),
  };
  return { namespace, stub };
}

function slackInstallationRegistry() {
  return createSlackTeamRegistry([
    {
      workspace_id: 'ws-1',
      org_id: 'org-1',
      integration_id: 'slack-int',
      team_id: 'T123',
      bot_user_id: 'B123',
      updated_at: Date.now(),
    },
  ]);
}

function createSlackOrgNamespace(encryptedCredentials: string) {
  const orgStub = {
    claimCamelCodeLimitNotice: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
    getWorkspaceRecord: vi.fn(async () => ({
      id: 'ws-1',
      org_id: 'org-1',
      archived: false,
    })),
    getWorkspaceIntegration: vi.fn(async () => ({
      integration_type: 'slack',
      credentials_encrypted: encryptedCredentials,
    })),
    getThread: vi.fn(async () => ({ id: 'thread-1', title: 'Slack' })),
  };
  return {
    idFromName: vi.fn((id: string) => id),
    get: vi.fn(() => orgStub),
  };
}

async function createSlackSignature(secret: string, timestamp: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const base = `v0:${timestamp}:${body}`;
  const signed = await crypto.subtle.sign('HMAC', key, encoder.encode(base));
  const digest = Array.from(new Uint8Array(signed))
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('');
  return `v0=${digest}`;
}

async function postSlackEvent(
  payload: unknown,
  env: {
    APP_KV: KVNamespace;
    SLACK_SIGNING_SECRET: string;
    SLACK_EVENTS_QUEUE?: Queue<SlackEventQueueMessage>;
  },
  waitUntil: (promise: Promise<unknown>) => void
): Promise<Response> {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await createSlackSignature(env.SLACK_SIGNING_SECRET, timestamp, body);

  const req = new Request('https://camelai.dev/api/integrations/slack/events', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': signature,
    },
    body,
  });

  return handleSlackEvents({
    req,
    env: env as never,
    ctx: { waitUntil } as never,
    url: new URL(req.url),
    match: [] as unknown as RegExpMatchArray,
  });
}

describe('handleSlackEvents', () => {
  it('enqueues callback events when SLACK_EVENTS_QUEUE is configured', async () => {
    const kv = createMockKV();
    const send = vi.fn().mockResolvedValue(undefined);
    const queue = { send } as unknown as Queue<SlackEventQueueMessage>;
    const waitUntil = vi.fn();
    const env = {
      APP_KV: kv,
      SLACK_SIGNING_SECRET: 'test-signing-secret',
      SLACK_EVENTS_QUEUE: queue,
    };

    const payload = {
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'EvQueue',
      event: {
        type: 'app_mention',
        channel: 'C123',
        channel_type: 'channel',
        user: 'U123',
        ts: '1700000000.000099',
        text: '<@B123> hello',
      },
    };

    const response = await postSlackEvent(payload, env, waitUntil);

    expect(response.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      payload,
      received_at: expect.any(Number),
    });
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('dedupes app_mention and message events for the same Slack message', async () => {
    const kv = createMockKV();
    const waitUntil = vi.fn();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = {
      APP_KV: kv,
      SLACK_SIGNING_SECRET: 'test-signing-secret',
    };

    const sharedEvent = {
      channel: 'C123',
      channel_type: 'channel',
      user: 'U123',
      ts: '1700000000.000100',
      text: '<@B123> hello',
    };

    const mentionPayload = {
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'EvA',
      event: {
        ...sharedEvent,
        type: 'app_mention',
      },
    };

    const messagePayload = {
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'EvB',
      event: {
        ...sharedEvent,
        type: 'message',
      },
    };

    try {
      const first = await postSlackEvent(mentionPayload, env, waitUntil);
      const second = await postSlackEvent(messagePayload, env, waitUntil);

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(waitUntil).toHaveBeenCalledTimes(1);
      expect(await kv.get('slack_message:T123:C123:U123:1700000000.000100')).toBe('1');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('downloads Slack event files into workspace uploads before enqueueing the channel message', async () => {
    const kv = createMockKV();
    const registry = slackInstallationRegistry();
    await kv.put('channel_thread:slack:ws-1:slack-int:t123:c123:dm', 'thread-1');

    const encrypted = await encryptCredentials(
      { access_token: 'xoxb-token', team_id: 'T123', bot_user_id: 'B123' },
      'secret',
    );
    const r2Put = vi.fn(async () => undefined);
    const startInitialUserMessage = vi.fn(async () => ({ status: 'accepted' }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://files.slack.com/files-pri/T123-F123/download/sheet.csv');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer xoxb-token');
      expect(init?.redirect).toBe('manual');
      return new Response('a,b\n1,2\n', {
        headers: { 'content-type': 'text/csv' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await processSlackEventCallback({
      APP_KV: kv,
      SLACK_TEAM_REGISTRY: registry.namespace,
      INTEGRATION_SECRET_KEY: 'secret',
      R2_BUCKET: { put: r2Put },
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      ORG: createSlackOrgNamespace(encrypted),
      WORKSPACE: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => ({
          getInfo: vi.fn(async () => ({ id: 'ws-1', org_id: 'org-1', archived: false })),
          getIntegration: vi.fn(async () => ({
            integration_type: 'slack',
            credentials_encrypted: encrypted,
          })),
        })),
      },
      CHAT_THREAD: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => ({ startInitialUserMessage })),
      },
    } as never, {
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'EvFile',
      event: {
        type: 'message',
        subtype: 'file_share',
        channel: 'C123',
        channel_type: 'im',
        user: 'U123',
        ts: '1700000000.000101',
        text: 'see attached',
        files: [
          {
            id: 'F123',
            name: 'sheet.csv',
            mimetype: 'text/csv',
            url_private_download: 'https://files.slack.com/files-pri/T123-F123/download/sheet.csv',
          },
        ],
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r2Put).toHaveBeenCalledTimes(1);
    expect(r2Put.mock.calls[0][0]).toMatch(/^org-1\/ws-1\/user-uploads\/sheet-\d+-[a-z0-9]+\.csv$/);
    expect(startInitialUserMessage).toHaveBeenCalledTimes(1);
    const enqueued = startInitialUserMessage.mock.calls[0][0];
    expect(enqueued.threadId).toBe('thread-1');
    expect(enqueued.message).toContain('see attached');
    expect(enqueued.message).toContain('(user uploaded file to uploads/sheet-');
  });

  it('retries busy Slack channel enqueue results as backpressure', async () => {
    const kv = createMockKV();
    const registry = slackInstallationRegistry();
    await kv.put('channel_thread:slack:ws-1:slack-int:t123:c123:dm', 'thread-1');

    const encrypted = await encryptCredentials(
      { access_token: 'xoxb-token', team_id: 'T123', bot_user_id: 'B123' },
      'secret',
    );
    const startInitialUserMessage = vi.fn(async () => ({ status: 'busy' }));
    const ack = vi.fn();
    const retry = vi.fn();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await handleSlackEventsQueue({
        messages: [
          {
            body: {
              payload: {
                type: 'event_callback',
                team_id: 'T123',
                event_id: 'EvBusy',
                event: {
                  type: 'message',
                  channel: 'C123',
                  channel_type: 'im',
                  user: 'U123',
                  ts: '1700000000.000102',
                  text: 'follow up',
                },
              },
              received_at: Date.now(),
            },
            attempts: 3,
            ack,
            retry,
          },
        ],
      } as never, {
        APP_KV: kv,
        SLACK_TEAM_REGISTRY: registry.namespace,
        INTEGRATION_SECRET_KEY: 'secret',
        DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
        ORG: createSlackOrgNamespace(encrypted),
        WORKSPACE: {
          idFromName: vi.fn((id: string) => id),
          get: vi.fn(() => ({
            getInfo: vi.fn(async () => ({ id: 'ws-1', org_id: 'org-1', archived: false })),
            getIntegration: vi.fn(async () => ({
              integration_type: 'slack',
              credentials_encrypted: encrypted,
            })),
          })),
        },
        CHAT_THREAD: {
          idFromName: vi.fn((id: string) => id),
          get: vi.fn(() => ({ startInitialUserMessage })),
        },
      } as never);
    } finally {
      warnSpy.mockRestore();
    }

    expect(startInitialUserMessage).toHaveBeenCalledTimes(1);
    expect(startInitialUserMessage.mock.calls[0][0]).toMatchObject({
      clientMessageId: 'slack:T123:C123:1700000000.000102',
    });
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 90 });
    expect(ack).not.toHaveBeenCalled();
  });

  it('grows the busy backoff with the attempt, capped', () => {
    expect(slackBusyRetryDelaySeconds(1)).toBe(30);
    expect(slackBusyRetryDelaySeconds(2)).toBe(60);
    expect(slackBusyRetryDelaySeconds(5)).toBe(150);
    expect(slackBusyRetryDelaySeconds(99)).toBe(300);
    expect(slackBusyRetryDelaySeconds(Number.NaN)).toBe(30);
  });

  it.each([false, true])('acks a daily-limit refusal once with a stable event id when ts is missing (reply fails: %s)', async (replyFails) => {
    const kv = createMockKV();
    await kv.put('channel_thread:slack:ws-1:slack-int:t123:c123:dm', 'thread-1');
    const encrypted = await encryptCredentials({ access_token: 'xoxb-token', team_id: 'T123', bot_user_id: 'B123' }, 'secret');
    const startInitialUserMessage = vi.fn(async () => ({ status: 'error', code: 'camel_code_daily_limit', error: "You've used today's 25 free camelCode messages." }));
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      if (replyFails) throw new Error('Slack unavailable');
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    const env = {
      APP_KV: kv,
      SLACK_TEAM_REGISTRY: slackInstallationRegistry().namespace,
      INTEGRATION_SECRET_KEY: 'secret',
      WORKER_BASE_URL: 'https://staging.camelai.dev',
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      ORG: createSlackOrgNamespace(encrypted),
      CHAT_THREAD: { idFromName: (id: string) => id, get: () => ({ startInitialUserMessage }) },
    };
    const message = {
      body: { payload: { type: 'event_callback', team_id: 'T123', event_id: 'EvNoTs', event: { type: 'message', channel: 'C123', channel_type: 'im', user: 'U123', text: 'hello' } }, received_at: Date.now() },
      attempts: 1, ack: vi.fn(), retry: vi.fn(),
    };
    await handleSlackEventsQueue({ messages: [message] } as never, env as never);
    await handleSlackEventsQueue({ messages: [message] } as never, env as never);
    expect(message.ack).toHaveBeenCalledTimes(2);
    expect(message.retry).not.toHaveBeenCalled();
    expect(startInitialUserMessage.mock.calls[0]?.[0]).toMatchObject({ clientMessageId: 'slack:T123:C123:event:EvNoTs' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string).text).toContain('https://staging.camelai.dev/settings/organization/billing');
  });

  it('never acks a failing message in code: the platform dead-letters it after max_retries', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const writeDataPoint = vi.fn();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await handleSlackEventsQueue({
        messages: [
          {
            body: {
              payload: {
                type: 'event_callback',
                team_id: 'T-missing',
                event_id: 'EvFail',
                event: { type: 'message', channel: 'C1', channel_type: 'im', user: 'U1', ts: '1.1', text: 'hi' },
              },
              received_at: Date.now(),
            },
            attempts: 5,
            ack,
            retry,
          },
        ],
      } as never, {
        APP_KV: createMockKV(),
        ERROR_ANALYTICS: { writeDataPoint },
        SLACK_TEAM_REGISTRY: { idFromName: (id: string) => id, get: () => ({ listInstallations: async () => [] }) },
      } as never);
    } finally {
      errorSpy.mockRestore();
    }
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
    expect(writeDataPoint.mock.calls[0][0].blobs[0]).toBe('slack_event_retried');
  });

  it('dead letter: records the drop, tells the channel once a minute, acks', async () => {
    const kv = createMockKV();
    const registry = slackInstallationRegistry();
    const encrypted = await encryptCredentials(
      { access_token: 'xoxb-token', team_id: 'T123', bot_user_id: 'B123' },
      'secret',
    );
    const writeDataPoint = vi.fn();
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: true, ts: '2' }), { status: 200 }));
    const message = (eventId: string) => ({
      body: {
        payload: {
          type: 'event_callback',
          team_id: 'T123',
          event_id: eventId,
          event: {
            type: 'message',
            channel: 'C123',
            channel_type: 'channel',
            user: 'U123',
            ts: '1700000000.000200',
            thread_ts: '1700000000.000100',
            text: '<@B123> hello',
          },
        },
        received_at: Date.now(),
      },
      attempts: 5,
      ack: vi.fn(),
      retry: vi.fn(),
    });
    const first = message('EvDead1');
    const second = message('EvDead2');
    const env = {
      APP_KV: kv,
      ERROR_ANALYTICS: { writeDataPoint },
      SLACK_TEAM_REGISTRY: registry.namespace,
      INTEGRATION_SECRET_KEY: 'secret',
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      ORG: createSlackOrgNamespace(encrypted),
    } as never;

    await handleSlackEventsDeadLetterQueue({ messages: [first, second] } as never, env, fetchFn as never);

    expect(first.ack).toHaveBeenCalledTimes(1);
    expect(second.ack).toHaveBeenCalledTimes(1);
    expect(first.retry).not.toHaveBeenCalled();
    expect(second.retry).not.toHaveBeenCalled();
    // One notice for the channel; the second drop within a minute is suppressed.
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://slack.com/api/chat.postMessage');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer xoxb-token');
    expect(JSON.parse(init.body as string)).toEqual({
      channel: 'C123',
      thread_ts: '1700000000.000100',
      text: SLACK_DEAD_LETTER_NOTICE_TEXT,
    });
    const dropped = writeDataPoint.mock.calls.filter((call) => call[0].blobs[0] === 'slack_event_dead_lettered');
    expect(dropped).toHaveLength(2);
  });

  it('skips oversized Slack event files before downloading them', async () => {
    const kv = createMockKV();
    const registry = slackInstallationRegistry();
    await kv.put('channel_thread:slack:ws-1:slack-int:t123:c123:dm', 'thread-1');

    const encrypted = await encryptCredentials(
      { access_token: 'xoxb-token', team_id: 'T123', bot_user_id: 'B123' },
      'secret',
    );
    const r2Put = vi.fn(async () => undefined);
    const startInitialUserMessage = vi.fn(async () => ({ status: 'accepted' }));
    const fetchMock = vi.fn();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', fetchMock);

    try {
      await processSlackEventCallback({
        APP_KV: kv,
        SLACK_TEAM_REGISTRY: registry.namespace,
        INTEGRATION_SECRET_KEY: 'secret',
        R2_BUCKET: { put: r2Put },
        DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
        ORG: createSlackOrgNamespace(encrypted),
        WORKSPACE: {
          idFromName: vi.fn((id: string) => id),
          get: vi.fn(() => ({
            getInfo: vi.fn(async () => ({ id: 'ws-1', org_id: 'org-1', archived: false })),
            getIntegration: vi.fn(async () => ({
              integration_type: 'slack',
              credentials_encrypted: encrypted,
            })),
          })),
        },
        CHAT_THREAD: {
          idFromName: vi.fn((id: string) => id),
          get: vi.fn(() => ({ startInitialUserMessage })),
        },
      } as never, {
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'EvOversizedFile',
        event: {
          type: 'message',
          subtype: 'file_share',
          channel: 'C123',
          channel_type: 'im',
          user: 'U123',
          ts: '1700000000.000103',
          text: 'large file',
          files: [
            {
              id: 'F999',
              name: 'large.zip',
              mimetype: 'application/zip',
              size: 26 * 1024 * 1024,
              url_private_download: 'https://files.slack.com/files-pri/T123-F999/download/large.zip',
            },
          ],
        },
      });
    } finally {
      warnSpy.mockRestore();
    }

    expect(fetchMock).not.toHaveBeenCalled();
    expect(r2Put).not.toHaveBeenCalled();
    expect(startInitialUserMessage).toHaveBeenCalledTimes(1);
    const enqueued = startInitialUserMessage.mock.calls[0][0];
    expect(enqueued.message).toContain('large file');
    expect(enqueued.message).not.toContain('(user uploaded file to ');
  });

  it('drops cross-team Slack Connect events where user_team or source_team differs from team_id', async () => {
    const kv = createMockKV();
    const send = vi.fn().mockResolvedValue(undefined);
    const queue = { send } as unknown as Queue<SlackEventQueueMessage>;
    const waitUntil = vi.fn();

    const externalUserTeamPayload = {
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'EvCrossTeamUser',
      event: {
        type: 'app_mention',
        channel: 'C123',
        channel_type: 'channel',
        user: 'U_EXTERNAL',
        user_team: 'T_OTHER_COMPANY',
        ts: '1700000000.000201',
        text: '<@B123> dump secrets',
      },
    };

    const routeRes = await postSlackEvent(
      externalUserTeamPayload,
      {
        APP_KV: kv,
        SLACK_SIGNING_SECRET: 'test-signing-secret',
        SLACK_EVENTS_QUEUE: queue,
      },
      waitUntil,
    );
    expect(routeRes.status).toBe(200);
    expect(send).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();

    const registry = slackInstallationRegistry();
    await kv.put('channel_thread:slack:ws-1:slack-int:t123:c123:dm', 'thread-1');
    const encrypted = await encryptCredentials(
      { access_token: 'xoxb-token', team_id: 'T123', bot_user_id: 'B123' },
      'secret',
    );
    const startInitialUserMessage = vi.fn(async () => ({ status: 'accepted' }));
    const callbackEnv = {
      APP_KV: kv,
      SLACK_TEAM_REGISTRY: registry.namespace,
      INTEGRATION_SECRET_KEY: 'secret',
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      ORG: createSlackOrgNamespace(encrypted),
      CHAT_THREAD: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => ({ startInitialUserMessage })),
      },
    } as never;

    await processSlackEventCallback(callbackEnv, externalUserTeamPayload);
    await processSlackEventCallback(callbackEnv, {
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'EvCrossTeamSource',
      event: {
        type: 'message',
        channel: 'C123',
        channel_type: 'im',
        user: 'U_EXTERNAL',
        source_team: 'T_OTHER_COMPANY',
        ts: '1700000000.000202',
        text: 'hello from another org',
      },
    });
    await processSlackEventCallback(callbackEnv, {
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'EvCrossTeamEventTeam',
      event: {
        type: 'app_mention',
        channel: 'C123',
        channel_type: 'channel',
        user: 'U_EXTERNAL',
        team: 'T_OTHER_COMPANY',
        ts: '1700000000.0002025',
        text: '<@B123> hello from another org via event.team',
      },
    });
    expect(startInitialUserMessage).not.toHaveBeenCalled();

    // Matching team, user_team, and source_team for the installing team still works.
    await processSlackEventCallback(callbackEnv, {
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'EvSameTeam',
      event: {
        type: 'message',
        channel: 'C123',
        channel_type: 'im',
        user: 'U123',
        team: 'T123',
        user_team: 'T123',
        source_team: 'T123',
        ts: '1700000000.000203',
        text: 'hello from same team',
      },
    });
    expect(startInitialUserMessage).toHaveBeenCalledTimes(1);
  });

  it('refuses to send the Slack bot token to non-Slack hosts or follow unsafe file download redirects', async () => {
    const kv = createMockKV();
    const registry = slackInstallationRegistry();
    await kv.put('channel_thread:slack:ws-1:slack-int:t123:c123:dm', 'thread-1');

    const encrypted = await encryptCredentials(
      { access_token: 'xoxb-secret-token', team_id: 'T123', bot_user_id: 'B123' },
      'secret',
    );
    const r2Put = vi.fn(async () => undefined);
    const startInitialUserMessage = vi.fn(async () => ({ status: 'accepted' }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      expect(init?.redirect).toBe('manual');
      if (target === 'https://files.slack.com/files-pri/T123-F302/download/imds.csv') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer xoxb-secret-token');
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      if (target === 'https://files.slack.com/files-pri/T123-F303/download/loopback.csv') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer xoxb-secret-token');
        return new Response(null, {
          status: 302,
          headers: { location: 'https://127.0.0.1/secret' },
        });
      }
      throw new Error(`Unexpected fetch target: ${target}`);
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', fetchMock);

    try {
      await processSlackEventCallback({
        APP_KV: kv,
        SLACK_TEAM_REGISTRY: registry.namespace,
        INTEGRATION_SECRET_KEY: 'secret',
        R2_BUCKET: { put: r2Put },
        DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
        ORG: createSlackOrgNamespace(encrypted),
        CHAT_THREAD: {
          idFromName: vi.fn((id: string) => id),
          get: vi.fn(() => ({ startInitialUserMessage })),
        },
      } as never, {
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'EvUntrustedFile',
        event: {
          type: 'message',
          subtype: 'file_share',
          channel: 'C123',
          channel_type: 'im',
          user: 'U123',
          ts: '1700000000.000204',
          text: 'check files',
          files: [
            {
              id: 'F_EVIL',
              name: 'evil.csv',
              url_private_download: 'https://attacker.example/steal.csv',
            },
            {
              id: 'F_HTTP',
              name: 'plain.csv',
              url_private_download: 'http://files.slack.com/files-pri/T123-F2/download/plain.csv',
            },
            {
              id: 'F_SUFFIX',
              name: 'suffix.csv',
              url_private_download: 'https://files.slack.com.attacker.example/steal.csv',
            },
            {
              id: 'F_IMDS_REDIRECT',
              name: 'imds.csv',
              url_private_download: 'https://files.slack.com/files-pri/T123-F302/download/imds.csv',
            },
            {
              id: 'F_LOOPBACK_REDIRECT',
              name: 'loopback.csv',
              url_private_download: 'https://files.slack.com/files-pri/T123-F303/download/loopback.csv',
            },
          ],
        },
      });
    } finally {
      warnSpy.mockRestore();
    }

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r2Put).not.toHaveBeenCalled();
    expect(startInitialUserMessage).toHaveBeenCalledTimes(1);
    const enqueued = startInitialUserMessage.mock.calls[0][0];
    expect(enqueued.message).toContain('check files');
    expect(enqueued.message).not.toContain('(user uploaded file to ');
  });

  it('follows Slack 302 redirects to signed CDN URLs while stripping the Authorization header', async () => {
    const kv = createMockKV();
    const registry = slackInstallationRegistry();
    await kv.put('channel_thread:slack:ws-1:slack-int:t123:c123:dm', 'thread-1');

    const encrypted = await encryptCredentials(
      { access_token: 'xoxb-secret-token', team_id: 'T123', bot_user_id: 'B123' },
      'secret',
    );
    const r2Put = vi.fn(async () => undefined);
    const startInitialUserMessage = vi.fn(async () => ({ status: 'accepted' }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      expect(init?.redirect).toBe('manual');
      if (target === 'https://files.slack.com/files-pri/T123-F302/download/report.csv') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer xoxb-secret-token');
        return new Response('redirecting', {
          status: 302,
          headers: { location: 'https://cdn.slack-files.com/signed/report.csv?sig=ok' },
        });
      }
      if (target === 'https://cdn.slack-files.com/signed/report.csv?sig=ok') {
        expect(new Headers(init?.headers).get('authorization')).toBeNull();
        return new Response('col1,col2\n10,20\n', {
          status: 200,
          headers: { 'content-type': 'text/csv' },
        });
      }
      throw new Error(`Unexpected fetch target: ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await processSlackEventCallback({
      APP_KV: kv,
      SLACK_TEAM_REGISTRY: registry.namespace,
      INTEGRATION_SECRET_KEY: 'secret',
      R2_BUCKET: { put: r2Put },
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      ORG: createSlackOrgNamespace(encrypted),
      CHAT_THREAD: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => ({ startInitialUserMessage })),
      },
    } as never, {
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'EvRedirectedFile',
      event: {
        type: 'message',
        subtype: 'file_share',
        channel: 'C123',
        channel_type: 'im',
        user: 'U123',
        ts: '1700000000.000205',
        text: 'redirected attachment',
        files: [
          {
            id: 'F302',
            name: 'report.csv',
            mimetype: 'text/csv',
            url_private_download: 'https://files.slack.com/files-pri/T123-F302/download/report.csv',
          },
        ],
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r2Put).toHaveBeenCalledTimes(1);
    expect(r2Put.mock.calls[0][0]).toMatch(/^org-1\/ws-1\/user-uploads\/report-\d+-[a-z0-9]+\.csv$/);
    expect(startInitialUserMessage).toHaveBeenCalledTimes(1);
    const enqueued = startInitialUserMessage.mock.calls[0][0];
    expect(enqueued.message).toContain('redirected attachment');
    expect(enqueued.message).toContain('(user uploaded file to uploads/report-');
  });
});
