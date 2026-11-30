// Validate producer evidence at both ingestion and presentation boundaries.
export function validCertificate(proof, cursor, now = Date.now()) {
  const id = (s) => typeof s === 'string' && /^[A-Za-z0-9_.:@-]{1,128}$/.test(s);
  const n = Number(cursor);
  if (!proof || proof.version !== 1 || proof.scope !== 'local-legacy-tui' ||
      !Number.isSafeInteger(n) || n < 1 || !Number.isFinite(proof.observed_at) ||
      !Number.isFinite(proof.expires_at) || proof.observed_at > now / 1000 + 5 ||
      proof.expires_at <= now / 1000 || proof.expires_at <= proof.observed_at ||
      proof.expires_at - proof.observed_at > 31 || !Array.isArray(proof.sessions) ||
      !proof.sessions.length || proof.sessions.length > 400) return false;
  const ids = new Set();
  return proof.sessions.every((s) => {
    if (!s || !id(s.session_id) || !id(s.root_id) || typeof s.closed !== 'boolean' ||
        !Number.isSafeInteger(s.first_revision) || s.first_revision < 1 ||
        !Number.isSafeInteger(s.through_revision) || s.through_revision < s.first_revision ||
        s.through_revision > n || ids.has(s.session_id)) return false;
    ids.add(s.session_id); return true;
  });
}
