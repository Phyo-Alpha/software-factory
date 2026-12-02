import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ROLES, LOCATIONS, parseBoard, deriveWorld, diffWorld, heroSummary, isNight,
  IDLE_SLEEP_MINUTES, TERMINAL,
} from '../factory/world/model.mjs';

const MODULE_URL = new URL('../factory/world/model.mjs', import.meta.url);
const PACKAGE_JSON = new URL('../package.json', import.meta.url);

// Local dates keep isNight assertions independent of the machine's time zone.
const NOW = new Date(2026, 11, 2, 12, 0);
const NIGHT = new Date(2026, 11, 2, 22, 0);
const MINUTE = 60_000;
const ago = (ms, from = NOW) => new Date(from.getTime() - ms).toISOString();
const job = (id, stage, extra = {}) => ({
  id, title: `Title ${id}`, issue: 12, pr: null, stage, round: 1, checks: 'pending',
  reviews: { security: 'pending', ux: 'pending', ui: 'pending', code: 'pending' },
  reason: '', started: ago(60 * MINUTE), updated: ago(MINUTE), ...extra,
});
const world = (jobs, opts = {}) => deriveWorld({ jobs }, { now: NOW, ...opts });
const hero = (w, role) => w.heroes.find((h) => h.role === role);
const quest = (w, id) => w.quests.find((q) => q.id === id);
const REVIEWERS = ['reviewer-security', 'reviewer-ux', 'reviewer-ui', 'reviewer-code'];
const NON_ORCHESTRATOR = ROLES.filter((r) => r.role !== 'orchestrator').map((r) => r.role);

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

// ---------- AC1: cast, places and constants ----------

describe('AC1 cast, places and constants', () => {
  test('ROLES is a frozen list of 11 frozen entries in the fixed order and mapping', () => {
    const expected = [
      ['orchestrator', 'main', 'Guild master', 'square'],
      ['intake', 'intake', 'Herald', 'gate'],
      ['researcher', 'researcher', 'Ranger', 'forest'],
      ['planner', 'planner', 'Cartographer', 'camp'],
      ['spec-writer', 'spec-writer', 'Scribe', 'scriptorium'],
      ['builder', 'builder', 'Smith', 'forge'],
      ['reviewer-security', 'reviewer-security', 'Paladin', 'watchtower'],
      ['reviewer-ux', 'reviewer-ux', 'Bard', 'market'],
      ['reviewer-ui', 'reviewer-ui', 'Illuminator', 'studio'],
      ['reviewer-code', 'reviewer-code', 'Sage', 'library'],
      ['approver', 'approver', 'Steward', 'castle'],
    ];
    assert.ok(Array.isArray(ROLES));
    assert.ok(Object.isFrozen(ROLES));
    assert.equal(ROLES.length, 11);
    assert.deepEqual(ROLES.map((r) => [r.role, r.agentType, r.cls, r.home]), expected);
    for (const r of ROLES) {
      assert.ok(Object.isFrozen(r), `${r.role} frozen`);
      assert.deepEqual(Object.keys(r).sort(), ['agentType', 'cls', 'home', 'name', 'role']);
      assert.equal(typeof r.name, 'string');
      assert.ok(r.name.length > 0);
      assert.ok(Object.hasOwn(LOCATIONS, r.home), `${r.home} is a location`);
    }
    assert.equal(new Set(ROLES.map((r) => r.name)).size, 11, 'names are unique');
  });

  test('LOCATIONS is a frozen map of exactly 14 frozen places inside the 480x270 scene', () => {
    const ids = ['square', 'gate', 'forest', 'camp', 'scriptorium', 'forge', 'training-yard',
      'watchtower', 'market', 'studio', 'library', 'castle', 'tavern', 'campfire'];
    assert.ok(Object.isFrozen(LOCATIONS));
    assert.deepEqual(Object.keys(LOCATIONS).sort(), [...ids].sort());
    for (const [id, place] of Object.entries(LOCATIONS)) {
      assert.ok(Object.isFrozen(place), `${id} frozen`);
      assert.deepEqual(Object.keys(place).sort(), ['label', 'outside', 'x', 'y']);
      assert.equal(typeof place.label, 'string');
      assert.ok(place.label.length > 0);
      assert.ok(Number.isInteger(place.x) && place.x >= 0 && place.x <= 480, `${id}.x`);
      assert.ok(Number.isInteger(place.y) && place.y >= 0 && place.y <= 270, `${id}.y`);
      assert.equal(place.outside, id === 'forest' || id === 'camp', `${id}.outside`);
    }
  });

  test('job 017 AC3: respacing keeps every id, label, outside flag and the key order', () => {
    assert.deepEqual(Object.entries(LOCATIONS).map(([id, p]) => [id, p.label, p.outside]), [
      ['square', 'Quest board square', false],
      ['gate', 'Town gate', false],
      ['forest', 'Far forest', true],
      ['camp', 'Expedition camp', true],
      ['scriptorium', 'Scriptorium', false],
      ['forge', 'Forge', false],
      ['training-yard', 'Training yard', false],
      ['watchtower', 'Watchtower', false],
      ['market', 'Market', false],
      ['studio', 'Studio', false],
      ['library', 'Library', false],
      ['castle', 'Castle', false],
      ['tavern', 'Tavern', false],
      ['campfire', 'Campfire', false],
    ]);
  });

  test('job 017 AC3: places use the whole scene, 1 to 4 place centres in each 160x135 cell of a 3x2 grid', () => {
    const counts = new Map();
    for (const { x, y } of Object.values(LOCATIONS)) {
      // A centre on a boundary belongs to the right or lower cell.
      const cell = `${Math.min(2, Math.floor(x / 160))},${Math.min(1, Math.floor(y / 135))}`;
      counts.set(cell, (counts.get(cell) ?? 0) + 1);
    }
    for (let col = 0; col < 3; col += 1) {
      for (let row = 0; row < 2; row += 1) {
        const n = counts.get(`${col},${row}`) ?? 0;
        assert.ok(n >= 1 && n <= 4, `cell ${col},${row} holds ${n} places`);
      }
    }
  });

  test('IDLE_SLEEP_MINUTES is 15 and TERMINAL is the frozen list of end stages', () => {
    assert.equal(IDLE_SLEEP_MINUTES, 15);
    assert.deepEqual(TERMINAL, ['merged', 'needs-human', 'rejected']);
    assert.ok(Object.isFrozen(TERMINAL));
  });

  test('isNight is true from 20:00 to 05:59 local time', () => {
    const at = (h, m) => new Date(2026, 11, 2, h, m);
    assert.equal(isNight(at(19, 59)), false);
    assert.equal(isNight(at(20, 0)), true);
    assert.equal(isNight(at(0, 0)), true);
    assert.equal(isNight(at(5, 59)), true);
    assert.equal(isNight(at(6, 0)), false);
    assert.equal(isNight(at(12, 0)), false);
  });

  test('isNight is false for a non-Date or an invalid Date', () => {
    for (const value of [undefined, null, 0, '2026-12-02T22:00:00', NIGHT.getTime(), {}, new Date('nope')]) {
      assert.equal(isNight(value), false, String(value));
    }
  });
});

// ---------- AC2: parsing and junk ----------

describe('AC2 parsing and junk', () => {
  test('parseBoard returns { ok: false } for junk and never throws', () => {
    const junk = ['{not json', '', 'null', '[]', '[1,2]', '42', '"text"', 'true',
      '{"jobs":{}}', '{"jobs":null}', '{"jobs":"x"}', '{"jobs":3}'];
    for (const text of junk) assert.deepEqual(parseBoard(text), { ok: false }, text);
    for (const value of [undefined, null, 42, {}, [], { jobs: [] }]) {
      assert.deepEqual(parseBoard(value), { ok: false }, `non-string ${JSON.stringify(value)}`);
    }
  });

  test('parseBoard returns { ok: true, board } for an object board', () => {
    assert.deepEqual(parseBoard('{}'), { ok: true, board: {} });
    assert.deepEqual(parseBoard('{"jobs":[],"epics":[]}'), { ok: true, board: { jobs: [], epics: [] } });
    const board = { jobs: [job('004-a', 'build')] };
    assert.deepEqual(parseBoard(JSON.stringify(board)), { ok: true, board });
  });

  test('an empty board gives an empty world with every hero idle', () => {
    for (const board of [null, undefined, {}, { jobs: [] }, 'junk', 7, []]) {
      const w = deriveWorld(board, { now: NOW });
      assert.equal(w.empty, true, JSON.stringify(board));
      assert.deepEqual(w.quests, []);
      assert.equal(w.activeJobId, null);
      assert.equal(w.heroes.length, 11);
      for (const h of w.heroes) {
        assert.equal(h.state, 'idle', h.role);
        assert.equal(h.questId, null);
      }
    }
  });

  test('deriveWorld works without options', () => {
    const w = deriveWorld({ jobs: [job('004-a', 'build')] });
    assert.equal(hero(w, 'builder').state, 'working');
    assert.equal(hero(w, 'builder').location, 'forge');
  });

  test('junk job entries are skipped and valid jobs still produce quests', () => {
    const jobs = [
      null, 'string', 42, [], { stage: 'build' }, job('', 'build'), job(7, 'build'),
      job('005-x', undefined), job('006-y', 'launch'), { ...job('007-z', 'build'), stage: null },
      job('010-arr', ['build']), job('011-num', 5), job('012-proto', '__proto__'), job('013-ctor', 'constructor'),
      job('008-ok', 'spec'), job('009-ok', 'merged'),
    ];
    const w = world(jobs);
    assert.deepEqual(w.quests.map((q) => q.id), ['008-ok', '009-ok']);
    assert.equal(w.empty, false);
    assert.equal(hero(w, 'spec-writer').questId, '008-ok');
  });

  test('a board of only junk entries is empty', () => {
    const w = world([null, 'x', { id: 'a' }]);
    assert.equal(w.empty, true);
    assert.deepEqual(w.quests, []);
  });

  test('duplicate ids use the first occurrence only', () => {
    const w = world([job('004-a', 'spec'), job('004-a', 'build'), job('005-b', 'intake')]);
    assert.deepEqual(w.quests.map((q) => [q.id, q.stage]), [['004-a', 'spec'], ['005-b', 'intake']]);
    assert.equal(hero(w, 'builder').state, 'idle');
  });

  test('deriveWorld does not mutate its input', () => {
    const board = { jobs: [job('004-a', 'review'), null, job('005-b', 'build', { round: 2 })], epics: [] };
    const copy = structuredClone(board);
    deepFreeze(board);
    assert.doesNotThrow(() => deriveWorld(board, { now: NOW, lastActivityAt: ago(MINUTE) }));
    assert.deepEqual(board, copy);
  });
});

// ---------- AC3: stage to holder and outcome ----------

describe('AC3 stage to holder and outcome', () => {
  test('quest has exactly the contract fields with normalised values', () => {
    const q = quest(world([job('004-a', 'build', { round: 3, reason: 'r' })]), '004-a');
    assert.deepEqual(q, {
      id: '004-a', title: 'Title 004-a', issue: 12, stage: 'build', round: 3, location: 'forge',
      holders: ['builder'], flags: { security: 'pending', ux: 'pending', ui: 'pending', code: 'pending' },
      outcome: null, reason: 'r',
    });
  });

  test('bad title, issue, round and reason are normalised', () => {
    const q = quest(world([job('004-a', 'build', { title: 5, issue: -1, round: 0, reason: null })]), '004-a');
    assert.equal(q.title, '');
    assert.equal(q.issue, null);
    assert.equal(q.round, 1);
    assert.equal(q.reason, '');
    const q2 = quest(world([job('004-a', 'build', { issue: 1.5, round: '2' })]), '004-a');
    assert.equal(q2.issue, null);
    assert.equal(q2.round, 1);
    const q3 = quest(world([job('004-a', 'build', { issue: null })]), '004-a');
    assert.equal(q3.issue, null);
  });

  const single = [
    ['intake', 'intake', 'gate', 'gate'],
    ['research', 'researcher', 'forest', 'forest'],
    ['spec', 'spec-writer', 'scriptorium', 'scriptorium'],
    ['build', 'builder', 'forge', 'forge'],
    ['checks', 'builder', 'training-yard', 'training-yard'],
    ['approve', 'approver', 'castle', 'castle'],
  ];
  for (const [stage, role, heroAt, questAt] of single) {
    test(`${stage}: ${role} works at ${heroAt}`, () => {
      const w = world([job('004-a', stage, { round: 2 })]);
      const h = hero(w, role);
      assert.equal(h.state, 'working');
      assert.equal(h.location, heroAt);
      assert.equal(h.questId, '004-a');
      assert.equal(h.idleMinutes, 0);
      const q = quest(w, '004-a');
      assert.equal(q.location, questAt);
      assert.deepEqual(q.holders, [role]);
      assert.equal(q.outcome, null);
      assert.equal(q.round, 2);
      for (const other of NON_ORCHESTRATOR.filter((r) => r !== role)) {
        assert.equal(hero(w, other).state, 'idle', other);
      }
    });
  }

  test('review: all four reviewers work at their own homes and the quest sits at square', () => {
    const w = world([job('004-a', 'review')]);
    const homes = { 'reviewer-security': 'watchtower', 'reviewer-ux': 'market', 'reviewer-ui': 'studio', 'reviewer-code': 'library' };
    for (const role of REVIEWERS) {
      const h = hero(w, role);
      assert.equal(h.state, 'working', role);
      assert.equal(h.location, homes[role]);
      assert.equal(h.questId, '004-a');
    }
    const q = quest(w, '004-a');
    assert.deepEqual(q.holders, REVIEWERS);
    assert.equal(q.location, 'square');
  });

  test('flags map reviews to PASS, CHANGES or pending', () => {
    const reviews = { security: 'PASS', ux: 'CHANGES', ui: 'pass', code: 42 };
    const q = quest(world([job('004-a', 'review', { reviews })]), '004-a');
    assert.deepEqual(q.flags, { security: 'PASS', ux: 'CHANGES', ui: 'pending', code: 'pending' });
    for (const bad of [undefined, null, 'PASS', ['PASS']]) {
      const q2 = quest(world([job('004-b', 'review', { reviews: bad })]), '004-b');
      assert.deepEqual(q2.flags, { security: 'pending', ux: 'pending', ui: 'pending', code: 'pending' });
    }
  });

  test('needs-human: outcome at castle with no holders', () => {
    const w = world([job('004-a', 'needs-human')]);
    const q = quest(w, '004-a');
    assert.equal(q.outcome, 'needs-human');
    assert.equal(q.location, 'castle');
    assert.deepEqual(q.holders, []);
    assert.equal(hero(w, 'approver').state, 'idle');
  });

  test('merged: outcome at tavern', () => {
    const q = quest(world([job('004-a', 'merged')]), '004-a');
    assert.equal(q.outcome, 'merged');
    assert.equal(q.location, 'tavern');
    assert.deepEqual(q.holders, []);
  });

  test('rejected: outcome at gate with the reason kept unchanged', () => {
    const reason = '  <b>no</b> & "quotes"  ';
    const q = quest(world([job('004-a', 'rejected', { reason })]), '004-a');
    assert.equal(q.outcome, 'rejected');
    assert.equal(q.location, 'gate');
    assert.deepEqual(q.holders, []);
    assert.equal(q.reason, reason);
    assert.equal(quest(world([job('004-b', 'rejected', { reason: '<b>no</b>' })]), '004-b').reason, '<b>no</b>');
  });
});

// ---------- AC4: idle heroes, Guild master, active job and conflicts ----------

describe('AC4 idle heroes, Guild master, active job and conflicts', () => {
  test('idle heroes rest at the campfire by day and at the tavern at night', () => {
    const day = world([job('004-a', 'build')]);
    const night = deriveWorld({ jobs: [job('004-a', 'build', { updated: ago(MINUTE, NIGHT) })] }, { now: NIGHT });
    for (const role of NON_ORCHESTRATOR.filter((r) => r !== 'builder')) {
      for (const [w, place] of [[day, 'campfire'], [night, 'tavern']]) {
        const h = hero(w, role);
        assert.equal(h.state, 'idle');
        assert.equal(h.questId, null);
        assert.equal(h.location, place, `${role} at ${place}`);
        assert.equal(h.idleMinutes, 0);
        assert.equal(h.badge, null);
      }
    }
    assert.equal(hero(night, 'builder').location, 'forge');
  });

  test('the planner is always idle', () => {
    const stages = ['intake', 'research', 'spec', 'build', 'checks', 'review', 'approve'];
    const w = world(stages.map((s, i) => job(`00${i}-x`, s)));
    assert.equal(hero(w, 'planner').state, 'idle');
  });

  test('the Guild master works at square on the active job and is idle otherwise', () => {
    const busy = world([job('004-a', 'build')]);
    assert.deepEqual(
      { ...hero(busy, 'orchestrator') },
      { role: 'orchestrator', name: ROLES[0].name, cls: 'Guild master', state: 'working', location: 'square', questId: '004-a', idleMinutes: 0, badge: null },
    );
    const done = deriveWorld({ jobs: [job('004-a', 'merged')] }, { now: NIGHT });
    const gm = hero(done, 'orchestrator');
    assert.equal(gm.state, 'idle');
    assert.equal(gm.location, 'square');
    assert.equal(gm.questId, null);
    assert.equal(done.activeJobId, null);
  });

  test('the Guild master never sleeps', () => {
    const w = world([job('004-a', 'build', { updated: ago(90 * MINUTE) })]);
    const gm = hero(w, 'orchestrator');
    assert.equal(gm.state, 'working');
    assert.equal(gm.idleMinutes, 0);
    assert.equal(hero(w, 'builder').state, 'sleeping');
  });

  test('activeJobId is the non-terminal job with the latest updated', () => {
    const w = world([
      job('001-old', 'spec', { updated: ago(30 * MINUTE) }),
      job('002-new', 'intake', { updated: ago(2 * MINUTE) }),
      job('003-done', 'merged', { updated: ago(0) }),
      job('004-mid', 'research', { updated: ago(10 * MINUTE) }),
    ]);
    assert.equal(w.activeJobId, '002-new');
    assert.equal(hero(w, 'orchestrator').questId, '002-new');
  });

  test('activeJobId ties go to the later job on the board', () => {
    const t = ago(5 * MINUTE);
    const w = world([job('001-a', 'spec', { updated: t }), job('002-b', 'intake', { updated: t })]);
    assert.equal(w.activeJobId, '002-b');
  });

  test('a job with an invalid updated still counts as active when it is the only one', () => {
    const w = world([job('001-a', 'spec', { updated: 'garbage' })]);
    assert.equal(w.activeJobId, '001-a');
  });

  test('two jobs that need the Smith: the newer wins and the Smith shows II', () => {
    const jobs = [
      job('004-new', 'checks', { updated: ago(MINUTE) }),
      job('003-old', 'build', { updated: ago(5 * MINUTE) }),
    ];
    let w;
    assert.doesNotThrow(() => { w = world(jobs); });
    const smith = hero(w, 'builder');
    assert.equal(smith.questId, '004-new');
    assert.equal(smith.location, 'training-yard');
    assert.equal(smith.badge, 'II');
    assert.deepEqual(quest(w, '003-old').holders, []);
    assert.equal(quest(w, '003-old').location, 'forge');
    assert.deepEqual(quest(w, '004-new').holders, ['builder']);
    for (const h of w.heroes.filter((x) => x.role !== 'builder')) assert.equal(h.badge, null, h.role);
  });

  test('conflicting reviews: each reviewer holds the newer review quest', () => {
    const w = world([
      job('003-old', 'review', { updated: ago(10 * MINUTE) }),
      job('004-new', 'review', { updated: ago(MINUTE) }),
    ]);
    for (const role of REVIEWERS) {
      assert.equal(hero(w, role).questId, '004-new');
      assert.equal(hero(w, role).badge, 'II');
    }
    assert.deepEqual(quest(w, '003-old').holders, []);
  });

  test('hero questIds and quest holders agree both ways', () => {
    const w = world([
      job('001-a', 'intake'), job('002-b', 'review', { updated: ago(3 * MINUTE) }),
      job('003-c', 'build', { updated: ago(20 * MINUTE) }), job('004-d', 'checks', { updated: ago(2 * MINUTE) }),
      job('005-e', 'merged'), job('006-f', 'approve'),
    ]);
    const workers = w.heroes.filter((h) => h.role !== 'orchestrator');
    for (const h of workers) {
      if (h.questId !== null) assert.ok(quest(w, h.questId).holders.includes(h.role), `${h.role} in holders`);
    }
    for (const q of w.quests) {
      for (const role of q.holders) assert.equal(hero(w, role).questId, q.id, `${role} holds ${q.id}`);
    }
  });
});

// ---------- AC5: sleep rule ----------

describe('AC5 sleep rule', () => {
  const smithAfter = (opts) => hero(world([job('004-a', 'build', opts.job)], opts.world ?? {}), 'builder');

  test('exactly 15 minutes since updated puts the holders to sleep at their work place', () => {
    const smith = smithAfter({ job: { updated: ago(15 * MINUTE) } });
    assert.equal(smith.state, 'sleeping');
    assert.equal(smith.idleMinutes, 15);
    assert.equal(smith.location, 'forge');
    assert.equal(smith.questId, '004-a');
  });

  test('idleMinutes are whole minutes (47 after 47m59s)', () => {
    const smith = smithAfter({ job: { updated: ago(47 * MINUTE + 59_000) } });
    assert.equal(smith.state, 'sleeping');
    assert.equal(smith.idleMinutes, 47);
  });

  test('14 minutes (even 14m59s) keeps holders working', () => {
    for (const ms of [14 * MINUTE, 15 * MINUTE - 1000]) {
      const smith = smithAfter({ job: { updated: ago(ms) } });
      assert.equal(smith.state, 'working');
      assert.equal(smith.idleMinutes, 0);
    }
  });

  test('a recent lastActivityAt wakes the holders', () => {
    const smith = smithAfter({ job: { updated: ago(60 * MINUTE) }, world: { lastActivityAt: ago(2 * MINUTE) } });
    assert.equal(smith.state, 'working');
    assert.equal(smith.idleMinutes, 0);
  });

  test('an old lastActivityAt does not wake holders of an old job', () => {
    const smith = smithAfter({ job: { updated: ago(40 * MINUTE) }, world: { lastActivityAt: ago(20 * MINUTE) } });
    assert.equal(smith.state, 'sleeping');
    assert.equal(smith.idleMinutes, 20);
  });

  test('all four reviewers sleep together on a stale review', () => {
    const w = world([job('004-a', 'review', { updated: ago(30 * MINUTE) })]);
    for (const role of REVIEWERS) {
      assert.equal(hero(w, role).state, 'sleeping');
      assert.equal(hero(w, role).idleMinutes, 30);
    }
  });

  test('invalid or missing timestamps are ignored', () => {
    assert.equal(smithAfter({ job: { updated: 'garbage' }, world: { lastActivityAt: ago(20 * MINUTE) } }).state, 'sleeping');
    assert.equal(smithAfter({ job: { updated: ago(20 * MINUTE) }, world: { lastActivityAt: 'nope' } }).state, 'sleeping');
    assert.equal(smithAfter({ job: { updated: ago(20 * MINUTE) }, world: { lastActivityAt: 12345 } }).state, 'sleeping');
    for (const updated of [undefined, 'garbage', 0, null]) {
      const smith = smithAfter({ job: { updated }, world: { lastActivityAt: 'nope' } });
      assert.equal(smith.state, 'working', String(updated));
      assert.equal(smith.idleMinutes, 0);
    }
  });

  test('a future timestamp counts as zero minutes', () => {
    const smith = smithAfter({ job: { updated: ago(-30 * MINUTE) } });
    assert.equal(smith.state, 'working');
    assert.equal(smith.idleMinutes, 0);
  });

  test('a now that is not a valid Date means nobody sleeps', () => {
    for (const now of [undefined, 'x', Date.parse('2026-12-02T12:00:00Z'), new Date('bad')]) {
      const w = deriveWorld({ jobs: [job('004-a', 'build', { updated: ago(60 * MINUTE) })] }, { now });
      assert.equal(hero(w, 'builder').state, 'working');
      assert.equal(hero(w, 'intake').location, 'campfire', 'isNight is false');
    }
  });

  test('terminal quests never cause sleep and idle heroes have idleMinutes 0', () => {
    const w = world([job('004-a', 'needs-human', { updated: ago(120 * MINUTE) })]);
    for (const h of w.heroes) {
      assert.equal(h.state, 'idle', h.role);
      assert.equal(h.idleMinutes, 0);
    }
  });
});

// ---------- AC6: chronicle events ----------

describe('AC6 chronicle events', () => {
  const ev = (kind, questId, text) => ({ kind, questId, text });

  test('diffWorld(null, w) and a non-world next give no events', () => {
    const w = world([job('004-a', 'build')]);
    assert.deepEqual(diffWorld(null, w), []);
    assert.deepEqual(diffWorld(undefined, w), []);
    assert.deepEqual(diffWorld(w, null), []);
    assert.deepEqual(diffWorld(w, { quests: 'x' }), []);
  });

  test('identical worlds give no events', () => {
    const jobs = [job('004-a', 'review'), job('005-b', 'build')];
    assert.deepEqual(diffWorld(world(jobs), world(jobs)), []);
  });

  test('a new job gives a new event then take events in ROLES order', () => {
    const prev = world([]);
    const next = world([job('004-a', 'review')]);
    assert.deepEqual(diffWorld(prev, next), [
      ev('new', '004-a', 'New quest 004-a (review)'),
      ev('take', '004-a', 'Paladin takes quest 004-a'),
      ev('take', '004-a', 'Bard takes quest 004-a'),
      ev('take', '004-a', 'Illuminator takes quest 004-a'),
      ev('take', '004-a', 'Sage takes quest 004-a'),
    ]);
  });

  test('build to checks gives only a stage event (the Smith keeps the quest)', () => {
    const events = diffWorld(world([job('004-a', 'build')]), world([job('004-a', 'checks')]));
    assert.deepEqual(events, [ev('stage', '004-a', '004-a: build → checks')]);
    assert.ok(events[0].text.includes('→'));
  });

  test('review back to build with round 2 names the Smith and the round', () => {
    const prev = world([job('004-a', 'review')]);
    const next = world([job('004-a', 'build', { round: 2 })]);
    assert.deepEqual(diffWorld(prev, next), [
      ev('stage', '004-a', '004-a: review → build'),
      ev('take', '004-a', 'Smith takes quest 004-a (round 2)'),
    ]);
  });

  test('outcomes: merged, needs-human and rejected', () => {
    const prev = world([job('004-a', 'approve'), job('005-b', 'approve'), job('006-c', 'intake')]);
    const next = world([job('004-a', 'merged'), job('005-b', 'needs-human'), job('006-c', 'rejected')]);
    assert.deepEqual(diffWorld(prev, next), [
      ev('stage', '004-a', '004-a: approve → merged'),
      ev('outcome', '004-a', '004-a merged'),
      ev('stage', '005-b', '005-b: approve → needs-human'),
      ev('outcome', '005-b', '005-b needs you'),
      ev('stage', '006-c', '006-c: intake → rejected'),
      ev('outcome', '006-c', '006-c rejected'),
    ]);
  });

  test('a quest that disappears gives no event and the Guild master never takes', () => {
    const prev = world([job('004-a', 'spec', { updated: ago(5 * MINUTE) })]);
    const next = world([job('005-b', 'intake')]);
    assert.deepEqual(diffWorld(prev, next), [
      ev('new', '005-b', 'New quest 005-b (intake)'),
      ev('take', '005-b', 'Herald takes quest 005-b'),
    ]);
  });

  test('a hero switching to a newer quest gives a take event', () => {
    const old = job('003-old', 'build', { updated: ago(10 * MINUTE) });
    const prev = world([old]);
    const next = world([old, job('004-new', 'build', { updated: ago(MINUTE) })]);
    assert.deepEqual(diffWorld(prev, next), [
      ev('new', '004-new', 'New quest 004-new (build)'),
      ev('take', '004-new', 'Smith takes quest 004-new (round 1)'),
    ]);
  });

  test('events and the event list are frozen', () => {
    const events = diffWorld(world([job('004-a', 'build')]), world([job('004-a', 'checks')]));
    assert.ok(Object.isFrozen(events));
    for (const e of events) assert.ok(Object.isFrozen(e));
  });
});

// ---------- AC7: summary, determinism and purity ----------

describe('AC7 summary, determinism and purity', () => {
  test('summary of a working hero names the quest and the place', () => {
    const w = world([job('004-search-notes', 'build', { title: 'Search notes' })]);
    const smith = hero(w, 'builder');
    assert.equal(heroSummary(smith, w),
      `${smith.name} the Smith (builder) is working on quest 004-search-notes: Search notes at ${LOCATIONS.forge.label}.`);
  });

  test('summary of a sleeping hero shows the idle minutes', () => {
    const w = world([job('004-a', 'build', { updated: ago(47 * MINUTE) })]);
    const smith = hero(w, 'builder');
    assert.equal(heroSummary(smith, w),
      `${smith.name} the Smith (builder) is sleeping, idle 47m on quest 004-a: Title 004-a at ${LOCATIONS.forge.label}.`);
  });

  test('summary of an idle hero has no quest part', () => {
    const w = world([]);
    const herald = hero(w, 'intake');
    assert.equal(heroSummary(herald, w), `${herald.name} the Herald (intake) is idle at ${LOCATIONS.campfire.label}.`);
  });

  test('summary leaves out a quest that is not in the world', () => {
    const w = world([job('004-a', 'build')]);
    const smith = hero(w, 'builder');
    assert.equal(heroSummary(smith, world([])), `${smith.name} the Smith (builder) is working at ${LOCATIONS.forge.label}.`);
    assert.equal(heroSummary(smith, null), `${smith.name} the Smith (builder) is working at ${LOCATIONS.forge.label}.`);
  });

  test('summary keeps untrusted titles as plain text', () => {
    const w = world([job('004-a', 'spec', { title: '<img src=x>' })]);
    assert.ok(heroSummary(hero(w, 'spec-writer'), w).includes('on quest 004-a: <img src=x> at'));
  });

  test('deriveWorld is deterministic', () => {
    const board = { jobs: [job('004-a', 'review'), job('005-b', 'build', { updated: ago(20 * MINUTE) }), job('006-c', 'merged')] };
    const opts = { now: NOW, lastActivityAt: ago(30 * MINUTE) };
    assert.deepEqual(deriveWorld(board, opts), deriveWorld(board, opts));
  });

  test('the world and everything in it is frozen', () => {
    const w = world([job('004-a', 'review'), job('005-b', 'merged')]);
    assert.deepEqual(Object.keys(w).sort(), ['activeJobId', 'empty', 'heroes', 'quests']);
    assert.ok(Object.isFrozen(w));
    assert.ok(Object.isFrozen(w.heroes));
    assert.ok(Object.isFrozen(w.quests));
    for (const h of w.heroes) {
      assert.ok(Object.isFrozen(h), h.role);
      assert.deepEqual(Object.keys(h).sort(), ['badge', 'cls', 'idleMinutes', 'location', 'name', 'questId', 'role', 'state']);
    }
    for (const q of w.quests) {
      assert.ok(Object.isFrozen(q), q.id);
      assert.ok(Object.isFrozen(q.holders));
      assert.ok(Object.isFrozen(q.flags));
    }
    assert.deepEqual(w.heroes.map((h) => h.role), ROLES.map((r) => r.role), 'heroes follow ROLES order');
  });

  test('the module source is pure: no imports, no DOM, no clock, no timers, no randomness', async () => {
    const source = await readFile(MODULE_URL, 'utf8');
    assert.doesNotMatch(source, /^\s*import[\s{*'"]/m, 'no import statement');
    assert.doesNotMatch(source, /\bimport\s*\(/, 'no dynamic import');
    for (const banned of ['document', 'window', 'fetch', 'Date.now', 'setTimeout', 'setInterval', 'Math.random']) {
      assert.ok(!source.includes(banned), `source must not contain ${banned}`);
    }
  });

  test('npm run lint checks the module', async () => {
    const pkg = JSON.parse(await readFile(PACKAGE_JSON, 'utf8'));
    assert.match(pkg.scripts.lint, /node --check factory\/world\/model\.mjs/);
  });
});
