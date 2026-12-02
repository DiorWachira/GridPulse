/**
 * GridPulse weather coupling, diurnal curves and crisis scenarios.
 *
 * Live weather comes from the key-free Open-Meteo forecast API. `hourly` is requested next to
 * `current`, so scrubbing to 13:00 uses the 13:00 forecast even if it is midnight in the city.
 */

export const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';
export const FETCH_TIMEOUT_MS = 8000;
const FIELDS = 'temperature_2m,cloud_cover,shortwave_radiation';

/** Hourly load shape per customer class (index = hour, 1.0 = the node's baseMw). */
export const CURVES = {
  RESIDENTIAL: [0.46, 0.42, 0.4, 0.4, 0.43, 0.53, 0.68, 0.74, 0.66, 0.6, 0.58, 0.58, 0.6, 0.59, 0.58, 0.6, 0.66, 0.78, 0.94, 1.04, 1.03, 0.92, 0.74, 0.57],
  COMMERCIAL: [0.38, 0.36, 0.35, 0.35, 0.37, 0.44, 0.56, 0.74, 0.9, 0.98, 1.0, 1.0, 0.98, 0.99, 1.0, 0.98, 0.94, 0.86, 0.76, 0.7, 0.64, 0.56, 0.48, 0.42],
  CRITICAL_LOAD: [0.82, 0.81, 0.8, 0.8, 0.81, 0.84, 0.89, 0.94, 0.98, 1.0, 1.0, 1.0, 0.99, 0.99, 0.99, 0.98, 0.97, 0.96, 0.95, 0.94, 0.92, 0.89, 0.86, 0.84],
  SUBSTATION: [0.48, 0.45, 0.44, 0.44, 0.46, 0.54, 0.66, 0.76, 0.8, 0.82, 0.82, 0.82, 0.82, 0.82, 0.82, 0.82, 0.84, 0.88, 0.94, 0.97, 0.94, 0.84, 0.69, 0.55],
  EV: [0.22, 0.16, 0.12, 0.1, 0.1, 0.14, 0.2, 0.24, 0.26, 0.26, 0.26, 0.28, 0.28, 0.28, 0.28, 0.32, 0.42, 0.6, 0.86, 1.0, 0.98, 0.84, 0.58, 0.34],
};

/** Cooling and heating sensitivity per °C outside the comfort band. */
const HVAC = { RESIDENTIAL: 0.014, COMMERCIAL: 0.02, CRITICAL_LOAD: 0.008, SUBSTATION: 0.012 };
const COMFORT = { cool: 23, heat: 14 };

export const SCENARIOS = {
  evening: {
    id: 'evening',
    title: 'Evening EV and peak cliff',
    time: '19:30',
    hour: 19.5,
    brief: 'Solar has set as EVs plug in. Every feeder to the suburbs is climbing at once.',
    modifiers: { evMult: 3.2, solarMult: 0, demandMult: { RESIDENTIAL: 1.12 } },
  },
  fire: {
    id: 'fire',
    title: 'Bulk transformer fire',
    time: '18:15',
    hour: 18.25,
    brief: 'A primary 220 kV circuit is lost and locked out. Reroute before the ring follows it.',
    modifiers: {},
  },
  cloud: {
    id: 'cloud',
    title: 'Sudden cloud-cover drop',
    time: '12:30',
    hour: 12.5,
    brief: 'Solar output falls 75% within seconds. Batteries must carry the gap while governors ramp.',
    modifiers: { solarMult: 0.25, clearSky: true },
  },
  heatwave: {
    id: 'heatwave',
    title: 'Heatwave HVAC overload',
    time: '15:00',
    hour: 15,
    brief: 'Cooling adds 35% to homes and offices. Transformers pass 100% and keep heating.',
    modifiers: { tempAdd: 9, demandMult: { RESIDENTIAL: 1.35, COMMERCIAL: 1.35 }, hvacOff: true },
  },
};

export function interpHourly(values, hour) {
  const h = ((hour % 24) + 24) % 24;
  const i = Math.floor(h);
  const t = h - i;
  return values[i] * (1 - t) + values[(i + 1) % 24] * t;
}

/** Clear-sky irradiance (W/m²) from hour and latitude-scaled peak: a half-sine between sunrise and sunset. */
export function clearSky(hour, { sunrise = 6.4, sunset = 18.5, peak = 950 } = {}) {
  if (hour <= sunrise || hour >= sunset) return 0;
  return peak * Math.sin((Math.PI * (hour - sunrise)) / (sunset - sunrise)) ** 1.2;
}

/** Kasten and Czeplak (1980): global irradiance falls with the 3.4th power of cloud fraction. */
export function cloudFactor(cloudPct) {
  const c = Math.min(1, Math.max(0, cloudPct / 100));
  return 1 - 0.75 * c ** 3.4;
}

export function fallbackWeather(net, reason = 'offline') {
  const c = net.climate;
  const temp = [];
  const cloud = [];
  const rad = [];
  for (let h = 0; h < 24; h++) {
    temp.push(c.meanC + c.swingC * Math.cos(((h - 15) / 24) * 2 * Math.PI));
    cloud.push(c.cloudPct);
    rad.push(clearSky(h, c) * cloudFactor(c.cloudPct));
  }
  return { source: 'simulated', reason, fetchedAt: null, current: null, hourly: { temp, cloud, rad } };
}

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const validSeries = (a) => Array.isArray(a) && a.length >= 24 && a.slice(0, 24).every(num);

/** Validate and normalise an Open-Meteo response. Throws when anything needed is missing. */
export function parseWeather(json) {
  const h = json?.hourly;
  if (!h || !validSeries(h.temperature_2m) || !validSeries(h.cloud_cover) || !validSeries(h.shortwave_radiation)) {
    throw new Error('Weather response is incomplete');
  }
  const c = json.current;
  const hasCurrent = c && num(c.temperature_2m) && num(c.cloud_cover) && num(c.shortwave_radiation) && typeof c.time === 'string';
  const stamp = hasCurrent ? /T(\d{2}):(\d{2})/.exec(c.time) : null;
  return {
    source: 'live',
    reason: null,
    fetchedAt: Date.now(),
    current: hasCurrent && stamp
      ? { hour: Number(stamp[1]) + Number(stamp[2]) / 60, temp: c.temperature_2m, cloud: c.cloud_cover, rad: c.shortwave_radiation }
      : null,
    hourly: {
      temp: h.temperature_2m.slice(0, 24),
      cloud: h.cloud_cover.slice(0, 24),
      rad: h.shortwave_radiation.slice(0, 24).map((v) => Math.max(0, v)),
    },
  };
}

export function weatherUrl(net) {
  const [lng, lat] = net.center;
  const q = new URLSearchParams({
    latitude: lat.toFixed(4),
    longitude: lng.toFixed(4),
    current: FIELDS,
    hourly: FIELDS,
    timezone: net.timezone,
    forecast_days: '1',
  });
  return `${OPEN_METEO}?${q}`;
}

/** Fetch live weather. Never rejects: on any failure it returns clearly labelled simulated weather. */
export async function fetchWeather(net, fetchImpl = globalThis.fetch) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(weatherUrl(net), { signal: ctl.signal });
    if (!res.ok) throw new Error(`Open-Meteo answered ${res.status}`);
    return parseWeather(await res.json());
  } catch (err) {
    return fallbackWeather(net, err?.name === 'AbortError' ? 'timed out' : err?.message || 'offline');
  } finally {
    clearTimeout(timer);
  }
}

/** Weather at an hour. Within 45 minutes of the live observation, the observation wins. */
export function weatherAt(weather, hour) {
  const { hourly, current } = weather;
  const w = { temp: interpHourly(hourly.temp, hour), cloud: interpHourly(hourly.cloud, hour), rad: interpHourly(hourly.rad, hour), observed: false };
  if (current) {
    const d = Math.abs(((hour - current.hour + 36) % 24) - 12);
    if (d <= 0.75) return { temp: current.temp, cloud: current.cloud, rad: Math.max(0, current.rad), observed: true };
  }
  return w;
}

/** Environment for the solver at an hour, with an optional scenario. `ramp` 0–1 fades the scenario in. */
export function envAt(net, weather, hour, scenarioId = null, ramp = 1) {
  const w = weatherAt(weather, hour);
  const mod = scenarioId ? SCENARIOS[scenarioId].modifiers : {};
  // The cloud drill starts from a clear sky, so it is the same test whatever today's weather is.
  if (mod.clearSky) {
    w.rad = clearSky(hour, net.climate);
    w.cloud = 100 * Math.min(1, ((1 - mod.solarMult) * ramp) / 0.75) ** (1 / 3.4);
    w.observed = false;
  }
  const mix = (target, base = 1) => base + ((target ?? base) - base) * ramp;
  const tempC = w.temp + (mod.tempAdd || 0) * ramp;
  // A scenario that states its own demand rise replaces the weather-driven HVAC term.
  const hvacTemp = mod.hvacOff ? w.temp : tempC;
  const over = Math.max(0, hvacTemp - COMFORT.cool) + Math.max(0, COMFORT.heat - hvacTemp);
  const hvac = {};
  const curve = {};
  const demandMult = {};
  for (const type of Object.keys(HVAC)) {
    hvac[type] = HVAC[type] * over;
    curve[type] = interpHourly(CURVES[type], hour);
    demandMult[type] = mix(mod.demandMult?.[type]);
  }
  // Panels lose about 0.4% per °C of cell temperature above 25 °C; cells run about 25 °C over ambient in full sun.
  const cell = tempC + 25 * (w.rad / 1000);
  const derate = 1 - 0.004 * Math.max(0, cell - 25);
  const solarPu = Math.min(1, Math.max(0, (w.rad / 1000) * derate)) * mix(mod.solarMult);
  return {
    hour,
    tempC,
    cloudPct: w.cloud,
    irradiance: w.rad,
    observed: w.observed,
    solarPu,
    curve,
    hvac,
    demandMult,
    evCurve: interpHourly(CURVES.EV, hour),
    evMult: mix(mod.evMult),
  };
}
