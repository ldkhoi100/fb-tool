'use strict';

// Keep this factory dependency-free so browser orchestration can load it exactly.
function createGridScanner({rules, selectCards, snapshotAction, now}) {
  const clock = now || (() => performance.now());
  const readable = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

  // Stats opt-in: one visit holds its tab until complete or a real error/deadline.
  async function scanStatsPage(adapter, page) {
    const started = clock();
    const captured = new Map();
    const timing = {navigationMs: 0, readMs: 0, readCount: 0, totalMs: 0};
    let followers = null;
    let pageName = '';
    const completeCard = card => readable(card.views) && /^\d+$/.test(String(card.id || ''));
    const finish = (kind, extra = {}) => ({page, kind, followers, observedAt: new Date().toISOString(),
      ...(pageName && kind !== 'deferred' && {pageName}),
      cards: selectCards([...captured.values()]).filter(completeCard),
      resume: null, errors: [], timing: {...timing, totalMs: clock() - started}, ...extra});
    let phase = 'navigation';
    let step = clock();
    try {
      await adapter.navigate(page);
      timing.navigationMs = clock() - step;
      // Navigation has its own awaited completion; the readiness budget starts here.
      const deadline = clock() + rules.gridOperationTimeoutMs;
      let initial = true;
      let lastSnapshot = null;
      while (true) {
        const excludeSlots = [...captured.values()].filter(completeCard).map(card => card.slot);
        const request = {initial, excludeSlots,
          fields: ['unresolved-grid', 'grid-confirmation', 'pending-target', 'reel-id', 'views', 'grid-end', 'official-panel'],
          followersOptional: true, waitForFollowers: false};
        if (!initial) {
          phase = 'readiness';
          const timeoutMs = deadline - clock();
          if (timeoutMs <= 0) throw new Error('Stats readiness timeout: unresolved grid, Reel ID/Views or empty state');
          const ready = await adapter.waitForStatsGrid(page, {...request, timeoutMs, lastSnapshot});
          if (ready === false || clock() >= deadline) throw new Error('Stats readiness timeout: unresolved grid, Reel ID/Views or empty state');
        }
        phase = 'read'; step = clock();
        let snapshot;
        try { snapshot = await adapter.read(page, request); }
        finally { timing.readMs += clock() - step; timing.readCount++; }
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('Invalid stats grid snapshot');
        if (snapshot.accessBlockMessage) {
          const error = Object.assign(new Error(String(snapshot.accessBlockMessage)), {accessBlocked: true});
          adapter.stopStatsRun?.(error);
          throw error;
        }
        if (snapshot.unavailableMessage) {
          const message = String(snapshot.unavailableMessage);
          if (/Trang này hiện không hiển thị|This Page (?:isn't|is not) available(?: right now)?/i.test(message)) throw new Error(message);
          captured.clear();
          return finish('skipped', {reason: 'unavailable', message});
        }
        if (snapshot.identityMismatch) { captured.clear(); throw new Error('Stats Page identity mismatch'); }
        if (clock() >= deadline) {
          phase = 'readiness';
          throw new Error('Stats readiness timeout: extraction completed after the readiness deadline');
        }
        if (typeof snapshot.pageName === 'string' && snapshot.pageName.trim()) pageName = snapshot.pageName.trim();
        if (readable(snapshot.followers) && followers === null) followers = snapshot.followers;
        for (const card of snapshot.cards || []) {
          if (card.slot === undefined || card.slot === null) throw new Error('Adapter must supply a stable card slot');
          // Normalize a permalink to its full ID before deciding completeness.
          const normalized = selectCards([{...card, pinned: false}])[0];
          const next = {...card, id: normalized?.id || null};
          const old = captured.get(card.slot);
          if (old?.id && next.id && old.id !== next.id) { captured.clear(); throw new Error('Stats Reel identity changed within a card slot'); }
          if (!old || !completeCard(old)) captured.set(card.slot, next);
        }
        const selected = selectCards([...captured.values()]);
        const allComplete = selected.every(completeCard);
        const full = selected.length >= rules.reelsPerPage && allComplete;
        const ended = snapshot.gridEnded === true && typeof snapshot.gridEndEvidence === 'string' && snapshot.gridEndEvidence.trim().length > 0;
        const short = selected.length > 0 && allComplete && ended && !snapshot.pendingNextReel;
        const empty = selected.length === 0 && snapshot.explicitEmpty === true && !snapshot.pendingNextReel;
        if (full || short || empty) return finish('committed', {reason: full ? 'limit' : short ? 'short-grid' : 'empty'});
        if (snapshot.gridConfirmed === true && snapshot.pendingNextReel === false && snapshot.explicitEmpty !== true
            && selected.length > 0 && selected.length < rules.reelsPerPage && allComplete) {
          return finish('committed', {reason: 'short-grid-unconfirmed'});
        }
        lastSnapshot = snapshot;
        initial = false;
      }
    } catch (error) {
      if (error.operationUnsettled || error.accessBlocked) throw error;
      if (phase === 'navigation') timing.navigationMs = clock() - step;
      return finish('deferred', {reason: phase === 'readiness' ? 'readiness-error' : phase + '-error',
        errors: [{phase, message: String(error.message || error)}]});
    }
  }

  async function scanGridPage(adapter, page, resume) {
    if (adapter.completeStatsPage) {
      const result = await scanStatsPage(adapter, page);
      if (result.kind === 'committed' && adapter.readStatsPageName) {
        const started = clock();
        result.nameCheck = await adapter.readStatsPageName(page);
        result.timing.nameCheckMs = clock() - started;
        result.timing.totalMs += result.timing.nameCheckMs;
      }
      return result;
    }
    const started = clock();
    const captured = new Map(resume?.cards || []);
    let followers = resume?.followers ?? null;
    const timing = {navigationMs: 0, readMs: 0, readCount: 0, totalMs: 0};
    const errors = [];
    const finish = (kind, extra = {}) => ({
      page, kind, followers, cards: selectCards([...captured.values()]).filter(c => readable(c.views)),
      resume: {cards: [...captured], followers}, errors,
      timing: {...timing, totalMs: clock() - started}, ...extra
    });
    let step = clock();
    try { await adapter.navigate(page); }
    catch (error) {
      if (error.operationUnsettled) throw error;
      timing.navigationMs = clock() - step;
      errors.push({phase: 'navigation', message: String(error.message || error)});
      return finish('deferred', {reason: 'navigation-error'});
    }
    timing.navigationMs = clock() - step;
    // Initial read plus bounded rereads driven only by missing grid fields.
    for (let attempt = 0; attempt <= rules.retryLimit; attempt++) {
      step = clock();
      let snapshot;
      try {
        snapshot = await adapter.read(page, {
          initial: !resume && attempt === 0,
          excludeSlots: [...captured.values()].filter(c => readable(c.views)).map(c => c.slot),
          fields: ['unresolved-grid', 'official-panel'], followersOptional: true, waitForFollowers: false
        });
      } catch (error) {
        if (error.operationUnsettled) throw error;
        errors.push({phase: 'read', message: String(error.message || error)});
      } finally {
        timing.readMs += clock() - step;
        timing.readCount++;
      }
      if (!snapshot) continue;
      if (snapshot.unavailableMessage) {
        const message = String(snapshot.unavailableMessage);
        // The Page-not-displaying panel explicitly describes a technical failure.
        // Yield it to persistent recovery; only the other content panel is terminal.
        if (/Trang này hiện không hiển thị|This Page (?:isn't|is not) available(?: right now)?/i.test(message)) {
          captured.clear(); followers = null;
          errors.push({phase: 'official-panel', message});
          return finish('deferred', {reason: 'temporary-page-panel', message});
        }
        return finish('skipped', {reason: 'unavailable', message});
      }
      if (snapshot.identityMismatch) {
        captured.clear(); followers = null;
        return finish('deferred', {reason: 'identity-mismatch'});
      }
      // An unreadable region must not erase previous pending-next evidence.
      if (!Array.isArray(snapshot.cards) && !snapshot.explicitEmpty && typeof snapshot.pendingNextReel !== 'boolean') continue;
      if (readable(snapshot.followers) && followers === null) followers = snapshot.followers;
      for (const card of snapshot.cards || []) {
        if (card.slot === undefined || card.slot === null) throw new Error('Adapter must supply a stable card slot');
        const old = captured.get(card.slot);
        if (!old || !readable(old.views)) captured.set(card.slot, {...card});
      }
      const selected = selectCards([...captured.values()]);
      const cards = selected.filter(c => readable(c.views));
      const pending = Boolean(snapshot.pendingNextReel) || selected.some(c => !readable(c.views));
      const action = snapshotAction({reelCount: cards.length, pendingNextReel: pending, explicitEmpty: Boolean(snapshot.explicitEmpty)});
      if (action === 'commit') return finish('committed', {reason: cards.length >= rules.reelsPerPage ? 'limit' : cards.length ? 'short-grid' : 'empty'});
    }
    return finish('deferred', {reason: 'unresolved-grid'});
  }

  async function runGridQueue(pages, adapters, {onCommit = () => {}, onAttempt = () => {}, holdWorkerForCommit = false, checkpoint = null, onCheckpoint = null, onSnapshot = null, maxVisits = Infinity} = {}) {
    if (!adapters.length) throw new Error('No usable browser workers');
    if (onSnapshot && onCheckpoint) throw new Error('Use one persistence callback: onSnapshot or onCheckpoint');
    if (!(maxVisits > 0)) throw new Error('maxVisits must be positive');
    const identity = page => typeof page === 'string' ? page : String(page.pageId || page.id || page.url);
    const scope = pages.map(identity);
    if (new Set(scope).size !== scope.length) throw new Error('Duplicate Page identity');
    if (checkpoint && JSON.stringify(checkpoint.scope) !== JSON.stringify(scope)) throw new Error('Checkpoint scope mismatch');
    const workers = adapters.slice(0, Math.min(rules.maxPageWorkers, pages.length));
    const started = clock();
    const saved = new Map((checkpoint?.results || []).map(result => [identity(result.page), result]));
    const results = new Map(pages.filter(page => saved.has(identity(page))).map(page => [page, saved.get(identity(page))]));
    const totals = new Map();
    for (const [page, result] of results) totals.set(page, {...result.timing, errors: result.errors || []});
    const pendingCommits = [];
    let unsettledError;
    let visits = 0;
    let queue = [...pages.filter(page => !results.has(page) || results.get(page)?.commitPending), ...pages.filter(page => results.get(page)?.kind === 'deferred')].map(page => ({page, resume: results.get(page)?.resume || null, linkOnly: Boolean(results.get(page)?.commitPending)}));
    let checkpointWrite = Promise.resolve();
    const persist = result => {
      // Freeze only the changed Page in the preferred journal path. Keep the
      // whole-checkpoint callback solely for compatibility with existing callers.
      const snapshot = JSON.parse(JSON.stringify(onSnapshot ? result : onCheckpoint ?
        {scope, results: pages.filter(page => results.has(page)).map(page => results.get(page))} : null));
      checkpointWrite = checkpointWrite.then(() => onSnapshot ? onSnapshot(snapshot) : onCheckpoint ? onCheckpoint(snapshot) : undefined);
      return checkpointWrite;
    };
    // null means persistent recovery; retryLimit bounds only local reads per visit.
    for (let recovery = 0; queue.length && (rules.pageRecoveryLimit === null || recovery <= rules.pageRecoveryLimit); recovery++) {
      let cursor = 0;
      const deferred = [];
      await Promise.all(workers.map(async adapter => {
        while (!unsettledError && cursor < queue.length && visits < maxVisits) {
          const job = queue[cursor++];
          visits++;
          if (job.linkOnly) {
            const result = results.get(job.page);
            await onCommit(result, adapter);
            result.commitPending = false;
            await persist(result);
            continue;
          }
          let result;
          try { result = await scanGridPage(adapter, job.page, job.resume); }
          catch (error) {
            unsettledError ||= error;
            break;
          }
          const old = totals.get(job.page) || {navigationMs: 0, readMs: 0, readCount: 0, totalMs: 0, errors: []};
          for (const key of ['navigationMs', 'readMs', 'readCount', 'totalMs']) old[key] += result.timing[key];
          const attempt = (old.recoveryCount ?? -1) + 2;
          old.recoveryCount = attempt - 1;
          old.errors.push(...result.errors.map(error => ({...error, attempt, outcome: result.kind, timing: {...result.timing}})));
          totals.set(job.page, old);
          result.timing = {...result.timing, navigationMs: old.navigationMs, readMs: old.readMs, readCount: old.readCount, totalMs: old.totalMs, recoveryCount: old.recoveryCount};
          result.errors = [...old.errors];
          if (holdWorkerForCommit && result.kind === 'committed') result.commitPending = true;
          results.set(job.page, result);
          // Persist diagnostics/checkpoints and yield progress during long recovery runs.
          await persist(result);
          await onAttempt(result, {attempt, actualWorkers: workers.length});
          if (result.kind === 'deferred') deferred.push({page: job.page, resume: result.resume});
          else if (result.kind === 'committed') {
            if (holdWorkerForCommit) {
              await onCommit(result, adapter);
              result.commitPending = false;
              await persist(result);
            }
            else pendingCommits.push(Promise.resolve(onCommit(result, adapter)).then(
              () => ({ok: true}), error => ({ok: false, error})
            ));
          }
        }
      }).map(task => task.catch(error => { unsettledError ||= error; })));
      if (unsettledError) break;
      queue = [...queue.slice(cursor), ...deferred];
      if (visits >= maxVisits) break;
    }
    for (const commit of await Promise.all(pendingCommits)) if (!commit.ok) throw commit.error;
    if (unsettledError) throw unsettledError;
    await checkpointWrite;
    return {results: pages.map(page => results.get(page)), checkpoint: {scope, results: pages.filter(page => results.has(page)).map(page => results.get(page))}, complete: !queue.length, actualWorkers: workers.length, wallMs: clock() - started};
  }
  return {scanGridPage, runGridQueue};
}

if (typeof module !== 'undefined' && module.exports) {
  const {rules, gridSnapshotAction} = require('./report-rules');
  const {selectGridCards} = require('./page-grid-rules');
  module.exports = {createGridScanner, ...createGridScanner({rules, selectCards: selectGridCards, snapshotAction: gridSnapshotAction})};
}
