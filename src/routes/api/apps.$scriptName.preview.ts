import type { Route } from './+types/apps.$scriptName.preview';
import { getEnv } from '@/lib/cloudflare.server';
import { getSession } from '@/lib/auth.server';
import { orgEntryDenial } from '@/lib/org-entry.server';
import { checkAppViewerAccess } from '../../../workers/main/src/app-viewer-access';

// Screenshots are app content behind a session. Only browsers may cache them briefly.
const PREVIEW_CACHE_CONTROL = 'private, max-age=300';

export async function loader({ request, context, params }: Route.LoaderArgs) {
  try {
    const scriptName = params.scriptName;
    const normalized = decodeURIComponent(scriptName ?? '').trim();
    if (!normalized) {
      return Response.json({ error: 'App not found' }, { status: 404 });
    }

    const env = getEnv(context);
    const requestedOrgId = new URL(request.url).searchParams.get('orgId');
    const sessionContext = await getSession(request, context, requestedOrgId ? { cookieOnly: true } : { orgAccess: "resource" });
    if (!sessionContext) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const session = sessionContext.session;

    const orgId = requestedOrgId ?? session.org_id;
    const denial = await orgEntryDenial(request, env, session, orgId);
    if (denial) return denial;
    const orgStub = env.ORG.get(env.ORG.idFromName(orgId));
    const script = await orgStub.getWorkerScript(normalized);
    if (!script || script.preview_status !== 'ready' || !script.preview_key) {
      return Response.json({ error: 'Preview not available' }, { status: 404 });
    }

    try {
      const access = await checkAppViewerAccess(env, {
        orgId, scriptName: normalized, userId: session.user_id, script,
      });
      if (!access.allowed) {
        return Response.json({ error: 'Preview not available' }, { status: 404 });
      }
    } catch (error) {
      console.error('App preview access check failed:', error);
      return Response.json({ error: 'Preview not available' }, { status: 503 });
    }

    const object = await env.R2_BUCKET.get(script.preview_key);
    if (!object) {
      return Response.json({ error: 'Preview not available' }, { status: 404 });
    }

    const etag = object.etag;
    if (etag && request.headers.get('if-none-match') === etag) {
      return new Response(null, {
        status: 304,
        headers: {
          'Cache-Control': PREVIEW_CACHE_CONTROL,
          ...(etag ? { ETag: etag } : {}),
        },
      });
    }

    return new Response(object.body, {
      headers: {
        'Content-Type': object.httpMetadata?.contentType ?? 'image/jpeg',
        'Cache-Control': PREVIEW_CACHE_CONTROL,
        ...(object.size > 0 ? { 'Content-Length': object.size.toString() } : {}),
        ...(etag ? { ETag: etag } : {}),
      },
    });
  } catch (error) {
    if (error instanceof Response) return error;
    console.error('Error loading app preview:', error);
    return Response.json({ error: 'Failed to load app preview' }, { status: 500 });
  }
}
