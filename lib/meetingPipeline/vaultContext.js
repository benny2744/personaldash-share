import fs from 'fs/promises';
import path from 'path';
import matter from 'gray-matter';
import config from '@/lib/config';
import { getSettings } from '@/lib/settings/resolve';
import { resolveVaultPath } from '@/lib/vault';
import {
  PARTICIPANT_DELIMITERS,
  WIKILINK_CHIP_RE,
  parseWikilinkTarget,
} from './participantMatch';

async function readTextIfExists(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

/**
 * List note names in a directory, and build an alias map (lowercased alias →
 * canonical note name) from each note's `aliases:` frontmatter. The canonical
 * name itself is also seeded into the map so the resolver can match it directly.
 *
 * Ambiguity rule: when the same alias is declared by two different notes (or
 * collides with another note's canonical name), the map value becomes `null` —
 * exact resolution refuses the alias instead of silently picking one note.
 * The per-note alias lists (`perNote`) keep the colliding alias visible so the
 * ParticipantPicker can still offer both notes for explicit selection.
 * @returns {Promise<{ names: string[], aliases: Object, perNote: Array<{ name: string, aliases: string[] }> }>}
 */
async function listNotesWithAliases(dirPath) {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return { names: [], aliases: {}, perNote: [] };
  }
  const names = [];
  const aliases = {};
  const perNote = [];
  for (const entry of entries) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith('.md') ||
      entry.name.endsWith(' Kanban.md')
    )
      continue;
    const name = entry.name.replace(/\.md$/i, '');
    names.push(name);
    aliases[name.toLowerCase()] = name;
    const noteAliases = [];
    try {
      const raw = await fs.readFile(path.join(dirPath, entry.name), 'utf8');
      const { data } = matter(raw);
      const aliasList = Array.isArray(data.aliases)
        ? data.aliases
        : data.aliases
          ? [data.aliases]
          : [];
      for (const alias of aliasList) {
        const value = String(alias).trim();
        if (!value) continue;
        noteAliases.push(value);
        const key = value.toLowerCase();
        if (aliases[key] !== undefined && aliases[key] !== name) {
          // Duplicate alias across notes — refuse silent resolution.
          aliases[key] = null;
        } else if (aliases[key] === undefined) {
          aliases[key] = name;
        }
      }
    } catch {
      /* non-frontmatter or unreadable file — name still indexed above */
    }
    perNote.push({ name, aliases: noteAliases });
  }
  names.sort((a, b) => a.localeCompare(b));
  return { names, aliases, perNote };
}

/**
 * Parse system/Teams.md into raw team rosters.
 * Format: each `## Team Name` heading, then `- [[Member Name]]` or `- Member Name` bullets.
 * @returns {Map<string, string[]>}
 */
function parseTeamRosters(content) {
  const rosters = new Map();
  let currentTeam = null;
  for (const line of content.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+)$/);
    if (heading) {
      currentTeam = heading[1].trim();
      rosters.set(currentTeam, []);
      continue;
    }
    if (!currentTeam) continue;
    const item = line.match(/^[-*]\s+(?:\[\[([^\]]+)\]\]|(.+))$/);
    if (!item) continue;
    // `[[Target|Display]]` resolves against the target; plain names pass
    // through unchanged.
    const raw = item[1] ? parseWikilinkTarget(item[1]) : item[2].trim();
    if (raw) rosters.get(currentTeam).push(raw);
  }
  return rosters;
}

/**
 * Load the optional teams reference file and resolve each member against
 * `peopleAliases`. Returns normalized team names and a lowercase lookup map.
 */
function loadTeams(content, peopleAliases) {
  const rawRosters = parseTeamRosters(content);
  const teams = {};
  const teamAliases = {};
  for (const [teamName, members] of rawRosters.entries()) {
    const resolved = [];
    for (const raw of members) {
      const canonical = peopleAliases[raw.toLowerCase()];
      if (canonical && !resolved.includes(canonical)) resolved.push(canonical);
    }
    teams[teamName] = resolved;
    teamAliases[teamName.toLowerCase()] = teamName;
  }
  return { teams, teamAliases };
}

/**
 * Expand a participants/groups hint string into resolved people and raw
 * unknown tokens. Team names expand to their rostered members.
 *
 * Chip forms (serialized by the ParticipantPicker; also accepted as free
 * text):
 *   - `[[Canonical Name]]` / `[[Target|Display]]` → canonicalPeople
 *     (organizer-confirmed; validated against the People note list when the
 *     context provides one — unknown links degrade to hints, never invented).
 *   - `@Team Name` → expands the roster like a plain team name.
 * Everything else keeps the legacy exact-match behavior; unmatched tokens are
 * non-authoritative hints. Fuzzy matching never happens here.
 *
 * @param {string} text
 * @param {object} vaultContext
 * @returns {{ canonicalPeople: string[], resolvedPeople: string[], unresolvedTokens: string[], groupExpansions: Record<string, string[]> }}
 */
export function expandParticipantsText(text, vaultContext) {
  const peopleAliases = vaultContext?.peopleAliases ?? {};
  const peopleList = Array.isArray(vaultContext?.people)
    ? vaultContext.people
    : null;
  const teamAliases = vaultContext?.teamAliases ?? {};
  const teams = vaultContext?.teams ?? {};

  const canonicalPeople = new Set();
  const resolvedPeople = new Set();
  const unresolvedTokens = [];
  const groupExpansions = {};

  if (!text?.trim()) {
    return {
      canonicalPeople: [],
      resolvedPeople: [],
      unresolvedTokens: [],
      groupExpansions,
    };
  }

  const expandTeam = (teamName) => {
    const members = teams[teamName] ?? [];
    groupExpansions[teamName] = members;
    for (const member of members) resolvedPeople.add(member);
  };

  // Resolve a wikilink chip target to a canonical People note name, or null
  // when the context can prove it does not exist.
  const resolveCanonical = (target) => {
    const key = target.toLowerCase();
    if (peopleList) {
      const direct = peopleList.find((n) => n.toLowerCase() === key);
      if (direct) return direct;
    }
    const canonical = peopleAliases[key];
    if (canonical && (!peopleList || peopleList.includes(canonical))) {
      return canonical;
    }
    return null;
  };

  // Phase 1: wikilink chips (extracted first so `|` inside them is never
  // treated as a participant delimiter).
  const remainder = String(text).replace(WIKILINK_CHIP_RE, (_, link) => {
    const target = parseWikilinkTarget(link);
    if (target) {
      const canonical = resolveCanonical(target);
      if (canonical) canonicalPeople.add(canonical);
      else unresolvedTokens.push(`[[${target}]]`);
    }
    return ','; // keep neighboring tokens separated
  });

  // Phase 2: delimiter-separated tokens (teams, exact names/aliases, hints).
  for (const raw of remainder.split(PARTICIPANT_DELIMITERS)) {
    const token = raw.trim();
    if (!token) continue;

    if (token.startsWith('@')) {
      const teamName = teamAliases[token.slice(1).trim().toLowerCase()];
      if (teamName) {
        expandTeam(teamName);
        continue;
      }
      // Unknown @token — fall through and keep it verbatim as a hint.
    }

    const key = token.toLowerCase();
    const teamName = teamAliases[key];
    if (teamName) {
      expandTeam(teamName);
      continue;
    }

    const canonical = peopleAliases[key];
    if (canonical) {
      resolvedPeople.add(canonical);
      continue;
    }

    unresolvedTokens.push(token);
  }

  const sorted = (set) =>
    Array.from(set).sort((a, b) => a.localeCompare(b));
  return {
    canonicalPeople: sorted(canonicalPeople),
    resolvedPeople: sorted(resolvedPeople),
    unresolvedTokens,
    groupExpansions,
  };
}

export async function loadMeetingVaultContext() {
  const settings = await getSettings([
    'meetings.sopPath',
    'meetings.templatePath',
    'meetings.teamsPath',
    'meetings.knownPeople',
  ]);
  const [meetingsSop, meetingTemplate, people, projects, areas, teamsRaw] =
    await Promise.all([
      readTextIfExists(resolveVaultPath(settings['meetings.sopPath'])),
      readTextIfExists(resolveVaultPath(settings['meetings.templatePath'])),
      listNotesWithAliases(path.join(config.vaultPath, 'people')),
      listNotesWithAliases(path.join(config.vaultPath, 'projects')),
      listNotesWithAliases(path.join(config.vaultPath, 'areas')),
      readTextIfExists(resolveVaultPath(settings['meetings.teamsPath'])),
    ]);

  const { teams, teamAliases } = loadTeams(teamsRaw, people.aliases);

  return {
    meetingsSop,
    meetingTemplate,
    knownPeople: settings['meetings.knownPeople'],
    people: people.names,
    projects: projects.names,
    areas: areas.names,
    // Per-note alias lists (drives the ParticipantPicker suggestion index).
    peopleEntries: people.perNote,
    peopleAliases: people.aliases,
    projectsAliases: projects.aliases,
    areasAliases: areas.aliases,
    teams,
    teamAliases,
  };
}
