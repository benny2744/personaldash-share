import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createReportAudio } from './reportAudio.js';
import { getSharedAudioContext } from './audioUnlock.js';

class TestContext {
  constructor() { this.state = 'running'; this.destination = {}; this.startTime = Date.now(); }
  get currentTime() { return (Date.now() - this.startTime) / 1000; }
  async decodeAudioData() { return { length: 6, sampleRate: 100, getChannelData: () => new Float32Array([0, 0, 0, 0, 0, 0.3]) }; }
  createBufferSource() {
    const node = { connect() {}, disconnect() {}, start(time, offset) { node.started = true; node.offset = offset; }, stop() { node.stopped = true; node.onended?.(); } };
    this.sources ||= [];
    this.sources.push(node);
    return node;
  }
  async close() { this.state = 'closed'; }
}

afterEach(async () => {
  await getSharedAudioContext()?.close();
  delete globalThis.AudioContext;
  delete globalThis.fetch;
});

describe('prepared report finding audio', () => {
  it('sends only the provided finding, caches it, and plays through the shared context', async () => {
    globalThis.AudioContext = TestContext;
    const calls = [];
    globalThis.fetch = async (url, request) => {
      calls.push({ url, request });
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(10) };
    };
    const audio = createReportAudio();
    assert.ok(await audio.prepare('amber', 'The answer is 43.'));
    assert.ok(await audio.prepare('amber', 'The answer is 43.'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/hermes/speak');
    assert.deepEqual(JSON.parse(calls[0].request.body), { text: 'The answer is 43.', reportFinding: true });
    assert.equal(await audio.play('amber'), true);
    assert.equal(getSharedAudioContext().sources[0].started, true);
    assert.ok(Math.abs(getSharedAudioContext().sources[0].offset - 0.035) < 1e-9);
    audio.close();
    assert.equal(getSharedAudioContext().sources[0].stopped, true);
    assert.equal(await audio.play('amber'), false);
  });

  it('does not mark a report as played when synthesis fails or there is no finding', async () => {
    globalThis.AudioContext = TestContext;
    globalThis.fetch = async () => ({ ok: false });
    const audio = createReportAudio();
    assert.equal(await audio.prepare('amber', 'The answer is 43.'), false);
    assert.equal(await audio.play('amber'), false);
    globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(10) });
    assert.ok(await audio.prepare('amber', 'The answer is 43.'), 'failed preparations can be retried');
    assert.equal(await audio.prepare('empty', ''), false);
    assert.equal(await audio.prepare('long', 'a'.repeat(241)), false);
    audio.close();
  });
});
