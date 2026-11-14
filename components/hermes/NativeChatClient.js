'use client';

import { useEffect, useRef, useState } from 'react';
import {
  createNativeLifecycle,
  loadNativeChatModule,
} from '@/lib/hermes/nativeLoader';
import { buildNativeMountOptions } from '@/lib/hermes/nativeMount';

/**
 * Fetches the same-origin Hermes session token from the bootstrap endpoint
 * (/chat uses the identical credential) and seeds it into the shell's
 * webapp-session grant — the hosted mount cannot complete the gated-cookie
 * sign-in flow, so without this the gateway answers 401 at startup.
 */
async function fetchSessionToken() {
  const response = await fetch('/api/hermes/bootstrap', { cache: 'no-store' });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload?.configured || !payload?.token) {
    throw new Error(payload?.error || `Bootstrap HTTP ${response.status}`);
  }
  return payload.token;
}

export default function NativeChatClient({
  initialSession,
  tiers = [],
  labMode = false,
}) {
  const tiersKey = JSON.stringify(tiers ?? []);
  const hostRef = useRef(null);
  const lifecycleRef = useRef(null);
  const handleRef = useRef(null);
  const [status, setStatus] = useState({ state: 'loading' });

  useEffect(() => {
    let active = true;
    lifecycleRef.current ??= createNativeLifecycle(loadNativeChatModule);
    (async () => {
      try {
        const sessionToken = await fetchSessionToken();
        if (!active) return;
        const handle = lifecycleRef.current.attach(
          hostRef.current,
          buildNativeMountOptions({
            tiers: JSON.parse(tiersKey),
            initialSession,
            labMode,
            sessionToken,
          }),
          (state, error) => {
            if (active) setStatus({ state, message: error?.message });
          },
        );
        handleRef.current = handle;
        await handle.ready;
      } catch (error) {
        if (active) setStatus({ state: 'error', message: error?.message });
      }
    })();
    return () => {
      active = false;
      handleRef.current?.detach();
      handleRef.current = null;
    };
  }, [initialSession, tiersKey, labMode]);

  return (
    <section
      className="flex flex-1 min-h-0 flex-col overflow-hidden"
      aria-label="Native Hermes chat"
    >
      {status.state === 'loading' && (
        <p role="status" className="p-4">
          Loading native Hermes renderer…
        </p>
      )}
      {status.state === 'error' && (
        <div role="alert" className="p-4">
          <p>Native chat unavailable: {status.message}</p>
          <p>
            The native renderer must be published at
            /hermes/native-chat-assets/. Legacy chat is unchanged.
          </p>
        </div>
      )}
      <div
        ref={hostRef}
        className="flex-1 min-h-0 overflow-hidden"
        data-native-chat-host
      />
    </section>
  );
}
