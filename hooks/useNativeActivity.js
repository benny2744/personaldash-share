'use client';

import { useEffect, useRef, useState } from 'react';
import { createNativeActivityController } from '@/lib/hermes/nativeActivity';

const EMPTY = {};
export function useNativeActivity(runtime, connectionState, binding) {
  const bindingRef = useRef(binding);
  bindingRef.current = binding;
  const [snapshot, setSnapshot] = useState(null);
  const scope = useRef(null);
  if (scope.current?.runtime !== runtime) scope.current = { runtime };
  const owner = scope.current;
  useEffect(() => {
    const controller = createNativeActivityController({ runtime,
      binding: () => bindingRef.current,
      visible: () => document.visibilityState === 'visible',
      publish: (rows) => setSnapshot({ owner, rows }),
    });
    const offState = runtime.onConnectionState(controller.connection);
    const offEvent = runtime.onEvent(controller.event);
    const refresh = () => controller.refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      offState(); offEvent(); controller.dispose();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [runtime, owner]);
  return connectionState === 'open' && runtime.connectionState === 'open' && snapshot?.owner === owner ? snapshot.rows : EMPTY;
}
