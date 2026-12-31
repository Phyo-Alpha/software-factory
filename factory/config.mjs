// Repo-specific settings from factory/config.json, checked once on load.
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8'));

function setting(name, fallback, pattern) {
  const value = config[name] ?? fallback;
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`factory/config.json: bad "${name}"`);
  return value;
}

/** Jobs are cut from this branch, pull requests target it and merges land on it. */
export const BASE_BRANCH = setting('baseBranch', 'main', /^[A-Za-z0-9][A-Za-z0-9._/-]*$/);
/** The workflow file in .github/workflows/ that must pass before a merge. */
export const CI_WORKFLOW = setting('ciWorkflow', 'checks.yml', /^[A-Za-z0-9._-]+\.ya?ml$/);
/** Prefix of the lock files in /tmp. Give every repo on one machine its own. */
export const LOCK_NAME = setting('lockName', 'software-factory', /^[a-z0-9-]+$/);
