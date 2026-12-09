import type { PreviewTarget } from '@/types';
import { PREVIEW_INITIAL_MAX_LINES } from '@/lib/file-preview-limits';

export { PREVIEW_INITIAL_MAX_LINES };

export interface FilePreviewUrlDescriptor {
  workspaceId: string;
  source: 'workspace' | 'project' | 'upload' | 'output' | 'scratch';
  path: string;
  project?: string;
  /** A runtime thread's scratch file: served by the thread's files route. */
  threadId?: string;
}

/** Where a runtime thread serves a scratch file (`/workspace/...`). */
function scratchFileRoute(descriptor: FilePreviewUrlDescriptor): string {
  return `/api/threads/${encodeURIComponent(descriptor.threadId ?? '')}/files/${encodePathSegments(descriptor.path.replace(/^\/+/, ''))}`;
}

export function encodePathSegments(path: string) {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/** Keep a native download, iframe or image on its originating thread workspace. */
export function withScratchWorkspace(href: string, workspaceId?: string | null) {
  if (!workspaceId || !href.startsWith('/api/threads/')) return href;
  const separator = href.includes('?') ? '&' : '?';
  return `${href}${separator}workspaceId=${encodeURIComponent(workspaceId)}`;
}

export function buildRawFilePreviewRoute(descriptor: FilePreviewUrlDescriptor): string {
  if (descriptor.source === 'scratch') return withScratchWorkspace(scratchFileRoute(descriptor), descriptor.workspaceId);
  const normalizedPath = descriptor.path.replace(/^\/+/, '');
  const encodedPath = encodePathSegments(normalizedPath);
  if (descriptor.source === 'project') {
    const encodedProject = encodeURIComponent(descriptor.project ?? '');
    return `/api/workspaces/${descriptor.workspaceId}/projects/${encodedProject}/fs/content/${encodedPath}`;
  }
  const route =
    descriptor.source === 'workspace'
      ? `fs/content/${encodedPath}`
      : `${descriptor.source === 'upload' ? 'uploads' : 'outputs'}/${encodedPath}`;
  return `/api/workspaces/${descriptor.workspaceId}/${route}`;
}

export function buildTextPreviewUrls(
  descriptor: FilePreviewUrlDescriptor,
  opts: { refreshKey?: number; maxLines?: number } = {}
): { initialUrl: string; fullUrl: string } {
  const buildUrl = (mode: 'initial' | 'full') => {
    if (descriptor.source === 'scratch') {
      const params = new URLSearchParams({ workspaceId: descriptor.workspaceId, text: mode });
      if (mode === 'initial') {
        params.set('maxLines', String(opts.maxLines ?? PREVIEW_INITIAL_MAX_LINES));
        if (typeof opts.refreshKey === 'number') params.set('v', String(opts.refreshKey));
      }
      return `${scratchFileRoute(descriptor)}?${params.toString()}`;
    }
    const params = new URLSearchParams({
      source: descriptor.source,
      path: descriptor.path,
      mode,
    });
    if (descriptor.project) {
      params.set('project', descriptor.project);
    }
    if (mode === 'initial') {
      params.set('maxLines', String(opts.maxLines ?? PREVIEW_INITIAL_MAX_LINES));
      if (typeof opts.refreshKey === 'number') {
        params.set('v', String(opts.refreshKey));
      }
    }
    return `/api/workspaces/${descriptor.workspaceId}/file-preview/text?${params.toString()}`;
  };

  return {
    initialUrl: buildUrl('initial'),
    fullUrl: buildUrl('full'),
  };
}

export function getFilePreviewUrlDescriptor(
  target: Extract<PreviewTarget, { kind: 'file' }>
): FilePreviewUrlDescriptor {
  return {
    workspaceId: target.workspaceId,
    source: target.source,
    path: target.path,
    project: target.project,
    ...(target.threadId ? { threadId: target.threadId } : {}),
  };
}
