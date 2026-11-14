/**
 * lib/meetingPipeline/participantMatch.js — pure participant-chip parsing,
 * serialization, and fuzzy matching shared by the meeting pipeline (server)
 * and the ParticipantPicker UI (client). Client-safe: no server-only imports.
 *
 * Chip model (serialized through the existing `participantsText` field so no
 * upload-API migration is needed):
 *   - person chip: `[[Canonical People Note Name]]` → guaranteed attendee
 *   - team chip:   `@Team Name`                     → roster expands to guaranteed members
 *   - hint chip:   raw free text                    → non-authoritative prompt hint
 *
 * Fuzzy matching powers UI suggestions ONLY. The server never fuzzy-guesses:
 * unselected/ambiguous text stays a hint, and only explicitly chosen canonical
 * chips (or unambiguous exact matches) become guaranteed attendees.
 */

/** Chips/hints are separated by any of these delimiters. */
export const PARTICIPANT_DELIMITERS = /[,，;；、/|]+/;

/** `[[Target]]` or `[[Target|Display]]` — content may not contain brackets. */
export const WIKILINK_CHIP_RE = /\[\[([^\[\]]+)\]\]/g;

/**
 * Extract the link target from a wikilink body. `Wangchuan|Chen Wangchuan` →
 * `Wangchuan`; plain names pass through unchanged.
 */
export function parseWikilinkTarget(link) {
  const raw = String(link || '').trim();
  if (!raw) return '';
  return raw.split('|')[0].trim();
}

function norm(value) {
  return String(value || '').toLowerCase().trim();
}

function tokensOf(value) {
  return norm(value)
    .split(/\s+/)
    .filter(Boolean);
}

function isSubsequence(needle, haystack) {
  let index = 0;
  for (const ch of haystack) {
    if (ch === needle[index]) index += 1;
  }
  return index >= needle.length;
}

const SCORES = {
  exact: 1000,
  prefix: 800,
  includes: 600,
  tokenSequence: 560,
  tokenSubset: 500,
  subsequence: 200,
};

/** Score one query against one text field. 0 = no match. */
function scoreText(query, text) {
  const q = norm(query);
  const t = norm(text);
  if (!q || !t) return 0;
  if (q === t) return SCORES.exact;
  if (t.startsWith(q)) return SCORES.prefix;
  if (t.includes(q)) return SCORES.includes;

  const qTokens = tokensOf(query);
  if (qTokens.length > 1) {
    const tTokens = new Set(tokensOf(text));
    if (qTokens.every((token) => tTokens.has(token))) {
      // "leo lin" ⊆ "林晚风 Leo Lin" — contiguous sequence ranks higher.
      const seq = tokensOf(text);
      const contiguous = seq.some((_, i) =>
        qTokens.every((token, j) => seq[i + j] === token),
      );
      return contiguous ? SCORES.tokenSequence : SCORES.tokenSubset;
    }
  }

  const density = q.length / Math.max(t.length, 1);
  if (density >= 0.5 && isSubsequence(q, t)) {
    return SCORES.subsequence + Math.round(density * 100);
  }
  return 0;
}

/** The searchable fields of one directory option, with priority weights. */
function optionFields(option) {
  if (option.kind === 'team') return [{ text: option.name, weight: 0 }];
  const fields = [{ text: option.name, weight: 0 }];
  for (const alias of option.aliases || []) {
    fields.push({ text: alias, weight: 10 });
  }
  for (const dingtalkName of option.dingtalkNames || []) {
    fields.push({ text: dingtalkName, weight: 20 });
  }
  return fields;
}

/**
 * Best fuzzy score of a query against one directory option.
 * @returns {{ score: number, via: string|null }}
 */
export function scoreOption(query, option) {
  let best = 0;
  let via = null;
  for (const field of optionFields(option)) {
    const score = scoreText(query, field.text) - field.weight;
    if (score > best) {
      best = score;
      via = field.text;
    }
  }
  return { score: best, via };
}

/**
 * Filter/sort directory options for the suggestion dropdown.
 * Empty query returns the first `limit` options in directory order.
 * @returns {Array<{ option: object, score: number, via: string|null }>}
 */
export function filterParticipantOptions(query, options, { limit = 8 } = {}) {
  const list = Array.isArray(options) ? options : [];
  if (!norm(query)) {
    return list.slice(0, limit).map((option) => ({ option, score: 0, via: null }));
  }
  const scored = [];
  for (const option of list) {
    const { score, via } = scoreOption(query, option);
    if (score > 0) scored.push({ option, score, via });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score || a.option.name.localeCompare(b.option.name),
  );
  return scored.slice(0, limit);
}

/**
 * Resolve typed text to a chip WITHOUT fuzzy guessing: only exact matches
 * against the directory resolve; multiple exact matches are ambiguous and
 * require explicit user selection; anything else becomes a non-authoritative
 * hint chip.
 * @returns {{ status: 'empty'|'unique'|'ambiguous'|'hint', chip: object|null, candidates: object[] }}
 */
export function resolveParticipantInput(rawText, options = []) {
  const value = String(rawText || '').trim();
  if (!value) return { status: 'empty', chip: null, candidates: [] };
  const wanted = norm(value);
  const matches = [];
  for (const option of Array.isArray(options) ? options : []) {
    const fields =
      option.kind === 'team'
        ? [option.name]
        : [
            option.name,
            ...(option.aliases || []),
            ...(option.dingtalkNames || []),
          ];
    if (fields.some((field) => norm(field) === wanted)) matches.push(option);
  }
  if (matches.length === 1) {
    const option = matches[0];
    return {
      status: 'unique',
      chip: {
        type: option.kind === 'team' ? 'team' : 'person',
        value: option.name,
      },
      candidates: [option],
    };
  }
  if (matches.length > 1) {
    return { status: 'ambiguous', chip: null, candidates: matches };
  }
  return { status: 'hint', chip: { type: 'hint', value }, candidates: [] };
}

/**
 * Parse serialized participant text into ordered, deduplicated chips.
 * Wikilink chips are extracted first (so `|` inside them is not treated as a
 * delimiter), then `@Team` tokens, then remaining delimiter-separated hints.
 * @param {string} text
 * @param {{ teamNames?: string[] }} [known] - known team names classify `@`
 *   tokens; unknown `@` tokens stay hint chips with the `@` preserved.
 * @returns {Array<{ type: 'person'|'team'|'hint', value: string }>}
 */
export function parseParticipantChips(text, known = {}) {
  const teamSet = new Set((known.teamNames || []).map((name) => norm(name)));
  const chips = [];
  const remainder = String(text || '').replace(
    WIKILINK_CHIP_RE,
    (_, link) => {
      const target = parseWikilinkTarget(link);
      if (target) chips.push({ type: 'person', value: target });
      return ','; // keep remaining tokens separated
    },
  );

  for (const raw of remainder.split(PARTICIPANT_DELIMITERS)) {
    const token = raw.trim();
    if (!token) continue;
    if (token.startsWith('@')) {
      const teamValue = token.slice(1).trim();
      if (teamValue && teamSet.has(norm(teamValue))) {
        chips.push({ type: 'team', value: teamValue });
        continue;
      }
    }
    chips.push({ type: 'hint', value: token });
  }

  const seen = new Set();
  return chips.filter((chip) => {
    const key = `${chip.type}:${norm(chip.value)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Serialize chips back into the `participantsText` wire format. */
export function serializeChips(chips) {
  return (chips || [])
    .map((chip) => {
      if (chip.type === 'person') return `[[${chip.value}]]`;
      if (chip.type === 'team') return `@${chip.value}`;
      return chip.value;
    })
    .join(', ');
}
