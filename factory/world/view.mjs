// Canvas village for the dashboard's World view. Read-only: it draws the world model
// (heroes, quests, review flags, outcomes) and opens the job drawer on a click.
//
// Importable in node: no top-level DOM access. Only `mountWorld` touches the DOM, and it
// reaches it through the root element's document and window. Everything else is pure.
// Board text (titles, ids) is only ever drawn with `fillText`, never parsed as HTML.

import { ROLES, LOCATIONS, deriveWorld } from './model.mjs';
import { SPRITES } from './sprites.mjs';

/** How long a hero takes to walk to a new target when animations are on. */
export const WALK_MS = 800;

const SCENE_W = 480;
const SCENE_H = 270;
const FRAME_MS = 33; // ~30 fps cap
const BLINK_MS = 500;
const MERGED_SHOWN = 8;
const ANIMATIONS_KEY = 'factory.animations';
const EMPTY_TEXT = 'No quests. Run /factory run or /factory <feature>.';

const PLACE_SIZE = Object.freeze({ w: 56, h: 40 });
const HERO_SIZE = Object.freeze({ w: 12, h: 18 });
const QUEST_SIZE = Object.freeze({ w: 12, h: 9 });
const FLAG_SIZE = Object.freeze({ w: 8, h: 12 });
// Heroes gather in front of a place, quests are pinned above it.
const QUEST_GRID = Object.freeze({ cols: 4, slots: 12, dx: 15, dy: 11, baseDy: -16 });
// Merged quests hang in one tidy row above the tavern, clear of the heroes resting in front of it
// and of the tavern itself (the id strips end just above its rect).
const MERGED_ROW = Object.freeze({ cols: MERGED_SHOWN, slots: MERGED_SHOWN, dx: 17, dy: 0, baseDy: -30 });
const JITTER = 3; // logical units of seeded wobble inside a cluster
// How far a laid-out rect can drift from its nominal spot: half the jitter plus rectAt's rounding.
const DRIFT = JITTER / 2 + 0.5;
// Hero labels: the name only, in a box under the sprite (the full "<name> the <cls>" is the hover title).
const HERO_LABEL = Object.freeze({ size: 4, gap: 1, charWidth: 0.55 });
// Heroes stand on free ground near their place: the nearest spot (to just in front of it) on a
// `step` lattice within `reach` of the place that touches no building, quest card or other hero.
// reach + DRIFT stays under the 80-unit bound the tests hold heroes to.
const HERO_SPOTS = Object.freeze({ step: 2, reach: 76, frontDy: 8 });
// The id strip under a quest card (short id text) that heroes must keep clear.
const QUEST_ID_STRIP = Object.freeze({ w: 14, h: 4 });
// Place labels: one small name under every place rect, on a backing strip (`pad` wider than the text).
const PLACE_LABEL = Object.freeze({ size: 4, gap: 1, charWidth: 0.55, pad: 2 });

// Terrain: a fixed grid of ground tiles and straight roads, the same on every frame and page load.
const TILE = 10; // divides both 480 and 270
const TERRAIN_SEED = 0x9e3779b9;
const SHADES = 3; // per tone
// A tile is wild if its centre is within `reach` (plus a seeded 0..`ragged`) of an outside place.
// reach covers the outside place rects (their tiles are at most ~41.4 away); reach + ragged keeps
// the wild well clear of the town.
const WILD = Object.freeze({ reach: 44, ragged: 10 });

/** Every colour the terrain paints. Mid-tones (WCAG luminance 0.03 to 0.45) that read on a dark or light page. */
export const TERRAIN_COLOURS = Object.freeze({
  grass0: '#4e7839',
  grass1: '#537e3c',
  grass2: '#4a7336',
  wild0: '#30502b',
  wild1: '#34552d',
  wild2: '#2d4b28',
  road: '#8c8577',
  trail: '#7a5f3e',
});
const PATH_STYLES = Object.freeze({
  road: Object.freeze({ colour: TERRAIN_COLOURS.road, width: 5 }),
  trail: Object.freeze({ colour: TERRAIN_COLOURS.trail, width: 2 }),
});

const REVIEW_KEYS = ['security', 'ux', 'ui', 'code'];
const HOME_OF = new Map(ROLES.map((r) => [r.role, r.home]));
const MARK_SPRITES = Object.freeze({ flag: 'prop:flag', alert: 'prop:alert', seal: 'prop:wax-seal', zzz: 'prop:zzz', torn: null });

const DEFAULT_PALETTE = Object.freeze({ bg: '#0d0f12', panel: '#14171c', text: '#e6e8eb' });
const FLAG_COLOURS = Object.freeze({ pending: '#8b939e', PASS: '#3fb950', CHANGES: '#f85149' });
const RED = '#f85149';
const PARCHMENT = '#d9c48f';
// Earthy tones for the drawn fallbacks (sprites upstream has no art for).
const STONE = '#8a8478';
const STONE_DARK = '#5c574f';
const TENT = '#b08a5a';
const TENT_DARK = '#6e4f2f';
const WAX_RED = '#a8231b';
const FONT = 'system-ui, sans-serif';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isValidDate = (value) => Object.prototype.toString.call(value) === '[object Date]' && !Number.isNaN(value.getTime());
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const locationOf = (id) => (Object.hasOwn(LOCATIONS, id) ? LOCATIONS[id] : LOCATIONS.square);

// ---------- layout ----------

/** FNV-1a, so each drawable gets its own stable jitter for a seed. */
function hashString(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}

/** mulberry32: a tiny deterministic PRNG. */
function mulberry32(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function jitterOf(seed, key) {
  const next = mulberry32(hashString(key) ^ seed);
  return [(next() - 0.5) * JITTER, (next() - 0.5) * JITTER];
}

/** Top-left of a `size` rect centred on (cx, cy), kept inside the scene. */
function rectAt(cx, cy, size) {
  return {
    x: clamp(Math.round(cx - size.w / 2), 0, SCENE_W - size.w),
    y: clamp(Math.round(cy - size.h / 2), 0, SCENE_H - size.h),
    w: size.w,
    h: size.h,
  };
}

const drawable = (kind, key, rect, label, { questId = null, role = null } = {}) => Object.freeze({
  kind, key, x: rect.x, y: rect.y, w: rect.w, h: rect.h, label, questId, role,
});

/** Offset of slot `index` in a centred grid of `count` items. */
function gridOffset(index, count, { cols, dx, dy }) {
  const rows = Math.ceil(count / cols);
  const row = Math.floor(index / cols);
  const inRow = Math.min(cols, count - row * cols);
  return [((index % cols) - (inRow - 1) / 2) * dx, (row - (rows - 1) / 2) * dy];
}

/** Cluster centres for items that share a location, in item order. */
function clusterCentres(items, locationIdOf, grid) {
  const counts = new Map();
  items.forEach((item) => counts.set(locationIdOf(item), (counts.get(locationIdOf(item)) ?? 0) + 1));
  const seen = new Map();
  return items.map((item) => {
    const id = locationIdOf(item);
    const index = seen.get(id) ?? 0;
    seen.set(id, index + 1);
    const [ox, oy] = gridOffset(index % grid.slots, Math.min(counts.get(id), grid.slots), grid);
    const loc = locationOf(id);
    return { cx: loc.x + ox, cy: loc.y + grid.baseDy + oy };
  });
}

/** Every quest except merged ones older than the last MERGED_SHOWN (board order). */
function visibleQuests(quests) {
  const merged = quests.filter((q) => q.stage === 'merged');
  const keep = new Set(merged.slice(-MERGED_SHOWN).map((q) => q.id));
  return quests.filter((q) => q.stage !== 'merged' || keep.has(q.id));
}

/** Merged quests get their own unjittered row (board order); the rest keep the jittered grid. */
const QUEST_ID_TEXT_MAX = 4;

/**
 * The short id drawn under a quest card: the leading job number ("012" for
 * "012-world-canvas-village"), else the first few characters. The full id is the hover title.
 * @param {string} id
 * @returns {string}
 */
export function questIdText(id) {
  const text = typeof id === 'string' ? id : '';
  const number = /^\d+/.exec(text);
  return (number ? number[0] : text).slice(0, QUEST_ID_TEXT_MAX);
}

function questDrawables(quests, seed) {
  const isMerged = (q) => q.stage === 'merged';
  const merged = quests.filter(isMerged);
  const others = quests.filter((q) => !isMerged(q));
  const centreOf = new Map([
    ...clusterCentres(merged, (q) => q.location, MERGED_ROW).map((c, i) => [merged[i], c]),
    ...clusterCentres(others, (q) => q.location, QUEST_GRID).map((c, i) => [others[i], c]),
  ]);
  return quests.map((q) => {
    const key = `quest:${q.id}`;
    const [jx, jy] = isMerged(q) ? [0, 0] : jitterOf(seed, key);
    const { cx, cy } = centreOf.get(q);
    return drawable('quest', key, rectAt(cx + jx, cy + jy, QUEST_SIZE), q.id, { questId: q.id });
  });
}

/** The drawn hero label: the name before " the ", or the whole label if there is none. */
function heroLabelText(label) {
  const cut = label.indexOf(' the ');
  return cut > 0 ? label.slice(0, cut) : label;
}

/** Label box width: room for every glyph at the label size, never narrower than the sprite. */
const heroLabelWidth = (text) => Math.max(HERO_SIZE.w, Math.ceil(HERO_LABEL.charWidth * HERO_LABEL.size * text.length));

/**
 * The logical-unit box a hero's label is drawn into, from its layout target (not a walk
 * position): centred under the sprite. Null for anything that is not a hero drawable.
 * @param {object} d a drawable from `layout`
 * @returns {Readonly<{ x: number, y: number, w: number, h: number, text: string }>|null}
 */
export function heroLabelBox(d) {
  if (!isObject(d) || d.kind !== 'hero' || typeof d.label !== 'string') return null;
  if (![d.x, d.y, d.w, d.h].every(Number.isFinite)) return null;
  const text = heroLabelText(d.label);
  const w = heroLabelWidth(text);
  return Object.freeze({ x: d.x + d.w / 2 - w / 2, y: d.y + d.h + HERO_LABEL.gap, w, h: HERO_LABEL.size, text });
}

/**
 * The logical-unit box a place's name is drawn into: centred just under its rect, the same
 * font size for every place. Null for anything that is not a place drawable.
 * @param {object} d a drawable from `layout`
 * @returns {Readonly<{ x: number, y: number, w: number, h: number, text: string }>|null}
 */
export function placeLabelBox(d) {
  if (!isObject(d) || d.kind !== 'place' || typeof d.label !== 'string') return null;
  if (![d.x, d.y, d.w, d.h].every(Number.isFinite)) return null;
  const { size, gap, charWidth, pad } = PLACE_LABEL;
  const w = Math.ceil(charWidth * size * d.label.length) + pad;
  return Object.freeze({ x: d.x + d.w / 2 - w / 2, y: d.y + d.h + gap, w, h: size, text: d.label });
}

const overlapsRect = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const insideScene = (r) => r.x >= 0 && r.y >= 0 && r.x + r.w <= SCENE_W && r.y + r.h <= SCENE_H;

/** Everything a hero centred on (cx, cy) may cover, sprite and label, wherever its jitter lands. */
function heroCell(cx, cy, labelW) {
  const w = labelW + 2 * DRIFT;
  return { x: cx - w / 2, y: cy - HERO_SIZE.h / 2 - DRIFT, w, h: HERO_SIZE.h + HERO_LABEL.gap + HERO_LABEL.size + 2 * DRIFT };
}

const spotCache = new Map();

/** Candidate hero centres within reach of a place, nearest to the spot just in front of it first. */
function spotsNear(loc) {
  const cacheKey = `${loc.x},${loc.y}`;
  if (!spotCache.has(cacheKey)) {
    const { step, reach, frontDy } = HERO_SPOTS;
    const spots = [];
    for (let dy = -reach; dy <= reach; dy += step) {
      for (let dx = -reach; dx <= reach; dx += step) {
        if (Math.hypot(dx, dy) <= reach) spots.push({ cx: loc.x + dx, cy: loc.y + dy, rank: Math.hypot(dx, dy - frontDy) });
      }
    }
    spots.sort((a, b) => a.rank - b.rank || a.cy - b.cy || a.cx - b.cx);
    spotCache.set(cacheKey, Object.freeze(spots));
  }
  return spotCache.get(cacheKey);
}

/** Quest cards with their id strips, so heroes never stand on them. */
const questFootprints = (questDs) => questDs.flatMap((q) => [
  q, { x: q.x + q.w / 2 - QUEST_ID_STRIP.w / 2, y: q.y + q.h, w: QUEST_ID_STRIP.w, h: QUEST_ID_STRIP.h },
]);

/**
 * Places each hero, in board order, on the nearest free spot near its location: clear of every
 * `obstacle` rect (buildings, quest cards, marks) and of the heroes placed before it. A hero with
 * no free spot in reach falls back to the front of its place.
 */
function heroDrawables(heroes, seed, obstacles) {
  const taken = [...obstacles]; // grows as heroes are placed (local to this layout)
  return heroes.map((h) => {
    const label = `${h.name} the ${h.cls}`;
    const labelW = heroLabelWidth(heroLabelText(label));
    const loc = locationOf(h.location);
    const fits = ({ cx, cy }) => {
      const cell = heroCell(cx, cy, labelW);
      return insideScene(cell) && !taken.some((o) => overlapsRect(cell, o));
    };
    const spot = spotsNear(loc).find(fits) ?? { cx: loc.x, cy: loc.y + HERO_SPOTS.frontDy };
    taken.push(heroCell(spot.cx, spot.cy, labelW));
    const key = `hero:${h.role}`;
    const [jx, jy] = jitterOf(seed, key);
    return drawable('hero', key, rectAt(spot.cx + jx, spot.cy + jy, HERO_SIZE), label, { questId: h.questId ?? null, role: h.role });
  });
}

function roundBanners(quests, questRects) {
  return quests.filter((q) => q.stage === 'build').map((q) => {
    const r = questRects.get(q.id);
    return drawable('text', `round:${q.id}`, rectAt(r.x + r.w / 2, r.y - 4, { w: 24, h: 6 }), `round ${q.round}`, { questId: q.id });
  });
}

/** The 4 review flags for the quest the reviewers hold, at each reviewer's home. */
function reviewFlags(heroes, quests) {
  const questId = heroes.find((h) => h.role === 'reviewer-security')?.questId ?? null;
  const quest = quests.find((q) => q.id === questId);
  if (!quest || quest.stage !== 'review') return [];
  return REVIEW_KEYS.map((key) => {
    const home = locationOf(HOME_OF.get(`reviewer-${key}`));
    const value = isObject(quest.flags) && typeof quest.flags[key] === 'string' ? quest.flags[key] : 'pending';
    return drawable('mark', `flag:${key}`, rectAt(home.x + 16, home.y - 4, FLAG_SIZE), value, { questId: quest.id });
  });
}

function outcomeMarks(quests, questRects) {
  const marks = [];
  for (const q of quests) {
    const r = questRects.get(q.id);
    const at = (dx, dy, size) => rectAt(r.x + r.w / 2 + dx, r.y + r.h / 2 + dy, size);
    if (q.stage === 'needs-human') marks.push(drawable('mark', `alert:${q.id}`, at(9, -6, { w: 6, h: 10 }), '!', { questId: q.id }));
    // Pressed onto the card's right edge, above the id text strip.
    if (q.stage === 'merged') marks.push(drawable('mark', `seal:${q.id}`, at(6, -1, { w: 6, h: 6 }), 'seal', { questId: q.id }));
    if (q.stage === 'rejected') marks.push(drawable('mark', `torn:${q.id}`, at(0, 0, { w: 8, h: 8 }), 'torn', { questId: q.id }));
  }
  return marks;
}

function sleepMarks(heroes, heroRects) {
  return heroes.filter((h) => h.state === 'sleeping').flatMap((h) => {
    const r = heroRects.get(h.role);
    return [
      drawable('mark', `zzz:${h.role}`, rectAt(r.x + r.w + 4, r.y - 2, { w: 10, h: 7 }), 'zzz', { role: h.role }),
      drawable('text', `idle:${h.role}`, rectAt(r.x + r.w / 2, r.y + r.h + 9, { w: 20, h: 6 }), `idle ${h.idleMinutes}m`, { role: h.role }),
    ];
  });
}

/**
 * Lays out a world from `deriveWorld` in a 480x270 logical scene, back to front.
 * `seed` adds small deterministic jitter inside a cluster; `now` is accepted for callers
 * but unused, because the model has already applied the clock.
 * @param {object} world
 * @param {{ now?: Date, seed?: number|null }} [options]
 * @returns {ReadonlyArray<{ kind: string, key: string, x: number, y: number, w: number, h: number,
 *   label: string, questId: string|null, role: string|null }>} frozen
 */
export function layout(world, { seed } = {}) {
  const sceneSeed = Number.isSafeInteger(seed) ? seed : 0;
  const heroes = (Array.isArray(world?.heroes) ? world.heroes : []).filter((h) => isObject(h) && typeof h.role === 'string');
  const allQuests = (Array.isArray(world?.quests) ? world.quests : []).filter((q) => isObject(q) && typeof q.id === 'string');
  const quests = visibleQuests(allQuests);

  const places = Object.entries(LOCATIONS).map(([id, loc]) => drawable('place', `place:${id}`, rectAt(loc.x, loc.y, PLACE_SIZE), loc.label));
  const questDs = questDrawables(quests, sceneSeed);
  const questRects = new Map(questDs.map((d) => [d.questId, d]));
  const banners = roundBanners(quests, questRects);
  const flags = reviewFlags(heroes, allQuests);
  const outcomes = outcomeMarks(quests, questRects);
  // Heroes are placed last among these, around (never on) buildings, their labels, quest cards and marks.
  const obstacles = [...places, ...places.map(placeLabelBox), ...questFootprints(questDs), ...banners, ...flags, ...outcomes];
  const heroDs = heroDrawables(heroes, sceneSeed, obstacles);
  const heroRects = new Map(heroDs.map((d) => [d.role, d]));
  const empty = allQuests.length === 0
    ? [drawable('text', 'empty', rectAt(LOCATIONS.square.x, LOCATIONS.square.y, { w: 240, h: 10 }), EMPTY_TEXT)]
    : [];

  return Object.freeze([
    ...places,
    ...questDs,
    ...banners,
    ...flags,
    ...outcomes,
    ...heroDs,
    ...sleepMarks(heroes, heroRects),
    ...empty,
  ]);
}

// ---------- terrain ----------

/** `[id, { x, y, outside }]` plain copies of the places with finite x and y, in key order. Never throws. */
function placedEntries(locations) {
  try {
    if (!isObject(locations)) return [];
    return Object.entries(locations)
      .filter(([, loc]) => isObject(loc) && Number.isFinite(loc.x) && Number.isFinite(loc.y))
      .map(([id, loc]) => [id, { x: loc.x, y: loc.y, outside: loc.outside === true }]);
  } catch {
    return [];
  }
}

const isOutside = (loc) => loc.outside;

/**
 * The ground under the village: a regular grid of tiles covering the whole scene. Tiles near an
 * outside place are `'wild'`, the rest `'grass'`; `shade` picks one of a few tints so the ground
 * is not a flat fill. Seeded from the tile position only, so it never changes between frames.
 * @param {object} locations like `LOCATIONS`
 * @returns {ReadonlyArray<Readonly<{ x: number, y: number, w: number, h: number, tone: 'grass'|'wild', shade: number }>>}
 */
export function groundTiles(locations) {
  const outside = placedEntries(locations).map(([, loc]) => loc).filter(isOutside);
  const tiles = [];
  for (let y = 0; y < SCENE_H; y += TILE) {
    for (let x = 0; x < SCENE_W; x += TILE) {
      const next = mulberry32(hashString(`${x},${y}`) ^ TERRAIN_SEED);
      const reach = WILD.reach + next() * WILD.ragged;
      const cx = x + TILE / 2;
      const cy = y + TILE / 2;
      const wild = outside.some((loc) => Math.hypot(cx - loc.x, cy - loc.y) <= reach);
      tiles.push(Object.freeze({ x, y, w: TILE, h: TILE, tone: wild ? 'wild' : 'grass', shade: Math.floor(next() * SHADES) }));
    }
  }
  return Object.freeze(tiles);
}

/**
 * Straight roads and trails between place centres, in `locations` key order: a road from the gate
 * to the square, a road from the square to every other town place, and a trail to every outside
 * place from the nearest town place (the earlier one on a tie). Places without a finite x and y
 * are skipped; a non-object gives `[]`. Never throws.
 * @param {object} locations like `LOCATIONS`
 * @returns {ReadonlyArray<Readonly<{ from: string, to: string, kind: 'road'|'trail', x1: number, y1: number, x2: number, y2: number }>>}
 */
export function roads(locations) {
  const places = placedEntries(locations);
  const at = new Map(places);
  const town = places.filter(([, loc]) => !isOutside(loc));
  const segment = (from, to, kind) => Object.freeze({
    from, to, kind, x1: at.get(from).x, y1: at.get(from).y, x2: at.get(to).x, y2: at.get(to).y,
  });
  const nearestTown = (loc) => {
    let best = null;
    let bestDistance = Infinity;
    for (const [id, t] of town) {
      const distance = Math.hypot(t.x - loc.x, t.y - loc.y);
      if (distance < bestDistance) [best, bestDistance] = [id, distance];
    }
    return best;
  };
  const segments = places.flatMap(([id, loc]) => {
    if (id === 'square') return [];
    if (isOutside(loc)) {
      const from = nearestTown(loc);
      return from === null ? [] : [segment(from, id, 'trail')];
    }
    if (!at.has('square')) return [];
    return [id === 'gate' ? segment('gate', 'square', 'road') : segment('square', id, 'road')];
  });
  return Object.freeze(segments);
}

// The terrain only depends on LOCATIONS, so it is worked out once. Tiles are grouped by colour
// so a frame sets each fill colour once.
const GROUND = groundTiles(LOCATIONS);
const tileColour = (tile) => TERRAIN_COLOURS[`${tile.tone}${tile.shade}`];
const GROUND_BY_COLOUR = Object.freeze([...new Set(GROUND.map(tileColour))]
  .map((colour) => [colour, GROUND.filter((tile) => tileColour(tile) === colour)]));
const ROADS = roads(LOCATIONS);
const PATHS_BY_KIND = Object.freeze(['road', 'trail'].map((kind) => [PATH_STYLES[kind], ROADS.filter((s) => s.kind === kind)]));

// ---------- hit testing ----------

const HITTABLE = new Set(['hero', 'quest']);

/**
 * The topmost hero or quest whose rect contains (x, y), edges inclusive. Never throws.
 * @returns {object|null}
 */
export function hitTest(drawables, x, y) {
  try {
    if (!Array.isArray(drawables) || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    for (let i = drawables.length - 1; i >= 0; i -= 1) {
      const d = drawables[i];
      if (!isObject(d) || !HITTABLE.has(d.kind)) continue;
      if (x >= d.x && x <= d.x + d.w && y >= d.y && y <= d.y + d.h) return d;
    }
  } catch {
    // fall through: a bad drawable never escapes into a click handler
  }
  return null;
}

// ---------- URL params and preferences ----------

/**
 * Reads `?seed=<int>` and `?at=<date>` for pixel-stable screenshots. Invalid values are null.
 * @param {string} search location.search
 * @returns {{ seed: number|null, now: Date|null }}
 */
export function sceneParams(search) {
  try {
    const params = new URLSearchParams(typeof search === 'string' ? search : '');
    const rawSeed = params.get('seed') ?? '';
    const seedValue = /^-?\d+$/.test(rawSeed) ? Number(rawSeed) : NaN;
    const rawAt = params.get('at') ?? '';
    const at = rawAt === '' ? null : new Date(rawAt);
    return { seed: Number.isSafeInteger(seedValue) ? seedValue : null, now: isValidDate(at) ? at : null };
  } catch {
    return { seed: null, now: null };
  }
}

/** `'on'` / `'off'` win; anything else follows the reduced-motion preference. */
export function initialAnimations(stored, prefersReducedMotion) {
  if (stored === 'on') return true;
  if (stored === 'off') return false;
  return !prefersReducedMotion;
}

// ---------- drawing ----------

const isReady = (image) => isObject(image) && image.complete === true && image.naturalWidth > 0;

/** Draws the sprite scaled to fit the rect (bottom-centred). False when it needs a placeholder. */
function drawSprite(ctx, images, spriteKey, x, y, w, h) {
  const sprite = spriteKey === null ? undefined : SPRITES[spriteKey];
  const image = typeof images?.get === 'function' ? images.get(spriteKey) : undefined;
  if (!sprite || sprite.file === null || !isReady(image)) return false;
  const scale = Math.min(w / sprite.w, h / sprite.h);
  const dw = sprite.w * scale;
  const dh = sprite.h * scale;
  ctx.drawImage(image, sprite.x, sprite.y, sprite.w, sprite.h, x + (w - dw) / 2, y + h - dh, dw, dh);
  return true;
}

function label(ctx, text, x, y, { size = 5, colour, maxWidth, baseline = 'top' }) {
  ctx.font = `${size}px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = baseline;
  ctx.fillStyle = colour;
  ctx.fillText(text, x, y, maxWidth);
}

function placeholder(ctx, x, y, w, h, palette) {
  ctx.fillStyle = palette.panel;
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = palette.text;
  ctx.lineWidth = 0.5;
  ctx.strokeRect(x, y, w, h);
}

// ----- drawn fallbacks for sprites upstream has no art for (`{ file: null }`) -----
// Places use their whole rect: their label is drawn under it (placeLabelBox).

/** A round-topped arch outline of radius r, standing on `base` and springing at `springY`. */
function archPath(ctx, cx, base, springY, r) {
  ctx.beginPath();
  ctx.moveTo(cx - r, base);
  ctx.lineTo(cx - r, springY);
  ctx.arc(cx, springY, r, Math.PI, 0);
  ctx.lineTo(cx + r, base);
}

/** Town gate: a stone arch with a dark opening. */
function drawArch(ctx, x, y, w, h, palette) {
  const cx = x + w / 2;
  const base = y + h;
  const outer = Math.min(w / 2 - 6, (base - y) / 2);
  const inner = outer * 0.55;
  const springY = base - outer;
  ctx.fillStyle = STONE;
  archPath(ctx, cx, base, springY, outer);
  ctx.fill();
  ctx.fillStyle = palette.bg;
  archPath(ctx, cx, base, springY, inner);
  ctx.fill();
  ctx.strokeStyle = STONE_DARK;
  ctx.lineWidth = 0.75;
  archPath(ctx, cx, base, springY, outer);
  ctx.stroke();
}

/** Expedition camp: a canvas tent with a dark door flap and a pole. */
function drawTent(ctx, x, y, w, h) {
  const cx = x + w / 2;
  const base = y + h;
  const top = y + 3;
  const half = Math.min(w / 2 - 4, (base - top) * 0.8);
  ctx.fillStyle = TENT;
  ctx.beginPath();
  ctx.moveTo(cx, top);
  ctx.lineTo(cx + half, base);
  ctx.lineTo(cx - half, base);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = TENT_DARK;
  ctx.beginPath();
  ctx.moveTo(cx, top + (base - top) * 0.4);
  ctx.lineTo(cx + half * 0.3, base);
  ctx.lineTo(cx - half * 0.3, base);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = TENT_DARK;
  ctx.lineWidth = 0.75;
  ctx.beginPath();
  ctx.moveTo(cx, top - 2);
  ctx.lineTo(cx, top + 1);
  ctx.stroke();
}

/** Traces a closed polygon through `points` ([x, y] pairs). */
function polygonPath(ctx, points) {
  ctx.beginPath();
  points.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)));
  ctx.closePath();
}

/** Crenellated top edge from `left` to `right` at `top`: 5 equal steps, merlons up, gaps down by `notch`. */
function crenellations(left, right, top, notch) {
  const step = (right - left) / 5;
  return [0, 1, 2, 3, 4].flatMap((i) => {
    const edgeY = i % 2 === 0 ? top : top + notch;
    return [[left + i * step, edgeY], [left + (i + 1) * step, edgeY]];
  });
}

/** Watchtower: a narrow stone tower with a crenellated parapet, an arrow slit, a door and a red pennant. */
function drawTower(ctx, x, y, w, h, palette) {
  const cx = x + w / 2;
  const base = y + h;
  const top = y + 7;
  const shaft = Math.min(w / 2 - 4, 8);
  const parapet = shaft + 3;
  const outline = [
    [cx - shaft, base], [cx - shaft, top + 11], [cx - parapet, top + 8],
    ...crenellations(cx - parapet, cx + parapet, top, 3),
    [cx + parapet, top + 8], [cx + shaft, top + 11], [cx + shaft, base],
  ];
  ctx.fillStyle = STONE;
  polygonPath(ctx, outline);
  ctx.fill();
  ctx.strokeStyle = STONE_DARK;
  ctx.lineWidth = 0.75;
  polygonPath(ctx, outline);
  ctx.stroke();
  ctx.fillStyle = palette.bg;
  polygonPath(ctx, [[cx - 1, top + 14], [cx + 1, top + 14], [cx + 1, top + 20], [cx - 1, top + 20]]);
  ctx.fill();
  archPath(ctx, cx, base, base - 4, 3);
  ctx.fill();
  ctx.lineWidth = 0.5;
  ctx.beginPath();
  ctx.moveTo(cx, top);
  ctx.lineTo(cx, y + 1);
  ctx.stroke();
  ctx.fillStyle = RED;
  polygonPath(ctx, [[cx, y + 1], [cx + 6, y + 2.5], [cx, y + 4]]);
  ctx.fill();
}

/** Wax seal: a deep red disc with a lighter rim. */
function drawSeal(ctx, x, y, w, h) {
  const r = Math.min(w, h) / 2;
  ctx.fillStyle = WAX_RED;
  ctx.beginPath();
  ctx.arc(x + w / 2, y + h / 2, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = RED;
  ctx.lineWidth = 0.5;
  ctx.beginPath();
  ctx.arc(x + w / 2, y + h / 2, r * 0.6, 0, Math.PI * 2);
  ctx.stroke();
}

/** Sleep: a small bubble with staggered z glyphs rising up and to the right. */
function drawZzz(ctx, x, y, w, h, palette) {
  ctx.fillStyle = palette.panel;
  ctx.beginPath();
  ctx.arc(x + w / 2, y + h / 2, Math.min(w, h) / 2, 0, Math.PI * 2);
  ctx.fill();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = palette.text;
  [['z', 0.25, 0.7, 3], ['z', 0.5, 0.5, 3.5], ['Z', 0.75, 0.3, 4]].forEach(([glyph, fx, fy, size]) => {
    ctx.font = `${size}px ${FONT}`;
    ctx.fillText(glyph, x + w * fx, y + h * fy);
  });
}

const FALLBACK_SHAPES = Object.freeze({
  'place:gate': drawArch,
  'place:camp': drawTent,
  'place:watchtower': drawTower,
  'prop:wax-seal': drawSeal,
  'prop:zzz': drawZzz,
});

/** The drawn shape for a sprite key that has no file, or null (then a labelled placeholder box). */
function fallbackShapeOf(spriteKey) {
  if (spriteKey === null || SPRITES[spriteKey]?.file !== null) return null;
  return Object.hasOwn(FALLBACK_SHAPES, spriteKey) ? FALLBACK_SHAPES[spriteKey] : null;
}

/** The place's name under its rect, on a backing strip so it reads over the ground and roads. */
function drawPlaceLabel(ctx, d, palette) {
  const box = placeLabelBox(d);
  if (!box) return;
  ctx.fillStyle = palette.bg;
  ctx.fillRect(box.x, box.y, box.w, box.h);
  label(ctx, box.text, box.x + box.w / 2, box.y, { size: box.h, colour: palette.text, maxWidth: box.w - PLACE_LABEL.pad });
}

function drawPlace(ctx, d, images, palette) {
  if (!drawSprite(ctx, images, d.key, d.x, d.y, d.w, d.h)) {
    const shape = fallbackShapeOf(d.key);
    if (shape) shape(ctx, d.x, d.y, d.w, d.h, palette);
    else placeholder(ctx, d.x, d.y, d.w, d.h, palette);
  }
  drawPlaceLabel(ctx, d, palette);
}

function drawHero(ctx, d, images, palette, x, y) {
  if (!drawSprite(ctx, images, d.key, x, y, d.w, d.h)) placeholder(ctx, x, y, d.w, d.h, palette);
  const box = heroLabelBox(d);
  if (!box) return;
  // The box is at the layout target; a walking hero carries it along by the same offset.
  const left = box.x + (x - d.x);
  label(ctx, box.text, left + box.w / 2, box.y + (y - d.y), { size: box.h, colour: palette.text, maxWidth: box.w });
}

function drawQuest(ctx, d, palette) {
  ctx.fillStyle = PARCHMENT;
  ctx.fillRect(d.x, d.y, d.w, d.h);
  ctx.strokeStyle = palette.bg;
  ctx.lineWidth = 0.5;
  ctx.strokeRect(d.x, d.y, d.w, d.h);
  // Short id only (the job number) on a dark strip, so it reads over building art; the full id
  // is the hover title.
  ctx.fillStyle = palette.bg;
  ctx.fillRect(d.x + d.w / 2 - QUEST_ID_STRIP.w / 2, d.y + d.h, QUEST_ID_STRIP.w, QUEST_ID_STRIP.h);
  label(ctx, questIdText(d.label), d.x + d.w / 2, d.y + d.h + 0.25, { size: 3.5, colour: palette.text, maxWidth: QUEST_ID_STRIP.w });
}

function drawTorn(ctx, x, y, w, h) {
  ctx.strokeStyle = RED;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y + h);
  ctx.moveTo(x + w, y);
  ctx.lineTo(x, y + h);
  ctx.stroke();
}

function drawMark(ctx, d, images, palette, x, y, blinkOn) {
  const prefix = d.key.slice(0, d.key.indexOf(':'));
  if (prefix === 'alert' && !blinkOn) return;
  const spriteKey = MARK_SPRITES[prefix] ?? null;
  if (prefix === 'torn') {
    drawTorn(ctx, x, y, d.w, d.h);
  } else if (!drawSprite(ctx, images, spriteKey, x, y, d.w, d.h)) {
    const shape = fallbackShapeOf(spriteKey);
    if (shape) shape(ctx, x, y, d.w, d.h, palette);
    else placeholder(ctx, x, y, d.w, d.h, palette);
  }
  // The red wax disc and the red X speak for themselves; their "seal" / "torn" labels sat on
  // top of the quest's id text.
  if (prefix === 'seal' || prefix === 'torn') return;
  const colour = prefix === 'flag' ? (FLAG_COLOURS[d.label] ?? FLAG_COLOURS.pending)
    : prefix === 'alert' ? RED : palette.text;
  label(ctx, d.label, x + d.w / 2, y + d.h + 0.5, { size: prefix === 'alert' ? 6 : 4, colour, maxWidth: 30 });
}

function drawText(ctx, d, palette, x, y) {
  const size = d.key === 'empty' ? 7 : 4;
  label(ctx, d.label, x + d.w / 2, y + d.h / 2, { size, colour: palette.text, maxWidth: d.w, baseline: 'middle' });
}

/**
 * Ground tiles, then roads (wide), then trails (thin). Reads only the precomputed terrain and
 * TERRAIN_COLOURS: never the drawables, time, animation, palette or scene seed, so every frame
 * starts with the same calls (and a later day/night tint has one place to hook in).
 */
function drawTerrain(ctx) {
  for (const [colour, tiles] of GROUND_BY_COLOUR) {
    ctx.fillStyle = colour;
    for (const tile of tiles) ctx.fillRect(tile.x, tile.y, tile.w, tile.h);
  }
  ctx.save();
  try {
    ctx.lineCap = 'round';
    for (const [style, segments] of PATHS_BY_KIND) {
      ctx.strokeStyle = style.colour;
      ctx.lineWidth = style.width;
      ctx.beginPath();
      for (const s of segments) {
        ctx.moveTo(s.x1, s.y1);
        ctx.lineTo(s.x2, s.y2);
      }
      ctx.stroke();
    }
  } finally {
    ctx.restore();
  }
}

/** Walk offset for heroes (and their zzz / idle tags) from the live positions map. */
function offsetOf(d, positions) {
  if (d.role === null || typeof positions?.get !== 'function') return [0, 0];
  const pos = positions.get(`hero:${d.role}`);
  return pos ? [pos.x - pos.toX, pos.y - pos.toY] : [0, 0];
}

function drawOne(ctx, d, images, opts) {
  const [ox, oy] = offsetOf(d, opts.positions);
  const x = d.x + ox;
  const y = d.y + oy;
  if (d.kind === 'place') drawPlace(ctx, d, images, opts.palette);
  else if (d.kind === 'quest') drawQuest(ctx, d, opts.palette);
  else if (d.kind === 'hero') drawHero(ctx, d, images, opts.palette, x, y);
  else if (d.kind === 'mark') drawMark(ctx, d, images, opts.palette, x, y, opts.blinkOn);
  else if (d.kind === 'text') drawText(ctx, d, opts.palette, x, y);
}

/**
 * Draws one frame: the background, the terrain (ground and roads), then the drawables in order.
 * `images` maps sprite keys to image-like `{ complete, naturalWidth }`; missing or unready art
 * becomes a placeholder box. Every place gets its label underneath. Never throws.
 * @param {CanvasRenderingContext2D} ctx
 * @param {ReadonlyArray<object>} drawables from `layout`
 * @param {Map<string, object>} images
 * @param {{ time?: number, animate?: boolean, positions?: Map, palette?: object }} [options]
 */
export function drawScene(ctx, drawables, images, { time = 0, animate = false, positions = null, palette = DEFAULT_PALETTE } = {}) {
  if (!isObject(ctx) && typeof ctx !== 'function') return;
  const opts = { positions, palette: { ...DEFAULT_PALETTE, ...palette }, blinkOn: !animate || Math.floor(time / BLINK_MS) % 2 === 0 };
  try {
    ctx.fillStyle = opts.palette.bg;
    ctx.fillRect(0, 0, SCENE_W, SCENE_H);
  } catch {
    // a broken context still gets a chance to draw the rest
  }
  try {
    drawTerrain(ctx);
  } catch {
    // no ground is better than no frame
  }
  for (const d of Array.isArray(drawables) ? drawables : []) {
    if (!isObject(d) || typeof d.key !== 'string' || typeof d.label !== 'string') continue;
    try {
      drawOne(ctx, d, images, opts);
    } catch {
      // one bad drawable or image never stops the frame
    }
  }
}

// ---------- mounting ----------

function readStorage(win, key) {
  try {
    return win.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(win, key, value) {
  try {
    win.localStorage?.setItem(key, value);
  } catch {
    // private mode or blocked storage: the choice just is not remembered
  }
}

function prefersReducedMotion(win) {
  try {
    return Boolean(win.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

function readPalette(win, doc) {
  try {
    const style = win.getComputedStyle(doc.documentElement);
    const read = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
    return { bg: read('--bg', DEFAULT_PALETTE.bg), panel: read('--panel', DEFAULT_PALETTE.panel), text: read('--text', DEFAULT_PALETTE.text) };
  } catch {
    return DEFAULT_PALETTE;
  }
}

/** Width of the root's content box: clientWidth minus horizontal padding. Hidden roots count as one scene width. */
function contentWidth(win, root) {
  const width = root.clientWidth;
  if (!(width > 0)) return SCENE_W;
  try {
    const style = win.getComputedStyle(root);
    const pad = (name) => Number.parseFloat(style.getPropertyValue(name)) || 0;
    return width - pad('padding-left') - pad('padding-right');
  } catch {
    return width;
  }
}

/** One image per art file, shared by the sprite keys that use it. URLs come from the manifest only. */
function loadImages(win, onLoad) {
  const images = new Map();
  if (typeof win.Image !== 'function') return images;
  const byFile = new Map();
  for (const [key, sprite] of Object.entries(SPRITES)) {
    if (sprite.file === null) continue;
    if (!byFile.has(sprite.file)) {
      const image = new win.Image();
      image.decoding = 'async';
      image.onload = onLoad;
      image.src = new URL(`./art/${sprite.file}`, import.meta.url).href;
      byFile.set(sprite.file, image);
    }
    images.set(key, byFile.get(sprite.file));
  }
  return images;
}

const NOOP_WORLD = Object.freeze({ update() {}, unreachable() {}, destroy() {} });

const layoutKeyOf = (drawables) => drawables.map((d) => `${d.key}@${d.x},${d.y}:${d.label}`).join('|');

/** The body of `mountWorld`; may throw on a broken DOM, which the wrapper absorbs. */
function mountWorldUnsafe(root, { onOpenJob, seed = null, now = null } = {}) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const fixedNow = isValidDate(now) ? now : null;
  const clock = () => fixedNow ?? new Date();
  const sceneSeed = Number.isSafeInteger(seed) ? seed : Math.floor(Math.random() * 0x7fffffff);
  const timeNow = () => win.performance?.now() ?? Date.now();

  const canvas = doc.createElement('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Village map of factory agents and quests. Use Board view for a text list.');
  root.append(canvas);
  const ctx = canvas.getContext('2d');
  const toggle = root.querySelector('#world-animations');
  const palette = readPalette(win, doc);

  let destroyed = false;
  let animate = toggle ? initialAnimations(readStorage(win, ANIMATIONS_KEY), prefersReducedMotion(win)) : false;
  let drawables = Object.freeze([]);
  let layoutKey = '';
  let frameId = null;
  let lastFrame = -Infinity;
  let scale = 0;
  // Per hero: the drawn position (x, y) walking from (fromX, fromY) to the layout target (toX, toY).
  const walks = new Map();
  const images = loadImages(win, () => redrawIfStill());

  function draw(time) {
    if (destroyed || !ctx) return;
    drawScene(ctx, drawables, images, { time, animate, positions: walks, palette });
  }

  function redrawIfStill() {
    if (!animate) draw(0);
  }

  function retarget(time) {
    for (const d of drawables) {
      if (d.kind !== 'hero') continue;
      const walk = walks.get(d.key);
      if (!walk) {
        walks.set(d.key, { x: d.x, y: d.y, fromX: d.x, fromY: d.y, toX: d.x, toY: d.y, start: time });
      } else if (walk.toX !== d.x || walk.toY !== d.y) {
        Object.assign(walk, { fromX: walk.x, fromY: walk.y, toX: d.x, toY: d.y, start: time });
        if (!animate) Object.assign(walk, { x: d.x, y: d.y });
      }
    }
  }

  function stepWalks(time) {
    for (const walk of walks.values()) {
      const progress = clamp((time - walk.start) / WALK_MS, 0, 1);
      walk.x = walk.fromX + (walk.toX - walk.fromX) * progress;
      walk.y = walk.fromY + (walk.toY - walk.fromY) * progress;
    }
  }

  function snapWalks() {
    for (const walk of walks.values()) Object.assign(walk, { x: walk.toX, y: walk.toY });
  }

  function frame(time) {
    frameId = null;
    if (destroyed || !animate || doc.hidden) return;
    frameId = win.requestAnimationFrame(frame);
    if (time - lastFrame < FRAME_MS) return;
    lastFrame = time;
    stepWalks(time);
    draw(time);
  }

  function startLoop() {
    if (frameId === null && animate && !doc.hidden && !destroyed && typeof win.requestAnimationFrame === 'function') {
      frameId = win.requestAnimationFrame(frame);
    }
  }

  function stopLoop() {
    if (frameId !== null) win.cancelAnimationFrame?.(frameId);
    frameId = null;
  }

  function resize() {
    try {
      const k = Math.max(1, Math.floor(contentWidth(win, root) / SCENE_W));
      if (k !== scale) {
        scale = k;
        canvas.width = SCENE_W * k;
        canvas.height = SCENE_H * k;
        // Width only: CSS (`height: auto; aspect-ratio`) keeps the height in step when max-width shrinks it.
        canvas.style.width = `${SCENE_W * k}px`;
        if (ctx) {
          ctx.setTransform(k, 0, 0, k, 0, 0);
          ctx.imageSmoothingEnabled = false;
        }
      }
      redrawIfStill();
    } catch {
      // keep the previous size
    }
  }

  /** The hero or quest under a mouse event (CSS pixels mapped to logical units), or null. */
  function hitAt(event) {
    const rect = canvas.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    const x = ((event.clientX - rect.left) * SCENE_W) / rect.width;
    const y = ((event.clientY - rect.top) * SCENE_H) / rect.height;
    return hitTest(drawables, x, y);
  }

  /** The clickable drawable (one with a job) under a mouse event, or null. */
  function jobAt(event) {
    const hit = hitAt(event);
    return hit && hit.questId !== null ? hit : null;
  }

  function onClick(event) {
    try {
      const hit = jobAt(event);
      if (hit && typeof onOpenJob === 'function') onOpenJob(hit.questId);
    } catch {
      // a failed click does nothing
    }
  }

  function onMouseMove(event) {
    try {
      const hit = hitAt(event);
      const cursor = hit && hit.questId !== null ? 'pointer' : '';
      if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor;
      // The full "<name> the <cls>" of a hero, or the full id of a quest. Plain text only.
      const title = hit ? hit.label : '';
      if (canvas.title !== title) canvas.title = title;
    } catch {
      // keep the current cursor and title
    }
  }

  function onToggle() {
    animate = Boolean(toggle.checked);
    writeStorage(win, ANIMATIONS_KEY, animate ? 'on' : 'off');
    if (animate) {
      startLoop();
    } else {
      stopLoop();
      snapWalks();
      draw(0);
    }
  }

  function onVisibility() {
    if (doc.hidden) stopLoop();
    else startLoop();
  }

  const observer = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(resize) : null;
  observer?.observe(root);
  win.addEventListener('resize', resize);
  doc.addEventListener('visibilitychange', onVisibility);
  canvas.addEventListener('click', onClick);
  canvas.addEventListener('mousemove', onMouseMove);
  if (toggle) {
    toggle.checked = animate;
    toggle.addEventListener('change', onToggle);
  }
  resize();
  startLoop();

  return {
    update(board) {
      try {
        if (destroyed) return;
        const at = clock();
        const next = layout(deriveWorld(board, { now: at }), { now: at, seed: sceneSeed });
        const key = layoutKeyOf(next);
        if (key === layoutKey) return;
        layoutKey = key;
        drawables = next;
        retarget(timeNow());
        redrawIfStill();
      } catch {
        // keep the last good scene; the board view and poll() carry on
      }
    },
    unreachable() {
      // The last good scene stays on screen; the header's live text reports the error.
    },
    destroy() {
      if (destroyed) return;
      stopLoop();
      destroyed = true;
      observer?.disconnect();
      win.removeEventListener('resize', resize);
      doc.removeEventListener('visibilitychange', onVisibility);
      canvas.removeEventListener('click', onClick);
      canvas.removeEventListener('mousemove', onMouseMove);
      toggle?.removeEventListener('change', onToggle);
      for (const image of new Set(images.values())) image.onload = null;
      canvas.remove();
    },
  };
}

/**
 * Mounts the village canvas into `root` (the `#world` section). Never throws: if the canvas
 * cannot be set up, it returns a world that does nothing, so Board view keeps working.
 * @param {HTMLElement} root contains `#world-bar` with the `#world-animations` checkbox
 * @param {{ onOpenJob?: (id: string) => void, onOpenEpic?: Function, seed?: number|null, now?: Date|null }} [options]
 *   `seed: null` picks a random seed; `now` pins the clock for every derive and layout.
 *   `onOpenEpic` is accepted for the epics camp and unused for now.
 * @returns {{ update(board: object): void, unreachable(): void, destroy(): void }}
 */
export function mountWorld(root, options = {}) {
  try {
    return mountWorldUnsafe(root, options);
  } catch {
    return NOOP_WORLD;
  }
}
