import { fontStylesheetLinks, RADIAL_GRID_CSS, RADIAL_GRID_MARKUP, RADIAL_GRID_SCRIPT } from './styled-page';

/**
 * The public page at the bare platform app domain (camelai.app): what the
 * domain is and how to report a site hosted on it. It has no dynamic content.
 * Wording is owned by the product team: change it only on their request.
 */

/** The camel from the camelAI logo (public/favicon.svg), drawn in currentColor. */
const CAMEL_GLYPH_PATH =
  'M155.243 83.3326C147.854 84.7499 141.247 88.1921 135.422 93.7458C134.002 95.1052 132.756 96.2044 132.64 96.2044C132.553 96.2044 131.51 95.2499 130.351 94.0928C127.511 91.2871 125.077 89.7251 121.802 88.6838C113.543 86.0227 104.589 89.6673 100.792 97.2168C99.2855 100.254 98.7059 103.956 99.1406 107.861C100.039 115.671 104.589 121.225 111.833 123.365C113.456 123.857 118.382 124.841 119.165 124.841C119.947 124.841 119.947 124.956 115.514 149.716C112.674 165.51 110.877 179.307 110.153 190.935C109.138 206.873 110.761 224.142 114.354 236.493C115.861 241.584 116.035 242.133 117.687 246.472C121.251 255.931 125.743 263.972 132.002 272.071C135.364 276.41 138.233 279.592 146.695 288.269C155.156 296.976 156.576 298.596 159.764 303.455C163.908 309.732 167.212 317.05 169.298 324.571C171.993 334.203 172.805 339.93 174.34 359.281C175.181 370.042 175.326 371.025 176.63 373.744C178.021 376.608 179.093 377.967 181.266 379.529C185.613 382.595 187.729 382.971 201.146 383C210.303 383 211.665 382.942 213.607 382.451C220.069 380.802 223.749 377.446 225.459 371.575C225.98 369.752 226.357 367.178 227.227 358.847C230.211 330.732 232.182 320.608 236.268 312.422C240.934 303.137 249.279 296.311 258.437 294.344C266 292.724 273.1 293.649 279.562 297.063C288.806 301.98 294.805 310.339 297.239 321.707C298.572 328.013 299.5 337.182 300.253 351.616C301.122 368.74 301.325 370.244 302.919 373.599C304.513 376.897 306.744 379.124 310.106 380.802C314.279 382.827 315.467 383 327.058 383C338.476 383 338.94 382.942 343.373 380.831C346.358 379.413 348.995 376.897 350.357 374.207C351.777 371.459 352.299 368.277 353.139 358.124C355.342 330.819 358.558 309.645 363.977 286.36C365.223 281.096 367.049 269.959 367.658 264.261C368.179 259.112 368.092 249.625 367.484 243.869C366.73 236.984 364.673 228.625 362.094 222.117C356.646 208.348 346.271 193.596 331.84 179.22C325.088 172.452 319.872 168.547 312.656 164.787C304.252 160.419 296.254 158.568 285.764 158.597C271.129 158.626 260.407 162.125 249.048 170.63C243.223 174.968 238.441 179.77 228.936 190.791C217.461 204.125 213.636 207.567 207.318 210.171C204.362 211.414 201.551 211.964 198.248 211.964C194.597 211.935 191.67 211.299 188.685 209.852C185.41 208.233 181.875 204.762 180.078 201.348C177.963 197.299 177.528 195.274 177.528 188.91C177.528 184.051 177.615 183.096 178.224 180.667C179.296 176.444 181.846 170.832 183.932 168.055C185.787 165.597 187.468 163.948 194.162 157.989C197.668 154.836 200.624 152.175 200.711 152.031C200.798 151.886 201.754 152.117 202.826 152.522C210.622 155.473 213.143 156.08 218.388 156.283C222.01 156.398 223.199 156.34 225.488 155.849C230.298 154.865 233.834 153.13 236.761 150.295C245.02 142.369 246.613 127.299 240.354 115.874C237.224 110.089 232.646 105.692 227.082 103.002C223.923 101.469 221.894 100.775 218.098 99.9358C215.403 99.3573 214.302 99.2994 201.957 99.1837L188.714 99.0391L187.931 97.7085C184.106 91.0846 176.398 85.502 168.69 83.7375C165.299 82.9566 158.373 82.7541 155.243 83.3326Z';

/** The camelAI favicon, inline so the page makes no request beyond its fonts. */
const FAVICON_DATA_URI = 'data:image/svg+xml,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 466 466"><rect width="466" height="466" rx="120"/><path fill="#fff" d="${CAMEL_GLYPH_PATH}"/></svg>`,
);

const APP_DOMAIN_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#fafafa" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#111113" media="(prefers-color-scheme: dark)">
<title>camelai.app · Sites built by camelAI users</title>
<link rel="icon" href="${FAVICON_DATA_URI}" type="image/svg+xml">
${fontStylesheetLinks('optional')}
<style>
:root{
  color-scheme:dark;
  --bg:#111113;
  --ink:#fafafa;
  --text:#a1a1aa;
  --muted:#8b8b94;
  --line:rgba(255,255,255,.1);
  --line-strong:rgba(255,255,255,.42);
  --panel:rgba(24,24,27,.84);
  --panel-shadow:0 1px 0 rgba(255,255,255,.04) inset,0 24px 48px -24px rgba(0,0,0,.6);
  --badge:rgba(255,255,255,.04);
  --btn-bg:#fafafa;--btn-fg:#111113;--btn-hover:#e4e4e7;
  --ring:#fafafa;
  --grid-ink:250,250,250;--grid-opacity:.3;
}
@media (prefers-color-scheme:light){
  :root{
    color-scheme:light;
    --bg:#fafafa;
    --ink:#111113;
    --text:#52525b;
    --muted:#63636b;
    --line:rgba(17,17,19,.1);
    --line-strong:rgba(17,17,19,.4);
    --panel:rgba(255,255,255,.9);
    --panel-shadow:0 1px 2px rgba(17,17,19,.04),0 24px 48px -28px rgba(17,17,19,.18);
    --badge:#fff;
    --btn-bg:#111113;--btn-fg:#fafafa;--btn-hover:#27272a;
    --ring:#111113;
    --grid-ink:17,17,19;--grid-opacity:.26;
  }
}
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{
  min-height:100vh;min-height:100dvh;
  background:var(--bg);color:var(--text);
  font-family:'Figtree',ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;
  font-size:1rem;line-height:1.6;
  -webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;
}
${RADIAL_GRID_CSS}

.page{
  position:relative;z-index:1;
  display:flex;flex-direction:column;
  min-height:100vh;min-height:100dvh;
  padding:2.5rem;
}
main{flex:1 0 auto;display:flex;align-items:center;width:100%;max-width:66rem;margin:0 auto}
.layout{
  display:grid;grid-template-columns:minmax(0,1fr) minmax(0,25.5rem);
  align-items:center;gap:clamp(3rem,7vw,6.5rem);width:100%;
}

.brand{margin-bottom:.875rem}
.badge{
  flex:none;width:3.5rem;height:3.5rem;display:grid;place-items:center;
  border-radius:9999px;border:1px solid var(--line);background:var(--badge);
  color:var(--ink);margin-bottom:1.75rem;
}
.badge svg{width:1.625rem;height:1.625rem}
.label{
  font-family:'Geist Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  font-size:.75rem;font-weight:500;line-height:1.4;letter-spacing:.1em;text-transform:uppercase;
  color:var(--muted);
}
h1{
  font-family:ui-serif,Georgia,Cambria,'Times New Roman',Times,serif;
  font-style:italic;font-weight:400;
  font-size:clamp(2.25rem,1.5rem + 3vw,3.5rem);line-height:1.08;letter-spacing:-.01em;
  color:var(--ink);margin-bottom:1.25rem;text-wrap:balance;
}
.lede{font-size:1.0625rem;line-height:1.6;max-width:31rem;text-wrap:pretty}
.addr{
  font-family:'Geist Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  font-size:.9em;color:var(--ink);white-space:nowrap;
}

.report{
  border:1px solid var(--line);border-radius:1rem;
  background:var(--panel);box-shadow:var(--panel-shadow);
  padding:2rem;
}
.report h2{
  font-size:1.25rem;font-weight:600;line-height:1.3;letter-spacing:-.005em;
  color:var(--ink);margin-bottom:.625rem;
}
.report p{font-size:1rem;line-height:1.6;text-wrap:pretty}
.btn{
  display:flex;align-items:center;justify-content:center;gap:.625rem;
  width:100%;min-height:3rem;margin-top:1.5rem;padding:.75rem 1.25rem;
  border:1px solid transparent;border-radius:.625rem;
  background:var(--btn-bg);color:var(--btn-fg);
  font-size:.9375rem;font-weight:600;line-height:1.3;text-decoration:none;
  transition:background-color 150ms ease;
}
.btn:hover{background:var(--btn-hover)}
.btn svg{width:1.125rem;height:1.125rem;flex:none}
.report .hint{margin-top:.75rem;font-size:.8125rem;line-height:1.55;color:var(--text)}
.report .aside{
  margin-top:1.5rem;padding-top:1.25rem;border-top:1px solid var(--line);
  font-size:.8125rem;line-height:1.55;color:var(--muted);
}
.aside a{
  color:var(--ink);white-space:nowrap;
  text-decoration:underline;text-decoration-color:var(--line-strong);
  text-decoration-thickness:1px;text-underline-offset:.2em;
}
.aside a:hover{text-decoration-color:currentColor}

footer{width:100%;max-width:66rem;margin:0 auto;padding-top:2.5rem;font-size:.875rem;line-height:1.4}
footer a{display:inline-flex;align-items:center;gap:.375rem;color:var(--muted);text-decoration:none}
footer a:hover{color:var(--ink)}
footer svg{width:.875rem;height:.875rem;flex:none}

a:focus-visible{outline:2px solid var(--ring);outline-offset:3px;border-radius:.25rem}
.btn:focus-visible{border-radius:.625rem}

@media (max-width:960px){
  .page{padding:1.25rem 1.25rem 1.5rem}
  main{align-items:flex-start}
  .layout{grid-template-columns:minmax(0,1fr);gap:1.75rem}
  .brand{display:flex;align-items:center;gap:.875rem;margin-bottom:1.25rem}
  .badge{width:2.5rem;height:2.5rem;margin:0}
  .badge svg{width:1.25rem;height:1.25rem}
  h1{font-size:clamp(2.125rem,1.5rem + 3vw,2.75rem);margin-bottom:1rem}
  .lede{font-size:1rem;line-height:1.6}
  .report{padding:1.5rem}
  footer{padding-top:2rem}
}
@media (max-width:400px){
  h1{font-size:2rem}
}
@media (max-width:360px){
  .page{padding:1.25rem 1rem}
  .report{padding:1.25rem 1.125rem}
  .btn{padding:.75rem .875rem;gap:.5rem}
}
@media (prefers-reduced-motion:reduce){.btn{transition:none}}
@media print{#bg-wrap{display:none}}
</style>
</head>
<body>
${RADIAL_GRID_MARKUP}
<div class="page">
  <main>
    <div class="layout" data-calm>
      <div class="intro">
        <div class="brand">
          <div class="badge" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" viewBox="82 82 302 302" fill="currentColor"><path d="${CAMEL_GLYPH_PATH}"/></svg></div>
          <p class="label">camelai.app</p>
        </div>
        <h1>Sites built by camelAI users</h1>
        <p class="lede">Every site at an address like <span class="addr">name.camelai.app</span> was built and published by someone using camelAI. camelAI hosts these sites but doesn’t make them.</p>
      </div>
      <section class="report" aria-labelledby="report-title">
        <h2 id="report-title">Report a site</h2>
        <p>If a site here is phishing, spreading malware, or harming people in another way, tell us what you saw. Include its address, or forward the message that led you there. We look into every report.</p>
        <a class="btn" href="mailto:abuse@camelai.app?subject=Report%20a%20site%20on%20camelai.app"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>Email abuse@camelai.app</a>
        <p class="hint">Entered a password or card details? Change that password or call your bank now.</p>
        <p class="aside">Security researchers: report vulnerabilities in camelAI itself to <a href="mailto:security@camelai.app">security@camelai.app</a>.</p>
      </section>
    </div>
  </main>
  <footer>
    <a href="https://camelai.com/" data-calm>About camelAI<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 7h10v10"/><path d="M7 17 17 7"/></svg></a>
  </footer>
</div>
<script>
${RADIAL_GRID_SCRIPT}
</script>
</body>
</html>`;

export function renderAppDomainPage(): string {
  return APP_DOMAIN_PAGE;
}
