# Shared direct-function DOM reading

Use this one DOM-reading method for `/stats-fanpage` and `/auto-update-link`. Keep command scope, eligibility and decisions in the slash files; keep measurement scheduling/readiness in grid-readiness.md.

## Execution models

| Runtime | DOM reads | Scheduling |
|---|---|---|
| Playwright tab (`tab.playwright.evaluate`) | `createDirectDomReader`, measurement adapters, bundled scanner | `createStatsPacedGridAdapter` with `scanGridPage` / `runGridQueue` |
| Code Mode (`tools.browser.*`) | the same self-contained reader through the adapter below | the transport's own queue with per-tab pacer lanes; the bundled scanner is not used |

Pick the row that matches the available browser API; do not mix them.

## Shared reader

Use `createDirectDomReader` from `scripts/grid-browser-adapter.js`. It returns `readDom(reader, args)` and passes the original function object directly to `tab.playwright.evaluate(reader, args, options)`. The measurement adapter `createDirectGridAdapter` calls this same reader internally; `/auto-update-link` instantiates it directly, without a grid reader or a measurement request.

Define each DOM reader as a self-contained read-only function with an explicit return. Use only the current DOM and its serializable `args`; define parsing helpers inside that function. Pass selectors, canonical Page/Reel identity, exclusions and limits as data. Never capture orchestration variables or helper functions inside the page function. Ground selectors in the current interface; a benchmark's fixed ancestor depth or first matching avatar link is not a reusable comment-body selector.

Never pass function source text, generated JavaScript strings, `.toString()`, `eval`, or `new Function` as the DOM reader. Do not switch to locator evaluation, screenshot OCR or accessibility text to collect the command's data. Accessibility/screenshot observations may ground selectors, diagnose errors or satisfy browser observation rules. Click, scroll, sorting and expansion still use supported UI actions outside the read-only function.

The reader rejects a missing return (`undefined`). Validate each command's expected result shape as well: null, a wrong shape, an absent region or an unqualified author must not become zero, an empty Page or a confirmed no-link result. Use explicit observed loading/empty/completed states. Keep temporary DOM observations outside the fixed report schema.

## Code Mode transport (OpenCode executor)

When the executor exposes browser tools (`tools.browser.navigate/evaluate/wait/press/files`) instead of a Playwright tab object, adapt one tab per worker:

```js
const tab = {playwright: {evaluate: (reader, args) =>
  tools.browser.evaluate({tabID, script: `(${reader.toString()})(${JSON.stringify(args)})`})}};
```

This serialized envelope is the single exception to the no-source-text rule: it carries the original self-contained reader, never generated, concatenated or user-derived code. Navigation, waits and key presses call the matching browser tools and stay inside that tab's pacer lane.

For `/stats-fanpage` on this transport, use the packaged [Code Mode runner/reader](stats-code-mode-runner.md) (`assets/stats-code-runner.js` + `assets/stats-code-reader.js`) instead of writing another reader or queue. The reader returns `cards` (`id`, `url`, `views`, `viewsText`, `observedAt`, `slot`, `domOrder`), `pageName`, `followers`, `explicitEmpty` and `accessBlock`. Commit immediately: five readable cards, the 1–4 visible cards as `short-grid-unconfirmed`, or zero with `explicitEmpty`; never scroll to fill the quota. `gridEnded`, `gridEndEvidence` and `pendingNextReel` are optional here because this transport deliberately does not confirm list end. Buffer at most `statsBatchPages` results, download them once as a Blob, read the server path through the browser file API, and append them with `scripts/snapshot-journal.js`; never retype IDs or Views.

For `/auto-update-link` on this transport, use the packaged [link Code Mode runner/reader](link-code-mode-runner.md) (`assets/link-code-runner.js` + `assets/link-code-reader.js` + `scripts/url-rules.js`) instead of writing another comment reader or worker loop. Pass retained tab IDs, the stored `☣️` candidates and the prior `link-checkpoint.json`; the runner fetches the packaged reader/URL rules, keeps reads read-only, applies author qualification and `pageCommentLinkDecision` on returned data, opens/expands/loads comments only through supported UI actions, and returns bounded-batch results plus the updated checkpoint to persist after each call. On a Playwright `tab` runtime, require `readActiveReel` from the packaged reader and pass it through `createDirectDomReader`; do not serialize a new DOM function.

## Load the scanner in Cloud Browser

Use the CommonJS scripts through `require` in the executor when it can operate the browser. For a separate browser controller that uses native `import()`, build the self-contained ES module once in the executor:

```sh
node scripts/build-browser-scanner.js RUN_DIRECTORY/fb-browser-scanner.mjs
```

Import the generated module in the browser **controller**, through a module path or URL supported by that runtime. If it supports data-URL modules and uses a separate filesystem, `node scripts/build-browser-scanner.js --data-url` emits the exact same module for that import. Verify the required named exports are functions in the controller before dispatch. Use `rules` from this module, `createDirectDomReader` for link-only, `createDirectGridAdapter` and `runGridQueue` for the base measurement queue, and `createStatsPacedGridAdapter` with `createStatsActionPacer`, `createStatsTabPacer`, `createStatsPacerController`, and `runGridQueue` for stats. Wire the same DOM function and structured args into those factories.

An empty namespace (`exports=[]`, `defaultType=undefined`) from importing a raw CommonJS script is a scanner-loading error. Switch to the built module and retry the import using the same tabs. If the generated module still fails, record the module/controller error and which exports are missing. Keep module loading out of `tab.playwright.evaluate`.

Build from the current skill before a new stats run. Use a fresh module path for a new run in a persistent browser controller so an earlier import cannot supply stale code. Resume a stopped run with the same journal and rules. If an earlier run used a stale reader or scanner, rebuild and rebind the corrected reader before retrying its deferred Pages.

For stats, smoke-test a Page with 1–4 visible readable Reels when available. Use the actual reader and paced adapter, and verify that the initial aggregate read reports `gridConfirmed: true` and `pendingNextReel: false`. The scanner should commit that visit in one read even when `gridEndEvidence` is absent. Keep the smoke-test result in the run checkpoint. If a ready short grid defers, inspect these two fields and the captured card IDs and Views before dispatching the rest of the queue.

## Capabilities and timing

For `/stats-fanpage`, apply the complete-Page override in `grid-readiness.md`: require full Reel IDs plus Views and immediately commit a confirmed grid of 1–4 readable cards with no pending target. Reserve the bounded per-worker readiness wait outside the tab's pacer lane for unresolved grid states. Only errors/timeouts enter recovery; ordinary loading stays on its tab. This takes precedence over general missing-field retry wording below. Keep other commands unchanged.

Bind a supported tab exposing `playwright.evaluate`; omission of a value from accessibility text does not establish that DOM evaluation is unavailable. If the selected browser truly lacks this documented method, report that concrete limitation and preserve prior reports.

Use `gridOperationTimeoutMs` from the current rules for supported native timeouts. Set `evaluateTimeoutSupported: false` only when the documented evaluate API lacks timeout options. For navigation documented only as `goto(url)`, await its returned promise without invented options; missing optional timeout support alone does not block a scan. Do not add detached operations, load-state gates or uncancelled timer races. Do not add fixed sleeps except the configured pacing: the `/stats-fanpage` `statsActionPauseMs`, the `statsZeroGridWaitMs` zero-card wait and the readiness waits from `grid-readiness.md`; and for `/auto-update-link` the `linkActionPauseMs` gaps plus condition polling at `uiPollIntervalMs` bounded by `commentRenderTimeoutMs`. These occur outside the read-only DOM function, before retries, reloads and Page/Reel navigation. The initial grid read after navigation remains immediate. Retry actual missing fields or completed errors under references/retry-policy.md until success or official skip; per-operation timeouts and local pass limits never impose a total retry cap.

If interruption leaves an operation's completion uncertain, stop reassigning that tab until its live state is reconciled. In the measurement runtime, signal `operationUnsettled: true` to stop dispatch and drain other active work. Apply the same no-overlap rule to `/auto-update-link` workers.

Pass the DOM reader itself as a function in either runtime. Record measured read time separately from navigation, comment loading, sorting or expansion; a read-only benchmark does not establish an end-to-end speed multiplier.
