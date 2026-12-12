# Acceptance application

Rights-cleared fixture for [`scripts/acceptance.mjs`](../../scripts/acceptance.mjs).
All files are original work by this repository and licensed under
Apache-2.0, the same license as the package. No third-party application code
is included.

The fixture is plain ES modules; no consumer transpilation is required. It
combines the scenarios the production acceptance checklist calls for:

- `src/counter.mjs` — class fields, a private field, a static counter and a
  getter (class state).
- `src/events.mjs` — nested arrow callbacks, object spread and
  `Object.entries` during aggregation.
- `src/race.mjs` — two timer-backed requests racing through `Promise.race`,
  plus `Promise.allSettled` with a rejection (asynchronous request race).
- `src/cycle-a.mjs` / `src/cycle-b.mjs` — a live-binding import cycle.
- `src/lazy.mjs` — a literal dynamic import chunk.
- `src/main.mjs` — the application entry that combines all scenarios.

`standalone/source-case.js` and `standalone/module-case.mjs` repeat the
import-free subset for the source API and Babel plugin entries. `native.mjs`
runs the original modules as the native control.

`expected.json` is the committed result of `node native.mjs`; the acceptance
run compares every execution entry point with it. `expected-standalone.json`
is the corresponding subset for the two standalone entries.
