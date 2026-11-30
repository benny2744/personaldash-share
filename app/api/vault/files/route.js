import { NextResponse } from 'next/server';
import { listDirectory, webVaultPath } from '@/lib/vault';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const path = searchParams.get('path') || '';

  let relative;
  try {
    relative = await webVaultPath(path);
  } catch {
    return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
  }
  try {
    const files = await listDirectory(relative);
    return NextResponse.json(files);
  } catch (error) {
    console.error('Error listing vault directory:', error);
    return NextResponse.json({ error: 'Failed to list directory' }, { status: 500 });
  }
}
