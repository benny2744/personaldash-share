import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveHostPathHref,
  splitLinkifiedHostPaths,
  vaultViewerHref,
} from './markdownLinks.js';
import { trimPathToken } from './linkifyPaths.js';

describe('resolveHostPathHref', () => {
  it('maps host vault .md paths to the files preview drawer', () => {
    assert.equal(
      resolveHostPathHref('/home/user/brain/resources/Foo Bar.md'),
      `/files?preview=${encodeURIComponent('resources/Foo Bar.md')}`,
    );
    assert.equal(
      resolveHostPathHref('~/brain/sources/2026-10-10 - Brief.md'),
      `/files?preview=${encodeURIComponent('sources/2026-10-10 - Brief.md')}`,
    );
  });

  it('maps non-markdown vault files to the download endpoint', () => {
    assert.equal(
      resolveHostPathHref('/home/user/brain/resources/teaching/Brief.pdf'),
      `/api/vault/download?path=${encodeURIComponent('resources/teaching/Brief.pdf')}`,
    );
  });

  it('maps exchange paths to the exchange download endpoint', () => {
    assert.equal(
      resolveHostPathHref('~/exchange/outputs/report.zip'),
      `/api/exchange/download?path=${encodeURIComponent('outputs/report.zip')}`,
    );
    assert.equal(
      resolveHostPathHref('/home/user/exchange/inbox/data.csv'),
      `/api/exchange/download?path=${encodeURIComponent('inbox/data.csv')}`,
    );
  });

  it('maps the scratchpad to the chat tab', () => {
    assert.equal(
      resolveHostPathHref('/home/user/scratchpad.md'),
      '/chat?chatMode=scratchpad',
    );
    assert.equal(
      resolveHostPathHref('~/scratchpad.md'),
      '/chat?chatMode=scratchpad',
    );
  });

  it('accepts file:// URIs as Hermes writes them', () => {
    assert.equal(
      resolveHostPathHref(
        'file:///home/user/brain/resources/teaching/Brief.pdf',
      ),
      `/api/vault/download?path=${encodeURIComponent('resources/teaching/Brief.pdf')}`,
    );
    assert.equal(
      resolveHostPathHref('file:///home/user/brain/sources/Brief.md'),
      `/files?preview=${encodeURIComponent('sources/Brief.md')}`,
    );
    assert.equal(resolveHostPathHref('file:///etc/hostname'), null);
  });

  it('returns null for unmappable host paths and non-paths', () => {
    assert.equal(
      resolveHostPathHref('/home/user/.hermes/cache/scratch/x.html'),
      null,
    );
    assert.equal(
      resolveHostPathHref('/home/user/dingtalk-attention-share-v0.1.0.zip'),
      null,
    );
    assert.equal(resolveHostPathHref('/home/user/brain/'), null);
    assert.equal(resolveHostPathHref('https://example.com'), null);
    assert.equal(resolveHostPathHref(null), null);
    assert.equal(resolveHostPathHref(undefined), null);
  });
});

describe('trimPathToken', () => {
  it('strips trailing sentence punctuation', () => {
    assert.equal(
      trimPathToken('/home/user/brain/a.md.'),
      '/home/user/brain/a.md',
    );
    assert.equal(
      trimPathToken('/home/user/brain/a.md，'),
      '/home/user/brain/a.md',
    );
    assert.equal(trimPathToken('~/brain/a.md:'), '~/brain/a.md');
  });

  it('strips unbalanced closing brackets but keeps paired ones in names', () => {
    assert.equal(
      trimPathToken('/home/user/brain/a.md)'),
      '/home/user/brain/a.md',
    );
    assert.equal(
      trimPathToken('/home/user/brain/Foo (draft).md'),
      '/home/user/brain/Foo (draft).md',
    );
    assert.equal(
      trimPathToken('/home/user/brain/a.md))'),
      '/home/user/brain/a.md',
    );
  });
});

describe('splitLinkifiedHostPaths', () => {
  const hrefFor = (segments) =>
    segments.filter((s) => s.type === 'link').map((s) => s.href);

  it('wraps servable paths and keeps surrounding text', () => {
    const segments = splitLinkifiedHostPaths(
      'Saved to /home/user/brain/notes/Big idea.md for review.',
    );
    assert.deepEqual(
      segments.map((s) => s.type),
      ['text', 'link', 'text'],
    );
    assert.deepEqual(hrefFor(segments), [
      `/files?preview=${encodeURIComponent('notes/Big idea.md')}`,
    ]);
    assert.equal(segments[0].value, 'Saved to ');
    assert.equal(segments[2].value, ' for review.');
  });

  it('consumes multi-word vault filenames up to the extension', () => {
    const segments = splitLinkifiedHostPaths(
      'Wrote /home/user/brain/sources/2026-10-10 - Ontologies for AI - Student Brief.pdf ok',
    );
    assert.deepEqual(hrefFor(segments), [
      `/api/vault/download?path=${encodeURIComponent(
        'sources/2026-10-10 - Ontologies for AI - Student Brief.pdf',
      )}`,
    ]);
    assert.equal(segments[segments.length - 1].value, ' ok');
  });

  it('does not swallow a second path after an extension-bearing token', () => {
    const segments = splitLinkifiedHostPaths(
      'see /home/user/brain/a.md or /home/user/brain/b.md',
    );
    assert.deepEqual(hrefFor(segments), [
      `/files?preview=${encodeURIComponent('a.md')}`,
      `/files?preview=${encodeURIComponent('b.md')}`,
    ]);
    assert.ok(
      segments.some((s) => s.type === 'text' && s.value.includes(' or ')),
    );
  });

  it('links multiple paths and strips trailing parens', () => {
    const segments = splitLinkifiedHostPaths(
      '(see ~/exchange/outputs/a.zip and /home/user/brain/b.md)',
    );
    assert.equal(segments.filter((s) => s.type === 'link').length, 2);
    assert.equal(segments[segments.length - 1].value, ')');
  });

  it('leaves unmappable host paths as plain text', () => {
    const segments = splitLinkifiedHostPaths(
      'cached at /home/user/.hermes/cache/scratch/x.html for later',
    );
    assert.deepEqual(segments, [
      {
        type: 'text',
        value: 'cached at /home/user/.hermes/cache/scratch/x.html for later',
      },
    ]);
  });

  it('returns empty for empty input', () => {
    assert.deepEqual(splitLinkifiedHostPaths(''), []);
    assert.deepEqual(splitLinkifiedHostPaths('no paths here'), [
      { type: 'text', value: 'no paths here' },
    ]);
  });
});

describe('vaultViewerHref', () => {
  it('rewrites percent-encoded root-relative vault paths to the files preview drawer', () => {
    assert.equal(
      vaultViewerHref(
        '/resources/Lakeside%20Student%20Project%20and%20Resource%20Platform%20-%20Leadership%20Pitch.md',
      ),
      `/files?preview=${encodeURIComponent(
        'resources/Lakeside Student Project and Resource Platform - Leadership Pitch.md',
      )}`,
    );
  });

  it('rewrites already-decoded and bare-relative .md paths', () => {
    assert.equal(
      vaultViewerHref('/projects/Foo Bar.md'),
      `/files?preview=${encodeURIComponent('projects/Foo Bar.md')}`,
    );
    assert.equal(
      vaultViewerHref('Foo.md'),
      `/files?preview=${encodeURIComponent('Foo.md')}`,
    );
    assert.equal(
      vaultViewerHref('./notes/Foo.md'),
      `/files?preview=${encodeURIComponent('notes/Foo.md')}`,
    );
  });

  it('drops query and hash fragments from rewritten paths', () => {
    assert.equal(
      vaultViewerHref('/resources/Foo.md#section'),
      `/files?preview=${encodeURIComponent('resources/Foo.md')}`,
    );
  });

  it('downloads non-markdown vault file links and maps host-absolute links', () => {
    assert.equal(
      vaultViewerHref('/resources/file.pdf'),
      `/api/vault/download?path=${encodeURIComponent('resources/file.pdf')}`,
    );
    assert.equal(
      vaultViewerHref('/home/user/brain/notes/Foo.md'),
      `/files?preview=${encodeURIComponent('notes/Foo.md')}`,
    );
    assert.equal(
      vaultViewerHref('/home/user/.hermes/cache/x.html'),
      '/home/user/.hermes/cache/x.html',
    );
  });

  it('rewrites file:// markdown link destinations', () => {
    assert.equal(
      vaultViewerHref(
        'file:///home/user/brain/resources/teaching/Ontologies for AI - Student Brief.pdf',
      ),
      `/api/vault/download?path=${encodeURIComponent(
        'resources/teaching/Ontologies for AI - Student Brief.pdf',
      )}`,
    );
    assert.equal(
      vaultViewerHref('file:///home/user/brain/sources/Brief.md'),
      `/files?preview=${encodeURIComponent('sources/Brief.md')}`,
    );
    assert.equal(
      vaultViewerHref('file:///etc/hostname'),
      'file:///etc/hostname',
    );
  });

  it('leaves external URLs, protocol-relative URLs, and anchors alone', () => {
    assert.equal(
      vaultViewerHref('https://example.com/a.md'),
      'https://example.com/a.md',
    );
    assert.equal(
      vaultViewerHref('http://example.com/x'),
      'http://example.com/x',
    );
    assert.equal(
      vaultViewerHref('//cdn.example.com/a.md'),
      '//cdn.example.com/a.md',
    );
    assert.equal(vaultViewerHref('#section'), '#section');
    assert.equal(vaultViewerHref('mailto:a@b.md'), 'mailto:a@b.md');
  });

  it('leaves dashboard-owned routes alone', () => {
    assert.equal(
      vaultViewerHref('/api/vault/download?path=Foo.md'),
      '/api/vault/download?path=Foo.md',
    );
    assert.equal(
      vaultViewerHref('/hermes/api/files/download?path=%2Ftmp%2Fa.md'),
      '/hermes/api/files/download?path=%2Ftmp%2Fa.md',
    );
    assert.equal(vaultViewerHref('/_next/static/x'), '/_next/static/x');
  });

  it('leaves non-markdown relative paths alone', () => {
    assert.equal(vaultViewerHref('/projects'), '/projects');
    assert.equal(vaultViewerHref('/chat'), '/chat');
    assert.equal(
      vaultViewerHref('/vault?path=resources/Foo.md'),
      '/vault?path=resources/Foo.md',
    );
  });

  it('passes through empty, missing, and degenerate destinations', () => {
    assert.equal(vaultViewerHref(undefined), undefined);
    assert.equal(vaultViewerHref(''), '');
    assert.equal(vaultViewerHref('/.md'), '/.md');
  });
});

describe('host path env overrides', () => {
  const ORIGINAL = { ...process.env };

  function withEnv(vars, fn) {
    process.env.NEXT_PUBLIC_HOST_HOME = vars.home ?? '';
    process.env.NEXT_PUBLIC_HOST_BRAIN_DIR = vars.brain ?? '';
    process.env.NEXT_PUBLIC_HOST_EXCHANGE_DIR = vars.exchange ?? '';
    try {
      fn();
    } finally {
      for (const key of [
        'NEXT_PUBLIC_HOST_HOME',
        'NEXT_PUBLIC_HOST_BRAIN_DIR',
        'NEXT_PUBLIC_HOST_EXCHANGE_DIR',
      ]) {
        if (ORIGINAL[key] === undefined) delete process.env[key];
        else process.env[key] = ORIGINAL[key];
      }
    }
  }

  it('maps paths under an alternate host home and dir names', () => {
    withEnv({ home: '/home/alice', brain: 'notes', exchange: 'drop' }, () => {
      assert.equal(
        resolveHostPathHref('/home/alice/notes/projects/X.md'),
        `/files?preview=${encodeURIComponent('projects/X.md')}`,
      );
      assert.equal(
        resolveHostPathHref('~/drop/inbox/y.pdf'),
        `/api/exchange/download?path=${encodeURIComponent('inbox/y.pdf')}`,
      );
      // Old Alex-style paths no longer map when the env points elsewhere.
      assert.equal(resolveHostPathHref('/home/user/brain/a.md'), null);
      // Bare-path tokenizer follows the same roots.
      const segments = splitLinkifiedHostPaths(
        'see /home/alice/notes/projects/X.md here',
      );
      assert.equal(segments.filter((s) => s.type === 'link').length, 1);
    });
  });

  it('keeps defaults when the env vars are unset', () => {
    withEnv({}, () => {
      assert.equal(
        resolveHostPathHref('/home/user/brain/a.md'),
        '/files?preview=a.md',
      );
    });
  });
});
