// A small `describe / it / expect` layer over node:test and node:assert, so suites
// written in that style run here without a dependency. Only what they use is here.
import assert from 'node:assert/strict';
import { format, isDeepStrictEqual } from 'node:util';
import { it as nodeIt } from 'node:test';

export { after as afterAll, afterEach, beforeEach, describe } from 'node:test';

/** `it(name, fn)`, plus `it.each(rows)(name, fn)`: one test per row, `%s` and `%j` filled from it. */
export function it(name, fn) {
  return nodeIt(name, () => fn());
}
it.each = (rows) => (name, fn) => {
  assert.ok(rows.length > 0, `it.each has no rows: ${name}`);
  for (const row of rows) {
    const args = Array.isArray(row) ? row : [row];
    const used = (name.match(/%[sj]/g) ?? []).length;
    nodeIt(format(name, ...args.slice(0, used)), () => fn(...args));
  }
};

class StringContaining {
  constructor(text) {
    this.text = text;
  }
}

function matchesObject(actual, expected) {
  if (expected instanceof StringContaining) return typeof actual === 'string' && actual.includes(expected.text);
  if (expected === null || typeof expected !== 'object') return Object.is(actual, expected);
  if (actual === null || typeof actual !== 'object') return false;
  return Object.entries(expected).every(([key, value]) => matchesObject(actual[key], value));
}

function matchesError(error, expected) {
  if (expected === undefined) return true;
  const message = String(error?.message ?? error);
  return expected instanceof RegExp ? expected.test(message) : message.includes(expected);
}

const contains = (actual, item) => (typeof actual === 'string' ? actual.includes(item) : [...actual].includes(item));

/** Each matcher returns whether `actual` matches. */
const MATCHERS = {
  toBe: (actual, expected) => Object.is(actual, expected),
  toBeUndefined: (actual) => actual === undefined,
  toBeInstanceOf: (actual, type) => actual instanceof type,
  toBeGreaterThan: (actual, n) => actual > n,
  toBeGreaterThanOrEqual: (actual, n) => actual >= n,
  toBeLessThan: (actual, n) => actual < n,
  toBeLessThanOrEqual: (actual, n) => actual <= n,
  toContain: contains,
  toEqual: (actual, expected) => isDeepStrictEqual(actual, expected),
  toHaveLength: (actual, n) => actual.length === n,
  toMatch: (actual, pattern) => (pattern instanceof RegExp ? actual.search(pattern) !== -1 : actual.includes(pattern)),
  toMatchObject: matchesObject,
};

function matchersFor(actual, note, negated) {
  const check = (name, pass, args) => {
    if (pass !== negated) return;
    const label = `${note ? `${note}: ` : ''}expected value ${negated ? 'not ' : ''}${name}`;
    assert.fail(`${label}\nactual:   ${format('%o', actual)}\nexpected: ${args.map((arg) => format('%o', arg)).join(', ')}`);
  };
  const matchers = Object.fromEntries(
    Object.entries(MATCHERS).map(([name, test]) => [name, (...args) => check(name, test(actual, ...args), args)]),
  );
  matchers.toThrow = (expected) => {
    let thrown = null;
    try {
      actual();
    } catch (error) {
      thrown = { error };
    }
    check('toThrow', thrown !== null && matchesError(thrown.error, expected), [expected]);
  };
  return matchers;
}

/** Matchers that first wait for a promise to settle the way `wanted` says. */
function settled(promise, note, wanted) {
  const outcome = Promise.resolve(promise).then(
    (value) => ({ state: 'resolves', value }),
    (value) => ({ state: 'rejects', value }),
  );
  return new Proxy({}, {
    get: (_target, name) => async (...args) => {
      const { state, value } = await outcome;
      assert.equal(state, wanted, `${note ?? 'promise'} ${state} with ${format('%o', value)}`);
      if (name === 'toThrow') {
        assert.ok(matchesError(value, args[0]), `rejected with ${format('%o', value)}, expected ${args[0]}`);
        return;
      }
      matchersFor(value, note, false)[name](...args);
    },
  });
}

export function expect(actual, note) {
  return {
    ...matchersFor(actual, note, false),
    not: matchersFor(actual, note, true),
    get resolves() {
      return settled(actual, note, 'resolves');
    },
    get rejects() {
      return settled(actual, note, 'rejects');
    },
  };
}
expect.stringContaining = (text) => new StringContaining(text);
