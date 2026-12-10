import { useRef, useState } from 'react';
import { Link, useFetcher, useRevalidator } from 'react-router';
import { toast } from 'sonner';
import { useSettledFetcherResult } from '@/hooks/use-settled-fetcher-result';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import {
  shouldShowWorkspaceGuidanceCounter,
  workspaceInstructionsError,
  WORKSPACE_INSTRUCTIONS_MAX_CHARS,
  type WorkspaceGuidanceResult,
  type WorkspaceInstructions,
} from '@/lib/workspace-skills';

export function instructionsFormState(draft: string, saved: string) {
  const error = workspaceInstructionsError(draft);
  return { length: draft.length, dirty: draft !== saved, over: Boolean(error), error };
}

type SaveResult = WorkspaceGuidanceResult<WorkspaceInstructions> | { error: string };

const SAVED_TOAST_ID = 'workspace-instructions-saved';

export function WorkspaceInstructionsForm({ workspaceId, canEdit, instructions, updatedByName }: {
  workspaceId: string;
  canEdit: boolean;
  instructions: WorkspaceInstructions;
  updatedByName: string | null;
}) {
  const fetcher = useFetcher<SaveResult>();
  const { revalidate } = useRevalidator();
  // Keep the revision that the draft was based on, including across action revalidation.
  const [edit, setEdit] = useState<{ baseline: WorkspaceInstructions; draft: string } | null>(null);
  const [failure, setFailure] = useState<{ message: string; canReload: boolean } | null>(null);
  const submittedDraft = useRef<string | null>(null);
  const baseline = edit?.baseline ?? instructions;
  const draft = edit?.draft ?? instructions.content;
  const { dirty, over, error, length } = instructionsFormState(draft, baseline.content);
  const saving = fetcher.state !== 'idle';

  useSettledFetcherResult(fetcher.state, fetcher.data, (result) => {
    if ('error' in result || !result.ok) {
      setFailure('error' in result
        ? { message: result.error, canReload: false }
        : { message: result.message, canReload: result.code === 'conflict' || result.code === 'workspace_changed' });
      return;
    }
    const saved = { baseline: result.value, draft: result.value.content };
    const submitted = submittedDraft.current;
    setEdit((current) => current && current.draft !== submitted
      ? { baseline: saved.baseline, draft: current.draft }
      : saved);
    setFailure(null);
    toast.success('Instructions saved', { id: SAVED_TOAST_ID, description: 'They apply from the next message in each chat.' });
    void revalidate().then(() => setEdit((current) => current === saved ? null : current));
  });

  function discard() {
    setEdit(null);
    setFailure(null);
  }

  async function reload() {
    await revalidate();
    discard();
  }

  return (
    <fetcher.Form method="post" onSubmit={() => { submittedDraft.current = draft; }} className="max-w-2xl space-y-3">
      <input type="hidden" name="intent" value="saveInstructions" />
      <input type="hidden" name="workspaceId" value={workspaceId} />
      <input type="hidden" name="expectedUpdatedAt" value={baseline.updatedAt ?? ''} />
      <Label htmlFor="workspace-instructions" className="sr-only">Workspace instructions</Label>
      <Textarea
        id="workspace-instructions" name="content" value={draft}
        onChange={(event) => {
          // A new edit makes "saved" stale.
          toast.dismiss(SAVED_TOAST_ID);
          setEdit({ baseline, draft: event.target.value });
        }}
        placeholder={"For example:\n- We're the finance team at Acme. Report amounts in EUR.\n- Start app names with fin-, like fin-budget-tracker.\n- Ask before emailing anyone outside acme.com."}
        readOnly={!canEdit}
        aria-describedby={canEdit ? 'workspace-instructions-help' : 'workspace-instructions-readonly'}
        aria-invalid={over}
        className="max-h-[60vh] min-h-[360px] resize-y overflow-y-auto leading-relaxed placeholder:text-muted-foreground/60"
      />
      {canEdit ? <div id="workspace-instructions-help" className="flex items-start justify-between gap-4 text-xs" aria-live="polite">
        <p className={error ? 'text-destructive' : 'text-muted-foreground'}>
          {error ?? (
            <>
              camelAI reads these in every message, so keep them short. For longer procedures,{' '}
              <Link to="/settings/workspace/skills" className="underline underline-offset-4 hover:text-foreground">create a skill</Link>.
            </>
          )}
        </p>
        {shouldShowWorkspaceGuidanceCounter(length, WORKSPACE_INSTRUCTIONS_MAX_CHARS) ? (
          <span className={cn('shrink-0 tabular-nums', over ? 'text-destructive' : 'text-muted-foreground')}>
            {length.toLocaleString('en-US')} / {WORKSPACE_INSTRUCTIONS_MAX_CHARS.toLocaleString('en-US')}
          </span>
        ) : null}
      </div> : null}
      {failure ? <p role="alert" className="text-sm text-destructive">{failure.message}{failure.canReload ? <> <Button type="button" variant="link" className="h-auto p-0 text-sm" onClick={reload}>Reload</Button></> : null}</p> : null}
      {canEdit ? (
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <Button type="submit" disabled={!dirty || over || saving}>{saving ? 'Saving…' : 'Save instructions'}</Button>
          {dirty && !saving ? <Button type="button" variant="ghost" onClick={discard}>Discard changes</Button> : null}
          {updatedByName && instructions.updatedAt !== null ? (
            <span className="ml-auto text-xs text-muted-foreground">
              Last edited by {updatedByName} on {new Date(instructions.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
            </span>
          ) : null}
        </div>
      ) : (
        <p id="workspace-instructions-readonly" className="text-xs text-muted-foreground">Only admins can edit these instructions.</p>
      )}
    </fetcher.Form>
  );
}
