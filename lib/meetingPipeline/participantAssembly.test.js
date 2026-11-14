import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://stub';
process.env.VAULT_PATH = process.env.VAULT_PATH || '/tmp/vault';
process.env.MEETING_S3_ENDPOINT =
  process.env.MEETING_S3_ENDPOINT || 'http://localhost:9000';
process.env.MEETING_S3_PUBLIC_BASE =
  process.env.MEETING_S3_PUBLIC_BASE || 'http://localhost:9000';
process.env.QWEN_FILETRANS_BASE_URL =
  process.env.QWEN_FILETRANS_BASE_URL || 'http://localhost';

const { buildMeetingContext, runPass4Assemble } = await import('./passes.js');

const vaultContext = {
  knownPeople: ['Alex'],
  people: ['Alex', '林晚风 Leo Lin'],
  peopleAliases: {
    alex: 'Alex',
    leo: '林晚风 Leo Lin',
  },
  projects: [],
  areas: [],
  teams: { 'AI class': ['林晚风 Leo Lin'] },
  teamAliases: { 'ai class': 'AI class' },
};

const metadata = {
  date: '2026-10-28',
  type: 'Program Ops',
  topic: 'Participant Merge',
  attendees: [],
  tags: [],
};

const emptyAnalysis = { entities: [] };

describe('buildMeetingContext — organizer participants', () => {
  it('promotes a canonical [[...]] chip to a guaranteed attendee even when analysis and transcript are silent', () => {
    const ctx = buildMeetingContext({
      metadata,
      cleanedTranscript: 'No names appear in this transcript.',
      summaryEn: '',
      vaultContext,
      analysis: emptyAnalysis,
      participantsText: '[[林晚风 Leo Lin]]',
    });
    assert.deepStrictEqual(ctx.attendees, ['林晚风 Leo Lin']);
  });

  it('keeps unresolved hints non-authoritative — they never become attendees', () => {
    const ctx = buildMeetingContext({
      metadata,
      cleanedTranscript: 'No names appear in this transcript.',
      summaryEn: '',
      vaultContext,
      analysis: emptyAnalysis,
      participantsText: 'random walk-in guest',
    });
    assert.deepStrictEqual(ctx.attendees, []);
  });

  it('expands team chips to guaranteed roster members', () => {
    const ctx = buildMeetingContext({
      metadata,
      cleanedTranscript: 'No names appear in this transcript.',
      summaryEn: '',
      vaultContext,
      analysis: emptyAnalysis,
      participantsText: '@AI class',
    });
    assert.deepStrictEqual(ctx.attendees, ['林晚风 Leo Lin']);
  });

  it('merges organizer chips with analysis attendees without duplicates', () => {
    const ctx = buildMeetingContext({
      metadata,
      cleanedTranscript: 'No names appear in this transcript.',
      summaryEn: '',
      vaultContext,
      analysis: {
        entities: [
          { kind: 'person', role: 'attendee', canonical_name: 'Alex' },
        ],
      },
      participantsText: '[[Alex]], leo',
    });
    assert.deepStrictEqual(ctx.attendees, ['Alex', '林晚风 Leo Lin']);
  });

  it('falls back to transcript inference when organizer text and analysis resolve nothing', () => {
    const ctx = buildMeetingContext({
      metadata,
      cleanedTranscript: 'Alex opened the meeting and reviewed the plan.',
      summaryEn: '',
      vaultContext,
      analysis: emptyAnalysis,
      participantsText: 'someone unlisted',
    });
    assert.deepStrictEqual(ctx.attendees, ['Alex']);
  });
});

describe('runPass4Assemble — organizer participants', () => {
  it('writes guaranteed attendees into frontmatter and the Attendees section', () => {
    const markdown = runPass4Assemble({
      metadata,
      cleanedTranscript: 'No names appear in this transcript.',
      summaryZh: '',
      summaryEn: '',
      vaultContext,
      taskLinks: null,
      contract: {
        summary_en: '## Context\nThe meeting happened.',
        summary_zh: '',
        action_items: [],
        decisions: [],
        frontmatter_extra: {},
      },
      analysis: null,
      participantsText: '[[林晚风 Leo Lin]]',
    });
    assert.match(markdown, /^---\n[\s\S]*Attendees:\n[\s\S]*?- '\[\[林晚风 Leo Lin\]\]'[\s\S]*?---\n/);
    assert.match(markdown, /## Attendees\n- \[\[林晚风 Leo Lin\]\]/);
  });

  it('still renders TBD when nothing resolves anywhere', () => {
    const markdown = runPass4Assemble({
      metadata,
      cleanedTranscript: 'No names appear in this transcript.',
      summaryZh: '',
      summaryEn: '',
      vaultContext,
      taskLinks: null,
      contract: {
        summary_en: '## Context\nThe meeting happened.',
        summary_zh: '',
        action_items: [],
        decisions: [],
        frontmatter_extra: {},
      },
      analysis: null,
      participantsText: 'random walk-in guest',
    });
    assert.match(markdown, /## Attendees\n- TBD/);
  });
});
