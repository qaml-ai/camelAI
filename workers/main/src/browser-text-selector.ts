// @cloudflare/puppeteer 1.1.0 synthesizes TextQueryHandler.querySelector
// with new Function in the Worker. Pass literal data to a static page
// function instead, and act on the returned element without re-querying it.
export const TEXT_SELECTOR_HELP = 'Use CSS, text=English, getByText("English"), or button:has-text("English").';

type TextSelector = { css?: string; text: string };

export function parseTextSelector(selector: string): TextSelector | null {
  const input = selector.trim();
  let css: string | undefined;
  let text: string;
  if (/^text[=/]/.test(input)) {
    text = input.slice(5).trim();
    if (/^\/.*\/[a-z]*$/i.test(text)) throw new Error(`Use literal text. ${TEXT_SELECTOR_HELP}`);
    if (/^(['"])[\s\S]*\1$/.test(text)) text = text.slice(1, -1);
  } else {
    const match = /^(?:getByText|(.+?):has-text)\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\)$/.exec(input);
    if (!match) {
      // Leave native Puppeteer selectors and CSS attribute literals intact.
      const syntax = input.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '');
      if (/^(?:page\.)?getBy\w+\(|:has-text\(|^\w+=/.test(syntax) && !/^(aria|xpath|pierce)=/.test(input)) {
        throw new Error(`Unsupported selector. ${TEXT_SELECTOR_HELP}`);
      }
      return null;
    }
    css = match[1]?.trim();
    text = match[2].slice(1, -1).replace(/\\(['"\\])/g, '$1');
  }
  if (!text.trim()) throw new Error(`Text must be non-empty. ${TEXT_SELECTOR_HELP}`);
  return { css, text };
}

// Serialized by Puppeteer. Keep this self-contained and pass text as data.
export function queryBrowserText(
  { css, text }: TextSelector,
  mode: 'first' | 'control' | 'hidden' | 'count',
) {
  function visibleText(el: Element) {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      // A checkbox value or a masked password isn't visible text.
      if (el instanceof HTMLInputElement && !/^(text|search|email|tel|url|number|button|submit|reset)$/.test(el.type)) return '';
      return el.value || el.placeholder;
    }
    if (el instanceof HTMLSelectElement) return el.selectedOptions[0]?.label;
    return el instanceof HTMLElement ? el.innerText : el.textContent;
  }

  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
  const needle = normalize(text);
  const matches: Element[] = [];
  const candidates = [...document.querySelectorAll(css ?? 'body, body *')];
  for (const el of candidates) {
    if (!css && el.shadowRoot) {
      for (const child of el.shadowRoot.querySelectorAll('*')) candidates.push(child);
    }
    const value = visibleText(el);
    if (value && normalize(value).includes(needle)
      && el.getClientRects().length && getComputedStyle(el).visibility === 'visible') {
      matches.push(el);
    }
  }

  // In document order, a matching descendant immediately follows its
  // matching ancestor. A scoped :has-text keeps the requested element.
  const results = css ? matches : matches.filter((el, i) => !el.contains(matches[i + 1] ?? null));
  if (mode === 'count') return results.length;
  if (mode === 'hidden') return results.length === 0;
  const first = results[0];
  if (mode === 'control') return first?.closest('label')?.control ?? first ?? null;
  return first ?? null;
}
