/**
 * lib/meetingPipeline/participantIndex.js — server-side participant directory
 * for the ParticipantPicker (GET /api/meetings/participant-options).
 *
 * Combines three sources into one flat option list the client fuzzy-filters:
 *   1. People notes (+ frontmatter aliases) — canonical, chip-eligible.
 *   2. DingTalk display names from the bootstrap JSONs (students.json for the
 *      2026 AI Class cohort, identity-links.json for everyone else) — attached
 *      to a People note when the association is provable (exact note/alias
 *      match, or a unique canonical-name token containment); otherwise offered
 *      as "external" entries that become non-authoritative hint chips.
 *   3. Teams from system/Teams.md — chip-eligible, roster pre-resolved.
 *
 * This module NEVER invents People notes: unmatched DingTalk names stay
 * external, and final attendee authority still lives in the pipeline
 * (canonical chips → guaranteed; hints → prompt-only).
 */

import { readFile } from 'fs/promises';
import { join } from 'path';
import { loadMeetingVaultContext } from './vaultContext';
import dingtalkIntelConfig from '../dingtalkIntel/config';

function norm(value) {
  return String(value || '').toLowerCase().trim();
}

function tokensOf(value) {
  return norm(value)
    .split(/\s+/)
    .filter(Boolean);
}

async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Try to associate a DingTalk display name (or calendar attendee name) with a
 * People note — conservatively:
 *   1. exact canonical-name match (case-insensitive);
 *   2. exact unambiguous alias match;
 *   3. exact known DingTalk display-name match;
 *   4. unique person whose canonical name's tokens all appear in the display
 *      name (handles "苏望山 Daniel Su" → note "苏望山").
 * Returns the canonical name or null (never invents).
 */
export function associateDisplayName(displayName, directory) {
  const wanted = norm(displayName);
  if (!wanted) return null;
  const direct = directory.find((p) => norm(p.name) === wanted);
  if (direct) return direct.name;
  const aliasHit = directory.find((p) =>
    (p.aliases || []).some((alias) => norm(alias) === wanted),
  );
  if (aliasHit) return aliasHit.name;
  const dingtalkHit = directory.find((p) =>
    (p.dingtalkNames || []).some((name) => norm(name) === wanted),
  );
  if (dingtalkHit) return dingtalkHit.name;
  const wantedTokens = new Set(tokensOf(displayName));
  if (wantedTokens.size > 0) {
    const tokenHits = directory.filter((p) => {
      const nameTokens = tokensOf(p.name);
      return (
        nameTokens.length > 0 &&
        nameTokens.every((token) => wantedTokens.has(token))
      );
    });
    if (tokenHits.length === 1) return tokenHits[0].name;
  }
  return null;
}

/**
 * Build the participant directory. The bootstrapDir is injectable for tests.
 * @returns {Promise<{
 *   people: Array<{ kind: 'person', name: string, aliases: string[], dingtalkNames: string[] }>,
 *   external: Array<{ kind: 'external', name: string, source: 'dingtalk' }>,
 *   teams: Array<{ kind: 'team', name: string, members: string[] }>,
 * }>}
 */
export async function buildParticipantDirectory({
  bootstrapDir = dingtalkIntelConfig.bootstrapDir,
} = {}) {
  const ctx = await loadMeetingVaultContext();
  const peopleSet = new Set(ctx.people);
  const byName = new Map(
    ctx.people.map((name) => [
      name,
      { kind: 'person', name, aliases: [], dingtalkNames: [] },
    ]),
  );
  for (const entry of ctx.peopleEntries || []) {
    const person = byName.get(entry.name);
    if (person) person.aliases = [...(entry.aliases || [])];
  }

  const external = new Map(); // lowercased display name → option
  const addExternal = (name) => {
    const value = String(name || '').trim();
    if (!value) return;
    const key = norm(value);
    if (!key || external.has(key)) return;
    // Skip names that duplicate a canonical name or known alias — the person
    // option already matches them.
    if (peopleSet.has(value)) return;
    if (
      (ctx.peopleEntries || []).some((p) =>
        (p.aliases || []).some((alias) => norm(alias) === key),
      )
    ) {
      return;
    }
    external.set(key, { kind: 'external', name: value, source: 'dingtalk' });
  };
  const attach = (displayName, canonical) => {
    if (canonical && byName.has(canonical)) {
      const person = byName.get(canonical);
      if (!person.dingtalkNames.includes(displayName)) {
        person.dingtalkNames.push(displayName);
      }
    } else {
      addExternal(displayName);
    }
  };

  const students = await readJsonIfExists(join(bootstrapDir, 'students.json'));
  for (const student of students?.students || []) {
    const displayName = String(student?.displayName || '').trim();
    if (!displayName) continue;
    const noteName = String(student?.note || '').replace(/\.md$/i, '');
    const canonical = peopleSet.has(noteName)
      ? noteName
      : associateDisplayName(displayName, [...byName.values()]);
    attach(displayName, canonical);
  }

  const identityLinks = await readJsonIfExists(
    join(bootstrapDir, 'identity-links.json'),
  );
  for (const link of identityLinks?.identity_links || []) {
    const names = [...new Set((link?.display_names || []).map((n) => String(n || '').trim()).filter(Boolean))];
    if (!names.length) continue;
    const matchedCanonical = link?.matched_entity?.canonical;
    const canonical = peopleSet.has(matchedCanonical)
      ? matchedCanonical
      : associateDisplayName(link?.display_name_latest || names[0], [
          ...byName.values(),
        ]);
    for (const name of names) attach(name, canonical);
  }

  const sortByName = (a, b) => a.name.localeCompare(b.name);
  return {
    people: [...byName.values()].sort(sortByName),
    external: [...external.values()].sort(sortByName),
    teams: Object.keys(ctx.teams || {})
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({
        kind: 'team',
        name,
        members: ctx.teams[name] || [],
      })),
  };
}
