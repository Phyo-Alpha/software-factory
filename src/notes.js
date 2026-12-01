// In-memory notes store. Pure functions over a private Map so it is easy to test.
const MAX_TEXT_LENGTH = 500;
const MAX_TAGS = 5;
const MAX_TAG_LENGTH = 30;
const TAG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

// The single source of the tag rules. Used by both add() and list({ tag }).
function normalizeTag(value) {
  if (typeof value !== 'string') {
    throw new ValidationError('Each tag must be a string.');
  }
  const tag = value.trim().toLowerCase();
  if (tag.length > MAX_TAG_LENGTH || !TAG_PATTERN.test(tag)) {
    throw new ValidationError(
      `Tag "${tag}" is invalid. Use 1-${MAX_TAG_LENGTH} lowercase letters, digits or hyphens, starting with a letter or digit.`,
    );
  }
  return tag;
}

function normalizeTags(tags) {
  if (tags === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(tags)) {
    throw new ValidationError('Tags must be an array of strings.');
  }
  // Array.from visits every index (map would skip holes in sparse arrays), so holes
  // reach normalizeTag as undefined and are rejected.
  const unique = [...new Set(Array.from(tags, (tag) => normalizeTag(tag)))];
  if (unique.length > MAX_TAGS) {
    throw new ValidationError(`A note can have at most ${MAX_TAGS} tags.`);
  }
  return Object.freeze(unique);
}

export function createNotesStore() {
  const notes = new Map();
  let nextId = 1;

  return {
    list({ tag } = {}) {
      const all = [...notes.values()].sort((a, b) => b.id - a.id);
      if (tag === undefined) {
        return all;
      }
      const wanted = normalizeTag(tag);
      return all.filter((note) => note.tags.includes(wanted));
    },

    add(text, tags) {
      const clean = typeof text === 'string' ? text.trim() : '';
      if (clean.length === 0) {
        throw new ValidationError('Note text is required.');
      }
      if (clean.length > MAX_TEXT_LENGTH) {
        throw new ValidationError(`Note text must be ${MAX_TEXT_LENGTH} characters or fewer.`);
      }
      const cleanTags = normalizeTags(tags);
      const note = Object.freeze({
        id: nextId++,
        text: clean,
        createdAt: new Date().toISOString(),
        tags: cleanTags,
      });
      notes.set(note.id, note);
      return note;
    },

    remove(id) {
      return notes.delete(id);
    },
  };
}

export { MAX_TEXT_LENGTH, MAX_TAGS, MAX_TAG_LENGTH };
