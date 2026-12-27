/**
 * @fileoverview Raw API response types and normalized domain types for the AWC Data API.
 * Field names match confirmed live-probe field names from aviationweather.gov/api/data.
 * @module services/aviation-weather/types
 */

import type { metarRemarks, RawRemarks } from './metar-remarks.js';

// ---------------------------------------------------------------------------
// Raw API response shapes
// ---------------------------------------------------------------------------

/** Raw METAR record from the AWC API (format=json). */
export interface RawMetar extends RawRemarks {
  altim: number | null;
  clouds: RawCloudLayer[] | null;
  /**
   * The sky-condition summary AWC read off the observation. When `clouds` is
   * empty this is the whole sky statement — `CLR`/`SKC`/`CAVOK` for a clear or
   * insignificant-cloud report, `OVX` for a `VV///` obscuration whose height the
   * station could not determine — and the key is **absent from the JSON**, not
   * null, when the observation carried no readable sky-condition group at all.
   * When `clouds` carries layers this restates them and adds nothing.
   */
  cover?: string | null;
  dewp: number | null;
  elev: number | null;
  fltCat: string | null; // flight category: 'VFR' | 'MVFR' | 'IFR' | 'LIFR'
  icaoId: string;
  lat: number;
  lon: number;
  metarType: string | null; // 'METAR' | 'SPECI'
  name: string | null;
  obsTime: number; // Unix epoch seconds
  qcField: number | null;
  rawOb: string;
  receiptTime: string; // ISO 8601 string
  reportTime: string; // ISO 8601 string
  temp: number | null;
  /**
   * Vertical visibility into an obscuration, in HUNDREDS of feet — a `VV002`
   * group arrives as `2` alongside a `clouds[].base` of 200. The AWC schema
   * documents this field as "Vertical visibility in feet" and the live METAR
   * endpoint disagrees. The TAF endpoint publishes the same field name in feet,
   * so no conversion may be shared between the two.
   */
  vertVis: number | null;
  visib: string | number | null; // '10+', '3', '1/2', or a number from the API
  wdir: number | string | null; // 'VRB' when variable direction
  wgst: number | null;
  wspd: number | null;
  wxString: string | null; // present weather group, e.g. 'BR', '+RA BR'
}

export interface RawCloudLayer {
  base: number | null; // base altitude in feet
  cover: string; // 'FEW', 'SCT', 'BKN', 'OVC', 'SKC', 'CLR', 'CAVOK', 'OVX'
}

/** Raw TAF forecast period from the AWC API. */
export interface RawTafForecastPeriod {
  altim?: number | null;
  clouds: RawTafCloudLayer[] | null;
  fcstChange: string | null; // 'FM', 'TEMPO', 'BECMG', 'PROB', or null
  icgTurb?:
    | {
        impactVar: string;
        intensity?: number | null;
        minAlt?: number | null;
        maxAlt?: number | null;
      }[]
    | null;
  notDecoded?: string | null;
  probability: number | null;
  temp?: { validTime: number; surfaceTemp: number; maxOrMin: string }[] | null;
  timeBec?: number | null;
  timeFrom: number; // Unix epoch seconds
  timeTo: number; // Unix epoch seconds
  vertVis?: number | null;
  visib: string | number | null;
  wdir: number | string | null;
  wgst: number | null;
  wshearDir?: number | null;
  wshearHgt?: number | null;
  wshearSpd?: number | null;
  wspd: number | null;
  wxString: string | null;
}

export interface RawTafCloudLayer {
  base: number | null;
  cover: string;
  type: string | null; // 'CB', 'TCU', or null
}

/** Raw TAF record from the AWC API. */
export interface RawTaf {
  bulletinTime?: string | null;
  dbPopTime?: string | null;
  elev: number | null;
  fcsts: RawTafForecastPeriod[];
  icaoId: string;
  issueTime: string; // ISO 8601 string
  lat: number;
  lon: number;
  mostRecent?: boolean | null;
  name: string | null;
  prior?: number | null;
  rawTAF: string;
  remarks?: string | null;
  validTimeFrom: number; // Unix epoch seconds
  validTimeTo: number; // Unix epoch seconds
}

/** Raw PIREP record from the AWC API. */
export interface RawPirep {
  acType: string | null;
  brkAction?: string | null;
  clouds: RawPirepCloudLayer[] | null;
  fltLvl: number | null; // flight level (e.g. 270 = FL270 = 27000 ft)
  fltLvlType?: string | null;
  icaoId: string; // Always 'KWBC' — the collection center, not the queried station
  // Icing layers (up to 2)
  icgBas1?: number | null;
  icgBas2?: number | null;
  icgInt1?: string | null;
  icgInt2?: string | null;
  icgTop1?: number | null;
  icgTop2?: number | null;
  icgType1?: string | null;
  icgType2?: string | null;
  lat: number;
  lon: number;
  obsTime: number; // Unix epoch seconds
  pirepType: string | null; // PIREP, Urgent PIREP, AIREP, AMDAR; open source vocabulary.
  qcField?: number | null;
  rawOb: string;
  receiptTime: string;
  // Turbulence layers (up to 2)
  tbBas1?: number | null;
  tbBas2?: number | null;
  tbFreq1?: string | null;
  tbFreq2?: string | null;
  tbInt1?: string | null;
  tbInt2?: string | null;
  tbTop1?: number | null;
  tbTop2?: number | null;
  tbType1?: string | null;
  tbType2?: string | null;
  temp?: number | null;
  vertGust?: number | null;
  visib: number | string | null;
  wdir?: number | null;
  wspd?: number | null;
  wxString: string | null;
}

export interface RawPirepCloudLayer {
  base: number | null;
  cover: string;
  top: number | null;
}

/** Raw AIRSIGMET record from the AWC API. */
export interface RawAirSigmet {
  airSigmetType: string | null; // Pinned to 'SIGMET' — the endpoint serves no AIRMET
  alphaChar?: string | null;
  altitudeHi1: number | null;
  altitudeHi2?: number | null;
  altitudeLow1: number | null;
  altitudeLow2?: number | null;
  coords: { lat: number; lon: number }[];
  creationTime?: string | null;
  hazard: string | null;
  icaoId: string; // issuing center ICAO ID
  movementDir: number | null;
  movementSpd: number | null;
  postProcessFlag?: string | null;
  rawAirSigmet: string;
  receiptTime?: string | null;
  seriesId: string;
  severity: number | null;
  validTimeFrom: number; // Unix epoch seconds
  validTimeTo: number; // Unix epoch seconds
}

/** Raw station info record from the AWC API. */
export interface RawStationInfo {
  country: string | null;
  elev: number | null;
  faaId: string | null;
  iataId: string | null;
  icaoId: string | null;
  id: string;
  lat: number;
  lon: number;
  priority?: number | null;
  site: string;
  siteType: string[];
  state: string | null;
  wmoId?: string | null;
}

// ---------------------------------------------------------------------------
// Normalized domain types (output from service methods)
// ---------------------------------------------------------------------------

export interface NormalizedCloudLayer {
  base_ft: number;
  cover: string;
}

/**
 * How a ceiling was determined. A broken or overcast layer base is `measured`;
 * vertical visibility into an obscuration is `indefinite`, which ATIS and AWOS
 * phraseology state differently ("INDEFINITE CEILING") because the height is
 * how far a pilot can see up into the obscuring phenomenon, not a layer bottom.
 */
export type MetarCeilingType = 'measured' | 'indefinite';

/** Present weather as reported and as decoded. */
export interface NormalizedPresentWeather {
  decoded: string;
  raw: string;
}

/**
 * A decoded METAR. The nullable numeric observations (`altimeter_inhg`,
 * `dewpoint_c`, `temp_c`, `wind.speed_kt`) are null when upstream omitted the
 * corresponding group — 0 is a real reading for every one of them and must not
 * stand in for "not reported". `elevation_ft` is a station property rather than
 * an observation and is always present.
 */
export interface NormalizedMetar {
  altimeter_inhg: number | null;
  ceiling_ft: number | null;
  /** Null exactly when `ceiling_ft` is null. */
  ceiling_type: MetarCeilingType | null;
  clouds: NormalizedCloudLayer[];
  dewpoint_c: number | null;
  elevation_ft: number;
  flight_category: string; // 'VFR' | 'MVFR' | 'IFR' | 'LIFR'
  lat: number;
  lon: number;
  metar_type: string; // 'METAR' | 'SPECI'
  name: string;
  observed_at: string; // ISO 8601
  /** Null when the observation carried no weather group. */
  present_weather: NormalizedPresentWeather | null;
  raw_metar: string;
  remarks_decoded: ReturnType<typeof metarRemarks>;
  /**
   * The sky condition the observation stated when it published no layer
   * heights — `CLR`, `SKC`, `CAVOK`, or `OVX` for an obscuration whose layer
   * carried no height. Null when `clouds` carries layers (they are
   * the statement) and also when the observation carried no sky-condition group
   * at all, which `clouds` being empty separates: an empty `clouds` beside a
   * null here is an unreported sky, never a clear one.
   */
  sky_condition: string | null;
  station_id: string;
  temp_c: number | null;
  visibility_sm: string;
  wind: {
    direction_deg: number | null;
    speed_kt: number | null;
    gust_kt: number | null;
  };
}

/**
 * A forecast cloud layer. An `OVX` layer is the decoded form of a `VVhhh`
 * group — the sky is obscured and `base_ft` is the vertical visibility into it,
 * taken from the period's `vertVis` because AWC leaves the layer's own base null.
 */
export interface NormalizedTafCloudLayer {
  base_ft: number;
  cover: string;
  type: string | null;
}

/**
 * Forecast non-convective low-level wind shear, from a `WShwshwshws/dddffKT`
 * group. `height_ft` is the top of the shear layer, and the direction and speed
 * are the forecast wind *at* that height — not a shear direction or magnitude.
 */
export interface NormalizedTafWindShear {
  direction_deg: number;
  height_ft: number;
  speed_kt: number;
}

export interface NormalizedTafPeriod {
  altimeter_hpa: number | null;
  change_type: string | null;
  clouds: NormalizedTafCloudLayer[];
  from: string; // ISO 8601
  icing_turbulence: {
    kind: string;
    intensity_code: number | null;
    min_altitude_ft: number | null;
    max_altitude_ft: number | null;
  }[];
  /**
   * Text AWC attached to this period without decoding it — upstream
   * `notDecoded`, trimmed — or null when it decoded everything. Usually a
   * cloud layer past the decoder's three-layer limit. Upstream can attach a
   * TEMPO group's leftover to the period after it, so the text stays on the
   * period it arrived on and is never parsed into `clouds`.
   */
  not_decoded: string | null;
  probability: number | null;
  /**
   * The sky condition this period forecast when it published no layer heights —
   * `SKC` or `NSC` for a clear or insignificant-cloud forecast, which AWC
   * publishes as a cover with a null base and no height to render. Null when
   * `clouds` carries layers (they are the statement) and also when the period
   * carried no cloud element at all, which `clouds` being empty separates: an
   * empty `clouds` beside a null here forecasts nothing about cloud. On a TEMPO
   * or PROB group that means the prevailing forecast's cloud stands unchanged.
   */
  sky_condition: string | null;
  temperature_forecasts: { kind: string; valid_at: string; temperature_c: number }[];
  to: string; // ISO 8601
  transition_end: string | null;
  /**
   * Vertical visibility into a forecast obscuration, in feet AGL — the TAF
   * endpoint publishes this in feet, unlike METAR's hundreds of feet. Null when
   * the period forecasts no obscuration; 0 is a surface-level indefinite ceiling.
   */
  vertical_visibility_ft: number | null;
  visibility_sm: string | null;
  /** Null when the period carried no weather group. */
  weather: NormalizedPresentWeather | null;
  wind: {
    direction_deg: number | null;
    /** Null when the period carries no wind element; 0 is a forecast calm. */
    speed_kt: number | null;
    gust_kt: number | null;
  };
  /**
   * Null when the period carried no non-convective LLWS group — which is not a
   * forecast of smooth air. The group is excluded from TEMPO and PROB periods
   * and shear is assumed present in convective activity.
   */
  wind_shear: NormalizedTafWindShear | null;
}

export interface NormalizedTaf {
  amended: boolean | null;
  forecast_periods: NormalizedTafPeriod[];
  issued_at: string; // ISO 8601
  name: string;
  raw_taf: string;
  remarks: string | null;
  station_id: string;
  valid_from: string; // ISO 8601
  valid_to: string; // ISO 8601
}

export interface NormalizedTurbulenceLayer {
  base_ft: number | null;
  frequency: string | null;
  intensity: string;
  top_ft: number | null;
  type: string | null;
}

export interface NormalizedIcingLayer {
  base_ft: number | null;
  intensity: string;
  top_ft: number | null;
  type: string | null;
}

/** A PIREP cloud layer. Upstream encodes an unreported base or top as 0. */
export interface NormalizedPirepCloudLayer {
  base_ft: number | null;
  cover: string;
  top_ft: number | null;
}

/**
 * Wind aloft at a report's altitude. AWC decodes direction and speed together
 * or leaves both null, so the pair is one nullable object rather than two
 * nullable scalars.
 */
export interface NormalizedPirepWind {
  direction_deg: number;
  speed_kt: number;
}

export interface NormalizedPirep {
  aircraft_type: string | null;
  /** Null when the report gave no flight level (`/FLUNKN/`, `/FLDURC/`, `/FLDURD/`). */
  altitude_ft: number | null;
  /** Decoded source braking action; null when absent, never inferred from remarks. */
  braking_action: string | null;
  clouds: NormalizedPirepCloudLayer[] | null;
  icing: NormalizedIcingLayer[];
  lat: number;
  lon: number;
  observed_at: string; // ISO 8601
  pirep_type: string; // PIREP, Urgent PIREP, AIREP, AMDAR; open source vocabulary.
  raw_pirep: string;
  /** Outside air temperature in °C. Null when absent or reported unknown; 0 is a reading. */
  temp_c: number | null;
  turbulence: NormalizedTurbulenceLayer[];
  visibility_sm: number | null;
  /** True for FV99SM, false for measured distances and null for no reading. */
  visibility_unrestricted: boolean | null;
  /**
   * The `/WX` flight-weather group, raw and decoded — never `/RM` remarks,
   * which AWC does not decode. Null when the report carried no phenomena.
   */
  weather: NormalizedPresentWeather | null;
  /** Null unless AWC decoded both direction and speed. */
  wind: NormalizedPirepWind | null;
}

export interface NormalizedAdvisory {
  advisory_type: string;
  altitude_high_ft: number | null;
  altitude_high_open: boolean;
  altitude_low_ft: number | null;
  fir_id: string | null;
  fir_name: string | null;
  geometry: { kind: string | null; parts: AdvisoryPoint[][] } | null;
  hazard: string | null;
  issued_by: string | null;
  issued_by_name: string | null;
  movement: {
    direction_deg: number | null;
    speed_kt: number | null;
    direction_text?: string | null;
    stationary?: boolean | null;
  } | null;
  polygon: AdvisoryPoint[] | null;
  qualifier: string | null;
  raw_text: string | null;
  series_id: string | null;
  severity: number | null;
  source: AdvisorySource;
  tendency: string | null;
  valid_from: string | null; // ISO 8601
  valid_to: string | null; // ISO 8601
}

/** Independent AWC advisory product feeds. */
export type AdvisorySource = 'sigmet' | 'isigmet' | 'cwa';
/** Decoded finite geographic coordinates. */
export interface AdvisoryPoint {
  lat: number;
  lon: number;
}
/** Coverage counts exclude unreadable rows and precede bbox filtering. */
export interface AdvisoryCoverage {
  altitude_filter: 'upstream' | 'client' | null;
  altitude_unknown: number | null;
  cancelled: number | null;
  drawn: number | null;
  message?: string;
  source: AdvisorySource;
  status: 'ok' | 'failed' | 'not_applicable';
}
/** Request-level advisory disclosures. */
export interface AdvisorySummary {
  altitudeSelection?: {
    requested_ft: number;
    level: number;
    band_low_ft: number;
    band_high_ft: number;
  };
  coverage: AdvisoryCoverage[];
  drawn: number;
  matched: number;
  partial: boolean;
  unlocated: number;
}

/** AWC supplies a runway alignment without identifying its north reference. */
export interface StationRunway {
  alignment_deg: number | null;
  id: string | null;
  length_ft: number | null;
  surface: string | null;
  width_ft: number | null;
}

export interface NormalizedStation {
  /** Published alias fields that matched a requested code after exact lookup. */
  alias_matches?: { code: string; fields: ('iataId' | 'faaId')[] }[];
  /** The row was supplied by the alias snapshot alone, without a stationinfo match. */
  aliasOnly?: true;
  country: string;
  data_types: string[];
  /** Null when the station carries no elevation upstream; 0 is a sea-level site. */
  elevation_ft: number | null;
  faa_id: string | null;
  iata_id: string | null;
  icao_id: string | null;
  /**
   * The registry's own identifier, and the only one every entry carries — 375 of
   * 1,600 rows across four live bbox draws have null ICAO, IATA, and FAA IDs.
   * A `stationinfo` lookup resolves against this field case-insensitively.
   * Snapshot alias matches carry their own provenance for reconciliation.
   *
   * Carried for that reconciliation and deliberately absent from the tool's
   * output schema, which strips it — publishing it would change the `stations`
   * payload. See decision 22 in docs/design.md.
   */
  id: string;
  lat: number;
  lon: number;
  /** Source-published variation, east positive; unknown syntax retains source text. */
  magnetic_declination?: { degrees: number | null; source: string } | null;
  name: string;
  /** Null for area searches and unavailable airport data. An empty list is explicit. */
  runways: StationRunway[] | null;
  state: string;
}
