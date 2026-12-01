import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createNotesStore,
  ValidationError,
  MAX_TEXT_LENGTH,
  MAX_TAGS,
  MAX_TAG_LENGTH,
} from '../src/notes.js';

function messageOf(fn) {
  try {
    fn();
  } catch (err) {
    return err.message;
  }
  return null;
}

test('add trims text and assigns increasing ids', () => {
  const store = createNotesStore();
  const a = store.add('  first  ');
  const b = store.add('second');
  assert.equal(a.text, 'first');
  assert.ok(b.id > a.id);
});

test('list returns newest first', () => {
  const store = createNotesStore();
  store.add('old');
  store.add('new');
  assert.deepEqual(store.list().map((n) => n.text), ['new', 'old']);
});

test('add rejects empty and overlong text', () => {
  const store = createNotesStore();
  assert.throws(() => store.add('   '), ValidationError);
  assert.throws(() => store.add(undefined), ValidationError);
  assert.throws(() => store.add('x'.repeat(MAX_TEXT_LENGTH + 1)), ValidationError);
});

test('stored notes are immutable', () => {
  const note = createNotesStore().add('frozen');
  assert.throws(() => { note.text = 'changed'; }, TypeError);
});

test('remove deletes a note by id and reports whether it existed', () => {
  const store = createNotesStore();
  const a = store.add('A');
  const b = store.add('B');
  assert.equal(store.remove(a.id), true);
  assert.deepEqual(store.list(), [b]);
  assert.equal(store.remove(a.id), false);
  assert.equal(store.remove(999999), false);
  assert.deepEqual(store.list(), [b]);
});

// --- Tags (issue #9) ---

test('MAX_TAGS and MAX_TAG_LENGTH are exported with the documented values', () => {
  assert.equal(MAX_TAGS, 5);
  assert.equal(MAX_TAG_LENGTH, 30);
});

test('add without tags returns a note with exactly id, text, createdAt and empty tags', () => {
  const store = createNotesStore();
  for (const note of [store.add('a'), store.add('b', undefined)]) {
    assert.deepEqual(Object.keys(note).sort(), ['createdAt', 'id', 'tags', 'text']);
    assert.deepEqual(note.tags, []);
  }
});

test('add accepts an empty tags array', () => {
  assert.deepEqual(createNotesStore().add('x', []).tags, []);
});

test('list with no filter, {} or { tag: undefined } returns all notes newest first', () => {
  const store = createNotesStore();
  store.add('old', ['work']);
  store.add('new');
  for (const result of [store.list(), store.list({}), store.list({ tag: undefined })]) {
    assert.deepEqual(result.map((n) => n.text), ['new', 'old']);
  }
});

test('add trims, lowercases and de-duplicates tags in first-seen order', () => {
  const note = createNotesStore().add('x', [' Work ', 'WORK', 'home']);
  assert.deepEqual(note.tags, ['work', 'home']);
});

test('add does not mutate, freeze or store the caller tags array', () => {
  const input = [' Work ', 'WORK', 'home'];
  const note = createNotesStore().add('x', input);
  assert.deepEqual(input, [' Work ', 'WORK', 'home']);
  assert.equal(Object.isFrozen(input), false);
  assert.notEqual(note.tags, input);
});

test('add rejects tags that break the format or length rule', () => {
  const store = createNotesStore();
  for (const bad of ['', '   ', 'a_b', '-lead', 'has space', 'a'.repeat(MAX_TAG_LENGTH + 1)]) {
    assert.throws(() => store.add('x', [bad]), ValidationError, `expected ${JSON.stringify(bad)} to be rejected`);
  }
  assert.deepEqual(store.list(), []);
});

test('invalid tag error names the tag and states the rule', () => {
  const message = messageOf(() => createNotesStore().add('x', ['a_b']));
  assert.match(message, /"a_b"/);
  assert.match(message, /lowercase letters, digits or hyphens/);
  assert.match(message, /starting with a letter or digit/);
  assert.match(message, new RegExp(`1-${MAX_TAG_LENGTH}`));
});

test('add accepts a tag of exactly MAX_TAG_LENGTH characters', () => {
  const tag = 'a'.repeat(MAX_TAG_LENGTH);
  assert.deepEqual(createNotesStore().add('x', [tag]).tags, [tag]);
});

test('add accepts tags with digits and inner or trailing hyphens', () => {
  assert.deepEqual(createNotesStore().add('x', ['2024', 'q1-plan', 'a-']).tags, ['2024', 'q1-plan', 'a-']);
});

test('add accepts exactly MAX_TAGS distinct tags', () => {
  const note = createNotesStore().add('x', ['a', 'b', 'c', 'd', 'e']);
  assert.equal(note.tags.length, MAX_TAGS);
});

test('add rejects more than MAX_TAGS distinct tags with a clear message', () => {
  const store = createNotesStore();
  assert.throws(() => store.add('x', ['a', 'b', 'c', 'd', 'e', 'f']), {
    name: 'ValidationError',
    message: 'A note can have at most 5 tags.',
  });
  assert.deepEqual(store.list(), []);
});

test('add counts tags after de-duplication', () => {
  const note = createNotesStore().add('x', ['a', 'A', 'b', 'c', 'd', 'e']);
  assert.deepEqual(note.tags, ['a', 'b', 'c', 'd', 'e']);
});

test('add rejects tags that are present but not an array', () => {
  const store = createNotesStore();
  for (const bad of ['work', null, {}, 42]) {
    assert.throws(() => store.add('x', bad), ValidationError, `expected ${JSON.stringify(bad)} to be rejected`);
  }
  assert.deepEqual(store.list(), []);
});

test('add rejects tag arrays that contain non-strings', () => {
  const store = createNotesStore();
  for (const bad of [['ok', 1], [null]]) {
    assert.throws(() => store.add('x', bad), ValidationError);
  }
  assert.deepEqual(store.list(), []);
});

test('add rejects sparse tag arrays because holes are not strings', () => {
  const store = createNotesStore();
  // Array.prototype.map skips holes, so each slot must be visited explicitly.
  for (const bad of [[,], [, 'a'], ['a', , 'b']]) {
    assert.throws(() => store.add('x', bad), {
      name: 'ValidationError',
      message: 'Each tag must be a string.',
    });
  }
  assert.deepEqual(store.list(), []);
});

test('failed adds store nothing and do not use up ids', () => {
  const store = createNotesStore();
  const first = store.add('first', ['work']);
  assert.throws(() => store.add('x', ['bad tag']), ValidationError);
  assert.throws(() => store.add('   ', ['work']), ValidationError);
  assert.deepEqual(store.list(), [first]);
  const second = store.add('second');
  assert.equal(second.id, first.id + 1);
});

test('text is validated before tags and keeps its existing message', () => {
  const store = createNotesStore();
  assert.throws(() => store.add('   ', 'not-an-array'), {
    name: 'ValidationError',
    message: 'Note text is required.',
  });
});

test('returned notes and their tags arrays are frozen', () => {
  // ES modules run in strict mode, so writes to frozen objects throw.
  const store = createNotesStore();
  for (const note of [store.add('a'), store.add('b', ['work'])]) {
    assert.equal(Object.isFrozen(note), true);
    assert.equal(Object.isFrozen(note.tags), true);
    assert.throws(() => note.tags.push('x'), TypeError);
  }
});

test('list({ tag }) returns only notes with that normalized tag, newest first', () => {
  const store = createNotesStore();
  const work = store.add('work', ['work']);
  store.add('home', ['home']);
  const both = store.add('both', ['work', 'home']);
  store.add('none', []);
  assert.deepEqual(store.list({ tag: '  WORK ' }), [both, work]);
});

test('list({ tag }) returns [] for a valid tag no note has', () => {
  const store = createNotesStore();
  store.add('work', ['work']);
  assert.deepEqual(store.list({ tag: 'missing' }), []);
});

test('list({ tag }) matches tags exactly, not by prefix or substring', () => {
  const store = createNotesStore();
  store.add('work', ['work']);
  assert.deepEqual(store.list({ tag: 'wor' }), []);
});

test('list({ tag }) rejects invalid tags with ValidationError', () => {
  const store = createNotesStore();
  store.add('work', ['work']);
  for (const bad of ['', 'a_b', 'a'.repeat(MAX_TAG_LENGTH + 1), null, 5]) {
    assert.throws(() => store.list({ tag: bad }), ValidationError, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test('list({ tag }) and add report the same message for the same invalid tag', () => {
  const store = createNotesStore();
  const fromAdd = messageOf(() => store.add('x', ['a_b']));
  const fromList = messageOf(() => store.list({ tag: 'a_b' }));
  assert.ok(fromAdd);
  assert.equal(fromList, fromAdd);
});
