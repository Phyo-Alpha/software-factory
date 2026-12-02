// Checks the copied World of Codecraft art, its NOTICE and the sprite manifest (job 011).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { SPRITES } from '../factory/world/sprites.mjs';

const ART_DIR = new URL('../factory/world/art/', import.meta.url);
const SPRITES_SRC = new URL('../factory/world/sprites.mjs', import.meta.url);
const PACKAGE_JSON = new URL('../package.json', import.meta.url);

const MAX_ART_BYTES = 2 * 1024 * 1024;
const PNG_NAME = /^[a-z0-9_-]{1,60}\.png$/;
const KEY_PATTERN = /^(hero|place|prop):[a-z0-9-]+$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const UPSTREAM_URL = 'https://github.com/kevinpardo/world-of-codecraft';

const HERO_ROLES = [
  'orchestrator', 'intake', 'researcher', 'planner', 'spec-writer', 'builder',
  'reviewer-security', 'reviewer-ux', 'reviewer-ui', 'reviewer-code', 'approver',
];
const PLACES = [
  'square', 'gate', 'forest', 'camp', 'scriptorium', 'forge', 'training-yard',
  'watchtower', 'market', 'studio', 'library', 'castle', 'tavern', 'campfire',
];
const PROPS = ['flag', 'banner', 'wax-seal', 'training-dummy', 'monster', 'alert', 'zzz'];

/** Returns { width, height } from a PNG's IHDR chunk, or throws if the bytes are not a PNG. */
function readPngSize(buf, label) {
  assert.ok(buf.length >= 24, `${label}: too short to be a PNG (${buf.length} bytes)`);
  assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE), `${label}: missing PNG signature`);
  assert.equal(buf.toString('latin1', 12, 16), 'IHDR', `${label}: first chunk is not IHDR`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const artFile = (name) => new URL(name, ART_DIR);
const artEntries = () => readdirSync(ART_DIR).sort();
const pngNames = () => artEntries().filter((name) => name.endsWith('.png'));
const usedEntries = () => Object.entries(SPRITES).filter(([, entry]) => entry.file !== null);

test('readPngSize rejects non-PNG bytes and reads IHDR width and height', () => {
  assert.throws(() => readPngSize(Buffer.from('GIF89a not a png at all...'), 'fake.gif'), /signature/);
  const header = Buffer.alloc(24);
  PNG_SIGNATURE.copy(header, 0);
  header.write('IHDR', 12, 'latin1');
  header.writeUInt32BE(64, 16);
  header.writeUInt32BE(96, 20);
  assert.deepEqual(readPngSize(header, 'synthetic.png'), { width: 64, height: 96 });
  header.write('IDAT', 12, 'latin1');
  assert.throws(() => readPngSize(header, 'synthetic.png'), /IHDR/);
});

test('AC1 art folder holds only NOTICE.md and valid, well-named PNGs within 2 MB', () => {
  const entries = artEntries();
  assert.ok(entries.includes('NOTICE.md'), 'factory/world/art/NOTICE.md is missing');
  let total = 0;
  for (const name of entries) {
    if (name === 'NOTICE.md') continue;
    assert.ok(name.endsWith('.png'), `unexpected file in factory/world/art/: ${name} (only NOTICE.md and .png allowed)`);
    assert.match(name, PNG_NAME, `PNG name ${name} must match ${PNG_NAME}`);
    const path = artFile(name);
    assert.ok(statSync(path).isFile(), `${name} must be a regular file`);
    readPngSize(readFileSync(path), name);
    total += statSync(path).size;
  }
  assert.ok(pngNames().length > 0, 'factory/world/art/ holds no PNG files');
  assert.ok(total <= MAX_ART_BYTES, `PNG files total ${total} bytes, over the ${MAX_ART_BYTES} byte cap`);
});

test('AC2 NOTICE credits upstream, pins a commit, carries the MIT text and lists every PNG', () => {
  const notice = readFileSync(artFile('NOTICE.md'), 'utf8');
  for (const needle of [UPSTREAM_URL, 'MIT', 'Copyright (c) 2026 Kevin Pardo', 'Permission is hereby granted']) {
    assert.ok(notice.includes(needle), `NOTICE.md must contain ${JSON.stringify(needle)}`);
  }
  assert.match(notice, /\b[0-9a-f]{40}\b/, 'NOTICE.md must name a 40-character lowercase hex commit SHA');
  for (const name of pngNames()) {
    assert.ok(notice.includes(name), `NOTICE.md must list ${name}`);
  }
});

test('AC3 sprites.mjs is a pure, frozen manifest with well-formed keys and entries', () => {
  const source = readFileSync(SPRITES_SRC, 'utf8');
  assert.doesNotMatch(source, /^\s*import[\s{*'"]/m, 'sprites.mjs must have no import statement');
  assert.doesNotMatch(source, /\bimport\s*\(/, 'sprites.mjs must have no import() call');
  assert.doesNotMatch(source, /\brequire\s*\(/, 'sprites.mjs must have no require() call');
  assert.ok(Object.isFrozen(SPRITES), 'SPRITES must be frozen');
  for (const [key, entry] of Object.entries(SPRITES)) {
    assert.match(key, KEY_PATTERN, `key ${key} must match ${KEY_PATTERN}`);
    assert.ok(Object.isFrozen(entry), `${key}: entry must be frozen`);
    if (entry.file === null) {
      assert.deepEqual(Object.keys(entry), ['file'], `${key}: a null entry must be exactly { file: null }`);
      continue;
    }
    assert.deepEqual(Object.keys(entry).sort(), ['file', 'frames', 'h', 'w', 'x', 'y'],
      `${key}: entry must have exactly file, x, y, w, h, frames`);
    assert.match(entry.file, PNG_NAME, `${key}: file ${entry.file} must match ${PNG_NAME}`);
    for (const field of ['x', 'y', 'w', 'h', 'frames']) {
      assert.ok(Number.isInteger(entry[field]), `${key}: ${field} must be an integer, got ${entry[field]}`);
    }
    assert.ok(entry.x >= 0 && entry.y >= 0, `${key}: x and y must be >= 0`);
    assert.ok(entry.w > 0 && entry.h > 0, `${key}: w and h must be > 0`);
    assert.ok(entry.frames >= 1, `${key}: frames must be >= 1`);
  }
});

test('AC4 SPRITES has every hero, place and prop key, and every hero has art', () => {
  const required = [
    ...HERO_ROLES.map((role) => `hero:${role}`),
    ...PLACES.map((place) => `place:${place}`),
    ...PROPS.map((prop) => `prop:${prop}`),
  ];
  assert.equal(required.length, 32);
  for (const key of required) {
    assert.ok(Object.hasOwn(SPRITES, key), `SPRITES is missing ${key}`);
  }
  for (const role of HERO_ROLES) {
    assert.notEqual(SPRITES[`hero:${role}`].file, null, `hero:${role} must have a file`);
  }
});

test('AC5 every used file exists, its frames fit the image, and no PNG is orphaned', () => {
  for (const [key, entry] of usedEntries()) {
    const path = artFile(entry.file);
    assert.ok(existsSync(path), `${key} -> ${entry.file}: file missing from factory/world/art/`);
    const { width, height } = readPngSize(readFileSync(path), entry.file);
    const right = entry.x + entry.w * entry.frames;
    const bottom = entry.y + entry.h;
    assert.ok(right <= width,
      `${key} -> ${entry.file}: frames ${entry.x}..${right} exceed width ${width}`);
    assert.ok(bottom <= height,
      `${key} -> ${entry.file}: rows ${entry.y}..${bottom} exceed height ${height}`);
  }
  const used = new Set(usedEntries().map(([, entry]) => entry.file));
  for (const name of pngNames()) {
    assert.ok(used.has(name), `${name} is not used by any SPRITES entry (copy only what is used)`);
  }
});

test('job 016 AC4 every PNG has a NOTICE Files row with its upstream .png path', () => {
  const notice = readFileSync(artFile('NOTICE.md'), 'utf8');
  const rows = new Map([...notice.matchAll(/^\|\s*`([^`]+)`\s*\|\s*`([^`]*)`\s*\|\s*$/gm)].map((m) => [m[1], m[2]]));
  for (const name of pngNames()) {
    assert.ok(rows.has(name), `NOTICE.md Files table has no row for ${name}`);
    const upstream = rows.get(name);
    assert.ok(upstream.trim().length > 0 && upstream.endsWith('.png'), `${name}: upstream path ${JSON.stringify(upstream)} must end in .png`);
  }
});

test('job 017 AC5 no two places share a sprite file; the watchtower is drawn, the training yard keeps the barracks', () => {
  const placeFiles = Object.entries(SPRITES)
    .filter(([key, entry]) => key.startsWith('place:') && entry.file !== null)
    .map(([, entry]) => entry.file);
  assert.equal(new Set(placeFiles).size, placeFiles.length, `shared place files: ${placeFiles.join(', ')}`);
  assert.deepEqual(SPRITES['place:watchtower'], { file: null });
  assert.equal(SPRITES['place:training-yard'].file, 'place-barracks.png');
});

test('AC6 lint checks sprites.mjs and package.json has no dependencies', () => {
  const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8'));
  assert.ok(pkg.scripts.lint.includes('node --check factory/world/sprites.mjs'),
    'the lint script must run node --check factory/world/sprites.mjs');
  assert.ok(!Object.hasOwn(pkg, 'dependencies'), 'package.json must have no dependencies');
  assert.ok(!Object.hasOwn(pkg, 'devDependencies'), 'package.json must have no devDependencies');
});
