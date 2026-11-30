import config from '@/lib/config';
import { LAB_MODE } from '@/lib/labMode';
import { configurationRequestError } from '@/lib/settings/requestGuard';
import { relocateExchange } from '@/lib/files/relocate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function PATCH(request) {
  const origin = request.headers.get('origin');
  const fetchSite = request.headers.get('sec-fetch-site');
  const protocol = request.headers.get('x-forwarded-proto') || new URL(request.url).protocol.slice(0, -1);
  let sameProtocol = false;
  try { sameProtocol = ['http', 'https'].includes(protocol) && new URL(origin).protocol === `${protocol}:`; } catch { /* rejected below */ }
  // TLS may terminate before Caddy; browser Fetch Metadata reflects the
  // external origin, while the connection to Next is HTTP. Always check
  // the Origin host, and require a matching scheme when metadata is absent.
  const browserOriginMatches = fetchSite ? fetchSite === 'same-origin' : sameProtocol;
  if (LAB_MODE || configurationRequestError(request) || !origin || !browserOriginMatches) {
    return Response.json({ error: 'Forbidden request' }, { status: 403 });
  }
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: 'Invalid request' }, { status: 400 }); }
  try {
    const path = await relocateExchange(config.exchangePath, body);
    return Response.json({ ok: true, path });
  } catch (error) {
    return Response.json({ error: error.status ? error.message : 'Invalid source or destination' }, { status: error.status || 400 });
  }
}
