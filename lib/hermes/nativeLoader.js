const ASSET_PREFIX = '/hermes/native-chat-assets/';

export function nativeAssetUrl(value, origin) {
  if (typeof value !== 'string' || !value || /[\\\x00-\x20\x7f%?#]/.test(value))
    throw new Error('Invalid native asset URL');
  const url = new URL(value, `${origin}${ASSET_PREFIX}`);
  if (
    url.origin !== origin ||
    !url.pathname.startsWith(ASSET_PREFIX) ||
    url.pathname === ASSET_PREFIX ||
    url.username ||
    url.password
  ) {
    throw new Error(
      'Native assets must stay inside /native-chat-assets/ on this origin',
    );
  }
  return url.href;
}

export function createNativeModuleLoader({
  fetchManifest,
  importModule,
  origin,
}) {
  let pending;
  return () => {
    pending ??= (async () => {
      const response = await fetchManifest(`${ASSET_PREFIX}manifest.json`, {
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error',
      });
      if (!response.ok)
        throw new Error(`Native manifest HTTP ${response.status}`);
      const manifest = await response.json();
      if (
        !manifest ||
        (manifest.css !== undefined && !Array.isArray(manifest.css))
      )
        throw new Error('Invalid native manifest');
      if (
        manifest.version !== undefined &&
        (typeof manifest.version !== 'string' ||
          !/^[a-zA-Z0-9._-]{1,80}$/.test(manifest.version))
      )
        throw new Error('Invalid native manifest version');
      const withVersion = (value) => {
        const url = new URL(nativeAssetUrl(value, origin));
        // The version is a public content hash, never a credential. It changes
        // the cache key for the stable entry/CSS after every published build.
        if (manifest.version) url.searchParams.set('v', manifest.version);
        return url.href;
      };
      const entry = withVersion(manifest.entry);
      const styleUrls = (manifest.css ?? []).map(withVersion);
      const nativeModule = await importModule(entry);
      if (typeof nativeModule.mountHermesChat !== 'function')
        throw new Error('Native module does not export mountHermesChat');
      return { mount: nativeModule.mountHermesChat, styleUrls };
    })();
    return pending;
  };
}

// One queue per host component. StrictMode/remount cannot overlap async roots.
export function createNativeLifecycle(load) {
  let queue = Promise.resolve();
  return {
    attach(container, options, onState = () => {}) {
      let cancelled = false;
      let dispose;
      const ready = queue.then(async () => {
        try {
          if (cancelled) return;
          const { mount, styleUrls } = await load();
          if (cancelled) return;
          const result = await mount(container, { ...options, styleUrls });
          if (typeof result !== 'function')
            throw new Error('Native mount must return a disposer');
          dispose = result;
          if (!cancelled) onState('ready');
        } catch (error) {
          if (!cancelled) onState('error', error);
        }
      });
      const detach = () => {
        if (cancelled) return;
        cancelled = true;
        // Synchronous cleanup for a resolved mount; async cleanup is queued.
        const cleanup = async () => {
          if (dispose) {
            const fn = dispose;
            dispose = undefined;
            await fn();
          }
          container.replaceChildren();
        };
        queue = ready.then(cleanup);
        // Keep the queue usable while exposing cleanup failure to the caller.
        queue = queue.catch((error) => onState('cleanup-error', error));
      };
      return { ready, detach };
    },
  };
}

let browserLoader;
export function loadNativeChatModule() {
  browserLoader ??= createNativeModuleLoader({
    origin: window.location.origin,
    fetchManifest: (...args) => fetch(...args),
    importModule: (url) => import(/* webpackIgnore: true */ url),
  });
  return browserLoader();
}
