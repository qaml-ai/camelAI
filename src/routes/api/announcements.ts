/** GET returns the announcement to show now (or null). POST marks it seen per user in UserDO. */
import type { Route } from "./+types/announcements";
import { goalModeEnabled, requireSameOriginJson } from "@/lib/agent-runtime-shared";
import { findAnnouncement, selectAnnouncement } from "@/lib/announcements";
import { getAuthEnv, getSession } from "@/lib/auth.server";
import { getEnv } from "@/lib/cloudflare.server";
import { tabUserChanged } from "@/lib/tab-workspace.server";

async function announcementUser(request: Request, context: Route.LoaderArgs["context"]) {
  const session = await getSession(request, context, { cookieOnly: true });
  if (!session) return null;
  const env = getEnv(context);
  const { USER } = getAuthEnv(env);
  const userId = session.session.user_id;
  return { env, userId, userStub: USER.get(USER.idFromName(userId)) };
}

export async function loader({ request, context }: Route.LoaderArgs) {
  requireSameOriginJson(request);
  const user = await announcementUser(request, context);
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { createdAt, seenIds } = await user.userStub.getAnnouncementState();
  const announcement = createdAt === null ? null : selectAnnouncement({
    now: Date.now(),
    userCreatedAt: createdAt,
    seenIds,
    availability: { goalMode: goalModeEnabled(user.env) },
  });
  return Response.json({ announcement }, { headers: { "Cache-Control": "no-store" } });
}

export async function action({ request, context }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }
  requireSameOriginJson(request);
  const user = await announcementUser(request, context);
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const body = await request.json().catch(() => null) as { id?: unknown; userId?: unknown } | null;
  if (body && body.userId !== user.userId) return tabUserChanged();
  if (typeof body?.id !== "string" || !findAnnouncement(body.id)) {
    return Response.json({ error: "Unknown announcement" }, { status: 400 });
  }
  await user.userStub.markAnnouncementSeen(body.id);
  return Response.json({ ok: true });
}
