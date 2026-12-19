/**
 * Attachment preparation for Hermes chat.
 *
 * Images are attached through the Hermes gateway RPC (`image.attach_bytes`)
 * via an injected `attachImage` collaborator; documents are extracted to text
 * by WorkDash (`/api/hermes/attachments/extract`) and inlined into the
 * prompt body as fenced code blocks.
 */

export const ATTACH_ACCEPT =
  'image/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.rtf,.txt,.md,.markdown,.log,.csv,.tsv,.json,.xml,.yaml,.yml,.html,.htm';
export const MAX_ATTACH_BYTES = 50 * 1024 * 1024;
export const MAX_ATTACH_COUNT = 5;


export const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;
const PASTE_IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const pastedImages = new WeakSet();
export function isPastedImage(file) { return pastedImages.has(file); }
export function extractPastedImages(clipboard) {
  const items = Array.from(clipboard?.items || []).filter(item => item.kind === 'file' && String(item.type).toLowerCase().startsWith('image/'));
  const candidates = items.length ? items.map(item => { try { return item.getAsFile(); } catch { return null; } }) : Array.from(clipboard?.files || []).filter(file => String(file.type).toLowerCase().startsWith('image/'));
  const files = [], errors = [];
  for (const file of candidates) {
    if (!file) { errors.push('Could not read pasted image.'); continue; }
    const ext = PASTE_IMAGE_TYPES[String(file.type).toLowerCase()];
    if (!ext || !file.size || file.size > MAX_PASTED_IMAGE_BYTES) { errors.push('Pasted images must be nonempty PNG, JPEG or WebP files up to 10 MiB.'); continue; }
    const named = new File([file], file.name || `screenshot.${ext}`, { type: file.type, lastModified: file.lastModified });
    pastedImages.add(named); files.push(named);
  }
  return { files, errors, recognized: candidates.length > 0 };
}

const ATTACHMENT_EXTENSIONS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.odt',
  '.ods',
  '.odp',
  '.rtf',
  '.txt',
  '.md',
  '.markdown',
  '.log',
  '.csv',
  '.tsv',
  '.json',
  '.xml',
  '.yaml',
  '.yml',
  '.html',
  '.htm',
]);

function attachmentExtension(file) {
  const name = String(file?.name || '');
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

/**
 * Server-supported attachment check shared by the file picker and drops.
 * Text MIME types are accepted even without a matching extension; binary
 * documents are accepted by extension (the extraction route is extension-keyed).
 * @param {File} file
 */
export function isAllowedAttachment(file) {
  const mime = String(file?.type || '').toLowerCase();
  return (
    mime.startsWith('image/') ||
    mime.startsWith('text/') ||
    ATTACHMENT_EXTENSIONS.has(attachmentExtension(file))
  );
}

function fileLabel(file) {
  return String(file?.name || '').trim() || 'file';
}

/**
 * Validate and merge staged attachments. Files are accepted in input order up
 * to the remaining capacity; rejected files are described by category instead
 * of being silently truncated.
 * @param {File[]} current
 * @param {File[]} incoming
 * @param {{ maxBytes?: number, maxCount?: number }} [options]
 * @returns {{ files: File[], errors: string[] }}
 */
export function stageAttachments(
  current = [],
  incoming = [],
  { maxBytes = MAX_ATTACH_BYTES, maxCount = MAX_ATTACH_COUNT } = {},
) {
  const files = current.slice();
  const oversized = [];
  const unsupported = [];
  const overLimit = [];
  let capacity = Math.max(0, maxCount - files.length);

  for (const file of incoming) {
    if (!isAllowedAttachment(file)) {
      unsupported.push(fileLabel(file));
      continue;
    }
    if (Number(file.size) > maxBytes) {
      oversized.push(fileLabel(file));
      continue;
    }
    if (capacity > 0) {
      files.push(file);
      capacity -= 1;
    } else {
      overLimit.push(fileLabel(file));
    }
  }

  const errors = [];
  const maxMb = Math.floor(maxBytes / (1024 * 1024));
  if (oversized.length > 0) {
    errors.push(`Too large (max ${maxMb} MB): ${oversized.join(', ')}`);
  }
  if (unsupported.length > 0) {
    errors.push(`Unsupported file type: ${unsupported.join(', ')}`);
  }
  if (overLimit.length > 0) {
    errors.push(
      `Attachment limit reached (max ${maxCount}): ${overLimit.join(', ')}`,
    );
  }

  return { files, errors };
}

/**
 * Collect files from a drop event. Directory entries are reported separately
 * (not descended into); `webkitGetAsEntry` must be read synchronously, before
 * any await, because DataTransfer items detach after the event handler yields.
 * @param {DataTransfer} [dataTransfer]
 * @returns {Promise<{ files: File[], directories: string[], unreadable: string[] }>}
 */
export async function readDroppedFiles(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []);
  const roots = [];
  for (const item of items) {
    const entry = item.webkitGetAsEntry?.();
    if (entry) roots.push(entry);
  }

  if (roots.length === 0) {
    return {
      files: Array.from(dataTransfer?.files || []),
      directories: [],
      unreadable: [],
    };
  }

  const results = await Promise.all(
    roots.map(
      (entry) =>
        new Promise((resolve) => {
          if (entry.isDirectory) {
            resolve({ directory: entry.name });
          } else if (entry.isFile) {
            entry.file(
              (file) => resolve({ file }),
              () => resolve({ unreadable: entry.name || 'file' }),
            );
          } else {
            resolve({ unreadable: entry.name || 'item' });
          }
        }),
    ),
  );

  const files = [];
  const directories = [];
  const unreadable = [];
  for (const result of results) {
    if (result.file) files.push(result.file);
    else if (result.directory) directories.push(result.directory);
    else if (result.unreadable) unreadable.push(result.unreadable);
  }
  return { files, directories, unreadable };
}

export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

export async function extractDocumentText(file) {
  const form = new FormData();
  form.append('file', file, file.name || 'attachment');
  const response = await fetch('/api/hermes/attachments/extract', {
    method: 'POST',
    body: form,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      payload.error || `Text extraction failed (${response.status})`,
    );
  }
  return payload;
}

function isImageFile(file) {
  return String(file.type || '').startsWith('image/');
}

export function splitAttachments(attachments = []) {
  return {
    images: attachments.filter(isImageFile),
    documents: attachments.filter((file) => !isImageFile(file)),
  };
}

/**
 * Attach images via `attachImage` and extract document text for prompt
 * inlining. Per-file failures are collected instead of thrown so one bad
 * attachment does not abort the others; the caller decides whether the
 * accumulated errors should abort the whole send.
 *
 * @param {File[]} files
 * @param {{ attachImage?: (image: { content_base64: string, filename: string }) => Promise<void> }} options
 * @returns {Promise<{ extractedBlocks: string[], attachmentErrors: string[] }>}
 */
export async function prepareAttachments(files, { attachImage, turnBound = false } = {}) {
  const { images, documents } = splitAttachments(files);
  const extractedBlocks = [];
  const attachmentErrors = [];
  const imagePayloads = [];
  if (turnBound && (images.length > MAX_ATTACH_COUNT || images.reduce((n, f) => n + f.size, 0) > MAX_PASTED_IMAGE_BYTES || images.some(f => !PASTE_IMAGE_TYPES[String(f.type).toLowerCase()] || !f.size))) {
    return { extractedBlocks, imagePayloads, attachmentErrors: ['Images must be nonempty PNG, JPEG or WebP files, up to 10 MiB total.'] };
  }

  for (const file of images) {
    try {
      const content_base64 = await fileToBase64(file);
      const image = { content_base64, filename: file.name || 'image.png' };
      if (turnBound) imagePayloads.push(image);
      else await attachImage(image);
    } catch (error) {
      attachmentErrors.push(
        `${file.name || 'image'}: ${error?.message || String(error)}`,
      );
    }
  }

  for (const file of documents) {
    try {
      const result = await extractDocumentText(file);
      extractedBlocks.push(
        `\n\n[Attached file: ${result.filename || file.name}${result.truncated ? ' — truncated' : ''}]\n\`\`\`\n${result.text}\n\`\`\``,
      );
    } catch (error) {
      attachmentErrors.push(
        `${file.name || 'file'}: ${error?.message || String(error)}`,
      );
    }
  }

  return turnBound ? { extractedBlocks, imagePayloads, attachmentErrors } : { extractedBlocks, attachmentErrors };
}
