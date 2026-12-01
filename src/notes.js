// In-memory notes store. Pure functions over a private Map so it is easy to test.
const MAX_TEXT_LENGTH = 500;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

export function createNotesStore() {
  const notes = new Map();
  let nextId = 1;

  return {
    list() {
      return [...notes.values()].sort((a, b) => b.id - a.id);
    },

    add(text) {
      const clean = typeof text === 'string' ? text.trim() : '';
      if (clean.length === 0) {
        throw new ValidationError('Note text is required.');
      }
      if (clean.length > MAX_TEXT_LENGTH) {
        throw new ValidationError(`Note text must be ${MAX_TEXT_LENGTH} characters or fewer.`);
      }
      const note = Object.freeze({ id: nextId++, text: clean, createdAt: new Date().toISOString() });
      notes.set(note.id, note);
      return note;
    },

    remove(id) {
      return notes.delete(id);
    },
  };
}

export { MAX_TEXT_LENGTH };
