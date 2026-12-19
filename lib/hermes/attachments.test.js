import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  fileToBase64,
  isAllowedAttachment,
  MAX_ATTACH_BYTES,
  MAX_ATTACH_COUNT,
  prepareAttachments,
  readDroppedFiles,
  splitAttachments,
  stageAttachments,
} from './attachments.js';

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_FILE_READER = globalThis.FileReader;

function makeFile(name, type, content = 'x') {
  // Real File instances: FormData.append requires a Blob-backed object.
  return new File([content], name, { type });
}

describe('splitAttachments', () => {
  it('splits images from documents by MIME type', () => {
    const files = [
      makeFile('a.png', 'image/png'),
      makeFile('b.pdf', 'application/pdf'),
      makeFile('c.jpg', 'image/jpeg'),
      makeFile('d.txt', 'text/plain'),
    ];
    const { images, documents } = splitAttachments(files);
    assert.deepEqual(images.map((f) => f.name), ['a.png', 'c.jpg']);
    assert.deepEqual(documents.map((f) => f.name), ['b.pdf', 'd.txt']);
  });

  it('treats unknown MIME types as documents', () => {
    const { images, documents } = splitAttachments([makeFile('x', '')]);
    assert.equal(images.length, 0);
    assert.equal(documents.length, 1);
  });
});

describe('isAllowedAttachment', () => {
  it('accepts images, text MIME types, and supported document extensions', () => {
    assert.equal(isAllowedAttachment(makeFile('shot.png', 'image/png')), true);
    assert.equal(isAllowedAttachment(makeFile('README', 'text/plain')), true);
    assert.equal(isAllowedAttachment(makeFile('notes.md', '')), true);
    assert.equal(isAllowedAttachment(makeFile('report.pdf', '')), true);
    assert.equal(isAllowedAttachment(makeFile('page.htm', '')), true);
  });

  it('rejects unsupported binaries without an allow-listed extension', () => {
    assert.equal(isAllowedAttachment(makeFile('app.exe', '')), false);
    assert.equal(isAllowedAttachment(makeFile('archive.tar', '')), false);
  });
});

describe('stageAttachments', () => {
  function looseFile(name, type, size = 10) {
    return { name, type, size };
  }

  it('merges valid files while reporting oversized and unsupported ones', () => {
    const result = stageAttachments(
      [],
      [
        looseFile('ok.txt', 'text/plain'),
        looseFile('big.pdf', 'application/pdf', MAX_ATTACH_BYTES + 1),
        looseFile('app.exe', ''),
      ],
    );
    assert.deepEqual(
      result.files.map((file) => file.name),
      ['ok.txt'],
    );
    assert.deepEqual(result.errors, [
      'Too large (max 50 MB): big.pdf',
      'Unsupported file type: app.exe',
    ]);
  });

  it('accepts only the remaining capacity and names the files over the limit', () => {
    const current = Array.from({ length: MAX_ATTACH_COUNT - 1 }, (_, index) =>
      looseFile(`current-${index}.txt`, 'text/plain'),
    );
    const result = stageAttachments(current, [
      looseFile('fits.txt', 'text/plain'),
      looseFile('extra.txt', 'text/plain'),
    ]);
    assert.equal(result.files.length, MAX_ATTACH_COUNT);
    assert.equal(result.files.at(-1).name, 'fits.txt');
    assert.deepEqual(result.errors, [
      `Attachment limit reached (max ${MAX_ATTACH_COUNT}): extra.txt`,
    ]);
  });

  it('accepts an empty merge without resetting existing files', () => {
    const current = [looseFile('kept.txt', 'text/plain')];
    const result = stageAttachments(current, []);
    assert.deepEqual(result.files, current);
    assert.deepEqual(result.errors, []);
  });
});

describe('readDroppedFiles', () => {
  function fileEntry(file) {
    return {
      name: file.name,
      isFile: true,
      file: (success) => success(file),
    };
  }

  function directoryEntry(name) {
    return { name, isDirectory: true };
  }

  function dataTransferWithEntries(entries, files = []) {
    return {
      items: entries.map((entry) => ({ webkitGetAsEntry: () => entry })),
      files,
    };
  }

  it('collects file entries and reports directories without descending', async () => {
    const dropped = await readDroppedFiles(
      dataTransferWithEntries([
        fileEntry(makeFile('note.txt', 'text/plain')),
        directoryEntry('photos'),
      ]),
    );
    assert.deepEqual(
      dropped.files.map((file) => file.name),
      ['note.txt'],
    );
    assert.deepEqual(dropped.directories, ['photos']);
    assert.deepEqual(dropped.unreadable, []);
  });

  it('reports entries that fail to produce a File', async () => {
    const failing = {
      name: 'locked.txt',
      isFile: true,
      file: (_success, failure) => failure(new Error('denied')),
    };
    const dropped = await readDroppedFiles(dataTransferWithEntries([failing]));
    assert.deepEqual(dropped.files, []);
    assert.deepEqual(dropped.directories, []);
    assert.deepEqual(dropped.unreadable, ['locked.txt']);
  });

  it('falls back to the File list when entry access is unavailable', async () => {
    const expected = [makeFile('picked.png', 'image/png')];
    const dropped = await readDroppedFiles({
      items: [{ webkitGetAsEntry: undefined }],
      files: expected,
    });
    assert.deepEqual(dropped.files, expected);
    assert.deepEqual(dropped.directories, []);
    assert.deepEqual(dropped.unreadable, []);
  });
});

describe('fileToBase64', () => {
  afterEach(() => {
    globalThis.FileReader = ORIGINAL_FILE_READER;
  });

  it('strips the data URL prefix', async () => {
    globalThis.FileReader = class {
      readAsDataURL() {
        this.result = 'data:image/png;base64,QUJD';
        this.onload();
      }
    };
    const base64 = await fileToBase64(makeFile('a.png', 'image/png'));
    assert.equal(base64, 'QUJD');
  });

  it('rejects when the reader errors', async () => {
    globalThis.FileReader = class {
      readAsDataURL() {
        this.onerror();
      }
    };
    await assert.rejects(() => fileToBase64(makeFile('a.png', 'image/png')));
  });
});

describe('prepareAttachments', () => {
  beforeEach(() => {
    globalThis.FileReader = class {
      readAsDataURL() {
        this.result = 'data:image/png;base64,QUJD';
        this.onload();
      }
    };
  });

  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    globalThis.FileReader = ORIGINAL_FILE_READER;
  });

  it('attaches images through the injected collaborator with RPC-shaped payloads', async () => {
    const attached = [];
    globalThis.fetch = async () => {
      throw new Error('extract endpoint must not be called for images');
    };
    const { extractedBlocks, attachmentErrors } = await prepareAttachments(
      [makeFile('shot.png', 'image/png', 'abc')],
      {
        attachImage: async (image) => {
          attached.push(image);
        },
      },
    );
    assert.deepEqual(attached, [
      { content_base64: 'QUJD', filename: 'shot.png' },
    ]);
    assert.deepEqual(extractedBlocks, []);
    assert.deepEqual(attachmentErrors, []);
  });

  it('extracts documents and formats fenced prompt blocks', async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        filename: 'notes.pdf',
        text: 'hello world',
        truncated: true,
      }),
    });
    const { extractedBlocks, attachmentErrors } = await prepareAttachments(
      [makeFile('notes.pdf', 'application/pdf')],
      { attachImage: async () => {} },
    );
    assert.equal(extractedBlocks.length, 1);
    assert.match(extractedBlocks[0], /\[Attached file: notes\.pdf — truncated\]/);
    assert.match(extractedBlocks[0], /```\nhello world\n```/);
    assert.deepEqual(attachmentErrors, []);
  });

  it('collects per-file failures without aborting the other files', async () => {
    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: 'extraction exploded' }),
    });
    const { extractedBlocks, attachmentErrors } = await prepareAttachments(
      [
        makeFile('bad.png', 'image/png'),
        makeFile('bad.pdf', 'application/pdf'),
      ],
      {
        attachImage: async () => {
          throw new Error('rpc down');
        },
      },
    );
    assert.deepEqual(extractedBlocks, []);
    assert.equal(attachmentErrors.length, 2);
    assert.match(attachmentErrors[0], /^bad\.png: rpc down$/);
    assert.match(attachmentErrors[1], /^bad\.pdf: extraction exploded$/);
  });

  it('keeps the plain-file error label when extraction returns no error field', async () => {
    globalThis.fetch = async () => ({
      ok: false,
      status: 413,
      json: async () => ({}),
    });
    const { attachmentErrors } = await prepareAttachments(
      [makeFile('big.pdf', 'application/pdf')],
      {},
    );
    assert.match(attachmentErrors[0], /^big\.pdf: Text extraction failed \(413\)$/);
  });
});

describe('pasted screenshot isolation', () => {
  it('marks valid pasted images and rejects unsupported or unreadable clipboard items', async () => {
    const { extractPastedImages, isPastedImage } = await import('./attachments.js');
    const image = makeFile('', 'image/png');
    const result = extractPastedImages({ items: [{ kind: 'file', type: 'image/png', getAsFile: () => image }] });
    assert.equal(result.recognized, true);
    assert.equal(isPastedImage(result.files[0]), true);
    assert.equal(isPastedImage(makeFile('picker.png', 'image/png')), false);
    const bad = extractPastedImages({ items: [{ kind: 'file', type: 'image/gif', getAsFile: () => makeFile('bad.gif', 'image/gif') }, { kind: 'file', type: 'image/png', getAsFile: () => null }] });
    assert.equal(bad.errors.length, 2);
    assert.equal(bad.files.length, 0);
  });
  it('encodes mixed pasted and picked images without staging either', async () => {
    const saved = globalThis.FileReader;
    globalThis.FileReader = class { readAsDataURL() { this.result = 'data:image/png;base64,eA=='; this.onload(); } };
    try {
      let stages = 0;
      const result = await prepareAttachments([makeFile('paste.png', 'image/png'), makeFile('picker.png', 'image/png')], { turnBound: true, attachImage: () => { stages++; } });
      assert.equal(stages, 0);
      assert.equal(result.imagePayloads.length, 2);
      assert.deepEqual(result.attachmentErrors, []);
      const invalid = await prepareAttachments([makeFile('paste.png', 'image/png'), makeFile('picker.gif', 'image/gif')], { turnBound: true, attachImage: () => { stages++; } });
      assert.equal(invalid.attachmentErrors.length, 1);
      assert.equal(stages, 0);
    } finally { globalThis.FileReader = saved; }
  });
});
