// Single-flight per stage, with a shared reservation until the old runner exits.
export function createMeetingQueueWorker({ claim, run, onError }) {
  const activeJobs = new Set();
  const draining = new Map();
  const pending = new Set();

  function drain(stage) {
    if (draining.has(stage)) {
      pending.add(stage);
      return draining.get(stage);
    }
    const task = Promise.resolve().then(() => drainStage(stage));
    draining.set(stage, task);
    return task;
  }

  async function drainStage(stage) {
    try {
      do {
        pending.delete(stage);
        let job;
        while ((job = await claim(stage, activeJobs))) {
          try {
            await run[stage](job.id);
          } catch (error) {
            onError(error, stage, job.id);
          } finally {
            activeJobs.delete(job.id);
          }
          // The transcript is now claimable by the note lane.
          if (stage === 'asr') void drain('notes');
        }
      } while (pending.has(stage));
    } catch (error) {
      onError(error, stage);
    } finally {
      draining.delete(stage);
    }
  }

  return () => Promise.all([drain('asr'), drain('notes')]);
}