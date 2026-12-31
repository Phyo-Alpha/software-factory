#!/usr/bin/env node
// Draws the README pictures: docs/hero.svg and docs/flow.svg.
//   node docs/readme-art.mjs
// The sprites are embedded, because GitHub shows an SVG without loading other files.
import { readFileSync, writeFileSync } from 'node:fs';

const art = (name) => readFileSync(new URL(`../factory/world/art/${name}.png`, import.meta.url));

/** A sprite `h` high, standing with its feet at (cx, bottom). */
function sprite(name, cx, bottom, h, attrs = '') {
  const png = art(name);
  const w = (png.readUInt32BE(16) / png.readUInt32BE(20)) * h;
  const href = `data:image/png;base64,${png.toString('base64')}`;
  return `<image ${attrs} x="${(cx - w / 2).toFixed(1)}" y="${bottom - h}" width="${w.toFixed(1)}" height="${h}" href="${href}"/>`;
}

const FONT = `font-family="Segoe UI, -apple-system, BlinkMacSystemFont, Helvetica, Arial, sans-serif"`;
const text = (x, y, size, fill, value, attrs = '') =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" text-anchor="middle" ${attrs}>${value}</text>`;
const BOLD = 'font-weight="700"';

const C = {
  text: '#f0f3f6', muted: '#a3adb9', line: '#323a46', card: '#1b212a',
  blue: '#58a6ff', green: '#3fb950', amber: '#e3a52b', red: '#ff6b63', purple: '#b391ff',
};

function svg(w, h, label, body, css = '') {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${label}" ${FONT}>
<style>${css}
@media (prefers-reduced-motion: reduce) { * { animation: none !important } }</style>
${body}
</svg>
`;
}

// ---- Banner: the crew in front of the village ----
function hero() {
  const W = 1000;
  const H = 360;
  const GROUND = 306;
  const crew = ['intake', 'researcher', 'planner', 'spec-writer', 'builder', 'orchestrator', 'reviewer-security', 'reviewer-code', 'reviewer-ux', 'reviewer-ui', 'approver'];
  // Kept clear of the title, which spans the middle.
  const stars = Array.from({ length: 70 }, (_, i) => ({ x: (i * 211 + 37) % W, y: (i * 67 + 13) % 170, i }))
    .filter(({ x, y }) => y < 32 || x < 190 || x > W - 190)
    .map(({ x, y, i }) => `<circle cx="${x}" cy="${y}" r="${i % 5 === 0 ? 1.6 : 0.9}" fill="#fff" opacity="${0.25 + (i % 4) * 0.15}"/>`);
  const body = [
    `<defs>
<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0d1430"/><stop offset=".55" stop-color="#3a2f6b"/><stop offset="1" stop-color="#d9805a"/></linearGradient>
<linearGradient id="grass" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3f7a45"/><stop offset="1" stop-color="#1f4630"/></linearGradient>
<clipPath id="frame"><rect width="${W}" height="${H}" rx="18"/></clipPath></defs>`,
    `<g clip-path="url(#frame)"><rect width="${W}" height="${H}" fill="url(#sky)"/>`,
    ...stars,
    `<path d="M0 250 Q140 196 300 240 T620 226 T1000 238 V${H} H0Z" fill="#2b2a55" opacity=".75"/>`,
    `<rect y="262" width="${W}" height="98" fill="url(#grass)"/>`,
    sprite('place-forge', 92, 284, 132),
    sprite('place-tavern', 908, 284, 136),
    sprite('place-market', 300, 284, 66),
    sprite('place-square', 690, 284, 72),
    text(W / 2, 92, 58, '#fff', 'Software Factory', `${BOLD} letter-spacing="-1"`),
    text(W / 2, 130, 21, '#dfe3ff', 'You bring the idea. A crew of AI agents ships it.'),
    ...crew.map((name, i) =>
      sprite(`hero-${name}`, 130 + i * 74, GROUND + (i % 2) * 20, 82, `class="bob" style="animation-delay:-${(i * 0.37).toFixed(2)}s"`)),
    '</g>',
  ].join('\n');
  return svg(W, H, 'Software Factory: you bring the idea, a crew of AI agents ships it', body,
    '@keyframes bob { 50% { transform: translateY(-4px) } } .bob { animation: bob 2.4s ease-in-out infinite }');
}

// ---- Flow chart: one issue job ----
const card = (x, y, w, h, stroke, attrs = '') =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${C.card}" stroke="${stroke}" stroke-width="1.5" ${attrs}/>`;
const badge = (x, y, n) => `<circle cx="${x}" cy="${y}" r="13" fill="${C.blue}"/>${text(x, y + 5, 14, '#0b1220', n, BOLD)}`;
const arrow = (d, color, attrs = '') =>
  `<path d="${d}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" marker-end="url(#${color.slice(1)})" ${attrs}/>`;
const label = (x, y, color, value) => text(x, y, 13, color, value, BOLD);

function agent(x, y, w, n, name, title, note, stroke = C.line, attrs = '') {
  const cx = x + w / 2;
  return [
    card(x, y, w, 160, stroke, attrs),
    sprite(name, cx, y + 90, 76),
    text(cx, y + 116, 17, C.text, title, BOLD),
    text(cx, y + 138, 13, C.muted, note),
    n ? badge(x + 4, y + 4, n) : '',
  ].join('\n');
}

function flow() {
  const W = 1000;
  const H = 740;
  const markers = [C.blue, C.green, C.amber, C.red, C.muted].map((color) =>
    `<marker id="${color.slice(1)}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto"><path d="M0 0 10 5 0 10Z" fill="${color}"/></marker>`);
  const reviewers = [['security', 'Security'], ['code', 'Code'], ['ux', 'UX'], ['ui', 'UI']];
  const body = [
    `<defs>${markers.join('')}</defs>`,
    `<rect x=".75" y=".75" width="${W - 1.5}" height="${H - 1.5}" rx="18" fill="#10141a" stroke="${C.line}" stroke-width="1.5"/>`,

    // Row 1: from issue to code
    card(18, 40, 122, 66, C.blue),
    text(79, 68, 17, C.text, 'Your idea', BOLD),
    text(79, 90, 13, C.muted, '/factory propose'),
    arrow('M79 106 V126', C.blue),
    card(18, 134, 122, 68, C.line),
    text(79, 163, 17, C.text, 'Issue', BOLD),
    text(79, 185, 13, C.muted, 'Claude writes it'),
    arrow('M140 168 H172', C.blue, 'class="go"'),
    agent(180, 88, 150, 1, 'hero-intake', 'Intake', 'is it buildable?'),
    arrow('M330 168 H372', C.blue, 'class="go"'),
    agent(380, 88, 150, 2, 'hero-researcher', 'Researcher', 'only when needed', C.purple, 'stroke-dasharray="6 5"'),
    arrow('M530 168 H572', C.blue, 'class="go"'),
    agent(580, 88, 150, 3, 'hero-spec-writer', 'Spec writer', 'testable criteria'),
    arrow('M730 168 H782', C.blue, 'class="go"'),
    agent(790, 88, 180, 4, 'hero-builder', 'Builder', 'tests first'),
    arrow('M255 88 V54 H655 V80', C.muted, 'stroke-dasharray="5 5"'),
    label(455, 44, C.muted, 'no research needed'),

    // Intake says no
    arrow('M255 248 V276', C.muted),
    card(150, 284, 210, 54, C.line),
    text(255, 307, 13, C.amber, 'Unclear: asks the author', BOLD),
    text(255, 326, 13, C.red, 'Not a fit: declined', BOLD),

    // The loop
    arrow('M925 248 V392', C.blue, 'class="go"'),
    arrow('M878 400 V256', C.red),
    label(903, 364, C.red, 'FAIL'),
    agent(790, 400, 180, 5, 'prop-training-dummy', 'Checks gate', 'lint, model, tests'),
    arrow('M790 480 H738', C.green, 'class="go"'),
    label(761, 468, C.green, 'PASS'),
    card(330, 384, 400, 192, C.line),
    badge(334, 388, 6),
    text(530, 414, 17, C.text, 'Reviews, all at once', BOLD),
    ...reviewers.flatMap(([id, name], i) => [
      sprite(`hero-reviewer-${id}`, 386 + i * 96, 512, 80),
      text(386 + i * 96, 535, 15, C.text, name, BOLD),
    ]),
    text(530, 560, 13, C.muted, 'UX and UI are skipped on server-only changes'),
    arrow('M630 384 V318 H838 V256', C.amber),
    label(728, 308, C.amber, 'CHANGES (max 2 rounds)'),
    arrow('M330 480 H258', C.green, 'class="go"'),
    label(294, 468, C.green, 'ALL PASS'),
    agent(80, 400, 170, 7, 'hero-approver', 'Approver', 'safe to merge?'),

    // Outcomes
    arrow('M140 560 V622', C.green, 'class="go"'),
    label(184, 604, C.green, 'APPROVE'),
    arrow('M225 560 V596 H740 V622', C.amber),
    label(482, 614, C.amber, 'ESCALATE'),
    card(30, 630, 440, 84, C.green),
    sprite('prop-flag', 76, 702, 60),
    text(274, 667, 18, C.text, 'Merged', BOLD),
    text(274, 690, 13, C.muted, 'PR opens, CI passes, branch lands'),
    card(520, 630, 450, 84, C.amber),
    sprite('prop-alert', 566, 702, 60),
    text(768, 667, 18, C.text, 'Your call', BOLD),
    text(768, 690, 13, C.muted, 'PR waits: /factory approve or rework'),
  ].join('\n');
  return svg(W, H, 'How an idea becomes merged code: Claude interviews you and writes the issue, then intake, optional research, spec, build, checks gate, four parallel reviews, approver, then merged or handed to you', body,
    '@keyframes go { to { stroke-dashoffset: -28 } } .go { stroke-dasharray: 9 5; animation: go 1.4s linear infinite }');
}

for (const [name, draw] of [['hero', hero], ['flow', flow]]) {
  writeFileSync(new URL(`./${name}.svg`, import.meta.url), draw());
}
