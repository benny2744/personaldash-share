'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { reconnectDelayMs } from '@/lib/hermes/reconnect';
import { ensurePersistence } from '@/lib/cache/manager';

/**
 * Gateway connection lifecycle for the Hermes chat workspace.
 *
 * Owns the runtime connect/reconnect policy (backoff in lib/hermes/reconnect),
 * resume-after-disconnect bookkeeping, and mount/unmount cleanup. It does not
 * own chat state: reducer dispatches arrive via the onConnectionState/onEvent
 * callbacks, and reconnect resume runs through the facade's resumeSession
 * (passed by ref, since it changes identity with session logic).
 */
export function useHermesConnection({
  runtime,
  onConnectionState,
  onEvent,
  getSnapshot,
  resumeSessionRef,
  onConnected,
  onInitialConnecting,
}) {
  const [bootstrapFailure, setBootstrapFailure] = useState(null);
  const bootstrapError = bootstrapFailure?.runtime === runtime ? bootstrapFailure.message : null;

  const reconnectTimer = useRef(null);
  const reconnectAttempt = useRef(0);
  const intentionalClose = useRef(false);
  const wasRunningOnDisconnect = useRef(false);
  const reconnectNowRef = useRef(null);
  const reconnectInFlightRef = useRef(false);
  const reconnectPendingRef = useRef(false);
  const ensureConnectedRef = useRef(null);
  const scheduleReconnectRef = useRef(null);
  const onConnectionStateRef = useRef(null);
  const onEventRef = useRef(null);
  const getSnapshotRef = useRef(null);
  const onConnectedRef = useRef(null);
  const lifecycle = useRef(0);
  const initialized = useRef(false);
  const initialRuntime = useRef(runtime);
  const initialConnectingSeen = useRef(false);
  const initialConnectingRef = useRef(onInitialConnecting);
  initialConnectingRef.current = onInitialConnecting;
  const recoveryIntentRef = useRef(null);

  useEffect(() => {
    onConnectionStateRef.current = onConnectionState;
  }, [onConnectionState]);

  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);

  useEffect(() => {
    getSnapshotRef.current = getSnapshot;
  }, [getSnapshot]);

  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);

  // Shared reconnect attempt body: connect, then rebind the stored session.
  // Used by both the backoff timer and the foreground (visibility) kick.
  reconnectNowRef.current = async () => {
    if (reconnectInFlightRef.current) {
      reconnectPendingRef.current = true;
      return;
    }
    const generation = lifecycle.current;
    const startingIntent = recoveryIntentRef.current || getSnapshotRef.current?.();
    reconnectInFlightRef.current = true;
    try {
      await ensureConnectedRef.current?.();
      if (generation !== lifecycle.current) return;
      if (!initialized.current) {
        await onConnectedRef.current?.();
        if (generation !== lifecycle.current) return;
        initialized.current = true;
      } else {
        const current = getSnapshotRef.current?.();
        if (current?.storedSessionId && !current.manualPending &&
            (!startingIntent?.manualPending || startingIntent.storedSessionId === current.storedSessionId) &&
            (startingIntent?.manualGeneration === current.manualGeneration ||
             (current.rebindRequired && startingIntent?.storedSessionId === current.storedSessionId))) {
          await resumeSessionRef.current?.(current.storedSessionId, {
            afterDisconnect: wasRunningOnDisconnect.current,
            reconnect: true,
          });
        }
      }
      if (generation !== lifecycle.current) return;
      if (runtime.connectionState === 'open') {
        recoveryIntentRef.current = null;
        wasRunningOnDisconnect.current = false;
        reconnectAttempt.current = 0;
      }
    } catch (error) {
      if (generation !== lifecycle.current) return;
      reconnectAttempt.current += 1;
      const close = runtime.lastCloseDiagnostic();
      const base = error.message || String(error);
      setBootstrapFailure({ runtime, message: close ? `${base} [${close}]` : base });
      scheduleReconnectRef.current?.();
    } finally {
      if (generation === lifecycle.current) {
        reconnectInFlightRef.current = false;
        const pending = reconnectPendingRef.current;
        reconnectPendingRef.current = false;
        if (pending && !intentionalClose.current &&
            (runtime.connectionState !== 'open' || !initialized.current || reconnectAttempt.current > 0)) {
          scheduleReconnectRef.current?.();
        }
      }
    }
  };

  scheduleReconnectRef.current = () => {
    if (reconnectTimer.current || intentionalClose.current) return;
    const delay = reconnectDelayMs(reconnectAttempt.current);
    reconnectTimer.current = setTimeout(() => {
      reconnectTimer.current = null;
      if (runtime.connectionState !== 'open' || !initialized.current || reconnectAttempt.current > 0) {
        reconnectNowRef.current?.();
      }
    }, delay);
  };

  const ensureConnected = useCallback(async () => {
    const generation = lifecycle.current;
    try {
      await runtime.connect();
      if (generation === lifecycle.current) {
        reconnectAttempt.current = 0;
        setBootstrapFailure(null);
      }
    } catch (error) {
      if (generation === lifecycle.current) {
        const close = runtime.lastCloseDiagnostic();
        const base = error.message || String(error);
        setBootstrapFailure({ runtime, message: close ? `${base} [${close}]` : base });
      }
      throw error;
    }
  }, [runtime]);

  useEffect(() => {
    ensureConnectedRef.current = ensureConnected;
  }, [ensureConnected]);

  useEffect(() => {
    lifecycle.current += 1;
    initialized.current = false;
    recoveryIntentRef.current = null;
    reconnectInFlightRef.current = false;
    reconnectPendingRef.current = false;
    reconnectAttempt.current = 0;
    wasRunningOnDisconnect.current = false;
    intentionalClose.current = false;

    const offState = runtime.onConnectionState((connectionState) => {
      onConnectionStateRef.current?.(connectionState);
      if (connectionState === 'connecting' && runtime === initialRuntime.current && !initialConnectingSeen.current) {
        initialConnectingSeen.current = true;
        initialConnectingRef.current?.();
      }
      if (connectionState === 'open') {
        recoveryIntentRef.current = null;
        reconnectAttempt.current = 0;
        setBootstrapFailure(null);
      }
      if (connectionState === 'closed' || connectionState === 'error') {
        if (!recoveryIntentRef.current) recoveryIntentRef.current = getSnapshotRef.current?.() || null;
        if (getSnapshotRef.current?.()?.running) {
          wasRunningOnDisconnect.current = true;
        }
        if (!intentionalClose.current) {
          scheduleReconnectRef.current?.();
        }
      }
    });
    const offEvent = runtime.onEvent((event) => {
      onEventRef.current?.(event);
    });

    // Best effort and never blocks chat startup.
    ensurePersistence().catch(() => {});
    reconnectNowRef.current?.();

    return () => {
      lifecycle.current += 1;
      intentionalClose.current = true;
      reconnectPendingRef.current = false;
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
      offState();
      offEvent();
      runtime.disconnect();
    };
  }, [runtime]);

  // Foreground kick: browsers throttle timers in background tabs, so a dropped
  // socket can otherwise wait out the whole backoff chain after the user
  // returns. Skip the remaining delay and reconnect immediately.
  useEffect(() => {
    const kick = () => {
      if (document.visibilityState !== 'visible') return;
      if (intentionalClose.current) return;
      if (runtime.connectionState === 'open') return;
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      reconnectAttempt.current = 0;
      reconnectNowRef.current?.();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') kick();
    };
    // A socket that outlived a network change can look open and be dead.
    const onOnline = () => {
      if (intentionalClose.current) return;
      if (runtime.connectionState === 'open') runtime.disconnect();
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      reconnectAttempt.current = 0;
      reconnectNowRef.current?.();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', kick);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', kick);
      window.removeEventListener('online', onOnline);
    };
  }, [runtime]);

  return { bootstrapError, ensureConnected };
}
