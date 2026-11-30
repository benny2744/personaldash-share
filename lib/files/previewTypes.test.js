import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  contentDisposition,
  dispositionFor,
  isInlineSafeName,
  isPreviewableName,
} from './previewTypes.js';

describe('inline disposition policy', () => {
  const params = (value) =>
    new URLSearchParams(value ? { disposition: value } : {});

  it('honors disposition=inline only for embed-safe files', () => {
    assert.match(dispositionFor(params('inline'), 'report.pdf'), /^inline;/);
    assert.match(dispositionFor(params('inline'), 'clip.mp4'), /^inline;/);
    assert.match(dispositionFor(params('inline'), 'page.html'), /^attachment;/);
    assert.match(dispositionFor(params('inline'), 'pack.zip'), /^attachment;/);
    assert.match(
      dispositionFor(params('inline'), 'evil.pdf.html'),
      /^attachment;/,
    );
  });

  it('defaults to attachment without the param', () => {
    assert.match(dispositionFor(params(''), 'report.pdf'), /^attachment;/);
    assert.match(dispositionFor(params('bogus'), 'report.pdf'), /^attachment;/);
  });

  it('keeps RFC 5987 filename encoding on both dispositions', () => {
    const name = '季度 报告.pdf';
    const header = contentDisposition(name, { inline: true });
    assert.ok(header.startsWith('inline; filename='));
    assert.ok(
      header.includes(`filename*=UTF-8''${encodeURIComponent(name)}`),
    );
  });

  it('classifies previewable and inline-safe names', () => {
    assert.ok(isPreviewableName('a.md') && isPreviewableName('a.PDF'));
    assert.ok(!isPreviewableName('a.zip'));
    assert.ok(isInlineSafeName('a.pdf'));
    // SVG can carry scripts and text types are fetched as blobs by the
    // drawer; neither needs (nor gets) inline serving.
    assert.ok(!isInlineSafeName('a.svg'));
    assert.ok(!isInlineSafeName('a.txt'));
  });
});
