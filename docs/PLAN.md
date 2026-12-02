# GridPulse Implementation Plan

> Executed natively in one session, task by task, with a review of the whole branch at the end.

**Goal:** A zero-build simulator of urban grid dispatch with a testable physics core.
**Architecture:** Pure ES modules under `js/engine` and `js/data` (no DOM) are driven by `js/main.js`, which feeds `js/map` and `js/ui`.
**Tech stack:** ES modules, MapLibre GL 4.7.1, deck.gl 8.9.35, Canvas 2D; `node --test` and Playwright for development only.
**Spec:** `docs/DESIGN.md` and the project brief.

## Global constraints

- No build step, no API keys. Third-party scripts pinned with SRI.
- Nairobi: 26 nodes, 38 feeders, 50 Hz. San Francisco: 24 nodes, 35 feeders, 60 Hz.
- Relay: > 105 % for 3.0 s trips. Tier-1 is never shed.
- Feeder colours: emerald < 75, amber 75–99, crimson ≥ 100, dim dashed when out.
- No console errors. No horizontal overflow at 390 px. Reduced motion respected.
- Commits: DiorWachira only, no AI trailers.

## Review focus (failure modes the brief does not cover)

1. Weather API offline, slow, or returning nulls → labelled simulated weather, never NaN.
2. Background tab for minutes → clock does not burst through relay timers.
3. Closing a tie between islands at different frequencies → refused by synchro-check, with a reason.
4. Tier-1 isolated by topology → reported, never hidden.
5. WebGL, CDN or tiles missing → schematic map still works; preset switch mid-crisis leaks no state.

## Tasks

### 1. Networks — `js/data/gridNetworks.js`, `tests/unit/networks.test.mjs`
- [ ] Produces `NETWORKS: { nairobi, sanfrancisco }`, each `{ id, name, f0, timezone, center, zoom, nodes, feeders }`
- [ ] Tests: exact counts, schema keys, unique ids, endpoints exist, connected with ties open, Tier-1 present
### 2. Solver — `js/engine/powerFlowSolver.js`, `tests/unit/solver.test.mjs`
- [ ] Produces `createGridState(net)`, `solve(state, env)`, `step(state, env, dtSec, dtMin)`, `setSwitch`, `setBreaker`, `setShed`, `setBess`, `rebalance`
- [ ] Tests: KCL at every bus, two parallel lines split by 1/x, trip at 3.0 s and not at 2.9 s, frequency falls on deficit, UFLS spares Tier-1, synchro-check, SAIDI arithmetic
### 3. Weather — `js/engine/weatherCoupler.js`, `tests/unit/weather.test.mjs`
- [ ] Produces `fetchWeather(net, fetchImpl)`, `fallbackWeather(net)`, `envAt(net, weather, hour, scenario)`, `SCENARIOS`
- [ ] Tests: hour mapping, nulls → fallback, night solar 0, scenario multipliers
### 4. Optimizer — `js/engine/gridOptimizer.js`, `tests/unit/optimizer.test.mjs`
- [ ] Produces `solveLpMin(c, A, b)`, `minCut(n, edges, s, t)`, `planStabilization(state, env)`, `applyPlan(state, plan)`, `peakShave(state, env, hour)`
- [ ] Tests: LP optimum and infeasible, min-cut on a known graph, every crisis on both grids ends with no overload and Tier-1 unshed, uncontrolled evening cascade does trip
### 5. Shell — `index.html`, `css/styles.css`, `js/ui/scene.js`
### 6. Map, chart, loop — `js/map/gridMapRenderer.js`, `js/ui/telemetryCharts.js`, `js/main.js`
### 7. Guide, help, 404 — `js/ui/guide.js`, `404.html`
### 8. Proof — `tests/e2e/app.spec.mjs`, screenshots, CI, Pages, README
