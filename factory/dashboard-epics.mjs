// Epics strip for the factory dashboard. No imports and no DOM access, so the
// browser (dashboard.html) and node tests load the same module.

/** Every value chipStatus can return. */
export const STATUSES = Object.freeze(['queued', 'blocked', 'building', 'merged', 'needs-human']);

const HUMAN_STAGES = new Set(['needs-human', 'rejected']);
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escapes text for HTML element content and quoted attribute values. */
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ENTITIES[c]);

const asArray = (value) => (Array.isArray(value) ? value : []);
const isIssueNumber = (value) => Number.isInteger(value) && value > 0;
const isObject = (value) => value !== null && typeof value === 'object';
const byUpdatedDesc = (a, b) => String(b.updated ?? '').localeCompare(String(a.updated ?? ''));

/**
 * Live status of one epic task, from board.json jobs only.
 * @param {{ number: number|null, blockedBy: number[] }} task
 * @param {Array<{ issue: number, stage: string, updated: string }>} jobs
 * @returns {'queued'|'blocked'|'building'|'merged'|'needs-human'}
 */
export function chipStatus(task, jobs) {
  const allJobs = asArray(jobs).filter(isObject);
  const number = isObject(task) ? task.number : null;
  const [latest] = isIssueNumber(number) ? allJobs.filter((j) => j.issue === number).sort(byUpdatedDesc) : [];
  if (latest) {
    if (latest.stage === 'merged') return 'merged';
    return HUMAN_STAGES.has(latest.stage) ? 'needs-human' : 'building';
  }
  const blockers = asArray(isObject(task) ? task.blockedBy : undefined);
  const isMerged = (n) => allJobs.some((j) => j.issue === n && j.stage === 'merged');
  return blockers.every(isMerged) ? 'queued' : 'blocked';
}

function chipHtml(task, jobs) {
  const status = chipStatus(task, jobs);
  const label = esc(`${task.title ?? ''} (${status})`);
  const text = isIssueNumber(task.number) ? `#${task.number}` : esc(task.key);
  return `<span class="epic-chip chip-${status}" title="${label}" aria-label="${label}">${text}</span>`;
}

function epicHtml(epic, jobs) {
  const chips = asArray(epic.tasks).filter(isObject).map((t) => chipHtml(t, jobs)).join('');
  return `<button type="button" class="epic" data-epic="${epic.number}">`
    + `<span class="epic-head"><span class="epic-id">#${epic.number}</span> <span class="epic-title">${esc(epic.title)}</span></span>`
    + `<span class="epic-stage">${esc(epic.stage)}</span>`
    + `<span class="epic-chips">${chips}</span></button>`;
}

/**
 * Renders board.json `epics` as one button per epic, newest first. Returns '' when
 * there is nothing to show, so a board without epics renders exactly as before.
 * Epics whose `number` is not a positive integer are skipped.
 */
export function epicsStripHtml(epics, jobs) {
  const valid = asArray(epics).filter((e) => isObject(e) && isIssueNumber(e.number));
  return [...valid].sort(byUpdatedDesc).map((e) => epicHtml(e, jobs)).join('');
}
