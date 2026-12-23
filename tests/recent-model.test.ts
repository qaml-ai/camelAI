import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRecentModel, setRecentModel } from '@/lib/recent-model';

describe('recent model localStorage helpers', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns null for empty or invalid storage values', () => {
    const scope = { orgId: 'org-a', workspaceId: 'ws-a' };
    expect(getRecentModel(scope)).toBeNull();

    window.localStorage.setItem('camelai.recentModel.org-a.ws-a', 'nope');
    expect(getRecentModel(scope)).toBeNull();
  });

  it('round-trips a valid model by org and workspace scope', () => {
    const scope = { orgId: 'org-a', workspaceId: 'ws-a' };
    setRecentModel(scope, 'opus-5.5');

    expect(getRecentModel(scope)).toBe('opus-5.5');
    expect(getRecentModel({ orgId: 'org-a', workspaceId: 'ws-b' })).toBeNull();
    expect(getRecentModel({ orgId: 'org-b', workspaceId: 'ws-a' })).toBeNull();
  });

  it('round-trips Bedrock-only models with provider context', () => {
    const scope = { orgId: 'org-a', workspaceId: 'ws-a' };
    setRecentModel(scope, 'gpt-5.6-terra-bedrock');

    expect(getRecentModel(scope)).toBeNull();
    expect(getRecentModel(scope, { orgProvider: 'bedrock' })).toBe(
      'gpt-5.6-terra-bedrock',
    );
  });

  it('is safe without a browser window', () => {
    vi.stubGlobal('window', undefined);

    expect(getRecentModel({ orgId: 'org-a', workspaceId: 'ws-a' })).toBeNull();
    expect(() =>
      setRecentModel({ orgId: 'org-a', workspaceId: 'ws-a' }, 'opus-5.5'),
    ).not.toThrow();
  });

  it('is safe when localStorage methods throw', () => {
    const storagePrototype = Object.getPrototypeOf(window.localStorage) as Storage;
    const getItemSpy = vi
      .spyOn(storagePrototype, 'getItem')
      .mockImplementation(() => {
        throw new Error('blocked');
      });
    const setItemSpy = vi
      .spyOn(storagePrototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('blocked');
      });

    expect(getRecentModel({ orgId: 'org-a', workspaceId: 'ws-a' })).toBeNull();
    expect(() =>
      setRecentModel({ orgId: 'org-a', workspaceId: 'ws-a' }, 'opus-5.5'),
    ).not.toThrow();

    getItemSpy.mockRestore();
    setItemSpy.mockRestore();
  });

  it('remaps retired recent models to their replacements', () => {
    const scope = { orgId: 'org-a', workspaceId: 'ws-a' };
    window.localStorage.setItem('camelai.recentModel.org-a.ws-a', 'gemini-2.5-flash');
    expect(getRecentModel(scope)).toBe('gemini-3.8-flash');

    window.localStorage.setItem('camelai.recentModel.org-a.ws-a', 'gpt-4o-mini');
    expect(getRecentModel(scope)).toBe('gpt-6-luna');

    window.localStorage.setItem('camelai.recentModel.org-a.ws-a', 'opus');
    expect(getRecentModel(scope)).toBe('opus-5.5');

    window.localStorage.setItem('camelai.recentModel.org-a.ws-a', 'opus-4.7');
    expect(getRecentModel(scope)).toBe('opus-5.5');

    window.localStorage.setItem('camelai.recentModel.org-a.ws-a', 'opus-4.8');
    expect(getRecentModel(scope)).toBe('opus-5.5');

    window.localStorage.setItem('camelai.recentModel.org-a.ws-a', 'opus-5');
    expect(getRecentModel(scope)).toBe('opus-5.5');

    window.localStorage.setItem('camelai.recentModel.org-a.ws-a', 'gpt-5.6-terra');
    expect(getRecentModel(scope)).toBe('gpt-6.1-sol');

    window.localStorage.setItem('camelai.recentModel.org-a.ws-a', 'kimi-k2.7-code');
    expect(getRecentModel(scope)).toBe('kimi-k3');
  });
});
