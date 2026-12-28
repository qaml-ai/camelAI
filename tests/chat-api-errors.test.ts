import { describe, expect, it } from 'vitest';
import {
  CREDIT_SEND_BLOCKED_MESSAGE,
  getChatApiErrorPresentation,
  isChatBillingOrCreditError,
  parseChatApiError,
} from '@/lib/chat-api-errors';
import { isRuntimeFundingError, RUNTIME_FUNDING_USER_MESSAGE } from '@/lib/runtime-funding-errors';

const ANTHROPIC_2B_RATE_LIMIT =
  '429 {"error":{"type":"rate_limit_error","message":"Type 2b rate limited. Please try again later."}}';

describe('chat API error classification', () => {
  it('surfaces the provider message for a rate limit instead of synthesizing advice', () => {
    for (const context of [
      { billingSource: 'byok' as const, llmProvider: 'anthropic' as const },
      { billingSource: 'hosted' as const, llmProvider: 'anthropic' as const },
    ]) {
      const presentation = getChatApiErrorPresentation(ANTHROPIC_2B_RATE_LIMIT, context);

      expect(presentation.kind).toBe('generic');
      expect(presentation.message).toBe('Type 2b rate limited. Please try again later.');
      expect(presentation.message).not.toContain('60 seconds');
    }
  });


  it('preserves non-rate-limit generic errors', () => {
    const presentation = getChatApiErrorPresentation(
      'Error: Failed to send message',
    );

    expect(presentation).toEqual({
      kind: 'generic',
      message: 'Failed to send message',
    });
  });

  it.each([
    'OpenAI token refresh returned 401.',
    'Your OpenAI connection has expired or was revoked. Reconnect it in Settings → AI Provider.',
  ])('links OpenAI refresh failures to the reconnect settings', (error) => {
    expect(getChatApiErrorPresentation(error)).toEqual({
      kind: 'provider_auth_action',
      title: 'Reconnect your OpenAI account',
      message:
        'OpenAI rejected the saved ChatGPT/Codex login. Reconnect it in AI Provider settings, or ask an organization admin to reconnect it.',
      actionHref:
        '/settings/organization/ai-provider#openai-subscription',
      actionLabel: 'Reconnect OpenAI',
    });
  });

  it('extracts simple JSON error strings', () => {
    const presentation = getChatApiErrorPresentation(
      '{"error":"Usage limit exceeded. Add credits."}',
    );

    expect(presentation).toEqual({
      kind: 'billing_action',
      title: 'Billing needs attention',
      message: 'Usage limit exceeded. Add credits.',
      actionHref: '/settings/organization/usage?action=topup',
      actionLabel: 'Top up credits',
    });
  });

  it('does not show a camelAI top-up action for BYOK provider billing errors', () => {
    const presentation = getChatApiErrorPresentation(
      '{"error":"Usage limit exceeded. Add credits."}',
      {
        billingSource: 'byok',
        llmProvider: 'openai',
      },
    );

    expect(presentation).toEqual({
      kind: 'generic',
      title: 'Provider billing needs attention',
      message: 'Usage limit exceeded. Add credits.',
    });
  });

  it.each([
    ['fable-5.1', "data retention mode 'default' is not available for this model"],
    ['opus-5.6', "data retention mode 'none' is not supported for this model"],
    ['fable-5.2', 'This model requires aws_review'],
  ] as const)('keeps the retention policy intact for Bedrock %s', (threadModel, message) => {
    const presentation = getChatApiErrorPresentation(
      `400 ${JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } })}`,
      { billingSource: 'byok', llmProvider: 'bedrock', threadModel },
    );
    expect(presentation).toEqual({
      kind: 'generic',
      title: 'This model is unavailable under your Bedrock retention policy',
      message: expect.stringContaining('use Opus 5.5'),
      actionHref:
        'https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html',
      actionLabel: 'Open AWS data retention docs',
    });
  });

  it.each([
    'Tenant credit balance is exhausted',
    '402 {"error":{"code":"insufficient_credits","message":"Tenant credit balance is exhausted"}}',
    // camelRun's refusal of camelAI's own tenant on 2026-12-01, shown verbatim to users for two hours.
    'Monthly spending cap of $5 reached.',
    '{"error":{"code":"monthly_cap_exceeded","message":"Monthly spending cap of $5 reached."}}',
    'Tenant balance is exhausted. Add credits or configure a BYOK provider key.',
    'Tenant balance and infra credit are exhausted. Runs on your own provider key still pay for agent time and VM compute: top up credits.',
    'Insufficient platform credit or monthly headroom for this tool',
    RUNTIME_FUNDING_USER_MESSAGE,
  ])('shows a camelAI problem, not the user\'s billing, for camelRun tenant funding: %s', (error) => {
    for (const billingSource of ['hosted', 'byok'] as const) {
      const presentation = getChatApiErrorPresentation(error, { billingSource });

      expect(presentation).toEqual({
        kind: 'generic',
        title: 'camelAI is having a temporary problem',
        message: RUNTIME_FUNDING_USER_MESSAGE,
      });
    }
    expect(isChatBillingOrCreditError(error)).toBe(false);
  });

  it('keeps the user\'s own spend limit and run limits distinct from camelRun tenant funding', () => {
    expect(isRuntimeFundingError('spend_limit_exceeded', 'Run spend limit exceeded ($0.50 >= $0.50)')).toBe(false);
    expect(isRuntimeFundingError('run_spend_limit_exceeded', 'Run spend limit exceeded')).toBe(false);
    expect(isRuntimeFundingError(null, 'The run reached its spend limit')).toBe(false);
    expect(isRuntimeFundingError('monthly_cap_exceeded', 'anything')).toBe(true);
    expect(getChatApiErrorPresentation('The run reached its spend limit', { billingSource: 'hosted' }).kind).toBe('billing_action');
  });

  it('classifies hosted credit exhaustion with a top-up action', () => {
    const raw =
      'Hosted model credits are used up. You have used 0.00 credits of 0.00 credits.';
    const presentation = getChatApiErrorPresentation(raw);

    expect(isChatBillingOrCreditError(raw)).toBe(true);
    expect(presentation).toEqual({
      kind: 'billing_action',
      title: "You're out of hosted credits",
      message: CREDIT_SEND_BLOCKED_MESSAGE,
      actionHref: '/settings/organization/usage?action=topup',
      actionLabel: 'Top up credits',
    });
  });

  it('parses status and provider details from embedded JSON', () => {
    const details = parseChatApiError(
      'API Error: 429 {"error":{"type":"rate_limit_error","message":"wait"}}',
    );

    expect(details.status).toBe(429);
    expect(details.providerErrorType).toBe('rate_limit_error');
    expect(details.providerMessage).toBe('wait');
  });
});
