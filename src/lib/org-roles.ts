import type { OrgRole } from "@/types";

/**
 * The viewer role is not enforced as read-only yet (see the TODOs on OrgRole),
 * so nothing may grant it: not invitations, role changes or the admin API.
 * Existing viewer memberships are left as they are.
 */
export const VIEWER_ROLE_UNAVAILABLE = "The viewer role isn't available yet.";

export function viewerRoleUnavailableResponse() {
  return Response.json({ error: VIEWER_ROLE_UNAVAILABLE }, { status: 400 });
}

export function isViewerRole(role: unknown): role is Extract<OrgRole, "viewer"> {
  return role === "viewer";
}
