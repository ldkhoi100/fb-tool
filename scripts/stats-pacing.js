'use strict';

// Shared stop controller for every stats tab lane. A block on one tab stops all.
function createStatsPacerController() {
  let stopped = null;
  return {
    assertActive() { if (stopped) throw stopped; },
    stop(error) { stopped ||= error || new Error('Stats run paused'); },
    get stopped() { return stopped; }
  };
}

// One lane per stats tab: each tab awaits its own pause and action completion,
// so up to maxPageWorkers navigations can be in flight at the same time.
function createStatsTabPacer({rules, wait, controller}) {
  if (!(rules?.statsActionPauseMs > 0) || typeof wait !== 'function') throw new Error('Pass statsActionPauseMs and an awaited timer');
  const shared = controller || createStatsPacerController();
  let tail = Promise.resolve();
  return {
    assertActive: () => shared.assertActive(),
    stop: error => shared.stop(error),
    run(action) {
      if (typeof action !== 'function') throw new TypeError('Pass an action function, not an already-started promise');
      const next = tail.then(async () => {
        shared.assertActive();
        await wait(rules.statsActionPauseMs);
        shared.assertActive();
        return await action();
      });
      // A completed failure must not bypass the pause or poison future retries.
      tail = next.catch(() => {});
      return next;
    }
  };
}

// Legacy single-lane pacer: one tab lane with its own controller.
function createStatsActionPacer({rules, wait}) {
  return createStatsTabPacer({rules, wait});
}

if (typeof module !== 'undefined' && module.exports) module.exports = {createStatsActionPacer, createStatsTabPacer, createStatsPacerController};

