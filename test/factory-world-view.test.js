import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ROLES, LOCATIONS, deriveWorld } from '../factory/world/model.mjs';
import { SPRITES } from '../factory/world/sprites.mjs';
import {
  layout, hitTest, mountWorld, drawScene, sceneParams, initialAnimations, heroLabelBox, questIdText, WALK_MS,
  groundTiles, roads, placeLabelBox, TERRAIN_COLOURS,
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
const NEAR = 40;
// Crowded clusters (resting heroes, merged quests at the tavern) may spread up to 80 units (job 016).
const CROWD_NEAR = 80;
const assertNear = (d, locationId, label = d.key, max = NEAR) => {
  assert.ok(d, `${label} missing`);
  assert.ok(distance(d, locationId) <= max, `${label} is ${distance(d, locationId).toFixed(1)} from ${locationId}`);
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

/** Job 017: how many calls the background fill and the terrain take (drawScene with no drawables). */
function terrainLength(images = new Map(), opts = undefined) {
  const { ctx, calls } = fakeCtx();
  drawScene(ctx, [], images, opts);
  return calls.length;
}
/** Draws `drawables` and returns only their calls, without the background fill and the terrain. */
function drawWithoutTerrain(drawables, images = new Map()) {
  const { ctx, calls } = fakeCtx();
  drawScene(ctx, drawables, images);
  return calls.slice(terrainLength(images));
}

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
      assertNear(d, hero.location, d.key, CROWD_NEAR);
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
    for (const q of quests.filter((d) => d.questId.startsWith('m'))) assertNear(q, 'tavern', q.key, CROWD_NEAR);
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
    assertNear(seal, 'tavern', seal.key, CROWD_NEAR);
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
    for (const r of NON_ORCHESTRATOR) assertNear(byKey(drawables, `hero:${r.role}`), 'tavern', r.role, CROWD_NEAR);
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
    for (const r of NON_ORCHESTRATOR) assertNear(byKey(drawables, `hero:${r.role}`), 'campfire', r.role, CROWD_NEAR);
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
    const boxedPlaces = places.filter((d) => SPRITES[d.key].file !== null);
    assert.ok(callsOf(calls, 'strokeRect').length >= boxedPlaces.length + heroes.length);
    const texts = textsOf(calls);
    // Job 016 round 2: heroes show the name, quests a short id, and the wax seal has no text.
    const drawnText = (d) => (d.kind === 'hero' ? heroLabelBox(d).text : d.kind === 'quest' ? questIdText(d.label) : d.label);
    for (const d of [...places, ...heroes]) assert.ok(texts.includes(drawnText(d)), `missing ${drawnText(d)}`);
    for (const d of drawables.filter((x) => x.kind !== 'place' && !/^(seal|torn):/.test(x.key))) assert.ok(texts.includes(drawnText(d)), `missing ${d.key}`);
    assert.ok(texts.includes('round 2'));
    assert.ok(texts.includes('!'));
    assert.ok(!texts.includes('torn'), 'the torn mark is a red X without a text label (it hid the quest id)');
    assert.ok(!texts.includes('seal'), 'the wax seal is a red disc without a text label');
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
    // Job 017: every place label is drawn, under its rect, whatever the image state.
    for (const id of Object.keys(LOCATIONS)) assert.ok(texts.includes(LOCATIONS[id].label), `place ${id}`);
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
  const BRANN = 'Brann'; // drawn hero label: the name only (job 016); the full label is the hover title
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
    assert.ok(textsOf(dom.calls).includes(BRANN));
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
    assert.deepEqual(heroBox(dom.calls, BRANN), { x: target.x, y: target.y });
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
    const mid = heroBox(dom.calls, BRANN);
    assert.ok(Math.abs(mid.x - (from.x + to.x) / 2) < 1e-6, `mid x ${mid.x}`);
    assert.ok(Math.abs(mid.y - (from.y + to.y) / 2) < 1e-6, `mid y ${mid.y}`);
    const before = dom.draws();
    dom.runFrame(2000 + WALK_MS / 2 + 10);
    assert.equal(dom.draws(), before, 'a frame less than 33 ms later is skipped');
    assert.equal(dom.frames.size, 1, 'the loop keeps running');
    dom.runFrame(2000 + WALK_MS + 100);
    assert.deepEqual(heroBox(dom.calls, BRANN), { x: to.x, y: to.y });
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

// ---------- job 016: an uncrowded idle village ----------

const NIGHT = new Date(2020, 0, 15, 22, 0);
const SEEDS = [0, 1, 7, -5, 2147483647];
const SCENE = { w: 480, h: 270 };
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inScene = (r) => r.x >= 0 && r.y >= 0 && r.x + r.w <= SCENE.w && r.y + r.h <= SCENE.h;
const fmt = (r) => `${r.x},${r.y} ${r.w}x${r.h}`;
const MERGED_JOBS = Array.from({ length: 11 }, (_, i) => job(`m${String(i).padStart(2, '0')}`, 'merged'));

/** deriveWorld output with every hero moved to `location` (layout reads only the hero fields). */
function crowdAt(jobs, now, location) {
  const world = worldOf(jobs, now);
  return Object.freeze({ ...world, heroes: Object.freeze(world.heroes.map((h) => Object.freeze({ ...h, location }))) });
}

const FIXTURES = [
  { name: '(a) 11 heroes at the tavern + 8 merged', world: crowdAt(MERGED_JOBS, DAY, 'tavern'), now: DAY },
  { name: '(b) 11 heroes at the campfire + 8 merged', world: crowdAt(MERGED_JOBS, DAY, 'campfire'), now: DAY },
  { name: '(c) empty board by day', world: worldOf([], DAY), now: DAY },
  { name: '(d) empty board at night', world: worldOf([], NIGHT), now: NIGHT },
];
const FIXTURES_AC2 = [
  ...FIXTURES,
  { name: '(b) at night', world: crowdAt(MERGED_JOBS, NIGHT, 'campfire'), now: NIGHT },
];
const eachScene = (fixtures, fn) => {
  for (const f of fixtures) {
    for (const seed of SEEDS) fn(layout(f.world, { now: f.now, seed }), `${f.name} seed ${seed}`, f);
  }
};

/** Quest rect + seal rect + a 14x4 id strip centred under the quest, as one bounding rect. */
function footprint(drawables, quest) {
  const seal = byKey(drawables, `seal:${quest.questId}`);
  const strip = { x: quest.x + quest.w / 2 - 7, y: quest.y + quest.h, w: 14, h: 4 };
  const parts = [quest, strip, ...(seal ? [seal] : [])];
  const x = Math.min(...parts.map((r) => r.x));
  const y = Math.min(...parts.map((r) => r.y));
  return {
    x, y,
    w: Math.max(...parts.map((r) => r.x + r.w)) - x,
    h: Math.max(...parts.map((r) => r.y + r.h)) - y,
  };
}

describe('job 016 AC1 hero labels and sprites never overlap', () => {
  test('heroLabelBox gives a frozen, legible box under a hero and null for anything else', () => {
    const drawables = layout(worldOf([], DAY), { now: DAY, seed: 7 });
    for (const d of ofKind(drawables, 'hero')) {
      const box = heroLabelBox(d);
      assert.ok(Object.isFrozen(box), `${d.key} box frozen`);
      assert.deepEqual(Object.keys(box).sort(), ['h', 'text', 'w', 'x', 'y']);
      const name = d.label.slice(0, d.label.indexOf(' the '));
      assert.ok(box.text === d.label || box.text === name, `${d.key} text ${box.text}`);
      assert.ok(box.h >= 4, `${d.key} font ${box.h}`);
      assert.ok(box.w >= 0.5 * box.h * box.text.length, `${d.key} squeezed: ${box.w} for ${box.text}`);
      assert.ok(box.y >= d.y + d.h, `${d.key} label sits under the sprite`);
    }
    for (const d of drawables.filter((x) => x.kind !== 'hero')) assert.equal(heroLabelBox(d), null, d.key);
    for (const bad of [null, undefined, 7, 'hero', {}, { kind: 'hero' }]) assert.equal(heroLabelBox(bad), null);
  });

  test('drawScene draws each hero label once, exactly into its heroLabelBox', () => {
    eachScene(FIXTURES, (drawables, name) => {
      const { ctx, calls } = fakeCtx();
      drawScene(ctx, drawables, new Map());
      for (const d of ofKind(drawables, 'hero')) {
        const box = heroLabelBox(d);
        const matching = callsOf(calls, 'fillText').filter((c) => c[1] === box.text);
        assert.equal(matching.length, 1, `${name}: ${d.key} label drawn ${matching.length} times`);
        const [, , x, y, maxWidth] = matching[0];
        assert.equal(x, box.x + box.w / 2, `${name}: ${d.key} label x`);
        assert.equal(y, box.y, `${name}: ${d.key} label y`);
        assert.ok(maxWidth <= box.w, `${name}: ${d.key} maxWidth ${maxWidth} > ${box.w}`);
      }
    });
  });

  test('no two hero sprites, no two hero labels and no label on another hero overlap', () => {
    eachScene(FIXTURES, (drawables, name) => {
      const heroes = ofKind(drawables, 'hero');
      assert.equal(heroes.length, ROLES.length, name);
      for (const a of heroes) {
        for (const b of heroes) {
          if (a === b) continue;
          assert.ok(!overlaps(a, b), `${name}: sprites ${a.key} ${fmt(a)} and ${b.key} ${fmt(b)}`);
          assert.ok(!overlaps(heroLabelBox(a), heroLabelBox(b)), `${name}: labels ${a.key} and ${b.key}`);
          assert.ok(!overlaps(heroLabelBox(a), b), `${name}: label ${a.key} on sprite ${b.key}`);
        }
      }
    });
  });

  test('hovering a hero shows its full label as the canvas title, anything else clears it', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'off' } });
    const day = new Date(2020, 0, 15, 12, 0);
    const world = mountWorld(dom.root, { seed: 9, now: day });
    const jobs = [job('a', 'merged')];
    world.update({ jobs });
    const drawables = layout(deriveWorld({ jobs }, { now: day }), { seed: 9 });
    const move = (p) => dom.fire(dom.buckets.canvas, 'mousemove', { clientX: 10 + p.x * 2, clientY: 20 + p.y * 2 });
    for (const hero of ofKind(drawables, 'hero')) {
      move(centre(hero));
      assert.equal(dom.canvas.title, hero.label, hero.key);
    }
    move(centre(byKey(drawables, 'quest:a')));
    assert.equal(dom.canvas.title, 'a', 'round 2 (human rework item 3): a quest shows its full id');
    move(centre(byKey(drawables, 'hero:planner')));
    move({ x: 0.5, y: 0.5 });
    assert.equal(dom.canvas.title, '', 'empty ground');
    world.destroy();
    assert.equal(dom.live(dom.buckets.canvas), 0);
  });
});

describe('job 016 AC2 merged quests sit apart from heroes', () => {
  test('merged quest footprints miss every hero and each other, near the tavern', () => {
    eachScene(FIXTURES_AC2, (drawables, name) => {
      const heroes = ofKind(drawables, 'hero');
      const merged = ofKind(drawables, 'quest').filter((q) => byKey(drawables, `seal:${q.questId}`));
      const feet = merged.map((q) => [q, footprint(drawables, q)]);
      for (const [q, foot] of feet) {
        for (const h of heroes) {
          assert.ok(!overlaps(foot, h), `${name}: ${q.key} ${fmt(foot)} on sprite ${h.key} ${fmt(h)}`);
          assert.ok(!overlaps(foot, heroLabelBox(h)), `${name}: ${q.key} on label ${h.key}`);
        }
        for (const [other, otherFoot] of feet) {
          if (other !== q) assert.ok(!overlaps(foot, otherFoot), `${name}: ${q.key} on ${other.key}`);
        }
        assertNear(q, 'tavern', `${name}: ${q.key}`, CROWD_NEAR);
        assertNear(byKey(drawables, `seal:${q.questId}`), 'tavern', `${name}: seal ${q.questId}`, CROWD_NEAR);
      }
    });
  });

  test('the crowded fixtures really show 8 merged quests', () => {
    const drawables = layout(FIXTURES[0].world, { now: DAY, seed: 0 });
    assert.equal(ofKind(drawables, 'quest').length, 8);
  });
});

describe('job 016 AC3 inside the scene, clickable and deterministic', () => {
  test('every rect and hero label is inside the scene, heroes stay within 80 of their location', () => {
    eachScene(FIXTURES, (drawables, name, f) => {
      for (const d of drawables) {
        assert.ok(inScene(d), `${name}: ${d.key} outside: ${fmt(d)}`);
        if (d.kind === 'hero') assert.ok(inScene(heroLabelBox(d)), `${name}: ${d.key} label outside`);
      }
      for (const hero of f.world.heroes) {
        assertNear(byKey(drawables, `hero:${hero.role}`), hero.location, `${name}: ${hero.role}`, CROWD_NEAR);
      }
    });
  });

  test('hitTest at the centre of each hero and quest returns it', () => {
    eachScene(FIXTURES, (drawables, name) => {
      for (const d of drawables.filter((x) => x.kind === 'hero' || x.kind === 'quest')) {
        const c = centre(d);
        assert.equal(hitTest(drawables, c.x, c.y)?.key, d.key, `${name}: ${d.key}`);
      }
    });
  });

  test('the same world, now and seed still give deep-equal output', () => {
    for (const f of FIXTURES) {
      for (const seed of SEEDS) assert.deepEqual(layout(f.world, { now: f.now, seed }), layout(f.world, { now: f.now, seed }));
    }
  });
});

describe('job 016 AC5 drawn fallbacks replace the grey boxes', () => {
  const FALLBACK_KEYS = ['place:gate', 'place:camp', 'place:scriptorium', 'place:studio', 'prop:wax-seal', 'prop:zzz'];
  const busy = [job('m', 'merged'), job('s', 'build', { updated: ago(42 * MINUTE) })];
  /** The drawable that uses a sprite key: a place, a seal mark or a zzz mark. */
  const drawableFor = (key) => {
    const drawables = scene(busy);
    if (key === 'prop:wax-seal') return byKey(drawables, 'seal:m');
    if (key === 'prop:zzz') return byKey(drawables, 'zzz:builder');
    return byKey(drawables, key);
  };
  const drawOnly = (d) => drawWithoutTerrain([d]); // skip the background fill and the terrain (job 017)

  // Keys that gained upstream art (AC4) draw their image instead, so only fileless keys need a shape.
  // Job 017: widened to every fileless key.
  const filelessKeys = [...new Set([...FALLBACK_KEYS, ...Object.keys(SPRITES)])].filter((k) => SPRITES[k].file === null);
  for (const key of filelessKeys) {
    test(`${key} without a file is a drawn shape, not a placeholder box`, () => {
      const d = drawableFor(key);
      assert.ok(d, `${key}: no drawable`);
      const calls = drawOnly(d);
      assert.equal(callsOf(calls, 'strokeRect').length, 0, `${key}: placeholder strokeRect`);
      assert.ok(callsOf(calls, 'beginPath').length >= 1, `${key}: no beginPath`);
      assert.ok(callsOf(calls, 'fill').length + callsOf(calls, 'stroke').length >= 1, `${key}: nothing filled or stroked`);
      if (key.startsWith('place:')) assert.ok(textsOf(calls).includes(d.label), `${key}: label ${d.label}`);
      if (key === 'prop:wax-seal') {
        const names = calls.map((c) => c[0]);
        const arc = names.indexOf('arc');
        assert.ok(arc >= 0 && names.indexOf('fill', arc) > arc, 'seal: arc then fill');
      }
      if (key === 'prop:zzz') {
        assert.ok(textsOf(calls).filter((text) => text === 'z' || text === 'Z').length >= 2, 'zzz: staggered z glyphs');
      }
    });
  }

  test('a sprite with a file but no ready image still gets the labelled placeholder box', () => {
    const d = byKey(scene([]), 'place:castle');
    const calls = drawOnly(d);
    assert.equal(callsOf(calls, 'strokeRect').length, 1);
    assert.ok(textsOf(calls).includes(d.label));
  });
});

// ---------- job 016 round 2: human rework after seeing it rendered ----------

// Module level since job 017, which reuses them.
const REAL_IDS = ['012-world-canvas-village', '016-uncrowd-world-village', '003-x'];
const realMerged = REAL_IDS.map((id) => job(id, 'merged'));
const ROUND2_FIXTURES = [
  ...FIXTURES_AC2,
  { name: 'real ids at night', world: worldOf(realMerged, NIGHT), now: NIGHT },
  { name: 'intake at the gate by day', world: worldOf([job('001-in', 'intake'), ...realMerged], DAY), now: DAY },
  { name: 'busy board', world: worldOf([
    job('001-build', 'build'), job('002-review', 'review'), job('003-human', 'needs-human'),
    job('004-merged', 'merged'), job('005-rejected', 'rejected'), job('006-intake', 'intake'),
  ], DAY), now: DAY },
];

describe('job 016 round 2 human rework', () => {

  test('item 1+4: no hero sprite or label is drawn over any building (tavern, campfire, gate arch included)', () => {
    eachScene(ROUND2_FIXTURES, (drawables, name) => {
      const places = ofKind(drawables, 'place');
      for (const h of ofKind(drawables, 'hero')) {
        for (const p of places) {
          assert.ok(!overlaps(h, p), `${name}: ${h.key} ${fmt(h)} over ${p.key} ${fmt(p)}`);
          assert.ok(!overlaps(heroLabelBox(h), p), `${name}: ${h.key} label over ${p.key}`);
        }
      }
    });
  });

  test('item 1: heroes still never overlap each other and stay near their place', () => {
    eachScene(ROUND2_FIXTURES, (drawables, name, f) => {
      const heroes = ofKind(drawables, 'hero');
      for (const a of heroes) {
        assert.ok(inScene(a) && inScene(heroLabelBox(a)), `${name}: ${a.key} outside`);
        for (const b of heroes) {
          if (a === b) continue;
          assert.ok(!overlaps(a, b) && !overlaps(heroLabelBox(a), heroLabelBox(b)) && !overlaps(heroLabelBox(a), b),
            `${name}: ${a.key} and ${b.key}`);
        }
      }
      for (const hero of f.world.heroes) {
        assertNear(byKey(drawables, `hero:${hero.role}`), hero.location, `${name}: ${hero.role}`, CROWD_NEAR);
      }
    });
  });

  test('item 1: quest cards, their id strips and marks are not covered by heroes', () => {
    eachScene(ROUND2_FIXTURES, (drawables, name) => {
      const heroes = ofKind(drawables, 'hero');
      for (const q of ofKind(drawables, 'quest')) {
        const foot = footprint(drawables, q);
        for (const h of heroes) {
          assert.ok(!overlaps(foot, h) && !overlaps(foot, heroLabelBox(h)), `${name}: ${h.key} over ${q.key}`);
        }
      }
    });
  });

  test('item 2: the wax seal is drawn as a red disc with no "seal" text', () => {
    const drawables = scene([job('004-merged', 'merged')]);
    const { ctx, calls } = fakeCtx();
    drawScene(ctx, [byKey(drawables, 'seal:004-merged')], new Map());
    assert.ok(!textsOf(calls).includes('seal'));
    assert.ok(callsOf(calls, 'arc').length >= 1);
    const ready = { complete: true, naturalWidth: 10 };
    const withImage = fakeCtx();
    drawScene(withImage.ctx, [byKey(drawables, 'seal:004-merged')], new Map([['prop:wax-seal', ready]]));
    assert.ok(!textsOf(withImage.calls).includes('seal'));
  });

  test('item 3: the rejected quest keeps its red X but no "torn" text over its short id', () => {
    const drawables = scene([job('003-x', 'rejected')]);
    const calls = drawWithoutTerrain(drawables.filter((d) => d.questId === '003-x'));
    const texts = textsOf(calls);
    assert.ok(!texts.includes('torn'));
    assert.ok(texts.includes('003'));
    assert.ok(callsOf(calls, 'stroke').length >= 1, 'the red X is still drawn');
  });

  test('item 3: the wax seal sits on the card edge, clear of the id text strip', () => {
    eachScene(ROUND2_FIXTURES, (drawables, name) => {
      for (const q of ofKind(drawables, 'quest')) {
        const seal = byKey(drawables, `seal:${q.questId}`);
        if (!seal) continue;
        const strip = { x: q.x + q.w / 2 - 7, y: q.y + q.h, w: 14, h: 4 };
        assert.ok(!overlaps(seal, strip), `${name}: seal ${fmt(seal)} covers the id of ${q.key}`);
        assert.ok(overlaps(seal, q), `${name}: seal ${q.questId} is pressed onto its card`);
      }
    });
  });

  test('item 3: the short id gets a dark backing strip so it reads over building art', () => {
    const drawables = scene([job('015-x', 'needs-human')]);
    const q = byKey(drawables, 'quest:015-x');
    const calls = drawWithoutTerrain([q]);
    const backing = callsOf(calls, 'fillRect').filter((c) => c[2] >= q.y + q.h - 1e-9 && c[3] > 0 && c[4] > 0);
    assert.equal(backing.length, 1, 'one backing rect under the card');
    const at = calls.indexOf(backing[0]);
    assert.ok(calls.findIndex((c, i) => i > at && c[0] === 'fillText' && c[1] === '015') > at, 'text drawn on top of it');
  });

  test('item 3: questIdText keeps the job number, or a short prefix when there is none', () => {
    assert.equal(questIdText('012-world-canvas-village'), '012');
    assert.equal(questIdText('016-uncrowd-world-village'), '016');
    assert.equal(questIdText('7'), '7');
    assert.equal(questIdText('m03'), 'm03');
    assert.equal(questIdText('fix-login-bug'), 'fix-');
    assert.equal(questIdText(''), '');
    assert.ok(questIdText('x'.repeat(200)).length <= 4);
  });

  test('item 3: quest cards draw only the short id, never the full id', () => {
    const drawables = layout(worldOf(realMerged, NIGHT), { now: NIGHT, seed: 7 });
    const { ctx, calls } = fakeCtx();
    drawScene(ctx, drawables, new Map());
    const texts = textsOf(calls);
    for (const id of REAL_IDS) {
      assert.ok(texts.includes(questIdText(id)), `short id for ${id}`);
      assert.ok(!texts.includes(id), `full id ${id} is drawn`);
    }
  });

  test('item 3: hovering a quest shows its full id as the canvas title', () => {
    const dom = fakeDom({ stored: { 'factory.animations': 'off' } });
    const world = mountWorld(dom.root, { seed: 9, now: DAY });
    const jobs = [job('016-uncrowd-world-village', 'merged')];
    world.update({ jobs });
    const q = byKey(layout(worldOf(jobs), { seed: 9 }), 'quest:016-uncrowd-world-village');
    const c = centre(q);
    dom.fire(dom.buckets.canvas, 'mousemove', { clientX: 10 + c.x * 2, clientY: 20 + c.y * 2 });
    assert.equal(dom.canvas.title, '016-uncrowd-world-village');
    assert.equal(dom.canvas.style.cursor, 'pointer');
    dom.fire(dom.buckets.canvas, 'mousemove', { clientX: 11, clientY: 21 });
    assert.equal(dom.canvas.title, '');
  });
});

// ---------- job 017: ground, roads and a balanced village ----------

const W = 480;
const H = 270;
const READY = { complete: true, naturalWidth: 10 };
const placesOf = (drawables) => ofKind(drawables, 'place');
const BASE_PLACES = placesOf(layout(worldOf([]), { seed: 0 }));
const placeOf = (id) => byKey(BASE_PLACES, `place:${id}`);
const OUTSIDE_IDS = Object.keys(LOCATIONS).filter((id) => LOCATIONS[id].outside);
const TOWN_IDS = Object.keys(LOCATIONS).filter((id) => !LOCATIONS[id].outside);
const LIGHT = Object.freeze({ bg: '#ffffff', panel: '#f6f8fa', text: '#1f2328' });
const isHex = (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

/** Like fakeCtx, but property sets are recorded too, as ['set', prop, value]. */
function recordingCtx() {
  const calls = [];
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return (...args) => { calls.push([prop, ...args]); };
    },
    set(target, prop, value) {
      target[prop] = value;
      calls.push(['set', prop, value]);
      return true;
    },
  });
  return { ctx, calls };
}
const record = (drawables, images = new Map(), opts = undefined) => {
  const { ctx, calls } = recordingCtx();
  drawScene(ctx, drawables, images, opts);
  return calls;
};
/** The recorded terrain calls: an empty scene without its background fill (set fillStyle + fillRect). */
const terrainOf = (images = new Map(), opts = undefined) => record([], images, opts).slice(2);

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The segments AC2 asks for, worked out independently from LOCATIONS: [from, to, kind] in key order. */
function expectedRoads(locations) {
  const ids = Object.keys(locations);
  const town = ids.filter((id) => !locations[id].outside);
  const nearestTown = (id) => town.reduce((best, t) => {
    const d = Math.hypot(locations[t].x - locations[id].x, locations[t].y - locations[id].y);
    return d < best.d ? { id: t, d } : best;
  }, { id: null, d: Infinity }).id;
  return ids.filter((id) => id !== 'square').map((id) => {
    if (id === 'gate') return ['gate', 'square', 'road'];
    if (locations[id].outside) return [nearestTown(id), id, 'trail'];
    return ['square', id, 'road'];
  });
}

describe('job 017 AC1 ground layer', () => {
  const tiles = groundTiles(LOCATIONS);

  test('groundTiles returns a frozen array of frozen { x, y, w, h, tone, shade } tiles', () => {
    assert.ok(Object.isFrozen(tiles));
    assert.ok(tiles.length > 0);
    for (const t of tiles) {
      assert.ok(Object.isFrozen(t));
      assert.deepEqual(Object.keys(t).sort(), ['h', 'shade', 'tone', 'w', 'x', 'y']);
    }
  });

  test('the tiles form one regular grid that exactly covers 0..480 x 0..270', () => {
    const size = tiles[0].w;
    assert.ok(Number.isInteger(size) && size > 0, `tile size ${size}`);
    assert.equal(W % size, 0);
    assert.equal(H % size, 0);
    const seen = new Set();
    let area = 0;
    for (const t of tiles) {
      assert.equal(t.w, size);
      assert.equal(t.h, size);
      assert.ok(t.x % size === 0 && t.y % size === 0, `tile off the grid at ${t.x},${t.y}`);
      assert.ok(inScene(t), `tile outside the scene at ${t.x},${t.y}`);
      assert.ok(!seen.has(`${t.x},${t.y}`), `two tiles at ${t.x},${t.y}`);
      seen.add(`${t.x},${t.y}`);
      area += t.w * t.h;
    }
    assert.equal(area, W * H);
  });

  test('outside places stand on wild ground, town places on grass, and the wild stays near the outside', () => {
    for (const t of tiles) {
      assert.ok(t.tone === 'grass' || t.tone === 'wild', t.tone);
      for (const id of OUTSIDE_IDS) if (overlaps(t, placeOf(id))) assert.equal(t.tone, 'wild', `${id} tile ${t.x},${t.y}`);
      for (const id of TOWN_IDS) if (overlaps(t, placeOf(id))) assert.equal(t.tone, 'grass', `${id} tile ${t.x},${t.y}`);
      if (t.tone === 'wild') {
        const c = centre(t);
        const near = OUTSIDE_IDS.some((id) => Math.hypot(c.x - LOCATIONS[id].x, c.y - LOCATIONS[id].y) <= 80);
        assert.ok(near, `wild tile ${t.x},${t.y} is far from every outside place`);
      }
    }
  });

  test('the ground is not a flat fill: integer shades, at least 2 per tone, with no Math.random', () => {
    const shades = { grass: new Set(), wild: new Set() };
    for (const t of tiles) {
      assert.ok(Number.isInteger(t.shade) && t.shade >= 0, `shade ${t.shade}`);
      shades[t.tone].add(t.shade);
    }
    assert.ok(shades.grass.size >= 2, 'grass shades');
    assert.ok(shades.wild.size >= 2, 'wild shades');
    const random = Math.random;
    Math.random = () => { throw new Error('Math.random used'); };
    try {
      assert.deepEqual(groundTiles(LOCATIONS), tiles);
      assert.deepEqual(roads(LOCATIONS), roads(LOCATIONS));
    } finally {
      Math.random = random;
    }
  });

  test('the ground follows LOCATIONS: a moved forest makes its new spot wild', () => {
    const moved = groundTiles({ ...LOCATIONS, forest: { ...LOCATIONS.forest, x: 400, y: 200 } });
    const at = moved.find((t) => t.x <= 400 && 400 < t.x + t.w && t.y <= 200 && 200 < t.y + t.h);
    assert.equal(at.tone, 'wild');
  });

  test('drawScene paints every tile as one fillRect right after the background, before the roads', () => {
    const { ctx, calls } = fakeCtx();
    drawScene(ctx, [], new Map());
    assert.deepEqual(calls[0], ['fillRect', 0, 0, W, H]);
    const firstPath = calls.findIndex((c) => c[0] === 'beginPath' || c[0] === 'moveTo');
    assert.ok(firstPath > 0, 'roads follow the ground');
    const between = calls.slice(1, firstPath);
    assert.deepEqual([...new Set(between.map((c) => c[0]))].filter((name) => name !== 'save'), ['fillRect'], 'only ground fills before the roads');
    const ground = callsOf(between, 'fillRect');
    const key = (r) => `${r[0]},${r[1]},${r[2]},${r[3]}`;
    assert.deepEqual(ground.map((c) => key(c.slice(1))).sort(), tiles.map((t) => key([t.x, t.y, t.w, t.h])).sort());
    assert.equal(callsOf(calls.slice(firstPath), 'fillRect').length, 0, 'no ground is painted over the roads');
  });
});

describe('job 017 AC2 roads and trails', () => {
  const segments = roads(LOCATIONS);

  test('roads returns 13 frozen segments: gate to square, square to each town place, trails to the outside', () => {
    assert.ok(Object.isFrozen(segments));
    assert.equal(segments.length, 13);
    for (const s of segments) {
      assert.ok(Object.isFrozen(s));
      assert.deepEqual(Object.keys(s).sort(), ['from', 'kind', 'to', 'x1', 'x2', 'y1', 'y2']);
      assert.deepEqual([s.x1, s.y1, s.x2, s.y2], [LOCATIONS[s.from].x, LOCATIONS[s.from].y, LOCATIONS[s.to].x, LOCATIONS[s.to].y]);
    }
    assert.deepEqual(segments.map((s) => [s.from, s.to, s.kind]), expectedRoads(LOCATIONS));
  });

  test('a trail starts from the nearest town place, the earlier one on a tie', () => {
    const tied = { square: LOCATIONS.square, a: { label: 'A', x: 0, y: 0, outside: false }, b: { label: 'B', x: 20, y: 0, outside: false }, w: { label: 'W', x: 10, y: 0, outside: true } };
    assert.deepEqual(roads(tied).find((s) => s.to === 'w').from, 'a');
  });

  test('moving a place moves its road', () => {
    const moved = roads({ ...LOCATIONS, market: { ...LOCATIONS.market, x: 10, y: 10 } });
    const toMarket = moved.find((s) => s.from === 'square' && s.to === 'market');
    assert.equal(toMarket.x2, 10);
    assert.equal(toMarket.y2, 10);
  });

  test('bad input never throws: [] for a non-object, places without finite x or y are skipped', () => {
    for (const bad of [undefined, null, 7, 'x', [], [LOCATIONS.square]]) assert.deepEqual(roads(bad), []);
    const skipped = ['market', 'forge', 'junk'];
    const broken = roads({ ...LOCATIONS, market: { ...LOCATIONS.market, x: NaN }, forge: { ...LOCATIONS.forge, y: '1' }, junk: null });
    assert.equal(broken.length, 11);
    assert.ok(broken.every((s) => !skipped.includes(s.from) && !skipped.includes(s.to)));
    assert.ok(Object.isFrozen(roads(null)));
  });

  test('all terrain is drawn before any drawable, roads as wide strokes, trails as thin ones', () => {
    const busy = ROUND2_FIXTURES.find((f) => f.name === 'busy board');
    const { ctx: emptyCtx, calls: prefix } = fakeCtx();
    drawScene(emptyCtx, [], new Map());
    for (const f of [busy, FIXTURES[0], FIXTURES[1]]) {
      const { ctx, calls } = fakeCtx();
      drawScene(ctx, layout(f.world, { now: f.now, seed: 7 }), new Map());
      assert.deepEqual(calls.slice(0, prefix.length), prefix, `${f.name}: terrain is an exact prefix`);
    }
    for (const s of segments) {
      const move = prefix.findIndex((c) => c[0] === 'moveTo' && c[1] === s.x1 && c[2] === s.y1);
      assert.ok(move >= 0, `moveTo for ${s.from} -> ${s.to}`);
      assert.ok(prefix.findIndex((c, i) => i > move && c[0] === 'lineTo' && c[1] === s.x2 && c[2] === s.y2) > move, `lineTo for ${s.from} -> ${s.to}`);
    }
    assert.equal(callsOf(prefix, 'strokeRect').length, 0);
    // The line width in force at each stroke, by stroke colour.
    const widths = { road: new Set(), trail: new Set(), other: new Set() };
    let style = null;
    let width = null;
    for (const c of terrainOf()) {
      if (c[0] === 'set' && c[1] === 'strokeStyle') style = c[2];
      if (c[0] === 'set' && c[1] === 'lineWidth') width = c[2];
      if (c[0] === 'stroke') widths[style === TERRAIN_COLOURS.road ? 'road' : style === TERRAIN_COLOURS.trail ? 'trail' : 'other'].add(width);
    }
    assert.ok(widths.road.size > 0 && widths.trail.size > 0, 'both roads and trails are stroked');
    assert.equal(widths.other.size, 0);
    assert.ok(Math.min(...widths.road) > Math.max(...widths.trail), 'roads are wider than trails');
  });
});

describe('job 017 AC3 a balanced layout', () => {
  test('place rects never intersect, sit unclamped on their location, and they and their labels stay inside', () => {
    for (const seed of SEEDS) {
      const places = placesOf(layout(worldOf([]), { seed }));
      assert.equal(places.length, 14);
      for (const p of places) {
        const loc = LOCATIONS[p.key.slice('place:'.length)];
        const c = centre(p);
        assert.ok(Math.abs(c.x - loc.x) <= 0.5 && Math.abs(c.y - loc.y) <= 0.5, `${p.key} clamped: ${fmt(p)}`);
        assert.ok(inScene(p), `${p.key} outside`);
        assert.ok(inScene(placeLabelBox(p)), `${p.key} label outside`);
        for (const q of places) if (p !== q) assert.ok(!overlaps(p, q), `${p.key} ${fmt(p)} on ${q.key} ${fmt(q)}`);
      }
    }
  });

  test('resting clusters stay inside, near home, and clear of every place rect and place label', () => {
    eachScene(FIXTURES_AC2, (drawables, name, f) => {
      const places = placesOf(drawables);
      const obstacles = [...places, ...places.map(placeLabelBox)];
      for (const h of ofKind(drawables, 'hero')) {
        const box = heroLabelBox(h);
        assert.ok(inScene(h) && inScene(box), `${name}: ${h.key} outside`);
        for (const r of obstacles) {
          assert.ok(!overlaps(h, r), `${name}: ${h.key} ${fmt(h)} on ${r.key ?? r.text} ${fmt(r)}`);
          assert.ok(!overlaps(box, r), `${name}: ${h.key} label on ${r.key ?? r.text} ${fmt(r)}`);
        }
      }
      for (const hero of f.world.heroes) assertNear(byKey(drawables, `hero:${hero.role}`), hero.location, `${name}: ${hero.role}`, CROWD_NEAR);
    });
  });

  test('the merged-quest row misses every place rect and place label', () => {
    eachScene(FIXTURES_AC2, (drawables, name) => {
      const places = placesOf(drawables);
      const merged = ofKind(drawables, 'quest').filter((q) => byKey(drawables, `seal:${q.questId}`));
      assert.ok(merged.length > 0 || !name.includes('merged'), `${name}: no merged quests`);
      for (const q of merged) {
        const foot = footprint(drawables, q);
        for (const p of places) {
          assert.ok(!overlaps(foot, p), `${name}: ${q.key} ${fmt(foot)} on ${p.key} ${fmt(p)}`);
          assert.ok(!overlaps(foot, placeLabelBox(p)), `${name}: ${q.key} ${fmt(foot)} on the ${p.key} label`);
        }
      }
    });
  });
});

describe('job 017 AC4 one label style for every place', () => {
  test('placeLabelBox: frozen, same font size, wide enough, centred just under the rect; null otherwise', () => {
    const drawables = scene([job('a', 'merged'), job('b', 'build', { updated: ago(42 * MINUTE) })]);
    const heights = new Set();
    for (const d of placesOf(drawables)) {
      const box = placeLabelBox(d);
      assert.ok(Object.isFrozen(box));
      assert.deepEqual(Object.keys(box).sort(), ['h', 'text', 'w', 'x', 'y']);
      assert.equal(box.text, d.label);
      assert.ok(box.h >= 4, `${d.key} font ${box.h}`);
      assert.ok(box.w >= 0.5 * box.h * box.text.length, `${d.key} squeezed: ${box.w}`);
      assert.equal(box.x + box.w / 2, d.x + d.w / 2, `${d.key} not centred`);
      assert.ok(box.y >= d.y + d.h && box.y <= d.y + d.h + 2, `${d.key} label y ${box.y}`);
      heights.add(box.h);
    }
    assert.equal(heights.size, 1, 'one font size for every place');
    for (const d of drawables.filter((x) => x.kind !== 'place')) assert.equal(placeLabelBox(d), null, d.key);
    const place = placesOf(drawables)[0];
    for (const bad of [null, undefined, 7, 'place', [], {}, { kind: 'place' }, { ...place, label: 7 }, { ...place, x: NaN }]) {
      assert.equal(placeLabelBox(bad), null);
    }
  });

  test('each place label is one fillText on a palette.bg strip, for ready, fileless and missing art alike', () => {
    const palette = { bg: '#123456', panel: '#202020', text: '#fafafa' };
    const drawables = scene([job('a', 'merged'), job('b', 'review')]);
    const states = {
      ready: new Map(Object.keys(SPRITES).map((key) => [key, READY])),
      empty: new Map(),
      unready: new Map(Object.keys(SPRITES).map((key) => [key, { complete: false, naturalWidth: 0 }])),
    };
    for (const [state, images] of Object.entries(states)) {
      const calls = record(drawables, images, { palette });
      for (const d of placesOf(drawables)) {
        const box = placeLabelBox(d);
        const texts = calls.map((c, i) => [c, i]).filter(([c]) => c[0] === 'fillText' && c[1] === box.text);
        assert.equal(texts.length, 1, `${state}: ${d.key} label drawn ${texts.length} times`);
        const [[, , x, y, maxWidth], at] = texts[0];
        assert.equal(x, box.x + box.w / 2, `${state}: ${d.key} x`);
        assert.equal(y, box.y, `${state}: ${d.key} y`);
        assert.ok(maxWidth <= box.w, `${state}: ${d.key} maxWidth`);
        const before = calls.slice(0, at);
        assert.equal(before.findLast((c) => c[0] === 'set' && c[1] === 'textBaseline')?.[2], 'top', `${state}: ${d.key} baseline`);
        const strip = before.findLastIndex((c) => c[0] === 'fillRect' && c[1] === box.x && c[2] === box.y && c[3] === box.w && c[4] === box.h);
        assert.ok(strip >= 0, `${state}: ${d.key} has no backing strip`);
        assert.equal(calls.slice(0, strip).findLast((c) => c[0] === 'set' && c[1] === 'fillStyle')?.[2], palette.bg, `${state}: ${d.key} strip colour`);
      }
    }
  });

  test('place labels overlap no other label, no place, and no hero or hero label in any fixture', () => {
    const labels = BASE_PLACES.map(placeLabelBox);
    for (const a of labels) {
      for (const b of labels) if (a !== b) assert.ok(!overlaps(a, b), `labels ${a.text} and ${b.text}`);
      for (const p of BASE_PLACES) assert.ok(!overlaps(a, p), `label ${a.text} on ${p.key}`);
    }
    eachScene(ROUND2_FIXTURES, (drawables, name) => {
      for (const label of placesOf(drawables).map(placeLabelBox)) {
        for (const h of ofKind(drawables, 'hero')) {
          assert.ok(!overlaps(label, h) && !overlaps(label, heroLabelBox(h)), `${name}: ${label.text} label and ${h.key}`);
        }
      }
    });
  });
});

describe('job 017 AC5 every place has its own art', () => {
  const fileless = Object.keys(SPRITES).filter((key) => key.startsWith('place:') && SPRITES[key].file === null);

  test('the watchtower lost the shared barracks file and is drawn instead', () => {
    assert.ok(fileless.includes('place:watchtower'));
  });

  for (const key of fileless) {
    test(`${key} alone is a drawn shape with its label, not a placeholder box`, () => {
      const d = placeOf(key.slice('place:'.length));
      const calls = drawWithoutTerrain([d]);
      assert.equal(callsOf(calls, 'strokeRect').length, 0, 'placeholder strokeRect');
      assert.ok(callsOf(calls, 'beginPath').length >= 1, 'no beginPath');
      assert.ok(callsOf(calls, 'fill').length + callsOf(calls, 'stroke').length >= 1, 'nothing filled or stroked');
      assert.ok(textsOf(calls).includes(placeLabelBox(d).text));
    });
  }

  test('each fileless place draws its own shape', () => {
    const shapes = fileless.map((key) => drawWithoutTerrain([placeOf(key.slice('place:'.length))]).map((c) => c[0]).join(' '));
    assert.equal(new Set(shapes).size, shapes.length);
  });
});

describe('job 017 AC6 deterministic, theme-aware terrain', () => {
  test('the same input draws the same calls, and the terrain ignores time, animation and seed', () => {
    const world = ROUND2_FIXTURES.find((f) => f.name === 'busy board').world;
    const drawables = layout(world, { now: DAY, seed: 7 });
    assert.deepEqual(record(drawables, new Map(), { time: 99 }), record(drawables, new Map(), { time: 99 }));
    const n = terrainOf().length + 2;
    const prefix = (d, opts) => record(d, new Map(), opts).slice(0, n);
    const base = prefix(drawables, { time: 0, animate: false });
    assert.deepEqual(prefix(drawables, { time: 12345, animate: false }), base);
    assert.deepEqual(prefix(drawables, { time: 0, animate: true }), base);
    assert.deepEqual(prefix(layout(world, { now: DAY, seed: 0 }), {}), prefix(layout(world, { now: DAY, seed: 7 }), {}));
  });

  test('TERRAIN_COLOURS is a frozen map of mid-tone #rrggbb colours, the only ones the terrain uses', () => {
    assert.ok(Object.isFrozen(TERRAIN_COLOURS));
    const values = Object.values(TERRAIN_COLOURS);
    assert.ok(values.length >= 4);
    for (const value of values) {
      assert.ok(isHex(value), value);
      const l = luminance(value);
      assert.ok(l >= 0.03 && l <= 0.45, `${value} luminance ${l.toFixed(3)}`);
    }
    const styles = terrainOf().filter((c) => c[0] === 'set' && (c[1] === 'fillStyle' || c[1] === 'strokeStyle'));
    assert.ok(styles.length > 0);
    for (const [, prop, value] of styles) assert.ok(values.includes(value), `${prop} ${value} is not a terrain colour`);
  });

  test('the terrain is the same under the dark and the light palette', () => {
    assert.deepEqual(terrainOf(new Map(), { palette: LIGHT }), terrainOf());
    assert.deepEqual(record([], new Map(), { palette: LIGHT }).slice(0, 2), [['set', 'fillStyle', LIGHT.bg], ['fillRect', 0, 0, W, H]]);
  });
});
