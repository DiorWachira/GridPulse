# GridPulse

**Urban microgrid, outage dispatch and EV load-balancing simulator.** Run a city grid in your browser, watch one overloaded line take the rest of the city down with it, then save it.

**Live demo:** https://diorwachira.github.io/GridPulse/

[![CI](https://github.com/DiorWachira/GridPulse/actions/workflows/ci.yml/badge.svg)](https://github.com/DiorWachira/GridPulse/actions/workflows/ci.yml)
![Zero build](https://img.shields.io/badge/build-none-0b1119)
![No API keys](https://img.shields.io/badge/API%20keys-none-0b1119)
[![MIT](https://img.shields.io/badge/licence-MIT-0b1119)](LICENSE)

![Evening peak in Nairobi: an unattended cascade blacks out the city, then the stabilizer rebuilds it](docs/screenshots/cascade.gif)

*The 19:30 evening drill with nobody at the desk. Feeders turn crimson, relays open after 3 seconds, the load jumps to parallel lines, and the city goes dark. The horizon lights in the header go out with their districts. Pressing S rebuilds the grid from its healthy equipment.*

Plain ES modules, no build step and no API keys. Any static server or GitHub Pages can host it.

---

## Contents

1. [The problem](#the-problem)
2. [Try it](#try-it)
3. [How it works](#how-it-works)
4. [The mathematics](#the-mathematics)
5. [The stabilizer](#the-stabilizer)
6. [Live weather](#live-weather)
7. [Design: "Right of Way"](#design-right-of-way)
8. [Testing](#testing)
9. [Run it and deploy it](#run-it-and-deploy-it)
10. [Data and limits](#data-and-limits)

---

## The problem

Fast-growing cities run their grids close to the limit. In Nairobi, national peak demand reached 2,439 MW in December 2025 against about 2,495 MW of firm capacity, and the peak falls between 18:00 and 22:00 ([Kenya Power](https://newsroom.kplc.co.ke/articles/kenya-power-records-new-countrys-energy-peak-demand-at-2439-mw)). Ageing transformers, solar that drops with each cloud, and EV charging stacked on the evening peak can push a single feeder past its rating.

When a line overheats it sags, and its protection relay opens it. Its power does not disappear: it moves onto the parallel lines, which may now be overloaded too. That domino is how a local problem becomes a blackout. In the 2003 Northeast blackout, sagging lines touching trees took out three 345 kV circuits and started the cascade ([FERC vegetation report](https://www.ferc.gov/sites/default/files/2020-05/veg-mgmt-rpt-final.pdf)).

A dispatcher has seconds to choose which batteries to discharge, which tie-switches to close and which districts to shed, while keeping hospitals and water plants on. GridPulse puts you in that seat, and shows its reasoning when it takes the seat itself.

## Try it

| | |
|---|---|
| ![Cascade under way](docs/screenshots/01-evening-cascade.png) | ![Rebuilt by the stabilizer](docs/screenshots/03-rebuilt.png) |
| *The situation line, pinned at the top, counts down the next relay. NGR-KAR has already tripped.* | *After S: everything healthy back in service, a small shed, frequency at nominal.* |
| ![San Francisco heatwave on auto-pilot](docs/screenshots/04-sf-heatwave-autopilot.png) | ![First-run guide](docs/screenshots/05-guide.png) |
| *San Francisco heatwave on auto-pilot. The inspector says why Financial District is on reduced supply.* | *Opt-in guide: a numbered aerial marker ball on a sagging cable.* |
| ![Help drawer](docs/screenshots/06-help.png) | ![Phone](docs/screenshots/07-phone.png) |
| *Help drawer (`?`): part tours, keyboard map, glossary.* | *390 px phone.* |

**Four crisis drills.** Each one sets the clock and breaks something:

| Drill | What happens |
|---|---|
| 19:30 Evening EV and peak cliff | Solar is gone, EV charging triples, homes peak. Unattended, Nairobi loses about 19 circuits and most of its load within 20 seconds. |
| 18:15 Bulk transformer fire | A 220 kV circuit faults and is locked out. Flow reroutes through 66 kV paths that cannot carry it. |
| 12:30 Sudden cloud-cover drop | Solar falls 75% from a clear sky. Batteries respond on droop while governors ramp. |
| 15:00 Heatwave HVAC overload | Cooling adds 35% to homes and offices. Commercial transformers pass 110% and keep heating. |

**How the page is laid out.** It scrolls, top to bottom, in the order you need things:

1. **Command bar** (sticky): the clock, Pause, a *situation line* that always says what is wrong and what to do next, Auto-pilot and **Stabilize grid**. It stays in reach wherever you are on the page.
2. **Crisis drills**, each with a one-line description of what it breaks.
3. **Meters**: the reed frequency meter, and seven tiles that each say in plain words what they measure.
4. **Map and inspector** side by side. Click anything on the map; the inspector names it, gives its status in a sentence, and puts a one-line explanation under every control.

**Map interactions.** The page scrolls past the map: zoom with **Ctrl + scroll** (⌘ on a Mac) and pan on a phone with two fingers, so the map never traps the page. Hovering lights up the line or node under the pointer, with a tooltip whose numbers keep updating and a loading bar. Clicking selects with a ripple and a breathing ring. Picking an asset from the list or the hottest lines glides the map to it if it is off screen, and **F** (or the corner button) fits the whole grid again. Colours and sizes ease between solver updates, flow pulses run at the display's frame rate, overlapping labels give way to the more important name, and switching city crossfades. Under reduced motion all of it is still and instant.
5. **Supply and demand** over 24 hours, with the time-of-day slider and day speed.
6. **Hottest lines** next to the **decision log**, which you can filter to the stabilizer, the relays, or your own actions.

![The whole desk, top to bottom](docs/screenshots/00-overview.png)

**What you can do:** open and close any breaker or line switch, shed 25, 50 or 100% of a district, set a battery anywhere from full charge to full discharge, island a battery sector, scrub through the day, or press **S** to stabilize and **A** for auto-pilot. Every action and every relay operation goes into the decision log.

| Key | Action |
|---|---|
| `Space` | Pause or run |
| `S` | Stabilize grid |
| `A` | Auto-pilot on or off |
| `1`–`4` | Start a drill (press again to end it) |
| `G` | Switch city |
| `?` | Guide and help |

Links keep the city, the hour and the drill, for example `#grid=nairobi&t=1170&drill=evening`.

## How it works

```
weather + hour ──► demand and solar per node ──► islands (BFS) ──► DC power flow per island
                                                                      │
          decision log ◄── stabilizer plan ◄── relays, frequency, UFLS ◄┘
```

| File | Job |
|---|---|
| [`js/data/gridNetworks.js`](js/data/gridNetworks.js) | Nairobi (26 nodes, 38 feeders, 50 Hz) and San Francisco (24 nodes, 35 feeders, 60 Hz) |
| [`js/engine/powerFlowSolver.js`](js/engine/powerFlowSolver.js) | Islands, DC load flow, thermal relays, frequency, under-frequency shedding, SAIDI/SAIFI, carbon |
| [`js/engine/gridOptimizer.js`](js/engine/gridOptimizer.js) | Dual simplex LP, Edmonds–Karp min cut, the stabilizer, peak shaving |
| [`js/engine/weatherCoupler.js`](js/engine/weatherCoupler.js) | Open-Meteo client, diurnal curves, solar and HVAC coupling, drills |
| [`js/map/gridMapRenderer.js`](js/map/gridMapRenderer.js) | MapLibre basemap, deck.gl layers, SVG schematic fallback |
| [`js/ui/telemetryCharts.js`](js/ui/telemetryCharts.js) | Scrolling 24-hour strip chart on canvas |
| [`js/ui/panels.js`](js/ui/panels.js), [`scene.js`](js/ui/scene.js), [`guide.js`](js/ui/guide.js) | Instruments, the corridor scene, the guide |
| [`js/main.js`](js/main.js) | The loop, state, drills and controls |

The engine has no DOM access, so the same code runs in the browser and under `node --test`.

**Two clocks.** Relays, frequency and conductor heating run in real seconds (`dt = 0.1 s`). Time of day, battery energy and SAIDI run 1, 5 or 15 sim-minutes per second. On a single fast clock, a 3-second relay would fire in 0.05 s and nobody could react.

## The mathematics

**DC power flow.** For each energised island, with one reference bus at θ = 0:

$$P = B\,\theta, \qquad B_{ii} = \sum_{j} \frac{1}{x_{ij}}, \quad B_{ij} = -\frac{1}{x_{ij}}, \qquad F_{ij} = \frac{\theta_i - \theta_j}{x_{ij}}$$

The reduced matrix is symmetric positive definite, so it is solved by Cholesky factorisation. Reactance is in per unit on a 100 MVA base. Any supply–demand imbalance is carried by sources in proportion to their inertia, so injections always sum to zero. A test checks Kirchhoff's current law at every bus for every hour of the day.

**Thermal relays.** `thermalLoadPct = |F| / thermalLimitMw × 100`. Above 105% a timer runs. At 3.0 s the relay opens and the island is solved again, so the flow moves onto parallel paths at once. Step-down transformers have the same protection. Faulted equipment locks out; equipment that tripped on overload can be reclosed.

**Frequency.** Each island integrates the brief's equation:

$$\frac{df}{dt} = \frac{P_{gen} - P_{load}}{M}, \qquad M = \sum \frac{2\,H\,S}{f_0} \quad (H = 5\ \text{s for bulk sources},\ 1\ \text{s for batteries})$$

Load falls 1.5% per 1% of frequency. Governors follow a 5% droop with a 1.2 s lag ([Texas A&M ECEN 667](https://overbye.engr.tamu.edu/wp-content/uploads/sites/146/2019/11/ECEN667_2019_Lect11.pdf)), and their schedule chases net load over 8 s. Batteries add a 2% fast droop. **Under-frequency relays** shed Tier 3 and then Tier 2 load in five stages, from 49.0 Hz (59.3 Hz on 60 Hz) in 0.3 Hz steps; Tier 1 is not on the scheme. Below 94% or above 104% of nominal, an island's sources disconnect and it goes dark. A dead section picked up by a source starts with governors at the load they pick up (black start).

**Reliability.** SAIDI is customer-minutes interrupted divided by total customers. SAIFI counts each interruption as it begins. A partial shed counts as that share of the district's customers.

**Carbon.** Each bulk source carries an invented supply-mix intensity in g/kWh (for example 24 for the Tana hydro import, 240 for the peninsula import). Solar is 41 g/kWh, the IPCC AR5 lifecycle median for rooftop PV. Battery discharge is counted when it was charged.

## The stabilizer

`planStabilization()` works on a copy of the grid and returns a plan plus its reasons. In order:

1. **Emergency islanding.** If frequency falls below 97.5% of nominal, battery sectors are cut free before the sources disconnect.
2. **Batteries.** Each battery is tried at 0, ±25, 50, 75 and 100% of its C-rate, and kept if it lowers the cost of the plan.
3. **Tie-switches.** Each normally open tie is tried, best first, up to three rounds. Closed ties can be opened again to stop loop flows.
4. **Restoration.** Healthy equipment that tripped comes back: everything at once when that is cheapest, then sources first, then pairs of lines that only help together.
5. **Minimum-cut islanding.** It is tried when shedding alone leaves overload behind, and kept only if it serves more customers.
6. **Surgical shed: a linear programme.** For every Tier 2 and Tier 3 load *i* it chooses shed *sᵢ* (MW):

$$\min \sum_i w_i\,s_i \quad \text{s.t.} \quad \left|F_\ell - \sum_i \mathrm{PTDF}_{\ell i}\, s_i\right| \le 0.97\,L_\ell, \quad \sum_i s_i \ge \text{shortfall}, \quad 0 \le s_i \le d_i$$

PTDFs come from one factorisation per island. The weights *w* are 1 for Tier 3 and 4 for Tier 2, rising with customers per MW, so the cheapest relief per customer goes first. Tier 1 loads are not variables, so no plan can shed them. Elastic columns with a large cost keep the LP feasible and measure any overload left over. It is solved by the dual simplex method, since every cost is non-negative and the all-slack basis starts dual feasible. The plan is checked on the true network and re-solved, up to four times.

**Minimum cut.** For islanding around a battery, the sector grows outward from the battery (Tier 1 first) until the battery is full. Then Edmonds–Karp finds the cut between the bulk sources and that sector, with each line's capacity set to the power it carries. The cut therefore interrupts as little power as possible. Any cut that would strand a Tier-1 load is refused.

**Every entry explains itself.** For example: *"SHED Lang'ata: shed 33% (33 MW). Tier 3. Cheapest way to relieve NGR-KAR."* If a broken line isolates a hospital, the log says that too.

**Auto-pilot** plans when any loading passes 98%, when frequency drifts more than 0.6%, or (every 5 s) when shed or tripped equipment could be released. When the grid is calm, it charges batteries on the midday solar surplus and spends the stored energy over 18:00–21:30.

A plan takes 12–23 ms in Node on the drills.

## Live weather

GridPulse calls the key-free [Open-Meteo forecast API](https://open-meteo.com/) for each city:

```
https://api.open-meteo.com/v1/forecast?latitude=-1.2921&longitude=36.8219
  &current=temperature_2m,cloud_cover,shortwave_radiation
  &hourly=temperature_2m,cloud_cover,shortwave_radiation&timezone=Africa/Nairobi&forecast_days=1
```

`hourly` is requested alongside `current`. At midnight the current reading is 0 W/m², which would zero the solar when you scrub to midday. Each hour therefore uses its own forecast, and the live observation is used only within 45 minutes of now.

- **Solar** = capacity × irradiance / 1000 W/m², derated 0.4% per °C of cell temperature above 25 °C.
- **Cooling and heating** add 0.8–2% of each load per °C outside 14–23 °C.
- **Offline**, slow (8 s timeout) or with missing fields, it falls back to a clear-sky curve, Kasten–Czeplak cloud attenuation and a seasonal temperature swing. The header then says *Simulated*. It never shows NaN.

## Design: "Right of Way"

The structural analogue is the control-room mimic board and the physics of the line itself. The emotional one is standing under a transmission corridor at night, where the lights on the horizon are the people you are keeping on. The brief fixed the palette. The world is built around it.

| Reference | What it became |
|---|---|
| Conductors lengthen and sag as they heat ([FERC](https://www.ferc.gov/sites/default/files/2020-05/veg-mgmt-rpt-final.pdf), [NERC 2003 report](https://www.nerc.com:443/pa/rrm/ea/2003%20Blackout%20Final%20Report/ch5.pdf)) | **Sag spans:** each row in *Most loaded spans* and each tile foot is a catenary that droops with thermal loading. The header conductors sag with the hottest span in the city. |
| The vibrating-reed (Frahm) frequency meter ([Kenyon College](https://physics.kenyon.edu/EarlyApparatus/Electricity/Frequency_Meter/Frequency_Meter.html), [Science Museum Group](https://collection.sciencemuseumgroup.org.uk/search/object_type/vibrating-reed-frequency-meters)) | **Reed meter:** 17 tuned reeds. Each reed's height is its resonance, 1/√(1+(Δf/0.13)²). |
| Aerial marker balls on the highest wire ([data sheet](https://flightlight.com/app/uploads/2016/09/Aerial-Marker-Balls.pdf)) | **Guide:** numbered marker balls on a sagging cable from card to target, with progress shown as balls on a span. |
| Suspension insulator strings | **Tier strings:** 3, 2 or 1 discs for Tier 1, 2 or 3 in the inspector. Insulators hang from the foreground cross-arm and from every span. |
| High-performance HMI: a quiet base, colour kept for abnormal states ([ISA](https://blog.isa.org/the-high-performance-hmi)) | Slate panels. Amber and crimson appear only when something is wrong. |
| Staged under-frequency shedding and governor droop ([patent summary](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/11349309), [ECEN 667](https://overbye.engr.tamu.edu/wp-content/uploads/sites/146/2019/11/ECEN667_2019_Lect11.pdf)) | Five UFLS stages and 5% droop, visible as *RELAY* lines in the log. |
| NN/g: pushed tutorials did not improve task performance ([NN/g](https://www.nngroup.com/articles/onboarding-tutorials/)) | The guide is **opt-in**, offered once, and reopened with `?` or the Guide key. |

**The world.** A night corridor drawn in SVG from the city's own data. Every cluster of lights on the horizon is a real load, placed by its longitude, and it dims and goes out as that district is shed or blacked out. Lattice towers recede to the horizon. A steel cross-arm with insulator strings breaks the top-left of the map frame. Panels are galvanised steel: a faint spangle texture and chamfered corners, with no blur or glow. Power-flow pulses use a crisp halo ring rather than a soft glow.

**Palette** (from the brief, one job each): obsidian `#080c14`, hairline `#1e293b`, emerald `#10b981` energised, amber `#f59e0b` 75–99%, crimson `#ef4444` ≥ 100% or dark, cyan `#06b6d4` solar and storage. Aviation orange `#ff6a13` is used only by the guide. The chart uses validated steps of the same hues (`#0d9b6c` bulk, `#2f9fd8` solar). The brief's emerald and cyan are too close for colour-blind readers, so they were adjusted for the chart and checked with a palette validator. Status is never colour alone: out-of-service lines are dashed, and every state is also written as text.

**Type.** Sofia Sans Condensed for words and Red Hat Mono for figures, with tabular numbers.

**Guide.** Twelve steps across the desk, opened from a one-time invitation. It has a cut-out veil (the target stays clickable), `n / N`, Back, Next and Finish, ×, keyboard ←/→/Esc, focus moved into the card with a focus trap, live announcements, and a card docked to the screen edge on phones. The help drawer holds part tours, a keyboard map, a glossary and a five-step "how it works".

**States.** Live and simulated weather, total blackout ("The city is dark. Press Stabilize grid to rebuild it…"), a schematic map when WebGL, the CDN or tiles fail, an empty decision log, a themed 404 ("No supply at this address"), and refusals with reasons: a faulted line, an unsynchronised close, or a battery with nothing to island.

## Testing

```powershell
npm test               # 45 unit tests, about 3 s
npx playwright test    # 20 browser tests
```

**Unit** (`node --test`): exact network sizes and schema; Kirchhoff's law at every bus at every hour; flow splitting by 1/x; relay at 3.0 s and not at 2.9 s; df/dt matching (P_gen − P_load)/M exactly; UFLS sparing Tier 1; frequency settling after a disturbance; synchro-check; locked-out faults; SAIDI and SAIFI arithmetic; battery energy and efficiency; battery microgrids curtailing solar; black start; LP optimum and infeasibility; min cut on a worked graph. Every drill on both cities is held by a prompt stabilizer with no trip and Tier 1 at 100%, and a collapsed city is rebuilt by a late one. The uncontrolled evening peak does cascade. Plans never touch the live grid and never shed Tier 1.

**End to end** (Playwright): cascade then rebuild; auto-pilot holding the evening peak; breaker, shed, battery and tie controls; a faulted line refusing to close; min-cut islanding; preset switch with no leaked state; scrubber, chart keyboard readout and table; live and offline weather; the guide (invite → steps → Esc → never shown again, and *Not now*); the help drawer; 390 px with no overflow and a docked guide; MapLibre and deck.gl starting with tiles blocked; the 404; the situation line, drill states, inspector heading and log filter; and a WCAG 2.2 AA audit with axe in calm, crisis and help states. Tests wait on the simulation clock, not wall time. CI runs both suites on every push.

## Run it and deploy it

```powershell
npm start              # http://localhost:4180, no install needed to run
```

Any static server works, for example `python -m http.server`. Opening `index.html` from disk does not, because browsers block ES modules on `file://`.

**GitHub Pages:**

1. Push the repository to GitHub.
2. Open *Settings → Pages*.
3. Choose *Deploy from a branch*, then `main`, then `/ (root)`.

There is no build step, and `404.html` is served for unknown paths. MapLibre GL 4.7.1 and deck.gl 8.9.35 load from jsDelivr with Subresource Integrity hashes, under a Content Security Policy that allows only the CDN, the basemap tiles and Open-Meteo.

**Screenshots:** `npm run screenshots` drives the real app with the live map (on the GPU, headless; set `GP_SOFTWARE=1` without one) and writes `docs/screenshots/`.

## Data and limits

- **Real places, invented network.** Substation names and coordinates are real and approximate. Topology, ratings, impedances, loads, customers, batteries and supply mixes are invented for simulation. GridPulse is not affiliated with Kenya Power, KETRACO, PG&E or any utility, and it must not be used for planning or operations.
- **DC power flow** ignores voltage, reactive power and losses. That is the standard screening approximation for transmission flows, not a substitute for AC analysis.
- **Frequency** is one aggregate model per island, not individual machine dynamics.
- **Basemap** © [OpenFreeMap](https://openfreemap.org), © [OpenMapTiles](https://openmaptiles.org), data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors. Weather by [Open-Meteo](https://open-meteo.com/) (CC BY 4.0).

MIT licence. See [LICENSE](LICENSE).
