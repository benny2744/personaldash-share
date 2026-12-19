/**
 * The value both `slash.exec /model <value>` and `config.set model=<value>`
 * accept: an optional `--provider` disambiguates model ids that several
 * credential pools serve.
 * @param {string} modelId
 * @param {string=} provider
 */
export function modelSwitchValue(modelId, provider) {
  const id = String(modelId || '').trim();
  if (!id) return '';
  const slug = String(provider || '').trim();
  return slug ? `${id} --provider ${slug}` : id;
}

/**
 * Ordered model+provider pairs to try for a create-time override, most
 * preferred first. `pick.providers` is the model's serving providers in
 * preference order (tierModels.providersForModel — openai-codex ahead of the
 * profile's own LiteLLM slot), with the attributed `pick.provider` appended
 * when missing. The create path validates each pair against its curated
 * per-provider catalog and answers -32602 for a rejected one BEFORE creating
 * anything, so the caller tries candidates until one is accepted and only
 * then falls back to a plain create (profile default) plus a post-bind
 * switch.
 * @param {{ id: string, provider?: string, providers?: string[] } | null} pick
 * @returns {Array<{ id: string, provider: string }>}
 */
export function createOverrideCandidates(pick) {
  const id = String(pick?.id || '').trim();
  if (!id) return [];
  const ordered = [];
  const seen = new Set();
  for (const provider of [
    ...(Array.isArray(pick.providers) ? pick.providers : []),
    pick.provider,
  ]) {
    const slug = String(provider || '').trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    ordered.push(slug);
  }
  return ordered.map((provider) => ({ id, provider }));
}

/**
 * Did `session.create` reject the model+provider override? The create path's
 * catalog validation answers -32602 "Model `X` is not served by provider `Y`
 * (...)" BEFORE creating anything, so the caller can retry as a plain create
 * plus a post-bind switch.
 * @param {unknown} error
 */
export function isCreateOverrideRejection(error) {
  return /not served by provider/i.test(
    String((error && error.message) || error || ''),
  );
}

// Retry only a definite catalog rejection, and only while this chat owns the request.
export async function createSessionWithModel(sessions, pick, isCurrent, reasoningEffort = '') {
  const candidates = createOverrideCandidates(pick);
  const reasoning = reasoningEffort ? { reasoning_effort: reasoningEffort } : {};
  const desiredProvider = candidates[0]?.provider;
  for (const { id, provider } of candidates) {
    if (!isCurrent()) return null;
    try {
      const result = await sessions.create({ source: 'workdash', model: id, provider, ...reasoning });
      return { result, createdWithOverride: true, desiredProvider };
    } catch (error) {
      if (!isCreateOverrideRejection(error)) throw error;
    }
  }
  if (!isCurrent()) return null;
  const result = await sessions.create({ source: 'workdash', ...reasoning });
  return { result, createdWithOverride: false, desiredProvider };
}

/**
 * A non-empty `warning` on a slash /model result means the live-agent mirror
 * did NOT apply the switch ("session busy — …" while a turn runs, or
 * "live session sync failed: …"). The `output` still prints "✓ Model
 * switched" (that is the slash worker's own view), so the warning is the
 * only honest signal.
 * @param {string=} warning
 */
export function mirrorRefusedSwitch(warning) {
  return Boolean(String(warning || '').trim());
}

export function findModelSelection(groups, input, currentProvider) {
  const match = /^(\S+)(?:\s+--provider\s+(\S+))?$/.exec(input);
  if (!match) throw new Error('Use /model <model ID> [--provider <provider>].');
  const [, id, explicitProvider] = match;
  const matches = new Map();
  for (const group of groups || []) {
    for (const row of group.models || []) {
      if (row.id !== id) continue;
      const provider = row.provider || group.slug;
      if (!matches.has(provider)) matches.set(provider, { ...row, provider });
      if (explicitProvider && row.providers?.includes(explicitProvider) && !matches.has(explicitProvider)) {
        matches.set(explicitProvider, { ...row, provider: explicitProvider });
      }
    }
  }
  if (explicitProvider && matches.has(explicitProvider)) {
    return { ...matches.get(explicitProvider), providers: [explicitProvider] };
  }
  if (!explicitProvider && matches.has(currentProvider)) return matches.get(currentProvider);
  if (!explicitProvider && matches.size === 1) return matches.values().next().value;
  if (!explicitProvider && matches.size > 1) {
    throw new Error(`Choose a provider for ${id}: ${[...matches.keys()].join(', ')}. Use /model ${id} --provider <provider>.`);
  }
  throw new Error('Model or provider not found in the current picker catalog.');
}

/** One session-scoped request. Retry the same target only after explicit consent. */
export async function requestModelSwitch({ runtime, sessionId, model, current, confirm, reasoningEffort = '' }) {
  const value = `${modelSwitchValue(model.id, model.provider)} --session${reasoningEffort ? ` --reasoning ${reasoningEffort}` : ''}`;
  let result;
  try {
    result = await runtime.config.set(sessionId, 'model', value);
  } catch (error) {
    if (error?.code !== -32601 || !current()) throw error;
    // Older gateways without config.set still accept the session-only slash.
    const legacy = await runtime.commands.exec({ sessionId, command: `/model ${value}` });
    if (mirrorRefusedSwitch(legacy?.warning)) throw new Error(legacy.warning.trim());
    return current() ? { status: 'requested' } : { status: 'cancelled' };
  }
  if (!current()) return { status: 'cancelled' };
  if (result?.confirm_required === true) {
    const message = result.confirm_message || result.warning || 'Hermes requires confirmation before switching models.';
    if (!(await confirm(message)) || !current()) return { status: 'cancelled' };
    result = await runtime.config.set(sessionId, 'model', value, { confirm_expensive_model: true });
  }
  if (!current()) return { status: 'cancelled' };
  if (result?.confirm_required === true) {
    throw new Error(result.confirm_message || 'Hermes is still asking for confirmation.');
  }
  if (result?.key !== 'model' || typeof result.value !== 'string' || !result.value) {
    throw new Error(result?.error?.message || 'Hermes did not acknowledge the model switch.');
  }
  return {
    status: result.deferred ? 'queued' : 'applied',
    model: result.value,
    provider: model.provider,
    warning: typeof result.warning === 'string' ? result.warning : null,
  };
}
