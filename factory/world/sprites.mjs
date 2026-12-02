// Sprite manifest for the world view. Pure data, no dependencies.
//
// Each key is `hero:<role>`, `place:<location>` or `prop:<name>`. An entry is either
// `{ file, x, y, w, h, frames }` or `{ file: null }`.
// - `file` is a PNG in factory/world/art/ (credits in factory/world/art/NOTICE.md).
// - Frames are a horizontal strip of `frames` cells, each `w` x `h` pixels, starting at
//   `(x, y)`. Upstream ships one frame per file, so every entry here has `frames: 1` and
//   covers the whole image (w and h are the PNG's IHDR size).
// - `{ file: null }` means upstream has nothing suitable: view.mjs draws a simple shape instead
//   (gate arch, camp tent, watchtower, wax-seal disc, zzz glyphs).
// Role and location ids match factory/world/model.mjs by name only.

const sprite = (file, w, h) => Object.freeze({ file, x: 0, y: 0, w, h, frames: 1 });
const none = () => Object.freeze({ file: null });

export const SPRITES = Object.freeze({
  // Heroes: one upstream class `stand.png` per role (see NOTICE.md for the class).
  'hero:orchestrator': sprite('hero-orchestrator.png', 102, 178),
  'hero:intake': sprite('hero-intake.png', 100, 152),
  'hero:researcher': sprite('hero-researcher.png', 96, 172),
  'hero:planner': sprite('hero-planner.png', 108, 124),
  'hero:spec-writer': sprite('hero-spec-writer.png', 104, 182),
  'hero:builder': sprite('hero-builder.png', 102, 140),
  'hero:reviewer-security': sprite('hero-reviewer-security.png', 118, 132),
  'hero:reviewer-ux': sprite('hero-reviewer-ux.png', 98, 172),
  'hero:reviewer-ui': sprite('hero-reviewer-ui.png', 102, 172),
  'hero:reviewer-code': sprite('hero-reviewer-code.png', 106, 174),
  'hero:approver': sprite('hero-approver.png', 104, 172),

  // Places: day cut-outs of upstream buildings and scenery.
  'place:square': sprite('place-square.png', 276, 202),
  'place:gate': none(),
  'place:forest': sprite('place-forest.png', 210, 248),
  'place:camp': none(),
  'place:scriptorium': sprite('place-scriptorium.png', 922, 778),
  'place:forge': sprite('place-forge.png', 590, 448),
  'place:training-yard': sprite('place-barracks.png', 926, 610),
  'place:watchtower': none(), // drawn: upstream's only tower art is an SVG, and barracks is the training yard's
  'place:market': sprite('place-market.png', 374, 172),
  'place:studio': sprite('place-studio.png', 636, 494),
  'place:library': sprite('place-library.png', 810, 766),
  'place:castle': sprite('place-castle.png', 898, 742),
  'place:tavern': sprite('place-tavern.png', 696, 560),
  'place:campfire': sprite('place-campfire.png', 202, 116),

  // Props.
  'prop:flag': sprite('prop-flag.png', 52, 80),
  'prop:banner': sprite('prop-banner.png', 52, 80),
  'prop:wax-seal': none(),
  'prop:training-dummy': sprite('prop-training-dummy.png', 72, 92),
  'prop:monster': sprite('prop-monster.png', 119, 112),
  'prop:alert': sprite('prop-alert.png', 48, 76),
  'prop:zzz': none(),
});
