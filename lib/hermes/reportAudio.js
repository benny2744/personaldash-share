import { getSharedAudioContext, unlockAudio } from './audioUnlock.js';

// Findings are prepared while Hermes reports are waiting, so opening a report
// does not have to wait for a speech synthesis request.
export function createReportAudio() {
  const findings = new Map();
  const requests = new Set();
  let source = null;
  let closed = false;

  async function prepare(id, text) {
    if (closed || typeof id !== 'string' || !id || typeof text !== 'string') return false;
    const finding = text.trim();
    if (!finding || finding.length > 240) return false;
    const existing = findings.get(id);
    if (existing?.text === finding) return existing.promise;
    existing?.controller.abort();
    const controller = new AbortController();
    requests.add(controller);
    const timeout = setTimeout(() => controller.abort(), 15000);
    const promise = (async () => {
      try {
        const response = await fetch('/api/hermes/speak', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          cache: 'no-store',
          body: JSON.stringify({ text: finding, reportFinding: true }),
          signal: controller.signal,
        });
        if (!response.ok || closed) return false;
        const context = getSharedAudioContext() || unlockAudio();
        if (!context) return false;
        const decoded = await context.decodeAudioData(await response.arrayBuffer());
        if (closed || !decoded?.length || !decoded.getChannelData(0).some((sample) => Math.abs(sample) > 0.002)) return false;
        return decoded;
      } catch {
        return false;
      } finally {
        clearTimeout(timeout);
        requests.delete(controller);
      }
    })();
    findings.set(id, { text: finding, controller, promise });
    promise.then((audio) => {
      if (!audio && findings.get(id)?.controller === controller) findings.delete(id);
    });
    while (findings.size > 20) {
      const oldest = findings.keys().next().value;
      findings.get(oldest).controller.abort();
      findings.delete(oldest);
    }
    return promise;
  }

  async function play(id, onEnd) {
    const entry = findings.get(id);
    if (!entry || closed) return false;
    const audio = await entry.promise;
    if (!audio || closed || findings.get(id) !== entry) return false;
    const context = getSharedAudioContext() || unlockAudio();
    if (!context) return false;
    try {
      if (context.state === 'suspended') await context.resume();
      if (context.state !== 'running' || closed) return false;
      source?.stop();
      const next = context.createBufferSource();
      source = next;
      next.buffer = audio;
      next.connect(context.destination);
      next.onended = () => {
        if (source === next) source = null;
        next.disconnect();
        onEnd?.();
      };
      const startedAt = context.currentTime;
      const samples = audio.getChannelData(0);
      const firstAudible = samples.findIndex((sample) => Math.abs(sample) > 0.002);
      const offset = Math.max(0, firstAudible / audio.sampleRate - 0.015);
      next.start(0, offset);
      await new Promise((resolve) => setTimeout(resolve, 50));
      return !closed && context.state === 'running' && context.currentTime > startedAt;
    } catch {
      return false;
    }
  }

  function close() {
    closed = true;
    requests.forEach((request) => request.abort());
    requests.clear();
    findings.clear();
    try { source?.stop(); } catch { /* Already stopped. */ }
    source = null;
  }

  return { prepare, play, close };
}
