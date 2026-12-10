import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  Braces,
  ChevronRight,
  Download,
  File,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  Link2,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  ancestorDirs,
  buildCodeTree,
  codeLanguageForPath,
  displayCodePath,
  filterCodeTree,
  type CodeTreeEntry,
  type CodeTreeNode,
} from "@/lib/project-code";
import { cn } from "@/lib/utils";

function fileIcon(node: CodeTreeNode) {
  if (node.type === "symlink") return Link2;
  const language = codeLanguageForPath(node.path);
  if (language === "json") return Braces;
  if (language === "markdown" || /\.txt$/i.test(node.name)) return FileText;
  if (language) return FileCode2;
  if (/\.(avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp)$/i.test(node.name)) return FileImage;
  return File;
}

export function CodeFileTree({
  entries,
  selected,
  dirty,
  onSelect,
  archiveUrl,
  truncated,
  onClose,
}: {
  entries: CodeTreeEntry[];
  selected: string | null;
  dirty: boolean;
  onSelect(path: string): void;
  archiveUrl: string;
  truncated: boolean;
  onClose?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(() => new Set(["/src", ...ancestorDirs(selected ?? "")]));
  const [focused, setFocused] = useState(selected);
  const tree = useRef<HTMLDivElement>(null);
  const nodes = useMemo(() => buildCodeTree(entries), [entries]);
  const filtered = useMemo(() => filterCodeTree(nodes, query), [nodes, query]);
  const [filterCollapsed, setFilterCollapsed] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!selected) return;
    setExpanded((previous) => new Set([...previous, ...ancestorDirs(selected)]));
  }, [selected]);

  const rows: { node: CodeTreeNode; depth: number; open: boolean }[] = [];
  function visit(list: CodeTreeNode[], depth: number) {
    for (const node of list) {
      const open = query
        ? filtered.expanded.has(node.path) && !filterCollapsed.has(node.path)
        : expanded.has(node.path);
      rows.push({ node, depth, open });
      if (open && node.children) visit(node.children, depth + 1);
    }
  }
  visit(filtered.nodes, 0);
  const tabStop = rows.some(({ node }) => node.path === focused) ? focused : rows[0]?.node.path;

  function toggle(path: string) {
    const update = query ? setFilterCollapsed : setExpanded;
    update((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }
  function move(event: KeyboardEvent, i: number) {
    const { node, open } = rows[i];
    const buttons = tree.current?.querySelectorAll<HTMLButtonElement>('[role="treeitem"]');
    switch (event.key) {
      case "ArrowUp":
        buttons?.[Math.max(0, i - 1)]?.focus();
        break;
      case "ArrowDown":
        buttons?.[Math.min(rows.length - 1, i + 1)]?.focus();
        break;
      case "ArrowRight":
        if (node.children && !open) toggle(node.path);
        break;
      case "ArrowLeft":
        if (node.children && open) toggle(node.path);
        break;
      default:
        return;
    }
    event.preventDefault();
  }
  function filter(value: string) {
    setQuery(value);
    setFilterCollapsed(new Set());
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border px-2">
        <InputGroup className="h-7 flex-1">
          <InputGroupAddon>
            <Search className="size-3.5 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            placeholder="Filter files"
            aria-label="Filter files"
            className="text-xs"
            value={query}
            onChange={(e) => filter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query && !onClose) {
                e.stopPropagation();
                filter("");
              }
            }}
          />
        </InputGroup>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-sm" asChild>
              <a href={archiveUrl} download aria-label="Download as .zip">
                <Download />
              </a>
            </Button>
          </TooltipTrigger>
          <TooltipContent>Download as .zip</TooltipContent>
        </Tooltip>
        {onClose && (
          <Button variant="ghost" size="icon-sm" aria-label="Close files" onClick={onClose}>
            <X />
          </Button>
        )}
      </div>
      <ScrollArea className="flex-1 min-h-0">
        <div className="py-1">
          <div ref={tree} role="tree" aria-label="Project files" className="px-1">
            {rows.map(({ node, depth, open }, i) => {
              const directory = node.type === "directory";
              const Icon = directory ? (open ? FolderOpen : Folder) : fileIcon(node);
              const active = !directory && selected === node.path;
              const label = displayCodePath(node.name);
              const match = query ? label.toLowerCase().indexOf(query.toLowerCase()) : -1;
              return (
                <button
                  key={node.path}
                  type="button"
                  role="treeitem"
                  aria-level={depth + 1}
                  aria-expanded={directory ? open : undefined}
                  aria-selected={directory ? undefined : active}
                  tabIndex={node.path === tabStop ? 0 : -1}
                  onFocus={() => setFocused(node.path)}
                  onKeyDown={(e) => move(e, i)}
                  onClick={() => (directory ? toggle(node.path) : onSelect(node.path))}
                  style={{ paddingLeft: 8 + depth * 12 }}
                  className={cn(
                    "group flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left text-xs text-foreground/90 hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-[2px] focus-visible:ring-ring/30",
                    active && "bg-muted text-foreground font-medium",
                  )}
                >
                  {directory ? (
                    <ChevronRight
                      className={cn(
                        "size-3 shrink-0 text-muted-foreground transition-transform",
                        open && "rotate-90",
                      )}
                    />
                  ) : (
                    <span className="w-3 shrink-0" />
                  )}
                  <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate" title={displayCodePath(node.path)}>
                    {match < 0 ? label : (
                      <>
                        {label.slice(0, match)}
                        <span className="font-semibold text-foreground">{label.slice(match, match + query.length)}</span>
                        {label.slice(match + query.length)}
                      </>
                    )}
                  </span>
                  {active && dirty && (
                    <span className="size-1.5 shrink-0 rounded-full bg-amber-500">
                      <span className="sr-only">Unsaved changes</span>
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {query && !rows.length && (
            <p className="px-3 py-6 text-center text-xs text-muted-foreground">No files match “{query}”</p>
          )}
        </div>
      </ScrollArea>
      {truncated && (
        <p className="border-t border-border px-3 py-2 text-[11px] leading-4 text-muted-foreground">
          Showing the first 5,000 files. Download the .zip to get all of them.
        </p>
      )}
    </div>
  );
}
