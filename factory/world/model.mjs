// World model for the dashboard village. Pure and DOM-free: no I/O, no clock,
// no timers, no dependencies, so the browser and node tests load the same module.
// It turns factory/board.json data into heroes, quests and chronicle events.
// Output is plain, frozen data. Titles and reasons are untrusted and never escaped here.

/** Minutes without progress after which a quest's holders fall asleep. */
export const IDLE_SLEEP_MINUTES = 15;

/** Stages that end a quest. */
export const TERMINAL = Object.freeze(['merged', 'needs-human', 'rejected']);

const place = (label, x, y, outside = false) => Object.freeze({ label, x, y, outside });

/** Places in a 480x270 logical scene, keyed by id. Only forest and camp are outside town. */
export const LOCATIONS = Object.freeze({
  square: place('Quest board square', 240, 135),
  gate: place('Town gate', 240, 255),
  forest: place('Far forest', 30, 60, true),
  camp: place('Expedition camp', 450, 40, true),
  scriptorium: place('Scriptorium', 120, 90),
  forge: place('Forge', 340, 190),
  'training-yard': place('Training yard', 400, 225),
  watchtower: place('Watchtower', 380, 60),
  market: place('Market', 300, 110),
  studio: place('Studio', 160, 185),
  library: place('Library', 100, 145),
  castle: place('Castle', 240, 35),
  tavern: place('Tavern', 180, 230),
  campfire: place('Campfire', 300, 245),
});

const role = (roleId, agentType, name, cls, home) => Object.freeze({ role: roleId, agentType, name, cls, home });

/** The 11 heroes. `agentType` is the `.claude/agents/` name (`main` for the orchestrator). */
export const ROLES = Object.freeze([
  role('orchestrator', 'main', 'Aldric', 'Guild master', 'square'),
  role('intake', 'intake', 'Pip', 'Herald', 'gate'),
  role('researcher', 'researcher', 'Sylva', 'Ranger', 'forest'),
  role('planner', 'planner', 'Marlo', 'Cartographer', 'camp'),
  role('spec-writer', 'spec-writer', 'Quill', 'Scribe', 'scriptorium'),
  role('builder', 'builder', 'Brann', 'Smith', 'forge'),
  role('reviewer-security', 'reviewer-security', 'Cedric', 'Paladin', 'watchtower'),
  role('reviewer-ux', 'reviewer-ux', 'Lyra', 'Bard', 'market'),
  role('reviewer-ui', 'reviewer-ui', 'Iris', 'Illuminator', 'studio'),
  role('reviewer-code', 'reviewer-code', 'Orin', 'Sage', 'library'),
  role('approver', 'approver', 'Edmund', 'Steward', 'castle'),
]);

const REVIEW_KEYS = ['security', 'ux', 'ui', 'code'];
const REVIEWERS = REVIEW_KEYS.map((key) => `reviewer-${key}`);
const FLAG_VALUES = new Set(['PASS', 'CHANGES']);
const MS_PER_MINUTE = 60_000;
const NIGHT_START_HOUR = 20;
const DAY_START_HOUR = 6;

// Where each stage's quest sits and who holds it. Review holders work at their own homes.
const STAGES = {
  intake: { location: 'gate', holders: ['intake'] },
  research: { location: 'forest', holders: ['researcher'] },
  spec: { location: 'scriptorium', holders: ['spec-writer'] },
  build: { location: 'forge', holders: ['builder'] },
  checks: { location: 'training-yard', holders: ['builder'] },
  review: { location: 'square', holders: REVIEWERS, atHome: true },
  approve: { location: 'castle', holders: ['approver'] },
  'needs-human': { location: 'castle', holders: [] },
  merged: { location: 'tavern', holders: [] },
  rejected: { location: 'gate', holders: [] },
};

const OUTCOME_TEXT = { merged: 'merged', 'needs-human': 'needs you', rejected: 'rejected' };

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const asArray = (value) => (Array.isArray(value) ? value : []);
const isPositiveInteger = (value) => Number.isInteger(value) && value > 0;
const isTerminal = (stage) => TERMINAL.includes(stage);
const toMs = (value) => (typeof value === 'string' ? Date.parse(value) : NaN);
const isValidDate = (value) => Object.prototype.toString.call(value) === '[object Date]' && !Number.isNaN(value.getTime());
const isWorld = (value) => isObject(value) && Array.isArray(value.quests) && Array.isArray(value.heroes);

/**
 * True for local hours 20:00 to 05:59. False for anything that is not a valid Date.
 * @param {Date} date
 * @returns {boolean}
 */
export function isNight(date) {
  if (!isValidDate(date)) return false;
  const hour = date.getHours();
  return hour >= NIGHT_START_HOUR || hour < DAY_START_HOUR;
}

/**
 * Parses board.json text. Never throws.
 * @param {string} text
 * @returns {{ ok: true, board: object } | { ok: false }}
 */
export function parseBoard(text) {
  if (typeof text !== 'string') return { ok: false };
  let board;
  try {
    board = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (!isObject(board)) return { ok: false };
  if (Object.hasOwn(board, 'jobs') && !Array.isArray(board.jobs)) return { ok: false };
  return { ok: true, board };
}

function isValidJob(job) {
  // The typeof check matters: hasOwn coerces keys, so ['build'] would otherwise pass as 'build'.
  return isObject(job) && typeof job.id === 'string' && job.id !== ''
    && typeof job.stage === 'string' && Object.hasOwn(STAGES, job.stage);
}

function flagsOf(reviews) {
  const source = isObject(reviews) ? reviews : {};
  const entries = REVIEW_KEYS.map((key) => [key, FLAG_VALUES.has(source[key]) ? source[key] : 'pending']);
  return Object.freeze(Object.fromEntries(entries));
}

/** Valid, de-duplicated jobs in board order, with the fields the world needs. */
function normaliseJobs(board) {
  const seen = new Set();
  const entries = [];
  asArray(isObject(board) ? board.jobs : undefined).forEach((job, index) => {
    if (!isValidJob(job) || seen.has(job.id)) return;
    seen.add(job.id);
    const updatedMs = toMs(job.updated);
    entries.push({
      index,
      updatedMs: Number.isNaN(updatedMs) ? -Infinity : updatedMs,
      lastSeenMs: updatedMs,
      quest: {
        id: job.id,
        title: typeof job.title === 'string' ? job.title : '',
        issue: isPositiveInteger(job.issue) ? job.issue : null,
        stage: job.stage,
        round: isPositiveInteger(job.round) ? job.round : 1,
        location: STAGES[job.stage].location,
        flags: flagsOf(job.reviews),
        outcome: isTerminal(job.stage) ? job.stage : null,
        reason: typeof job.reason === 'string' ? job.reason : '',
      },
    });
  });
  return entries;
}

// Newer `updated` wins; on a tie (or two invalid timestamps) the later board entry wins.
const isNewer = (a, b) => a.updatedMs > b.updatedMs || (a.updatedMs === b.updatedMs && a.index > b.index);
const newest = (entries) => entries.reduce((best, entry) => (best === null || isNewer(entry, best) ? entry : best), null);

/** Whole minutes since the newer of the job's `updated` and `lastActivityAt`, or null if unknown. */
function idleMinutesOf(entry, nowMs, activityMs) {
  const seen = [entry.lastSeenMs, activityMs].filter((ms) => !Number.isNaN(ms));
  if (Number.isNaN(nowMs) || seen.length === 0) return null;
  return Math.floor(Math.max(0, nowMs - Math.max(...seen)) / MS_PER_MINUTE);
}

const freezeHero = (r, fields) => Object.freeze({
  role: r.role, name: r.name, cls: r.cls, state: 'idle', location: r.home, questId: null, idleMinutes: 0, badge: null, ...fields,
});

/**
 * One hero. The Guild master follows the active job and never sleeps. Every other hero
 * holds the newest non-terminal quest whose stage needs it, or rests.
 */
function deriveHero(r, { active, activeJobId, nowMs, activityMs, restingPlace }) {
  if (r.role === 'orchestrator') {
    return freezeHero(r, activeJobId === null ? {} : { state: 'working', questId: activeJobId });
  }
  const wanted = active.filter((e) => STAGES[e.quest.stage].holders.includes(r.role));
  const held = newest(wanted);
  if (held === null) return freezeHero(r, { location: restingPlace });
  const idleMinutes = idleMinutesOf(held, nowMs, activityMs);
  const asleep = idleMinutes !== null && idleMinutes >= IDLE_SLEEP_MINUTES;
  const stage = STAGES[held.quest.stage];
  return freezeHero(r, {
    state: asleep ? 'sleeping' : 'working',
    location: stage.atHome ? r.home : stage.location,
    questId: held.quest.id,
    idleMinutes: asleep ? idleMinutes : 0,
    badge: wanted.length > 1 ? 'II' : null,
  });
}

// Holders come from the heroes, in ROLES order, so the two always agree.
const holdersOf = (questId, heroes) => Object.freeze(
  heroes.filter((h) => h.role !== 'orchestrator' && h.questId === questId).map((h) => h.role),
);

/**
 * Derives the village from a board. Never throws and never mutates `board`.
 * @param {{ jobs?: object[] } | null} board
 * @param {{ now?: Date, lastActivityAt?: string }} [options] `now` is injected; the module never reads the clock.
 * @returns {{ heroes: object[], quests: object[], empty: boolean, activeJobId: string|null }} frozen
 */
export function deriveWorld(board, { now, lastActivityAt } = {}) {
  const entries = normaliseJobs(board);
  const active = entries.filter((e) => !isTerminal(e.quest.stage));
  const context = {
    active,
    activeJobId: newest(active)?.quest.id ?? null,
    nowMs: isValidDate(now) ? now.getTime() : NaN,
    activityMs: toMs(lastActivityAt),
    restingPlace: isNight(now) ? 'tavern' : 'campfire',
  };
  const heroes = ROLES.map((r) => deriveHero(r, context));
  const quests = entries.map((e) => Object.freeze({ ...e.quest, holders: holdersOf(e.quest.id, heroes) }));
  const { activeJobId } = context;
  return Object.freeze({
    heroes: Object.freeze(heroes),
    quests: Object.freeze(quests),
    empty: quests.length === 0,
    activeJobId,
  });
}

const event = (kind, questId, text) => Object.freeze({ kind, questId, text });

function questEvents(quest, prevQuest) {
  const events = [];
  if (prevQuest === undefined) events.push(event('new', quest.id, `New quest ${quest.id} (${quest.stage})`));
  else if (prevQuest.stage !== quest.stage) events.push(event('stage', quest.id, `${quest.id}: ${prevQuest.stage} → ${quest.stage}`));
  if (quest.outcome !== null && quest.outcome !== (prevQuest?.outcome ?? null)) {
    events.push(event('outcome', quest.id, `${quest.id} ${OUTCOME_TEXT[quest.outcome]}`));
  }
  return events;
}

/**
 * Chronicle events between two worlds: per quest in `next` order, `new` or `stage`, then
 * `outcome`, then `take` events in ROLES order. The Guild master never takes.
 * @param {object|null} prev world from deriveWorld, or null for the first frame
 * @param {object} next world from deriveWorld
 * @returns {ReadonlyArray<{ kind: 'new'|'stage'|'outcome'|'take', questId: string, text: string }>} frozen
 */
export function diffWorld(prev, next) {
  if (!isWorld(prev) || !isWorld(next)) return Object.freeze([]);
  const prevQuests = new Map(prev.quests.map((q) => [q.id, q]));
  const prevHeroes = new Map(prev.heroes.map((h) => [h.role, h]));
  const events = next.quests.flatMap((quest) => {
    const takes = next.heroes
      .filter((h) => h.role !== 'orchestrator' && h.questId === quest.id && prevHeroes.get(h.role)?.questId !== quest.id)
      .map((h) => event('take', quest.id, `${h.cls} takes quest ${quest.id}${quest.stage === 'build' ? ` (round ${quest.round})` : ''}`));
    return [...questEvents(quest, prevQuests.get(quest.id)), ...takes];
  });
  return Object.freeze(events);
}

/**
 * One plain-text sentence about a hero, for the screen-reader list.
 * @param {object} hero a hero from deriveWorld
 * @param {object|null} world the world the hero came from
 * @returns {string}
 */
export function heroSummary(hero, world) {
  const state = hero.state === 'sleeping' ? `sleeping, idle ${hero.idleMinutes}m` : hero.state;
  const quest = isWorld(world) && hero.questId !== null ? world.quests.find((q) => q.id === hero.questId) : undefined;
  const questPart = quest ? ` on quest ${quest.id}: ${quest.title}` : '';
  const label = Object.hasOwn(LOCATIONS, hero.location) ? LOCATIONS[hero.location].label : String(hero.location);
  return `${hero.name} the ${hero.cls} (${hero.role}) is ${state}${questPart} at ${label}.`;
}
