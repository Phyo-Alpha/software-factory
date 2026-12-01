# Factory backlog

`/factory next` takes the first unchecked item, builds it, then ticks it.

- [x] Let users delete a note (button per note, DELETE /api/notes/:id, 404 for unknown id) → 001-delete-note
- [ ] Show an empty state when there are no notes yet
- [ ] Add a search box that filters notes by text, case-insensitive, client-side
- [ ] Rate-limit POST /api/notes to 10 requests per minute per IP with a 429 response
