import { Target } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANNOUNCEMENTS,
  ANNOUNCEMENT_ID_PATTERN,
  findAnnouncement,
  resolveSelectedAnnouncement,
  selectAnnouncement,
  type Announcement,
  type AnnouncementFeature,
} from "@/lib/announcements";
import { ANNOUNCEMENT_DIALOG_ATTRIBUTE, isOtherDialogOpen } from "@/lib/announcement-dialog-guard";
import { COMPOSER_PREFILL_MAX_AGE_MS, consumeComposerPrefill, stageComposerPrefill } from "@/lib/composer-prefill.client";
import { action as markSeen } from "@/routes/api/announcements";

const markAnnouncementSeen = vi.fn();
vi.mock("@/lib/auth.server", () => ({
  getSession: async () => ({ session: { user_id: "session-user" } }),
  getAuthEnv: () => ({ USER: { idFromName: String, get: () => ({ markAnnouncementSeen }) } }),
}));

describe("announcement dismissal", () => {
  it.each([undefined, "rendered-user"])("rejects userId %s before writing", async userId => {
    const request = new Request("https://camel.test/api/announcements", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: ANNOUNCEMENTS[0].id, userId }),
    });
    const context = { cloudflare: { env: {} } } as Parameters<typeof markSeen>[0]["context"];
    const response = await markSeen({ request, context, params: {}, url: new URL(request.url), pattern: "/api/announcements" });
    expect(response.status).toBe(409);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ code: "tab_user_changed" });
    expect(markAnnouncementSeen).not.toHaveBeenCalled();
  });
});

describe("announcement registry", () => {
  it("has unique stable IDs and is ordered newest first", () => {
    const ids = ANNOUNCEMENTS.map(entry => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    const dates = ANNOUNCEMENTS.map(entry => entry.publishedAt);
    expect(dates).toEqual([...dates].sort((a, b) => b - a));
  });

  it.each(ANNOUNCEMENTS)("checks the publication window, features, copy and actions of $id", entry => {
    expect(entry.id).toMatch(ANNOUNCEMENT_ID_PATTERN);
    expect(entry.publishedAt).toBeLessThan(entry.expiresAt);
    expect(entry.title.length).toBeLessThanOrEqual(24);
    expect(entry.intro.length).toBeLessThanOrEqual(64);
    expect(entry.features.length).toBeGreaterThanOrEqual(1);
    expect(entry.features.length).toBeLessThanOrEqual(4);
    expect(new Set(entry.features.map(feature => feature.id)).size).toBe(entry.features.length);
    for (const feature of entry.features) {
      expect(feature.id).toMatch(ANNOUNCEMENT_ID_PATTERN);
      expect(feature.title.length).toBeLessThanOrEqual(28);
      expect(feature.body.length).toBeLessThanOrEqual(90);
      expect(feature.action.label.length).toBeLessThanOrEqual(16);
      if (feature.action.kind === "link") {
        expect(feature.action.href).toMatch(/^\/(?!\/)/);
      } else {
        expect(feature.action.text.trim().length).toBeGreaterThan(0);
      }
    }
    if (entry.note) expect(entry.note.text.length).toBeLessThanOrEqual(110);
  });

  it.each([true, false])("includes skills and respects goalMode=%s for goals", goalMode => {
    const entry = findAnnouncement("2026-12-team-skills-goals")!;
    const selected = selectAnnouncement({
      registry: [entry], now: entry.publishedAt, userCreatedAt: entry.publishedAt - 1,
      seenIds: [], availability: { goalMode },
    });
    expect(selected?.featureIds).toContain("skills");
    expect(selected?.featureIds.includes("goals")).toBe(goalMode);
  });
});

const firstFeature: AnnouncementFeature = {
  id: "first-feature", title: "Feature", body: "Body", icon: Target,
  action: { kind: "link", label: "Open", href: "/chat" },
};
const secondFeature: AnnouncementFeature = {
  ...firstFeature, id: "second-feature", isAvailable: availability => availability.goalMode,
};
const older: Announcement = {
  id: "older", publishedAt: 10, expiresAt: 100, title: "Release", intro: "Intro", features: [firstFeature],
};
const newer: Announcement = { ...older, id: "newer", publishedAt: 20, features: [secondFeature] };

describe("selectAnnouncement", () => {
  const input = { registry: [older], now: 30, userCreatedAt: 0, seenIds: [], availability: { goalMode: true } };
  const selectedOlder = { id: older.id, featureIds: [firstFeature.id] };

  it("shows the release to an existing user beginning at publication", () => {
    expect(selectAnnouncement({ ...input, now: older.publishedAt })).toEqual(selectedOlder);
  });

  it.each([older.publishedAt, older.publishedAt + 1])("excludes an account created at %i", userCreatedAt => {
    expect(selectAnnouncement({ ...input, userCreatedAt })).toBeNull();
  });

  it.each([older.publishedAt - 1, older.expiresAt, older.expiresAt + 1])("hides the release outside its window at %i", now => {
    expect(selectAnnouncement({ ...input, now })).toBeNull();
  });

  it("hides a seen release and ignores unknown seen IDs", () => {
    expect(selectAnnouncement({ ...input, seenIds: [older.id] })).toBeNull();
    expect(selectAnnouncement({ ...input, seenIds: ["removed-release"] })).toEqual(selectedOlder);
  });

  it("retires an older unseen release once the newer one was seen", () => {
    expect(selectAnnouncement({ ...input, registry: [newer, older], seenIds: [newer.id] })).toBeNull();
  });

  it("selects the newest eligible release even when listed last", () => {
    expect(selectAnnouncement({ ...input, registry: [older, newer] })).toEqual({
      id: newer.id, featureIds: [secondFeature.id],
    });
  });

  it("skips releases with no available features", () => {
    const availability = { goalMode: false };
    expect(selectAnnouncement({ ...input, registry: [newer], availability })).toBeNull();
    expect(selectAnnouncement({ ...input, registry: [newer, older], availability })).toEqual(selectedOlder);
  });
});

describe("resolveSelectedAnnouncement", () => {
  const entry = { ...older, features: [firstFeature, { ...firstFeature, id: "unselected" }, secondFeature] };

  it("returns null for an unknown release or no matching features", () => {
    expect(resolveSelectedAnnouncement({ id: "unknown", featureIds: [firstFeature.id] }, [entry])).toBeNull();
    expect(resolveSelectedAnnouncement({ id: entry.id, featureIds: ["unknown-feature"] }, [entry])).toBeNull();
  });

  it("preserves registry order for selected features", () => {
    expect(resolveSelectedAnnouncement({ id: entry.id, featureIds: [secondFeature.id, "unknown", firstFeature.id] }, [entry]))
      .toEqual({ announcement: entry, features: [firstFeature, secondFeature] });
  });
});

describe("isOtherDialogOpen", () => {
  it.each([
    ["", false],
    ['<section role="dialog"></section>', true],
    ['<section role="dialog" data-state="closed"></section>', false],
    [`<div ${ANNOUNCEMENT_DIALOG_ATTRIBUTE}><section role="dialog"></section></div>`, false],
    [`<section ${ANNOUNCEMENT_DIALOG_ATTRIBUTE} role="dialog"></section>`, false],
    ['<section role="alertdialog"></section>', true],
    ['<section role="menu"></section>', true],
    ['<section role="listbox"></section>', true],
    ["<dialog open></dialog>", true],
    ["<dialog></dialog>", false],
    ['<div hidden><section role="dialog"></section></div>', false],
    ['<section role="menu" hidden></section>', false],
    ['<div aria-hidden="true"><section role="dialog"></section></div>', true],
    [`<section ${ANNOUNCEMENT_DIALOG_ATTRIBUTE} role="dialog"></section><dialog open></dialog>`, true],
  ] as const)("checks %j (open=%s)", (markup, expected) => {
    const root = document.implementation.createHTMLDocument();
    root.body.innerHTML = markup;
    expect(isOtherDialogOpen(root)).toBe(expected);
  });
});

describe("composer prefill", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it("preserves the staged text, including trailing whitespace, once in the current tab", () => {
    expect(stageComposerPrefill("/goal ", "ws-a", { now: 100 })).toBe(true);
    expect(consumeComposerPrefill("ws-a", undefined, 100 + COMPOSER_PREFILL_MAX_AGE_MS)).toBe("/goal ");
    expect(consumeComposerPrefill("ws-a")).toBeNull();
  });

  it("only hands the text to the workspace it was staged in, and drops it for any other", () => {
    stageComposerPrefill("/goal ", "ws-a", { now: 100 });
    expect(consumeComposerPrefill("ws-b", undefined, 100)).toBeNull();
    expect(window.sessionStorage.length).toBe(0);
    expect(consumeComposerPrefill("ws-a", undefined, 100)).toBeNull();
  });

  it("discards expired and oversized values", () => {
    stageComposerPrefill("/goal ", "ws-a", { now: 100 });
    expect(consumeComposerPrefill("ws-a", undefined, 101 + COMPOSER_PREFILL_MAX_AGE_MS)).toBeNull();
    expect(window.sessionStorage.length).toBe(0);
    stageComposerPrefill("a".repeat(2001), "ws-a", { now: 100 });
    expect(consumeComposerPrefill("ws-a", undefined, 100)).toBeNull();
    expect(window.sessionStorage.length).toBe(0);
  });

  it.each([
    "{",
    "null",
    '{"text":7,"workspaceId":"ws-a","at":100}',
    '{"text":"hello","workspaceId":"ws-a"}',
    '{"text":"hello","workspaceId":"ws-a","at":"100"}',
    '{"text":"hello","at":100}',
  ])(
    "discards malformed data %j", raw => {
      window.sessionStorage.setItem("camelai:composer-prefill", raw);
      expect(consumeComposerPrefill("ws-a", undefined, 100)).toBeNull();
      expect(window.sessionStorage.length).toBe(0);
    },
  );

  it("handles missing or inaccessible session storage", () => {
    expect(stageComposerPrefill("hello", "ws-a", { storage: null })).toBe(false);
    expect(consumeComposerPrefill("ws-a", null)).toBeNull();
    const denied = () => { throw new Error("Storage denied"); };
    const storage = { getItem: denied, setItem: denied, removeItem: denied };
    expect(stageComposerPrefill("hello", "ws-a", { storage })).toBe(false);
    expect(consumeComposerPrefill("ws-a", storage)).toBeNull();
    expect(consumeComposerPrefill("ws-a", { ...storage, getItem: () => '{"text":"hello","workspaceId":"ws-a","at":100}' }, 100)).toBeNull();
    vi.spyOn(window, "sessionStorage", "get").mockImplementation(denied);
    expect(stageComposerPrefill("hello", "ws-a")).toBe(false);
    expect(consumeComposerPrefill("ws-a")).toBeNull();
  });
});
