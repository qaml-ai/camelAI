/**
 * "What's new" announcements: a registry of one-time release notes, shown at
 * most once per user (seen state lives in UserDO, so it follows the user
 * across devices and browsers).
 *
 * To announce a release, add an entry at the top of `ANNOUNCEMENTS`. Rules
 * (`selectAnnouncement`):
 * - Only accounts created before `publishedAt` see it; newer accounts get
 *   onboarding, where everything is new.
 * - It shows from `publishedAt` until `expiresAt`, then never.
 * - Only the newest eligible announcement shows, and seeing one retires every
 *   older one, so a user never gets two in a row.
 * - A feature with an `isAvailable` predicate shows only where it is true;
 *   an announcement with no available features does not show.
 *
 * Keep the copy short: the registry test caps the lengths. Wrap what the user
 * types in backticks (`/goal`); the dialog shows it as a token, like the composer.
 */
import { Code2, ListChecks, ShieldCheck, Target, type LucideIcon } from "lucide-react";

/** What a deployment can offer, decided on the server for the current request. */
export interface AnnouncementAvailability {
  /**
   * Goal mode can start here: hosted camelRun v2 with the `GOAL_MODE_ENABLED`
   * kill switch on. It is `goalModeEnabled(env)`, the composer's own signal.
   */
  goalMode: boolean;
}

export type AnnouncementAction =
  /** Navigate inside the app. */
  | { kind: "link"; label: string; href: string }
  /** Open a new chat with `text` in the composer. */
  | { kind: "composer"; label: string; text: string };

export interface AnnouncementFeature {
  /** Stable id: telemetry and the server's list of available features. */
  id: string;
  title: string;
  /** One line: what the user gets. */
  body: string;
  icon: LucideIcon;
  action: AnnouncementAction;
  /** Absent: available everywhere. */
  isAvailable?: (availability: AnnouncementAvailability) => boolean;
}

/** A quiet closing line with no action, for fixes rather than things to try. */
export interface AnnouncementNote {
  icon: LucideIcon;
  text: string;
}

export interface Announcement {
  /** Stable id, stored per user once seen. Never reuse one. */
  id: string;
  /** Epoch ms. Accounts created at or after this never see it. */
  publishedAt: number;
  /** Epoch ms. Not shown from this moment on. */
  expiresAt: number;
  title: string;
  intro: string;
  features: readonly AnnouncementFeature[];
  note?: AnnouncementNote;
}

/** What the server sends the browser: the announcement and its features available here. */
export interface SelectedAnnouncement {
  id: string;
  featureIds: string[];
}

export const ANNOUNCEMENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Code view (PR #278) is announced only once that PR ships. If #278 is
 * rejected, delete the `CODE_VIEW_FEATURE` line in the December 2026 entry.
 */
export const CODE_VIEW_FEATURE: AnnouncementFeature = {
  id: "code-view",
  title: "Code view",
  body: "For developers: browse or download any app's code. Paid plans can also edit it.",
  icon: Code2,
  action: { kind: "link", label: "Open Apps", href: "/apps" },
};

const DECEMBER_2026_PUBLISHED_AT = Date.UTC(2026, 11, 9);

/** Newest first. */
export const ANNOUNCEMENTS: readonly Announcement[] = [
  {
    id: "2026-12-team-skills-goals",
    publishedAt: DECEMBER_2026_PUBLISHED_AT,
    expiresAt: DECEMBER_2026_PUBLISHED_AT + 60 * DAY_MS,
    title: "What's new",
    intro: "Here's what we built from customer feedback.",
    features: [
      {
        id: "skills",
        title: "Skills",
        body: "Save how your team does a task. Type `/` in any chat to reuse it.",
        icon: ListChecks,
        action: { kind: "link", label: "Open Skills", href: "/settings/workspace/skills" },
      },
      {
        id: "goals",
        title: "Goals",
        body: "Type `/goal` and a task. camelAI keeps going on its own until it's done or needs you.",
        icon: Target,
        action: { kind: "composer", label: "Try /goal", text: "/goal " },
        isAvailable: (availability) => availability.goalMode,
      },
      CODE_VIEW_FEATURE, // PR #278: delete this line if #278 is not merged.
    ],
    note: {
      icon: ShieldCheck,
      text: "Also: making an app private takes effect immediately, and workspaces open in different tabs stay separate.",
    },
  },
];

export function findAnnouncement(
  id: string,
  registry: readonly Announcement[] = ANNOUNCEMENTS,
): Announcement | null {
  return registry.find((announcement) => announcement.id === id) ?? null;
}

export function availableFeatures(
  announcement: Announcement,
  availability: AnnouncementAvailability,
): AnnouncementFeature[] {
  return announcement.features.filter(
    (feature) => feature.isAvailable?.(availability) ?? true,
  );
}

/**
 * The announcement this user should see now, or null. Pure: the caller
 * supplies the clock, the account's creation time, the ids the user has
 * already seen and what this deployment offers.
 */
export function selectAnnouncement(input: {
  now: number;
  userCreatedAt: number;
  seenIds: readonly string[];
  availability: AnnouncementAvailability;
  registry?: readonly Announcement[];
}): SelectedAnnouncement | null {
  const registry = input.registry ?? ANNOUNCEMENTS;
  const seen = new Set(input.seenIds);
  // Seeing an announcement retires it and every older one.
  const newestSeenAt = registry.reduce(
    (newest, announcement) =>
      seen.has(announcement.id) ? Math.max(newest, announcement.publishedAt) : newest,
    Number.NEGATIVE_INFINITY,
  );
  let best: { announcement: Announcement; featureIds: string[] } | null = null;
  for (const announcement of registry) {
    if (announcement.publishedAt > input.now || input.now >= announcement.expiresAt) continue;
    if (!(input.userCreatedAt < announcement.publishedAt)) continue;
    if (announcement.publishedAt <= newestSeenAt) continue;
    const featureIds = availableFeatures(announcement, input.availability).map(
      (feature) => feature.id,
    );
    if (featureIds.length === 0) continue;
    if (!best || announcement.publishedAt > best.announcement.publishedAt) {
      best = { announcement, featureIds };
    }
  }
  return best ? { id: best.announcement.id, featureIds: best.featureIds } : null;
}

/**
 * The registry entry and features to render for what the server selected, or
 * null when this build no longer knows the announcement (a deploy between the
 * page load and the request).
 */
export function resolveSelectedAnnouncement(
  selected: SelectedAnnouncement,
  registry: readonly Announcement[] = ANNOUNCEMENTS,
): { announcement: Announcement; features: AnnouncementFeature[] } | null {
  const announcement = findAnnouncement(selected.id, registry);
  if (!announcement) return null;
  const wanted = new Set(selected.featureIds);
  const features = announcement.features.filter((feature) => wanted.has(feature.id));
  return features.length > 0 ? { announcement, features } : null;
}
