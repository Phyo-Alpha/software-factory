import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { initialActivity, reduceActivity } from '../factory/world/activity.mjs';
import { ROLES, deriveWorld } from '../factory/world/model.mjs';

const MODULE_URL = new URL('../factory/world/activity.mjs', import.meta.url);
const PACKAGE_JSON = new URL('../package.json', import.meta.url);

const NOW = new Date(2026, 11, 2, 12, 0);
const MINUTE = 60_000;
const ago = (ms, from = NOW) => new Date(from.getTime() - ms).toISOString();
const OK_BY_EVENT = { PreToolUse: null, PostToolUse: true, PostToolUseFailure: false, SubagentStart: null, SubagentStop: null };
const TOOL_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'];
const line = (fields = {}) => {
  const event = fields.event ?? 'PostToolUse';
  return {
    ts: ago(MINUTE), agent_type: 'builder', agent_id: 'b-1', event, tool: 'Read', target: 'src/a.js', ok: OK_BY_EVENT[event], ...fields,
  };
};
const reduce = (lines, opts = {}, state = initialActivity()) => reduceActivity(state, lines, { activeJobId: '013-x', now: NOW, ...opts });
const builderAfter = (lines, opts) => reduce(lines, opts).heroes.builder;
const fail = (fields = {}) => line({ event: 'PostToolUseFailure', tool: 'Bash', target: 'npm', ...fields });

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

function assertDeepFrozen(value, where = 'state') {
  if (value === null || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value), `${where} frozen`);
  for (const [key, child] of Object.entries(value)) assertDeepFrozen(child, `${where}.${key}`);
}

function collectArrays(value, path = 'state', found = []) {
  if (Array.isArray(value)) found.push(path);
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) collectArrays(child, `${path}.${key}`, found);
  }
  return found;
}

const INITIAL_HERO = {
  action: null, target: null, host: null, strikes: 0, failStreak: 0, failAgentId: null, instances: [], badge: null, lastAt: null,
};

describe('State contract', () => {
  test('initialActivity has one hero per role, all initial, and is deep-frozen', () => {
    const state = initialActivity();
    assert.deepEqual(Object.keys(state).sort(), ['heroes', 'lastActivityAt']);
    assert.equal(state.lastActivityAt, null);
    assert.deepEqual(Object.keys(state.heroes).sort(), ROLES.map((r) => r.role).sort());
    assert.equal(Object.keys(state.heroes).length, 11);
    for (const hero of Object.values(state.heroes)) assert.deepEqual(hero, INITIAL_HERO);
    assertDeepFrozen(state);
  });

  test('reduceActivity returns a new deep-frozen state of the same shape', () => {
    const input = initialActivity();
    const state = reduce([line(), line({ event: 'SubagentStart', tool: null, target: null })], {}, input);
    assert.notEqual(state, input);
    assert.deepEqual(Object.keys(state.heroes).sort(), Object.keys(input.heroes).sort());
    for (const hero of Object.values(state.heroes)) {
      assert.deepEqual(Object.keys(hero).sort(), Object.keys(INITIAL_HERO).sort());
    }
    assertDeepFrozen(state);
  });

  test('a valid but unfrozen input state still yields a deep-frozen result', () => {
    const plain = JSON.parse(JSON.stringify(initialActivity()));
    const state = reduce([], {}, plain);
    assert.deepEqual(state, initialActivity());
    assertDeepFrozen(state);
  });
});

// ---------- AC1: tool actions ----------

describe('AC1 tool actions', () => {
  for (const tool of ['Read', 'Grep', 'Glob']) {
    test(`${tool} gives scouting with the target on every tool event`, () => {
      for (const event of TOOL_EVENTS) {
        const hero = builderAfter([line({ event, tool, target: 'src/x.js' })]);
        assert.equal(hero.action, 'scouting', event);
        assert.equal(hero.target, 'src/x.js', event);
        assert.equal(hero.host, null, event);
      }
    });
  }

  for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) {
    test(`${tool} gives hammering with the target on every tool event`, () => {
      for (const event of TOOL_EVENTS) {
        const hero = builderAfter([line({ event, tool, target: 'src/y.js' })]);
        assert.equal(hero.action, 'hammering', event);
        assert.equal(hero.target, 'src/y.js', event);
        assert.equal(hero.host, null, event);
      }
    });
  }

  test('strikes rise by exactly 1 per successful PostToolUse edit and not for Pre or Failure', () => {
    const hero = builderAfter([
      line({ event: 'PreToolUse', tool: 'Edit' }),
      line({ event: 'PostToolUse', tool: 'Edit' }),
      line({ event: 'PostToolUseFailure', tool: 'Write' }),
      line({ event: 'PostToolUse', tool: 'Write' }),
      line({ event: 'PostToolUse', tool: 'MultiEdit' }),
      line({ event: 'PostToolUse', tool: 'NotebookEdit' }),
      line({ event: 'PostToolUse', tool: 'Read' }),
    ]);
    assert.equal(hero.strikes, 4);
  });

  test('strikes are cumulative across reduce calls', () => {
    const first = reduce([line({ tool: 'Edit' })]);
    const second = reduce([line({ tool: 'Edit' })], {}, first);
    assert.equal(second.heroes.builder.strikes, 2);
  });

  test('WebFetch gives exploring with host from target and target null', () => {
    for (const event of TOOL_EVENTS) {
      const hero = reduce([line({ agent_type: 'researcher', event, tool: 'WebFetch', target: 'nodejs.org' })]).heroes.researcher;
      assert.equal(hero.action, 'exploring', event);
      assert.equal(hero.host, 'nodejs.org', event);
      assert.equal(hero.target, null, event);
    }
  });

  test('WebSearch gives exploring with host null', () => {
    for (const event of TOOL_EVENTS) {
      const hero = reduce([line({ agent_type: 'researcher', event, tool: 'WebSearch', target: null })]).heroes.researcher;
      assert.equal(hero.action, 'exploring', event);
      assert.equal(hero.host, null, event);
    }
  });

  test('other tools (null, Task, TodoWrite, unknown) give working with null target and host', () => {
    for (const tool of [null, 'Task', 'TodoWrite', 'SomethingNew']) {
      for (const event of TOOL_EVENTS) {
        const hero = builderAfter([line({ tool: 'Read' }), line({ event, tool, target: 'leak?' })]);
        assert.equal(hero.action, 'working', `${tool} ${event}`);
        assert.equal(hero.target, null, `${tool} ${event}`);
        assert.equal(hero.host, null, `${tool} ${event}`);
      }
    }
  });

  test('the action reflects the last applied line', () => {
    const hero = builderAfter([line({ tool: 'Edit' }), line({ tool: 'Grep', target: 'src' })]);
    assert.equal(hero.action, 'scouting');
    assert.equal(hero.target, 'src');
  });

  test('lines for one role leave the other heroes untouched', () => {
    const state = reduce([line({ tool: 'Edit' })]);
    for (const [role, hero] of Object.entries(state.heroes)) {
      if (role !== 'builder') assert.deepEqual(hero, INITIAL_HERO, role);
    }
  });
});

// ---------- AC2: training and monsters ----------

describe('AC2 training and monsters', () => {
  for (const target of ['npm', 'node', 'bash', 'npx']) {
    test(`Bash ${target} trains on Pre and Post and the dummy wins on Failure`, () => {
      for (const event of ['PreToolUse', 'PostToolUse']) {
        const hero = builderAfter([line({ event, tool: 'Bash', target })]);
        assert.equal(hero.action, 'training', event);
        assert.equal(hero.target, target, event);
        assert.equal(hero.host, null, event);
      }
      const hero = builderAfter([line({ event: 'PostToolUseFailure', tool: 'Bash', target })]);
      assert.equal(hero.action, 'dummy-wins');
      assert.equal(hero.target, target);
    });
  }

  test('Bash with any other target gives working', () => {
    for (const target of ['git', 'NPM', 'npm test', null, '']) {
      for (const event of TOOL_EVENTS) {
        const hero = builderAfter([line({ event, tool: 'Bash', target })]);
        assert.equal(hero.action, 'working', `${target} ${event}`);
        assert.equal(hero.target, null, `${target} ${event}`);
      }
    }
  });

  test('three failures in a row from one agent_id summon a monster', () => {
    const hero = builderAfter([fail(), fail({ tool: 'Read' }), fail({ tool: 'Edit' })]);
    assert.equal(hero.failStreak, 3);
    assert.equal(hero.failAgentId, 'b-1');
    assert.equal(hero.action, 'monster');
  });

  test('two failures are not yet a monster', () => {
    const hero = builderAfter([fail(), fail()]);
    assert.equal(hero.failStreak, 2);
    assert.equal(hero.action, 'dummy-wins');
  });

  test('the monster stays for every later line until a success from the same agent_id', () => {
    const later = [
      line({ event: 'PreToolUse', tool: 'Read' }),
      line({ event: 'PostToolUse', tool: 'Read', agent_id: 'b-2' }),
      line({ event: 'SubagentStart', tool: null, target: null, agent_id: 'b-3' }),
      fail({ tool: 'Grep' }),
    ];
    let state = reduce([fail(), fail(), fail()]);
    for (const l of later) {
      state = reduce([l], {}, state);
      assert.equal(state.heroes.builder.action, 'monster', l.event);
    }
    assert.equal(state.heroes.builder.failStreak, 4);
    state = reduce([line({ event: 'PostToolUse', tool: 'Grep', target: 'src' })], {}, state);
    const hero = state.heroes.builder;
    assert.equal(hero.failStreak, 0);
    assert.equal(hero.failAgentId, null);
    assert.equal(hero.action, 'scouting');
    assert.equal(hero.target, 'src');
  });

  test('a success from the same id after one failure resets the streak', () => {
    const hero = builderAfter([fail(), line({ tool: 'Edit' })]);
    assert.equal(hero.failStreak, 0);
    assert.equal(hero.failAgentId, null);
    assert.equal(hero.action, 'hammering');
  });

  test('a failure from a different agent_id starts a new streak at 1 for that id', () => {
    const hero = builderAfter([fail(), fail(), fail({ agent_id: 'b-2' })]);
    assert.equal(hero.failStreak, 1);
    assert.equal(hero.failAgentId, 'b-2');
    assert.equal(hero.action, 'dummy-wins');
  });

  test('a different agent_id breaks a monster streak by failing', () => {
    const hero = builderAfter([fail(), fail(), fail(), fail({ agent_id: 'b-2', tool: 'Read' })]);
    assert.equal(hero.failStreak, 1);
    assert.equal(hero.failAgentId, 'b-2');
    assert.equal(hero.action, 'scouting');
  });

  test('failures of unrecognised tools count toward the monster', () => {
    const hero = builderAfter([fail({ tool: 'Task' }), fail({ tool: null }), fail({ tool: 'Bash', target: 'git' })]);
    assert.equal(hero.action, 'monster');
  });

  test('main-session null agent_id streaks work for the orchestrator', () => {
    const main = { agent_type: 'main', agent_id: null };
    const hero = reduce([fail(main), fail(main), fail(main)]).heroes.orchestrator;
    assert.equal(hero.action, 'monster');
    assert.equal(hero.failAgentId, null);
    assert.equal(hero.failStreak, 3);
  });
});

// ---------- AC3: subagents ----------

describe('AC3 subagents', () => {
  const start = (id, agentType = 'reviewer-code') => line({ event: 'SubagentStart', agent_type: agentType, agent_id: id, tool: null, target: null });
  const stop = (id, agentType = 'reviewer-code') => line({ event: 'SubagentStop', agent_type: agentType, agent_id: id, tool: null, target: null });
  const sage = (lines, state) => reduce(lines, {}, state).heroes['reviewer-code'];

  test('SubagentStart departs, clears target and host and appends the id', () => {
    const hero = sage([line({ agent_type: 'reviewer-code', tool: 'Read', target: 'x' }), start('r-1')]);
    assert.equal(hero.action, 'departing');
    assert.equal(hero.target, null);
    assert.equal(hero.host, null);
    assert.deepEqual(hero.instances, ['r-1']);
    assert.equal(hero.badge, null);
  });

  test('a repeated start does not duplicate the id', () => {
    assert.deepEqual(sage([start('r-1'), start('r-1')]).instances, ['r-1']);
  });

  test('two live instances give the II badge, and stopping one clears it', () => {
    const two = sage([start('r-1'), start('r-2')]);
    assert.deepEqual(two.instances, ['r-1', 'r-2']);
    assert.equal(two.badge, 'II');
    const one = sage([start('r-1'), start('r-2'), stop('r-1')]);
    assert.equal(one.action, 'returning');
    assert.deepEqual(one.instances, ['r-2']);
    assert.equal(one.badge, null);
  });

  test('SubagentStop of an unknown id returns without changing instances', () => {
    const hero = sage([start('r-1'), stop('zzz')]);
    assert.equal(hero.action, 'returning');
    assert.deepEqual(hero.instances, ['r-1']);
  });

  test('a 9th distinct id drops the oldest so instances never exceed 8', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `r-${i + 1}`);
    let state = initialActivity();
    for (const id of ids) {
      state = reduce([start(id)], {}, state);
      assert.ok(state.heroes['reviewer-code'].instances.length <= 8);
    }
    assert.deepEqual(state.heroes['reviewer-code'].instances, ids.slice(4));
    assert.equal(state.heroes['reviewer-code'].badge, 'II');
  });

  test('a null agent_id changes the action but not instances', () => {
    const started = sage([start('r-1'), start(null)]);
    assert.equal(started.action, 'departing');
    assert.deepEqual(started.instances, ['r-1']);
    const stopped = sage([start('r-1'), stop(null)]);
    assert.equal(stopped.action, 'returning');
    assert.deepEqual(stopped.instances, ['r-1']);
  });

  test('instances stay frozen arrays', () => {
    const hero = sage([start('r-1'), start('r-2')]);
    assert.ok(Array.isArray(hero.instances));
    assert.ok(Object.isFrozen(hero.instances));
  });
});

// ---------- AC4: roles and the Guild master ----------

describe('AC4 roles and the Guild master', () => {
  test('every ROLES agentType maps to its role', () => {
    for (const r of ROLES) {
      const state = reduce([line({ agent_type: r.agentType, tool: 'Grep', target: 'src' })]);
      assert.equal(state.heroes[r.role].action, 'scouting', r.role);
      const others = Object.entries(state.heroes).filter(([role]) => role !== r.role);
      for (const [role, hero] of others) assert.equal(hero.action, null, `${r.agentType} must not touch ${role}`);
    }
  });

  test('main lines are ignored entirely without an active job', () => {
    for (const activeJobId of [null, undefined, '', 42]) {
      const state = reduce([line({ agent_type: 'main', agent_id: null, tool: 'Edit' })], { activeJobId });
      assert.deepEqual(state.heroes.orchestrator, INITIAL_HERO, String(activeJobId));
      assert.equal(state.lastActivityAt, null, String(activeJobId));
    }
  });

  test('main lines are ignored when options are missing entirely', () => {
    const state = reduceActivity(initialActivity(), [line({ agent_type: 'main', agent_id: null })]);
    assert.equal(state.heroes.orchestrator.action, null);
    assert.equal(state.lastActivityAt, null);
  });

  test('with an active job, main lines update the orchestrator like any other role', () => {
    const ts = ago(2 * MINUTE);
    const state = reduce([line({ agent_type: 'main', agent_id: null, tool: 'Edit', target: 'a.js', ts })], { activeJobId: '013-x' });
    const hero = state.heroes.orchestrator;
    assert.equal(hero.action, 'hammering');
    assert.equal(hero.target, 'a.js');
    assert.equal(hero.strikes, 1);
    assert.equal(hero.lastAt, ts);
    assert.equal(state.lastActivityAt, ts);
  });

  test('a non-main role is applied even when there is no active job', () => {
    assert.equal(reduce([line()], { activeJobId: null }).heroes.builder.action, 'scouting');
  });
});

// ---------- AC5: robust input ----------

describe('AC5 robust input', () => {
  const skipped = (bad) => {
    const state = reduce([bad]);
    assert.deepEqual(state, initialActivity(), JSON.stringify(bad));
  };

  test('non-object lines are skipped', () => {
    for (const bad of [null, undefined, 0, 'line', true, [], [line()]]) skipped(bad);
  });

  test('unknown events, including cost, are skipped', () => {
    for (const event of ['cost', 'Stop', 'SessionStart', '', null, 7]) skipped({ ...line(), event });
  });

  test('agent_type outside ROLES is skipped', () => {
    for (const agentType of ['orchestrator', 'hacker', 'Builder', '', null, undefined, 3, ['builder'], 'toString', '__proto__']) {
      skipped({ ...line(), agent_type: agentType });
    }
  });

  test('bad ts is skipped', () => {
    for (const ts of [undefined, null, 12345, 'not a date', '', {}, NOW]) skipped({ ...line(), ts });
  });

  test('ts more than 60 s after now is skipped, up to 60 s is applied', () => {
    skipped(line({ ts: new Date(NOW.getTime() + 60_001).toISOString() }));
    const edge = new Date(NOW.getTime() + 60_000).toISOString();
    assert.equal(reduce([line({ ts: edge })]).lastActivityAt, edge);
  });

  test('without a valid now no skew check is applied', () => {
    const future = new Date(NOW.getTime() + 3_600_000).toISOString();
    for (const now of [undefined, null, 'now', new Date('nope'), NOW.getTime()]) {
      assert.equal(reduce([line({ ts: future })], { now }).lastActivityAt, future, String(now));
    }
  });

  test('tool, target or agent_id that are neither string nor null are skipped', () => {
    for (const key of ['tool', 'target', 'agent_id']) {
      for (const value of [undefined, 1, true, {}, ['Read']]) skipped({ ...line(), [key]: value });
    }
  });

  test('ok must match the event', () => {
    for (const ok of [false, null, undefined, 'true', 1]) skipped({ ...line({ event: 'PostToolUse' }), ok });
    for (const ok of [true, null, undefined, 0]) skipped({ ...line({ event: 'PostToolUseFailure' }), ok });
    for (const ok of [true, false, 'null']) skipped({ ...line({ event: 'PreToolUse' }), ok });
    for (const event of ['SubagentStart', 'SubagentStop']) {
      for (const ok of [true, false]) skipped({ ...line({ event, tool: null, target: null }), ok });
    }
    const absent = line({ event: 'PreToolUse' });
    delete absent.ok;
    assert.equal(builderAfter([absent]).action, 'scouting');
  });

  test('a skipped line between valid ones does not stop the rest', () => {
    const hero = builderAfter([line({ tool: 'Edit' }), { junk: true }, line({ tool: 'Grep', target: 's' })]);
    assert.equal(hero.action, 'scouting');
    assert.equal(hero.strikes, 1);
  });

  test('lines that are not an array return a valid state', () => {
    for (const lines of [undefined, null, 'x', {}, 5, { length: 1, 0: line() }]) {
      const state = reduce(lines);
      assert.deepEqual(state, initialActivity(), String(lines));
      assertDeepFrozen(state);
    }
  });

  test('a non-array lines keeps a valid input state', () => {
    const before = reduce([line({ tool: 'Edit' })]);
    assert.deepEqual(reduce(null, {}, before), before);
  });

  test('an invalid state is treated as initialActivity()', () => {
    const good = initialActivity();
    const badHero = (patch) => ({ ...good, heroes: { ...good.heroes, builder: { ...good.heroes.builder, ...patch } } });
    const invalid = [
      undefined, null, 'state', [], {}, { heroes: {} }, { heroes: null, lastActivityAt: null },
      { ...good, lastActivityAt: 'garbage' },
      { ...good, lastActivityAt: 5 },
      { heroes: Object.fromEntries(Object.entries(good.heroes).slice(1)), lastActivityAt: null },
      badHero({ action: 'dancing' }),
      badHero({ strikes: -1 }),
      badHero({ strikes: 1.5 }),
      badHero({ failStreak: '2' }),
      badHero({ target: 5 }),
      badHero({ host: {} }),
      badHero({ failAgentId: 3 }),
      badHero({ instances: 'r-1' }),
      badHero({ instances: [1] }),
      badHero({ instances: Array.from({ length: 9 }, (_, i) => `r-${i}`) }),
      badHero({ badge: 'III' }),
      badHero({ lastAt: 'yesterday' }),
      { ...good, heroes: { ...good.heroes, builder: null } },
    ];
    for (const state of invalid) {
      const out = reduce([line({ tool: 'Edit' })], {}, state);
      assert.equal(out.heroes.builder.strikes, 1, JSON.stringify(state));
      assert.equal(out.heroes.builder.action, 'hammering');
      assertDeepFrozen(out);
    }
  });

  test('the input state and lines are never mutated', () => {
    const state = JSON.parse(JSON.stringify(reduce([line({ event: 'SubagentStart', tool: null, target: null })])));
    const lines = [line({ tool: 'Edit' }), fail(), line({ event: 'SubagentStart', agent_id: 'b-9', tool: null, target: null })];
    const stateCopy = structuredClone(state);
    const linesCopy = structuredClone(lines);
    reduceActivity(state, lines, { activeJobId: 'x', now: NOW });
    assert.deepEqual(state, stateCopy);
    assert.deepEqual(lines, linesCopy);
  });

  test('frozen inputs are accepted', () => {
    const lines = deepFreeze([line({ tool: 'Edit' }), line({ event: 'SubagentStart', tool: null, target: null })]);
    assert.doesNotThrow(() => reduceActivity(initialActivity(), lines, Object.freeze({ activeJobId: 'x', now: NOW })));
  });

  test('a bad options argument does not throw', () => {
    for (const opts of [undefined, null, 5, 'x']) {
      assert.doesNotThrow(() => reduceActivity(initialActivity(), [line()], opts));
    }
  });
});

// ---------- AC6: last activity wakes heroes ----------

describe('AC6 last activity', () => {
  test('lastActivityAt and lastAt are the newest applied ts as an ISO string', () => {
    const newer = new Date(NOW.getTime() - MINUTE).toUTCString();
    const older = ago(30 * MINUTE);
    const state = reduce([line({ ts: newer }), line({ ts: older })]);
    const iso = new Date(Date.parse(newer)).toISOString();
    assert.equal(state.lastActivityAt, iso);
    assert.equal(state.heroes.builder.lastAt, iso);
    assert.equal(state.heroes.builder.action, 'scouting', 'older line still sets the action');
  });

  test('an older line in a later reduce does not move them back', () => {
    const first = reduce([line({ ts: ago(MINUTE) })]);
    const second = reduce([line({ ts: ago(10 * MINUTE) })], {}, first);
    assert.equal(second.lastActivityAt, ago(MINUTE));
    assert.equal(second.heroes.builder.lastAt, ago(MINUTE));
  });

  test('each hero keeps its own lastAt while lastActivityAt is global', () => {
    const state = reduce([line({ ts: ago(5 * MINUTE) }), line({ agent_type: 'planner', ts: ago(2 * MINUTE) })]);
    assert.equal(state.heroes.builder.lastAt, ago(5 * MINUTE));
    assert.equal(state.heroes.planner.lastAt, ago(2 * MINUTE));
    assert.equal(state.lastActivityAt, ago(2 * MINUTE));
  });

  test('skipped lines never touch lastActivityAt', () => {
    assert.equal(reduce([{ ...line(), event: 'cost' }]).lastActivityAt, null);
  });

  test('reduced lastActivityAt wakes the holder of a 20-minute-old job in deriveWorld', () => {
    const board = {
      jobs: [{
        id: '013-x', title: 'T', issue: 35, stage: 'build', round: 1,
        reviews: {}, started: ago(60 * MINUTE), updated: ago(20 * MINUTE),
      }],
    };
    const asleep = deriveWorld(board, { now: NOW });
    assert.equal(asleep.heroes.find((h) => h.role === 'builder').state, 'sleeping');
    const { lastActivityAt } = reduce([line({ ts: ago(MINUTE) })], { activeJobId: asleep.activeJobId });
    const awake = deriveWorld(board, { now: NOW, lastActivityAt });
    assert.equal(awake.heroes.find((h) => h.role === 'builder').state, 'working');
  });
});

// ---------- AC7: purity, bounds and gate ----------

describe('AC7 purity, bounds and gate', () => {
  test('the module source is pure: no DOM, no clock, no timers, no fs', async () => {
    const source = await readFile(MODULE_URL, 'utf8');
    for (const banned of ['fetch', 'document', 'window', 'setTimeout', 'setInterval', 'Date.now', 'node:fs']) {
      assert.ok(!source.includes(banned), `source must not contain ${banned}`);
    }
    assert.doesNotMatch(source, /new\s+Date\s*\(\s*\)/, 'no argument-less new Date()');
  });

  test('after 10 000 lines the only arrays are instances', () => {
    const roles = ROLES.map((r) => r.agentType);
    const kinds = [
      (i) => line({ tool: 'Edit', target: `f${i}` }),
      (i) => fail({ agent_id: `a${i % 3}` }),
      (i) => line({ event: 'SubagentStart', agent_id: `s${i}`, tool: null, target: null }),
      (i) => line({ event: 'SubagentStop', agent_id: `s${i - 1}`, tool: null, target: null }),
      (i) => line({ tool: 'WebFetch', target: `h${i}.example` }),
    ];
    const lines = Array.from({ length: 10_000 }, (_, i) => ({ ...kinds[i % kinds.length](i), agent_type: roles[i % roles.length] }));
    const state = reduce(lines);
    const arrays = collectArrays(state);
    assert.ok(arrays.length > 0);
    for (const path of arrays) assert.match(path, /^state\.heroes\.[a-z-]+\.instances$/, path);
    for (const hero of Object.values(state.heroes)) assert.ok(hero.instances.length <= 8);
    assertDeepFrozen(state);
  });

  test('target and host are truncated to 120 characters', () => {
    const long = 'x'.repeat(500);
    assert.equal(builderAfter([line({ tool: 'Read', target: long })]).target, 'x'.repeat(120));
    assert.equal(builderAfter([line({ tool: 'Bash', target: long })]).action, 'working');
    assert.equal(builderAfter([line({ tool: 'WebFetch', target: long })]).host, 'x'.repeat(120));
  });

  test('long target and host in a supplied state are truncated too', () => {
    const good = initialActivity();
    const long = 'y'.repeat(300);
    const state = { ...good, heroes: { ...good.heroes, builder: { ...good.heroes.builder, target: long, host: long } } };
    const hero = reduce([], {}, state).heroes.builder;
    assert.equal(hero.target, 'y'.repeat(120));
    assert.equal(hero.host, 'y'.repeat(120));
  });

  test('target strings are stored verbatim as data', () => {
    const nasty = '<img src=x onerror=alert(1)>';
    assert.equal(builderAfter([line({ tool: 'Read', target: nasty })]).target, nasty);
  });

  test('npm run lint checks the module', async () => {
    const pkg = JSON.parse(await readFile(PACKAGE_JSON, 'utf8'));
    assert.match(pkg.scripts.lint, /node --check factory\/world\/activity\.mjs/);
    assert.match(pkg.scripts.lint, /node --check factory\/world\/model\.mjs/, 'existing entries kept');
  });
});
