# GridPulse

**Urban microgrid, outage dispatch and EV load-balancing simulator.**

> Status: in development. The design and plan are in [docs](docs).

## The problem

Fast-growing cities run their grids close to the limit. Ageing transformers, intermittent solar and an evening peak sharpened by EV charging can push a single feeder past its rating. When it trips, its load moves to the neighbouring lines, and they can trip too. A dispatcher has seconds to decide which feeders to shed, where to discharge batteries, and how to isolate a faulted substation.

GridPulse will let you take that seat, on two illustrative networks: Nairobi (50 Hz) and San Francisco (60 Hz).

## Planned

- DC power flow on the live network, with thermal limits, protection trips and cascading outages
- System frequency, SAIDI, critical-load uptime, load shed and carbon intensity
- Manual switching, load shedding and battery dispatch
- A stabilizer that uses batteries, tie-switches, priority-weighted shedding and minimum-cut islanding, and logs its reasons
- Live weather from [Open-Meteo](https://open-meteo.com/), coupled to solar output and demand
- MapLibre GL and deck.gl, plain ES modules, no build step and no API keys

## Data note

The networks will use real-world locations, but topology, ratings and loads are invented for simulation. GridPulse is not affiliated with any utility and must not be used for operations.
