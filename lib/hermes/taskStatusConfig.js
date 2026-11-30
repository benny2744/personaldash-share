// Server-only configuration boundary. Export only these public partition IDs
// to the client; never publisher credentials, database URLs or profile paths.
export function getTaskStatusPartitions(env = process.env) {
  let partitions;
  try {
    partitions = env.HERMES_STATUS_PARTITIONS
      ? JSON.parse(env.HERMES_STATUS_PARTITIONS)
      : env.HERMES_STATUS_SOURCE && env.HERMES_STATUS_PROFILE
        ? [{ source: env.HERMES_STATUS_SOURCE, profile: env.HERMES_STATUS_PROFILE,
            uiProfile: env.HERMES_STATUS_UI_PROFILE ?? env.HERMES_STATUS_PROFILE }]
        : [];
  } catch { return []; }
  const validId = (s) => typeof s === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(s);
  if (!Array.isArray(partitions) || partitions.length > 64 || partitions.some((p) =>
    !p || !validId(p.source) || !validId(p.profile) ||
    typeof p.uiProfile !== 'string' || (p.uiProfile !== '' && !validId(p.uiProfile)))) return [];
  if (new Set(partitions.map((p) => p.uiProfile)).size !== partitions.length) return [];
  return partitions.map(({ source, profile, uiProfile }) => ({ source, profile, uiProfile }));
}
