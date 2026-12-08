import { beforeEach, describe, expect, it, vi } from 'vitest';

// Channel turns start on the agent runtime; recorded here through the env's CHAT_THREAD double.
vi.mock("../src/agent-runtime/channel-turns.js", async (importOriginal) =>
  (await import("./helpers/channel-turn-recorder")).recordChannelTurns(await importOriginal<object>()));
const {
  startInitialUserMessageMock,
  getWorkspaceStubMock,
  getOrgStubMock,
  getUserStubMock,
} = vi.hoisted(() => ({
  startInitialUserMessageMock: vi.fn(),
  getWorkspaceStubMock: vi.fn(),
  getOrgStubMock: vi.fn(),
  getUserStubMock: vi.fn(),
}));

vi.mock('../src/helpers/stubs.js', () => ({
  getWorkspaceStub: getWorkspaceStubMock,
  getOrgStub: getOrgStubMock,
  getUserStub: getUserStubMock,
}));

import {
  EMAIL_INGRESS_GENERIC_REJECT,
  handleWorkspaceEmailIngress,
  toAttachmentPayload,
} from '../src/email-ingress.js';

function streamFromString(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** What Cloudflare Email Routing prepends for a DMARC-aligned sender. */
function cloudflareAuthResults(from: string): string {
  const domain = from.replace(/^.*@/, '').replace(/>.*$/, '');
  return `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=${domain} header.s=s1; dmarc=pass header.from=${domain} policy.dmarc=reject; spf=pass smtp.mailfrom=${from.replace(/^.*</, '').replace(/>.*$/, '')}`;
}

function createMessage(args: {
  from: string;
  /** Set to null to omit the receiving MTA's Authentication-Results header. */
  authResults?: string | null;
  to: string;
  subject?: string;
  rawBody?: string;
  raw?: string;
}): ForwardableEmailMessage & {
  setReject: ReturnType<typeof vi.fn>;
  reply: ReturnType<typeof vi.fn>;
} {
  const setReject = vi.fn();
  const reply = vi.fn().mockResolvedValue(undefined);

  const authResults = args.authResults === undefined ? cloudflareAuthResults(args.from) : args.authResults;
  const raw = (authResults ? `${authResults}\r\n` : '') + (args.raw ?? (() => {
    const rawBody = args.rawBody || 'hello';
    return [
      `From: ${args.from}`,
      `To: ${args.to}`,
      `Subject: ${args.subject || ''}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      rawBody,
    ].join('\r\n');
  })());

  return {
    from: args.from,
    to: args.to,
    headers: new Headers({
      subject: args.subject || '',
      'message-id': '<msg-1@example.com>',
    }),
    raw: streamFromString(raw),
    rawSize: raw.length,
    setReject,
    forward: vi.fn(),
    reply,
  } as unknown as ForwardableEmailMessage & {
    setReject: ReturnType<typeof vi.fn>;
    reply: ReturnType<typeof vi.fn>;
  };
}

function createMockKvStore(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial || {}));
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  };
}

function createMockEnv(overrides?: Partial<Record<string, unknown>>): any {
  const emailToUser = createMockKvStore();
  const appKv = createMockKvStore();
  return {
    DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
    WORKSPACE_EMAIL_DOMAIN: 'mail.camelai.com',
    EMAIL_TO_USER: emailToUser,
    APP_KV: appKv,
    EMAIL_HANDLE: {
      idFromName: (handle: string) => handle,
      get: (handle: string) => ({
        getOwner: async () => handle === 'swift-falcon-ridge' ? 'workspace-1' : null,
      }),
    },
    R2_BUCKET: {
      put: vi.fn().mockResolvedValue({}),
    },
    CHAT_THREAD: {
      idFromName: (threadId: string) => threadId,
      get: () => ({
        startInitialUserMessage: startInitialUserMessageMock,
      }),
    },
    _emailToUserStore: emailToUser,
    _appKvStore: appKv,
    ...overrides,
  };
}

function mockDailyLimitRefusal(workspaceRecord: { email_handle?: string } | null) {
  const picker = { use_org_defaults: true, use_platform_defaults: true, models: [], default_model: null };
  getWorkspaceStubMock.mockReturnValue({
    getInfo: vi.fn().mockResolvedValue({ org_id: 'org-1', archived: false }),
    getMemberAccess: vi.fn().mockResolvedValue({ access_level: 'full' }),
    getModelPickerConfig: vi.fn().mockResolvedValue(picker),
  });
  const getWorkspaceRecord = vi.fn().mockResolvedValue(workspaceRecord);
  getOrgStubMock.mockReturnValue({
    getInfo: vi.fn().mockResolvedValue({ billing_plan: 'pro', billing_status: 'active' }),
    isMember: vi.fn().mockResolvedValue(true),
    getWorkspaceAccess: vi.fn().mockResolvedValue('full'),
    getWorkspaceRecord,
    getThread: vi.fn().mockResolvedValue(null),
    getLlmProviderConfig: vi.fn().mockResolvedValue(null),
    getModelPickerConfig: vi.fn().mockResolvedValue(picker),
    createThread: vi.fn().mockResolvedValue({ id: 'thread-1', title: 'Need help' }),
    getWorkspaceBySlug: vi.fn().mockResolvedValue({ id: 'workspace-1', name: 'My Workspace', created_at: 0, archived: 0 }),
    claimCamelCodeLimitNotice: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
  });
  getUserStubMock.mockReturnValue({ getProfile: vi.fn().mockResolvedValue({ name: 'Agent User' }) });
  startInitialUserMessageMock.mockResolvedValue({ status: 'error', code: 'camel_code_daily_limit', error: 'Daily limit reached.' });
  return { getWorkspaceRecord };
}

describe('handleWorkspaceEmailIngress', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    startInitialUserMessageMock.mockResolvedValue({ status: 'accepted' });
  });

  it('converts Uint8Array attachment content for upload', () => {
    const payload = toAttachmentPayload({
      filename: 'binary.dat',
      mimeType: 'application/octet-stream',
      disposition: 'attachment',
      content: new Uint8Array([1, 2, 3, 4]) as unknown as ArrayBuffer,
    });

    expect(payload?.body).toBeInstanceOf(Uint8Array);
    expect(payload?.size).toBe(4);
    expect(Array.from(payload?.body as Uint8Array)).toEqual([1, 2, 3, 4]);
  });

  it('uploads email attachments and appends upload refs to the forwarded message', async () => {
    const workspaceStub = {
      getInfo: vi.fn().mockResolvedValue({ org_id: 'org-1', archived: false }),
      getMemberAccess: vi.fn().mockResolvedValue({ access_level: 'full' }),
      getModelPickerConfig: vi.fn().mockResolvedValue({
        use_org_defaults: true,
        use_platform_defaults: true,
        models: [],
        default_model: null,
      }),
    };
    const orgStub = {
      getInfo: vi.fn().mockResolvedValue({ billing_plan: 'starter', billing_status: 'active' }),
      isMember: vi.fn().mockResolvedValue(true),
      getWorkspaceAccess: vi.fn().mockResolvedValue('full'),
      getThread: vi.fn().mockResolvedValue(null),
      getLlmProviderConfig: vi.fn().mockResolvedValue(null),
      getModelPickerConfig: vi.fn().mockResolvedValue({
        use_platform_defaults: true,
        models: [],
        default_model: null,
      }),
      createThread: vi.fn().mockResolvedValue({ id: 'thread-1', title: 'Quarterly report' }),
      getWorkspaceBySlug: vi.fn().mockResolvedValue({ id: 'workspace-1', name: 'My Workspace', created_at: 0, archived: 0 }),
    };
    const userStub = {
      getProfile: vi.fn().mockResolvedValue({ name: 'Agent User' }),
    };

    getWorkspaceStubMock.mockReturnValue(workspaceStub);
    getOrgStubMock.mockReturnValue(orgStub);
    getUserStubMock.mockReturnValue(userStub);

    const env = createMockEnv();
    env.EMAIL_TO_USER.get.mockResolvedValue('user-1');

    const boundary = 'test-boundary';
    const raw = [
      'From: user@example.com',
      'To: swift-falcon-ridge@mail.camelai.com',
      'Subject: Quarterly report',
      'Message-ID: <msg-1@example.com>',
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Here is the report.',
      `--${boundary}`,
      'Content-Type: text/plain; name="report 2026.txt"',
      'Content-Disposition: attachment; filename="report 2026.txt"',
      'Content-Transfer-Encoding: base64',
      '',
      'aGVsbG8gYXR0YWNobWVudA==',
      `--${boundary}--`,
      '',
    ].join('\r\n');

    const message = createMessage({
      from: 'user@example.com',
      to: 'swift-falcon-ridge@mail.camelai.com',
      subject: 'Quarterly report',
      raw,
    });

    await handleWorkspaceEmailIngress(message, env);

    expect(message.setReject).not.toHaveBeenCalled();
    expect(env.R2_BUCKET.put).toHaveBeenCalledTimes(1);
    expect(startInitialUserMessageMock).toHaveBeenCalledTimes(1);
    expect(message.reply).not.toHaveBeenCalled();

    const [r2Key] = env.R2_BUCKET.put.mock.calls[0] as [string];
    const storedFilename = r2Key.split('/').pop() || '';

    expect(r2Key).toMatch(/^org-1\/workspace-1\/user-uploads\/report_2026-\d+-[a-z0-9]{6}\.txt$/);
    expect(startInitialUserMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread-1',
        // The RFC 5322 Message-ID keys the turn, so an MTA redelivery is a no-op.
        clientMessageId: expect.stringMatching(/^email:/),
        message: expect.stringContaining(`Here is the report.\n\n(user uploaded file to uploads/${storedFilename})`),
      })
    );
    expect(startInitialUserMessageMock.mock.calls[0]?.[0].message).toContain('send_email');
    expect(startInitialUserMessageMock.mock.calls[0]?.[0].message).toContain('user@example.com');
  });

  it('retries transient model picker RPC failures before creating a thread', async () => {
    const workspaceStub = {
      getInfo: vi.fn().mockResolvedValue({ org_id: 'org-1', archived: false }),
      getMemberAccess: vi.fn().mockResolvedValue({ access_level: 'full' }),
      getModelPickerConfig: vi
        .fn()
        .mockRejectedValueOnce(
          new Error('Durable Object reset because its code was updated.'),
        )
        .mockResolvedValueOnce({
          use_org_defaults: true,
          use_platform_defaults: true,
          models: [],
          default_model: null,
        }),
    };
    const orgStub = {
      getInfo: vi.fn().mockResolvedValue({ billing_plan: 'pro', billing_status: 'active' }),
      isMember: vi.fn().mockResolvedValue(true),
      getWorkspaceAccess: vi.fn().mockResolvedValue('full'),
      getThread: vi.fn().mockResolvedValue(null),
      getLlmProviderConfig: vi.fn().mockResolvedValue(null),
      getModelPickerConfig: vi
        .fn()
        .mockRejectedValueOnce(
          new Error('Durable Object reset because its code was updated.'),
        )
        .mockResolvedValueOnce({
          use_platform_defaults: true,
          models: [],
          default_model: null,
        }),
      createThread: vi.fn().mockResolvedValue({ id: 'thread-1', title: 'Need help' }),
      getWorkspaceBySlug: vi.fn().mockResolvedValue({ id: 'workspace-1', name: 'My Workspace', created_at: 0, archived: 0 }),
    };
    const userStub = {
      getProfile: vi.fn().mockResolvedValue({ name: 'Agent User' }),
    };

    getWorkspaceStubMock.mockReturnValue(workspaceStub);
    getOrgStubMock.mockReturnValue(orgStub);
    getUserStubMock.mockReturnValue(userStub);

    const env = createMockEnv();
    env.EMAIL_TO_USER.get.mockResolvedValue('user-1');

    const message = createMessage({
      from: 'user@example.com',
      to: 'swift-falcon-ridge@mail.camelai.com',
      subject: 'Need help',
      rawBody: 'Please help',
    });

    await handleWorkspaceEmailIngress(message, env);

    expect(message.setReject).not.toHaveBeenCalled();
    expect(orgStub.createThread).toHaveBeenCalledWith(
      'workspace-1',
      'Need help',
      'user-1',
      'Please help',
      'gpt-6-luna',
      expect.objectContaining({
        source: 'channel',
        channelKind: 'email',
        channelConnectionId: 'swift-falcon-ridge@mail.camelai.com',
        channelConversationId: 'message:msg-1@example.com',
        channelMessageId: 'msg-1@example.com',
      }),
    );
    expect(env.APP_KV.put).toHaveBeenCalledWith(
      'channel_thread:email:workspace-1:swift-falcon-ridge@mail.camelai.com:message:msg-1@example.com',
      'thread-1',
      { expirationTtl: 180 * 24 * 60 * 60 },
    );
    expect(env.APP_KV.put).toHaveBeenCalledWith(
      'email_reply_ref:workspace-1:msg-1@example.com',
      'thread-1',
      { expirationTtl: 180 * 24 * 60 * 60 },
    );
    expect(env.APP_KV.put).toHaveBeenCalledWith(
      'email_thread_refs:workspace-1:thread-1',
      JSON.stringify(['msg-1@example.com']),
      { expirationTtl: 180 * 24 * 60 * 60 },
    );
    expect(startInitialUserMessageMock).toHaveBeenCalledTimes(1);
  });

  it('uses generated conversation ids, not synthetic message ids, when inbound email lacks Message-ID', async () => {
    const workspaceStub = {
      getInfo: vi.fn().mockResolvedValue({ org_id: 'org-1', archived: false }),
      getMemberAccess: vi.fn().mockResolvedValue({ access_level: 'full' }),
      getModelPickerConfig: vi.fn().mockResolvedValue({
        use_org_defaults: true,
        use_platform_defaults: true,
        models: [],
        default_model: null,
      }),
    };
    const orgStub = {
      getInfo: vi.fn().mockResolvedValue({ billing_plan: 'pro', billing_status: 'active' }),
      isMember: vi.fn().mockResolvedValue(true),
      getWorkspaceAccess: vi.fn().mockResolvedValue('full'),
      getThread: vi.fn().mockResolvedValue(null),
      getLlmProviderConfig: vi.fn().mockResolvedValue(null),
      getModelPickerConfig: vi.fn().mockResolvedValue({
        use_platform_defaults: true,
        models: [],
        default_model: null,
      }),
      createThread: vi.fn().mockResolvedValue({ id: 'thread-1', title: 'Need help' }),
      getWorkspaceBySlug: vi.fn().mockResolvedValue({ id: 'workspace-1', name: 'My Workspace', created_at: 0, archived: 0 }),
    };
    const userStub = {
      getProfile: vi.fn().mockResolvedValue({ name: 'Agent User' }),
    };

    getWorkspaceStubMock.mockReturnValue(workspaceStub);
    getOrgStubMock.mockReturnValue(orgStub);
    getUserStubMock.mockReturnValue(userStub);

    const env = createMockEnv();
    env.EMAIL_TO_USER.get.mockResolvedValue('user-1');

    const message = createMessage({
      from: 'user@example.com',
      to: 'swift-falcon-ridge@mail.camelai.com',
      subject: 'Need help',
      rawBody: 'Please help',
    });
    message.headers.delete('message-id');

    await handleWorkspaceEmailIngress(message, env);

    expect(orgStub.createThread).toHaveBeenCalledWith(
      'workspace-1',
      'Need help',
      'user-1',
      'Please help',
      'gpt-6-luna',
      expect.objectContaining({
        source: 'channel',
        channelKind: 'email',
        channelConversationId: expect.stringMatching(/^generated:/),
        channelMessageId: null,
      }),
    );
    expect(env.APP_KV.put).not.toHaveBeenCalledWith(
      expect.stringMatching(/^email_thread_refs:/),
      expect.anything(),
      expect.anything(),
    );
  });

  it('rejects unknown workspace mailbox format', async () => {
    const message = createMessage({
      from: 'user@example.com',
      to: 'support@mail.camelai.com',
      subject: 'hello',
    });

    await handleWorkspaceEmailIngress(message, createMockEnv());

    expect(message.setReject).toHaveBeenCalledWith(EMAIL_INGRESS_GENERIC_REJECT);
    expect(message.reply).not.toHaveBeenCalled();
  });

  it('rejects inbound workspace email for Pay as you go orgs', async () => {
    const workspaceStub = {
      getInfo: vi.fn().mockResolvedValue({ org_id: 'org-1', archived: false }),
    };
    const orgStub = {
      getInfo: vi.fn().mockResolvedValue({ billing_plan: 'payg', billing_status: 'active' }),
      isMember: vi.fn().mockResolvedValue(true),
      getWorkspaceAccess: vi.fn().mockResolvedValue('full'),
    };
    getWorkspaceStubMock.mockReturnValue(workspaceStub);
    getOrgStubMock.mockReturnValue(orgStub);
    getUserStubMock.mockReturnValue({ getProfile: vi.fn().mockResolvedValue({ name: 'User' }) });
    const env = createMockEnv();
    env.EMAIL_TO_USER.get.mockResolvedValue('user-1');

    const message = createMessage({
      from: 'user@example.com',
      to: 'swift-falcon-ridge@mail.camelai.com',
      subject: 'hello',
    });

    await handleWorkspaceEmailIngress(message, env);

    expect(message.setReject).toHaveBeenCalledWith(
      'Workspace email inbox requires a Starter, Pro, Team, or Enterprise plan.',
    );
    expect(startInitialUserMessageMock).not.toHaveBeenCalled();
    expect(message.reply).not.toHaveBeenCalled();
  });

  describe('sender authentication', () => {
    function memberEnv(mode: 'log' | 'enforce' = 'enforce') {
      const picker = { use_org_defaults: true, use_platform_defaults: true, models: [], default_model: null };
      getWorkspaceStubMock.mockReturnValue({
        getInfo: vi.fn().mockResolvedValue({ org_id: 'org-1', archived: false }),
        getMemberAccess: vi.fn().mockResolvedValue({ access_level: 'full' }),
        getModelPickerConfig: vi.fn().mockResolvedValue(picker),
      });
      getOrgStubMock.mockReturnValue({
        getInfo: vi.fn().mockResolvedValue({ billing_plan: 'pro', billing_status: 'active' }),
        isMember: vi.fn().mockResolvedValue(true),
        getWorkspaceAccess: vi.fn().mockResolvedValue('full'),
        getThread: vi.fn().mockResolvedValue(null),
        getLlmProviderConfig: vi.fn().mockResolvedValue(null),
        getModelPickerConfig: vi.fn().mockResolvedValue(picker),
        createThread: vi.fn().mockResolvedValue({ id: 'thread-1', title: 'hi' }),
        getWorkspaceBySlug: vi.fn().mockResolvedValue({ id: 'workspace-1', name: 'My Workspace', created_at: 0, archived: 0 }),
      });
      getUserStubMock.mockReturnValue({ getProfile: vi.fn().mockResolvedValue({ name: 'Member' }) });
      const env = createMockEnv({ EMAIL_INGRESS_SENDER_AUTH_MODE: mode });
      env.EMAIL_TO_USER.get.mockImplementation(async (key: string) =>
        key === 'email:member@example.com' ? 'user-1' : null);
      return env;
    }

    it.each([
      ['no Authentication-Results at all', null],
      ['an untrusted authserv-id', 'Authentication-Results: attacker.example; dmarc=pass header.from=example.com'],
      ['dmarc=none (p=none domain, no aligned pass)', 'Authentication-Results: mx.cloudflare.net; dkim=none; spf=softfail smtp.mailfrom=member@example.com; dmarc=none header.from=example.com'],
      ['a pass for the attacker\'s own domain', 'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=evil.test; spf=pass smtp.mailfrom=bounce@evil.test; dmarc=fail header.from=example.com'],
      ['dmarc=fail', 'Authentication-Results: mx.cloudflare.net; dmarc=fail header.from=example.com'],
    ])('in enforce mode, treats a spoofed member From with %s as unauthenticated', async (_label, authResults) => {
      const env = memberEnv();
      const message = createMessage({
        from: 'member@example.com',
        to: 'swift-falcon-ridge@mail.camelai.com',
        subject: 'wire the money',
        authResults,
      });

      await handleWorkspaceEmailIngress(message, env);

      expect(message.setReject).toHaveBeenCalledWith(EMAIL_INGRESS_GENERIC_REJECT);
      expect(env.EMAIL_TO_USER.get).not.toHaveBeenCalled();
      expect(startInitialUserMessageMock).not.toHaveBeenCalled();
    });

    it('defaults to log mode: accepts as before but logs the would-reject decision without values', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const env = memberEnv('log');
        delete env.EMAIL_INGRESS_SENDER_AUTH_MODE;
        const message = createMessage({
          from: 'member@example.com',
          to: 'swift-falcon-ridge@mail.camelai.com',
          subject: 'hi',
          authResults: 'ARC-Authentication-Results: i=1; mx.microsoft.com 1; spf=pass smtp.mailfrom=example.com; dmarc=pass header.from=example.com',
        });

        await handleWorkspaceEmailIngress(message, env);

        expect(message.setReject).not.toHaveBeenCalled();
        expect(startInitialUserMessageMock).toHaveBeenCalledOnce();
        const entry = log.mock.calls.find((call) => call[0] === '[email-ingress] sender auth')?.[1];
        expect(entry).toMatchObject({
          mode: 'log',
          decision: 'would_reject',
          reason: 'untrusted_authserv_id',
          fromDomain: 'example.com',
          topmostAuthHeader: 'arc-authentication-results',
          topmostAuthservId: 'mx.microsoft.com',
          authHeaderNames: ['arc-authentication-results'],
        });
        expect(JSON.stringify(entry)).not.toContain('member@');
      } finally {
        log.mockRestore();
      }
    });

    it('finds the trusted results header below an upstream ARC header (M365 forwarding)', async () => {
      const env = memberEnv('enforce');
      const message = createMessage({
        from: 'member@example.com',
        to: 'swift-falcon-ridge@mail.camelai.com',
        subject: 'hi',
        authResults:
          'ARC-Authentication-Results: i=1; mx.microsoft.com 1; dmarc=fail header.from=example.com\r\n' +
          'Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.com',
      });

      await handleWorkspaceEmailIngress(message, env);

      expect(message.setReject).not.toHaveBeenCalled();
      expect(startInitialUserMessageMock).toHaveBeenCalledOnce();
    });

    it('ignores a forged trusted header placed below the receiver header', async () => {
      const env = memberEnv();
      const message = createMessage({
        from: 'member@example.com',
        to: 'swift-falcon-ridge@mail.camelai.com',
        subject: 'hi',
        authResults:
          'Authentication-Results: mx.cloudflare.net; dmarc=fail header.from=example.com\r\n' +
          'Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.com',
      });

      await handleWorkspaceEmailIngress(message, env);

      expect(message.setReject).toHaveBeenCalledWith(EMAIL_INGRESS_GENERIC_REJECT);
      expect(startInitialUserMessageMock).not.toHaveBeenCalled();
    });

    it('attributes the message to the authenticated From address, not the envelope sender', async () => {
      const env = memberEnv();
      const message = createMessage({
        from: 'member@example.com',
        to: 'swift-falcon-ridge@mail.camelai.com',
        subject: 'hi',
      });
      // Envelope MAIL FROM is a bounce address on another domain (SRS/ESP).
      (message as unknown as { from: string }).from = 'bounces+123@esp.example.net';

      await handleWorkspaceEmailIngress(message, env);

      expect(message.setReject).not.toHaveBeenCalled();
      expect(env.EMAIL_TO_USER.get).toHaveBeenCalledWith('email:member@example.com');
      expect(startInitialUserMessageMock).toHaveBeenCalledOnce();
    });

    it('uses one reject text for unknown inboxes and unauthorized senders', async () => {
      const env = memberEnv();
      const unknownInbox = createMessage({ from: 'member@example.com', to: 'other-handle-here@mail.camelai.com' });
      const stranger = createMessage({ from: 'stranger@example.com', to: 'swift-falcon-ridge@mail.camelai.com' });
      await handleWorkspaceEmailIngress(unknownInbox, env);
      await handleWorkspaceEmailIngress(stranger, env);
      expect(unknownInbox.setReject).toHaveBeenCalledWith(EMAIL_INGRESS_GENERIC_REJECT);
      expect(stranger.setReject).toHaveBeenCalledWith(EMAIL_INGRESS_GENERIC_REJECT);
    });
  });

  it('rejects senders that are not mapped to a user', async () => {
    const workspaceStub = {
      getInfo: vi.fn().mockResolvedValue({ org_id: 'org-1', archived: false }),
    };
    const orgStub = {
      getInfo: vi.fn().mockResolvedValue({ billing_plan: 'pro', billing_status: 'active' }),
    };
    getWorkspaceStubMock.mockReturnValue(workspaceStub);
    getOrgStubMock.mockReturnValue(orgStub);

    const message = createMessage({
      from: 'stranger@example.com',
      to: 'swift-falcon-ridge@mail.camelai.com',
      subject: 'hello',
    });

    await handleWorkspaceEmailIngress(message, createMockEnv());

    expect(message.setReject).toHaveBeenCalledWith(EMAIL_INGRESS_GENERIC_REJECT);
    expect(message.reply).not.toHaveBeenCalled();
  });

  it('marks email dedupe complete after enqueueing without sending an automatic reply', async () => {
    const workspaceStub = {
      getInfo: vi.fn().mockResolvedValue({ org_id: 'org-1', archived: false }),
      getMemberAccess: vi.fn().mockResolvedValue({ access_level: 'full' }),
      getModelPickerConfig: vi.fn().mockResolvedValue({
        use_org_defaults: true,
        use_platform_defaults: true,
        models: [],
        default_model: null,
      }),
    };
    const orgStub = {
      getInfo: vi.fn().mockResolvedValue({ billing_plan: 'pro', billing_status: 'active' }),
      isMember: vi.fn().mockResolvedValue(true),
      getWorkspaceAccess: vi.fn().mockResolvedValue('full'),
      getThread: vi.fn().mockResolvedValue(null),
      getLlmProviderConfig: vi.fn().mockResolvedValue(null),
      getModelPickerConfig: vi.fn().mockResolvedValue({
        use_platform_defaults: true,
        models: [],
        default_model: null,
      }),
      createThread: vi.fn().mockResolvedValue({ id: 'thread-1', title: 'Need help' }),
      getWorkspaceBySlug: vi.fn().mockResolvedValue({ id: 'workspace-1', name: 'My Workspace', created_at: 0, archived: 0 }),
    };
    const userStub = {
      getProfile: vi.fn().mockResolvedValue({ name: 'Agent User' }),
    };

    getWorkspaceStubMock.mockReturnValue(workspaceStub);
    getOrgStubMock.mockReturnValue(orgStub);
    getUserStubMock.mockReturnValue(userStub);

    const env = createMockEnv();
    env.EMAIL_TO_USER.get.mockResolvedValue('user-1');

    const message = createMessage({
      from: 'user@example.com',
      to: 'swift-falcon-ridge@mail.camelai.com',
      subject: 'Need help',
      rawBody: 'Please reply',
    });
    await expect(handleWorkspaceEmailIngress(message, env)).resolves.toBeUndefined();

    expect(startInitialUserMessageMock).toHaveBeenCalledTimes(1);
    expect(message.reply).not.toHaveBeenCalled();
    expect(env.APP_KV.put).toHaveBeenCalledWith(
      expect.stringMatching(/^channel_event:email:/),
      'done',
      expect.objectContaining({ expirationTtl: 600 })
    );
  });

  it.each([false, true])('consumes a daily-limit refusal without MTA retry (reply fails: %s)', async (replyFails) => {
    // A renamed workspace must send from its canonical handle, not the old
    // recipient address that routed this inbound delivery.
    const { getWorkspaceRecord } = mockDailyLimitRefusal({ email_handle: 'brave-eagle-river' });
    const send = vi.fn(async () => {
      if (replyFails) throw new Error('Email unavailable');
      return { messageId: 'notice@example.com' };
    });
    const env = createMockEnv({ EMAIL: { send }, WORKER_BASE_URL: 'https://staging.camelai.dev' });
    env.EMAIL_TO_USER.get.mockResolvedValue('user-1');
    const incoming = () => createMessage({ from: 'user@example.com', to: 'swift-falcon-ridge@mail.camelai.com', subject: 'Need help' });
    await expect(handleWorkspaceEmailIngress(incoming(), env)).resolves.toBeUndefined();
    await expect(handleWorkspaceEmailIngress(incoming(), env)).resolves.toBeUndefined();
    expect(startInitialUserMessageMock).toHaveBeenCalledOnce();
    expect(getWorkspaceRecord).toHaveBeenCalledExactlyOnceWith('workspace-1');
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      from: 'Camel <brave-eagle-river@mail.camelai.com>',
      to: 'user@example.com',
      text: 'Daily limit reached.\n\nhttps://staging.camelai.dev/settings/organization/billing',
    }));
  });

  it.each([null, {}, { email_handle: '  ' }])('acknowledges the refusal without a notice when the workspace sender cannot resolve (%j)', async (workspaceRecord) => {
    mockDailyLimitRefusal(workspaceRecord);
    const send = vi.fn();
    const env = createMockEnv({ EMAIL: { send }, EMAIL_FROM_ADDRESS: 'no-reply@example.com' });
    env.EMAIL_TO_USER.get.mockResolvedValue('user-1');
    const incoming = () => createMessage({ from: 'user@example.com', to: 'swift-falcon-ridge@mail.camelai.com', subject: 'Need help' });
    const first = incoming();
    await expect(handleWorkspaceEmailIngress(first, env)).resolves.toBeUndefined();
    await expect(handleWorkspaceEmailIngress(incoming(), env)).resolves.toBeUndefined();
    expect(startInitialUserMessageMock).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(first.setReject).not.toHaveBeenCalled();
    expect(env.APP_KV.put).toHaveBeenCalledWith(
      expect.stringMatching(/^channel_event:email:/),
      'done',
      expect.objectContaining({ expirationTtl: 600 }),
    );
  });

  it('acknowledges the refusal when the workspace sender lookup fails', async () => {
    const { getWorkspaceRecord } = mockDailyLimitRefusal(null);
    getWorkspaceRecord.mockRejectedValue(new Error('Workspace lookup unavailable'));
    const send = vi.fn();
    const env = createMockEnv({ EMAIL: { send } });
    env.EMAIL_TO_USER.get.mockResolvedValue('user-1');
    const incoming = () => createMessage({ from: 'user@example.com', to: 'swift-falcon-ridge@mail.camelai.com', subject: 'Need help' });
    await expect(handleWorkspaceEmailIngress(incoming(), env)).resolves.toBeUndefined();
    await expect(handleWorkspaceEmailIngress(incoming(), env)).resolves.toBeUndefined();
    expect(startInitialUserMessageMock).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps inbound email deduped when post-enqueue metadata persistence fails', async () => {
    const workspaceStub = {
      getInfo: vi.fn().mockResolvedValue({ org_id: 'org-1', archived: false }),
      getMemberAccess: vi.fn().mockResolvedValue({ access_level: 'full' }),
      getModelPickerConfig: vi.fn().mockResolvedValue({
        use_org_defaults: true,
        use_platform_defaults: true,
        models: [],
        default_model: null,
      }),
    };
    const orgStub = {
      getInfo: vi.fn().mockResolvedValue({ billing_plan: 'pro', billing_status: 'active' }),
      isMember: vi.fn().mockResolvedValue(true),
      getWorkspaceAccess: vi.fn().mockResolvedValue('full'),
      getThread: vi.fn().mockResolvedValue(null),
      getLlmProviderConfig: vi.fn().mockResolvedValue(null),
      getModelPickerConfig: vi.fn().mockResolvedValue({
        use_platform_defaults: true,
        models: [],
        default_model: null,
      }),
      createThread: vi.fn().mockResolvedValue({ id: 'thread-1', title: 'Need help' }),
      getWorkspaceBySlug: vi.fn().mockResolvedValue({ id: 'workspace-1', name: 'My Workspace', created_at: 0, archived: 0 }),
    };
    const userStub = {
      getProfile: vi.fn().mockResolvedValue({ name: 'Agent User' }),
    };

    getWorkspaceStubMock.mockReturnValue(workspaceStub);
    getOrgStubMock.mockReturnValue(orgStub);
    getUserStubMock.mockReturnValue(userStub);

    const env = createMockEnv();
    env.EMAIL_TO_USER.get.mockResolvedValue('user-1');
    const originalPut = env.APP_KV.put;
    env.APP_KV.put = vi.fn(async (key: string, value: string, options?: unknown) => {
      if (key.startsWith('email_reply_ref:') || key.startsWith('email_thread_refs:')) {
        throw new Error('KV unavailable');
      }
      return originalPut(key, value, options);
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const message = createMessage({
        from: 'user@example.com',
        to: 'swift-falcon-ridge@mail.camelai.com',
        subject: 'Need help',
        rawBody: 'Please reply',
      });

      await expect(handleWorkspaceEmailIngress(message, env)).resolves.toBeUndefined();

      expect(startInitialUserMessageMock).toHaveBeenCalledTimes(1);
      expect(env.APP_KV.put).toHaveBeenCalledWith(
        expect.stringMatching(/^channel_event:email:/),
        'done',
        expect.objectContaining({ expirationTtl: 600 }),
      );
      expect(consoleError).toHaveBeenCalledWith(
        '[email-ingress] failed to persist email thread metadata',
        expect.objectContaining({
          workspaceId: 'workspace-1',
          threadId: 'thread-1',
          messageId: 'msg-1@example.com',
          error: 'KV unavailable',
        }),
      );
    } finally {
      consoleError.mockRestore();
    }
  });
});
