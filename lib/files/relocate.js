import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const segmentOk = (s) => s.length > 0 && s.isWellFormed() && !s.startsWith('.') && !/[\\/\x00-\x1f\x7f]/.test(s) && Buffer.byteLength(s) <= 255;
function segments(value) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('Invalid path');
  const parts = value.split('/');
  if (!parts.every(segmentOk) || !['inbox', 'outputs'].includes(parts[0])) throw new Error('Invalid path');
  return parts;
}
export function validateRelocation(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !['sourcePath', 'newName', 'destinationDirectory'].includes(key))) throw new Error('Invalid request');
  const source = segments(body.sourcePath);
  if (source.length < 2 || ('newName' in body) === ('destinationDirectory' in body)) throw new Error('Invalid request');
  let destination;
  if ('newName' in body) {
    if (typeof body.newName !== 'string' || !segmentOk(body.newName)) throw new Error('Invalid name');
    destination = [...source.slice(0, -1), body.newName];
  } else {
    const dir = segments(body.destinationDirectory);
    destination = [...dir, source[source.length - 1]];
  }
  const result = destination.join('/');
  if (result === body.sourcePath || result.startsWith(`${body.sourcePath}/`)) throw new Error('Invalid destination');
  return result;
}

export async function relocateExchange(root, body, executable = process.env.EXCHANGE_RELOCATE_HELPER || '/usr/local/bin/exchange-relocate') {
  const destination = validateRelocation(body);
  if (!path.isAbsolute(executable)) throw Object.assign(new Error('Relocation unavailable'), { status: 503 });
  try {
    await execFileAsync(executable, [root, body.sourcePath, destination], { timeout: 10000, maxBuffer: 4096 });
  } catch (error) {
    const errors = { 2: [404, 'Source or destination folder not found'], 3: [409, 'Destination already exists'], 4: [403, 'Permission denied or symbolic link'], 5: [400, 'Invalid source or destination'], 6: [503, 'Safe relocation unavailable on this filesystem'] };
    const [status, message] = errors[error.code] || [503, 'Safe relocation unavailable'];
    throw Object.assign(new Error(message), { status });
  }
  return destination;
}
