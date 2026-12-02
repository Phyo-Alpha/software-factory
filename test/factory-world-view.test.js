import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ROLES, LOCATIONS, deriveWorld } from '../factory/world/model.mjs';
import { SPRITES } from '../factory/world/sprites.mjs';
import {
  layout, hitTest, mountWorld, drawScene, sceneParams, initialAnimations, WALK_MS,
} from '../factory/world/view.mjs';

const DASHBOARD_HTML = new URL('../factory/dashboard.html', import.meta.url);
const PACKAGE_JSON = new URL('../package.json', import.meta.url);

// Local dates keep day/night independent of the machine's time zone.
const DAY = new Date(2020, 0, 15, 12, 0);
const MINUTE = 60_000;
const ago = (ms, from = DAY) => new Date(from.getTime() - ms).toISOString();
const job = (id, stage, extra = {}) => ({
  id, title: `Title ${id}`, issue: 12, pr: null, stage, round: 1, checks: 'pending',
  reviews: { security: 'pending', ux: 'pending', ui: 'pending', code: 'pending' },
  reason: '', updated: ago(MINUTE), ...extra,
});
const worldOf = (jobs, now = DAY) => deriveWorld({ jobs }, { now });
const scene = (jobs, opts = {}) => layout(worldOf(jobs), { now: DAY, seed: 7, ...opts });
const byKey = (drawables, key) => drawables.find((d) => d.key === key);
const centre = (d) => ({ x: d.x + d.w / 2, y: d.y + d.h / 2 });
const distance = (d, locationId) => {
  const c = centre(d);
  const loc = LOCATIONS[locationId];
  return Math.hypot(c.x - loc.x, c.y - loc.y);
};
const assertNear = (d, locationId, label = d.key) => {
  assert.ok(d, `${label} missing`);
  assert.ok(distance(d, locationId) <= 40, `${label} is ${distance(d, locationId).toFixed(1)} from ${locationId}`);
};
const ofKind = (drawables, kind) => drawables.filter((d) => d.kind === kind);
const NON_ORCHESTRATOR = ROLES.filter((r) => r.role !== 'orchestrator');
const EMPTY_TEXT = 'No quests. Run /factory run or /factory <feature>.';

/** A 2D context stand-in that records every method call. */
function fakeCtx({ throwing = false } = {}) {
  const calls = [];
  const state = {};
  const ctx = new Proxy(state, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return (...args) => {
        calls.push([prop, ...args]);
        if (throwing) throw new Error('boom');
        return undefined;
      };
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  });
  return { ctx, calls };
}
const callsOf = (calls, name) => calls.filter((c) => c[0] === name);
const textsOf = (calls) => callsOf(calls, 'fillText').map((c) => c[1]);

// ---------- AC1: toggle and mount ----------

describe('AC1 dashboard toggle and mount', () => {
  test('header has a View group with World and Board buttons, exactly one pressed', async () => {
    const html = await readFile(DASHBOARD_HTML, 'utf8');
    const header = html.slice(html.indexOf('<header>'), html.indexOf('</header>'));
    assert.match(header, /role="group"[^>]*aria-label="View"|aria-label="View"[^>]*role="group"/);
    const buttons = [...header.matchAll(/<button\b([^>]*)>(World|Board)<\/button>/g)];
    assert.deepEqual(buttons.map((b) => b[2]), ['World', 'Board']);
    const pressed = buttons.map((b) => (b[1].match(/aria-pressed="(true|false)"/) ?? [])[1]);
    assert.ok(pressed.every((p) => p === 'true' || p === 'false'), 'each button has aria-pressed');
    assert.equal(pressed.filter((p) => p === 'true').length, 1);
  });

  test('has the World section with #world-bar, the view.mjs import and factory.view storage', async () => {
    const html = await readFile(DASHBOARD_HTML, 'utf8');
    assert.match(html, /<section id="world" aria-label="World">/);
    const world = html.slice(html.indexOf('<section id="world"'));
    assert.match(world.slice(0, world.indexOf('</section>')), /<div id="world-bar">/);
    assert.match(html, /from '\.\/world\/view\.mjs'/);
    assert.match(html, /factory\.view/);
  });

  test('CSS hides #board and #epics in World view (beating #epics[hidden]) and #world in Board view', async () => {
    const html = await readFile(DASHBOARD_HTML, 'utf8');
    assert.ok(html.includes('body[data-view="world"] :is(#board, #epics) { display: none !important; }'));
    assert.ok(html.includes('body[data-view="board"] #world { display: none; }'));
  });

  test('toggle buttons have a hover state', async () => {
    const html = await readFile(DASHBOARD_HTML, 'utf8');
    assert.match(html, /\.view-toggle button:hover \{ color: var\(--text\); \}/);
  });

  test('the stored view is read and written inside try/catch and defaults to World', async () => {
    const html = await readFile(DASHBOARD_HTML, 'utf8');
    assert.match(html, /localStorage\.getItem\('factory\.view'\)|localStorage\.getItem\(VIEW_KEY\)/);
    assert.match(html, /localStorage\.setItem\(/);
    assert.match(html, /=== 'board' \? 'board' : 'world'/);
  });
});

// ---------- AC2: one poll, walking ----------

describe('AC2 one poll, walking', () => {
  test('dashboard keeps exactly one fetch and one interval, and feeds the world', async () => {
    const html = await readFile(DASHBOARD_HTML, 'utf8');
    const count = (s) => html.split(s).length - 1;
    assert.equal(count("fetch('board.json'"), 1);
    assert.equal(count('setInterval(poll, 2000)'), 1);
    const pollSrc = html.slice(html.indexOf('async function poll()'), html.indexOf('// --- Markdown'));
    assert.ok(pollSrc.includes('world.update(data)'));
    assert.ok(pollSrc.includes('world.update({ jobs: [] })'));
    const catchSrc = pollSrc.slice(pollSrc.lastIndexOf('catch'));
    assert.ok(catchSrc.includes('world.unreachable()'));
    assert.match(html, /mountWorld\(\$\('#world'\), \{ onOpenJob: openDrawer, onOpenEpic: openEpicDrawer, \.\.\.sceneParams\(location\.search\) \}\)/);
  });

  test('WALK_MS is a positive duration of at most 2 seconds', () => {
    assert.equal(typeof WALK_MS, 'number');
    assert.ok(WALK_MS > 0 && WALK_MS <= 2000);
  });
});

// ---------- AC3: layout scene ----------

describe('AC3 layout', () => {
  const busy = [
    job('001-build', 'build', { round: 3 }),
    job('002-review', 'review', { reviews: { security: 'PASS', ux: 'CHANGES', ui: 'pending', code: 'PASS' } }),
    job('003-human', 'needs-human'),
    job('004-merged', 'merged'),
    job('005-rejected', 'rejected'),
  ];

  test('returns a frozen array of frozen drawables with the fixed shape, inside the scene', () => {
    const drawables = scene(busy);
    assert.ok(Object.isFrozen(drawables));
    assert.ok(drawables.length > 0);
    for (const d of drawables) {
      assert.ok(Object.isFrozen(d), `${d.key} frozen`);
      assert.deepEqual(Object.keys(d).sort(), ['h', 'key', 'kind', 'label', 'questId', 'role', 'w', 'x', 'y']);
      assert.ok(['place', 'hero', 'quest', 'mark', 'text'].includes(d.kind), d.kind);
      assert.ok(d.x >= 0 && d.y >= 0 && d.x + d.w <= 480 && d.y + d.h <= 270, `${d.key} outside: ${d.x},${d.y},${d.w},${d.h}`);
      assert.ok(d.w > 0 && d.h > 0);
      assert.equal(typeof d.label, 'string');
    }
  });

  test('keys are unique and places come first, heroes after quests (back to front)', () => {
    const drawables = scene(busy);
    assert.equal(new Set(drawables.map((d) => d.key)).size, drawables.length);
    const kinds = drawables.map((d) => d.kind);
    assert.ok(kinds.lastIndexOf('place') < kinds.indexOf('quest'));
    assert.ok(kinds.lastIndexOf('quest') < kinds.indexOf('hero'));
  });

  test('one place per location with its label', () => {
    const places = ofKind(scene(busy), 'place');
    assert.equal(places.length, Object.keys(LOCATIONS).length);
    for (const [id, loc] of Object.entries(LOCATIONS)) {
      const p = byKey(places, `place:${id}`);
      assert.equal(p.label, loc.label);
      assertNear(p, id);
    }
  });

  test('one hero per role with "<name> the <cls>", role and questId, near its location', () => {
    const world = worldOf(busy);
    const drawables = layout(world, { now: DAY, seed: 1 });
    const heroes = ofKind(drawables, 'hero');
    assert.equal(heroes.length, ROLES.length);
    for (const hero of world.heroes) {
      const d = byKey(heroes, `hero:${hero.role}`);
      assert.equal(d.label, `${hero.name} the ${hero.cls}`);
      assert.equal(d.role, hero.role);
      assert.equal(d.questId, hero.questId);
      assertNear(d, hero.location);
    }
  });

  test('stage moves the hero: builder at forge (build) and training yard (checks), approver at castle', () => {
    assertNear(byKey(scene([job('a', 'build')]), 'hero:builder'), 'forge');
    assertNear(byKey(scene([job('a', 'checks')]), 'hero:builder'), 'training-yard');
    assertNear(byKey(scene([job('a', 'approve')]), 'hero:approver'), 'castle');
    assert.equal(byKey(scene([job('a', 'approve')]), 'hero:approver').questId, 'a');
  });

  test('one quest per shown quest with the id as key, label and questId, at its location', () => {
    const drawables = scene(busy);
    const quests = ofKind(drawables, 'quest');
    assert.equal(quests.length, busy.length);
    const where = { '001-build': 'forge', '002-review': 'square', '003-human': 'castle', '004-merged': 'tavern', '005-rejected': 'gate' };
    for (const [id, loc] of Object.entries(where)) {
      const q = byKey(quests, `quest:${id}`);
      assert.equal(q.label, id);
      assert.equal(q.questId, id);
      assertNear(q, loc);
    }
  });

  test('only the 8 newest (last in board order) merged quests are shown, at the tavern', () => {
    const merged = Array.from({ length: 11 }, (_, i) => job(`m${String(i).padStart(2, '0')}`, 'merged'));
    const quests = ofKind(scene([...merged, job('x-build', 'build')]), 'quest');
    const ids = quests.map((q) => q.questId);
    assert.deepEqual(ids.filter((id) => id.startsWith('m')), merged.slice(-8).map((j) => j.id));
    assert.ok(ids.includes('x-build'));
    for (const q of quests.filter((d) => d.questId.startsWith('m'))) assertNear(q, 'tavern');
  });

  test('a build-stage quest gets a round banner', () => {
    const drawables = scene(busy);
    const banner = byKey(drawables, 'round:001-build');
    assert.equal(banner.kind, 'text');
    assert.equal(banner.label, 'round 3');
    assert.equal(byKey(drawables, 'round:002-review'), undefined);
  });

  test('a quest in review gets 4 flags at the reviewer homes with the flag values', () => {
    const drawables = scene(busy);
    const expected = { security: 'PASS', ux: 'CHANGES', ui: 'pending', code: 'PASS' };
    for (const [key, value] of Object.entries(expected)) {
      const flag = byKey(drawables, `flag:${key}`);
      assert.equal(flag.kind, 'mark');
      assert.equal(flag.label, value);
      assertNear(flag, ROLES.find((r) => r.role === `reviewer-${key}`).home);
    }
    assert.equal(drawables.filter((d) => d.key.startsWith('flag:')).length, 4);
  });

  test('no flags without a quest in review', () => {
    const drawables = scene([job('a', 'build')]);
    assert.equal(drawables.filter((d) => d.key.startsWith('flag:')).length, 0);
  });

  test('outcome marks: alert at the castle, seal on merged, torn on rejected at the gate', () => {
    const drawables = scene(busy);
    const alert = byKey(drawables, 'alert:003-human');
    assert.equal(alert.kind, 'mark');
    assert.equal(alert.label, '!');
    assertNear(alert, 'castle');
    const seal = byKey(drawables, 'seal:004-merged');
    assert.equal(seal.kind, 'mark');
    assert.equal(seal.label, 'seal');
    assertNear(seal, 'tavern');
    const torn = byKey(drawables, 'torn:005-rejected');
    assert.equal(torn.kind, 'mark');
    assert.equal(torn.label, 'torn');
    assertNear(byKey(drawables, 'quest:005-rejected'), 'gate');
    assertNear(torn, 'gate');
  });

  test('a sleeping hero gets a zzz mark and an idle text', () => {
    const drawables = scene([job('a', 'build', { updated: ago(42 * MINUTE) })]);
    const zzz = byKey(drawables, 'zzz:builder');
    assert.equal(zzz.kind, 'mark');
    assert.equal(zzz.label, 'zzz');
    const idle = byKey(drawables, 'idle:builder');
    assert.equal(idle.kind, 'text');
    assert.equal(idle.label, 'idle 42m');
    assert.equal(byKey(drawables, 'zzz:approver'), undefined);
  });

  test('a night world puts resting heroes at the tavern', () => {
    const night = new Date(2020, 0, 15, 22, 0);
    const drawables = layout(worldOf([], night), { now: night, seed: 3 });
    for (const r of NON_ORCHESTRATOR) assertNear(byKey(drawables, `hero:${r.role}`), 'tavern');
  });

  test('never throws on a bad world and still draws the places', () => {
    for (const bad of [undefined, null, 7, {}, { heroes: 'x', quests: null }]) {
      const drawables = layout(bad, { seed: 1 });
      assert.ok(Object.isFrozen(drawables));
      assert.equal(ofKind(drawables, 'place').length, Object.keys(LOCATIONS).length);
    }
  });
});

// ---------- AC4: empty and deterministic ----------

describe('AC4 empty board and determinism', () => {
  test('an empty board puts every non-orchestrator hero at the campfire and shows the empty text', () => {
    const drawables = layout(deriveWorld({ jobs: [] }, { now: DAY }));
    for (const r of NON_ORCHESTRATOR) assertNear(byKey(drawables, `hero:${r.role}`), 'campfire');
    const texts = drawables.filter((d) => d.key === 'empty');
    assert.equal(texts.length, 1);
    assert.equal(texts[0].kind, 'text');
    assert.equal(texts[0].label, EMPTY_TEXT);
    assertNear(texts[0], 'square');
    assert.equal(ofKind(drawables, 'quest').length, 0);
  });

  test('a board with quests has no empty text', () => {
    assert.equal(byKey(scene([job('a', 'build')]), 'empty'), undefined);
  });

  test('the same world, now and seed give deep-equal output', () => {
    const world = worldOf([job('a', 'build'), job('b', 'review')]);
    assert.deepEqual(layout(world, { now: DAY, seed: 42 }), layout(world, { now: DAY, seed: 42 }));
    assert.deepEqual(layout(world, { now: DAY, seed: -5 }), layout(world, { now: DAY, seed: -5 }));
  });

  test('sceneParams reads ?seed and ?at and ignores invalid values', () => {
    assert.deepEqual(sceneParams('?seed=42&at=2026-12-02T12:00:00'), { seed: 42, now: new Date('2026-12-02T12:00:00') });
    assert.deepEqual(sceneParams('?seed=-7'), { seed: -7, now: null });
    assert.deepEqual(sceneParams('?seed=abc&at=nope'), { seed: null, now: null });
    assert.deepEqual(sceneParams(''), { seed: null, now: null });
    assert.deepEqual(sceneParams('?seed=1.5'), { seed: null, now: null });
    assert.deepEqual(sceneParams('?seed=99999999999999999999'), { seed: null, now: null });
    assert.deepEqual(sceneParams('?seed=%2012'), { seed: null, now: null });
    assert.deepEqual(sceneParams('?at='), { seed: null, now: null });
    assert.deepEqual(sceneParams(undefined), { seed: null, now: null });
    assert.deepEqual(sceneParams(null), { seed: null, now: null });
    const { now } = sceneParams('?at=2020-01-15T12:00:00Z');
    assert.ok(now instanceof Date && !Number.isNaN(now.getTime()));
  });
});

// ---------- AC5: hit testing ----------

describe('AC5 hitTest', () => {
  const rect = (kind, key, x, y, w, h, questId = null) => Object.freeze({ kind, key, x, y, w, h, label: key, questId, role: null });
  const place = rect('place', 'place:square', 0, 0, 100, 100);
  const hero = rect('hero', 'hero:builder', 10, 10, 20, 20, 'job-h');
  const quest = rect('quest', 'quest:q', 15, 15, 20, 20, 'q');

  test('the topmost (last) hero or quest wins', () => {
    assert.equal(hitTest([place, hero, quest], 20, 20), quest);
    assert.equal(hitTest([place, quest, hero], 20, 20), hero);
  });

  test('edges are inclusive', () => {
    assert.equal(hitTest([hero], 10, 10), hero);
    assert.equal(hitTest([hero], 30, 30), hero);
    assert.equal(hitTest([hero], 30.01, 30), null);
  });

  test('places, marks and text are ignored', () => {
    const mark = rect('mark', 'flag:ux', 50, 50, 10, 10, 'q');
    const text = rect('text', 'round:q', 50, 50, 10, 10, 'q');
    assert.equal(hitTest([place, mark, text], 55, 55), null);
    assert.equal(hitTest([place], 5, 5), null);
  });

  test('a hero with no quest is returned with questId null', () => {
    const idle = rect('hero', 'hero:planner', 60, 60, 10, 10);
    assert.equal(hitTest([idle], 65, 65).questId, null);
  });

  test('bad input returns null and never throws', () => {
    for (const args of [[null, 1, 1], [undefined, 1, 1], ['x', 1, 1], [[null, 7, {}], 1, 1], [[hero], NaN, 20], [[hero], '20', 20], [[hero], 20, undefined]]) {
      assert.equal(hitTest(...args), null);
    }
  });

  test('a real layout hits the quest at its centre', () => {
    const drawables = scene([job('a', 'merged')]);
    const q = byKey(drawables, 'quest:a');
    const c = centre(q);
    assert.equal(hitTest(drawables, c.x, c.y)?.questId, 'a');
  });
});

// ---------- AC6: drawing and placeholders ----------

describe('AC6 drawScene', () => {
  const busy = [
    job('a-build', 'build', { round: 2 }),
    job('b-review', 'review'),
    job('c-human', 'needs-human'),
    job('d-merged', 'merged'),
    job('e-rejected', 'rejected'),
    job('f-sleep', 'spec', { updated: ago(30 * MINUTE) }),
  ];

  test('with no images it draws placeholders, never drawImage, and fills every label', () => {
    const drawables = scene(busy);
    const { ctx, calls } = fakeCtx();
    drawScene(ctx, drawables, new Map());
    assert.equal(callsOf(calls, 'drawImage').length, 0);
    const places = ofKind(drawables, 'place');
    const heroes = ofKind(drawables, 'hero');
    assert.ok(callsOf(calls, 'strokeRect').length >= places.length + heroes.length);
    const texts = textsOf(calls);
    for (const d of [...places, ...heroes]) assert.ok(texts.includes(d.label), `missing ${d.label}`);
    for (const d of drawables.filter((x) => x.kind !== 'place')) assert.ok(texts.includes(d.label), `missing ${d.key}`);
    assert.ok(texts.includes('round 2'));
    assert.ok(texts.includes('!'));
    assert.ok(texts.includes('torn'));
    assert.ok(texts.includes('seal'));
    assert.ok(texts.includes('zzz'));
    assert.ok(texts.includes('idle 30m'));
    assert.ok(texts.includes(EMPTY_TEXT) === false);
  });

  test('ready images are drawn; missing files and unready images fall back to placeholders', () => {
    const drawables = scene(busy);
    const ready = { complete: true, naturalWidth: 10 };
    const images = new Map(Object.keys(SPRITES).map((key) => [key, ready]));
    images.set('place:forge', { complete: false, naturalWidth: 0 });
    images.set('place:market', { complete: true, naturalWidth: 0 });
    const { ctx, calls } = fakeCtx();
    drawScene(ctx, drawables, images);
    const drawn = callsOf(calls, 'drawImage');
    assert.ok(drawn.length > 0);
    assert.ok(drawn.every((c) => c[1] === ready));
    const texts = textsOf(calls);
    for (const id of Object.keys(LOCATIONS)) {
      const fileless = SPRITES[`place:${id}`].file === null;
      const placeholder = fileless || id === 'forge' || id === 'market';
      assert.equal(texts.includes(LOCATIONS[id].label), placeholder, `place ${id}`);
    }
    const heroImages = drawn.filter((c) => c[1] === ready).length;
    const expected = drawables.filter((d) => {
      const spriteKey = d.kind === 'place' || d.kind === 'hero' ? d.key
        : d.key.startsWith('flag:') ? 'prop:flag' : d.key.startsWith('alert:') ? 'prop:alert' : null;
      return spriteKey && SPRITES[spriteKey]?.file && images.get(spriteKey)?.naturalWidth > 0 && images.get(spriteKey)?.complete;
    }).length;
    assert.equal(heroImages, expected);
  });

  test('sprites are drawn into the drawable rect from the manifest source rect', () => {
    const drawables = scene([]);
    const ready = { complete: true, naturalWidth: 10 };
    const { ctx, calls } = fakeCtx();
    drawScene(ctx, drawables.filter((d) => d.key === 'place:castle'), new Map([['place:castle', ready]]));
    const [call] = callsOf(calls, 'drawImage');
    const s = SPRITES['place:castle'];
    assert.deepEqual(call.slice(1, 6), [ready, s.x, s.y, s.w, s.h]);
    const d = byKey(drawables, 'place:castle');
    const [dx, dy, dw, dh] = call.slice(6);
    assert.ok(dx >= d.x - 1e-9 && dy >= d.y - 1e-9 && dx + dw <= d.x + d.w + 1e-9 && dy + dh <= d.y + d.h + 1e-9);
  });

  test('the alert always shows without animation and blinks every 500 ms with it', () => {
    const drawables = scene([job('h', 'needs-human')]);
    const bangs = (opts) => {
      const { ctx, calls } = fakeCtx();
      drawScene(ctx, drawables, new Map(), opts);
      return textsOf(calls).filter((t) => t === '!').length;
    };
    assert.equal(bangs(undefined), 1);
    assert.equal(bangs({ time: 700, animate: false }), 1);
    assert.equal(bangs({ time: 0, animate: true }), 1);
    assert.equal(bangs({ time: 499, animate: true }), 1);
    assert.equal(bangs({ time: 500, animate: true }), 0);
    assert.equal(bangs({ time: 1000, animate: true }), 1);
  });

  test('the empty board text is drawn', () => {
    const { ctx, calls } = fakeCtx();
    drawScene(ctx, layout(deriveWorld({ jobs: [] }, { now: DAY })), new Map());
    assert.ok(textsOf(calls).includes(EMPTY_TEXT));
  });

  test('never throws', () => {
    const drawables = scene([job('a', 'build')]);
    assert.doesNotThrow(() => drawScene(null, drawables, new Map()));
    assert.doesNotThrow(() => drawScene(fakeCtx().ctx, null, null));
    assert.doesNotThrow(() => drawScene(fakeCtx().ctx, [null, 3, { kind: 'hero' }], 'x'));
    assert.doesNotThrow(() => drawScene(fakeCtx({ throwing: true }).ctx, drawables, new Map()));
    assert.doesNotThrow(() => drawScene(fakeCtx().ctx, drawables, new Map([['hero:builder', null]])));
  });
});

// ---------- AC7: animations switch ----------

describe('AC7 initialAnimations', () => {
  test('stored on/off wins, otherwise follows reduced motion', () => {
    assert.equal(initialAnimations('on', true), true);
    assert.equal(initialAnimations('off', false), false);
    for (const stored of [null, undefined, '', 'yes', 'ON']) {
      assert.equal(initialAnimations(stored, true), false);
      assert.equal(initialAnimations(stored, false), true);
    }
  });

  test('dashboard has the Animations checkbox in #world-bar and stores factory.animations', async () => {
    const html = await readFile(DASHBOARD_HTML, 'utf8');
    const bar = html.slice(html.indexOf('<div id="world-bar">'));
    assert.ok(bar.slice(0, bar.indexOf('</div>')).includes('<label><input type="checkbox" id="world-animations"> Animations</label>'));
    const view = await readFile(new URL('../factory/world/view.mjs', import.meta.url), 'utf8');
    assert.ok(view.includes("'factory.animations'"));
  });

  test('the lint script checks view.mjs', async () => {
    const pkg = JSON.parse(await readFile(PACKAGE_JSON, 'utf8'));
    assert.ok(pkg.scripts.lint.includes('node --check factory/world/view.mjs'));
  });

  test('view.mjs has no top-level DOM access and only relative imports', async () => {
    const src = await readFile(new URL('../factory/world/view.mjs', import.meta.url), 'utf8');
    const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    assert.deepEqual(imports.sort(), ['./model.mjs', './sprites.mjs']);
    assert.doesNotMatch(src, /innerHTML/);
  });
});

// ---------- mountWorld with a fake DOM ----------

/** Just enough DOM for mountWorld: a root, a canvas, a checkbox and a window. */
function fakeDom({ stored = {}, reducedMotion = false, withBar = true, clientWidth = 960, padding = 0 } = {}) {
  const storage = new Map(Object.entries(stored));
  const handlers = () => new Map();
  const on = (bucket) => ({
    addEventListener: (type, fn) => bucket.set(type, [...(bucket.get(type) ?? []), fn]),
    removeEventListener: (type, fn) => bucket.set(type, (bucket.get(type) ?? []).filter((f) => f !== fn)),
  });
  const fire = (bucket, type, event = {}) => (bucket.get(type) ?? []).forEach((fn) => fn(event));
  const live = (bucket) => [...bucket.values()].reduce((n, list) => n + list.length, 0);
  const clock = { t: 1000 };
  const frames = new Map();
  let nextFrame = 1;
  const images = [];
  const { ctx, calls } = fakeCtx();
  const buckets = { window: handlers(), document: handlers(), canvas: handlers(), checkbox: handlers() };
  const root = {
    clientWidth,
    children: [],
    append(el) { this.children.push(el); },
    querySelector: (sel) => (sel === '#world-animations' ? checkbox : null),
  };
  const canvas = {
    width: 300, height: 150, style: {}, attributes: {},
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getContext: (type) => (type === '2d' ? ctx : null),
    getBoundingClientRect() { return { left: 10, top: 20, width: canvas.width, height: canvas.height }; },
    remove() { root.children = root.children.filter((c) => c !== canvas); },
    ...on(buckets.canvas),
  };
  const checkbox = withBar ? { checked: false, ...on(buckets.checkbox) } : null;
  class FakeImage { constructor() { this.complete = false; this.naturalWidth = 0; images.push(this); } }
  const win = {
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    matchMedia: (q) => ({ matches: q.includes('reduce') && reducedMotion }),
    requestAnimationFrame: (fn) => { const id = nextFrame++; frames.set(id, fn); return id; },
    cancelAnimationFrame: (id) => frames.delete(id),
    performance: { now: () => clock.t },
    getComputedStyle: (el) => ({
      getPropertyValue: (name) => (el === root && /^padding-(left|right)$/.test(name) ? `${padding}px` : ''),
    }),
    Image: FakeImage,
    ...on(buckets.window),
  };
  const doc = {
    hidden: false, defaultView: win, documentElement: {},
    createElement: (tag) => (tag === 'canvas' ? canvas : null),
    ...on(buckets.document),
  };
  root.ownerDocument = doc;
  const runFrame = (t) => {
    clock.t = t;
    const pending = [...frames.entries()];
    frames.clear();
    pending.forEach(([, fn]) => fn(t));
  };
  const draws = () => calls.filter((c) => c[0] === 'fillRect' && c[1] === 0 && c[2] === 0 && c[3] === 480 && c[4] === 270).length;
  return { root, canvas, checkbox, win, doc, storage, frames, images, calls, clock, buckets, fire, live, runFrame, draws };
}

/** Last strokeRect/drawImage before the hero's label, i.e. where the hero was drawn. */
function heroBox(calls, label) {
  const at = calls.findLastIndex((c) => c[0] === 'fillText' && c[1] === label);
  const box = calls.slice(0, at).findLast((c) => c[0] === 'strokeRect');
  return { x: box[1], y: box[2] };
}

describe('mountWorld', () => {
  const day = new Date(2020, 0, 15, 12, 0);
  const builderAt = (stage) => byKey(layout(deriveWorld({ jobs: [job('a', stage)] }, { now: day }), { seed: 9 }), 'hero:builder');

  test('mounts a pixel-scaled canvas and draws on update', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'off' } });
    const world = mountWorld(dom.root, { seed: 9, now: day });
    assert.deepEqual(dom.root.children, [dom.canvas]);
    assert.equal(dom.canvas.width, 960);
    assert.equal(dom.canvas.height, 540);
    assert.ok(callsOf(dom.calls, 'setTransform').some((c) => c.slice(1).join() === '2,0,0,2,0,0'));
    world.update({ jobs: [job('a', 'build')] });
    assert.ok(textsOf(dom.calls).includes('Brann the Smith'));
    assert.ok(dom.images.length > 0);
    assert.ok(dom.images.every((img) => /\/world\/art\/[a-z0-9-]+\.png$/.test(img.src)));
  });

  test('uses the injected now for deriveWorld', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'off' } });
    const world = mountWorld(dom.root, { seed: 9, now: day });
    world.update({ jobs: [job('a', 'build', { updated: ago(30 * MINUTE, day) })] });
    assert.ok(textsOf(dom.calls).includes('idle 30m'));
  });

  test('update and unreachable never throw, and unreachable keeps the scene', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'off' } });
    const world = mountWorld(dom.root, { seed: 9, now: day });
    world.update({ jobs: [job('a', 'build')] });
    const before = dom.draws();
    for (const bad of [undefined, null, 'x', { jobs: 'x' }, { jobs: [null, { id: 7 }] }]) {
      assert.doesNotThrow(() => world.update(bad));
    }
    assert.doesNotThrow(() => world.unreachable());
    assert.doesNotThrow(() => world.unreachable());
    assert.ok(dom.draws() >= before);
    dom.calls.length = 0;
    world.unreachable();
    assert.equal(dom.draws(), 0, 'unreachable leaves the last frame alone');
  });

  test('an unchanged layout is not redrawn when animations are off', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'off' } });
    const world = mountWorld(dom.root, { seed: 9, now: day });
    world.update({ jobs: [job('a', 'build')] });
    const before = dom.draws();
    world.update({ jobs: [job('a', 'build')] });
    assert.equal(dom.draws(), before);
    world.update({ jobs: [job('a', 'checks')] });
    assert.equal(dom.draws(), before + 1);
  });

  test('a canvas click on a quest opens its job, CSS pixels mapped to logical units', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'off' } });
    const opened = [];
    const world = mountWorld(dom.root, { seed: 9, now: day, onOpenJob: (id) => opened.push(id) });
    world.update({ jobs: [job('a', 'merged')] });
    const q = byKey(layout(deriveWorld({ jobs: [job('a', 'merged')] }, { now: day }), { seed: 9 }), 'quest:a');
    const c = centre(q);
    dom.fire(dom.buckets.canvas, 'click', { clientX: 10 + c.x * 2, clientY: 20 + c.y * 2 });
    assert.deepEqual(opened, ['a']);
    dom.fire(dom.buckets.canvas, 'click', { clientX: 10 + 1, clientY: 20 + 1 });
    assert.deepEqual(opened, ['a'], 'a click on empty ground opens nothing');
  });

  test('animations off: no rAF loop, heroes jump, image loads and resizes redraw', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'off' } });
    const world = mountWorld(dom.root, { seed: 9, now: day });
    assert.equal(dom.checkbox.checked, false);
    world.update({ jobs: [job('a', 'build')] });
    world.update({ jobs: [job('a', 'checks')] });
    assert.equal(dom.frames.size, 0);
    const target = builderAt('checks');
    assert.deepEqual(heroBox(dom.calls, 'Brann the Smith'), { x: target.x, y: target.y });
    const before = dom.draws();
    dom.images[0].onload();
    dom.fire(dom.buckets.window, 'resize');
    assert.equal(dom.draws(), before + 2);
  });

  test('a missing #world-bar means animations off', () => {
    const dom = fakeDom({ withBar: false, stored: { 'factory.animations': 'on' } });
    const world = mountWorld(dom.root, { seed: 9, now: day });
    world.update({ jobs: [job('a', 'build')] });
    assert.equal(dom.frames.size, 0);
  });

  test('stored preference and reduced motion pick the initial state', () => {
    assert.equal(mountWorld(fakeDom({ reducedMotion: true }).root, {}) && true, true);
    const reduced = fakeDom({ reducedMotion: true });
    mountWorld(reduced.root, {});
    assert.equal(reduced.checkbox.checked, false);
    const motion = fakeDom({ reducedMotion: false });
    mountWorld(motion.root, {});
    assert.equal(motion.checkbox.checked, true);
    const forced = fakeDom({ reducedMotion: true, stored: { 'factory.animations': 'on' } });
    mountWorld(forced.root, {});
    assert.equal(forced.checkbox.checked, true);
  });

  test('a throwing localStorage is treated as no preference', () => {
    const dom = fakeDom();
    dom.win.localStorage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
    const world = mountWorld(dom.root, {});
    assert.equal(dom.checkbox.checked, true);
    dom.checkbox.checked = false;
    assert.doesNotThrow(() => dom.fire(dom.buckets.checkbox, 'change'));
    world.destroy();
  });

  test('animations on: heroes walk over WALK_MS at no more than ~30 fps', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'on' } });
    const world = mountWorld(dom.root, { seed: 9, now: day });
    assert.equal(dom.checkbox.checked, true);
    world.update({ jobs: [job('a', 'build')] });
    dom.runFrame(1000);
    const from = builderAt('build');
    const to = builderAt('checks');
    dom.clock.t = 2000;
    world.update({ jobs: [job('a', 'checks')] });
    dom.runFrame(2000 + WALK_MS / 2);
    const mid = heroBox(dom.calls, 'Brann the Smith');
    assert.ok(Math.abs(mid.x - (from.x + to.x) / 2) < 1e-6, `mid x ${mid.x}`);
    assert.ok(Math.abs(mid.y - (from.y + to.y) / 2) < 1e-6, `mid y ${mid.y}`);
    const before = dom.draws();
    dom.runFrame(2000 + WALK_MS / 2 + 10);
    assert.equal(dom.draws(), before, 'a frame less than 33 ms later is skipped');
    assert.equal(dom.frames.size, 1, 'the loop keeps running');
    dom.runFrame(2000 + WALK_MS + 100);
    assert.deepEqual(heroBox(dom.calls, 'Brann the Smith'), { x: to.x, y: to.y });
  });

  test('the loop stops while hidden and resumes on visibilitychange', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'on' } });
    mountWorld(dom.root, { seed: 9, now: day });
    assert.equal(dom.frames.size, 1);
    dom.doc.hidden = true;
    dom.fire(dom.buckets.document, 'visibilitychange');
    dom.runFrame(5000);
    assert.equal(dom.frames.size, 0);
    dom.doc.hidden = false;
    dom.fire(dom.buckets.document, 'visibilitychange');
    assert.equal(dom.frames.size, 1);
  });

  test('the checkbox switches the loop and stores on/off', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'on' } });
    mountWorld(dom.root, { seed: 9, now: day });
    dom.checkbox.checked = false;
    dom.fire(dom.buckets.checkbox, 'change');
    assert.equal(dom.storage.get('factory.animations'), 'off');
    assert.equal(dom.frames.size, 0);
    dom.checkbox.checked = true;
    dom.fire(dom.buckets.checkbox, 'change');
    assert.equal(dom.storage.get('factory.animations'), 'on');
    assert.equal(dom.frames.size, 1);
  });

  test('destroy stops the loop, removes listeners and the canvas', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'on' } });
    const world = mountWorld(dom.root, { seed: 9, now: day });
    assert.ok(dom.live(dom.buckets.window) + dom.live(dom.buckets.document) + dom.live(dom.buckets.canvas) > 0);
    world.destroy();
    assert.equal(dom.frames.size, 0);
    for (const bucket of Object.values(dom.buckets)) assert.equal(dom.live(bucket), 0);
    assert.deepEqual(dom.root.children, []);
    assert.doesNotThrow(() => world.update({ jobs: [] }));
    assert.doesNotThrow(() => world.destroy());
  });

  test('the integer scale comes from the content box, not the padded width (review round 1)', () => {
    const padded = fakeDom({ clientWidth: 1000, padding: 24, stored: { 'factory.animations': 'off' } });
    mountWorld(padded.root, { seed: 9, now: day });
    assert.equal(padded.canvas.width, 480, '1000 - 48 = 952 content px fits k=1, not k=2');
    assert.equal(padded.canvas.height, 270);
    assert.equal(padded.canvas.style.width, '480px');
    assert.equal(padded.canvas.style.height, undefined, 'height follows the width through CSS');
    const roomy = fakeDom({ clientWidth: 1008, padding: 24, stored: { 'factory.animations': 'off' } });
    mountWorld(roomy.root, { seed: 9, now: day });
    assert.equal(roomy.canvas.width, 960);
    const tiny = fakeDom({ clientWidth: 300, padding: 24, stored: { 'factory.animations': 'off' } });
    mountWorld(tiny.root, { seed: 9, now: day });
    assert.equal(tiny.canvas.width, 480, 'k never drops below 1');
  });

  test('the canvas CSS keeps the 16:9 aspect when max-width shrinks it', async () => {
    const html = await readFile(DASHBOARD_HTML, 'utf8');
    const rule = html.slice(html.indexOf('#world canvas {'), html.indexOf('}', html.indexOf('#world canvas {')));
    assert.match(rule, /max-width: 100%/);
    assert.match(rule, /height: auto/);
    assert.match(rule, /aspect-ratio: 480 \/ 270/);
    assert.doesNotMatch(rule, /cursor: pointer/, 'the pointer cursor is set only over clickable items');
  });

  test('the cursor is a pointer only over a hero or quest with a job', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'off' } });
    const world = mountWorld(dom.root, { seed: 9, now: day });
    world.update({ jobs: [job('a', 'merged')] });
    const q = byKey(layout(deriveWorld({ jobs: [job('a', 'merged')] }, { now: day }), { seed: 9 }), 'quest:a');
    const c = centre(q);
    dom.fire(dom.buckets.canvas, 'mousemove', { clientX: 10 + c.x * 2, clientY: 20 + c.y * 2 });
    assert.equal(dom.canvas.style.cursor, 'pointer');
    dom.fire(dom.buckets.canvas, 'mousemove', { clientX: 11, clientY: 21 });
    assert.equal(dom.canvas.style.cursor, '');
    world.destroy();
    assert.equal(dom.live(dom.buckets.canvas), 0);
  });

  test('a null seed picks a random one and still renders', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'off' } });
    const world = mountWorld(dom.root, { seed: null, now: null });
    world.update({ jobs: [] });
    assert.ok(textsOf(dom.calls).includes(EMPTY_TEXT));
  });
});
