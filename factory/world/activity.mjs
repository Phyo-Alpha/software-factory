// Activity model for the dashboard village. Pure and DOM-free: no I/O, no clock,
// no timers, so the browser and node tests load the same module.
// It turns redacted activity-hook lines (factory/hooks/activity.mjs) into hero actions.
// Output is plain, frozen data. `target` and `host` are untrusted and kept as data,
// never parsed or escaped here; the view renders them as text.

import { ROLES } from './model.mjs';

/** Longest `target` or `host` string kept, matching the hook's field cap. */
const MAX_FIELD_CHARS = 120;
/** Most live subagent ids tracked per hero; the oldest is dropped beyond this. */
const MAX_INSTANCES = 8;
/** Consecutive failures from one agent that summon a monster. */
const MONSTER_STREAK = 3;
/** Lines stamped further than this past `now` are refused (clock skew or forgery). */
const MAX_FUTURE_SKEW_MS = 60_000;

const ACTIONS = new Set([
  'scouting', 'hammering', 'training', 'dummy-wins', 'monster', 'exploring', 'departing', 'returning', 'working',
]);
const OK_BY_EVENT = Object.freeze({
  PreToolUse: null, PostToolUse: true, PostToolUseFailure: false, SubagentStart: null, SubagentStop: null,
});
const SCOUT_TOOLS = new Set(['Read', 'Grep', 'Glob']);
const HAMMER_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const TRAINING_TARGETS = new Set(['npm', 'node', 'bash', 'npx']);
const ROLE_BY_AGENT_TYPE = new Map(ROLES.map((r) => [r.agentType, r.role]));
const ORCHESTRATOR_AGENT_TYPE = 'main';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStringOrNull = (value) => value === null || typeof value === 'string';
const isCount = (value) => Number.isInteger(value) && value >= 0;
const toMs = (value) => (typeof value === 'string' ? Date.parse(value) : NaN);
const isTimestampOrNull = (value) => value === null || !Number.isNaN(toMs(value));
const isValidDate = (value) => Object.prototype.toString.call(value) === '[object Date]' && !Number.isNaN(value.getTime());
const cap = (value) => (typeof value === 'string' ? value.slice(0, MAX_FIELD_CHARS) : null);
const toIso = (ms) => new Date(ms).toISOString();
const laterIso = (current, ms) => (current !== null && toMs(current) >= ms ? current : toIso(ms));
const normaliseIso = (value) => (value === null ? null : toIso(toMs(value)));

const INITIAL_HERO = Object.freeze({
  action: null,
  target: null,
  host: null,
  strikes: 0,
  failStreak: 0,
  failAgentId: null,
  instances: Object.freeze([]),
  badge: null,
  lastAt: null,
});

/** A fresh frozen hero holding exactly the contract fields, with its own frozen instances. */
const freezeHero = (hero) => Object.freeze({
  action: hero.action,
  target: cap(hero.target),
  host: cap(hero.host),
  strikes: hero.strikes,
  failStreak: hero.failStreak,
  failAgentId: hero.failAgentId,
  instances: Object.freeze([...hero.instances]),
  badge: hero.badge,
  lastAt: normaliseIso(hero.lastAt),
});

const freezeState = (heroes, lastActivityAt) => Object.freeze({
  heroes: Object.freeze(Object.fromEntries(ROLES.map((r) => [r.role, freezeHero(heroes[r.role])]))),
  lastActivityAt: normaliseIso(lastActivityAt),
});

/**
 * The empty activity state: one idle hero per role and no activity yet.
 * @returns {{ heroes: Record<string, object>, lastActivityAt: null }} deep-frozen
 */
export function initialActivity() {
  return freezeState(Object.fromEntries(ROLES.map((r) => [r.role, INITIAL_HERO])), null);
}

function isValidHero(hero) {
  return isObject(hero)
    && (hero.action === null || ACTIONS.has(hero.action))
    && isStringOrNull(hero.target)
    && isStringOrNull(hero.host)
    && isCount(hero.strikes)
    && isCount(hero.failStreak)
    && isStringOrNull(hero.failAgentId)
    && Array.isArray(hero.instances)
    && hero.instances.length <= MAX_INSTANCES
    && hero.instances.every((id) => typeof id === 'string')
    && (hero.badge === null || hero.badge === 'II')
    && isTimestampOrNull(hero.lastAt);
}

function isActivityState(state) {
  return isObject(state)
    && isObject(state.heroes)
    && ROLES.every((r) => Object.hasOwn(state.heroes, r.role) && isValidHero(state.heroes[r.role]))
    && isTimestampOrNull(state.lastActivityAt);
}

/** True when `ok` is what the hook writes for this event (null may also be absent). */
function okMatches(line) {
  const expected = OK_BY_EVENT[line.event];
  return expected === null ? line.ok === null || line.ok === undefined : line.ok === expected;
}

/** The line's timestamp in ms when it is applicable, else NaN. */
function validLineMs(line, nowMs) {
  if (!isObject(line)) return NaN;
  if (typeof line.event !== 'string' || !Object.hasOwn(OK_BY_EVENT, line.event)) return NaN;
  if (typeof line.agent_type !== 'string' || !ROLE_BY_AGENT_TYPE.has(line.agent_type)) return NaN;
  if (![line.tool, line.target, line.agent_id].every(isStringOrNull)) return NaN;
  if (!okMatches(line)) return NaN;
  const ms = toMs(line.ts);
  if (Number.isNaN(ms) || ms - nowMs > MAX_FUTURE_SKEW_MS) return NaN;
  return ms;
}

/** The action a line shows when no monster is around. */
function normalAction({ event, tool, target }) {
  const quiet = { target: null, host: null };
  if (event === 'SubagentStart') return { action: 'departing', ...quiet };
  if (event === 'SubagentStop') return { action: 'returning', ...quiet };
  if (SCOUT_TOOLS.has(tool)) return { action: 'scouting', target: cap(target), host: null };
  if (HAMMER_TOOLS.has(tool)) return { action: 'hammering', target: cap(target), host: null };
  if (tool === 'WebFetch') return { action: 'exploring', target: null, host: cap(target) };
  if (tool === 'WebSearch') return { action: 'exploring', ...quiet };
  if (tool === 'Bash' && TRAINING_TARGETS.has(target)) {
    return { action: event === 'PostToolUseFailure' ? 'dummy-wins' : 'training', target, host: null };
  }
  return { action: 'working', ...quiet };
}

function nextStreak(hero, { event, agent_id: agentId }) {
  if (event === 'PostToolUseFailure') {
    return hero.failAgentId === agentId && hero.failStreak > 0
      ? { failStreak: hero.failStreak + 1, failAgentId: agentId }
      : { failStreak: 1, failAgentId: agentId };
  }
  if (event === 'PostToolUse' && hero.failStreak > 0 && hero.failAgentId === agentId) {
    return { failStreak: 0, failAgentId: null };
  }
  return { failStreak: hero.failStreak, failAgentId: hero.failAgentId };
}

function nextInstances(instances, { event, agent_id: agentId }) {
  if (typeof agentId !== 'string') return instances;
  if (event === 'SubagentStop') return instances.filter((id) => id !== agentId);
  if (event !== 'SubagentStart' || instances.includes(agentId)) return instances;
  return [...instances, agentId].slice(-MAX_INSTANCES);
}

/** One valid line applied to one hero, in the spec's order. Returns a new plain hero. */
function applyLine(hero, line, ms) {
  const lastAt = laterIso(hero.lastAt, ms);
  const streak = nextStreak(hero, line);
  const shown = normalAction(line);
  const action = streak.failStreak >= MONSTER_STREAK ? 'monster' : shown.action;
  const struck = HAMMER_TOOLS.has(line.tool) && line.event === 'PostToolUse' && line.ok === true;
  const instances = nextInstances(hero.instances, line);
  return {
    ...hero,
    ...streak,
    ...shown,
    action,
    strikes: hero.strikes + (struck ? 1 : 0),
    instances,
    badge: instances.length >= 2 ? 'II' : null,
    lastAt,
  };
}

/**
 * Applies activity-hook lines, in array order, to an activity state. Never throws and
 * never mutates its inputs. Invalid lines are skipped; an invalid `state` counts as
 * `initialActivity()`. `main` (Guild master) lines apply only while a job is active.
 * @param {object} state a state from initialActivity or reduceActivity
 * @param {object[]} lines parsed activity.jsonl lines
 * @param {{ activeJobId?: string|null, now?: Date }} [options] `now` is injected and only
 *   guards against lines stamped more than 60 s in the future; the module never reads the clock.
 * @returns {{ heroes: Record<string, object>, lastActivityAt: string|null }} deep-frozen
 */
export function reduceActivity(state, lines, options) {
  const base = isActivityState(state) ? state : initialActivity();
  const { activeJobId, now } = isObject(options) ? options : {};
  const mainActive = typeof activeJobId === 'string' && activeJobId !== '';
  const nowMs = isValidDate(now) ? now.getTime() : Infinity;
  let heroes = base.heroes;
  let lastActivityAt = base.lastActivityAt;
  for (const line of Array.isArray(lines) ? lines : []) {
    const ms = validLineMs(line, nowMs);
    if (Number.isNaN(ms)) continue;
    if (line.agent_type === ORCHESTRATOR_AGENT_TYPE && !mainActive) continue;
    const role = ROLE_BY_AGENT_TYPE.get(line.agent_type);
    heroes = { ...heroes, [role]: applyLine(heroes[role], line, ms) };
    lastActivityAt = laterIso(lastActivityAt, ms);
  }
  return freezeState(heroes, lastActivityAt);
}
