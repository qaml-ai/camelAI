import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { diffLines, diffWordsWithSpace, type Change } from "diff";
import { CodeDiffView } from "@/components/project-code/code-diff-view";

vi.mock("diff", { spy: true });
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const comparison = (latest: string, mine: string) => renderToStaticMarkup(<CodeDiffView latest={latest} mine={mine} />);
const tooLarge = "These versions are too large to compare here.";
const truncated = "Only the first 5,000 lines of the comparison are shown.";

it("skips jsdiff when either line count or the combined character budget is exceeded", () => {
  const manyLines = "line\n".repeat(20_000) + "last";
  expect(comparison(manyLines, "edit")).toContain(tooLarge);
  expect(comparison("old", manyLines)).toContain(tooLarge);
  expect(comparison("a".repeat(1_000_001), "b".repeat(1_000_000))).toContain(tooLarge);
  expect(diffLines).not.toHaveBeenCalled();
});

it("passes time and edit budgets to jsdiff and handles an abandoned diff", () => {
  const abortable = vi.mocked<(old: string, mine: string, options: { timeout: number }) => Change[] | undefined>(diffLines);
  abortable.mockReturnValueOnce(undefined);
  expect(comparison("old", "mine")).toContain(tooLarge);
  expect(diffLines).toHaveBeenCalledExactlyOnceWith("old", "mine", { timeout: 1000, maxEditLength: 20000 });
});

it("skips word diffs for long lines on either side and compares at most 2,000 eligible pairs", () => {
  vi.spyOn(performance, "now").mockReturnValue(0);
  const long = "x".repeat(1001);
  const limit = "y".repeat(1000);
  const latest = [long, "short", limit, ...Array.from({ length: 2000 }, (_, i) => "old " + i)].join("\n");
  const mine = ["short", long, "new", ...Array.from({ length: 2000 }, (_, i) => "new " + i)].join("\n");
  // Supply the two paired runs directly so this test is independent of jsdiff's choice of a common subsequence.
  vi.mocked(diffLines).mockReturnValueOnce([
    { count: 2003, value: latest, removed: true, added: false },
    { count: 2003, value: mine, added: true, removed: false },
  ]);
  const markup = comparison(latest, mine);
  expect(diffWordsWithSpace).toHaveBeenCalledTimes(2000);
  expect(diffWordsWithSpace).toHaveBeenNthCalledWith(1, limit, "new", { timeout: 150 });
  expect(diffWordsWithSpace).toHaveBeenLastCalledWith("old 1998", "new 1998", { timeout: 150 });
  expect(markup).toContain(">new 1999</span>");
});

it.each(["time", "segments"])("leaves remaining CSV rows plain when the shared word %s budget is spent", budget => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now += budget === "time" ? 10 : 0);
  const csv = (offset: number) => Array.from({ length: 300 }, (_, row) =>
    Array.from({ length: 50 }, (_, col) => 100 * row + 2 * col + offset).join(","));
  const latest = csv(0);
  const mine = csv(1);
  const markup = comparison(latest.join("\n"), mine.join("\n"));
  const calls = vi.mocked(diffWordsWithSpace).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.length).toBeLessThan(budget === "time" ? 16 : 150);
  const timeouts = calls.map(call => (call[2] as { timeout: number }).timeout);
  expect(timeouts.every(timeout => timeout > 0 && timeout <= 150)).toBe(true);
  if (budget === "time") expect(timeouts.at(-1)).toBeLessThan(timeouts[0]);
  expect(markup).toContain("rounded-sm bg-emerald-500/25");
  expect(markup).toContain(">" + latest.at(-1) + "</span>");
  expect(markup).toContain(">" + mine.at(-1) + "</span>");
});

it("counts a fold as one visible row and reports truncation only when comparison rows are omitted", () => {
  const common = "common\n".repeat(300);
  const appended = Array.from({ length: 4993 }, (_, i) => "added-" + i + "\n").join("");
  const full = comparison(common, common + appended);
  expect(full).toContain("294 unchanged lines");
  expect(full).toContain(">added-4992</span>");
  expect(full).not.toContain(truncated);
  const cut = comparison(common, common + appended + "outside the budget");
  expect(cut).toContain(">added-4992</span>");
  expect(cut).not.toContain("outside the budget");
  expect(cut).toContain(truncated);
});
