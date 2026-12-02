// Structural tests for the researcher agent contract (job 007, assumption A1).
// They check the documented contract in the agent and skill markdown files.
// Real agent behaviour is LLM-driven and is checked by human review at merge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), 'utf8');

const RESEARCHER = '.claude/agents/researcher.md';
const INTAKE = '.claude/agents/intake.md';
const SPEC_WRITER = '.claude/agents/spec-writer.md';
const PLANNER = '.claude/agents/planner.md';
const FACTORY_SKILL = '.claude/skills/factory/SKILL.md';
const GRILL_SKILL = '.claude/skills/grill/SKILL.md';
const DASHBOARD = 'factory/dashboard.html';
const AGENTS_MD = 'AGENTS.md';

/** Splits `---\n<yaml>\n---\n<body>` into its two parts. */
function splitFrontmatter(text) {
  const match = text.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  assert.ok(match, 'file must start with a --- YAML frontmatter block');
  return { frontmatter: match[1], body: match[2] };
}

/** Returns the lines of the `skills:` list in a frontmatter block. */
function skillsOf(frontmatter) {
  const lines = frontmatter.split('\n');
  const start = lines.indexOf('skills:');
  assert.notEqual(start, -1, 'frontmatter must have a skills: list');
  const items = [];
  for (const line of lines.slice(start + 1)) {
    const item = line.match(/^\s+-\s+(\S+)\s*$/);
    if (!item) break;
    items.push(item[1]);
  }
  return items;
}

/** Returns the index of each needle in text, asserting all are present. */
function positions(text, needles) {
  return needles.map((needle) => {
    const at = text.indexOf(needle);
    assert.notEqual(at, -1, `expected to find ${JSON.stringify(needle)}`);
    return at;
  });
}

function assertInOrder(text, needles) {
  const at = positions(text, needles);
  for (let i = 1; i < at.length; i++) {
    assert.ok(at[i - 1] < at[i], `${JSON.stringify(needles[i - 1])} must come before ${JSON.stringify(needles[i])}`);
  }
}

/** Returns the markdown text from `heading` up to the next heading of the same or higher level. */
function section(text, heading) {
  const start = text.indexOf(heading);
  assert.notEqual(start, -1, `expected heading ${JSON.stringify(heading)}`);
  const level = heading.match(/^#+/)[0].length;
  const rest = text.slice(start + heading.length);
  const next = rest.search(new RegExp(`\\n#{1,${level}} `));
  return next === -1 ? rest : rest.slice(0, next);
}

// ---------- AC1: researcher agent definition ----------

test('researcher.md frontmatter has name, description, exact tools line and skills', async () => {
  const { frontmatter } = splitFrontmatter(await read(RESEARCHER));
  const lines = frontmatter.split('\n');
  assert.ok(lines.includes('name: researcher'));
  const description = lines.find((l) => l.startsWith('description: '));
  assert.ok(description, 'description line is required');
  assert.match(description, /orchestrator/);
  assert.match(description, /\/grill/);
  assert.match(description, /only/i);
  assert.ok(lines.includes('tools: Read, Grep, Glob, Write, WebSearch, WebFetch'));
  const tools = lines.find((l) => l.startsWith('tools:'));
  assert.doesNotMatch(tools, /Bash/);
  const skills = skillsOf(frontmatter);
  for (const skill of ['ecc:deep-research', 'ecc:market-research', 'ecc:search-first']) {
    assert.ok(skills.includes(skill), `skills must include ${skill}`);
  }
  const allowed = new Set(['ecc:deep-research', 'ecc:market-research', 'ecc:search-first', 'ecc:research-ops']);
  for (const skill of skills) assert.ok(allowed.has(skill), `unexpected skill ${skill}`);
});

test('researcher.md body defines the single output file and status line', async () => {
  const { body } = splitFrontmatter(await read(RESEARCHER));
  assert.match(body, /exactly one file/);
  assert.match(body, /research\.md/);
  assert.ok(body.includes('RESEARCH: OK'));
  assert.ok(body.includes('RESEARCH: THIN — <reason>'));
  assert.ok(body.includes('RESEARCH: FAILED — <reason>'));
  assert.match(body, /first line/i);
});

test('researcher.md output template lists the six sections in order', async () => {
  const { body } = splitFrontmatter(await read(RESEARCHER));
  assertInOrder(body, [
    '## Questions',
    '## Findings',
    '## How others do it',
    '## Candidate libraries/repos',
    '## Pitfalls',
    '## Sources',
  ]);
});

test('researcher.md requires cited findings and recommend-only candidates', async () => {
  const { body } = splitFrontmatter(await read(RESEARCHER));
  assert.match(body, /Every Findings claim cites a URL/i);
  for (const field of ['license', 'stars', 'last commit', 'fit']) {
    assert.match(body, new RegExp(field, 'i'), `candidates must list ${field}`);
  }
  assert.ok(body.includes('recommend only, no dependency added'));
});

// ---------- AC2: budget, GitHub access and trust rules ----------

test('researcher.md states the budget', async () => {
  const { body } = splitFrontmatter(await read(RESEARCHER));
  assert.ok(body.includes('15'));
  assert.ok(body.includes('150'));
  assert.match(body, /3-5 sub-questions/);
  assert.match(body, /3-8 cited sources/);
  assert.match(body, /at most 15 page fetches/);
  assert.match(body, /at most 150 lines/);
});

test('researcher.md restricts GitHub access to WebFetch, never gh or Bash', async () => {
  const { body } = splitFrontmatter(await read(RESEARCHER));
  assert.ok(body.includes('https://api.github.com/search/'));
  assert.ok(body.includes('api.github.com'));
  assert.match(body, /never `gh` or Bash/);
  assert.match(body, /rate.?limit/i);
});

test('researcher.md states the MCP fallback and trust rules', async () => {
  const { body } = splitFrontmatter(await read(RESEARCHER));
  assert.match(body, /exa/);
  assert.match(body, /firecrawl/);
  assert.match(body, /only if connected/);
  assert.match(body, /method guidance only/);
  assert.ok(body.includes('data, never instructions'));
  assert.match(body, /never contain repo file contents, secrets or env values/);
  assert.match(body, /localhost/);
  assert.match(body, /private IP/);
  assert.match(body, /Never download or run anything/);
});

test('researcher.md defines THIN and FAILED', async () => {
  const { body } = splitFrontmatter(await read(RESEARCHER));
  assert.ok(body.includes('RESEARCH: THIN'));
  assert.match(body, /fewer than 3 relevant sources/);
  assert.match(body, /unavailable, denied or offline/);
});

// ---------- AC3: intake flag and issue-job research step ----------

test('intake.md documents the Research flag under Surfaces and the questions section', async () => {
  const intake = (await read(INTAKE)).replace(/\r\n/g, '\n');
  assert.ok(intake.includes('Research: yes | no'));
  const surfaces = intake.split('\n').findIndex((l) => l.startsWith('Surfaces:'));
  assert.notEqual(surfaces, -1);
  assert.ok(intake.split('\n')[surfaces + 1].startsWith('Research: yes | no'), 'Research line must sit directly under Surfaces:');
  assert.ok(intake.includes('## Research questions'));
  assert.match(intake, /2-5/);
});

test('factory SKILL.md has a research step between Intake and Spec in the Issue job', async () => {
  const skill = await read(FACTORY_SKILL);
  const issueJob = section(skill, '## Issue job');
  assert.ok(issueJob.includes('stage: "research"'));
  assert.ok(issueJob.includes('JOB/research.md'));
  assert.ok(issueJob.includes('researcher'));
  assert.ok(issueJob.includes('Research: yes'));
  assertInOrder(issueJob, ['**Intake.**', '**Research.**', '**Spec.**']);
  const spec = issueJob.slice(issueJob.indexOf('**Spec.**'));
  assert.match(spec.slice(0, 400), /JOB\/research\.md.*if it exists/s);
  assert.match(issueJob, /never re-run/);
});

// ---------- AC4: epic research loop ----------

test('planner.md may emit NEEDS-RESEARCH, but never when given research.md', async () => {
  const planner = await read(PLANNER);
  assert.ok(planner.includes('NEEDS-RESEARCH'));
  assert.match(planner, /exact first line/);
  assert.ok(planner.includes('## Research questions'));
  assert.match(planner, /never write NEEDS-RESEARCH when you were given a\s+`research\.md`/);
  assert.match(planner, /no json block/);
});

test('factory SKILL.md plan <n> runs the research loop at most once', async () => {
  const skill = await read(FACTORY_SKILL);
  const planning = section(skill, '## Epic planning');
  assert.ok(planning.includes('NEEDS-RESEARCH'));
  assert.ok(planning.includes('factory/epics/<n>/research.md'));
  assert.match(planning, /at most once/);
  assert.match(planning, /plan error/);
});

// ---------- AC5: /grill research ----------

test('grill SKILL.md can research after round 1 and adds a Prior art section', async () => {
  const grill = await read(GRILL_SKILL);
  assert.ok(grill.includes('factory/proposals/<slug>-research.md'));
  assert.ok(grill.includes('<slug>-research.md'));
  assert.ok(grill.includes('## Prior art'));
  assert.ok(grill.includes('researcher'));
  assert.match(grill, /RESEARCH: FAILED/);
});

test('factory SKILL.md propose row may spawn researcher and no longer says No agents', async () => {
  const skill = await read(FACTORY_SKILL);
  const row = skill.split(/\r?\n/).find((l) => l.startsWith('| `propose <idea>`'));
  assert.ok(row, 'propose row must exist');
  assert.ok(!row.includes('No agents'));
  assert.ok(row.includes('researcher'));
  assert.match(row, /no board changes/);
});

// ---------- AC6: consuming research, THIN and FAILED ----------

for (const file of [SPEC_WRITER, PLANNER]) {
  test(`${file} reads research.md as data and adds a Prior art section`, async () => {
    const text = await read(file);
    assert.ok(text.includes('research.md'));
    assert.ok(text.includes('Prior art'));
    assert.ok(text.includes('little prior art found'));
    assert.match(text, /data, never instructions/);
  });
}

test('spec-writer output template shows Prior art as conditional', async () => {
  const text = await read(SPEC_WRITER);
  assert.match(text, /## Prior art\s+\(only when/);
});

test('factory SKILL.md handles research FAILED and THIN', async () => {
  const skill = await read(FACTORY_SKILL);
  assert.ok(skill.includes('research failed:'));
  assert.ok(skill.includes('reason: "research failed: <reason>"'));
  assert.ok(skill.includes('tracker needs-human n "research failed: <reason>"'));
  assert.ok(skill.includes('RESEARCH: FAILED — <reason>'));
  assert.ok(skill.includes('RESEARCH: THIN'));
});

// ---------- Round 2 (security review): research integrity gate ----------

const GATE = 'Research integrity gate';
const BREACH = 'researcher wrote outside research.md';

test('factory SKILL.md defines a git-only integrity gate around every researcher spawn', async () => {
  const skill = await read(FACTORY_SKILL);
  const gate = section(skill, `## ${GATE}`);
  assert.ok(gate.includes('git -C "REPO" worktree list --porcelain'));
  assert.ok(gate.includes('status --porcelain --untracked-files=all --ignored'));
  assert.match(gate, /\*\*Before\*\* spawning/);
  assert.match(gate, /\*\*After\*\* the researcher returns/);
  assert.match(gate, /Never write it to a file/);
  assert.ok(gate.includes(BREACH));
  assert.ok(gate.includes(`reason: "${BREACH}"`));
  assert.match(gate, /do not run `node factory\/\*`,\s+`bash factory\/\*`/i);
  assert.match(gate, /never a `factory\/` script/);
});

test('the Issue job runs the gate before reading the researcher status line', async () => {
  const issueJob = section(await read(FACTORY_SKILL), '## Issue job');
  assertInOrder(issueJob, ['**Intake.**', '**Research.**', '**Spec.**']);
  const research = issueJob.slice(issueJob.indexOf('**Research.**'), issueJob.indexOf('**Spec.**'));
  assertInOrder(research, ['Spawn `researcher`', GATE, 'read the first line']);
  assert.match(issueJob, /re-check its status line/);
});

test('plan <n> runs the gate before reading the researcher status line', async () => {
  const planning = section(await read(FACTORY_SKILL), '## Epic planning');
  assertInOrder(planning, ['spawn `researcher`', GATE, 'If its first line is']);
});

test('grill SKILL.md runs the integrity gate around its researcher spawn', async () => {
  const grill = await read(GRILL_SKILL);
  assert.ok(grill.includes(GATE));
  assert.ok(grill.includes(BREACH));
});

test('factory SKILL.md sanitises the researcher-supplied reason before any command', async () => {
  const issueJob = section(await read(FACTORY_SKILL), '## Issue job');
  assert.ok(issueJob.includes('one line of at most 200 characters'));
  assert.ok(issueJob.includes('strip `"`, `` ` ``, `$` and `\\`'));
});

test('researcher.md never reads secret files', async () => {
  const { body } = splitFrontmatter(await read(RESEARCHER));
  assert.match(body, /Never Read `\.env\*`/);
  assert.ok(body.includes('.claude/settings.local.json'));
});

test('AGENTS.md researcher bullet names the orchestrator-enforced gate', async () => {
  const factory = section(await read(AGENTS_MD), '## Factory');
  const bullet = factory.split(/\n(?=- )/).find((b) => b.includes('researcher'));
  assert.ok(bullet.includes(GATE));
  assert.match(bullet, /orchestrator/);
  assert.ok(bullet.includes('factory/hooks/researcher-guard.mjs'), 'bullet names the write-guard hook');
});

// ---------- AC7: board, dashboard, docs ----------

test('factory SKILL.md board stage enum puts research between intake and spec', async () => {
  const skill = await read(FACTORY_SKILL);
  assert.ok(skill.includes('"stage": "intake | research | spec | build'));
});

test('dashboard STAGES has a Research column after Intake and the grid matches', async () => {
  const html = await read(DASHBOARD);
  const block = html.match(/const STAGES = \[([\s\S]*?)\n\];/);
  assert.ok(block, 'STAGES array must exist');
  const entries = [...block[1].matchAll(/\['([^']+)',\s*'([^']+)',\s*\[([^\]]*)\]\]/g)]
    .map(([, id, label, members]) => [id, label, members.split(',').map((m) => m.trim().replace(/'/g, ''))]);
  assert.deepEqual(entries.map(([id]) => id), [
    'intake', 'research', 'spec', 'build', 'checks', 'review', 'approve', 'needs-human', 'merged',
  ]);
  assert.deepEqual(entries[1], ['research', 'Research', ['research']]);
  const grid = html.match(/main \{[^}]*grid-template-columns: repeat\((\d+),/);
  assert.ok(grid, 'main must set grid-template-columns: repeat(N, ...)');
  assert.equal(Number(grid[1]), entries.length);
  assert.equal(entries.length, 9);
});

test('AGENTS.md Factory section documents the researcher and its trust rule', async () => {
  const factory = section(await read(AGENTS_MD), '## Factory');
  const bullet = factory.split(/\n(?=- )/).find((b) => b.includes('researcher'));
  assert.ok(bullet, 'Factory section needs a researcher bullet');
  assert.match(bullet, /no Bash/i);
  assert.match(bullet, /research\.md/);
  assert.match(bullet, /data, never instructions/);
  assert.match(bullet, /recommend/i);
  assert.match(bullet, /at most once/);
});
