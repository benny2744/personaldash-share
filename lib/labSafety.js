import { realpathSync, lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';

export const HOST_LAB_ROOT = '/home/user/hermes-integration-lab/state/dashboard';
export const LAB_DATABASE = 'personaldash_hermes_lab';
export const LAB_ROLE = 'personaldash_lab';

function fail(message) { throw new Error(`[lab] REFUSING: ${message}`); }

export function validateConnectedLabIdentity(row) {
  if (row?.database !== LAB_DATABASE || row?.role !== LAB_ROLE ||
      row.rolsuper !== false || row.rolcreatedb !== false ||
      row.rolcreaterole !== false || row.rolreplication !== false) {
    fail('connected database/role must be the unprivileged lab identity');
  }
}

export function validateLabDatabase(env = process.env) {
  let url;
  try { url = new URL(env.DATABASE_URL); } catch { fail('DATABASE_URL required'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      url.pathname !== `/${LAB_DATABASE}` ||
      decodeURIComponent(url.username) !== LAB_ROLE || !url.hostname ||
      url.search || url.hash) {
    fail(`use dedicated ${LAB_ROLE} role and exact ${LAB_DATABASE} database without URL parameters`);
  }
  return url;
}

export function validateLabPaths(env = process.env, io = { realpathSync, lstatSync, readdirSync }) {
  const root = env.PERSONALDASH_LAB_ROOT;
  if (![HOST_LAB_ROOT, '/lab'].includes(root)) fail('invalid PERSONALDASH_LAB_ROOT mapping');
  // No lexical aliases or symlinked roots; /lab is an explicit container bind.
  if (io.realpathSync(root) !== root || !io.lstatSync(root).isDirectory()) fail('lab root must be a real directory');
  for (const [key, leaf] of [['VAULT_PATH', 'vault'], ['EXCHANGE_PATH', 'exchange']]) {
    const expected = path.join(root, leaf);
    if (env[key] !== expected || io.realpathSync(expected) !== expected || !io.lstatSync(expected).isDirectory()) {
      fail(`${key} must be exactly ${expected}, without symlinks`);
    }
    rejectSymlinks(expected, io);
  }
  return root;
}

function rejectSymlinks(dir, io) {
  for (const entry of io.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) fail('symlinks are not allowed in lab data');
    if (entry.isDirectory()) rejectSymlinks(full, io);
  }
}

export function validateLabEnvironment(env = process.env) {
  if (env.PERSONALDASH_LAB_MODE !== 'true') fail('PERSONALDASH_LAB_MODE must be true');
  validateLabDatabase(env);
  return validateLabPaths(env);
}

// Check every existing component, including paths whose final file does not yet
// exist. Startup validation alone would miss a symlink introduced afterwards.
export function assertLabContained(root, target) {
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) fail('path escapes lab root');
  if (realpathSync(root) !== root) fail('lab root changed');
  let current = root;
  for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) fail('symlink escape');
      if (realpathSync(current) !== current) fail('path alias');
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
  return target;
}
