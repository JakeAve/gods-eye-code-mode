# "What's happening here?" brief

A complete `execute` script: resolve a place, then ask every other source at once and
return a short summary per source. Paste it into the `execute` tool and edit the header.

Set exactly one of the three place constants:

- `PLACE`: free text, resolved with `photon.search`.
- `POINT`: `{ lat, lon }`, named with `photon.reverse` (the name feeds the news query).
- `BBOX`: `[west, south, east, north]`; its centre is used as the point.

`RADIUS_KM` sizes the search area and `HOURS` the look-back window.

Each source comes back as `{ ok, n, timedOut, top3 }` or `{ error }`. A slow source is
`timedOut: true` with no features, not an error. A missing key (`firms`, `ais`) or a
US-only source (`nws`, `nifc`) outside the US shows up as an error or an empty list; the
rest of the brief still returns. Calling `ais` adds up to `ais.windowMs` (default 10 s)
to the run, and GDACS is often slower than the op timeout and then shows as `timedOut`;
once a call succeeds, later ones reuse its list for 15 minutes.

```js
const PLACE = "Paradise, California";
const POINT = null;
const BBOX = null;
const RADIUS_KM = 50;
const HOURS = 24;

// 1. Resolve the place to a point, a name and a country.
let center;
let place;
if (PLACE) {
  const hit = (await photon.search({ query: PLACE, limit: 1 })).features[0];
  if (!hit) throw new Error("photon found no match for " + PLACE);
  const [lon, lat] = hit.geometry.coordinates;
  center = { lat, lon };
  place = hit.properties;
} else {
  center = POINT ?? { lat: (BBOX[1] + BBOX[3]) / 2, lon: (BBOX[0] + BBOX[2]) / 2 };
  // The name only feeds the news query, so a geocoder failure must not sink the brief.
  place = await photon.reverse(center).then(
    (r) => r.features[0]?.properties ?? {},
    () => ({}),
  );
}
const bbox = BBOX ?? geo.bboxAround(center, RADIUS_KM);
const days = Math.max(1, Math.ceil(HOURS / 24));
// Plain "name, state, country" text (state when photon has one): the bridge refuses
// anything URL-shaped.
const label =
  [place.name, place.state, place.country].filter(Boolean).join(", ") || PLACE || "news";

// 2. Every other source at once. A failure or timeout affects only its own entry.
// Nearest traffic cameras come from the camera ops (see `search`), not this script.
const calls = {
  openmeteo: openmeteo.current(center),
  usgs: usgs.query({ ...center, radiusKm: RADIUS_KM, sinceHours: HOURS }),
  firms: firms.hotspots({ bbox, days: Math.min(5, days) }),
  nws: nws.alerts(center),
  nifc: nifc.perimeters({ bbox }),
  gdacs: gdacs.events({ ...center, radiusKm: RADIUS_KM, country: place.country }),
  // EONET's days filters on each event's geometry dates, so a short window drops open
  // events that started earlier; the default (30) keeps them.
  eonet: eonet.events({ bbox }),
  adsb: adsb.aircraft({ ...center, radiusKm: Math.min(463, RADIUS_KM) }),
  ais: ais.vessels({ bbox }),
  news: news.search({ query: label, days: Math.min(30, days), limit: 10 }),
};
const keys = Object.keys(calls);
const settled = await Promise.allSettled(Object.values(calls));

// 3. Trim each result so the whole brief stays small.
const summarize = (r) => ({
  ok: true,
  n: r.features.length,
  timedOut: r.timedOut === true,
  top3: r.features.slice(0, 3).map((f) => ({ title: f.properties.title, time: f.properties.time })),
});
const sources = {
  photon: { ok: true, n: 1, timedOut: false, top3: [{ title: place.title ?? label, time: null }] },
};
keys.forEach((k, i) => {
  const s = settled[i];
  sources[k] =
    s.status === "fulfilled"
      ? summarize(s.value)
      : { error: String(s.reason?.message ?? s.reason) };
});
return { place: { label, ...center }, bbox, sources };
```
