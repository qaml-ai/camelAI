import { useMemo, useState } from "react";
import { diffLines, diffWordsWithSpace, type Change } from "diff";
import { cn } from "@/lib/utils";

const MAX_LINES = 20_000;
const MAX_ROWS = 5_000;
const MAX_WORD_PAIRS = 2_000;
const WORD_DIFF_BUDGET_MS = 150;
const MAX_WORD_SEGMENTS = 20_000;

function tooManyLines(text: string) {
  let lines = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    if (++lines > MAX_LINES) return true;
  }
  return false;
}

function lineRuns(latest: string, mine: string) {
  if (latest.length + mine.length > 2_000_000 || tooManyLines(latest) || tooManyLines(mine)) return null;
  if (latest === mine) return [];
  const changes = diffLines(latest, mine, { timeout: 1000, maxEditLength: MAX_LINES });
  if (!changes) return null;
  let oldLine = 1;
  let newLine = 1;
  const runs = changes.map((change) => {
    const lines = change.value
      .replace(/\n$/, "")
      .split("\n")
      .map((text) => ({
        text: text.replace(/\r$/, ""),
        left: change.added ? null : oldLine++,
        right: change.removed ? null : newLine++,
        segments: null as Change[] | null,
      }));
    return { ...change, lines };
  });
  let wordPairs = 0;
  let segmentsLeft = MAX_WORD_SEGMENTS;
  const deadline = performance.now() + WORD_DIFF_BUDGET_MS;
  for (const [i, removed] of runs.entries()) {
    const added = runs[i + 1];
    if (!removed.removed || !added?.added || removed.lines.length !== added.lines.length) continue;
    for (let n = 0; n < removed.lines.length; n++) {
      if (wordPairs === MAX_WORD_PAIRS || !segmentsLeft) return runs;
      const line = removed.lines[n];
      const next = added.lines[n];
      if (line.text.length > 1_000 || next.text.length > 1_000) continue;
      const timeout = deadline - performance.now();
      if (timeout <= 0) return runs;
      wordPairs++;
      const words = diffWordsWithSpace(line.text, next.text, { timeout });
      if (!words) return runs;
      const left = words.filter((word) => !word.added);
      const right = words.filter((word) => !word.removed);
      segmentsLeft -= left.length + right.length;
      if (segmentsLeft < 0) return runs;
      line.segments = left;
      next.segments = right;
    }
  }
  return runs;
}

type Run = NonNullable<ReturnType<typeof lineRuns>>[number];

// Keep the three lines on either side of a fold. Its button occupies one visible row.
function* visibleRows(runs: Run[], expanded: Set<number>) {
  for (const [i, run] of runs.entries()) {
    const collapse = !run.added && !run.removed && run.lines.length > 8 && !expanded.has(i);
    for (let n = 0; n < run.lines.length; n++) {
      if (collapse && n === 3) {
        const hidden = run.lines.length - 6;
        yield { fold: true, hidden, i } as const;
        n += hidden - 1;
      } else {
        yield { fold: false, run, line: run.lines[n] } as const;
      }
    }
  }
}

export function CodeDiffView({ latest, mine }: { latest: string; mine: string }) {
  const runs = useMemo(() => lineRuns(latest, mine), [latest, mine]);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  if (!runs || latest === mine)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        {runs ? "No differences. Your edits match the latest version." : "These versions are too large to compare here."}
      </div>
    );
  const gutter = "w-10 shrink-0 select-none pr-2 text-right text-muted-foreground/60";
  const rows = [];
  for (const row of visibleRows(runs, expanded)) {
    if (rows.length === MAX_ROWS) {
      rows.push(
        <p key="limit" className="px-3 py-1 text-muted-foreground">
          Only the first 5,000 lines of the comparison are shown.
        </p>,
      );
      break;
    }
    if (row.fold) {
      rows.push(
        <button
          key={rows.length}
          type="button"
          className="w-full bg-muted/40 px-3 py-1 text-left text-[11px] text-muted-foreground hover:bg-muted"
          onClick={() => setExpanded((prev) => new Set(prev).add(row.i))}
        >
          ⋯ {row.hidden} unchanged lines
        </button>,
      );
      continue;
    }
    const { line, run: { removed, added } } = row;
    const indent = line.text.match(/^\s*/u)![0].replaceAll("\t", "  ").length;
    rows.push(
      <div
        key={rows.length}
        className={cn("flex", removed && "bg-red-500/10", added && "bg-emerald-500/10")}
      >
        <span className={gutter}>{line.left}</span>
        <span className={gutter}>{line.right}</span>
        <span
          className={cn(
            "w-4 shrink-0 select-none text-center",
            removed && "text-red-600 dark:text-red-400",
            added && "text-emerald-600 dark:text-emerald-400",
          )}
        >
          {removed ? "−" : added ? "+" : " "}
        </span>
        <span
          className="min-w-0 whitespace-pre-wrap pr-4 [overflow-wrap:break-word] [tab-size:2]"
          style={{ paddingLeft: `${indent}ch`, textIndent: `-${indent}ch` }}
        >
          {line.segments ? line.segments.map((word, j) =>
            word.added || word.removed ? (
              <span key={j} className={word.removed ? "rounded-sm bg-red-500/25" : "rounded-sm bg-emerald-500/25"}>
                {word.value}
              </span>
            ) : word.value,
          ) : line.text}
        </span>
      </div>
    );
  }
  return (
    <div className="h-full overflow-auto font-mono text-[12px] leading-5">
      <div className="w-full">{rows}</div>
    </div>
  );
}
