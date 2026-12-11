import { expect, it } from "vitest";
import { nextUtcDayStart, utcDayKey } from "@/lib/utc-day";

it("uses UTC calendar-day windows", () => {
  const now = Date.parse("2026-07-15T23:59:59.000Z");
  expect(utcDayKey(now)).toBe("2026-07-15");
  expect(new Date(nextUtcDayStart(now)).toISOString()).toBe(
    "2026-07-16T00:00:00.000Z",
  );
});
