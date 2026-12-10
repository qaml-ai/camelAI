import { useEffect, useRef, useState } from "react";
import { CircleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { codeLanguageForPath, detectLineSeparator, displayCodePath } from "@/lib/project-code";
import { codeLoadError, CodeEditorSkeleton, CodeViewState } from "./code-view-state";

export type CodeEditorProps = {
  path: string;
  value: string;
  readOnly: boolean;
  onChange(text: string): void;
  onSave(): void;
  onBlockedEdit?: (content: HTMLElement) => void;
};

export function CodeEditor({ path, value, readOnly, onChange, onSave, onBlockedEdit }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const props = useRef({ value, onChange, onSave, onBlockedEdit });
  const replace = useRef<((text: string) => void) | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const blocked = readOnly && !!onBlockedEdit;
  const mode = useRef({ readOnly, blocked, focusOnReady: false });
  const configureMode = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (readOnly === mode.current.readOnly && blocked === mode.current.blocked) return;
    mode.current = { readOnly, blocked, focusOnReady: !readOnly };
    configureMode.current?.();
  }, [readOnly, blocked]);
  useEffect(() => {
    props.current = { value, onChange, onSave, onBlockedEdit };
    replace.current?.(value);
  }, [value, onChange, onSave, onBlockedEdit]);

  useEffect(() => {
    let cancelled = false;
    let destroy: (() => void) | undefined;
    setReady(false);
    setError(null);

    async function create() {
      const language = codeLanguageForPath(path);
      async function loadLanguage() {
        switch (language) {
          case "javascript":
          case "typescript":
          case "jsx":
          case "tsx":
            return (await import("@codemirror/lang-javascript")).javascript({
              typescript: language === "typescript" || language === "tsx",
              jsx: language === "jsx" || language === "tsx",
            });
          case "json":
            return (await import("@codemirror/lang-json")).json();
          case "css":
            return (await import("@codemirror/lang-css")).css();
          case "html":
            return (await import("@codemirror/lang-html")).html();
          case "markdown":
            return (await import("@codemirror/lang-markdown")).markdown();
          case "python":
            return (await import("@codemirror/lang-python")).python();
          case "sql":
            return (await import("@codemirror/lang-sql")).sql();
          case "yaml":
            return (await import("@codemirror/lang-yaml")).yaml();
          default:
            return [];
        }
      }
      const [state, view, commands, lang, search, highlight, syntax] = await Promise.all([
        import("@codemirror/state"),
        import("@codemirror/view"),
        import("@codemirror/commands"),
        import("@codemirror/language"),
        import("@codemirror/search"),
        import("@lezer/highlight"),
        loadLanguage(),
      ]);
      if (cancelled || !host.current) return;
      const { EditorView } = view;
      const { EditorState } = state;
      const separator = new state.Compartment();
      const editing = new state.Compartment();
      function blockEdit() {
        props.current.onBlockedEdit?.(editor.contentDOM);
        return true;
      }
      function editingExtensions() {
        const { readOnly, blocked } = mode.current;
        return [
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly || blocked),
          blocked ? [
            EditorView.contentAttributes.of({ "aria-readonly": "true" }),
            EditorView.domEventHandlers({
              keydown(event) {
                if (event.ctrlKey || event.metaKey || event.altKey) return false;
                return (event.key.length === 1 || ["Backspace", "Delete", "Enter"].includes(event.key)) && blockEdit();
              },
              paste: blockEdit,
              cut: blockEdit,
              drop: blockEdit,
              beforeinput(event) {
                return /^(insert|delete)/.test(event.inputType) && blockEdit();
              },
            }),
          ] : [],
          readOnly ? [] : [view.highlightActiveLineGutter(), view.highlightActiveLine()],
        ];
      }
      const external = state.Annotation.define<boolean>();
      const editor = new EditorView({
        parent: host.current,
        state: EditorState.create({
          doc: props.current.value,
          extensions: [
            view.lineNumbers(),
            editing.of(editingExtensions()),
            commands.history(),
            view.drawSelection(),
            lang.indentOnInput(),
            lang.bracketMatching(),
            search.highlightSelectionMatches(),
            lang.syntaxHighlighting(highlight.classHighlighter),
            // classHighlighter groups HTML tag names with types. Give tags their distinct palette color.
            lang.syntaxHighlighting(
              highlight.tagHighlighter([{ tag: highlight.tags.tagName, class: "tok-tagName" }]),
            ),
            syntax,
            view.keymap.of([
              ...commands.defaultKeymap,
              ...commands.historyKeymap,
              ...search.searchKeymap,
              commands.indentWithTab,
              {
                key: "Mod-s",
                preventDefault: true,
                run: () => {
                  props.current.onSave();
                  return true;
                },
              },
            ]),
            EditorView.contentAttributes.of({ "aria-label": "Code editor for " + displayCodePath(path.split("/").pop() ?? path) }),
            separator.of(EditorState.lineSeparator.of(detectLineSeparator(props.current.value))),
            EditorView.updateListener.of((update) => {
              if (update.docChanged && !update.transactions.some((tr) => tr.annotation(external))) {
                // sliceDoc serializes using the state's configured line separator.
                props.current.onChange(update.state.sliceDoc());
              }
            }),
            EditorView.theme({
              "&": {
                height: "100%",
                fontSize: "13px",
                background: "transparent",
                color: "var(--foreground)",
              },
              ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.6", overflow: "auto" },
              ".cm-content": { padding: "12px 0", caretColor: "var(--foreground)" },
              ".cm-gutters": { background: "transparent", border: "none", color: "var(--muted-foreground)" },
              ".cm-lineNumbers .cm-gutterElement": { padding: "0 12px", minWidth: "32px", opacity: ".55" },
              ".cm-activeLine": { background: "var(--code-active-line)" },
              ".cm-lineNumbers .cm-activeLineGutter": {
                background: "transparent",
                color: "var(--foreground)",
                opacity: "1",
              },
              "&.cm-focused": { outline: "none" },
              "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
                {
                  background: "color-mix(in oklab, var(--ring) 28%, transparent)",
                },
              ".cm-cursor": { borderLeftColor: "var(--foreground)" },
              ".cm-panels": {
                background: "var(--muted)",
                color: "var(--foreground)",
                borderColor: "var(--border)",
              },
              ".cm-panel.cm-search": { fontSize: "12px", padding: "6px 8px" },
              ".cm-search .cm-textfield, .cm-search .cm-button": {
                background: "transparent",
                border: "1px solid var(--border)",
                borderRadius: "6px",
                color: "var(--foreground)",
                font: "inherit",
                padding: "2px 6px",
              },
              ".cm-search button[name=close]": { color: "var(--muted-foreground)" },
            }),
          ],
        }),
      });
      replace.current = (text) => {
        if (editor.state.sliceDoc() === text) return;
        const lineBreak = detectLineSeparator(text);
        editor.dispatch({
          changes: { from: 0, to: editor.state.doc.length, insert: state.Text.of(text.split(lineBreak)) },
          effects: separator.reconfigure(EditorState.lineSeparator.of(lineBreak)),
          annotations: [external.of(true), state.Transaction.addToHistory.of(false)],
        });
      };
      let editContext: EventTarget | null | undefined;
      function listenForComposition() {
        editContext?.removeEventListener("textupdate", blockEdit);
        const content = editor.contentDOM as HTMLElement & { editContext?: EventTarget | null };
        editContext = mode.current.blocked ? content.editContext : null;
        editContext?.addEventListener("textupdate", blockEdit);
      }
      listenForComposition();
      destroy = () => {
        editContext?.removeEventListener("textupdate", blockEdit);
        editor.destroy();
      };
      function focusIfRequested() {
        if (mode.current.focusOnReady) {
          mode.current.focusOnReady = false;
          editor.focus();
        }
      }
      configureMode.current = () => {
        editor.dispatch({ effects: editing.reconfigure(editingExtensions()) });
        listenForComposition();
        focusIfRequested();
      };
      setReady(true);
      focusIfRequested();
    }
    void create().catch((cause: Error) => {
      if (!cancelled) {
        console.error("Couldn't open this file", cause);
        setError(codeLoadError);
      }
    });
    return () => {
      cancelled = true;
      configureMode.current = null;
      replace.current = null;
      destroy?.();
    };
  }, [path, attempt]);

  return (
    <div className="cm-camel h-full min-h-0 overflow-hidden">
      {error ? (
        <CodeViewState
          icon={CircleAlert}
          title="Couldn't open this file"
          description={error}
          action={
            <Button variant="outline" size="sm" onClick={() => setAttempt(attempt + 1)}>
              Try again
            </Button>
          }
        />
      ) : (
        !ready && <CodeEditorSkeleton />
      )}
      <div ref={host} className="h-full" />
    </div>
  );
}
