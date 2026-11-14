import { NextResponse } from 'next/server';
import { LAB_MODE, labRequestAllowed } from './lib/labMode.js';

export function proxy(request) {
  if (LAB_MODE && !labRequestAllowed(request.nextUrl.pathname, request.method)) {
    return NextResponse.json(
      { error: 'Disabled in WorkDash Lab', code: 'LAB_DISABLED' },
      { status: 403, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  return NextResponse.next();
}

// All requests, including rewrite sources and SSR navigation. No client bypass.
export const config = { matcher: '/:path*' };
