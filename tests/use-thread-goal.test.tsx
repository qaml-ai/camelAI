import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { useThreadGoal } from '@/hooks/use-thread-goal';
import type { ThreadGoal } from '@/lib/thread-goal';
import { RUNTIME_REQUEST_ID } from '@/lib/agent-runtime-shared';

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

const goal: ThreadGoal = {
  epoch: 1,
  id: 'g', threadId: 'thread/1', objective: 'Fix the tests', status: 'active', reason: null, detail: null,
  summary: null, startedBy: 'u', iterations: 0, maxIterations: 20, createdAt: 1, updatedAt: 1, completedAt: null,
};
const options: Parameters<typeof useThreadGoal>[0] = {
  threadId: goal.threadId, workspaceId: 'workspace 1', initialGoal: goal,
  running: false, transcriptKey: '0:', enabled: true,
};
const fetchGoal = vi.fn<typeof fetch>();
const url = '/api/threads/thread%2F1/goal?workspaceId=workspace%201';
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  fetchGoal.mockReset().mockImplementation(async () => Response.json({ goal }));
  vi.stubGlobal('fetch', fetchGoal);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useThreadGoal', () => {
  it('starts with the seed and debounces mount, both running edges, and transcript changes', async () => {
    const { result, rerender } = renderHook(useThreadGoal, { initialProps: options });
    expect(result.current.goal).toEqual(goal);
    await tick(299);
    expect(fetchGoal).not.toHaveBeenCalled();
    await tick(1);
    expect(fetchGoal).toHaveBeenCalledExactlyOnceWith(url, { credentials: 'same-origin' });
    rerender({ ...options, running: true });
    await tick(300);
    expect(fetchGoal).toHaveBeenCalledTimes(2);
    rerender(options);
    await tick(300);
    expect(fetchGoal).toHaveBeenCalledTimes(3);
    rerender({ ...options, transcriptKey: '1:' });
    await tick(200);
    rerender({ ...options, transcriptKey: '1:q1' });
    await tick(299);
    expect(fetchGoal).toHaveBeenCalledTimes(3);
    await tick(1);
    expect(fetchGoal).toHaveBeenCalledTimes(4);
  });

  it('refetches on visibility and keeps the last goal after a failed GET', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(useThreadGoal, { initialProps: options });
    fetchGoal.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(fetchGoal).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(result.current.goal).toEqual(goal);
  });

  it('S4: polls active goals every 30 seconds only in a visible tab', async () => {
    const { result } = renderHook(useThreadGoal, { initialProps: { ...options, running: true } });
    fetchGoal.mockImplementation(async () => Response.json({ goal, possiblyStalled: true }));
    await tick(29_999);
    expect(fetchGoal).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(fetchGoal).toHaveBeenCalledTimes(2);
    expect(result.current.possiblyStalled).toBe(true);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await tick(90_000);
    expect(fetchGoal).toHaveBeenCalledTimes(2);
    visibility.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    fetchGoal.mockResolvedValueOnce(Response.json({ goal: { ...goal, status: 'paused' } }));
    await tick(30_000);
    expect(fetchGoal).toHaveBeenCalledTimes(4);
    await tick(60_000);
    expect(fetchGoal).toHaveBeenCalledTimes(4);
  });

  it.each(['sentGoal', 'hasGoalMessage'] as const)('S3: no requests until a goal is known through %s', async signal => {
    const initialProps: typeof options = { ...options, initialGoal: null };
    const { result, rerender } = renderHook(useThreadGoal, { initialProps });
    await tick(90_000);
    rerender({ ...initialProps, running: true, transcriptKey: '1:' });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await result.current.refresh(); });
    await tick(300);
    expect(fetchGoal).not.toHaveBeenCalled();
    rerender({ ...initialProps, [signal]: true });
    await tick(300);
    expect(fetchGoal).toHaveBeenCalledOnce();
  });

  it('pauses optimistically and restores the goal when the POST fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(useThreadGoal, { initialProps: options });
    const post = Promise.withResolvers<Response>();
    fetchGoal.mockReturnValueOnce(post.promise);
    act(() => { void result.current.act('pause'); });
    expect(result.current.goal).toEqual({ ...goal, status: 'paused', reason: 'user' });
    expect(result.current.pendingAction).toBe('pause');
    expect(fetchGoal).toHaveBeenCalledWith(url, expect.objectContaining({
      method: 'POST', credentials: 'same-origin', body: JSON.stringify({ action: 'pause', goalId: goal.id, epoch: goal.epoch }),
    }));
    await act(async () => post.resolve(new Response(null, { status: 500 })));
    expect(result.current.goal).toEqual(goal);
    expect(result.current.pendingAction).toBeNull();
    expect(toast.error).toHaveBeenCalledWith('Couldn’t update the goal. Try again.');
  });

  it('applies the goal and shows the server error for a refused resume', async () => {
    const paused = { ...goal, status: 'paused', reason: 'user' } as const;
    const refused = { ...paused, reason: 'refused', detail: 'Limit reached' };
    const { result } = renderHook(useThreadGoal, { initialProps: { ...options, initialGoal: paused } });
    fetchGoal.mockResolvedValueOnce(Response.json({ goal: refused, turn: { status: 'busy', error: 'Limit reached' } }));
    await act(() => result.current.act('resume'));
    const body = JSON.parse(String(fetchGoal.mock.calls[0]?.[1]?.body));
    expect(body).toEqual({ action: 'resume', goalId: goal.id, epoch: goal.epoch, clientMessageId: expect.stringMatching(/^goal-resume-[a-z0-9]{12}$/) });
    expect(body.clientMessageId).toMatch(RUNTIME_REQUEST_ID);
    expect(result.current.goal).toEqual(refused);
    expect(toast.error).toHaveBeenCalledWith('Limit reached');
  });

  it('F10: Resume reuses its request ID until acceptance or a visible epoch change', async () => {
    const paused = { ...goal, status: 'paused', reason: 'user' } as const;
    const { result } = renderHook(useThreadGoal, { initialProps: { ...options, initialGoal: paused } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchGoal.mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce(Response.json({ goal: paused, turn: { status: 'accepted' } }))
      .mockResolvedValueOnce(Response.json({ goal: { ...paused, epoch: 2 } }, { status: 409 }));
    for (let click = 0; click < 4; click++) await act(() => result.current.act('resume'));
    const bodies = fetchGoal.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies[1].clientMessageId).toBe(bodies[0].clientMessageId);
    expect(bodies[2].clientMessageId).not.toBe(bodies[1].clientMessageId);
    expect(bodies[3].clientMessageId).not.toBe(bodies[2].clientMessageId);
    expect(bodies[3].epoch).toBe(2);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('dismisses a completion optimistically using the end action', async () => {
    const completed = { ...goal, status: 'completed' } as const;
    const { result } = renderHook(useThreadGoal, { initialProps: { ...options, initialGoal: completed } });
    const post = Promise.withResolvers<Response>();
    fetchGoal.mockReturnValueOnce(post.promise);
    act(() => { void result.current.dismiss(); });
    expect(result.current.goal).toBeNull();
    expect(result.current.pendingAction).toBe('dismiss');
    expect(fetchGoal.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ action: 'end', goalId: goal.id, epoch: goal.epoch }));
    await act(async () => post.resolve(Response.json({ goal: null })));
    expect(result.current.pendingAction).toBeNull();
    expect(result.current.goal).toBeNull();
  });

  it('ignores late reads after a newer request and after switching threads', async () => {
    const { result, rerender } = renderHook(useThreadGoal, { initialProps: options });
    const slow = Promise.withResolvers<Response>();
    fetchGoal.mockReturnValueOnce(slow.promise);
    act(() => { void result.current.refresh(); });
    const paused = { ...goal, status: 'paused', reason: 'user' };
    fetchGoal.mockResolvedValueOnce(Response.json({ goal: paused }));
    await act(() => result.current.act('pause'));
    await act(async () => slow.resolve(Response.json({ goal })));
    expect(result.current.goal).toEqual(paused);

    const late = Promise.withResolvers<Response>();
    fetchGoal.mockReturnValueOnce(late.promise);
    act(() => { void result.current.refresh(); });
    rerender({ ...options, threadId: 't2', initialGoal: undefined });
    expect(result.current.goal).toBeNull();
    await act(async () => late.resolve(Response.json({ goal })));
    expect(result.current.goal).toBeNull();
  });

  it('coalesces reads requested during a POST and hides the goal while disabled', async () => {
    const { result, rerender } = renderHook(useThreadGoal, { initialProps: options });
    const post = Promise.withResolvers<Response>();
    fetchGoal.mockReturnValueOnce(post.promise);
    act(() => { void result.current.act('pause'); });
    await tick(300);
    await act(() => result.current.refresh());
    expect(fetchGoal).toHaveBeenCalledTimes(1);
    const paused = { ...goal, status: 'paused', reason: 'user' };
    const completed = { ...goal, status: 'completed', summary: 'All done' };
    fetchGoal.mockResolvedValueOnce(Response.json({ goal: completed }));
    await act(async () => post.resolve(Response.json({ goal: paused })));
    expect(result.current.goal).toEqual(completed);
    expect(fetchGoal).toHaveBeenCalledTimes(2);
    rerender({ ...options, enabled: false });
    await tick(8_000);
    expect(fetchGoal).toHaveBeenCalledTimes(2);
    expect(result.current.goal).toBeNull();
  });
});
