import { readTaskStatus } from '@/lib/hermes/taskStatusDb';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export async function GET(request) {
  try {
    const profile = request ? new URL(request.url).searchParams.get('profile') ?? '' : undefined;
    return Response.json(await readTaskStatus(profile), { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json({ status: 'error', coverage: false, tasks: [] }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
