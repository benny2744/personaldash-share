import { NextResponse } from 'next/server';
import { readNote, webVaultPath, fileExists, hashContent } from '@/lib/vault';
import { saveEditorNote } from '@/lib/syncWorker';
import prisma from '@/lib/db';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const input = searchParams.get('path');
  let path;

  if (!input) {
    return NextResponse.json({ error: 'Missing path parameter' }, { status: 400 });
  }

  try {
    path = await webVaultPath(input);
  } catch {
    return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
  }

  try {
    const exists = await fileExists(path);
    if (!exists) {
      return NextResponse.json({ error: 'File not found' }, { status: 404 });
    }

    const content = await readNote(path);

    // Attempt to enrich with database sync state if applicable
    let syncState = null;
    try {
      const noteRecord = await prisma.note.findUnique({
        where: { filepath: path },
        include: { syncState: true }
      });
      if (noteRecord && noteRecord.syncState) {
        syncState = noteRecord.syncState;
      }
    } catch {
      // Just ignore db errors for simple note reading
    }

    // Full-file revision for revalidation and conditional replacement.
    return NextResponse.json({ content, syncState, contentHash: hashContent(content) });
  } catch (error) {
    console.error(`Error reading vault note ${path}:`, error);
    return NextResponse.json({ error: 'Failed to read note' }, { status: 500 });
  }
}

export async function PUT(request) {
  const { searchParams } = new URL(request.url);
  const input = searchParams.get('path');
  let path;

  if (!input) {
    return NextResponse.json({ error: 'Missing path parameter' }, { status: 400 });
  }

  try {
    path = await webVaultPath(input, { writable: true });
  } catch {
    return NextResponse.json({ error: 'This vault path is protected from web UI writes' }, { status: 403 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const bodyEdit = typeof body?.markdown === 'string' && typeof body?.baseBody === 'string';
  if (!bodyEdit && typeof body?.content !== 'string') {
    return NextResponse.json({ error: 'Missing note content' }, { status: 400 });
  }

  try {
    const saved = await saveEditorNote(path, bodyEdit
      ? { markdown: body.markdown, baseBody: body.baseBody }
      : { content: body.content, baseHash: body.baseHash || request.headers.get('if-match')?.replace(/^"|"$/g, '') });
    if (saved.preconditionRequired) {
      return NextResponse.json({ error: 'Supply the contentHash from GET as baseHash to replace an existing note.' }, { status: 428 });
    }
    if (saved.conflict) {
      return NextResponse.json({ error: 'The note changed on disk. Copy your draft before reloading.' }, { status: 409 });
    }
    // The watcher must index the new content before marking its hash clean.
    return NextResponse.json({ success: true, ...saved });
  } catch (error) {
    if (['EEXIST', 'ESTALE'].includes(error.code)) return NextResponse.json({ error: 'Note changed while saving' }, { status: 409 });
    if (error.code === 'ENOENT') return NextResponse.json({ error: 'Note no longer exists' }, { status: 404 });
    console.error('Error saving vault note:', error);
    return NextResponse.json({ error: 'Failed to write note' }, { status: 500 });
  }
}
