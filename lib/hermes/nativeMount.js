import {
  createNativeFileAdapters,
  nativeFilesConfig,
} from './nativeFileLinks.js';
import { createNativeModelTiers } from './nativeModelTiers.js';

/** Options the chat-native page hands to mountHermesChat. Tiers come from the server. */
export function buildNativeMountOptions({
  tiers = [],
  initialSession,
  labMode = false,
  sessionToken,
} = {}) {
  return {
    // Same gateway the /chat page and Hermes Admin already use: /hermes/* on
    // this origin (Caddy → Hermes Dashboard). Same-origin path, enforced
    // again inside the native shell.
    gatewayBasePath: '/hermes',
    initialSession,
    adapters: createNativeFileAdapters(nativeFilesConfig(labMode)),
    modelTiers: createNativeModelTiers(tiers),
    sessionToken,
  };
}
