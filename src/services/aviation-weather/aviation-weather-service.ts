/**
 * @fileoverview Aviation Weather Center (AWC) Data API service.
 * Wraps aviationweather.gov/api/data with retry, timeout, and response normalization.
 * @module services/aviation-weather/aviation-weather-service
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { fetchWithTimeout, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { type AdvisoryParams, fetchAdvisoryProducts } from './advisory-products.js';
import { type AirmetParams, airmetNoContent, fetchAirmetProducts } from './airmet-products.js';
import { isUpstreamCapped } from './awc-limits.js';
import { awcBbox } from './bbox.js';
import { historyQuery } from './history-anchor.js';
import { metarRemarks } from './metar-remarks.js';
import { pirepClouds } from './pirep-clouds.js';
import { lowerIntensity, meetsIntensity, SupplementalPirepSchema } from './pirep-intensity.js';
import { enrichStationAirports } from './station-airports.js';
import { STATION_ALIAS_CODE, StationSnapshot } from './station-snapshot.js';
import { isSupportedState } from './supported-states.js';
import type {
  MetarCeilingType,
  NormalizedAdvisory,
  NormalizedCloudLayer,
  NormalizedIcingLayer,
  NormalizedMetar,
  NormalizedPirep,
  NormalizedPirepWind,
  NormalizedPresentWeather,
  NormalizedStation,
  NormalizedTaf,
  NormalizedTafCloudLayer,
  NormalizedTafPeriod,
  NormalizedTafWindShear,
  NormalizedTurbulenceLayer,
  RawCloudLayer,
  RawMetar,
  RawPirep,
  RawStationInfo,
  RawTaf,
  RawTafCloudLayer,
  RawTafForecastPeriod,
} from './types.js';

/** Mean spherical Earth radius in nautical miles for PIREP search geometry. */
const EARTH_RADIUS_NM = 3440.065;

// ---------------------------------------------------------------------------
// Weather code decoder
// ---------------------------------------------------------------------------

/**
 * Groups the AIM encodes as whole tokens rather than as qualifier plus code
 * pairs. The `+` on `FC` is not an intensity — the AIM lists tornado and
 * waterspout as their own phenomenon, so stripping it understates a tornado —
 * and `NSW` is a standalone three-letter code that takes no qualifier.
 */
const WX_WHOLE_GROUPS = new Map([
  ['+FC', 'tornado or waterspout'],
  ['NSW', 'no significant weather'],
]);

/** Intensity qualifiers. Moderate is unqualified and carries no word. */
const WX_INTENSITY: Record<string, string> = { '-': 'light', '+': 'heavy' };

/** How a descriptor composes with the phenomena that follow it in its group. */
interface WxDescriptor {
  shape: 'prefix' | 'suffix' | 'lead';
  word: string;
}

/**
 * The AIM's descriptors, at most one per group. The shape is what places the
 * intensity correctly: a `prefix` descriptor fuses with its phenomenon into a
 * single term the intensity precedes (`-FZRA` is light freezing rain, not
 * freezing light rain), while `suffix` and `lead` leave the intensity bound to
 * the precipitation itself (`-SHRA` is light rain showers, `-TSRA` is a
 * thunderstorm with light rain).
 */
const WX_DESCRIPTORS: Record<string, WxDescriptor> = {
  MI: { shape: 'prefix', word: 'shallow' },
  PR: { shape: 'prefix', word: 'partial' },
  BC: { shape: 'prefix', word: 'patchy' },
  DR: { shape: 'prefix', word: 'drifting' },
  BL: { shape: 'prefix', word: 'blowing' },
  FZ: { shape: 'prefix', word: 'freezing' },
  SH: { shape: 'suffix', word: 'showers' },
  TS: { shape: 'lead', word: 'thunderstorm' },
};

/** Precipitation, obstruction, and other phenomena — the AIM's last three slots. */
const WX_PHENOMENA: Record<string, string> = {
  // Precipitation
  DZ: 'drizzle',
  RA: 'rain',
  SN: 'snow',
  SG: 'snow grains',
  IC: 'ice crystals',
  PL: 'ice pellets',
  GR: 'hail',
  GS: 'small hail',
  UP: 'unknown precipitation',
  // Obstruction to visibility
  BR: 'mist',
  FG: 'fog',
  FU: 'smoke',
  VA: 'volcanic ash',
  DU: 'dust',
  SA: 'sand',
  HZ: 'haze',
  PY: 'spray',
  // Other
  PO: 'dust/sand whirls',
  SQ: 'squalls',
  FC: 'funnel cloud',
  SS: 'sandstorm',
  DS: 'duststorm',
};

/**
 * Decode one weather group by the AIM's categories — intensity or proximity,
 * descriptor, then phenomena. Returns null when any part of the group is
 * unrecognized so the caller can hand the whole group back verbatim: rendering
 * a qualifier in English while its phenomenon stays coded ("light XX") reads
 * like a successful decode and hides the failure.
 */
function decodeWxGroup(group: string): string | null {
  const whole = WX_WHOLE_GROUPS.get(group);
  if (whole) return whole;

  let rest = group;
  const intensity = WX_INTENSITY[rest.slice(0, 1)];
  if (intensity) rest = rest.slice(1);
  // Proximity scopes the group it prefixes — 5 to 10 SM from the point of
  // observation — so it renders per group rather than leading the whole value.
  const vicinity = rest.startsWith('VC');
  if (vicinity) rest = rest.slice(2);

  // Every code is two letters, so a remainder that does not reassemble from
  // two-letter chunks is not a group this decoder understands.
  const codes = rest.match(/[A-Z]{2}/g);
  if (!codes || codes.join('') !== rest) return null;

  const [head = '', ...tail] = codes;
  const descriptor = WX_DESCRIPTORS[head];
  const phenomena: string[] = [];
  for (const code of descriptor ? tail : codes) {
    const name = WX_PHENOMENA[code];
    if (!name) return null;
    phenomena.push(name);
  }

  const names = phenomena.join(' and ');
  const qualify = (phrase: string) => (intensity ? `${intensity} ${phrase}` : phrase);

  let decoded: string;
  if (!descriptor) {
    decoded = qualify(names);
  } else if (descriptor.shape === 'lead') {
    decoded = names ? `${descriptor.word} with ${qualify(names)}` : descriptor.word;
  } else if (descriptor.shape === 'suffix') {
    // The precipitation modifies the noun, so it drops its plural: `SHPL` is
    // ice pellet showers, not ice pellets showers.
    decoded = names ? `${qualify(names).replace(/s$/, '')} ${descriptor.word}` : descriptor.word;
  } else if (names) {
    decoded = qualify(`${descriptor.word} ${names}`);
  } else {
    // A bare adjective ("freezing", "patchy") is not a reading.
    return null;
  }

  return vicinity ? `${decoded} in the vicinity` : decoded;
}

/**
 * Decode a present-weather value to plain English. The value is space
 * delimited and carries one or more groups, so each group is decoded on its
 * own and the readings are joined. A group the tables do not cover is handed
 * back verbatim rather than blended into the prose around it.
 */
function decodeWxString(wxString: string | null | undefined): string | null {
  const groups = wxString?.trim().split(/\s+/).filter(Boolean);
  if (!groups?.length) return null;
  return groups.map((group) => decodeWxGroup(group) ?? group).join('; ');
}

/**
 * Present weather as both the raw group and its decoded reading. Both METAR
 * and TAF carry the pair, so a group the decoder hands back verbatim stays
 * recoverable from `raw` without re-parsing the raw observation or forecast.
 */
function normalizePresentWeather(
  wxString: string | null | undefined,
): NormalizedPresentWeather | null {
  const raw = wxString?.trim();
  const decoded = decodeWxString(raw);
  return raw && decoded ? { raw, decoded } : null;
}

// ---------------------------------------------------------------------------
// Helper: normalize a raw cloud layer array
// ---------------------------------------------------------------------------

/**
 * Aerodrome cloud bases arrive from AWC already in feet AGL (a `BKN030` group
 * decodes to `base: 3000` above the field). Pass them through unchanged — adding
 * station elevation would convert a correct AGL height into a wrong MSL one.
 */
function normalizeClouds(clouds: RawCloudLayer[] | null | undefined): NormalizedCloudLayer[] {
  if (!clouds || clouds.length === 0) return [];
  return clouds
    .filter((c) => c.base != null)
    .map((c) => ({ cover: c.cover, base_ft: c.base as number }));
}

/**
 * The decoded form of a `VVhhh` group — the sky is obscured and the height is
 * how far up a pilot can see into it, not a layer bottom.
 */
const OBSCURATION_COVER = 'OVX';

/**
 * Sky covers that constitute a ceiling. FAA AIM 7-1-29, on METAR sky condition:
 * "A ceiling layer is not designated in the METAR code. For aviation purposes,
 * the ceiling is the lowest broken or overcast layer, or vertical visibility
 * into an obscuration." Few and scattered layers are not ceilings.
 */
const CEILING_COVERS = new Set(['BKN', 'OVC', OBSCURATION_COVER]);

/**
 * Convert METAR `vertVis` to feet. This endpoint publishes the `VVhhh` group's
 * own hundreds-of-feet value — `VV002` arrives as `2` beside a `clouds[].base`
 * of 200 — despite the AWC schema documenting the field as feet. The TAF
 * endpoint publishes it in feet, so this conversion is METAR-only: applying it
 * there, or omitting it here, is wrong by a factor of 100 either way.
 */
function verticalVisibilityFeet(vertVis: number | null | undefined): number | null {
  return vertVis != null ? vertVis * 100 : null;
}

/**
 * Ceiling height and kind from the normalized cloud layers, in feet AGL. The
 * lowest qualifying layer wins regardless of cover. `vertVisFt` backstops an
 * obscuration AWC published with no layer base, which `normalizeClouds` drops
 * and would otherwise leave an obscured sky reading as no ceiling at all.
 */
function computeCeiling(
  clouds: NormalizedCloudLayer[],
  vertVisFt: number | null,
): { ceiling_ft: number | null; ceiling_type: MetarCeilingType | null } {
  const layers = clouds.filter((c) => CEILING_COVERS.has(c.cover));
  if (layers.length === 0) {
    return vertVisFt != null
      ? { ceiling_ft: vertVisFt, ceiling_type: 'indefinite' }
      : { ceiling_ft: null, ceiling_type: null };
  }
  const lowest = layers.reduce((a, b) => (b.base_ft < a.base_ft ? b : a));
  return {
    ceiling_ft: lowest.base_ft,
    ceiling_type: lowest.cover === OBSCURATION_COVER ? 'indefinite' : 'measured',
  };
}

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

/**
 * Convert meters to whole feet. The AWC API reports station/observation
 * elevation in meters (the `elev` field); every output surface renders feet.
 */
function metersToFeet(meters: number): number {
  return Math.round(meters * 3.28084);
}

/**
 * The sky condition a report or forecast stated when it published no layer
 * heights, or null when the layers themselves are the statement.
 *
 * AWC encodes no cloud layer for a group that carries no height — `CLR`, `SKC`,
 * `CAVOK`, `NSC`, and the `VV///` obscuration whose vertical visibility the
 * station could not determine — so all of them arrive as an empty cloud array,
 * indistinguishable from an observation that carried no sky-condition group at
 * all. 585 of 1,849 distinct live METARs across 22 regional draws have an empty
 * array; 97 of those reported nothing, and the rest stated a condition. Reading
 * the condition off the record is what separates them, and the empty array is
 * then the unreported state on its own.
 */
function skyConditionWithoutLayers(
  layers: readonly unknown[],
  stated: string | null | undefined,
): string | null {
  return layers.length === 0 ? strOrNull(stated) : null;
}

/** An M prefix qualifies only the prevailing visibility, ahead of weather and trends. */
function prevailingVisibility({ rawOb, visib }: RawMetar): string {
  const decoded = visib == null ? 'unknown' : String(visib);
  if (!rawOb.includes('SM')) return decoded;
  const group =
    /^(?:(?:METAR|SPECI)\s+)?(?:COR\s+)?[A-Z0-9]{4}\s+\d{6}Z\s+(?:(?:AUTO|COR)\s+)*(?:(?:[\d/]{3}|VRB)[\d/]{2,3}(?:G\d{2,3})?(?:KT|MPS|KMH)\s+)?(?:\d{3}V\d{3}\s+)?M(\d{1,2})\/(\d{1,2})SM(?=\s|$)/.exec(
      rawOb.trimStart(),
    );
  if (!group) return decoded;
  const fraction = Number(group[1]) / Number(group[2]);
  return fraction > 0 && fraction < 1 ? `<${fraction}` : decoded;
}

function normalizeMetar(raw: RawMetar): NormalizedMetar {
  const clouds = normalizeClouds(raw.clouds);

  return {
    station_id: raw.icaoId,
    name: raw.name ?? raw.icaoId,
    lat: raw.lat,
    lon: raw.lon,
    elevation_ft: raw.elev != null ? metersToFeet(raw.elev) : 0,
    flight_category: raw.fltCat ?? 'unknown',
    metar_type: raw.metarType ?? 'METAR',
    observed_at: new Date(raw.obsTime * 1000).toISOString(),
    wind: {
      direction_deg: typeof raw.wdir === 'number' ? raw.wdir : null,
      speed_kt: raw.wspd ?? null,
      gust_kt: raw.wgst ?? null,
    },
    visibility_sm: prevailingVisibility(raw),
    remarks_decoded: metarRemarks(raw),
    // ceiling_ft and ceiling_type are one measurement — a height is meaningless
    // without knowing whether it was measured or seen up into an obscuration.
    ...computeCeiling(clouds, verticalVisibilityFeet(raw.vertVis)),
    clouds,
    // `cover` is the record's own sky-condition summary and the only field that
    // separates a reported clear sky from a station that reported none.
    sky_condition: skyConditionWithoutLayers(clouds, raw.cover),
    present_weather: normalizePresentWeather(raw.wxString),
    temp_c: raw.temp ?? null,
    dewpoint_c: raw.dewp ?? null,
    // AWC API returns altim in hPa — convert to inHg (1 hPa = 0.02953 inHg)
    altimeter_inhg: raw.altim != null ? Math.round(raw.altim * 0.02953 * 100) / 100 : null,
    raw_metar: raw.rawOb,
  };
}

/**
 * Vertical visibility into a forecast obscuration, in feet. The TAF endpoint
 * publishes `vertVis` in feet — a `VV002` group arrives as `200` — where the
 * METAR endpoint publishes the group's own hundreds-of-feet value, so
 * `verticalVisibilityFeet()` must never reach this path.
 *
 * The height belongs to the period's `OVX` layer rather than to the field on its
 * own: upstream repeats `vertVis` onto a later `BECMG` group that forecasts a
 * clearing sky (`... 3/8SM FG VV001 BECMG P6SM NSW SKC`), so reading the field
 * alone publishes an indefinite ceiling under a sky-clear forecast.
 */
function tafObscurationFeet(p: RawTafForecastPeriod): number | null {
  const obscured = p.clouds?.some((c) => c.cover === OBSCURATION_COVER) ?? false;
  return obscured ? (p.vertVis ?? null) : null;
}

/**
 * Forecast cloud layers. AWC publishes an obscuration as an `OVX` layer with a
 * null base and holds the height on the period instead, so that layer takes its
 * base from `vertVisFt` — dropping it made an obscured forecast read as a clear
 * sky. A layer still left with no height carries no altitude to publish, which
 * is what a baseless `SKC` group on a clearing forecast is.
 */
function normalizeTafClouds(
  clouds: RawTafCloudLayer[] | null | undefined,
  vertVisFt: number | null,
): NormalizedTafCloudLayer[] {
  return (clouds ?? [])
    .map((c) => ({
      cover: c.cover,
      base_ft: c.cover === OBSCURATION_COVER ? (c.base ?? vertVisFt) : c.base,
      type: c.type ?? null,
    }))
    .filter((c): c is NormalizedTafCloudLayer => c.base_ft != null);
}

/**
 * Forecast low-level wind shear, from the `WShwshwshws/dddffKT` group. Both
 * values arrive already converted — `WS020` reaches the endpoint as `2000`, not
 * `20` — and the height is AGL, so nothing here scales or offsets them.
 *
 * Upstream populates the three fields together or leaves all three null, so one
 * nullable object beats three nullable scalars: the flat shape would admit seven
 * states upstream never produces, and a caller would have to read all three to
 * learn whether shear was forecast at all.
 */
function normalizeTafWindShear(p: RawTafForecastPeriod): NormalizedTafWindShear | null {
  return p.wshearHgt != null && p.wshearDir != null && p.wshearSpd != null
    ? { height_ft: p.wshearHgt, direction_deg: p.wshearDir, speed_kt: p.wshearSpd }
    : null;
}

function normalizeTafPeriod(p: RawTafForecastPeriod): NormalizedTafPeriod {
  const verticalVisibilityFt = tafObscurationFeet(p);
  const clouds = normalizeTafClouds(p.clouds, verticalVisibilityFt);
  // A period carrying no visibility element arrives as an empty string, not
  // null, so a bare null check leaves it to render as a bare " sm".
  const rawVisib = p.visib == null ? null : typeof p.visib === 'string' ? p.visib : String(p.visib);
  const visib = rawVisib?.trim() ? rawVisib : null;

  return {
    altimeter_hpa: p.altim ?? null,
    icing_turbulence: (p.icgTurb ?? []).map((layer) => ({
      kind: layer.impactVar,
      intensity_code: layer.intensity ?? null,
      min_altitude_ft: layer.minAlt ?? null,
      max_altitude_ft: layer.maxAlt ?? null,
    })),
    temperature_forecasts: (p.temp ?? []).map((temperature) => ({
      kind: temperature.maxOrMin,
      valid_at: new Date(temperature.validTime * 1000).toISOString(),
      temperature_c: temperature.surfaceTemp,
    })),
    transition_end: p.timeBec == null ? null : new Date(p.timeBec * 1000).toISOString(),
    from: new Date(p.timeFrom * 1000).toISOString(),
    to: new Date(p.timeTo * 1000).toISOString(),
    change_type: p.fcstChange ?? null,
    probability: p.probability ?? null,
    wind: {
      direction_deg: typeof p.wdir === 'number' ? p.wdir : null,
      // A TEMPO or PROB group amending only visibility, weather, or cloud
      // carries no wind element — 13% of live CONUS periods. `?? 0` turned
      // every one of them into a forecast calm.
      speed_kt: p.wspd ?? null,
      gust_kt: p.wgst ?? null,
    },
    wind_shear: normalizeTafWindShear(p),
    visibility_sm: visib,
    vertical_visibility_ft: verticalVisibilityFt,
    weather: normalizePresentWeather(p.wxString),
    clouds,
    // The TAF endpoint has no summary field to read, so the statement is the
    // cover of the layer that carried no height — the one `normalizeTafClouds`
    // just dropped. Upstream never pairs such a layer with one carrying a
    // height (0 of 3,349 live periods across six regional draws), so a period
    // left with no layers has at most one cover to state.
    sky_condition: skyConditionWithoutLayers(clouds, p.clouds?.[0]?.cover),
    // Published where upstream attached it, never parsed into `clouds`: AWC
    // attaches a TEMPO group's leftover to the period after it (live LGKR,
    // VOML, LFRB), so reassigning it would be a guess about which period a
    // layer belongs to. A whitespace-only value is nothing left undecoded.
    not_decoded: strOrNull(p.notDecoded),
  };
}

function normalizeTaf(raw: RawTaf): NormalizedTaf {
  const header =
    /^\s*(?:TAF\s+)?(?:(AMD|COR)\s+)?([A-Z0-9]{4})\s+\d{6}Z\s+\d{4}\/\d{4}(?=\s|$)/.exec(
      raw.rawTAF,
    );
  const remarks = strOrNull(raw.remarks);
  return {
    amended: remarks === 'AMD' || (header?.[2] === raw.icaoId ? header[1] === 'AMD' : null),
    remarks,
    station_id: raw.icaoId,
    name: raw.name ?? raw.icaoId,
    issued_at: raw.issueTime,
    valid_from: new Date(raw.validTimeFrom * 1000).toISOString(),
    valid_to: new Date(raw.validTimeTo * 1000).toISOString(),
    forecast_periods: (raw.fcsts ?? []).map(normalizeTafPeriod),
    raw_taf: raw.rawTAF,
  };
}

/** Coerce an empty string or nullish value to null. */
function strOrNull(v: string | null | undefined): string | null {
  return v?.trim() ? v.trim() : null;
}

/**
 * The raw `/FL…/` group's value. The group is not always tight against `FL`
 * (`/FL 290/` occurs), and an AIREP carries no group at all — it encodes the
 * level as a bare `F370` — so a report with no match is a report this
 * discriminator has nothing to say about.
 */
const PIREP_FLIGHT_LEVEL_GROUP = /\/FL\s*([^/\s]*)/;

/**
 * Whether a `fltLvl` of 0 is a reported flight level or AWC's could-not-parse
 * sentinel, read from the raw group that produced it.
 *
 * AWC leaves `fltLvl: 0` both for a genuine `/FL000/` and for any group its
 * decoder could not read, so the numeric value cannot separate them, and
 * `fltLvlType` is phase of flight rather than an altitude-validity flag — it
 * reads DURC/DURD on plenty of reports carrying a real numeric level. The raw
 * group can separate them: a group AWC parsed round-trips to the value it
 * produced, so a zero backed by a zero-valued group is a reading and a zero
 * backed by anything else is not. What lands in the group is pilot-entered free
 * text, so the set of ways it fails is open-ended rather than a token list to
 * keep growing — live draws carry call signs (`/FLB78X/`), station identifiers
 * (`/FLKGRR/`), transpositions (`/FLDRD/`), and, just as often, plain digits
 * outside the flight-level range (`/FL2130/`, `/FL4000/`), which is why this
 * reads the group's *value* rather than its shape.
 *
 * Two exclusions keep good data. `/FLSFC/` is left alone — AWC substitutes the
 * field elevation in hundreds of feet there, so its zero is a sea-level field
 * rather than a failure to parse. And a nonzero `fltLvl` is never questioned,
 * however the group is spelled: AWC resolves `/FL030-000/` to the midpoint
 * `fltLvl: 15`, and reading that group's shape alone would discard an altitude
 * upstream successfully decoded.
 */
function isReportedFlightLevelZero(rawOb: string): boolean {
  const group = PIREP_FLIGHT_LEVEL_GROUP.exec(rawOb)?.[1];
  if (group == null || group.toUpperCase() === 'SFC') return true;
  return /^\d+$/.test(group) && Number(group) === 0;
}

/** Reported altitude in feet MSL, or null when the flight level is unknown. */
function pirepAltitudeFeet(raw: RawPirep): number | null {
  const { fltLvl } = raw;
  if (fltLvl == null) return null;
  if (fltLvl === 0) return isReportedFlightLevelZero(raw.rawOb) ? 0 : null;
  // Below 1000 the value is a flight level (270 → 27,000 ft); at or above it
  // AWC has already published feet.
  return fltLvl < 1000 ? fltLvl * 100 : fltLvl;
}

/**
 * Whether an upstream icing intensity is AWC's decoder default rather than a
 * reading taken from the report.
 *
 * AWC synthesizes an icing layer — `NEGclr`, an empty type, and bounds borrowed
 * from elsewhere in the same record — on reports that never mentioned ice, and
 * marks it by concatenating type text onto the intensity code. Intensity codes
 * are uppercase, so a trailing lowercase run is never part of one; matching
 * that shape rather than the one observed spelling keeps the next one from
 * having to be enumerated.
 *
 * The concatenation is the layer's only tell, so the layer is dropped rather
 * than cleaned up. Stripping the suffix and keeping it would publish borrowed
 * bounds as a pilot's observation — a synthetic layer reading as a real one,
 * where the raw form at least announced itself as odd.
 *
 * The test is per layer, not per report. Across a 1,900-report live corpus
 * every concatenation sits in the second slot and 18 of them ride on reports
 * whose first slot is a genuine reading, so a report-level test publishes the
 * synthetic layer alongside the real one. It also subsumes a raw-text `/IC`
 * gate: every layer on a report carrying no icing group is concatenated, so
 * that gate catches a strict subset — 108 layers against this test's 126 — and
 * earns no place beside it.
 */
function isFabricatedIcingLayer(intensity: string): boolean {
  return /[a-z]+$/.test(intensity);
}

/**
 * Wind aloft, from AWC's decode of a PIREP `/WV` group or an AIREP's
 * `dddfffKT` group. Upstream fills both fields or neither — a gust-suffixed
 * `/WV 03020G30` is left undecoded — so a half-populated pair is not a reading
 * to publish, and a calm `0`/`0` is.
 */
function pirepWind(raw: RawPirep): NormalizedPirepWind | null {
  return typeof raw.wdir === 'number' && typeof raw.wspd === 'number'
    ? { direction_deg: raw.wdir, speed_kt: raw.wspd }
    : null;
}

function normalizePirep(raw: RawPirep): NormalizedPirep {
  // Build turbulence layers — omit entries with empty intensity
  const turbulence: NormalizedTurbulenceLayer[] = [];

  if (raw.tbInt1?.trim()) {
    turbulence.push({
      base_ft: typeof raw.tbBas1 === 'number' ? raw.tbBas1 * 100 : null,
      top_ft: typeof raw.tbTop1 === 'number' ? raw.tbTop1 * 100 : null,
      intensity: raw.tbInt1,
      type: strOrNull(raw.tbType1),
      frequency: strOrNull(raw.tbFreq1),
    });
  }
  if (raw.tbInt2?.trim()) {
    turbulence.push({
      base_ft: typeof raw.tbBas2 === 'number' ? raw.tbBas2 * 100 : null,
      top_ft: typeof raw.tbTop2 === 'number' ? raw.tbTop2 * 100 : null,
      intensity: raw.tbInt2,
      type: strOrNull(raw.tbType2),
      frequency: strOrNull(raw.tbFreq2),
    });
  }

  // Build icing layers — omit entries with empty intensity, and entries AWC
  // synthesized rather than read off the report
  const icing: NormalizedIcingLayer[] = [];
  const icgInt1 = raw.icgInt1?.trim();
  const icgInt2 = raw.icgInt2?.trim();
  if (icgInt1 && !isFabricatedIcingLayer(icgInt1)) {
    icing.push({
      base_ft: typeof raw.icgBas1 === 'number' ? raw.icgBas1 * 100 : null,
      top_ft: typeof raw.icgTop1 === 'number' ? raw.icgTop1 * 100 : null,
      intensity: icgInt1,
      type: strOrNull(raw.icgType1),
    });
  }
  if (icgInt2 && !isFabricatedIcingLayer(icgInt2)) {
    icing.push({
      base_ft: typeof raw.icgBas2 === 'number' ? raw.icgBas2 * 100 : null,
      top_ft: typeof raw.icgTop2 === 'number' ? raw.icgTop2 * 100 : null,
      intensity: icgInt2,
      type: strOrNull(raw.icgType2),
    });
  }

  const distance = raw.visib == null || String(raw.visib).trim() === '' ? null : Number(raw.visib);
  const visib = Number.isFinite(distance) ? distance : null;
  const unrestricted =
    visib === 99 && /\/WX\s*FV99SM(?=\s|\/|$)/.test(raw.rawOb.split('/RM', 1)[0] ?? '');

  return {
    observed_at: new Date(raw.obsTime * 1000).toISOString(),
    lat: raw.lat,
    lon: raw.lon,
    altitude_ft: pirepAltitudeFeet(raw),
    aircraft_type: raw.acType ?? null,
    braking_action: raw.brkAction?.trim() ? raw.brkAction : null,
    pirep_type: raw.pirepType ?? 'PIREP',
    turbulence,
    icing,
    clouds: pirepClouds(raw),
    visibility_sm: unrestricted ? null : visib,
    visibility_unrestricted: visib == null ? null : unrestricted,
    temp_c: raw.temp ?? null,
    wind: pirepWind(raw),
    // `wxString` is AWC's decode of the `/WX` group, never of `/RM`, and takes
    // the same raw/decoded pair METAR and TAF publish for the same field.
    weather: normalizePresentWeather(raw.wxString),
    raw_pirep: raw.rawOb,
  };
}

function normalizeStation(raw: RawStationInfo): NormalizedStation {
  return {
    id: raw.id,
    icao_id: raw.icaoId || null,
    iata_id: raw.iataId || null,
    faa_id: raw.faaId || null,
    name: raw.site,
    lat: raw.lat,
    lon: raw.lon,
    elevation_ft: raw.elev != null ? metersToFeet(raw.elev) : null,
    state: raw.state ?? '',
    country: raw.country ?? '',
    data_types: [...(raw.siteType ?? [])],
    magnetic_declination: null,
    runways: null,
  };
}

// ---------------------------------------------------------------------------
// AWC error envelope
// ---------------------------------------------------------------------------

/**
 * Whether a parsed body is AWC's error envelope, `{ "status": "error", "error":
 * "…" }`. AWC answers a request it rejects with one under HTTP 400; `fetchJson`
 * also guards the same shape arriving under a 2xx.
 */
function isAwcErrorEnvelope(value: unknown): value is { status: 'error'; error?: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { status?: unknown }).status === 'error'
  );
}

/**
 * Re-raise a 4xx whose body is AWC's error envelope with AWC's own text as the
 * message.
 *
 * `fetchWithTimeout` throws on the status before the body is read here, so a
 * rejected request otherwise reaches the caller as a bare `Fetch failed …
 * Status: 400`, with AWC's explanation — `Invalid location specified`, `Must
 * specify station IDs or bounding box, zoom, and density` — only in
 * `data.body`. The code the status mapped to is kept, and with it the
 * non-retryable classification; `data` is kept as it was, and the original
 * error rides as `cause`. Anything else passes through untouched: a 5xx is
 * transient and retried on its own terms, and a 4xx body that is not the
 * envelope has no text of AWC's to surface.
 */
function withAwcErrorText(error: unknown): unknown {
  if (!(error instanceof McpError)) return error;
  const { status, body } = error.data ?? {};
  if (typeof status !== 'number' || status < 400 || status > 499 || typeof body !== 'string') {
    return error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return error;
  }
  const text =
    isAwcErrorEnvelope(parsed) && typeof parsed.error === 'string' ? strOrNull(parsed.error) : null;
  if (
    status === 400 &&
    (text === 'Data is available for up to 30 days for date' ||
      text === 'Archive data is available for up to 30 days for date')
  ) {
    return new McpError(
      JsonRpcErrorCode.ValidationError,
      'AWC retains up to 30 days of historical weather.',
      { reason: 'outside_retention', status },
      { cause: error },
    );
  }
  return text
    ? new McpError(error.code, `AWC API error: ${text}`, error.data, { cause: error })
    : error;
}

type WeatherLocation = {
  stationIds?: string[];
  bbox?: { minLat: number; minLon: number; maxLat: number; maxLon: number };
  state?: string;
};

/** Encode one selector already validated by the weather tool. */
function weatherLocation({ stationIds, bbox, state }: WeatherLocation): string {
  if (stationIds?.length) return `ids=${encodeURIComponent(stationIds.join(','))}`;
  if (state) return `ids=${encodeURIComponent(`@${state}`)}`;
  if (bbox) return `bbox=${awcBbox(bbox)}`;
  throw serviceUnavailable('A station list, bounding box or state is required.');
}

// ---------------------------------------------------------------------------
// Service class
// ---------------------------------------------------------------------------

const PositionSchema = z.object({
  id: z.string(),
  icaoId: z.string().nullish(),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  state: z.string().nullish(),
  country: z.string().nullish(),
});

/** Aviation Weather Center (AWC) Data API service. */
export class AviationWeatherService {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly stationSnapshot = new StationSnapshot();

  constructor(_config: AppConfig, _storage: StorageService) {
    const serverConfig = getServerConfig();
    this.baseUrl = serverConfig.awcBaseUrl;
    this.timeoutMs = serverConfig.awcTimeoutMs;
  }

  /**
   * Fetch and parse JSON from the AWC API with retry and timeout.
   *
   * Each attempt bounds its own fetch on `attempt.signal` rather than on
   * `ctx.signal` directly: the attempt signal is the union of the caller's
   * cancellation and the retry deadline, so a budget that expires mid-flight
   * aborts the request in progress instead of only between attempts.
   *
   * A 4xx carrying AWC's error envelope is re-raised with AWC's text as its
   * message (`withAwcErrorText`), for every endpoint this service calls.
   */
  private fetchJson<T>(
    url: string,
    ctx: Context,
    strictBody = false,
    deadlineMs?: number,
    retry = true,
    noContent?: T,
  ): Promise<T> {
    return withRetry(
      async (attempt) => {
        let response: Response;
        try {
          response = await fetchWithTimeout(url, this.timeoutMs, ctx, {
            signal: attempt.signal,
          });
        } catch (error) {
          throw withAwcErrorText(error);
        }
        // AWC returns HTTP 204 with empty body when no data matches the query.
        // Treat this as an empty result — callers guard with `if (!Array.isArray(raw)) return []`.
        if (response.status === 204) return noContent ?? ([] as T);
        const text = await response.text();
        attempt.signal.throwIfAborted();
        // Detect HTML error pages from upstream
        if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
          throw serviceUnavailable(
            'AWC API returned HTML instead of JSON — service may be degraded.',
          );
        }
        // Empty body on non-204 responses — also treat as empty result
        if (!text.trim()) {
          if (strictBody) throw serviceUnavailable('AWC response was empty without HTTP 204.');
          return [] as T;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          // Log the raw body at debug level for diagnostics; don't surface it to the caller
          ctx.log.debug('AWC API returned invalid JSON', { preview: text.slice(0, 200) });
          throw serviceUnavailable('AWC API returned invalid JSON — service may be degraded.');
        }
        // AWC's error envelope under a 2xx — the 4xx form never reaches here,
        // since `fetchWithTimeout` throws on the status first.
        if (isAwcErrorEnvelope(parsed)) {
          const errMsg = parsed.error;
          throw serviceUnavailable(
            `AWC API error: ${typeof errMsg === 'string' ? errMsg : JSON.stringify(errMsg)}`,
          );
        }
        return parsed as T;
      },
      {
        operation: 'AviationWeatherService.fetchJson',
        context: ctx,
        baseDelayMs: 1000,
        signal: ctx.signal,
        ...(!retry ? { isTransient: () => false } : {}),
        ...(strictBody || deadlineMs != null ? { deadlineMs: deadlineMs ?? 45_000 } : {}),
      },
    );
  }

  /**
   * Fetch METARs for one or more ICAO station IDs, or for a bounding box.
   *
   * `hours` is the lookback window in both modes and is the only bound the
   * endpoint offers: it returns every observation inside the window for every
   * station it matched, and no parameter restricts the draw to the latest
   * reading per station — `/metar` answers an unrecognized key with HTTP 400
   * `Unexpected query parameter provided`. A bbox caller that wants one row per
   * station reduces the draw itself, after the 400-row cap has been read off
   * the row count served here.
   */
  async fetchMetar(
    params: WeatherLocation & {
      hours: number;
      asOf?: string;
    },
    ctx: Context,
  ): Promise<NormalizedMetar[]> {
    const date = historyQuery(params.asOf);
    const url = `${this.baseUrl}/metar?${weatherLocation(params)}&format=json&hours=${params.hours}${date}`;
    ctx.log.debug('Fetching METARs', {
      stationIds: params.stationIds,
      hasBbox: !!params.bbox,
      hours: params.hours,
    });
    const raw = await this.fetchJson<RawMetar[]>(url, ctx);
    if (!Array.isArray(raw)) return [];
    return raw.map(normalizeMetar);
  }

  /** Fetch issued forecasts for named stations or a regional survey. */
  async fetchTaf(
    location: string[] | WeatherLocation,
    ctx: Context,
    asOf?: string,
  ): Promise<NormalizedTaf[]> {
    const selector = weatherLocation(Array.isArray(location) ? { stationIds: location } : location);
    const date = historyQuery(asOf);
    const url = `${this.baseUrl}/taf?${selector}&format=json${date}${date ? '&time=issue' : ''}`;
    ctx.log.debug('Fetching TAFs', { location });
    const raw = await this.fetchJson<RawTaf[]>(url, ctx);
    if (!Array.isArray(raw)) return [];
    return raw.map(normalizeTaf);
  }

  /** One history probe. The walk owns the request budget, so never retry a probe. */
  async fetchTafSnapshot(
    stationId: string,
    anchor: string,
    time: 'issue' | 'valid',
    ctx: Context,
  ): Promise<NormalizedTaf[]> {
    const url = `${this.baseUrl}/taf?ids=${encodeURIComponent(stationId)}&format=json${historyQuery(anchor)}&time=${time}`;
    const raw = await this.fetchJson<RawTaf[]>(url, ctx, true, this.timeoutMs, false);
    if (
      !Array.isArray(raw) ||
      raw.some(
        (row) =>
          row?.icaoId !== stationId ||
          !Number.isFinite(Date.parse(row.issueTime)) ||
          !Number.isFinite(row.validTimeFrom) ||
          !Number.isFinite(row.validTimeTo),
      )
    ) {
      throw serviceUnavailable('AWC returned an invalid TAF snapshot.');
    }
    return raw.map(normalizeTaf);
  }

  /**
   * Fetch PIREPs inside a nautical-mile station circle or an explicit bbox.
   * Resolve the primary stationinfo position without magnetic enrichment.
   * Missing positions retain the legacy center search with a radius warning.
   *
   * The pirep endpoint names its lookback `age` ("Hours Back"), unlike the
   * metar/taf endpoints' `hours`, and silently drops query keys it does not
   * recognize rather than rejecting them.
   *
   * `level` and `minIntensity` narrow the query upstream, where the 400-row cap
   * applies, rather than after it. Both compose with either search mode and
   * with each other. `level` is a centre in flight levels with the fixed
   * ±3,000 ft band AWC documents, not a range — see `pushablePirepLevel`.
   */
  async fetchPireps(
    params: {
      stationId?: string;
      bbox?: { minLat: number; minLon: number; maxLat: number; maxLon: number };
      distanceNm?: number;
      hours: number;
      asOf?: string;
      level?: number;
      minIntensity?: keyof typeof lowerIntensity;
      onSupplementUnavailable?: () => void;
      onCandidateRows?: (rows: number, capped: boolean, draws: number) => void;
      onRadiusUnavailable?: () => void;
    },
    ctx: Context,
  ): Promise<NormalizedPirep[]> {
    const date = historyQuery(params.asOf);
    const deadlineMs = Math.max(45_000, this.timeoutMs);
    const requestAbort = new AbortController();
    const signal = AbortSignal.any([
      ctx.signal,
      AbortSignal.timeout(deadlineMs),
      requestAbort.signal,
    ]);
    const context = { ...ctx, signal };
    const radiusNm = params.distanceNm ?? 100;
    let center: NormalizedStation | undefined;
    let boxes = !params.stationId && params.bbox ? [params.bbox] : [];
    const urls: string[] = [];
    if (params.stationId) {
      const stationId = params.stationId.toUpperCase();
      const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
      let stations: RawStationInfo[] = [];
      try {
        stations = await this.fetchJson<RawStationInfo[]>(
          `${this.baseUrl}/stationinfo?ids=${encodeURIComponent(stationId)}&format=json`,
          { ...ctx, signal: lookupSignal },
          false,
          3_000,
          false,
        );
        lookupSignal.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
        const operational =
          (lookupSignal.aborted &&
            (error === lookupSignal.reason ||
              (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)))) ||
          (error instanceof McpError &&
            (error.data?.errorSource === 'FetchHttpError' ||
              [
                JsonRpcErrorCode.InvalidParams,
                JsonRpcErrorCode.ServiceUnavailable,
                JsonRpcErrorCode.Timeout,
                JsonRpcErrorCode.RateLimited,
                JsonRpcErrorCode.NotFound,
                JsonRpcErrorCode.Unauthorized,
                JsonRpcErrorCode.Forbidden,
              ].includes(error.code)));
        if (!operational) throw error;
      }
      const station = Array.isArray(stations)
        ? stations.find(
            (row) => row.id?.toUpperCase() === stationId || row.icaoId?.toUpperCase() === stationId,
          )
        : undefined;
      if (
        station &&
        Number.isFinite(station.lat) &&
        Math.abs(station.lat) <= 90 &&
        Number.isFinite(station.lon) &&
        Math.abs(station.lon) <= 180
      ) {
        center = normalizeStation(station);
        const radius = radiusNm / EARTH_RADIUS_NM;
        const lat = (center.lat * Math.PI) / 180;
        const minLat = Math.max(-90, ((lat - radius) * 180) / Math.PI);
        const maxLat = Math.min(90, ((lat + radius) * 180) / Math.PI);
        const longitudeSpan =
          minLat === -90 || maxLat === 90
            ? 180
            : (Math.asin(Math.min(1, Math.sin(radius) / Math.cos(lat))) * 180) / Math.PI;
        const minLon = center.lon - longitudeSpan;
        const maxLon = center.lon + longitudeSpan;
        // A wrapped envelope is two ordinary queries; each draw has its own cap.
        boxes =
          longitudeSpan === 180
            ? [{ minLat, minLon: -180, maxLat, maxLon: 180 }]
            : minLon < -180
              ? [
                  { minLat, minLon: minLon + 360, maxLat, maxLon: 180 },
                  { minLat, minLon: -180, maxLat, maxLon },
                ]
              : maxLon > 180
                ? [
                    { minLat, minLon, maxLat, maxLon: 180 },
                    { minLat, minLon: -180, maxLat, maxLon: maxLon - 360 },
                  ]
                : [{ minLat, minLon, maxLat, maxLon }];
      } else {
        params.onRadiusUnavailable?.();
        urls.push(
          `${this.baseUrl}/pirep?id=${encodeURIComponent(stationId)}&format=json&distance=${radiusNm}&age=${params.hours}`,
        );
      }
    } else if (!params.bbox) {
      throw serviceUnavailable('Either stationId or bbox is required for PIREPs');
    }
    urls.push(
      ...boxes.map(
        (box) =>
          `${this.baseUrl}/pirep?bbox=${awcBbox(box, center ? 4 : 6)}&format=json&age=${params.hours}`,
      ),
    );
    // FL000 is a real centre, so the level check is against null, not falsiness.
    const { minIntensity } = params;
    const filters = (intensity: typeof minIntensity) =>
      `${params.level != null ? `&level=${params.level}` : ''}${intensity ? `&inten=${intensity}` : ''}${date}`;
    ctx.log.debug('Fetching PIREPs', {
      stationId: params.stationId,
      hasBbox: !!params.bbox,
      distanceNm: params.distanceNm,
      hours: params.hours,
      flightLevel: params.level,
      minIntensity: params.minIntensity,
    });
    const primary = urls.map((url) =>
      this.fetchJson<RawPirep[]>(url + filters(minIntensity), context, false, deadlineMs),
    );
    // Run all lower floors concurrently with the requested draws, without retries.
    const supplements = minIntensity
      ? urls.map(async (url) => {
          const supplementSignal = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
          try {
            const rows = await this.fetchJson<RawPirep[]>(
              url + filters(lowerIntensity[minIntensity]),
              { ...ctx, signal: supplementSignal },
              true,
              3_000,
              false,
            );
            supplementSignal.throwIfAborted();
            if (!Array.isArray(rows))
              throw serviceUnavailable('AWC returned an invalid supplemental PIREP response.');
            return rows;
          } catch (error) {
            signal.throwIfAborted();
            // AWC can reject the lower floor independently of the requested query.
            const unavailable =
              error instanceof McpError &&
              (typeof error.data?.status === 'number' ||
                [
                  JsonRpcErrorCode.Timeout,
                  JsonRpcErrorCode.ServiceUnavailable,
                  JsonRpcErrorCode.RateLimited,
                  JsonRpcErrorCode.NotFound,
                  JsonRpcErrorCode.Unauthorized,
                  JsonRpcErrorCode.Forbidden,
                ].includes(error.code));
            if (!supplementSignal.aborted && !unavailable) throw error;
            params.onSupplementUnavailable?.();
            return [];
          }
        })
      : [];
    let draws: RawPirep[][];
    try {
      draws = await Promise.all([...primary, ...supplements]);
    } catch (error) {
      requestAbort.abort(error);
      ctx.signal.throwIfAborted();
      throw error;
    }
    signal.throwIfAborted();
    const pages = draws.map((draw) => (Array.isArray(draw) ? draw : []));
    params.onCandidateRows?.(
      pages.reduce((sum, page) => sum + page.length, 0),
      pages.some((page) => isUpstreamCapped(page.length)),
      pages.length,
    );
    const seen = new Set<string>();
    const reports: NormalizedPirep[] = [];
    for (const [index, page] of pages.entries()) {
      for (const raw of page) {
        if (index >= primary.length && !SupplementalPirepSchema.safeParse(raw).success) {
          params.onSupplementUnavailable?.();
          continue;
        }
        const key =
          pages.length > 1
            ? JSON.stringify([raw.rawOb, raw.obsTime, raw.lat, raw.lon, raw.icaoId])
            : undefined;
        if (key && seen.has(key)) continue;
        const report = normalizePirep(raw);
        if (index >= primary.length && minIntensity && !meetsIntensity(report, minIntensity))
          continue;
        if (key) seen.add(key);
        reports.push(report);
      }
    }
    if (!center) return reports;
    const { lat, lon } = center;
    const cosLat = Math.cos((lat * Math.PI) / 180);
    // Roundoff at an exact boundary must not turn inclusion into exclusion.
    const inclusiveRadiusNm = radiusNm + 4 * Number.EPSILON * radiusNm;
    return reports.filter((report) => {
      const dLat = ((report.lat - lat) * Math.PI) / 180;
      const dLon = ((report.lon - lon) * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) ** 2 +
        cosLat * Math.cos((report.lat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
      return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(a))) <= inclusiveRadiusNm;
    });
  }

  /**
   * Fetch independent domestic/international SIGMET and CWA products.
   * Source-specific hazard filters precede geographic envelope checks;
   * summary callbacks preserve coverage and the counts before/after bbox.
   * A shared deadline bounds all legs and retry/body-read work.
   */
  fetchAdvisories(params: AdvisoryParams, ctx: Context): Promise<NormalizedAdvisory[]> {
    return fetchAdvisoryProducts(
      params,
      this.baseUrl,
      (url, context) => this.fetchJson(url, context, true),
      ctx,
    );
  }

  /** Fetch CONUS forecast snapshots and Alaska AIRMET advisories. */
  fetchAirmets(params: AirmetParams, ctx: Context) {
    return fetchAirmetProducts(
      params,
      this.baseUrl,
      (url, context) =>
        this.fetchJson<unknown>(url, context, true, undefined, true, airmetNoContent),
      ctx,
    );
  }

  /** Look up forecast positions in a single batch without alias expansion or airport enrichment. */
  async fetchStationPositions(ids: string[], ctx: Context) {
    const requested = new Set(ids.map((id) => id.toUpperCase()));
    const raw = await this.fetchJson<unknown>(
      `${this.baseUrl}/stationinfo?ids=${encodeURIComponent([...requested].join(','))}&format=json`,
      ctx,
      true,
      10_000,
    );
    if (!Array.isArray(raw)) throw serviceUnavailable('AWC returned an unreadable station list.');
    const positions = new Map<
      string,
      { lat: number; lon: number; state: string | null; country: string | null }
    >();
    for (const item of raw) {
      const row = PositionSchema.safeParse(item);
      if (!row.success) continue;
      const { id, icaoId, lat, lon, state, country } = row.data;
      for (const key of [id.toUpperCase(), icaoId?.toUpperCase()]) {
        if (key && requested.has(key))
          positions.set(key, { lat, lon, state: state ?? null, country: country ?? null });
      }
    }
    return positions;
  }

  /**
   * Fetch station info by ICAO IDs, bbox, or US state.
   *
   * State mode selects US registry membership from one complete, validated
   * snapshot fresh for 24 hours. Bbox and exact ID lookups use stationinfo.
   * Unresolved alias-shaped IDs use the US snapshot before airport enrichment.
   */
  async fetchStations(
    params: {
      stationIds?: string[];
      bbox?: { minLat: number; minLon: number; maxLat: number; maxLon: number };
      state?: string;
      onAliasLookupUnavailable?: (codes: string[]) => void;
      onAirportUnavailable?: () => void;
    },
    ctx: Context,
  ): Promise<NormalizedStation[]> {
    let url: string;

    if (params.stationIds && params.stationIds.length > 0) {
      const ids = params.stationIds.join(',');
      url = `${this.baseUrl}/stationinfo?ids=${encodeURIComponent(ids)}&format=json`;
    } else if (params.bbox) {
      url = `${this.baseUrl}/stationinfo?bbox=${awcBbox(params.bbox)}&format=json`;
    } else if (params.state) {
      const stateUpper = params.state.toUpperCase();
      if (!isSupportedState(stateUpper)) {
        // Bad client input, not an upstream outage — callers should reach the
        // tool's invalid_state guard first, which carries the recovery hint.
        throw validationError(`Unsupported state: ${params.state}`, {
          state: params.state,
        });
      }
      const rows = await this.getStationSnapshot(ctx);
      return rows
        .filter(
          (row) => row.country?.toUpperCase() === 'US' && row.state?.toUpperCase() === stateUpper,
        )
        .map(normalizeStation);
    } else {
      throw serviceUnavailable('Either stationIds, bbox, or state is required for station lookup');
    }

    ctx.log.debug('Fetching station info', {
      stationIds: params.stationIds,
      hasBbox: !!params.bbox,
      state: params.state,
    });
    const hasAliasCandidate = params.stationIds?.some((id) => STATION_ALIAS_CODE.test(id)) ?? false;
    const raw = await this.fetchJson<RawStationInfo[]>(
      url,
      ctx,
      hasAliasCandidate,
      Math.max(45_000, this.timeoutMs),
    );
    if (!Array.isArray(raw)) {
      if (hasAliasCandidate)
        throw serviceUnavailable('AWC stationinfo response did not contain a station list.');
      return [];
    }

    const stations = raw.map(normalizeStation);
    if (!params.stationIds?.length) return stations;
    const resolved = await this.resolveStationAliases(
      stations,
      params.stationIds,
      ctx,
      params.onAliasLookupUnavailable,
    );
    return enrichStationAirports(
      resolved,
      this.baseUrl,
      this.timeoutMs,
      ctx,
      params.onAirportUnavailable,
    );
  }

  private getStationSnapshot(ctx: Context): Promise<RawStationInfo[]> {
    const url = new URL('/data/cache/stations.cache.json.gz', this.baseUrl).href;
    return this.stationSnapshot.get(url, this.timeoutMs, ctx);
  }

  private async resolveStationAliases(
    stations: NormalizedStation[],
    stationIds: string[],
    ctx: Context,
    onUnavailable?: (codes: string[]) => void,
  ): Promise<NormalizedStation[]> {
    const byId = new Map(stations.map((station) => [station.id.toUpperCase(), station]));
    const codes = new Map<string, string>();
    for (const id of stationIds) {
      const key = id.toUpperCase();
      if (STATION_ALIAS_CODE.test(id) && !byId.has(key) && !codes.has(key)) codes.set(key, id);
    }
    if (!codes.size) return stations;

    // Keep the optional alias wait inside the default 60-second MCP budget
    // after stationinfo's 45-second default deadline and 3 seconds for airport enrichment.
    const budget = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([ctx.signal, budget]);
    let rows: RawStationInfo[];
    try {
      rows = await this.getStationSnapshot({ ...ctx, signal });
      signal.throwIfAborted();
    } catch (error) {
      ctx.signal.throwIfAborted();
      const unavailable =
        (budget.aborted && error === budget.reason) ||
        (error instanceof McpError &&
          (error.data?.errorSource === 'FetchHttpError' ||
            [
              JsonRpcErrorCode.ServiceUnavailable,
              JsonRpcErrorCode.RateLimited,
              JsonRpcErrorCode.Timeout,
            ].includes(error.code)));
      if (!unavailable) throw error;
      if (!onUnavailable) throw error;
      onUnavailable([...codes.values()]);
      return stations;
    }

    for (const row of rows) {
      const matches = new Map<string, ('iataId' | 'faaId')[]>();
      for (const field of ['iataId', 'faaId'] as const) {
        const value = row[field];
        if (!value || !STATION_ALIAS_CODE.test(value)) continue;
        const code = codes.get(value.toUpperCase());
        if (code === undefined) continue;
        const fields = matches.get(code);
        if (fields) fields.push(field);
        else matches.set(code, [field]);
      }
      if (!matches.size) continue;
      const key = row.id.toUpperCase();
      const station = byId.get(key) ?? { ...normalizeStation(row), aliasOnly: true };
      byId.set(key, {
        ...station,
        alias_matches: Array.from(matches, ([code, fields]) => ({ code, fields })),
      });
    }
    return [...byId.values()];
  }
}

// ---------------------------------------------------------------------------
// Init / accessor pattern
// ---------------------------------------------------------------------------

let _service: AviationWeatherService | undefined;

/** Initialize the AviationWeatherService. Call once in createApp setup(). */
export function initAviationWeatherService(config: AppConfig, storage: StorageService): void {
  _service = new AviationWeatherService(config, storage);
}

/** Returns the singleton AviationWeatherService. Throws if not initialized. */
export function getAviationWeatherService(): AviationWeatherService {
  if (!_service) {
    throw new Error(
      'AviationWeatherService not initialized — call initAviationWeatherService() in setup()',
    );
  }
  return _service;
}
