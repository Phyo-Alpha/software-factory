import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotesStore, ValidationError, MAX_TEXT_LENGTH } from '../src/notes.js';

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
