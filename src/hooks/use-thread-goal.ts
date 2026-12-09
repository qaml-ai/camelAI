import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { ThreadGoal, ThreadGoalAction } from '@/lib/thread-goal';

interface ThreadGoalOptions {
  threadId: string | null;
  workspaceId: string | null;
  initialGoal: ThreadGoal | null | undefined;
  running: boolean;
  transcriptKey: string;
  enabled: boolean;
}

type PendingAction = ThreadGoalAction | 'dismiss' | null;

interface ThreadGoalControls {
  goal: ThreadGoal | null;
  pendingAction: PendingAction;
  act(action: ThreadGoalAction): Promise<void>;
  dismiss(): Promise<void>;
  refresh(): Promise<void>;
}

interface GoalResponse {
  goal: ThreadGoal | null;
  turn?: { status: 'accepted' } | { status: 'busy' | 'error'; error: string };
}

async function readGoalResponse(response: Response): Promise<GoalResponse> {
  if (!response.ok) throw new Error(`Goal request failed (HTTP ${response.status})`);
  return response.json();
}

function resumeRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return 'goal-resume-' + Array.from(bytes, (byte) => (byte % 36).toString(36)).join('');
}

export function useThreadGoal({ threadId, workspaceId, initialGoal, running, transcriptKey, enabled }: ThreadGoalOptions): ThreadGoalControls {
  const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
  const endpoint = threadId ? `/api/threads/${encodeURIComponent(threadId)}/goal${query}` : null;
  const url = enabled ? endpoint : null;
  const [goal, setGoal] = useState(initialGoal ?? null);
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [source, setSource] = useState(endpoint);
  if (source !== endpoint) {
    setSource(endpoint);
    setGoal(initialGoal ?? null);
    setPendingAction(null);
  }

  const sequence = useRef(0);
  const resumeIntent = useRef<string | null>(null);
  useLayoutEffect(() => { resumeIntent.current = null; }, [endpoint, goal?.id, goal?.epoch]);
  const posting = useRef(false);
  const refreshAfterPost = useRef(false);
  const currentUrl = useRef(url);
  useLayoutEffect(() => {
    currentUrl.current = url;
    return () => { currentUrl.current = null; };
  }, [url]);

  useLayoutEffect(() => () => {
    sequence.current++;
    posting.current = false;
    refreshAfterPost.current = false;
  }, [endpoint]);

  const refresh = useCallback(async () => {
    if (!url || url !== currentUrl.current) return;
    // A refresh requested during a write must read the result of that write.
    if (posting.current) {
      refreshAfterPost.current = true;
      return;
    }
    const request = ++sequence.current;
    try {
      const result = await readGoalResponse(await fetch(url, { credentials: 'same-origin' }));
      if (request === sequence.current) setGoal(result.goal);
    } catch (error) {
      if (request === sequence.current) console.warn('Couldn’t fetch the thread goal.', error);
    }
  }, [url]);

  useEffect(() => {
    if (!url) return;
    const timer = window.setTimeout(() => void refresh(), 300);
    return () => window.clearTimeout(timer);
  }, [url, refresh, running, transcriptKey]);

  useEffect(() => {
    if (!url) return;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [url, refresh]);

  const idleGoalId = !running && goal?.status === 'active' ? goal.id : null;
  useEffect(() => {
    if (!url || !idleGoalId) return;
    let polls = 0;
    let slowPollDeadline = 0;
    let timer: number;
    const poll = () => {
      if (polls < 15) {
        void refresh();
        if (++polls === 15) slowPollDeadline = Date.now() + 600_000;
      } else {
        if (Date.now() > slowPollDeadline) return;
        if (document.visibilityState === 'visible') void refresh();
      }
      timer = window.setTimeout(poll, polls < 15 ? 4_000 : 30_000);
    };
    timer = window.setTimeout(poll, 4_000);
    return () => window.clearTimeout(timer);
  }, [url, refresh, idleGoalId]);

  const update = useCallback(async (action: Exclude<PendingAction, null>) => {
    if (!url || url !== currentUrl.current || !goal || posting.current) return;
    if (action === 'dismiss' && goal.status !== 'completed') return;
    const request = ++sequence.current;
    posting.current = true;
    setPendingAction(action);
    if (action === 'pause') setGoal({ ...goal, status: 'paused', reason: 'user' });
    if (action === 'end' || action === 'dismiss') setGoal(null);
    try {
      if (action === 'resume' && !resumeIntent.current) {
        resumeIntent.current = resumeRequestId();
      }
      const body = { action: action === 'dismiss' ? 'end' : action, goalId: goal.id, epoch: goal.epoch,
        ...(action === 'resume' && { clientMessageId: resumeIntent.current }) };
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result: GoalResponse = response.status === 409 ? await response.json() : await readGoalResponse(response);
      if (request !== sequence.current) return;
      setGoal(result.goal);
      if (response.status === 409) return;
      if (action === 'resume' && result.turn) {
        if (result.turn.status === 'accepted') resumeIntent.current = null;
        else toast.error(result.turn.error);
      }
    } catch (error) {
      if (request !== sequence.current) return;
      console.warn('Couldn’t update the thread goal.', error);
      setGoal(goal);
      toast.error('Couldn’t update the goal. Try again.');
    } finally {
      if (request === sequence.current) {
        posting.current = false;
        setPendingAction(null);
        if (refreshAfterPost.current) {
          refreshAfterPost.current = false;
          void refresh();
        }
      }
    }
  }, [url, goal, refresh]);

  return {
    goal,
    pendingAction,
    act: update,
    dismiss: () => update('dismiss'),
    refresh,
  };
}
