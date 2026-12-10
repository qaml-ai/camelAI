import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { diffLines, diffWordsWithSpace, type Change } from "diff";
import { CodeDiffView } from "@/components/project-code/code-diff-view";

vi.mock("diff", { spy: true });
afterEach(() => vi.clearAllMocks());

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
  expect(diffWordsWithSpace).toHaveBeenNthCalledWith(1, limit, "new");
  expect(diffWordsWithSpace).toHaveBeenLastCalledWith("old 1998", "new 1998");
  expect(markup).toContain(">new 1999</span>");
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
