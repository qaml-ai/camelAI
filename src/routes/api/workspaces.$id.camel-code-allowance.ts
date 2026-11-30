import type { LoaderFunctionArgs } from "react-router";
import { requireSessionWorkspaceAccess } from "@/lib/auth.server";
import { getEnv } from "@/lib/cloudflare.server";
import type { ChatEnv } from "../../../workers/main/src/chat-thread/types";
import { readCamelCodeDailyAllowance } from "../../../workers/main/src/agent-runtime/camel-code-allowance";

export async function loader({ request, context, params }: LoaderFunctionArgs) {
  const { orgId, workspaceId, userId } = await requireSessionWorkspaceAccess(request, context, params.id);
  const allowance = await readCamelCodeDailyAllowance(getEnv(context) as unknown as ChatEnv, {
    orgId, workspaceId, userId,
  });
  return Response.json({ allowance, workspaceId }, { headers: { "Cache-Control": "no-store" } });
}
