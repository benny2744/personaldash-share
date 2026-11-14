import { normalizeModelOptions } from './modelOptions.js';
import { buildTierCatalog } from './tierModels.js';

const TIER_PREFIX = 'tier:';

/**
 * Browser adapter passed into the native Hermes shell. It only reshapes the
 * catalog: the shell still owns config.set, confirms, and the pick ledger.
 * @param {Array<{ tier?: string, model?: string }>} tiers
 */
export function createNativeModelTiers(tiers = []) {
  let rows = [];

  return {
    decorateModelOptions(payload) {
      const catalog = buildTierCatalog(tiers, normalizeModelOptions(payload));
      const group = catalog.groups?.find((item) => item.slug === 'tier');
      rows = group?.models || [];
      if (!rows.length) return payload;
      const tier_labels = {};
      const models = rows.map((row) => {
        const id = `${TIER_PREFIX}${row.tier}`;
        tier_labels[id] = row.label;
        return id;
      });
      return {
        ...payload,
        providers: [
          {
            slug: 'tier',
            name: 'Tiers',
            models,
            authenticated: true,
            is_current: false,
            tier_labels,
          },
          ...(Array.isArray(payload?.providers) ? payload.providers : []),
        ],
      };
    },
    resolveSelection(row) {
      const id = String(row?.model || '');
      if (row?.provider !== 'tier' || !id.startsWith(TIER_PREFIX)) return null;
      const match = rows.find((item) => item.tier === id.slice(TIER_PREFIX.length));
      if (!match?.id || !match.provider) return null;
      return { provider: match.provider, model: match.id };
    },
    defaultModel() {
      const match = rows.find((item) => item.tier === 'fast');
      if (!match?.id || !match.provider) return null;
      return { provider: match.provider, model: match.id, label: match.label };
    },
  };
}
