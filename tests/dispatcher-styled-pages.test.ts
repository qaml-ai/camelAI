import { describe, expect, it } from 'vitest';
import { renderAppDomainPage } from '../workers/dispatcher/src/app-domain-page';
import { error403Page, error404Page, errorResponse } from '../workers/dispatcher/src/error-pages';
import { RADIAL_GRID_CSS, RADIAL_GRID_MARKUP, RADIAL_GRID_SCRIPT } from '../workers/dispatcher/src/styled-page';

describe('dispatcher error pages', () => {
  const homeUrl = 'https://camelai.dev';

  it.each([
    [403, error403Page(homeUrl)],
    [404, error404Page(homeUrl)],
  ] as const)('reports %i to the preview before starting the shared grid', async (status, preset) => {
    const response = errorResponse(preset);
    expect(response.status).toBe(status);
    const html = await response.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(Array.from(doc.scripts, script => script.textContent.trim())).toEqual([
      expect.stringContaining(`window.parent.postMessage({type:'chiridion-preview-error',status:${status}},'*')`),
      RADIAL_GRID_SCRIPT,
    ]);
    expect(doc.scripts[0].textContent).toContain('if(window.parent!==window)');
    expect(html).toContain(RADIAL_GRID_MARKUP);
    expect(html).toContain(RADIAL_GRID_CSS);
    expect(doc.querySelector('link[rel="stylesheet"]')?.getAttribute('href')).toContain('&display=swap');
  });

  it('escapes the app name in the 404 description', async () => {
    const name = '<app "A&B">';
    const html = await errorResponse(error404Page(homeUrl, name)).text();
    expect(html).toContain('&lt;app &quot;A&amp;B&quot;&gt;');
    expect(html).not.toContain(name);
  });
});

describe('public app domain page', () => {
  const html = renderAppDomainPage();
  const doc = new DOMParser().parseFromString(html, 'text/html');

  function texts(selector: string) {
    return Array.from(doc.querySelectorAll(selector), element => element.textContent.replace(/\s+/g, ' ').trim());
  }

  it('keeps the published wording and heading structure', () => {
    expect(doc.title).toBe('camelai.app · Sites built by camelAI users');
    expect(texts('main .label')).toEqual(['camelai.app']);
    expect(texts('h1')).toEqual(['Sites built by camelAI users']);
    expect(texts('main .lede')).toEqual([
      'Every site at an address like name.camelai.app was built and published by someone using camelAI. camelAI hosts these sites but doesn’t make them.',
    ]);
    expect(texts('h2')).toEqual(['Report a site']);
    expect(texts('.report p')).toEqual([
      'If a site here is phishing, spreading malware, or harming people in another way, tell us what you saw. Include its address, or forward the message that led you there. We look into every report.',
      'Entered a password or card details? Change that password or call your bank now.',
      'Security researchers: report vulnerabilities in camelAI itself to security@camelai.app.',
    ]);
    expect(texts('a.btn')).toEqual(['Email abuse@camelai.app']);
    expect(texts('footer a')).toEqual(['About camelAI']);
  });

  it('links only to abuse reporting, security and camelAI, in order', () => {
    expect(Array.from(doc.querySelectorAll('a'), link => link.getAttribute('href'))).toEqual([
      'mailto:abuse@camelai.app?subject=Report%20a%20site%20on%20camelai.app',
      'mailto:security@camelai.app',
      'https://camelai.com/',
    ]);
  });

  it('includes the document landmarks, viewport and user preference rules', () => {
    expect(doc.documentElement.lang).toBe('en');
    expect(doc.querySelectorAll('main')).toHaveLength(1);
    expect(doc.querySelectorAll('footer')).toHaveLength(1);
    expect(doc.querySelector('meta[name="viewport"]')).not.toBeNull();
    expect(html).toMatch(/@media\s*\(prefers-color-scheme:\s*light\)/);
    expect(html).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  });

  it('keeps resources within APP_DOMAIN_CSP and inlines the favicon', () => {
    expect(doc.querySelector('img, iframe, [src]')).toBeNull();
    expect(doc.querySelector('link[rel="icon"]')?.getAttribute('href')).toMatch(/^data:image\/svg\+xml,/);
    const hosts = ['fonts.googleapis.com', 'fonts.gstatic.com', 'camelai.com'];
    for (const [url] of html.matchAll(/https?:\/\/[^\s"'<>)]*/gi)) {
      if (url === 'http://www.w3.org/2000/svg') continue;
      expect(hosts, url).toContain(new URL(url).hostname);
    }
  });
});
