// Shared runner for factory/job.mjs. Every external command that can wait goes
// through here, so the 600 s cap is built in instead of living only in prompts:
//   plain command  -> timeout -k 10 600 <cmd> <args...>
//   checks run     -> flock -w 600 <CHECKS_LOCK> timeout -k 10 600 bash factory/checks.sh
//                     (FACTORY_CHECKS_CAP allows one run up to 900 s, see checksCap)
//   board, merge   -> flock -w 600 <BOARD_LOCK|MERGE_LOCK> node -e <holder> (see withLock)
// Commands run with argv arrays via spawn, never through a shell string.
import { spawn } from 'node:child_process';
import { open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCK_NAME } from './config.mjs';

/** One cap, in seconds, for every wait: a command, or the checks lock. */
export const CAP_SECONDS = '600';
/** The most that one checks run may be given, in seconds. */
const MAX_CHECKS_CAP_SECONDS = 900;
/** Grace period before `timeout` sends SIGKILL to a command that ignores SIGTERM. */
const KILL_AFTER_SECONDS = '10';
/** Outside the repo so the main checkout stays clean; shared by every worktree. */
export const CHECKS_LOCK = `/tmp/${LOCK_NAME}-checks.lock`;
/** Serialises board.json read-modify-write across processes. */
export const BOARD_LOCK = `/tmp/${LOCK_NAME}-board.lock`;
/** One PR merge at a time. A different file from BOARD_LOCK, so a merge can write the board. */
export const MERGE_LOCK = `/tmp/${LOCK_NAME}-merge.lock`;
/** Exit code `timeout` returns when the cap was hit. */
export const TIMEOUT_EXIT = 124;

/**
 * Argv for a plain bounded command.
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} [seconds]
 * @returns {[string, string[]]}
 */
export function boundedArgv(cmd, args, seconds = CAP_SECONDS) {
  return ['timeout', ['-k', KILL_AFTER_SECONDS, seconds, cmd, ...args]];
}

/**
 * The cap of one checks run: 600 s, or FACTORY_CHECKS_CAP (600 to 900). Set it
 * by hand for one run, and only after a run that hit the cap while it was still
 * making progress. A large epic needs it: formal.sh checks every model that the
 * epic changed, next to all tests.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function checksCap(env = process.env) {
  const value = env.FACTORY_CHECKS_CAP;
  if (value === undefined || value === '') return CAP_SECONDS;
  const seconds = /^\d{3}$/.test(value) ? Number(value) : 0;
  if (seconds < Number(CAP_SECONDS) || seconds > MAX_CHECKS_CAP_SECONDS) {
    throw new Error(`FACTORY_CHECKS_CAP must be ${CAP_SECONDS} to ${MAX_CHECKS_CAP_SECONDS} seconds, got '${value}'`);
  }
  return value;
}

/**
 * Argv for a full checks run: wait at most 600 s for the shared lock, then cap
 * checks.sh itself (see checksCap).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {[string, string[]]}
 */
export function checksArgv(env = process.env) {
  const [cmd, args] = boundedArgv('bash', ['factory/checks.sh'], checksCap(env));
  return ['flock', ['-w', CAP_SECONDS, CHECKS_LOCK, cmd, ...args]];
}

/**
 * The lock holder: it says when it has the lock, then keeps it until its stdin
 * closes. The parent closes stdin when done, or the pipe closes when the parent
 * dies, so the lock can never outlive the process that asked for it.
 */
const LOCK_HOLDER = "process.stdout.write('locked\\n'); process.stdin.resume();";

/**
 * Argv that waits at most `waitSeconds` for `lockFile`, then holds it.
 * @param {string} lockFile
 * @param {string} [waitSeconds]
 * @returns {[string, string[]]}
 */
export function lockArgv(lockFile, waitSeconds = CAP_SECONDS) {
  return ['flock', ['-w', waitSeconds, lockFile, process.execPath, '-e', LOCK_HOLDER]];
}

export const boardLockArgv = () => lockArgv(BOARD_LOCK);
export const mergeLockArgv = () => lockArgv(MERGE_LOCK);

/** The wait for a lock expired before the lock was free. */
export class LockWaitError extends Error {}

/**
 * Runs `fn` while holding `lockFile`. Waits at most `waitSeconds` (600) for it;
 * on expiry it throws LockWaitError and `fn` does not run. The hold itself has
 * no cap, because a merge can legitimately run checks and CI back to back.
 * @template T
 * @param {string} lockFile
 * @param {() => Promise<T>} fn
 * @param {{ waitSeconds?: string }} [options]
 * @returns {Promise<T>}
 */
export async function withLock(lockFile, fn, { waitSeconds = CAP_SECONDS } = {}) {
  const [bin, argv] = lockArgv(lockFile, waitSeconds);
  const child = spawn(bin, argv, { stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise((resolve) => child.on('close', resolve));
  const locked = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.stdout.once('data', () => resolve(true));
    child.on('close', () => resolve(false));
  });
  if (!locked) throw new LockWaitError(`lock wait exceeded ${waitSeconds} s (${lockFile})`);
  try {
    return await fn();
  } finally {
    child.stdin.end();
    await closed;
  }
}

const exitCode = (code) => (typeof code === 'number' ? code : 1);

/**
 * Runs `cmd args` under the cap and collects its output.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string }} [options]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runBounded(cmd, args, { cwd } = {}) {
  const [bin, argv] = boundedArgv(cmd, args);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: exitCode(code), stdout, stderr }));
  });
}

/**
 * Like runBounded, but throws with the command's stderr on a non-zero exit.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string }} [options]
 * @returns {Promise<string>} stdout
 */
export async function mustRun(cmd, args, options) {
  const result = await runBounded(cmd, args, options);
  if (result.code === TIMEOUT_EXIT) throw new Error(`${cmd} ${args.join(' ')}: hit the ${CAP_SECONDS} s cap`);
  if (result.code !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited ${result.code}: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout;
}

/**
 * Runs the locked, capped checks in `cwd`, with stdout and stderr in `logFile`.
 * @param {string} cwd
 * @param {string} logFile
 * @returns {Promise<number>} exit code (124 = cap hit)
 */
export async function runChecks(cwd, logFile) {
  const [bin, argv] = checksArgv();
  // The option is for this run only; the tests inside it must see the default.
  const { FACTORY_CHECKS_CAP: _cap, ...env } = process.env;
  const log = await open(logFile, 'w');
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(bin, argv, { cwd, env, stdio: ['ignore', log.fd, log.fd] });
      child.on('error', reject);
      child.on('close', (code) => resolve(exitCode(code)));
    });
  } finally {
    await log.close();
  }
}

/**
 * The repo root of the checkout that holds this file, not process.cwd(), so
 * the tools work from any directory.
 * @returns {Promise<string>}
 */
export async function repoRoot() {
  const here = dirname(fileURLToPath(import.meta.url));
  return (await mustRun('git', ['rev-parse', '--show-toplevel'], { cwd: here })).trim();
}
