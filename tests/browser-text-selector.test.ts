import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseTextSelector, queryBrowserText } from '../workers/main/src/browser-text-selector';

describe('browser text selectors', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <input type="checkbox" value="English">
      <input type="password" value="English">
      <button hidden>English</button>
      <button id="en"><span>English   (US)</span></button>
      <a style="visibility:hidden">English</a>
      <button>English (UK)</button>
      <label for="name"><span>Your name</span></label><input id="name" value="Alex">
      <select id="lang"><option>French</option><option>German</option></select>
    `;
    // jsdom has no layout. Give rendered nodes a box and their fixture text.
    for (const el of document.querySelectorAll<HTMLElement>('body, body *')) {
      if (el.hidden || el.tagName === 'OPTION') continue;
      vi.spyOn(el, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList);
      el.innerText = el.textContent ?? '';
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it('picks the smallest visible match, normalizes whitespace and preserves a CSS target', () => {
    expect(queryBrowserText(parseTextSelector('text=english (us)')!, 'first')).toBe(document.querySelector('#en span'));
    expect(queryBrowserText(parseTextSelector('button:has-text("English")')!, 'first')).toBe(document.querySelector('#en'));
    expect(queryBrowserText(parseTextSelector("getByText('English')")!, 'count')).toBe(2);
    expect(queryBrowserText(parseTextSelector('text/English')!, 'hidden')).toBe(false);
    expect(queryBrowserText(parseTextSelector('text=Missing')!, 'hidden')).toBe(true);
  });

  it('resolves a visible label, input value or selected option to a form control', () => {
    expect(queryBrowserText(parseTextSelector('text=Your name')!, 'control')).toBe(document.querySelector('#name'));
    expect(queryBrowserText(parseTextSelector('text=Alex')!, 'control')).toBe(document.querySelector('#name'));
    expect(queryBrowserText(parseTextSelector('text=French')!, 'control')).toBe(document.querySelector('#lang'));
  });

  it('finds text in open shadow roots', () => {
    const host = document.body.appendChild(document.createElement('div'));
    const button = host.attachShadow({ mode: 'open' }).appendChild(document.createElement('button'));
    button.innerText = 'Shadow action';
    vi.spyOn(button, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList);
    expect(queryBrowserText(parseTextSelector('text=Shadow action')!, 'first')).toBe(button);
  });

  it('keeps quoted text literal and leaves CSS and native XPath alone', () => {
    expect(parseTextSelector(String.raw`button:has-text("Say \"Hi\"")`)).toEqual({ css: 'button', text: 'Say "Hi"' });
    expect(parseTextSelector('text="English"')).toEqual({ text: 'English' });
    expect(parseTextSelector('[data-label="text=English"]')).toBeNull();
    expect(parseTextSelector('xpath=//button')).toBeNull();
    expect(parseTextSelector('[title=":has-text(foo)"]')).toBeNull();
  });

  it.each(['text=', 'text=/English/i', 'button:has-text(English)', 'getByText(/English/)', 'role=button'])(
    'suggests supported syntax for %s',
    selector => expect(() => parseTextSelector(selector)).toThrow(/CSS.*text=English.*:has-text/),
  );
});
