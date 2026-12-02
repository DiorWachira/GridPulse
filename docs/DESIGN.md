# GridPulse design

Approved 2026-12-03.

## Intent

A portfolio-grade, zero-build dispatch simulator that people want to star. You take the dispatcher's seat in Nairobi or San Francisco and have seconds to stop a cascade. Every number comes from a solver you can read.

**Goals:** real DC power flow; believable cascades; an optimizer that shows its reasons; live weather; opens from any static host.
**Non-goals:** AC power flow, voltage or reactive power, market dispatch, utility data.
**Anti-goals:** a dashboard that looks right but is faked; anything usable as a real attack map. Coordinates are real and approximate; topology, ratings and loads are invented.

## Approaches considered

| Approach | Trade-off | Verdict |
|---|---|---|
| MapLibre + deck.gl with a pure solver core | Two CDN scripts, but real geography and Node-testable physics | **Picked** |
| All-canvas map | No CDN, but loses real geography | Rejected |
| Solver in a worker | Adds messaging for a 26-node solve that takes well under a millisecond | Not needed |

## Decisions that differ from the brief

1. **Two clocks.** Protection, frequency and cooling run in real seconds (`dt = 0.1 s`). Time of day, battery energy and SAIDI run on a faster day clock (1, 5 or 15 sim-minutes per second). On one shared clock a 3 s relay would fire in 0.05 s.
2. **Frequency.** The brief's `df = (P_gen − P_load) / M` with `M = 2·H·S / f0`, plus governor droop, load damping and staged under-frequency load shedding, per island.
3. **Weather.** `current` plus `hourly`, so a scrub to 13:00 uses the 13:00 forecast even at midnight.
4. **Tier-1.** Never shed by the optimizer or by under-frequency relays. A severed line can still isolate a Tier-1 load; the log says so.
5. **Extra files.** Guide, scene, tests, 404 page, dev-only tooling.

## Art direction: "Right of Way"

**Structural analogue:** the control-room mimic board and the physics of the line itself.
**Emotional place:** standing under a transmission corridor at night. You hear the hum; the lights on the horizon are the people you are keeping on.

| Reference | What it becomes |
|---|---|
| Conductors lengthen and sag as they heat, and sagging lines touching trees were the common cause in the 2003 Northeast blackout ([FERC vegetation report](https://www.ferc.gov/sites/default/files/2020-05/veg-mgmt-rpt-final.pdf), [NERC](https://www.nerc.com:443/pa/rrm/ea/2003%20Blackout%20Final%20Report/ch5.pdf)) | **Sag spans:** each feeder row and tile foot is a catenary that droops with thermal loading |
| Vibrating-reed (Frahm) frequency meter ([Kenyon](https://physics.kenyon.edu/EarlyApparatus/Electricity/Frequency_Meter/Frequency_Meter.html), [Science Museum Group](https://collection.sciencemuseumgroup.org.uk/search/object_type/vibrating-reed-frequency-meters)) | **Reed meter:** tuned reeds; the one nearest grid frequency swings widest |
| Aerial marker balls, aviation orange, on the highest wire ([FAA-derived data sheet](https://flightlight.com/app/uploads/2016/09/Aerial-Marker-Balls.pdf)) | **Guide:** numbered marker balls on a sagging cable from card to target |
| Suspension insulators: longer strings for higher voltage | **Tier strings:** 3, 2 or 1 discs for Tier 1, 2 or 3 |
| High-performance HMI: muted base, colour kept for abnormal states ([ISA](https://blog.isa.org/the-high-performance-hmi)) | Quiet slate panels; amber and crimson appear only when something is wrong |
| Governor droop of 4–5 % ([Texas A&M ECEN 667](https://overbye.engr.tamu.edu/wp-content/uploads/sites/146/2019/11/ECEN667_2019_Lect11.pdf)); staged under-frequency shedding ([patent summary](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/11349309)) | Droop of 5 % and five UFLS stages |
| NN/g on push tutorials ([article](https://www.nngroup.com/articles/onboarding-tutorials/)) | Guide is opt-in, offered once, reopened with `?` |

**Palette (brief-mandated, one job each):** obsidian `#080c14` ground, hairline `#1e293b`, emerald `#10b981` energised, amber `#f59e0b` 75–99 %, crimson `#ef4444` ≥ 100 % or blackout, cyan `#06b6d4` renewables and storage. Aviation orange `#ff6a13` is the guide only. Dark only.

**Type:** Sofia Sans Condensed for words, Red Hat Mono for figures. **Shape:** galvanised-steel chamfers, no large radii, no blur. Pulses use a crisp halo ring rather than a blurred glow.

**Three planes:** the horizon city and receding pylons (back), panels (middle), a steel cross-arm with insulator strings breaking the map frame (front).

**Avoided (ledger):** KRONOSCOPE's plume and stamps, Bench's chassis and LEDs, DML's living Nairobi skyline, RouteGuard's chart palettes, paper/ink and serif + mono.
