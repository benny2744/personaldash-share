import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateAnalysis, contractFromAnalysis } from '../lib/meetingPipeline/analysis.js';

const directory = process.env.REVIEW_RESULTS;
assert.ok(directory, 'Set REVIEW_RESULTS to the directory of synthetic formatter results');

for (const mode of ['primary', 'fallback']) {
  const read = async (id) =>
    JSON.parse(await readFile(join(directory, `${mode}-${id}.json`), 'utf8'));

  const visit = await read('visit');
  assert.ok(visit.actions.some((item) => item.due_text === 'late April' && item.due === null));
  assert.equal((await read('advice')).actions.length, 0);

  const benchmark = await read('benchmark');
  assert.equal(benchmark.decisions.length, 0);
  assert.match(benchmark.summary, /six.week/i);

  const review = await read('review');
  assert.match(review.summary, /practice|repeated exposure/i);
  assert.equal(String(review.confidential), 'true');

  const briefing = await read('briefing');
  const actionItems = briefing.actions.map((item) => ({ ...item, quote: item.evidence.quote }));
  const analysis = validateAnalysis(
    { summary_en: briefing.summary, action_items: actionItems },
    {
      metadata: { type: 'Parent Comms' },
      vaultContext: {},
      cleanedTranscript: actionItems.map((item) => item.quote).join(' '),
    },
  );
  assert.match(analysis.summary_en, /permission slip/i);
  assert.match(analysis.summary_en, /## Resources Promised/);
  const items = contractFromAnalysis(analysis).action_items;
  assert.equal(items.length, 1);
  assert.match(items[0].title, /map/i);

  console.log(`${mode}: 5 synthetic formatter checks passed`);
}
