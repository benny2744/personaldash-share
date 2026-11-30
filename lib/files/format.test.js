import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { formatBytes } = await import('./format.js');

describe('formatBytes', () => {
  it('formats the byte band as an integer', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1023), '1023 B');
  });

  it('switches to KB at 1024 bytes', () => {
    assert.equal(formatBytes(1024), '1.0 KB');
    assert.equal(formatBytes(51200), '50.0 KB');
    assert.equal(formatBytes(1048575), '1024.0 KB');
  });

  it('switches to MB at 1 MiB — the band that used to render as GB', () => {
    assert.equal(formatBytes(1048576), '1.0 MB');
    assert.equal(formatBytes(2 * 1048576), '2.0 MB');
    assert.equal(formatBytes(500 * 1048576), '500.0 MB');
    assert.equal(formatBytes(1073741823), '1024.0 MB');
  });

  it('switches to GB at 1 GiB', () => {
    assert.equal(formatBytes(1073741824), '1.00 GB');
    assert.equal(formatBytes(1.5 * 1073741824), '1.50 GB');
  });

  it('switches to TB at 1 TiB so large files never read as thousands of GB', () => {
    assert.equal(formatBytes(1099511627776), '1.00 TB');
    assert.equal(formatBytes(2048 * 1073741824), '2.00 TB');
  });

  it('renders missing or non-numeric sizes as a placeholder', () => {
    assert.equal(formatBytes(null), '—');
    assert.equal(formatBytes(undefined), '—');
    assert.equal(formatBytes(NaN), '—');
    assert.equal(formatBytes('1024'), '—');
  });
});
