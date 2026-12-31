#!/usr/bin/env node
// Tracker adapter CLI. The orchestrator reaches the issue tracker ONLY through
// this file, so switching trackers (e.g. to Linear) means adding
// factory/tracker/<name>.mjs that exports createTracker() with the same methods,
// then setting "tracker": "<name>" in factory/config.json. Nothing else changes.
//
// Interface (ids are strings; GitHub uses the issue number):
//   ready()                      -> Task[]   buildable now, oldest first
//   get(id)                      -> TaskDetail (body, blockedBy, children, parentIssue, comments)
//   start(id)                    -> mark in progress
//   release(id, { pr })          -> after merge: clear factory state, close as done,
//                                   record the PR, close the parent when its last child closes
//   needsHuman(id, reason) | needsInfo(id, question) | reject(id, reason)
//   comment(id, text)
//   createChild(parentId, title, body) -> Task   new queued sub-task of an epic
//   block(id, blockerId)         -> id is blocked by blockerId
//   children(id)                 -> Task[]
//   create(title, body, kind)    -> Task     kind: 'feature' (queued) | 'epic' | 'self'
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const USAGE = `usage: node factory/tracker/index.mjs <command> [args]
  ready                                    JSON list of buildable tasks
  get <id> [--md]                          one task as JSON, or markdown (for JOB/issue.md)
  start <id>                               mark in progress
  release <id> [--pr <url>]                after merge: close as done, record the PR,
                                           close the parent epic when its last child closes
  needs-human <id> <reason>                escalate to a human
  needs-info <id> <questionFile>           ask the author (question read from a file)
  reject <id> <reason>                     decline and remove from the queue
  comment <id> <textFile>                  post a factory comment (text read from a file)
  create-child <parentId> <title> <bodyFile>  queue a sub-task under an epic
  block <id> <blockerId>                   id is blocked by blockerId
  children <id>                            JSON list of sub-tasks
  create <title> <bodyFile> [--epic|--self]  new issue: queued feature, epic, or factory:self`;

const configUrl = new URL('../config.json', import.meta.url);

export async function loadTracker() {
  const config = JSON.parse(await readFile(configUrl, 'utf8'));
  const name = config.tracker ?? 'github';
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`invalid tracker name: ${name}`);
  const mod = await import(new URL(`./${name}.mjs`, import.meta.url));
  return mod.createTracker();
}

export function toMarkdown(task) {
  const lines = [
    `# #${task.number} ${task.title}`,
    '',
    `- URL: ${task.url}`,
    `- Labels: ${task.labels.join(', ') || 'none'}`,
    `- Blocked by: ${task.blockedBy.map((b) => `#${b.number} (${b.state})`).join(', ') || 'nothing'}`,
  ];
  if (task.parentIssue) lines.push(`- Parent epic: #${task.parentIssue.number} ${task.parentIssue.title}`);
  lines.push('', '## Issue body', '', task.body.trim() || '_empty_');
  if (task.parentIssue) {
    lines.push('', `## Parent epic #${task.parentIssue.number} (context and constraints)`, '', task.parentIssue.body.trim() || '_empty_');
  }
  if (task.comments.length) {
    lines.push('', '## Recent comments');
    for (const c of task.comments) lines.push('', `**@${c.author}:**`, '', c.body.trim());
  }
  return `${lines.join('\n')}\n`;
}

/** Parse `release <id> [--pr <url>]`; anything else throws with the usage text. */
export function parseReleaseArgs(args) {
  const [id, flag, pr, ...rest] = args;
  const valid = id && !id.startsWith('--') && (flag === undefined || (flag === '--pr' && pr && !rest.length));
  if (!valid) throw new Error(`invalid release arguments\n\n${USAGE}`);
  return { id, pr };
}

async function main([command, ...args]) {
  const need = (n) => {
    if (args.length < n) throw new Error(`missing arguments\n\n${USAGE}`);
  };
  const tracker = await loadTracker();
  const text = (file) => readFile(file, 'utf8');
  const print = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);

  switch (command) {
    case 'ready': return print(await tracker.ready());
    case 'get': {
      need(1);
      const task = await tracker.get(args[0]);
      return print(args[1] === '--md' ? toMarkdown(task) : task);
    }
    case 'start': need(1); return tracker.start(args[0]);
    case 'release': {
      const { id, pr } = parseReleaseArgs(args);
      return tracker.release(id, { pr });
    }
    case 'needs-human': need(2); return tracker.needsHuman(args[0], args.slice(1).join(' '));
    case 'needs-info': need(2); return tracker.needsInfo(args[0], await text(args[1]));
    case 'reject': need(2); return tracker.reject(args[0], args.slice(1).join(' '));
    case 'comment': need(2); return tracker.comment(args[0], await text(args[1]));
    case 'create-child': need(3); return print(await tracker.createChild(args[0], args[1], await text(args[2])));
    case 'block': need(2); return tracker.block(args[0], args[1]);
    case 'children': need(1); return print(await tracker.children(args[0]));
    case 'create': {
      need(2);
      const kind = args.includes('--epic') ? 'epic' : args.includes('--self') ? 'self' : 'feature';
      return print(await tracker.create(args[0], await text(args[1]), kind));
    }
    default: throw new Error(USAGE);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.stderr?.trim() || err.message);
    process.exit(1);
  });
}
