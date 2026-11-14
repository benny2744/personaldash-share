import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const {
  parseWikilinkTarget,
  parseParticipantChips,
  serializeChips,
  filterParticipantOptions,
  resolveParticipantInput,
  scoreOption,
} = await import('./participantMatch.js');

const DIRECTORY = [
  {
    kind: 'person',
    name: '林晚风 Leo Lin',
    aliases: ['Leo', 'Lin Wanfeng'],
    dingtalkNames: ['林晚风 Leo Lin'],
  },
  {
    kind: 'person',
    name: '苏望山',
    aliases: ['苏望山大王', 'Daniel', 'Su Wangshan'],
    dingtalkNames: ['苏望山 Daniel Su'],
  },
  {
    kind: 'person',
    name: 'Alex',
    aliases: ['mentor'],
    dingtalkNames: ['Alex 周远航'],
  },
  {
    kind: 'external',
    name: '高鹏 LEO',
    source: 'dingtalk',
  },
  {
    kind: 'team',
    name: 'AI class',
    members: ['林晚风 Leo Lin', '苏望山'],
  },
];

describe('parseWikilinkTarget', () => {
  it('takes the target before the pipe', () => {
    assert.strictEqual(parseWikilinkTarget('Wangchuan|王川'), 'Wangchuan');
  });

  it('passes plain names through', () => {
    assert.strictEqual(parseWikilinkTarget('Alex'), 'Alex');
  });

  it('returns empty for empty/absent input', () => {
    assert.strictEqual(parseWikilinkTarget(''), '');
    assert.strictEqual(parseWikilinkTarget(null), '');
  });
});

describe('parseParticipantChips / serializeChips', () => {
  it('parses wikilink, @team, and hint chips in mixed text', () => {
    const chips = parseParticipantChips(
      'Alex, [[林晚风 Leo Lin]], @AI class, walk-in guest',
      { teamNames: ['AI class'] },
    );
    // Wikilink chips are extracted before delimiter splitting, so they come
    // first regardless of source position.
    assert.deepStrictEqual(chips, [
      { type: 'person', value: '林晚风 Leo Lin' },
      { type: 'hint', value: 'Alex' },
      { type: 'team', value: 'AI class' },
      { type: 'hint', value: 'walk-in guest' },
    ]);
  });

  it('never treats the pipe inside a wikilink as a delimiter', () => {
    const chips = parseParticipantChips('[[Wangchuan|王川]]', {});
    assert.deepStrictEqual(chips, [{ type: 'person', value: 'Wangchuan' }]);
  });

  it('keeps unknown @tokens as hints with the @ preserved', () => {
    const chips = parseParticipantChips('@notateam', { teamNames: ['AI class'] });
    assert.deepStrictEqual(chips, [{ type: 'hint', value: '@notateam' }]);
  });

  it('deduplicates case-insensitively within the same type', () => {
    const chips = parseParticipantChips('Alex, [[Alex]], alex', {});
    assert.deepStrictEqual(chips, [
      { type: 'person', value: 'Alex' },
      { type: 'hint', value: 'Alex' },
    ]);
  });

  it('round-trips through serializeChips', () => {
    const chips = [
      { type: 'person', value: '林晚风 Leo Lin' },
      { type: 'team', value: 'AI class' },
      { type: 'hint', value: 'walk-in guest' },
    ];
    const serialized = serializeChips(chips);
    assert.strictEqual(
      serialized,
      '[[林晚风 Leo Lin]], @AI class, walk-in guest',
    );
    assert.deepStrictEqual(
      parseParticipantChips(serialized, { teamNames: ['AI class'] }),
      chips,
    );
  });
});

describe('scoreOption / filterParticipantOptions', () => {
  it('matches "leo lin" against the canonical name by token containment', () => {
    const { score, via } = scoreOption('leo lin', DIRECTORY[0]);
    assert.ok(score > 0, `expected a match, got ${score}`);
    assert.strictEqual(via, '林晚风 Leo Lin');
  });

  it('matches a person by DingTalk display name', () => {
    const { score, via } = scoreOption('daniel su', DIRECTORY[1]);
    assert.ok(score > 0);
    assert.strictEqual(via, '苏望山 Daniel Su');
  });

  it('ranks exact name matches above alias matches', () => {
    const exact = scoreOption('Alex', DIRECTORY[2]).score;
    const alias = scoreOption('mentor', DIRECTORY[2]).score;
    assert.ok(exact > alias);
  });

  it('matches teams by name', () => {
    const results = filterParticipantOptions('ai class', DIRECTORY);
    assert.strictEqual(results[0].option.kind, 'team');
  });

  it('returns both candidates sharing an alias so the user can pick', () => {
    const directory = [
      { kind: 'person', name: 'Bella One', aliases: ['bella'] },
      { kind: 'person', name: 'Bella Two', aliases: ['bella'] },
    ];
    const results = filterParticipantOptions('bella', directory);
    assert.deepStrictEqual(results.map((r) => r.option.name).sort(), [
      'Bella One',
      'Bella Two',
    ]);
  });

  it('returns the first options in directory order for an empty query', () => {
    const results = filterParticipantOptions('', DIRECTORY, { limit: 2 });
    assert.deepStrictEqual(results.map((r) => r.option.name), [
      '林晚风 Leo Lin',
      '苏望山',
    ]);
  });

  it('respects the result limit', () => {
    const results = filterParticipantOptions('leo', DIRECTORY, { limit: 1 });
    assert.strictEqual(results.length, 1);
  });
});

describe('resolveParticipantInput', () => {
  it('resolves a unique exact name', () => {
    const result = resolveParticipantInput('alex', DIRECTORY);
    assert.strictEqual(result.status, 'unique');
    assert.deepStrictEqual(result.chip, { type: 'person', value: 'Alex' });
  });

  it('resolves a unique exact team', () => {
    const result = resolveParticipantInput('AI class', DIRECTORY);
    assert.strictEqual(result.status, 'unique');
    assert.deepStrictEqual(result.chip, { type: 'team', value: 'AI class' });
  });

  it('reports ambiguous when several people share the typed name', () => {
    const directory = [
      { kind: 'person', name: 'Bella One', aliases: ['bella'] },
      { kind: 'person', name: 'Bella Two', aliases: ['bella'] },
    ];
    const result = resolveParticipantInput('Bella', directory);
    assert.strictEqual(result.status, 'ambiguous');
    assert.strictEqual(result.chip, null);
    assert.strictEqual(result.candidates.length, 2);
  });

  it('never fuzzy-guesses: partial text stays a hint', () => {
    // "leo lin" is NOT an exact directory entry — resolution must refuse and
    // the UI must offer suggestions instead of silently guessing.
    const result = resolveParticipantInput('leo lin', DIRECTORY);
    assert.strictEqual(result.status, 'hint');
    assert.deepStrictEqual(result.chip, { type: 'hint', value: 'leo lin' });
  });

  it('reports empty status for empty input', () => {
    assert.strictEqual(resolveParticipantInput('   ', DIRECTORY).status, 'empty');
  });
});
