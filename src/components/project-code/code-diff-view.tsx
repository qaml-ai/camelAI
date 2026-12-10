import { Fragment, useMemo, useState } from "react";
import { diffLines, diffWordsWithSpace, type Change } from "diff";
import { cn } from "@/lib/utils";

function lineRuns(latest: string, mine: string) {
  let oldLine = 1;
  let newLine = 1;
  const runs = diffLines(latest, mine).map((change) => {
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
  for (const [i, removed] of runs.entries()) {
    const added = runs[i + 1];
    if (!removed.removed || !added?.added || removed.lines.length !== added.lines.length) continue;
    removed.lines.forEach((line, n) => {
      const next = added.lines[n];
      const words = diffWordsWithSpace(line.text, next.text);
      line.segments = words.filter((word) => !word.added);
      next.segments = words.filter((word) => !word.removed);
    });
  }
  return runs;
}

export function CodeDiffView({ latest, mine }: { latest: string; mine: string }) {
  const runs = useMemo(() => lineRuns(latest, mine), [latest, mine]);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  if (latest === mine)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        No differences. Your edits match the latest version.
      </div>
    );
  const gutter = "w-10 shrink-0 select-none pr-2 text-right text-muted-foreground/60";
  return (
    <div className="h-full overflow-auto font-mono text-[12px] leading-5">
      <div className="w-full">
        {runs.map(({ lines, added, removed }, i) => {
          const collapse = !added && !removed && lines.length > 8 && !expanded.has(i);
          return (
            <Fragment key={i}>
              {lines.map((line, n) => {
                if (collapse && n >= 3 && n < lines.length - 3) {
                  return n === 3 ? (
                    <button
                      key={n}
                      type="button"
                      className="w-full bg-muted/40 px-3 py-1 text-left text-[11px] text-muted-foreground hover:bg-muted"
                      onClick={() => setExpanded((prev) => new Set(prev).add(i))}
                    >
                      ⋯ {lines.length - 6} unchanged lines
                    </button>
                  ) : null;
                }
                const indent = line.text.match(/^\s*/u)![0].replaceAll("\t", "  ").length;
                return (
                  <div
                    key={n}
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
              })}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
