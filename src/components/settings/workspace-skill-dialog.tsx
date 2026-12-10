import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useBlocker, useFetcher } from 'react-router';
import { Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useSettledFetcherResult } from '@/hooks/use-settled-fetcher-result';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import {
  normalizeWorkspaceSkillInput, shouldShowWorkspaceGuidanceCounter, toWorkspaceSkillNameInput, validateWorkspaceSkillInput,
  WORKSPACE_SKILL_BODY_MAX_CHARS, WORKSPACE_SKILL_DESCRIPTION_MAX_CHARS,
  type WorkspaceGuidanceResult, type WorkspaceSkill, type WorkspaceSkillField,
  type WorkspaceSkillFieldErrors, type WorkspaceSkillInput,
} from '@/lib/workspace-skills';

type SkillResult = ({ intent: string } & WorkspaceGuidanceResult<{ id: string }>) | { error: string };
type SkillWithEditor = WorkspaceSkill & { updatedByName: string | null };
const EMPTY_SKILL: WorkspaceSkillInput = { name: '', description: '', body: '' };

export function skillFormState(draft: WorkspaceSkillInput, baseline: WorkspaceSkillInput) {
  return {
    dirty: draft.name !== baseline.name || draft.description !== baseline.description || draft.body !== baseline.body,
    errors: validateWorkspaceSkillInput(normalizeWorkspaceSkillInput(draft)),
  };
}

function FieldFeedback({ field, error, counter, children }: {
  field: WorkspaceSkillField;
  error?: string;
  counter?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div id={`skill-${field}-help`} className="flex items-start justify-between gap-4 text-xs" aria-live="polite">
      <span className={error ? 'text-destructive' : 'text-muted-foreground'}>{error ?? children}</span>
      {counter}
    </div>
  );
}

function FieldCounter({ length, limit }: { length: number; limit: number }) {
  if (!shouldShowWorkspaceGuidanceCounter(length, limit)) return null;
  return (
    <span className={cn('shrink-0 tabular-nums', length > limit ? 'text-destructive' : 'text-muted-foreground')}>
      {length.toLocaleString('en-US')} / {limit.toLocaleString('en-US')}
    </span>
  );
}

export function WorkspaceSkillDialog({ workspaceId, open, mode, skill, summaryName, loading, missing, canEdit, onClose }: {
  workspaceId: string;
  open: boolean;
  mode: 'create' | 'edit';
  skill: SkillWithEditor | null;
  summaryName?: string;
  loading: boolean;
  missing: boolean;
  canEdit: boolean;
  onClose: () => void;
}) {
  const fetcher = useFetcher<SkillResult>();
  const saving = fetcher.state !== 'idle';
  const [edit, setEdit] = useState<{ original: SkillWithEditor | null; draft: WorkspaceSkillInput } | null>(null);
  const baseline = edit ? edit.original : skill;
  const draft = edit?.draft ?? skill ?? EMPTY_SKILL;
  const { dirty, errors } = skillFormState(draft, baseline ?? EMPTY_SKILL);
  const [touched, setTouched] = useState<Partial<Record<WorkspaceSkillField, boolean>>>({});
  const [attempted, setAttempted] = useState(false);
  const [serverErrors, setServerErrors] = useState<WorkspaceSkillFieldErrors>({});
  const [message, setMessage] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'delete' | 'discard' | null>(null);
  const confirmedBack = useRef(false);
  const blocker = useBlocker(({ historyAction, currentLocation, nextLocation }) =>
    historyAction === 'POP' && dirty && canEdit && !saving && !missing && (
      currentLocation.pathname !== nextLocation.pathname ||
      new URLSearchParams(currentLocation.search).get('skill') !== new URLSearchParams(nextLocation.search).get('skill')
    )
  );

  useSettledFetcherResult(fetcher.state, fetcher.data, (result) => {
    if ('error' in result) {
      setMessage(result.error);
    } else if (!result.ok) {
      const fields = result.code === 'invalid' ? result.fieldErrors : undefined;
      setServerErrors(fields ?? {});
      setMessage(fields && Object.keys(fields).length ? null : result.message);
    } else {
      if (result.intent === 'deleteSkill') {
        toast.success('Skill deleted');
      } else if (result.intent === 'createSkill') {
        toast.success('Skill created', { description: `Start a chat message with /${draft.name} to use it.` });
      } else {
        toast.success('Skill saved', { description: 'camelAI uses the new version from the next message.' });
      }
      onClose();
    }
  });

  function requestClose() {
    if (saving) return;
    if (dirty && canEdit && !missing) setConfirm('discard');
    else onClose();
  }

  function fieldProps(field: WorkspaceSkillField) {
    const error = fieldError(field);
    return {
      id: `skill-${field}`,
      name: field,
      readOnly: !canEdit || saving,
      value: draft[field],
      'aria-invalid': Boolean(error),
      'aria-describedby': `skill-${field}-help`,
      onBlur: () => setTouched((prev) => ({ ...prev, [field]: true })),
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        const value = event.target.value;
        setEdit({ original: baseline, draft: { ...draft, [field]: field === 'name' ? toWorkspaceSkillNameInput(value) : value } });
        setServerErrors((prev) => ({ ...prev, [field]: undefined }));
      },
    };
  }

  function fieldError(field: WorkspaceSkillField) {
    return serverErrors[field] ?? ((attempted || touched[field]) ? errors[field] : undefined);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    setAttempted(true);
    if (!canEdit || saving || loading || missing || Object.keys(errors).length || (mode === 'edit' && !dirty)) {
      event.preventDefault();
    } else {
      setMessage(null);
    }
  }

  const name = skill?.name ?? summaryName;
  const renaming = mode === 'edit' && baseline && draft.name !== baseline.name && !errors.name;
  let title = mode === 'create' ? 'New skill' : 'Edit skill';
  if (!canEdit) title = name ? `/${name}` : 'Skills';
  return (
    <>
      <Dialog open={open} onOpenChange={(next) => { if (!next) requestClose(); }}>
        <DialogContent className="flex max-h-[90vh] flex-col gap-0 p-0 sm:max-w-2xl">
          <DialogHeader className="border-b px-6 py-4 text-left">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>camelAI uses a skill when a request matches its description, or when a chat message starts with its name.</DialogDescription>
          </DialogHeader>
          <fetcher.Form method="post" id="workspace-skill-form" onSubmit={submit} className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
            {loading ? (
              <><Skeleton className="h-9" /><Skeleton className="h-9" /><Skeleton className="h-64" /></>
            ) : missing ? (
              <p className="text-sm text-muted-foreground">This skill was deleted.</p>
            ) : (
              <>
                <input type="hidden" name="intent" value={mode === 'create' ? 'createSkill' : 'updateSkill'} />
                <input type="hidden" name="workspaceId" value={workspaceId} />
                <input type="hidden" name="skillId" value={baseline?.id ?? ''} />
                <input type="hidden" name="expectedUpdatedAt" value={baseline?.updatedAt ?? ''} />
                {skill?.shadowed ? (
                  <Alert>
                    <AlertTitle>Not in use</AlertTitle>
                    <AlertDescription>camelAI now has a built-in skill called {skill.name}, so it uses that one instead. Rename this skill to use it again.</AlertDescription>
                  </Alert>
                ) : null}
                <div className="space-y-2">
                  <Label htmlFor="skill-name">Name</Label>
                  <InputGroup>
                    <InputGroupAddon><InputGroupText>/</InputGroupText></InputGroupAddon>
                    <InputGroupInput {...fieldProps('name')} placeholder="weekly-report" autoComplete="off" spellCheck={false} className="placeholder:text-muted-foreground/60" />
                  </InputGroup>
                  <FieldFeedback field="name" error={fieldError('name')}>
                    {renaming
                      ? `Renaming changes what people type: /${baseline.name} will stop working.`
                      : `Lowercase, with dashes instead of spaces. Start a chat message with /${draft.name || 'weekly-report'} to use it.`}
                  </FieldFeedback>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="skill-description">Description</Label>
                  <Input {...fieldProps('description')} placeholder="Use when someone asks for the Monday metrics report." className="placeholder:text-muted-foreground/60" />
                  <FieldFeedback field="description" error={fieldError('description')}
                    counter={<FieldCounter length={draft.description.length} limit={WORKSPACE_SKILL_DESCRIPTION_MAX_CHARS} />}>
                    One line that tells camelAI when to use this skill.
                  </FieldFeedback>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="skill-body">Instructions</Label>
                  <Textarea {...fieldProps('body')} className="max-h-[40vh] min-h-[260px] resize-y overflow-y-auto leading-relaxed placeholder:text-muted-foreground/60"
                    placeholder={"For example:\n1. Pull last week's revenue from the Stripe connection.\n2. Compare it with the week before and flag changes over 10%.\n3. Reply with a short summary and a table, newest week first."} />
                  <FieldFeedback field="body" error={fieldError('body')}
                    counter={<FieldCounter length={draft.body.length} limit={WORKSPACE_SKILL_BODY_MAX_CHARS} />}>
                    The steps camelAI should follow.
                  </FieldFeedback>
                </div>
                {skill?.updatedByName ? (
                  <p className="text-xs text-muted-foreground">Last edited by {skill.updatedByName} on {new Date(skill.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</p>
                ) : null}
                {message ? <p role="alert" className="text-sm text-destructive">{message}</p> : null}
              </>
            )}
          </fetcher.Form>
          <DialogFooter className="border-t px-6 py-4 sm:justify-between">
            <div>
              {mode === 'edit' && canEdit && !missing ? (
                <Button type="button" variant="ghost" disabled={saving || loading} className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => setConfirm('delete')}><Trash2 /> Delete</Button>
              ) : !canEdit && !missing && !loading ? (
                <p className="text-xs text-muted-foreground">Only admins can edit skills.</p>
              ) : null}
            </div>
            <div className="flex gap-2">
              <Button type="button" variant="outline" disabled={loading || saving} onClick={requestClose}>{missing || !canEdit ? 'Close' : 'Cancel'}</Button>
              {canEdit && !missing ? (
                <Button type="submit" form="workspace-skill-form" disabled={loading || saving || (mode === 'edit' && !dirty)}>
                  {saving ? 'Saving…' : mode === 'create' ? 'Create skill' : 'Save changes'}
                </Button>
              ) : null}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={confirm === 'delete'} onOpenChange={(next) => { if (!next) setConfirm(null); }}
        title={`Delete /${skill?.name}?`}
        description="camelAI will stop using this skill in every chat in this workspace. This can't be undone."
        confirmLabel="Delete skill" variant="destructive"
        onConfirm={() => {
          if (skill) void fetcher.submit({ intent: 'deleteSkill', workspaceId, skillId: skill.id }, { method: 'post' });
        }}
      />
      <ConfirmDialog open={confirm === 'discard' || blocker.state === 'blocked'} onOpenChange={(next) => {
        if (!next) {
          setConfirm(null);
          if (blocker.state === 'blocked' && !confirmedBack.current) blocker.reset();
        }
      }}
        title={mode === 'create' ? 'Discard this new skill?' : 'Discard changes?'}
        description={mode === 'create' ? "It hasn't been saved yet." : 'Your edits to this skill will be lost.'}
        cancelLabel="Keep editing" confirmLabel="Discard" variant="destructive"
        onConfirm={() => {
          if (blocker.state === 'blocked') {
            confirmedBack.current = true;
            blocker.proceed();
          } else {
            onClose();
          }
        }}
      />
    </>
  );
}
