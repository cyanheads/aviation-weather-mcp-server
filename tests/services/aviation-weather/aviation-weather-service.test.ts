/**
 * @fileoverview Tests for AviationWeatherService normalization — exercises the
 * meters→feet elevation conversion end to end (the tool tests mock the service
 * at the normalized level, so the conversion only runs here) plus the outgoing
 * query strings each AWC endpoint receives.
 * @module tests/services/aviation-weather/aviation-weather-service.test
 */

import { gzipSync } from 'node:zlib';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createMockContext,
  type FetchMockHarness,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep withRetry (and everything else) real; stub only the network call so raw
// AWC payloads flow through the real normalizeMetar / normalizeStation path.
vi.mock('@cyanheads/mcp-ts-core/utils', async (importActual) => {
  const actual = await importActual<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return { ...actual, fetchWithTimeout: vi.fn() };
});

import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { aviationGetMetar } from '@/mcp-server/tools/definitions/aviation-get-metar.tool.js';
import { aviationGetPireps } from '@/mcp-server/tools/definitions/aviation-get-pireps.tool.js';
import { aviationGetTaf } from '@/mcp-server/tools/definitions/aviation-get-taf.tool.js';
import {
  AviationWeatherService,
  initAviationWeatherService,
} from '@/services/aviation-weather/aviation-weather-service.js';
import type {
  RawAirSigmet,
  RawMetar,
  RawPirep,
  RawStationInfo,
  RawTaf,
  RawTafForecastPeriod,
} from '@/services/aviation-weather/types.js';

/** Build a Response-like stub carrying a JSON body for fetchJson to parse. */
function jsonResponse(body: unknown): Response {
  return {
    status: 200,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** The URL handed to the most recent fetchWithTimeout call. */
function lastRequestUrl(): string {
  return String(vi.mocked(fetchWithTimeout).mock.calls.at(-1)?.[0]);
}

/** Match a query parameter with an exact value, not a prefix of a longer one. */
function queryParam(key: string, value: number | string): RegExp {
  return new RegExp(`[?&]${key}=${value}(?:&|$)`);
}

const svc = new AviationWeatherService({} as AppConfig, {} as StorageService);

describe('AWC historical retrieval', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-11-14T06:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps range and retention reasons distinct from genuine no-data responses', async () => {
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const request = (as_of: string) =>
      runToolContract(aviationGetMetar, { station_ids: ['KDEN'], as_of });
    for (const [date, reason] of [
      ['2026-11-14T06:00:00.001Z', 'future_as_of'],
      ['2026-10-15T05:59:59.999Z', 'outside_retention'],
    ] as const) {
      const result = await request(date);
      expect(result.structuredContent).toMatchObject({ error: { data: { reason } } });
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining(reason) });
    }
    const malformed = await request('2026-02-29T05:30:37.123Z');
    expect(malformed.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(fetchWithTimeout).not.toHaveBeenCalled();

    vi.mocked(fetchWithTimeout)
      .mockRejectedValueOnce(
        new McpError(JsonRpcErrorCode.InvalidParams, 'HTTP 400', {
          status: 400,
          body: JSON.stringify({
            status: 'error',
            error: 'Data is available for up to 30 days for date',
          }),
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const boundary = '2026-10-15T06:00:00Z';
    const rejected = await request(boundary);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'outside_retention',
          recovery: { hint: expect.stringContaining('30 days') },
        },
      },
    });
    const empty = await request(boundary);
    expect(empty.structuredContent).toMatchObject({
      error: { data: { reason: 'no_stations_found' } },
    });
    expect(empty.content[0]).toMatchObject({ text: expect.stringContaining(boundary) });
  });

  it('preserves the issuance and a validity start after the historical TAF anchor', async () => {
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const as_of = '2026-11-12T05:30:37.123Z';
    const issued_at = '2026-11-12T05:20:00.000Z';
    const valid_from = '2026-11-12T06:00:00.000Z';
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([
        {
          ...rawTafKSEA,
          issueTime: issued_at,
          validTimeFrom: Date.parse(valid_from) / 1000,
        },
      ]),
    );
    const result = await runToolContract(aviationGetTaf, { station_ids: ['KSEA'], as_of });
    expect(result.structuredContent).toMatchObject({ forecasts: [{ issued_at, valid_from }] });
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining(`**Issued:** ${issued_at} | **Valid:** ${valid_from}`),
    });
  });

  it.each([false, true])('adds the anchor to every radial PIREP draw (split=%s)', async (split) => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(
        jsonResponse(split ? [{ id: 'PASY', icaoId: 'PASY', lat: 52.7, lon: 179.9 }] : []),
      )
      .mockImplementation(async () => jsonResponse([]));
    const asOf = '2026-11-12T05:30:37Z';
    await svc.fetchPireps({ stationId: 'PASY', hours: 48, asOf }, createMockContext());
    const [lookup, ...draws] = vi.mocked(fetchWithTimeout).mock.calls.map(([url]) => new URL(url));
    expect(lookup?.searchParams.get('date')).toBeNull();
    expect(draws).toHaveLength(split ? 2 : 1);
    for (const { searchParams } of draws) {
      expect(searchParams.get('date')).toBe(asOf);
      expect(searchParams.get('age')).toBe('48');
      expect(searchParams.has(split ? 'bbox' : 'distance')).toBe(true);
    }
  });

  it('adds the exact UTC anchor to observation and forecast queries', async () => {
    vi.mocked(fetchWithTimeout).mockImplementation(async () => jsonResponse([]));
    const ctx = createMockContext();
    const asOf = '2026-11-12T05:30:37.123Z';
    await svc.fetchMetar({ stationIds: ['KDEN'], hours: 720, asOf }, ctx);
    await svc.fetchTaf(['KSEA'], ctx, asOf);
    await svc.fetchPireps(
      { bbox: { minLat: 47, minLon: -123, maxLat: 49, maxLon: -121 }, hours: 48, asOf },
      ctx,
    );
    const [metar, taf, pirep] = vi
      .mocked(fetchWithTimeout)
      .mock.calls.map(([url]) => new URL(url).searchParams);
    expect([metar?.get('date'), taf?.get('date'), pirep?.get('date')]).toEqual([asOf, asOf, asOf]);
    expect(taf?.get('time')).toBe('issue');
    expect(metar?.get('hours')).toBe('720');
    expect(pirep?.get('age')).toBe('48');
  });

  it('omits date and issuance mode on current requests', async () => {
    vi.mocked(fetchWithTimeout).mockImplementation(async () => jsonResponse([]));
    const ctx = createMockContext();
    await svc.fetchMetar({ stationIds: ['KDEN'], hours: 1 }, ctx);
    await svc.fetchTaf(['KSEA'], ctx);
    await svc.fetchPireps(
      { bbox: { minLat: 47, minLon: -123, maxLat: 49, maxLon: -121 }, hours: 3 },
      ctx,
    );
    expect(
      vi.mocked(fetchWithTimeout).mock.calls.map(([url]) => String(url).split('/api/data/')[1]),
    ).toEqual([
      'metar?ids=KDEN&format=json&hours=1',
      'taf?ids=KSEA&format=json',
      'pirep?bbox=47,-123,49,-121&format=json&age=3',
    ]);
  });
});

describe('AWC weather survey selectors', () => {
  it.each([
    [47.123456, -122.765432, 48.123456, -121.765432, '47.123456,-122.765432,48.123456,-121.765432'],
    [
      47.1234567,
      -122.7654321,
      48.1234567,
      -121.7654321,
      '47.123456,-122.765433,48.123457,-121.765432',
    ],
    [-1e-9, -180, 90, 1e-8, '-0.000001,-180,90,0.000001'],
    [-90, -1e-10, -89.9999999, 180, '-90,-0.000001,-89.999999,180'],
    [0, 0, 0, 0, '0,0,0,0'],
  ] as const)(
    'encloses %s,%s,%s,%s on all four AWC endpoints',
    async (minLat, minLon, maxLat, maxLon, expected) => {
      vi.mocked(fetchWithTimeout).mockImplementation(async () => jsonResponse([]));
      const ctx = createMockContext();
      const bbox = { minLat, minLon, maxLat, maxLon };
      await svc.fetchMetar({ bbox, hours: 1 }, ctx);
      await svc.fetchTaf({ bbox }, ctx);
      await svc.fetchPireps({ bbox, hours: 3 }, ctx);
      await svc.fetchStations({ bbox }, ctx);
      expect(
        vi
          .mocked(fetchWithTimeout)
          .mock.calls.map(([url]) => new URL(url).searchParams.get('bbox')),
      ).toEqual([expected, expected, expected, expected]);
    },
  );

  it('resolves exact station positions in one query without airport enrichment', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(
      jsonResponse([
        { id: 'KSEA', icaoId: 'KSEA', lat: 47.44, lon: -122.31, country: 'US', state: 'WA' },
        { id: 'EGLL', lat: 51.47, lon: -0.45 },
        { id: 'XXXX', lat: null, lon: 0 },
        { id: 'ZZZZ', lat: 0, lon: 181 },
        { id: 'QWER', lat: 1, lon: 1 },
      ]),
    );
    const positions = await svc.fetchStationPositions(
      ['KSEA', 'EGLL', 'XXXX', 'ZZZZ'],
      createMockContext(),
    );
    expect(fetchWithTimeout).toHaveBeenCalledOnce();
    expect(new URL(lastRequestUrl()).searchParams.get('ids')).toBe('KSEA,EGLL,XXXX,ZZZZ');
    expect(positions).toEqual(
      new Map([
        ['KSEA', { lat: 47.44, lon: -122.31, country: 'US', state: 'WA' }],
        ['EGLL', { lat: 51.47, lon: -0.45, country: null, state: null }],
      ]),
    );
  });

  it.each([
    ['TAF AMD KSEA 140500Z 1405/1511', ' NO AMDS', true, 'yes'],
    ['TAF KSEA 140500Z 1405/1511 AMD NOT SKED', ' AMD NOT SKED', false, 'no'],
    ['TAF COR KSEA 140500Z 1405/1511', 'NO AMDS', false, 'no'],
    ['unknown', 'RMK AMD', null, 'unknown'],
    ['TAF KSEA 140500Z 1405/1511', ' AMD ', true, 'yes'],
    ['TAF COR KSEA 140500Z 1405/1511', 'AMD', true, 'yes'],
    ['unknown', ' AMD', true, 'yes'],
  ] as const)('classifies %s with remarks %s', async (rawTAF, remarks, amended, reading) => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawTafKSEA, rawTAF, remarks }]),
    );
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const result = await runToolContract(aviationGetTaf, { station_ids: ['KSEA'] });
    expect(result.structuredContent).toMatchObject({
      forecasts: [{ amended, remarks: remarks.trim(), raw_taf: rawTAF }],
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain(`**Amended:** ${reading}`);
    expect(text).toContain(`**Remarks:** ${remarks.trim()}`);
    expect(text).toContain(rawTAF);
  });

  it('preserves live-shape supplemental TAF fields through both response surfaces', async () => {
    const period = rawTafKSEA.fcsts[0]!;
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([
        {
          ...rawTafKSEA,
          rawTAF: 'TAF AMD KSEA 140500Z 1405/1511 BECMG 1507/1508 650709 520006',
          remarks: '',
          fcsts: [
            {
              ...period,
              fcstChange: 'BECMG',
              timeFrom: 1794726000,
              timeTo: 1794740400,
              timeBec: 1794729600,
              altim: 1008,
              temp: [
                { validTime: 1794632400, surfaceTemp: -2, maxOrMin: 'MIN' },
                { validTime: 1794664800, surfaceTemp: 0, maxOrMin: 'MAX' },
              ],
              icgTurb: [
                { impactVar: 'ICE', intensity: 5, minAlt: 7000, maxAlt: 16000 },
                { impactVar: 'TURB', intensity: 2, minAlt: null, maxAlt: 6000 },
                { impactVar: 'ICE', intensity: null, minAlt: null, maxAlt: null },
                { impactVar: 'TURB', intensity: null, minAlt: null, maxAlt: null },
                { impactVar: 'ICE', intensity: 0, minAlt: null, maxAlt: null },
              ],
            },
            { ...period, fcstChange: 'BECMG', timeBec: period.timeTo, temp: null, icgTurb: null },
            period,
          ],
        },
        {
          ...rawTafKSEA,
          icaoId: 'KBFI',
          rawTAF: 'TAF COR KBFI 140530Z 1406/1512',
          remarks: ' COR',
        },
        {
          ...rawTafKSEA,
          icaoId: 'KJFK',
          rawTAF: 'TAF KJFK 140540Z 1406/1512 NO AMDS',
          remarks: ' RMK NXT FCST BY 140900Z',
        },
        { ...rawTafKSEA, icaoId: 'KBOS', rawTAF: 'unrecognized AMD header' },
      ]),
    );
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const result = await runToolContract(aviationGetTaf, {
      station_ids: ['KSEA', 'KBFI', 'KJFK', 'KBOS'],
    });
    expect(result.structuredContent).toMatchObject({
      forecasts: [
        {
          amended: true,
          remarks: null,
          forecast_periods: [
            {
              transition_end: '2026-11-15T08:00:00.000Z',
              altimeter_hpa: 1008,
              from: '2026-11-15T07:00:00.000Z',
              to: '2026-11-15T11:00:00.000Z',
              temperature_forecasts: [
                { kind: 'MIN', temperature_c: -2, valid_at: '2026-11-14T05:00:00.000Z' },
                { kind: 'MAX', temperature_c: 0, valid_at: '2026-11-14T14:00:00.000Z' },
              ],
              icing_turbulence: [
                { kind: 'ICE', intensity_code: 5, min_altitude_ft: 7000, max_altitude_ft: 16000 },
                { kind: 'TURB', intensity_code: 2, min_altitude_ft: null, max_altitude_ft: 6000 },
                { kind: 'ICE', intensity_code: null, min_altitude_ft: null, max_altitude_ft: null },
                {
                  kind: 'TURB',
                  intensity_code: null,
                  min_altitude_ft: null,
                  max_altitude_ft: null,
                },
                { kind: 'ICE', intensity_code: 0, min_altitude_ft: null, max_altitude_ft: null },
              ],
            },
            {
              transition_end: '2026-01-16T00:00:00.000Z',
              to: '2026-01-16T00:00:00.000Z',
              temperature_forecasts: [],
              icing_turbulence: [],
            },
            {
              transition_end: null,
              altimeter_hpa: null,
              temperature_forecasts: [],
              icing_turbulence: [],
            },
          ],
        },
        { amended: false, remarks: 'COR' },
        { amended: false, remarks: 'RMK NXT FCST BY 140900Z' },
        { amended: null },
      ],
    });
    const text = JSON.stringify(result.content);
    for (const fragment of [
      '2026-11-15T08:00:00.000Z',
      '1008 hPa',
      'MIN -2 °C',
      'MAX 0 °C',
      'TURB code 2, minimum unknown, maximum 6000 ft',
      'ICE code unknown, minimum unknown, maximum unknown',
      'TURB code unknown, minimum unknown, maximum unknown',
      'ICE code 0, minimum unknown, maximum unknown',
      'RMK NXT FCST BY 140900Z',
    ]) {
      expect(text).toContain(fragment);
    }
  });

  it('builds TAF bbox and TAF/METAR state URLs and keeps the returned station identities', async () => {
    const bbox = { minLat: 47, minLon: -123, maxLat: 48, maxLon: -122 };
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse([rawTafKSEA, { ...rawTafKSEA, icaoId: 'KBFI' }]))
      .mockResolvedValueOnce(jsonResponse([{ ...rawTafKSEA, icaoId: 'KDCA' }]))
      .mockResolvedValueOnce(jsonResponse([{ ...rawMetarKDEN, icaoId: 'KSEA' }]));
    const ctx = createMockContext();
    const box = await svc.fetchTaf({ bbox }, ctx);
    const stateTaf = await svc.fetchTaf({ state: 'DC' }, ctx);
    const stateMetar = await svc.fetchMetar({ state: 'WA', hours: 1 }, ctx);
    expect(box.map(({ station_id }) => station_id)).toEqual(['KSEA', 'KBFI']);
    expect(stateTaf.map(({ station_id }) => station_id)).toEqual(['KDCA']);
    expect(stateMetar.map(({ station_id }) => station_id)).toEqual(['KSEA']);
    expect(
      vi.mocked(fetchWithTimeout).mock.calls.map(([url]) => String(url).split('/api/data/')[1]),
    ).toEqual([
      'taf?bbox=47,-123,48,-122&format=json',
      'taf?ids=%40DC&format=json',
      'metar?ids=%40WA&format=json&hours=1',
    ]);
  });
});

beforeEach(() => {
  // A test that forgets to mock its response fails loudly on this rejection
  // instead of reading an undefined Response.
  vi.mocked(fetchWithTimeout).mockReset().mockRejectedValue(new Error('unmocked fetch'));
});

// ---------------------------------------------------------------------------
// Fixtures — raw upstream shapes (elev is METERS)
// ---------------------------------------------------------------------------

/** KDEN raw METAR — elev 1656 m (charted field elevation 5434 ft). */
const rawMetarKDEN: RawMetar = {
  altim: 1013,
  clouds: [],
  // A `CLR` group carries no layer; AWC states the condition here instead.
  cover: 'CLR',
  dewp: -2,
  elev: 1656,
  fltCat: 'VFR',
  icaoId: 'KDEN',
  lat: 39.8466,
  lon: -104.6562,
  metarType: 'METAR',
  name: 'Denver Intl',
  obsTime: 1768500000,
  qcField: null,
  rawOb: 'KDEN 151853Z 18008KT 10SM CLR 05/M02 A2992',
  receiptTime: '2026-01-15T18:53:00Z',
  reportTime: '2026-01-15T18:53:00Z',
  slp: null,
  temp: 5,
  vertVis: null,
  visib: '10+',
  wdir: 180,
  wgst: null,
  wspd: 8,
  wxString: null,
};

/** KSEA raw station info — elev 115 m. */
const rawStationKSEA: RawStationInfo = {
  country: 'US',
  elev: 115,
  faaId: 'SEA',
  iataId: 'SEA',
  icaoId: 'KSEA',
  id: 'KSEA',
  lat: 47.4499,
  lon: -122.3117,
  priority: null,
  site: 'Seattle-Tacoma Intl',
  siteType: ['METAR', 'TAF'],
  state: 'WA',
  wmoId: null,
};

/**
 * The only station AWC reports under state DC — a mesonet site with every
 * identifier null. DC proper has no airport of its own; KDCA/KIAD/KBWI all
 * carry VA or MD.
 */
const rawStationWASD2: RawStationInfo = {
  country: 'US',
  elev: 0,
  faaId: null,
  iataId: null,
  icaoId: null,
  id: 'WASD2',
  lat: 38.87,
  lon: -77.02,
  priority: 8,
  site: 'Washington DC',
  siteType: [],
  state: 'DC',
  wmoId: null,
};

/** A neighbouring Maryland station — the state filter must drop it from a DC query. */
const rawStationKBWI: RawStationInfo = {
  country: 'US',
  elev: 44,
  faaId: 'BWI',
  iataId: 'BWI',
  icaoId: 'KBWI',
  id: 'KBWI',
  lat: 39.1754,
  lon: -76.6683,
  priority: null,
  site: 'Baltimore/Washington Intl',
  siteType: ['METAR', 'TAF'],
  state: 'MD',
  wmoId: null,
};

/** KSEA raw TAF with one base forecast period. */
const rawTafKSEA: RawTaf = {
  elev: 115,
  fcsts: [
    {
      clouds: [{ base: 2500, cover: 'BKN', type: null }],
      fcstChange: null,
      probability: null,
      timeFrom: 1768500000,
      timeTo: 1768521600,
      visib: '6+',
      wdir: 180,
      wgst: null,
      wspd: 12,
      wxString: null,
    },
  ],
  icaoId: 'KSEA',
  issueTime: '2026-01-15T17:30:00Z',
  lat: 47.4499,
  lon: -122.3117,
  name: 'Seattle-Tacoma Intl',
  rawTAF: 'KSEA 151730Z 1518/1618 18012KT P6SM BKN025',
  validTimeFrom: 1768500000,
  validTimeTo: 1768586400,
};

/** Raw PIREP record — enough to normalize; the URL is what these tests read. */
const rawPirep: RawPirep = {
  acType: 'B737',
  clouds: null,
  fltLvl: 270,
  icaoId: 'KWBC',
  lat: 47.5,
  lon: -122.3,
  obsTime: 1768500000,
  pirepType: 'PIREP',
  rawOb: 'KSEA UA /OV KSEA /TM 1830 /FL270 /TP B737',
  receiptTime: '2026-01-15T18:30:00Z',
  visib: null,
  wxString: null,
};

/**
 * A convective domestic SIGMET over the upper Midwest. Shaped after a live
 * `/airsigmet` row: `CONVECTIVE` is the only `hazard` value any draw taken
 * against this endpoint has carried.
 */
const rawAirSigmetBOSW0: RawAirSigmet = {
  airSigmetType: 'SIGMET',
  altitudeHi1: 25000,
  altitudeLow1: 5000,
  coords: [
    { lat: 42.0, lon: -90.0 },
    { lat: 44.0, lon: -90.0 },
    { lat: 44.0, lon: -87.0 },
    { lat: 42.0, lon: -87.0 },
  ],
  hazard: 'CONVECTIVE',
  icaoId: 'KKCI',
  movementDir: 270,
  movementSpd: 20,
  rawAirSigmet: 'KKCI SIGW 151800 CONVECTIVE SIGMET BOSW0',
  seriesId: 'BOSW0',
  severity: 3,
  validTimeFrom: 1768500000,
  validTimeTo: 1768514400,
};

/** A second advisory, over northern California — the bbox tests need two. */
const rawAirSigmetSFOT0: RawAirSigmet = {
  ...rawAirSigmetBOSW0,
  coords: [
    { lat: 37.0, lon: -122.0 },
    { lat: 38.0, lon: -122.0 },
    { lat: 38.0, lon: -120.0 },
  ],
  hazard: 'IFR',
  rawAirSigmet: 'KKCI SIGT0 IFR CONDS',
  seriesId: 'SFOT0',
  severity: null,
};

// ---------------------------------------------------------------------------
// Elevation unit conversion (issue #4)
// ---------------------------------------------------------------------------

describe('AviationWeatherService elevation conversion', () => {
  it('converts METAR elevation from meters to feet', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawMetarKDEN]));
    const ctx = createMockContext();
    const [obs] = await svc.fetchMetar({ stationIds: ['KDEN'], hours: 1 }, ctx);

    // Math.round(1656 m * 3.28084) === 5433 ft. (KDEN's charted field elevation
    // is 5434 ft; the 1 ft delta is AWC rounding elev to whole meters upstream.)
    expect(obs!.elevation_ft).toBe(5433);
  });

  it('falls back to 0 feet when METAR elevation is null', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([{ ...rawMetarKDEN, elev: null }]));
    const ctx = createMockContext();
    const [obs] = await svc.fetchMetar({ stationIds: ['KDEN'], hours: 1 }, ctx);

    expect(obs!.elevation_ft).toBe(0);
  });

  it('converts station elevation from meters to feet', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawStationKSEA]));
    const ctx = createMockContext();
    const [station] = await svc.fetchStations({ stationIds: ['KSEA'] }, ctx);

    // Math.round(115 m * 3.28084) === 377 ft.
    expect(station!.elevation_ft).toBe(377);
  });

  it('reports a null station elevation as unknown rather than sea level', async () => {
    // KKQA (Akutan, AK) carries no elevation upstream. 0 ft is a real sea-level
    // field, so it cannot double as "not on file".
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawStationKSEA, elev: null }]),
    );
    const ctx = createMockContext();
    const [station] = await svc.fetchStations({ stationIds: ['KSEA'] }, ctx);

    expect(station!.elevation_ft).toBeNull();
  });

  it('keeps a sea-level station at 0 feet', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([{ ...rawStationKSEA, elev: 0 }]));
    const ctx = createMockContext();
    const [station] = await svc.fetchStations({ stationIds: ['KSEA'] }, ctx);

    expect(station!.elevation_ft).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Unknown observations vs. genuine zeros (issue #15) — 0 is a real reading for
// every field here, so it cannot stand in for "upstream reported nothing"
// ---------------------------------------------------------------------------

describe('AviationWeatherService METAR unknown vs. genuine zero', () => {
  /** Normalize one raw METAR through the real service path. */
  async function normalize(overrides: Partial<RawMetar>) {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawMetarKDEN, ...overrides }]),
    );
    const [obs] = await svc.fetchMetar({ stationIds: ['KDEN'], hours: 1 }, createMockContext());
    return obs!;
  }

  it('reports a null wind speed as unknown', async () => {
    // KSLO: `METAR KSLO 130955Z 10SM 24/23 A2989 ...` — no dddssKT group at all.
    const obs = await normalize({ wspd: null, wdir: null });
    expect(obs.wind.speed_kt).toBeNull();
  });

  it('keeps a calm wind at 0 knots', async () => {
    // Raw `00000KT` — the most common genuine zero in the feed.
    const obs = await normalize({ wspd: 0, wdir: 0 });
    expect(obs.wind.speed_kt).toBe(0);
  });

  it('reports a null temperature as unknown', async () => {
    const obs = await normalize({ temp: null });
    expect(obs.temp_c).toBeNull();
  });

  it('keeps a 0 °C temperature', async () => {
    // Raw `00/M02` — freezing point, not a missing reading.
    const obs = await normalize({ temp: 0 });
    expect(obs.temp_c).toBe(0);
  });

  it('reports a null dewpoint as unknown', async () => {
    const obs = await normalize({ dewp: null });
    expect(obs.dewpoint_c).toBeNull();
  });

  it('keeps a 0 °C dewpoint', async () => {
    const obs = await normalize({ dewp: 0 });
    expect(obs.dewpoint_c).toBe(0);
  });

  it('reports a null altimeter as unknown', async () => {
    // Canadian AUTO stations (e.g. CWMJ) report SLP and omit the A#### group.
    const obs = await normalize({ altim: null });
    expect(obs.altimeter_inhg).toBeNull();
  });

  it('converts a reported altimeter from hPa to inHg', async () => {
    const obs = await normalize({ altim: 1013 });
    expect(obs.altimeter_inhg).toBe(29.91);
  });

  it('leaves an all-missing observation with no fabricated readings', async () => {
    // KACY: `METAR KACY 130954Z A2984 RMK AO2 SLPNO $` — wind, temp, and
    // dewpoint all absent in one record.
    const obs = await normalize({ wspd: null, wdir: null, temp: null, dewp: null });
    expect(obs).toMatchObject({
      temp_c: null,
      dewpoint_c: null,
      wind: { direction_deg: null, speed_kt: null },
    });
  });

  it('keeps METAR elevation a plain number at a sea-level field', async () => {
    // KMSY reports elev 0 and AWC never returned a null METAR elev in any
    // sampled region, so this field stays non-nullable.
    const obs = await normalize({ elev: 0 });
    expect(obs.elevation_ft).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// METAR obscuration and present weather (issue #16) — an obscuration is a
// ceiling, and this endpoint publishes vertVis in hundreds of feet
// ---------------------------------------------------------------------------

describe('AviationWeatherService METAR ceiling', () => {
  /** Normalize one raw METAR through the real service path. */
  async function normalize(overrides: Partial<RawMetar>) {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawMetarKDEN, ...overrides }]),
    );
    const [obs] = await svc.fetchMetar({ stationIds: ['KDEN'], hours: 1 }, createMockContext());
    return obs!;
  }

  it('reads an obscuration as an indefinite ceiling', async () => {
    // Live KDBQ: `SPECI KDBQ 131018Z AUTO 16004KT 1/4SM FG VV002 21/21 A2990`,
    // reported LIFR with no broken or overcast layer anywhere in the record.
    const obs = await normalize({
      clouds: [{ cover: 'OVX', base: 200 }],
      vertVis: 2,
      fltCat: 'LIFR',
      rawOb: 'SPECI KDBQ 131018Z AUTO 16004KT 1/4SM FG VV002 21/21 A2990 RMK AO2',
    });

    expect(obs.ceiling_ft).toBe(200);
    expect(obs.ceiling_type).toBe('indefinite');
  });

  it('reads vertVis as hundreds of feet, never as feet', async () => {
    // The AWC schema calls vertVis "Vertical visibility in feet" and the METAR
    // endpoint disagrees: every VV002 record pairs vertVis 2 with a 200 ft
    // layer base. Reading it as feet turns a 200 ft ceiling into a 2 ft one.
    const obs = await normalize({
      clouds: [],
      vertVis: 2,
      rawOb: 'SPECI KGCC 131000Z AUTO 00000KT 1/4SM FG VV002 11/11 A3001 RMK AO2',
    });

    expect(obs.ceiling_ft).toBe(200);
    expect(obs.ceiling_type).toBe('indefinite');
  });

  it.each([
    ['OVC', 100],
    ['BKN', 300],
  ])('reads a %s layer as a measured ceiling', async (cover, base) => {
    const obs = await normalize({ clouds: [{ cover, base }], vertVis: null });

    expect(obs.ceiling_ft).toBe(base);
    expect(obs.ceiling_type).toBe('measured');
  });

  it.each(['FEW', 'SCT'])('does not read a %s layer as a ceiling', async (cover) => {
    const obs = await normalize({ clouds: [{ cover, base: 200 }], vertVis: null });

    expect(obs.ceiling_ft).toBeNull();
    expect(obs.ceiling_type).toBeNull();
  });

  it('reports no ceiling for a clear sky', async () => {
    const obs = await normalize({ clouds: [], vertVis: null });

    expect(obs.ceiling_ft).toBeNull();
    expect(obs.ceiling_type).toBeNull();
  });

  it('takes the lowest qualifying layer when an obscuration sits below a broken layer', async () => {
    const obs = await normalize({
      clouds: [
        { cover: 'OVX', base: 200 },
        { cover: 'BKN', base: 3000 },
      ],
      vertVis: 2,
    });

    expect(obs.ceiling_ft).toBe(200);
    expect(obs.ceiling_type).toBe('indefinite');
  });

  it('takes the lowest qualifying layer when a broken layer sits below an obscuration', async () => {
    const obs = await normalize({
      clouds: [
        { cover: 'BKN', base: 100 },
        { cover: 'OVX', base: 800 },
      ],
      vertVis: 8,
    });

    expect(obs.ceiling_ft).toBe(100);
    expect(obs.ceiling_type).toBe('measured');
  });

  it('falls back to vertVis when the obscuration layer carries no base', async () => {
    // normalizeClouds drops a layer with no base, which would otherwise leave
    // the ceiling null and an obscured sky reading as no ceiling at all.
    const obs = await normalize({ clouds: [{ cover: 'OVX', base: null }], vertVis: 3 });

    expect(obs.ceiling_ft).toBe(300);
    expect(obs.ceiling_type).toBe('indefinite');
  });

  it('pairs a null ceiling_type with a null ceiling_ft and never otherwise', async () => {
    for (const raw of [
      { clouds: [], vertVis: null },
      { clouds: [{ cover: 'OVC', base: 900 }], vertVis: null },
      { clouds: [{ cover: 'OVX', base: 200 }], vertVis: 2 },
    ]) {
      const obs = await normalize(raw);
      expect(obs.ceiling_type === null).toBe(obs.ceiling_ft === null);
    }
  });
});

describe('AviationWeatherService METAR present weather', () => {
  /** Normalize one raw METAR through the real service path. */
  async function normalize(overrides: Partial<RawMetar>) {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawMetarKDEN, ...overrides }]),
    );
    const [obs] = await svc.fetchMetar({ stationIds: ['KDEN'], hours: 1 }, createMockContext());
    return obs!;
  }

  it('carries the raw group alongside its decoded reading', async () => {
    const obs = await normalize({ wxString: 'FG' });

    expect(obs.present_weather).toEqual({ raw: 'FG', decoded: 'fog' });
  });

  it('carries the raw group beside a multi-group reading', async () => {
    // `+RA BR` is live on the CONUS feed. Both groups decode; the raw form
    // stays alongside so a consumer can re-read a group the decoder hands
    // back verbatim.
    const obs = await normalize({ wxString: '+RA BR' });

    expect(obs.present_weather).toEqual({ raw: '+RA BR', decoded: 'heavy rain; mist' });
  });

  it.each([null, '', '   '])('reports %p present weather as null', async (wxString) => {
    const obs = await normalize({ wxString });

    expect(obs.present_weather).toBeNull();
  });

  // Single-group readings the live feed publishes constantly. They are the
  // baseline a decoder rewrite must reproduce exactly.
  it.each([
    ['-RA', 'light rain'],
    ['+RA', 'heavy rain'],
    ['RA', 'rain'],
    ['BR', 'mist'],
    ['FG', 'fog'],
    ['HZ', 'haze'],
    ['FU', 'smoke'],
    ['SHRA', 'rain showers'],
    ['-SHRA', 'light rain showers'],
    ['-FZRA', 'light freezing rain'],
    ['FZFG', 'freezing fog'],
    ['BCFG', 'patchy fog'],
    ['MIFG', 'shallow fog'],
    ['PRFG', 'partial fog'],
    ['TSRA', 'thunderstorm with rain'],
    ['TSGR', 'thunderstorm with hail'],
    ['RASN', 'rain and snow'],
    ['BLSN', 'blowing snow'],
    ['DRSN', 'drifting snow'],
    ['SHSN', 'snow showers'],
  ])('decodes %s as %s', async (wxString, decoded) => {
    const obs = await normalize({ wxString });

    expect(obs.present_weather).toEqual({ raw: wxString, decoded });
  });
});

// ---------------------------------------------------------------------------
// Present-weather group decoding (issue #21) — a value is space-delimited and
// carries one or more groups, and each group is read by its AIM categories
// ---------------------------------------------------------------------------

describe('AviationWeatherService present-weather group decoding', () => {
  /** Decode one wxString through the real METAR normalization path. */
  async function decode(wxString: string) {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([{ ...rawMetarKDEN, wxString }]));
    const [obs] = await svc.fetchMetar({ stationIds: ['KDEN'], hours: 1 }, createMockContext());
    return obs!.present_weather;
  }

  // Every multi-group value below was live on the AWC METAR or TAF feed. The
  // whole-string lookup decoded at most the first group and passed the rest
  // through as raw code.
  it.each([
    ['-SHRA BR', 'light rain showers; mist'],
    ['-RA BR', 'light rain; mist'],
    ['TSRA BR', 'thunderstorm with rain; mist'],
    ['RA BR', 'rain; mist'],
    ['BR BCFG', 'mist; patchy fog'],
    ['HZ FU', 'haze; smoke'],
    ['-SHRA PRFG', 'light rain showers; partial fog'],
    ['SHRA BR VCTS', 'rain showers; mist; thunderstorm in the vicinity'],
    ['-SHRA BR VCTS', 'light rain showers; mist; thunderstorm in the vicinity'],
    ['FU VCSH', 'smoke; showers in the vicinity'],
    ['-RA VCTS', 'light rain; thunderstorm in the vicinity'],
  ])('decodes every group of %s', async (wxString, decoded) => {
    expect(await decode(wxString)).toEqual({ raw: wxString, decoded });
  });

  // The AIM gives the group format as Intensity/Proximity, Descriptor,
  // Precipitation, Obstruction, Other, and states that intensity "applies only
  // to the first type of precipitation reported" — so `-TSRA` is a
  // thunderstorm with light rain, never a light thunderstorm.
  it.each([
    ['-TSRA', 'thunderstorm with light rain'],
    ['+TSRA', 'thunderstorm with heavy rain'],
    ['-TSRA BR', 'thunderstorm with light rain; mist'],
    ['+TSRA BR', 'thunderstorm with heavy rain; mist'],
    ['-TSSN', 'thunderstorm with light snow'],
  ])('binds the intensity of %s to the precipitation, not the descriptor', async (wx, decoded) => {
    expect((await decode(wx))?.decoded).toBe(decoded);
  });

  it.each(['-TSRA', '+TSRA', '-TSRA BR', '+TSRA BR', 'VCTS -RA', '-TSSN'])(
    'never reads %s as a light or heavy thunderstorm',
    async (wxString) => {
      const decoded = (await decode(wxString))?.decoded ?? '';

      expect(decoded).not.toContain('light thunderstorm');
      expect(decoded).not.toContain('heavy thunderstorm');
    },
  );

  // VC scopes the group it prefixes — 5 to 10 SM from the point of observation,
  // per the AIM. As a leading phrase on a joined reading it would claim every
  // later group is in the vicinity too.
  it.each([
    ['VCTS', 'thunderstorm in the vicinity'],
    ['VCSH', 'showers in the vicinity'],
    ['VCFG', 'fog in the vicinity'],
    ['VCTS -RA', 'thunderstorm in the vicinity; light rain'],
    ['VCTS -RA BR', 'thunderstorm in the vicinity; light rain; mist'],
  ])('scopes the proximity of %s to its own group', async (wxString, decoded) => {
    expect((await decode(wxString))?.decoded).toBe(decoded);
  });

  it('resolves VCTSRA as one group rather than splitting on a code boundary', async () => {
    // Splitting is on spaces only — a run of codes is one group however long.
    expect((await decode('VCTSRA'))?.decoded).toBe('thunderstorm with rain in the vicinity');
  });

  it('decodes NSW, which the map had no entry for, to plain English', async () => {
    expect((await decode('NSW'))?.decoded).toBe('no significant weather');
  });

  it('reads +FC as a tornado or waterspout, not a heavy funnel cloud', async () => {
    // The AIM lists tornado/waterspout as its own phenomenon; the `+` is not an
    // intensity, and stripping it understates a tornado.
    const decoded = (await decode('+FC'))?.decoded;

    expect(decoded).toBe('tornado or waterspout');
    expect(decoded).not.toContain('funnel cloud');
  });

  it('still reads a bare FC as a funnel cloud', async () => {
    expect((await decode('FC'))?.decoded).toBe('funnel cloud');
  });

  it.each([
    ['XX', 'XX'],
    ['-XX', '-XX'],
    ['+ZZ', '+ZZ'],
    ['VCXX', 'VCXX'],
    ['RAX', 'RAX'],
    ['-SHRA XX', 'light rain showers; XX'],
    ['XX BR', 'XX; mist'],
  ])('hands back the unresolved group of %s verbatim', async (wxString, decoded) => {
    expect((await decode(wxString))?.decoded).toBe(decoded);
  });

  it.each(['constructor', '__proto__', 'toString', 'valueOf'])(
    'hands back %s verbatim rather than resolving it off a prototype',
    async (wxString) => {
      expect((await decode(wxString))?.decoded).toBe(wxString);
    },
  );

  it('never renders a qualifier in English while its phenomenon stays coded', async () => {
    // `light XX BR` is the silent-failure shape: the reading looks decoded, so
    // nothing marks the group that did not resolve.
    const decoded = (await decode('-XX BR'))?.decoded ?? '';

    expect(decoded).toBe('-XX; mist');
    expect(decoded).not.toContain('light XX');
  });

  it.each(['-SHRA BR', 'VCTS -RA BR', '+TSRA BR', '-SHRA  BR'])(
    'round-trips the raw group of %s byte for byte',
    async (wxString) => {
      expect((await decode(wxString))?.raw).toBe(wxString);
    },
  );
});

describe('AviationWeatherService TAF present weather', () => {
  /** Normalize one raw TAF forecast period through the real service path. */
  async function normalize(overrides: Partial<RawTafForecastPeriod>) {
    const period = { ...rawTafKSEA.fcsts[0]!, ...overrides };
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawTafKSEA, fcsts: [period] }]),
    );
    const [taf] = await svc.fetchTaf(['KSEA'], createMockContext());
    return taf!.forecast_periods[0]!;
  }

  it('carries the raw group beside the decoded reading, as METAR does', async () => {
    const period = await normalize({ wxString: '-SHRA BR' });

    expect(period.weather).toEqual({ raw: '-SHRA BR', decoded: 'light rain showers; mist' });
  });

  it('decodes every group of a multi-group forecast', async () => {
    const period = await normalize({ wxString: 'SHRA BR VCTS' });

    expect(period.weather?.decoded).toBe('rain showers; mist; thunderstorm in the vicinity');
  });

  it('keeps an unresolved forecast group recoverable from the raw field', async () => {
    const period = await normalize({ wxString: '-SHRA XX' });

    expect(period.weather).toEqual({ raw: '-SHRA XX', decoded: 'light rain showers; XX' });
  });

  it.each([null, '', '   '])('reports %p forecast weather as null', async (wxString) => {
    const period = await normalize({ wxString });

    expect(period.weather).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// TAF cloud layers — the ordinary layers an obscuration fix must leave alone
// ---------------------------------------------------------------------------

describe('AviationWeatherService TAF cloud layers', () => {
  /** Normalize one raw TAF forecast period through the real service path. */
  async function normalize(overrides: Partial<RawTafForecastPeriod>) {
    const period = { ...rawTafKSEA.fcsts[0]!, ...overrides };
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawTafKSEA, fcsts: [period] }]),
    );
    const [taf] = await svc.fetchTaf(['KSEA'], createMockContext());
    return taf!.forecast_periods[0]!;
  }

  it('passes a reported layer through with its cover, base, and type', async () => {
    const period = await normalize({
      clouds: [
        { base: 800, cover: 'OVC', type: null },
        { base: 1500, cover: 'BKN', type: 'CB' },
      ],
    });

    expect(period.clouds).toEqual([
      { cover: 'OVC', base_ft: 800, type: null },
      { cover: 'BKN', base_ft: 1500, type: 'CB' },
    ]);
  });

  it('keeps the upstream layer order', async () => {
    const period = await normalize({
      clouds: [
        { base: 20000, cover: 'BKN', type: null },
        { base: 3000, cover: 'SCT', type: null },
      ],
    });

    expect(period.clouds.map((c) => c.base_ft)).toEqual([20000, 3000]);
  });

  it.each(['SKC', 'CLR', 'CAVOK'])(
    'drops a baseless %s layer, which has no height',
    async (cover) => {
      // `SKC` arrives with a null base on a BECMG group forecasting a clearing
      // sky — there is no altitude to publish, so the layer carries no data.
      const period = await normalize({ clouds: [{ base: null, cover, type: null }] });

      expect(period.clouds).toEqual([]);
    },
  );

  it.each([null, []])('reports %p upstream clouds as an empty array', async (clouds) => {
    const period = await normalize({ clouds });

    expect(period.clouds).toEqual([]);
  });

  it('keeps a surface-level layer at 0 feet rather than dropping it', async () => {
    const period = await normalize({ clouds: [{ base: 0, cover: 'OVC', type: null }] });

    expect(period.clouds).toEqual([{ cover: 'OVC', base_ft: 0, type: null }]);
  });
});

// ---------------------------------------------------------------------------
// TAF obscuration (issue #28) — this endpoint publishes an obscuration as an
// OVX layer with no base, carrying the height in the period's vertVis, in FEET
// ---------------------------------------------------------------------------

describe('AviationWeatherService TAF obscuration', () => {
  /** Normalize one raw TAF forecast period through the real service path. */
  async function normalize(overrides: Partial<RawTafForecastPeriod>) {
    const period = { ...rawTafKSEA.fcsts[0]!, ...overrides };
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawTafKSEA, fcsts: [period] }]),
    );
    const [taf] = await svc.fetchTaf(['KSEA'], createMockContext());
    return taf!.forecast_periods[0]!;
  }

  it('keeps the obscuration layer and fills its base from vertVis', async () => {
    // Live KDIK: `TAF KDIK 131126Z 1312/1412 15005KT 1/4SM FG VV002 ...`, which
    // arrives with the height on the period and no base on the layer.
    const period = await normalize({
      clouds: [{ base: null, cover: 'OVX', type: null }],
      vertVis: 200,
      visib: 0.25,
      wxString: 'FG',
    });

    expect(period.clouds).toEqual([{ cover: 'OVX', base_ft: 200, type: null }]);
    expect(period.vertical_visibility_ft).toBe(200);
  });

  it.each([
    [100, 'VV001'],
    [200, 'VV002'],
    [300, 'VV003'],
  ])('reads a TAF vertVis of %i (%s) as feet, never as hundreds of feet', async (vertVis) => {
    // The METAR endpoint publishes this field in hundreds of feet and needs a
    // ×100 conversion; this one publishes feet. Applying the METAR conversion
    // here turns a 200 ft indefinite ceiling into a 20,000 ft one.
    const period = await normalize({ clouds: [{ base: null, cover: 'OVX', type: null }], vertVis });

    expect(period.vertical_visibility_ft).toBe(vertVis);
    expect(period.clouds[0]!.base_ft).toBe(vertVis);
  });

  it('keeps a surface-level indefinite ceiling rather than dropping it', async () => {
    // `VV000` is a real group and the most hazardous value the field can hold.
    // Any truthiness guard on the height drops exactly that case.
    const period = await normalize({
      clouds: [{ base: null, cover: 'OVX', type: null }],
      vertVis: 0,
    });

    expect(period.vertical_visibility_ft).toBe(0);
    expect(period.clouds).toEqual([{ cover: 'OVX', base_ft: 0, type: null }]);
  });

  it('keeps the cloud-type qualifier on an obscuration', async () => {
    // `VV008CB` — NWSI 10-813 §B2.7.3 sanctions CB following an obscuration
    // height, so the qualifier is not an anomaly to normalize away.
    const period = await normalize({
      clouds: [{ base: null, cover: 'OVX', type: 'CB' }],
      vertVis: 800,
    });

    expect(period.clouds).toEqual([{ cover: 'OVX', base_ft: 800, type: 'CB' }]);
    expect(period.vertical_visibility_ft).toBe(800);
  });

  it('reports no vertical visibility on a period forecasting no obscuration', async () => {
    const period = await normalize({ clouds: [{ base: 2500, cover: 'BKN', type: null }] });

    expect(period.vertical_visibility_ft).toBeNull();
    expect(period.clouds).toEqual([{ cover: 'BKN', base_ft: 2500, type: null }]);
  });

  it('ignores a vertVis upstream carried forward onto a sky-clear period', async () => {
    // Live CYXU: `... 3/8SM FG VV001 BECMG 1312/1314 P6SM NSW SKC ...`. The
    // BECMG group forecasts a clearing sky and carries no VV group of its own,
    // yet upstream repeats the base period's vertVis on it. Reading the field
    // alone would publish a 100 ft indefinite ceiling under a P6SM NSW SKC
    // forecast — the obscuration is what the OVX layer marks, not the field.
    const period = await normalize({
      clouds: [{ base: null, cover: 'SKC', type: null }],
      vertVis: 100,
      fcstChange: 'BECMG',
      visib: '6+',
      wxString: 'NSW',
    });

    expect(period.vertical_visibility_ft).toBeNull();
    expect(period.clouds).toEqual([]);
  });

  it('fills only the obscuration when other layers sit beside it', async () => {
    const period = await normalize({
      clouds: [
        { base: null, cover: 'OVX', type: null },
        { base: 3000, cover: 'BKN', type: null },
      ],
      vertVis: 200,
    });

    expect(period.clouds).toEqual([
      { cover: 'OVX', base_ft: 200, type: null },
      { cover: 'BKN', base_ft: 3000, type: null },
    ]);
  });
});

// ---------------------------------------------------------------------------
// TAF low-level wind shear (issue #23) — the WShwshwshws/dddffKT group arrives
// already converted, and the three fields are populated together or not at all
// ---------------------------------------------------------------------------

describe('AviationWeatherService TAF wind shear', () => {
  /** Normalize one raw TAF forecast period through the real service path. */
  async function normalize(overrides: Partial<RawTafForecastPeriod>) {
    const period = { ...rawTafKSEA.fcsts[0]!, ...overrides };
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawTafKSEA, fcsts: [period] }]),
    );
    const [taf] = await svc.fetchTaf(['KSEA'], createMockContext());
    return taf!.forecast_periods[0]!;
  }

  it('maps the three upstream fields to one object', async () => {
    // Live KTUL: `... WS020/20040KT ...` — the group's own values, unscaled.
    const period = await normalize({ wshearHgt: 2000, wshearDir: 200, wshearSpd: 40 });

    expect(period.wind_shear).toEqual({ height_ft: 2000, direction_deg: 200, speed_kt: 40 });
  });

  it('passes the shear height through in feet rather than scaling it', async () => {
    // `WS020` reaches the endpoint as 2000, already in feet AGL. Multiplying by
    // 100 as the PIREP and METAR hundreds-of-feet fields require would publish
    // a 200,000 ft shear layer; treating it as hundreds would publish 20 ft.
    const period = await normalize({ wshearHgt: 2000, wshearDir: 220, wshearSpd: 45 });

    expect(period.wind_shear?.height_ft).toBe(2000);
  });

  it('adds no station elevation to the shear height', async () => {
    // The sampled shear stations sit at 643–1,270 ft MSL and every one reports
    // exactly 2000, so the datum is AGL and no offset belongs here.
    const period = await normalize({ wshearHgt: 2000, wshearDir: 210, wshearSpd: 35 });

    expect(period.wind_shear?.height_ft).toBe(2000);
  });

  it('reports a period carrying no shear group as null', async () => {
    const period = await normalize({ wshearHgt: null, wshearDir: null, wshearSpd: null });

    expect(period.wind_shear).toBeNull();
  });

  it('reports a period whose upstream shear keys are absent as null', async () => {
    // The three keys ride every sampled period, but the raw type marks them
    // optional — an absent key is the same "no group issued" state as a null.
    const period = await normalize({});

    expect(period.wind_shear).toBeNull();
  });

  it('leaves the surface wind untouched when shear is forecast', async () => {
    const period = await normalize({
      wdir: 180,
      wspd: 12,
      wgst: 22,
      wshearHgt: 2000,
      wshearDir: 200,
      wshearSpd: 40,
    });

    expect(period.wind).toEqual({ direction_deg: 180, speed_kt: 12, gust_kt: 22 });
    expect(period.wind_shear).toEqual({ height_ft: 2000, direction_deg: 200, speed_kt: 40 });
  });

  it('synthesizes nothing from a partially populated shear group', async () => {
    // Never observed upstream: the three fields ride together in every sampled
    // record. Publishing a wind velocity with a fabricated height would be worse
    // than omitting a group that upstream did not actually complete.
    const period = await normalize({ wshearHgt: 2000, wshearDir: null, wshearSpd: 40 });

    expect(period.wind_shear).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// TAF forecast wind (issue #15) — a period amending only visibility, weather,
// or cloud carries no wind element, and `?? 0` turned that into a forecast calm
// ---------------------------------------------------------------------------

describe('AviationWeatherService TAF forecast wind', () => {
  /** Normalize one raw TAF forecast period through the real service path. */
  async function normalize(overrides: Partial<RawTafForecastPeriod>) {
    const period = { ...rawTafKSEA.fcsts[0]!, ...overrides };
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawTafKSEA, fcsts: [period] }]),
    );
    const [taf] = await svc.fetchTaf(['KSEA'], createMockContext());
    return taf!.forecast_periods[0]!;
  }

  it('reports a period with no wind element as unknown, not calm', async () => {
    // `TAF KCMH ... TEMPO 1310/1313 1/4SM FG` — the group amends visibility
    // and weather only, so AWC returns wdir and wspd both null.
    const period = await normalize({ fcstChange: 'TEMPO', wdir: null, wspd: null });

    expect(period.wind.speed_kt).toBeNull();
    expect(period.wind.direction_deg).toBeNull();
  });

  it('keeps a forecast calm at 0 knots', async () => {
    // Raw `00000KT` — 44 of 1617 live CONUS periods forecast exactly this.
    const period = await normalize({ wdir: 0, wspd: 0 });

    expect(period.wind.speed_kt).toBe(0);
  });

  it('keeps a variable-direction forecast that carries a real speed', async () => {
    // Raw `VRB04KT` — wdir arrives as the string 'VRB' beside a real speed.
    const period = await normalize({ wdir: 'VRB', wspd: 4 });

    expect(period.wind.direction_deg).toBeNull();
    expect(period.wind.speed_kt).toBe(4);
  });

  it('passes an ordinary forecast wind through unchanged', async () => {
    const period = await normalize({ wdir: 180, wspd: 12, wgst: 22 });

    expect(period.wind).toEqual({ direction_deg: 180, speed_kt: 12, gust_kt: 22 });
  });

  it('reports a period with no visibility element as unknown', async () => {
    // AWC sends an empty string, not null, for a period carrying no
    // visibility — 63 of 1622 live CONUS periods. Left as `""` it renders
    // as a bare " sm" with no value in front of it.
    const period = await normalize({ visib: '' });

    expect(period.visibility_sm).toBeNull();
  });

  it('keeps a forecast visibility that upstream actually reported', async () => {
    const period = await normalize({ visib: '6+' });

    expect(period.visibility_sm).toBe('6+');
  });
});

describe('AviationWeatherService PIREP altitude unknown vs. genuine zero', () => {
  /** Normalize one raw PIREP through the real service path. */
  async function normalize(overrides: Partial<RawPirep>) {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([{ ...rawPirep, ...overrides }]));
    const [report] = await svc.fetchPireps(
      { stationId: 'KSEA', distanceNm: 100, hours: 3 },
      createMockContext(),
    );
    return report!;
  }

  it.each([
    ['FLUNKN', 'DAG UA /OV TRM150015/TM 0106/FLUNKN/TP B737/WX DS/RM ZLAWC AWC-WEB'],
    ['FLDURC', 'CMH UA /OV CMH/TM 0941/FLDURC/TP E75S/SK T012'],
    ['FLDURD', 'CAK UA /OV CAK/TM 0745/FLDURD/TP C208/SK OVC024'],
  ])('reports /%s/ as an unknown altitude', async (_token, rawOb) => {
    // AWC resolves all three to fltLvl 0; only the raw token separates them
    // from a reported flight level of zero.
    const report = await normalize({ fltLvl: 0, rawOb });
    expect(report.altitude_ft).toBeNull();
  });

  it('keeps a reported /FL000/ at 0 feet', async () => {
    const report = await normalize({
      fltLvl: 0,
      fltLvlType: 'DURD',
      rawOb: 'EVV UA /OV EVV/TM 0125/FL000/TP E145/TB NEG/RM DURD RY22 EVV',
    });
    expect(report.altitude_ft).toBe(0);
  });

  it('converts /FLSFC/ using the field elevation AWC substitutes', async () => {
    // KMKE (666 ft) resolves to fltLvl 7 — hundreds of feet, not a sentinel.
    const report = await normalize({
      fltLvl: 7,
      fltLvlType: 'GRND',
      rawOb: 'MKE UA /OV MKE/TM 1200/FLSFC/TP B738/SK OVC010',
    });
    expect(report.altitude_ft).toBe(700);
  });

  it('keeps the altitude of a DURC report that carries a numeric flight level', async () => {
    // fltLvlType is phase of flight, not an altitude-validity flag. Note the
    // space in `/FL 290/` — the raw token is not always tight against FL.
    const report = await normalize({
      fltLvl: 290,
      fltLvlType: 'DURC',
      rawOb: 'RNO UA /OV SWR/TM 0549/FL 290/TP A380/TB MOD OCNL 280-320/RM DURC ENTERED BY ZOA',
    });
    expect(report.altitude_ft).toBe(29000);
  });

  it('keeps the altitude of a DURD report that carries a numeric flight level', async () => {
    const report = await normalize({
      fltLvl: 70,
      fltLvlType: 'DURD',
      rawOb: 'ORD UA /OV ORD160030/TM 0702/FL070/TP PC12/TB SMOOTH',
    });
    expect(report.altitude_ft).toBe(7000);
  });

  it('keeps the altitude of an AIREP that carries no /FL token', async () => {
    // AIREPs encode the level as `F370` with no /FL group anywhere in the text.
    const report = await normalize({
      fltLvl: 370,
      fltLvlType: 'OTHER',
      pirepType: 'AIREP',
      rawOb: 'ARP UAL604 3823N 11419W 0859 F370 189/043KT TB OCNL LGT CHOP IC',
    });
    expect(report.altitude_ft).toBe(37000);
  });

  it('reports a null flight level as an unknown altitude', async () => {
    const report = await normalize({ fltLvl: null });
    expect(report.altitude_ft).toBeNull();
  });

  it('passes a low-altitude report through in feet', async () => {
    const report = await normalize({
      fltLvl: 1200,
      rawOb: 'SEA UA /OV KSEA/TM 1530/FL120/TP B737/TB LGT',
    });
    expect(report.altitude_ft).toBe(1200);
  });

  // -------------------------------------------------------------------------
  // Malformed flight-level groups (issue #25) — the recognized token set was an
  // enumeration of a free-text field, so each draw of the endpoint turns up
  // members it does not hold.
  // -------------------------------------------------------------------------

  it.each([
    ['a call sign', 'FLB78X', 'ORD UA /OV ORD360010/TM 2146/FLB78X/TP VMC/TB NEG'],
    ['an aircraft type', 'FLP28A', 'FPR UA /OV FPR280001/TM 2028/FLP28A/TP P28A/SK OVC025'],
    ['a station identifier', 'FLKGRR', 'GRR UA /OV KGRR/TM 1904/FLKGRR/TP C56X/SK OVC UNKN-TOP040'],
    ['a cloud group', 'FLBKN0', 'BUF UA /OV BUF/TM 1830/FLBKN0/TP C172/SK BKN030'],
    ['a transposed DURD', 'FLDRD', 'SAV UA /OV SAV190005/TM 2010/FLDRD/TP GLF5/SK BKN020'],
  ])('reports %s bled into the group as an unknown altitude (/%s/)', async (_l, _t, rawOb) => {
    const report = await normalize({ fltLvl: 0, rawOb });
    expect(report.altitude_ft).toBeNull();
  });

  it.each([
    ['a time', 'FL2130', 'MCO UA /OV MCO360007/TM 2130/FL2130/TP B737/RM SMOOTH ON FINAL RWY 17L'],
    ['feet where a flight level belongs', 'FL1000', 'FMY UA /OV FMY/TM 2037/FL1000/TP C560'],
    ['a four-digit altitude', 'FL4000', 'MTC UA /OV MTC150015/TM 1802/FL4000/TP AS65/WX 3-4 VIS'],
    ['a zero-padded four-digit altitude', 'FL0303', 'TOL UA /OV FZI/TM 1907/FL0303/TP EC35'],
  ])(
    'reports %s as an unknown altitude even though the group is all digits (/%s/)',
    async (_l, _t, rawOb) => {
      // The case a digits-vs-not-digits shape test misses. AWC could not read
      // these either and left fltLvl 0, which renders as a surface observation
      // exactly as a non-numeric token does.
      const report = await normalize({ fltLvl: 0, rawOb });
      expect(report.altitude_ft).toBeNull();
    },
  );

  it('keeps a flight-level range AWC resolved to its midpoint', async () => {
    // `/FL030-000/` is neither all digits nor SFC, and AWC parsed it anyway:
    // fltLvl 15 is the midpoint of FL030 and FL000. Reading the group's shape
    // alone would discard an altitude upstream successfully decoded.
    const report = await normalize({
      fltLvl: 15,
      fltLvlType: 'DURD',
      rawOb: 'JNU UA /OV JNU /TM 0054 /FL030-000 /TP PC12 /SK OVC030 /TB OCNL LGT',
    });
    expect(report.altitude_ft).toBe(1500);
  });

  it('keeps a /FLSFC/ report at a sea-level field, where the substituted elevation is 0', async () => {
    // The SFC exclusion does not turn on the value: AWC substitutes field
    // elevation there, and a sea-level field's elevation is a genuine 0.
    const report = await normalize({
      fltLvl: 0,
      fltLvlType: 'GRND',
      rawOb: 'ACY UA /OV ACY/TM 1200/FLSFC/TP C172/SK OVC010',
    });
    expect(report.altitude_ft).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// PIREP icing layers (issue #26) — AWC emits a default icing layer on reports
// whose raw text never mentioned icing
// ---------------------------------------------------------------------------

describe('AviationWeatherService PIREP icing layers', () => {
  /** Normalize one raw PIREP through the real service path. */
  async function normalize(overrides: Partial<RawPirep>) {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([{ ...rawPirep, ...overrides }]));
    const [report] = await svc.fetchPireps(
      { stationId: 'KSEA', distanceNm: 100, hours: 3 },
      createMockContext(),
    );
    return report!;
  }

  it('drops the fabricated layer on a report whose raw text carries no /IC group', async () => {
    // AWC borrows the report's own cloud layer for the bounds; the pilot said
    // nothing about icing at all.
    const report = await normalize({
      rawOb: 'BNA UA /OV BNA/TM 2134/FL330/TP B763/SK SKC/TB NEG/RM ZME62',
      icgInt2: 'NEGclr',
      icgType2: '',
      icgBas2: 330,
      icgTop2: 600,
    });
    expect(report.icing).toEqual([]);
  });

  it('drops a fabricated second layer whose base is 0, bounds and all', async () => {
    const report = await normalize({
      rawOb: 'PBI UA /OV DJT320012/TM 2100/FLDURD/TP C441/WX FV10SM',
      icgInt2: 'NEGclr',
      icgBas2: 0,
      icgTop2: 600,
    });
    expect(report.icing).toEqual([]);
  });

  it('drops the fabricated second layer while keeping the genuine first one', async () => {
    // The raw text mentions icing exactly once, so the /IC group accounts for
    // icgInt1 alone; the concatenated icgInt2 is a layer AWC added, with bounds
    // borrowed from the report itself. A report-level gate would keep both, and
    // stripping the suffix would leave the invented layer indistinguishable
    // from the real one.
    const report = await normalize({
      rawOb: 'MTJ UA /OV MTJ/TM 1930/FL120/TP GLF5/SK SKC/TB OCNL LGT-MOD BLO 160/IC NEG/RM DURD',
      icgInt1: 'NEG',
      icgType1: '',
      icgBas1: null,
      icgTop1: null,
      icgInt2: 'NEGclr',
      icgType2: '',
      icgBas2: 240,
      icgTop2: 600,
    });
    expect(report.icing).toEqual([{ base_ft: null, top_ft: null, intensity: 'NEG', type: null }]);
  });

  it('publishes no icing at all when the only layer is a concatenated one', async () => {
    // The raw icing group is a stray temperature AWC could not decode, so
    // icgInt1 is empty and the concatenated icgInt2 would be the whole array.
    // Keeping it publishes a negative icing report the pilot never made.
    const report = await normalize({
      rawOb: 'TIX UA /OV INDIA/TM 2026/FL110/TP EPIC/WX CLR/TB SMOOTH/IC +8C',
      icgInt1: '',
      icgInt2: 'NEGclr',
      icgType2: '',
      icgBas2: null,
      icgTop2: null,
    });
    expect(report.icing).toEqual([]);
  });

  it('keeps a genuine second layer, which arrives as a clean code', async () => {
    const report = await normalize({
      rawOb: 'PSM UA /OV PSM/TM 1905/FL200/TP E75L/TA M11/IC TRACE LGT MX 200',
      icgInt1: 'TRC',
      icgType1: '',
      icgBas1: 200,
      icgTop1: null,
      icgInt2: 'LGT',
      icgType2: 'MIXED',
      icgBas2: 200,
      icgTop2: null,
    });
    expect(report.icing).toEqual([
      { base_ft: 20000, top_ft: null, intensity: 'TRC', type: null },
      { base_ft: 20000, top_ft: null, intensity: 'LGT', type: 'MIXED' },
    ]);
  });

  it('never publishes a concatenated intensity', async () => {
    const report = await normalize({
      rawOb: 'SDF UA /OV EWO180020/TM 1919/FL050/TP P32R/SK SKC/TB LGT CHOP/IC NEG',
      icgInt1: 'NEG',
      icgInt2: 'NEGclr',
      icgBas2: 50,
      icgTop2: 600,
    });
    expect(report.icing.map((i) => i.intensity)).not.toContain('NEGclr');
    expect(report.icing.every((i) => !/[a-z]/.test(i.intensity))).toBe(true);
  });

  it('passes a clean single-part report through unchanged', async () => {
    const report = await normalize({
      rawOb: 'LAX UA /OV 3718N 12348W/TM 2201/FL260/TP B38M/IC LGT RIME 220-250',
      icgInt1: 'LGT',
      icgType1: 'RIME',
      icgBas1: 220,
      icgTop1: 250,
    });
    expect(report.icing).toEqual([
      { base_ft: 22000, top_ft: 25000, intensity: 'LGT', type: 'RIME' },
    ]);
  });

  it('preserves a two-part intensity range unsplit', async () => {
    const report = await normalize({
      rawOb: 'DEN UA /OV DEN/TM 1900/FL180/TP C560/IC LGT-MOD RIME 160-200',
      icgInt1: 'LGT-MOD',
      icgType1: 'RIME',
      icgBas1: 160,
      icgTop1: 200,
    });
    expect(report.icing[0]?.intensity).toBe('LGT-MOD');
  });

  it('keeps both layers of a genuine two-layer icing report', async () => {
    const report = await normalize({
      rawOb: 'ABQ UA /OV ABQ270055/TM 0731/FL230/TP PC12/IC MOD RIME/IC LGT MX',
      icgInt1: 'MOD',
      icgType1: 'RIME',
      icgBas1: 200,
      icgTop1: 230,
      icgInt2: 'LGT',
      icgType2: 'MIXED',
      icgBas2: 230,
      icgTop2: 260,
    });
    expect(report.icing).toEqual([
      { base_ft: 20000, top_ft: 23000, intensity: 'MOD', type: 'RIME' },
      { base_ft: 23000, top_ft: 26000, intensity: 'LGT', type: 'MIXED' },
    ]);
  });

  it('keeps a genuine explicit negative report as a NEG layer', async () => {
    const report = await normalize({
      rawOb: 'DSM UA /OV DSM200020/TM 1044/FL150/TP A319/TB NEG/IC NEG/RM DURC',
      icgInt1: 'NEG',
      icgType1: '',
      icgBas1: null,
      icgTop1: null,
    });
    expect(report.icing).toEqual([{ base_ft: null, top_ft: null, intensity: 'NEG', type: null }]);
  });

  it('leaves turbulence untouched, including its compound intensities', async () => {
    const report = await normalize({
      rawOb: 'JFK UA /OV JFK/TM 1200/FL350/TP B772/TB MOD-SEV CAT 330-370',
      tbInt1: 'MOD-SEV',
      tbType1: 'CAT',
      tbBas1: 330,
      tbTop1: 370,
      tbInt2: 'LGT-MOD',
      tbBas2: 300,
      tbTop2: 330,
    });
    expect(report.turbulence.map((t) => t.intensity)).toEqual(['MOD-SEV', 'LGT-MOD']);
  });

  it('keeps a turbulence base of 0 as a surface-based layer, not an unknown', async () => {
    // Raw `030-SFC` — a chop layer from the surface up to 3,000 ft. Mirroring
    // the cloud-layer zero-as-unknown rule here would fabricate an unknown out
    // of a correctly reported ground-level bound.
    const report = await normalize({
      rawOb: 'AGC UUA /OV AGC/TM 2016/FL030/TP P28A/TB LGT CHOP 030-SFC',
      tbInt1: 'LGT',
      tbType1: 'CHOP',
      tbBas1: 0,
      tbTop1: 30,
    });
    expect(report.turbulence[0]).toMatchObject({ base_ft: 0, top_ft: 3000 });
  });
});

describe('AviationWeatherService PIREP cloud layers', () => {
  /** Normalize one raw PIREP's cloud array through the real service path. */
  async function normalizeClouds(clouds: RawPirep['clouds']) {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([{ ...rawPirep, clouds }]));
    const [report] = await svc.fetchPireps(
      { stationId: 'KSEA', distanceNm: 100, hours: 3 },
      createMockContext(),
    );
    return report!.clouds;
  }

  it('reports a zero base and top as unknown', async () => {
    // Raw `SK CLR` arrives as base 0 / top 0 — the pilot gave neither.
    const clouds = await normalizeClouds([{ cover: 'CLR', base: 0, top: 0 }]);
    expect(clouds).toEqual([{ cover: 'CLR', base_ft: null, top_ft: null }]);
  });

  it('keeps a reported base when the top is unknown', async () => {
    // Raw `SK OVC024` — a base with no top.
    const clouds = await normalizeClouds([{ cover: 'OVC', base: 2400, top: 0 }]);
    expect(clouds).toEqual([{ cover: 'OVC', base_ft: 2400, top_ft: null }]);
  });

  it('keeps a reported top when the base is unknown', async () => {
    const clouds = await normalizeClouds([{ cover: 'BKN', base: 0, top: 6500 }]);
    expect(clouds).toEqual([{ cover: 'BKN', base_ft: null, top_ft: 6500 }]);
  });

  it('passes a fully reported layer through unchanged', async () => {
    // Raw `SK OVC020-TOP027`.
    const clouds = await normalizeClouds([{ cover: 'OVC', base: 2000, top: 2700 }]);
    expect(clouds).toEqual([{ cover: 'OVC', base_ft: 2000, top_ft: 2700 }]);
  });

  it.each(['CLR', 'SKC', 'VMC', 'IMC'])(
    'retains a %s marker rather than dropping it for having no altitudes',
    async (cover) => {
      const clouds = await normalizeClouds([{ cover, base: 0, top: 0 }]);
      expect(clouds).toEqual([{ cover, base_ft: null, top_ft: null }]);
    },
  );

  it('keeps a null base and top as unknown', async () => {
    const clouds = await normalizeClouds([{ cover: 'BKN', base: null, top: null }]);
    expect(clouds).toEqual([{ cover: 'BKN', base_ft: null, top_ft: null }]);
  });

  it('returns null when the report carried no sky-condition group', async () => {
    expect(await normalizeClouds(null)).toBeNull();
    expect(await normalizeClouds([])).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Synthesized sky-clear bounds (issue #52) — AWC decodes `/SK SKC` into a
  // layer whose base is the report's own altitude, or the top of the layer
  // beneath it, and whose top is always 60000
  // -------------------------------------------------------------------------

  it('publishes an SKC layer with no bounds, whatever AWC synthesized for it', async () => {
    // Live `CAD UA /OV CAD/TM 1607/FL050/TP C172/SK SKC/…` and
    // `MLI UA /OV KMLI/TM 1455/FL030/TP CRJ9/SK SKC DURD`.
    expect(await normalizeClouds([{ cover: 'SKC', base: 5000, top: 60000 }])).toEqual([
      { cover: 'SKC', base_ft: null, top_ft: null },
    ]);
    expect(await normalizeClouds([{ cover: 'SKC', base: 3000, top: 60000 }])).toEqual([
      { cover: 'SKC', base_ft: null, top_ft: null },
    ]);
  });

  it('drops the synthesized top of an SKC layer AWC gave no base', async () => {
    expect(await normalizeClouds([{ cover: 'SKC', base: 0, top: 60000 }])).toEqual([
      { cover: 'SKC', base_ft: null, top_ft: null },
    ]);
  });

  it('keeps the real layer beneath a stacked SKC', async () => {
    // Live `CNO … /SK OVC011-TOP017/SKC`: the SKC base is the OVC top.
    const clouds = await normalizeClouds([
      { cover: 'OVC', base: 1100, top: 1700 },
      { cover: 'SKC', base: 1700, top: 60000 },
    ]);

    expect(clouds).toEqual([
      { cover: 'OVC', base_ft: 1100, top_ft: 1700 },
      { cover: 'SKC', base_ft: null, top_ft: null },
    ]);
  });
});

describe('AWC observation groups', () => {
  const bbox = { minLat: 25, minLon: -125, maxLat: 49, maxLon: -66 };
  beforeEach(() => {
    initAviationWeatherService({} as AppConfig, {} as StorageService);
  });

  it.each([
    ['1/4SM RMK M1/4SM', 0.25, '0.25'],
    ['0400 TEMPO M1/4SM', 0.25, '0.25'],
    ['10SM BECMG M1/4SM', '10+', '10+'],
    ['XM1/4SM', 0.25, '0.25'],
    ['M1/4SMX', 0.25, '0.25'],
    ['M1/0SM', 0.25, '0.25'],
    ['M1/4SM R28R/1000V1800FT FG VV002', 0.25, '<0.25'],
    ['M1/8SM', 0.125, '<0.125'],
  ] as const)('keeps prevailing visibility in %s', async (group, visib, visibility_sm) => {
    const rawOb = `KDEN 151853Z AUTO 18008KT ${group}`;
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawMetarKDEN, rawOb, visib }]),
    );
    const result = await runToolContract(aviationGetMetar, { bbox });
    expect(result.structuredContent).toMatchObject({
      observations: [{ visibility_sm, raw_metar: rawOb }],
    });
    expect(JSON.stringify(result.content)).toContain(
      `**Visibility:** ${visibility_sm.replaceAll('<', 'less than ')} sm`,
    );
  });

  it.each([
    ['/WX FV99SM /TA 10', 99, null, true],
    ['/WXFV99SM', '99', null, true],
    ['/WX FV00SM', '0', 0, false],
    ['/WX FV20SM/RM FV99SM', 20, 20, false],
    ['/WX FV03SM FV99SM', 3, 3, false],
    ['/WX XFV99SM', 99, 99, false],
    ['/WX FV99SMX', 99, 99, false],
    ['/RM /WX FV99SM', null, null, null],
  ] as const)(
    'keeps flight visibility in %s',
    async (group, visib, visibility_sm, visibility_unrestricted) => {
      const rawOb = `KSEA UA /OV SEA${group}`;
      vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([{ ...rawPirep, rawOb, visib }]));
      const result = await runToolContract(aviationGetPireps, { bbox });
      expect(result.structuredContent).toMatchObject({
        pireps: [{ visibility_sm, visibility_unrestricted, raw_pirep: rawOb }],
      });
      if (visib != null)
        expect(JSON.stringify(result.content)).toContain(
          `**Visibility:** ${visibility_unrestricted ? 'unrestricted' : `${visibility_sm} sm`}`,
        );
    },
  );

  it.each([0, 1])('discloses an unavailable supplement with %i primary reports', async (count) => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse(count ? [rawPirep] : []))
      .mockRejectedValueOnce(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'offline'));
    const result = await runToolContract(aviationGetPireps, { bbox, min_intensity: 'mod' });
    if (count) expect(result.structuredContent).toMatchObject({ shown: 1 });
    else
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'no_pireps_found',
            recovery: { hint: expect.stringContaining('Relax min_intensity') },
          },
        },
      });
    for (const surface of [result.content, result.structuredContent])
      expect(JSON.stringify(surface)).toContain('unavailable');
  });

  it.each([400, 422])(
    'retains a successful intensity draw when only its supplemental query gets HTTP %i',
    async (status) => {
      vi.mocked(fetchWithTimeout)
        .mockResolvedValueOnce(jsonResponse([rawPirep]))
        .mockRejectedValueOnce(
          new McpError(JsonRpcErrorCode.InvalidParams, 'rejected query', { status }),
        );
      const result = await runToolContract(aviationGetPireps, { bbox, min_intensity: 'mod' });
      expect(result.structuredContent).toMatchObject({
        shown: 1,
        notice: expect.stringContaining('unavailable'),
      });
      expect(JSON.stringify(result.content)).toContain(rawPirep.rawOb);
    },
  );

  it('keeps the primary and all valid supplemental matches despite malformed rows', async () => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse([rawPirep]))
      .mockResolvedValueOnce(
        jsonResponse([
          null,
          { ...rawPirep, rawOb: 'bad', tbInt1: 5 },
          { ...rawPirep, rawOb: 'second', icgInt2: 'MOD' },
        ]),
      );
    const result = await runToolContract(aviationGetPireps, { bbox, min_intensity: 'mod' });
    expect(result.structuredContent).toMatchObject({
      shown: 2,
      notice: expect.stringContaining('unavailable'),
    });
    expect(JSON.stringify(result.content)).toContain('second');
  });

  it('counts a capped supplement before rejecting lighter rows on an empty search', async () => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse(Array(400).fill(rawPirep)));
    const result = await runToolContract(aviationGetPireps, { bbox, min_intensity: 'mod' });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'no_pireps_found', truncated: true, upstreamRows: 400 } },
    });
    expect(JSON.stringify(result.content)).toContain('may miss');
  });

  it('discloses the intensity draws on a capped supplement and a page past the end', async () => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse([rawPirep]))
      .mockResolvedValueOnce(jsonResponse(Array(400).fill(rawPirep)));
    const result = await runToolContract(aviationGetPireps, {
      bbox,
      min_intensity: 'sev',
      offset: 1,
    });
    expect(result.structuredContent).toMatchObject({
      matched: 1,
      shown: 0,
      truncated: true,
      upstreamRows: 401,
      pireps: [],
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain('intensity');
    expect(text).not.toMatch(/antimeridian|geographic selection/);
  });

  it('propagates cancellation after the primary draw succeeds', async () => {
    const controller = new AbortController();
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse([rawPirep]))
      .mockImplementationOnce(async () => {
        controller.abort();
        throw controller.signal.reason;
      });
    await expect(
      svc.fetchPireps(
        { bbox, hours: 1, minIntensity: 'sev' },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('keeps a sparse pressure and trace report separate from altimeter setting', async () => {
    const rawOb = 'KDEN 151853Z A2992 RMK SLP181 P0000 60000 T00890089 53008';
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([
        { ...rawMetarKDEN, rawOb, slp: 1018.1, precip: 0.005, pcp3hr: 0.005, presTend: 0.8 },
      ]),
    );
    const result = await runToolContract(aviationGetMetar, { bbox });
    expect(result.structuredContent).toMatchObject({
      observations: [
        {
          raw_metar: rawOb,
          remarks_decoded: {
            sea_level_pressure_hpa: 1018.1,
            precip_1h_in: 0.005,
            precip_3h_in: 0.005,
            pressure_tendency_3h_hpa: 0.8,
          },
        },
      ],
    });
    expect(JSON.stringify(result.structuredContent)).not.toContain('precip_6h_in');
    const text = JSON.stringify(result.content);
    for (const reading of ['1018.1 hPa', '+0.8 hPa', '1h trace', '3h trace'])
      expect(text).toContain(reading);
  });

  it('preserves zero and signed readings and omits unavailable remarks', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([
        rawMetarKDEN,
        {
          ...rawMetarKDEN,
          presTend: -2,
          maxT: 0,
          minT: -3,
          maxT24: 4,
          minT24: -8,
          precip: 0,
          pcp3hr: 0.21,
          pcp6hr: 0.005,
          pcp24hr: 0.005,
          snow: 1,
        },
      ]),
    );
    const result = await runToolContract(aviationGetMetar, { station_ids: ['KDEN'] });
    expect(result.structuredContent).toMatchObject({
      observations: [
        { remarks_decoded: null },
        {
          remarks_decoded: {
            pressure_tendency_3h_hpa: -2,
            temp_max_6h_c: 0,
            temp_min_6h_c: -3,
            temp_max_24h_c: 4,
            temp_min_24h_c: -8,
            precip_1h_in: 0,
            precip_3h_in: 0.21,
            precip_6h_in: 0.005,
            precip_24h_in: 0.005,
            snow_depth_in: 1,
          },
        },
      ],
    });
    const text = JSON.stringify(result.content);
    for (const reading of [
      '-2 hPa',
      '0°C',
      '-3°C',
      '4°C',
      '-8°C',
      '1h 0 in',
      '3h 0.21 in',
      '6h trace',
      '24h trace',
      'snow depth 1 in',
    ])
      expect(text).toContain(reading);
  });

  it.each([
    ['lgt', null, { tbInt1: 'SMTH-LGT' }],
    ['lgt', null, { icgInt2: 'TRC-LGT' }],
    ['mod', 'lgt', { tbInt1: 'LGT-MOD' }],
    ['mod', 'lgt', { tbInt1: 'LGT', tbInt2: 'MOD' }],
    ['sev', 'mod', { icgInt1: 'MOD-SEV' }],
    ['sev', 'mod', { tbInt2: 'MOD-EXTM' }],
    ['sev', 'mod', { icgInt1: 'MOD', icgInt2: 'SEV' }],
  ] as const)('supplements %s from %s for %o', async (min_intensity, lower, layer) => {
    const primary = { ...rawPirep, rawOb: 'primary' };
    const supplemental = { ...rawPirep, ...layer, rawOb: 'second', obsTime: rawPirep.obsTime + 1 };
    vi.mocked(fetchWithTimeout).mockImplementation(async (url) =>
      jsonResponse(
        new URL(String(url)).searchParams.get('inten') === lower
          ? [
              primary,
              supplemental,
              {
                ...rawPirep,
                rawOb: '/RM SEV',
                tbInt1: 'NEG',
                tbInt2: 'FAKE-SEV',
                icgInt1: 'TRC',
                icgInt2: 'SEVclr',
              },
            ]
          : [primary],
      ),
    );
    const result = await runToolContract(aviationGetPireps, { bbox, min_intensity, limit: 1 });
    expect(result.structuredContent).toMatchObject({
      matched: 2,
      nextOffset: 1,
      truncated: false,
      pireps: [{ raw_pirep: 'second' }],
      notice: expect.stringContaining('may miss'),
    });
    expect(JSON.stringify(result.content)).toContain('may miss');
    const second = await runToolContract(aviationGetPireps, { bbox, min_intensity, offset: 1 });
    expect(second.structuredContent).toMatchObject({ pireps: [{ raw_pirep: 'primary' }] });
  });
});

describe('aviation_get_pireps SKC layer on both response surfaces', () => {
  // The tool tests mock the service at the normalized level, so this runs the
  // real normalization under the real tool to reach both surfaces.
  async function surfaces(rawOb: string, clouds: RawPirep['clouds']) {
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawPirep, fltLvl: 50, rawOb, clouds }]),
    );
    const result = await runToolContract(aviationGetPireps, { station_id: 'KCAD' });
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    return { structured: result.structuredContent as { pireps: { clouds: unknown }[] }, text };
  }

  it.each([
    ['OVC040', 'OVC', 4000],
    ['OVC 014', 'OVC', 1400],
    ['BKN048-TOPUNKN', 'BKN', 4800],
    ['BKN015-UNKN', 'BKN', 1500],
  ] as const)('corrects a sole base in %s', async (group, cover, top) => {
    const { structured, text } = await surfaces(`UA /SK ${group}`, [{ cover, base: 0, top }]);
    expect(structured.pireps[0]!.clouds).toEqual([{ cover, base_ft: top, top_ft: null }]);
    expect(text).toContain(`${cover} ${top.toLocaleString()} ft base, top unknown`);
  });

  it.each([
    'OVC-TOP040',
    'TOPS OVC 040',
    '035OVC040',
    'IMC/RM OVC040',
    'IMC/WX OVC040',
    'OVC040/OVC-TOP040',
  ])('leaves an unconfirmed base in %s alone', async (group) => {
    const { structured } = await surfaces(`UA /SK ${group}`, [
      { cover: 'OVC', base: 0, top: 4000 },
    ]);
    expect(structured.pireps[0]!.clouds).toEqual([{ cover: 'OVC', base_ft: null, top_ft: 4000 }]);
  });

  it.each([
    ['OVC040/OVC-TOP040', 'OVC', 4000, 4000, null],
    ['SCT030 SCT065', 'SCT', 3000, 6500, 6500],
  ] as const)('matches separate occurrences in %s', async (group, cover, first, second, base) => {
    const { structured } = await surfaces(`UA /SK ${group}`, [
      { cover, base: 0, top: first },
      { cover, base: 0, top: second },
    ]);
    expect(structured.pireps[0]!.clouds).toEqual([
      { cover, base_ft: first, top_ft: null },
      { cover, base_ft: base, top_ft: base ? null : second },
    ]);
  });

  it('matches the second layer after a bounded layer', async () => {
    const { structured } = await surfaces('UA /SK BKN060-TOP070/BKN090-TOP UNKN', [
      { cover: 'BKN', base: 6000, top: 7000 },
      { cover: 'BKN', base: 0, top: 9000 },
    ]);
    expect(structured.pireps[0]!.clouds).toEqual([
      { cover: 'BKN', base_ft: 6000, top_ft: 7000 },
      { cover: 'BKN', base_ft: 9000, top_ft: null },
    ]);
  });

  it('renders an SKC report as SKC alone', async () => {
    const { structured, text } = await surfaces('CAD UA /OV CAD/TM 1607/FL050/TP C172/SK SKC', [
      { cover: 'SKC', base: 5000, top: 60000 },
    ]);

    expect(structured.pireps[0]!.clouds).toEqual([{ cover: 'SKC', base_ft: null, top_ft: null }]);
    expect(text).toContain('**Clouds:** SKC\n');
    expect(text).not.toContain('60,000');
  });

  it('keeps the real layer beneath a stacked SKC on both surfaces', async () => {
    const { structured, text } = await surfaces(
      'CNO UA /OV CNO260002/TM 1538/FLDURC/TP C501/SK OVC011-TOP017/SKC',
      [
        { cover: 'OVC', base: 1100, top: 1700 },
        { cover: 'SKC', base: 1700, top: 60000 },
      ],
    );

    expect(structured.pireps[0]!.clouds).toEqual([
      { cover: 'OVC', base_ft: 1100, top_ft: 1700 },
      { cover: 'SKC', base_ft: null, top_ft: null },
    ]);
    expect(text).toContain('**Clouds:** OVC 1,100–1,700 ft, SKC\n');
  });

  it('leaves a CLR report as it was', async () => {
    const { structured, text } = await surfaces(
      'ORD UA /OV JOT290013/TM 0925/FL110/TP B753/SK CLR',
      [{ cover: 'CLR', base: 0, top: 0 }],
    );

    expect(structured.pireps[0]!.clouds).toEqual([{ cover: 'CLR', base_ft: null, top_ft: null }]);
    expect(text).toContain('**Clouds:** CLR\n');
  });
});

// ---------------------------------------------------------------------------
// PIREP temperature, wind aloft, and flight weather (issue #41) — AWC decodes
// `/TA`, `/WV`, and `/WX` into `temp`, `wdir`/`wspd`, and `wxString`; the
// report published only the last, under a name that pointed at `/RM`
// ---------------------------------------------------------------------------

describe('AviationWeatherService PIREP temperature, wind, and weather', () => {
  /** Normalize one raw PIREP through the real service path. */
  async function normalize(overrides: Partial<RawPirep>) {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([{ ...rawPirep, ...overrides }]));
    const [report] = await svc.fetchPireps(
      { stationId: 'KSEA', distanceNm: 100, hours: 3 },
      createMockContext(),
    );
    return report! as typeof report & Record<string, unknown>;
  }

  it('preserves urgent report identity and raw text before adding braking', async () => {
    const report = await normalize({ pirepType: 'Urgent PIREP', rawOb: 'SEA UUA /FL000' });
    expect(report.pirep_type).toBe('Urgent PIREP');
    expect(report.raw_pirep).toBe('SEA UUA /FL000');
  });

  it.each([undefined, null, '', '   ', 'MED', 'FUTURE'])(
    'preserves sparse decoded braking %p',
    async (brkAction) => {
      expect((await normalize(brkAction === undefined ? {} : { brkAction })).braking_action).toBe(
        brkAction?.trim() ? brkAction : null,
      );
    },
  );

  it('renders urgent magnetic wind and decoded braking on both surfaces', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([
        { ...rawPirep, pirepType: 'Urgent PIREP', wdir: 255, wspd: 56, brkAction: 'MED' },
      ]),
    );
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const result = await runToolContract(aviationGetPireps, {
      bbox: { minLat: 40, minLon: -125, maxLat: 50, maxLon: -115 },
    });
    expect(result.structuredContent).toMatchObject({
      pireps: [{ pirep_type: 'Urgent PIREP', braking_action: 'MED' }],
    });
    expect(JSON.stringify(result.content)).toContain('255° magnetic at 56 kt');
    expect(JSON.stringify(result.content)).toContain('**Braking action:** MED');
  });

  it('leaves every other field of a normalized report as it was', async () => {
    // Characterization — the three fields are additions and a rename, so the
    // rest of the record has to come through unchanged.
    const report = await normalize({
      temp: -47,
      wdir: 255,
      wspd: 56,
      wxString: '-RA',
      visib: 5,
      clouds: [{ cover: 'OVC', base: 2000, top: 2700 }],
      tbInt1: 'MOD',
      tbBas1: 240,
      tbTop1: 280,
      tbType1: 'CAT',
      tbFreq1: 'OCNL',
    });
    const { temp_c, wind, weather, remarks, braking_action, ...rest } = report;

    expect(rest).toEqual({
      observed_at: new Date(rawPirep.obsTime * 1000).toISOString(),
      lat: 47.5,
      lon: -122.3,
      altitude_ft: 27000,
      aircraft_type: 'B737',
      pirep_type: 'PIREP',
      turbulence: [
        { base_ft: 24000, top_ft: 28000, intensity: 'MOD', type: 'CAT', frequency: 'OCNL' },
      ],
      icing: [],
      clouds: [{ cover: 'OVC', base_ft: 2000, top_ft: 2700 }],
      visibility_sm: 5,
      visibility_unrestricted: false,
      raw_pirep: rawPirep.rawOb,
    });
  });

  it('reads /TA M47/WV 25556KT as −47 °C and 255° at 56 kt', async () => {
    const report = await normalize({
      temp: -47,
      wdir: 255,
      wspd: 56,
      rawOb: 'OFK UA /OV OFK/TM 1540/FL390/TP B738/TA M47/WV 25556KT',
    });

    expect(report.temp_c).toBe(-47);
    expect(report.wind).toEqual({ direction_deg: 255, speed_kt: 56 });
  });

  it('keeps a decoded temperature of 0 as a reading', async () => {
    expect((await normalize({ temp: 0 })).temp_c).toBe(0);
  });

  it.each<[string, Partial<RawPirep>]>([
    ['/TA UNKN, which AWC leaves null', { temp: null }],
    // The base fixture carries no `temp` key at all.
    ['no temperature group, which AWC omits', {}],
  ])('reports %s as an unknown temperature', async (_label, overrides) => {
    expect((await normalize(overrides)).temp_c).toBeNull();
  });

  it('reads an AIREP wind that carries no /WV group', async () => {
    // AIREPs encode wind as `291/035KT`; AWC decodes it into the same fields.
    const report = await normalize({
      pirepType: 'AIREP',
      wdir: 291,
      wspd: 35,
      rawOb: 'ARP UAL604 3823N 11419W 0859 F370 MS51 291/035KT TB OCNL LGT CHOP',
    });

    expect(report.wind).toEqual({ direction_deg: 291, speed_kt: 35 });
  });

  it('keeps a calm wind aloft as a reading', async () => {
    expect((await normalize({ wdir: 0, wspd: 0 })).wind).toEqual({
      direction_deg: 0,
      speed_kt: 0,
    });
  });

  it.each<[string, Partial<RawPirep>]>([
    ['a gust-suffixed /WV group AWC left undecoded', { wdir: null, wspd: null }],
    // The base fixture carries neither key.
    ['a report with no wind group', {}],
    ['a direction with no speed', { wdir: 30, wspd: null }],
    ['a speed with no direction', { wdir: null, wspd: 20 }],
  ])('reports %s as no wind', async (_label, wind) => {
    const report = await normalize({
      ...wind,
      rawOb: 'ABQ UA /OV ABQ/TM 1500/FL120/TP C172/WV 03020G30',
    });

    expect(report.wind).toBeNull();
  });

  it('decodes the /WX flight weather into the raw and decoded pair', async () => {
    expect((await normalize({ wxString: '-RA' })).weather).toEqual({
      raw: '-RA',
      decoded: 'light rain',
    });
  });

  it('decodes every group of a multi-group /WX value', async () => {
    expect((await normalize({ wxString: 'FG -RA' })).weather).toEqual({
      raw: 'FG -RA',
      decoded: 'fog; light rain',
    });
  });

  it.each([null, '', '   '])('reports a %p wxString as no weather', async (wxString) => {
    expect((await normalize({ wxString })).weather).toBeNull();
  });

  // The migration note sends `remarks` readers to `weather.raw`, so it has to
  // hold exactly what `remarks` did — the trimmed wxString — for every value
  // `remarks` carried, including groups the decoder cannot read.
  it.each([
    [' -RA ', '-RA'],
    ['FG  -RA', 'FG  -RA'],
    ['XX', 'XX'],
  ])('keeps a %p wxString as %p in weather.raw', async (wxString, raw) => {
    expect((await normalize({ wxString })).weather?.raw).toBe(raw);
  });

  it('publishes no remarks field — wxString is the /WX group, never /RM', async () => {
    const report = await normalize({
      wxString: 'HZ',
      rawOb: 'DFW UA /OV DFW/TM 1500/FL050/TP B738/WX FV25SM HZ/TA 24/WV 17020KT/RM ZFW',
    });

    expect(report).not.toHaveProperty('remarks');
    expect(report.weather).toEqual({ raw: 'HZ', decoded: 'haze' });
  });
});

// ---------------------------------------------------------------------------
// Outgoing query strings — each AWC endpoint names its parameters differently
// ---------------------------------------------------------------------------

describe('AviationWeatherService request construction', () => {
  it('rounds generated candidate bounds outward to accepted AWC decimal precision', async () => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(
        jsonResponse([
          { ...rawStationKSEA, id: 'KORD', icaoId: 'KORD', lat: 41.96017, lon: -87.93161 },
        ]),
      )
      .mockResolvedValueOnce(jsonResponse([]));
    await svc.fetchPireps({ stationId: 'KORD', distanceNm: 100, hours: 12 }, createMockContext());
    expect(new URL(lastRequestUrl()).searchParams.get('bbox')).toBe(
      '40.2946,-90.1717,43.6258,-85.6915',
    );
  });
  it.each([
    [10, 0, 0, 0.16, 0, 0.17, 0, 1],
    [100, 0, 0, 1.66, 0, 1.67, 0, 1],
    [500, 0, 0, 8.32, 0, 8.34, 0, 1],
    [100, 80, 0, 80, 9, 80, 10, 1],
    [100, 89, 0, 90, 180, 87, 0, 1],
    [100, 0, 179.5, 0, -179.5, 0, -178, 2],
    [100, 0, -179.5, 0, 179.5, 0, 178, 2],
  ])(
    'selects %inm circle at %i,%i including polar and wrapped candidates',
    async (distanceNm, lat, lon, inLat, inLon, outLat, outLon, draws) => {
      const station = { ...rawStationKSEA, lat, lon };
      vi.mocked(fetchWithTimeout).mockImplementation(async (url) =>
        jsonResponse(
          String(url).includes('/stationinfo?')
            ? [station]
            : [
                { ...rawPirep, lat: inLat, lon: inLon, rawOb: 'inside' },
                { ...rawPirep, lat: outLat, lon: outLon, rawOb: 'outside' },
              ],
        ),
      );
      const counts = vi.fn();
      const result = await svc.fetchPireps(
        {
          stationId: 'KSEA',
          distanceNm,
          hours: 12,
          level: 0,
          minIntensity: 'sev',
          onCandidateRows: counts,
        },
        createMockContext(),
      );
      expect(result.map((report) => report.raw_pirep)).toEqual(['inside']);
      expect(counts).toHaveBeenCalledWith(4 * draws, false, 2 * draws);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1 + 2 * draws);
      for (const [index, [url]] of vi.mocked(fetchWithTimeout).mock.calls.slice(1).entries()) {
        const query = new URL(String(url)).searchParams;
        expect(query.get('age')).toBe('12');
        expect(query.get('level')).toBe('0');
        expect(query.get('inten')).toBe(index < draws ? 'sev' : 'mod');
        const box = query.get('bbox')!.split(',').map(Number);
        expect(box[0]).toBeLessThanOrEqual(box[2]!);
        expect(box[1]).toBeLessThanOrEqual(box[3]!);
        if (Math.abs(lon) > 179) expect(box[3]! - box[1]!).toBeLessThan(3);
      }
    },
  );

  it.each([
    [250, 250, false],
    [400, 1, true],
  ])('reads caps per antimeridian draw (%i + %i)', async (firstRows, secondRows, capped) => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse([{ ...rawStationKSEA, lat: 0, lon: 179.5 }]))
      .mockResolvedValueOnce(
        jsonResponse(
          Array.from({ length: firstRows }, (_, i) => ({
            ...rawPirep,
            lat: 0,
            lon: 179.9,
            rawOb: `east${i}`,
          })),
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          Array.from({ length: secondRows }, (_, i) => ({
            ...rawPirep,
            lat: 0,
            lon: -179.9,
            rawOb: `west${i}`,
          })),
        ),
      );
    const counts = vi.fn();
    const result = await svc.fetchPireps(
      { stationId: 'KSEA', distanceNm: 100, hours: 3, onCandidateRows: counts },
      createMockContext(),
    );
    expect(counts).toHaveBeenCalledWith(firstRows + secondRows, capped, 2);
    expect(result).toHaveLength(firstRows + secondRows);
  });

  it.each([false, true])(
    'discloses capped candidates even when radius removes every row (%p)',
    async (empty) => {
      vi.mocked(fetchWithTimeout).mockImplementation(async (url) =>
        jsonResponse(
          String(url).includes('/stationinfo?')
            ? [rawStationKSEA]
            : Array.from({ length: 400 }, (_, i) => ({
                ...rawPirep,
                lat: !empty && i === 0 ? 47.5 : 50,
                rawOb: `report${i}`,
              })),
        ),
      );
      initAviationWeatherService({} as AppConfig, {} as StorageService);
      const result = await runToolContract(aviationGetPireps, { station_id: 'KSEA', limit: 1 });
      expect(result.structuredContent).toMatchObject(
        empty
          ? { error: { data: { reason: 'no_pireps_found', truncated: true, upstreamRows: 400 } } }
          : { truncated: true, upstreamRows: 400, shown: 1, limited: false },
      );
      expect(JSON.stringify(result.content)).toContain('400');
      expect(JSON.stringify(result.content)).toMatch(/radius|capped/);
    },
  );

  it('keeps a stationinfo miss available and discloses the unverified radius on both surfaces', async () => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse([rawPirep]));
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const result = await runToolContract(aviationGetPireps, { station_id: 'KSEA' });
    expect(result.structuredContent).toMatchObject({
      shown: 1,
      notice: expect.stringContaining('radius is unverified'),
    });
    expect(JSON.stringify(result.content)).toContain('radius is unverified');
    expect(lastRequestUrl()).toContain('id=KSEA');
    expect(lastRequestUrl()).toContain('distance=100');
  });

  it('does not treat a coordinate-provider rejection as a PIREP center rejection', async () => {
    vi.mocked(fetchWithTimeout)
      .mockRejectedValueOnce(
        new McpError(JsonRpcErrorCode.InvalidParams, 'AWC API error: Invalid location specified'),
      )
      .mockResolvedValueOnce(jsonResponse([rawPirep]));
    const unavailable = vi.fn();
    await expect(
      svc.fetchPireps(
        { stationId: 'KSEA', hours: 3, onRadiusUnavailable: unavailable },
        createMockContext(),
      ),
    ).resolves.toHaveLength(1);
    expect(unavailable).toHaveBeenCalledOnce();
    expect(lastRequestUrl()).toContain('/pirep?id=KSEA');
  });

  it('does not degrade caller cancellation during center lookup', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled', 'AbortError');
    vi.mocked(fetchWithTimeout).mockImplementation(async () => {
      controller.abort(reason);
      throw reason;
    });
    await expect(
      svc.fetchPireps(
        { stationId: 'KSEA', hours: 3 },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toBe(reason);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('does not degrade programmer errors during center lookup', async () => {
    const reason = new TypeError('bad implementation');
    vi.mocked(fetchWithTimeout).mockRejectedValue(reason);
    await expect(
      svc.fetchPireps({ stationId: 'KSEA', hours: 3 }, createMockContext()),
    ).rejects.toBe(reason);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it.each(['node', 'bun'])(
    'classifies %s response-body transport failures and retries the real PIREP read',
    async (runtime) => {
      vi.useFakeTimers();
      try {
        const socket = Object.assign(new Error('socket closed'), {
          code: runtime === 'node' ? 'UND_ERR_SOCKET' : 'ECONNRESET',
        });
        const failure =
          runtime === 'node' ? new TypeError('terminated', { cause: socket }) : socket;
        const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
          '@cyanheads/mcp-ts-core/utils',
        );
        vi.mocked(fetchWithTimeout).mockImplementation(actual.fetchWithTimeout);
        const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(
          async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(failure);
                },
              }),
            ),
        );
        initAviationWeatherService({} as AppConfig, {} as StorageService);
        const pending = runToolContract(aviationGetPireps, {
          bbox: { minLat: 40, minLon: -125, maxLat: 50, maxLon: -115 },
        });
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: { errorSource: 'FetchNetworkErrorWrapper' },
          },
        });
        expect(JSON.stringify(result.content)).toContain('Network error');
        expect(fetch).toHaveBeenCalledTimes(4);
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    JsonRpcErrorCode.RateLimited,
    JsonRpcErrorCode.ServiceUnavailable,
    JsonRpcErrorCode.Timeout,
  ])('degrades optional coordinate outage %i without changing legacy results', async (code) => {
    vi.mocked(fetchWithTimeout)
      .mockRejectedValueOnce(new McpError(code, 'lookup unavailable'))
      .mockResolvedValueOnce(jsonResponse([rawPirep]));
    const unavailable = vi.fn();
    const reports = await svc.fetchPireps(
      { stationId: 'KSEA', hours: 3, onRadiusUnavailable: unavailable },
      createMockContext(),
    );
    expect(reports).toHaveLength(1);
    expect(unavailable).toHaveBeenCalledOnce();
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
  });

  it('bounds lookup timeout separately and leaves time for the legacy draw', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetchWithTimeout)
        .mockImplementationOnce(
          async (_url, _timeout, _ctx, options) =>
            new Promise((_resolve, reject) =>
              options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason), {
                once: true,
              }),
            ),
        )
        .mockResolvedValueOnce(jsonResponse([rawPirep]));
      const unavailable = vi.fn();
      const pending = svc.fetchPireps(
        { stationId: 'KSEA', hours: 3, onRadiusUnavailable: unavailable },
        createMockContext(),
      );
      const assertion = expect(pending).resolves.toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3001);
      await assertion;
      expect(unavailable).toHaveBeenCalledOnce();
      expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains the typed unknown-center reason after a stationinfo miss', async () => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse([]))
      .mockRejectedValueOnce(
        new McpError(JsonRpcErrorCode.InvalidParams, 'AWC API error: Invalid location specified'),
      );
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const result = await runToolContract(aviationGetPireps, { station_id: 'Q7Z9' });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'station_not_recognized',
          recovery: { hint: expect.stringContaining('bbox') },
        },
      },
    });
    expect(JSON.stringify(result.content)).toContain('station_not_recognized');
    expect(JSON.stringify(result.content)).toContain('aviation_find_stations');
  });

  it('includes a point on the spherical 100nm boundary and excludes a square corner', async () => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse([{ ...rawStationKSEA, lat: 0, lon: 0 }]))
      .mockResolvedValueOnce(
        jsonResponse([
          { ...rawPirep, lat: 0, lon: 1.6655435148197004, rawOb: 'boundary' },
          { ...rawPirep, lat: 1.5, lon: 1.5, rawOb: 'corner' },
        ]),
      );
    const reports = await svc.fetchPireps(
      { stationId: 'KSEA', distanceNm: 100, hours: 3 },
      createMockContext(),
    );
    expect(reports.map((report) => report.raw_pirep)).toEqual(['boundary']);
  });

  it('preserves per-attempt timeout while bounding the combined lookup and draw deadline', async () => {
    vi.useFakeTimers();
    const nativeTimeout = AbortSignal.timeout;
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('deadline', 'TimeoutError')), ms);
      return controller.signal;
    });
    try {
      vi.mocked(fetchWithTimeout)
        .mockResolvedValueOnce(jsonResponse([rawStationKSEA]))
        .mockImplementation(async (_url, timeoutMs, _context, options) => {
          expect(timeoutMs).toBe(10000);
          return new Promise((_resolve, reject) =>
            options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason), {
              once: true,
            }),
          );
        });
      initAviationWeatherService({} as AppConfig, {} as StorageService);
      const pending = runToolContract(aviationGetPireps, { station_id: 'KSEA' });
      await vi.advanceTimersByTimeAsync(45001);
      const result = await pending;
      expect(result.structuredContent).toMatchObject({ error: { code: JsonRpcErrorCode.Timeout } });
      expect(JSON.stringify(result.content)).toMatch(/deadline|timeout|timed out/i);
      expect(timeoutSpy).toHaveBeenCalledWith(45000);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    } finally {
      timeoutSpy.mockRestore();
      vi.useRealTimers();
      expect(AbortSignal.timeout).toBe(nativeTimeout);
    }
  });

  it('cancels both antimeridian legs when the caller abandons the draw', async () => {
    const caller = new AbortController();
    const reason = new DOMException('stop both legs', 'AbortError');
    const legSignals: AbortSignal[] = [];
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse([{ ...rawStationKSEA, lat: 0, lon: 179.5 }]))
      .mockImplementation(async (_url, _timeout, _ctx, options) => {
        const signal = options!.signal!;
        legSignals.push(signal);
        const pending = new Promise<Response>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
        if (legSignals.length === 2) caller.abort(reason);
        return pending;
      });
    await expect(
      svc.fetchPireps(
        { stationId: 'KSEA', hours: 3 },
        createMockContext({ signal: caller.signal }),
      ),
    ).rejects.toBe(reason);
    expect(legSignals).toHaveLength(2);
    expect(legSignals.every((signal) => signal.aborted)).toBe(true);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(3);
  });

  it('does not count candidates outside the circle as altitude mismatches', async () => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(jsonResponse([rawStationKSEA]))
      .mockResolvedValueOnce(
        jsonResponse([
          { ...rawPirep, lat: 47.5, fltLvl: 100 },
          { ...rawPirep, lat: 50, fltLvl: 100 },
        ]),
      );
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const result = await runToolContract(aviationGetPireps, {
      station_id: 'KSEA',
      altitude_min_ft: 20000,
    });
    expect(JSON.stringify(result.content)).toContain(
      '1 report(s) were found at other or unreported altitudes',
    );
    expect(JSON.stringify(result.content)).not.toContain('2 report(s) were found');
  });
  it('trims station-centered candidates to a nautical circle', async () => {
    vi.mocked(fetchWithTimeout).mockImplementation(async (url) =>
      jsonResponse(
        String(url).includes('/stationinfo?')
          ? [rawStationKSEA]
          : [
              { ...rawPirep, lat: 48.9, lon: -122.3117, rawOb: 'inside' },
              { ...rawPirep, lat: 49.3, lon: -122.3117, rawOb: 'outside' },
            ],
      ),
    );
    const reports = await svc.fetchPireps(
      { stationId: 'KSEA', distanceNm: 100, hours: 3 },
      createMockContext(),
    );
    expect(reports.map((report) => report.raw_pirep)).toEqual(['inside']);
    expect(lastRequestUrl()).toContain('bbox=');
    expect(lastRequestUrl()).not.toContain('distance=');
    expect(vi.mocked(fetchWithTimeout).mock.calls).toHaveLength(2);
  });
  it('sends hours= for METARs — the metar endpoint has its own hours parameter', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawMetarKDEN]));
    await svc.fetchMetar({ stationIds: ['KDEN', 'KSEA'], hours: 6 }, createMockContext());

    const url = lastRequestUrl();
    expect(url).toContain('/metar?ids=KDEN%2CKSEA');
    expect(url).toMatch(queryParam('hours', 6));
  });

  it('sends the bbox corners and no ids for an area METAR survey', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawMetarKDEN]));
    await svc.fetchMetar(
      { bbox: { minLat: 47, minLon: -123, maxLat: 48, maxLon: -122 }, hours: 3 },
      createMockContext(),
    );

    const url = lastRequestUrl();
    expect(url).toContain('/metar?bbox=47,-123,48,-122');
    expect(url).toMatch(queryParam('hours', 3));
    expect(url).not.toContain('ids=');
  });

  it('sends negative and fractional bbox corners unrounded', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawMetarKDEN]));
    await svc.fetchMetar(
      { bbox: { minLat: -33.5, minLon: -70.25, maxLat: -32.5, maxLon: -69.75 }, hours: 1 },
      createMockContext(),
    );

    expect(lastRequestUrl()).toContain('/metar?bbox=-33.5,-70.25,-32.5,-69.75');
  });

  it('sends only the ids when both modes reach the service, which the tool rejects first', async () => {
    // The handler rejects the combination as `conflicting_location`, so this
    // pins which branch wins rather than a shape a caller can produce.
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawMetarKDEN]));
    await svc.fetchMetar(
      {
        stationIds: ['KDEN'],
        bbox: { minLat: 47, minLon: -123, maxLat: 48, maxLon: -122 },
        hours: 1,
      },
      createMockContext(),
    );

    const url = lastRequestUrl();
    expect(url).toContain('/metar?ids=KDEN');
    expect(url).not.toContain('bbox=');
  });

  it('rejects a METAR call without any location selector', async () => {
    await expect(svc.fetchMetar({ hours: 1 }, createMockContext())).rejects.toThrow(
      /station list, bounding box or state/,
    );
  });

  it('sends no lookback parameter for TAFs', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([]));
    await svc.fetchTaf(['KSEA'], createMockContext());

    const url = lastRequestUrl();
    expect(url).toContain('/taf?ids=KSEA&format=json');
    expect(url).not.toContain('hours=');
    expect(url).not.toContain('age=');
  });

  it('sends id and distance for a station-centered PIREP search', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawPirep]));
    await svc.fetchPireps({ stationId: 'KSEA', distanceNm: 250, hours: 2 }, createMockContext());

    const url = lastRequestUrl();
    expect(url).toMatch(queryParam('id', 'KSEA'));
    expect(url).toMatch(queryParam('distance', 250));
  });

  it('sends the bbox corners and no distance for an area PIREP search', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawPirep]));
    await svc.fetchPireps(
      { bbox: { minLat: 25, minLon: -125, maxLat: 49, maxLon: -66 }, hours: 6 },
      createMockContext(),
    );

    const url = lastRequestUrl();
    expect(url).toContain('bbox=25,-125,49,-66');
    expect(url).not.toContain('distance=');
  });
});

// ---------------------------------------------------------------------------
// PIREP upstream narrowing (issue #32) — `level` and `inten` run before the
// 400-row cap, where the client-side altitude filter runs after it
// ---------------------------------------------------------------------------

describe('AviationWeatherService PIREP upstream narrowing', () => {
  const bbox = { minLat: 25, minLon: -125, maxLat: 49, maxLon: -66 };

  beforeEach(() => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawPirep]));
  });

  it('sends level in a station-centered search', async () => {
    await svc.fetchPireps(
      { stationId: 'KDEN', distanceNm: 200, hours: 12, level: 190 },
      createMockContext(),
    );
    expect(lastRequestUrl()).toMatch(queryParam('level', 190));
  });

  it('sends level in a bbox search', async () => {
    await svc.fetchPireps({ bbox, hours: 12, level: 100 }, createMockContext());
    expect(lastRequestUrl()).toMatch(queryParam('level', 100));
  });

  it('sends inten in a station-centered search', async () => {
    await svc.fetchPireps(
      { stationId: 'KDEN', distanceNm: 200, hours: 12, minIntensity: 'mod' },
      createMockContext(),
    );
    expect(String(vi.mocked(fetchWithTimeout).mock.calls.at(-2)?.[0])).toMatch(
      queryParam('inten', 'mod'),
    );
    expect(lastRequestUrl()).toMatch(queryParam('inten', 'lgt'));
  });

  it('sends inten in a bbox search', async () => {
    await svc.fetchPireps({ bbox, hours: 12, minIntensity: 'sev' }, createMockContext());
    expect(String(vi.mocked(fetchWithTimeout).mock.calls.at(-2)?.[0])).toMatch(
      queryParam('inten', 'sev'),
    );
    expect(lastRequestUrl()).toMatch(queryParam('inten', 'mod'));
  });

  it('sends both together', async () => {
    await svc.fetchPireps(
      { bbox, hours: 12, level: 190, minIntensity: 'mod' },
      createMockContext(),
    );
    const url = String(vi.mocked(fetchWithTimeout).mock.calls.at(-2)?.[0]);
    expect(url).toMatch(queryParam('level', 190));
    expect(url).toMatch(queryParam('inten', 'mod'));
    expect(lastRequestUrl()).toMatch(queryParam('level', 190));
    expect(lastRequestUrl()).toMatch(queryParam('inten', 'lgt'));
  });

  it('sends neither when neither was asked for', async () => {
    await svc.fetchPireps({ bbox, hours: 12 }, createMockContext());
    const url = lastRequestUrl();
    expect(url).not.toContain('level=');
    expect(url).not.toContain('inten=');
  });

  it('sends a level of 0 rather than dropping it as falsy', async () => {
    // FL000 is a real centre — a band of 0–3,000 ft rounds to it.
    await svc.fetchPireps({ bbox, hours: 12, level: 0 }, createMockContext());
    expect(lastRequestUrl()).toMatch(queryParam('level', 0));
  });
});

// ---------------------------------------------------------------------------
// PIREP lookback parameter (issue #17) — the pirep endpoint calls it `age`,
// and silently ignores any key it does not recognize
// ---------------------------------------------------------------------------

describe('AviationWeatherService PIREP lookback parameter', () => {
  it.each([1, 12])('sends age=%i in a station-centered search', async (hours) => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawPirep]));
    await svc.fetchPireps({ stationId: 'KORD', distanceNm: 250, hours }, createMockContext());

    const url = lastRequestUrl();
    expect(url).toMatch(queryParam('age', hours));
    expect(url).not.toContain('hours=');
  });

  it.each([1, 12])('sends age=%i in a bbox search', async (hours) => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawPirep]));
    await svc.fetchPireps(
      { bbox: { minLat: 25, minLon: -125, maxLat: 49, maxLon: -66 }, hours },
      createMockContext(),
    );

    const url = lastRequestUrl();
    expect(url).toMatch(queryParam('age', hours));
    expect(url).not.toContain('hours=');
  });
});

// ---------------------------------------------------------------------------
// State station lookup (issue #20) — bbox workaround plus client-side filter
// ---------------------------------------------------------------------------

describe('AviationWeatherService state station lookup', () => {
  let svc: AviationWeatherService;
  beforeEach(() => {
    svc = new AviationWeatherService({} as AppConfig, {} as StorageService);
  });
  it('filters a state query down to that state', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      new Response(gzipSync(JSON.stringify([rawStationKSEA, rawStationKBWI]))),
    );
    const stations = await svc.fetchStations({ state: 'WA' }, createMockContext());

    expect(stations.map((s) => s.state)).toEqual(['WA']);
  });

  it('accepts a lowercase state code', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      new Response(gzipSync(JSON.stringify([rawStationKSEA, rawStationKBWI]))),
    );
    const stations = await svc.fetchStations({ state: 'wa' }, createMockContext());

    expect(stations.map((s) => s.state)).toEqual(['WA']);
  });

  it('resolves DC from the complete registry and filters to DC stations', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      new Response(gzipSync(JSON.stringify([rawStationWASD2, rawStationKBWI]))),
    );
    const stations = await svc.fetchStations({ state: 'DC' }, createMockContext());

    expect(lastRequestUrl()).toContain('/data/cache/stations.cache.json.gz');
    expect(stations.map((s) => s.state)).toEqual(['DC']);
  });

  it('preserves the null identifiers on the identifier-less DC station', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      new Response(gzipSync(JSON.stringify([rawStationWASD2]))),
    );
    const [station] = await svc.fetchStations({ state: 'DC' }, createMockContext());

    expect(station).toMatchObject({
      icao_id: null,
      iata_id: null,
      faa_id: null,
      name: 'Washington DC',
      data_types: [],
    });
  });

  it('rejects an unsupported state as a validation error, not a service outage', async () => {
    await expect(svc.fetchStations({ state: 'ZZ' }, createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
    });
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Advisory request construction (issue #12) — `/airsigmet` defines no type
// filter and answers HTTP 200 while dropping query keys it does not recognize,
// so an inert `type=` key reads as a filter that ran
// ---------------------------------------------------------------------------

describe('AviationWeatherService advisory request construction', () => {
  it.each(['sigmet'] as const)('sends no type filter for %s', async (advisoryType) => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([]));
    await svc.fetchAdvisories({ advisoryType }, createMockContext());

    const url = lastRequestUrl();
    expect(url).toContain('/airsigmet?format=json');
    expect(url).not.toContain('type=');
    expect(url).not.toContain('types=');
  });
});

// ---------------------------------------------------------------------------
// Advisory hazard narrowing (issue #30) — the hazard goes to `/airsigmet`'s own
// `hazard` parameter, so AWC matches its own record vocabulary and no
// client-side string comparison is left to collide with it
// ---------------------------------------------------------------------------

describe('AviationWeatherService advisory hazard narrowing', () => {
  it.each([
    ['CONVECTIVE', 'conv'],
    ['TURBULENCE', 'turb'],
    ['ICING', 'ice'],
    ['IFR', 'ifr'],
  ] as const)('sends %s upstream as hazard=%s', async (hazard, upstream) => {
    // The tool's enum spelling is not a value `/airsigmet` accepts: a live
    // probe answers HTTP 400 `Invalid value for hazard` for `CONVECTIVE` and
    // `TURBULENCE`, and HTTP 204 for `conv`/`turb`/`ice`/`ifr`. The mapping is
    // what keeps every value the tool can send one the endpoint's own enum
    // takes.
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([]));
    await svc.fetchAdvisories({ advisoryType: 'sigmet', hazard }, createMockContext());

    expect(lastRequestUrl()).toMatch(queryParam('hazard', upstream));
  });

  it('sends no hazard key when no hazard was requested', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([]));
    await svc.fetchAdvisories({ advisoryType: 'sigmet' }, createMockContext());

    expect(lastRequestUrl()).not.toContain('hazard=');
  });

  it('returns a hazard-scoped draw whose record spelling differs from the request', async () => {
    // The failure this replaces: the filter required the record value to
    // *contain* the requested one, so a shorter upstream token emptied the
    // result. AWC's own schema declares `AirSigmetJSON.hazard` a bare string
    // with no enum, and its sibling products spell the same class both ways
    // (`ISigmetJSON` examples `TURB`, `GairmetJSON` examples `IFR`), so no
    // spelling can be assumed. AWC now does the matching.
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawAirSigmetBOSW0, hazard: 'TURB' }]),
    );
    const advisories = await svc.fetchAdvisories(
      { advisoryType: 'sigmet', hazard: 'TURBULENCE' },
      createMockContext(),
    );

    expect(advisories).toHaveLength(1);
    expect(advisories[0]!.hazard).toBe('TURB');
  });

  it('keeps a matching record spelling working unchanged', async () => {
    // CONVECTIVE is the only value with live data to regress against — 16 of 16
    // rows in every draw taken during this work carried it.
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawAirSigmetBOSW0]));
    const advisories = await svc.fetchAdvisories(
      { advisoryType: 'sigmet', hazard: 'CONVECTIVE' },
      createMockContext(),
    );

    expect(advisories.map((a) => a.hazard)).toEqual(['CONVECTIVE']);
  });

  it('returns the draw untouched when no hazard was requested', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([rawAirSigmetBOSW0, { ...rawAirSigmetBOSW0, hazard: 'IFR', seriesId: 'SFOT0' }]),
    );
    const advisories = await svc.fetchAdvisories({ advisoryType: 'sigmet' }, createMockContext());

    expect(advisories.map((a) => a.hazard)).toEqual(['CONVECTIVE', 'IFR']);
  });

  it('keeps an empty upstream result an empty array, not an error', async () => {
    // HTTP 204 is the endpoint's empty-result signal for a hazard with nothing
    // active, and fair weather is a valid state.
    vi.mocked(fetchWithTimeout).mockResolvedValue({
      status: 204,
      text: async () => '',
    } as unknown as Response);
    const advisories = await svc.fetchAdvisories(
      { advisoryType: 'sigmet', hazard: 'ICING' },
      createMockContext(),
    );

    expect(advisories).toEqual([]);
  });

  it('leaves the bbox filter client-side and out of the query string', async () => {
    // `/airsigmet` defines no bbox parameter — decision 6 — so the overlap test
    // stays in here whatever happens to the hazard axis.
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([rawAirSigmetBOSW0, rawAirSigmetSFOT0]),
    );
    const advisories = await svc.fetchAdvisories(
      { advisoryType: 'sigmet', bbox: { minLat: 36, minLon: -123, maxLat: 39, maxLon: -119 } },
      createMockContext(),
    );

    expect(lastRequestUrl()).not.toContain('bbox=');
    expect(advisories.map((a) => a.series_id)).toEqual(['SFOT0']);
  });

  it('composes an upstream hazard with a client-side bbox', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([rawAirSigmetBOSW0, rawAirSigmetSFOT0]),
    );
    const advisories = await svc.fetchAdvisories(
      {
        advisoryType: 'sigmet',
        hazard: 'IFR',
        bbox: { minLat: 36, minLon: -123, maxLat: 39, maxLon: -119 },
      },
      createMockContext(),
    );

    const url = lastRequestUrl();
    expect(url).toMatch(queryParam('hazard', 'ifr'));
    expect(url).not.toContain('bbox=');
    expect(advisories.map((a) => a.series_id)).toEqual(['SFOT0']);
  });
});

// ---------------------------------------------------------------------------
// Advisory pre-filter row count (issue #33) — the hazard narrows the draw
// upstream, so what reaches the bbox filter is already the drawn set; the
// caller cannot recover that size from a bbox-emptied result
// ---------------------------------------------------------------------------

describe('AviationWeatherService advisory pre-filter row count', () => {
  it('reports the drawn row count ahead of the bbox filter', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([rawAirSigmetBOSW0, rawAirSigmetSFOT0]),
    );
    const onPreFilterRows = vi.fn();
    const advisories = await svc.fetchAdvisories(
      {
        advisoryType: 'sigmet',
        bbox: { minLat: 36, minLon: -123, maxLat: 39, maxLon: -119 },
        onPreFilterRows,
      },
      createMockContext(),
    );

    expect(onPreFilterRows).toHaveBeenCalledWith(2);
    expect(advisories).toHaveLength(1);
  });

  it('reports the drawn count when the bbox empties a non-empty draw', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawAirSigmetBOSW0]));
    const onPreFilterRows = vi.fn();
    const advisories = await svc.fetchAdvisories(
      {
        advisoryType: 'sigmet',
        bbox: { minLat: 36, minLon: -123, maxLat: 39, maxLon: -119 },
        onPreFilterRows,
      },
      createMockContext(),
    );

    expect(onPreFilterRows).toHaveBeenCalledWith(1);
    expect(advisories).toHaveLength(0);
  });

  it('reports the drawn count with no bbox to filter it', async () => {
    // Unlike `fetchStations`, whose three modes differ in whether a client-side
    // filter runs at all, this is one draw and one optional filter — reporting
    // the draw either way keeps the caller's attribution a single branch.
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawAirSigmetBOSW0]));
    const onPreFilterRows = vi.fn();
    await svc.fetchAdvisories({ advisoryType: 'sigmet', onPreFilterRows }, createMockContext());

    expect(onPreFilterRows).toHaveBeenCalledWith(1);
  });

  it('reports a drawn count of zero for an empty hazard-scoped draw', async () => {
    // AWC applied the hazard filter, so nothing was drawn to filter further —
    // the bbox never got a chance to be the cause.
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([]));
    const onPreFilterRows = vi.fn();
    await svc.fetchAdvisories(
      {
        advisoryType: 'sigmet',
        hazard: 'TURBULENCE',
        bbox: { minLat: 36, minLon: -123, maxLat: 39, maxLon: -119 },
        onPreFilterRows,
      },
      createMockContext(),
    );

    expect(onPreFilterRows).toHaveBeenCalledWith(0);
  });
});

// ---------------------------------------------------------------------------
// Station selection — state snapshots filter registry membership; bbox and
// identifier draws retain every returned station.
// ---------------------------------------------------------------------------

describe('AviationWeatherService station selection', () => {
  let svc: AviationWeatherService;
  beforeEach(() => {
    svc = new AviationWeatherService({} as AppConfig, {} as StorageService);
  });
  it('does not report the complete snapshot as an API draw subject to the row cap', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      new Response(gzipSync(JSON.stringify([rawStationKSEA, rawStationKBWI]))),
    );
    const stations = await svc.fetchStations({ state: 'WA' }, createMockContext());
    expect(stations).toHaveLength(1);
  });

  it('keeps an empty state match distinct from a capped API draw', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      new Response(gzipSync(JSON.stringify([rawStationKBWI]))),
    );
    const stations = await svc.fetchStations({ state: 'WA' }, createMockContext());
    expect(stations).toHaveLength(0);
  });

  it('returns the bbox draw unfiltered', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawStationKSEA, rawStationKBWI]));
    const stations = await svc.fetchStations(
      { bbox: { minLat: 25, minLon: -125, maxLat: 49, maxLon: -66 } },
      createMockContext(),
    );

    expect(stations.map((station) => station.id)).toEqual(['KSEA', 'KBWI']);
  });

  it('returns the station_ids draw unfiltered', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawStationKSEA]));
    const stations = await svc.fetchStations({ stationIds: ['KSEA'] }, createMockContext());

    expect(stations.map((station) => station.id)).toEqual(['KSEA']);
  });
});

// ---------------------------------------------------------------------------
// Sky condition (issue #27) — AWC encodes no layer for a group that carries no
// height, so a clear report and a report that stated nothing arrive alike
// ---------------------------------------------------------------------------

describe('AviationWeatherService METAR sky condition', () => {
  /** Normalize one raw METAR through the real service path. */
  async function normalize(overrides: Partial<RawMetar>) {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawMetarKDEN, ...overrides }]),
    );
    const [obs] = await svc.fetchMetar({ stationIds: ['KDEN'], hours: 1 }, createMockContext());
    return obs!;
  }

  it.each(['CLR', 'SKC', 'CAVOK'])(
    'reads a %s report off the record rather than the raw observation',
    async (cover) => {
      const obs = await normalize({ clouds: [], cover });

      expect(obs.clouds).toEqual([]);
      expect(obs.sky_condition).toBe(cover);
    },
  );

  it('reports an observation carrying no sky-condition group as unreported', async () => {
    // `METAR KJDN 131048Z AUTO 03008KT 14/12 A3002 RMK AO1` — AWC omits the
    // `cover` key entirely rather than sending null, so the read must be on
    // absence, not on a null literal. 97 of 1,849 distinct live records.
    const { cover: _dropped, ...withoutCover } = rawMetarKDEN;
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([
        {
          ...withoutCover,
          clouds: [],
          rawOb: 'METAR KJDN 131048Z AUTO 03008KT 14/12 A3002 RMK AO1 SLP155 P0006 T0139',
        },
      ]),
    );
    const [obs] = await svc.fetchMetar({ stationIds: ['KJDN'], hours: 1 }, createMockContext());

    expect(obs!.clouds).toEqual([]);
    expect(obs!.sky_condition).toBeNull();
  });

  it('reads a degraded sky group as unreported rather than as a condition', async () => {
    // `METAR LFAC 092330Z AUTO 16003KT 9999 ////// 13/12 Q1019` — the sensor
    // could not report, and AWC omits `cover` exactly as it does for a station
    // that sent no group at all. 16 of the 97 unreported records.
    const obs = await normalize({
      clouds: [],
      cover: null,
      rawOb: 'METAR LFAC 092330Z AUTO 16003KT 9999 ////// 13/12 Q1019',
    });

    expect(obs.sky_condition).toBeNull();
  });

  it('reads an indeterminate obscuration as obscured, not as an absent sky', async () => {
    // `METAR WBGG 092300Z 00000KT 2000 HZ VV/// 24/24 Q1009`, reported IFR:
    // `VV///` publishes no layer and no vertVis, so the empty cloud array here
    // means the opposite of a clear sky.
    const obs = await normalize({
      clouds: [],
      cover: 'OVX',
      vertVis: null,
      fltCat: 'IFR',
      rawOb: 'METAR WBGG 092300Z 00000KT 2000 HZ VV/// 24/24 Q1009 NOSIG',
    });

    expect(obs.sky_condition).toBe('OVX');
    expect(obs.ceiling_ft).toBeNull();
  });

  it.each(['FEW', 'SCT', 'BKN', 'OVC'])(
    'states no separate sky condition when a %s layer carries the report',
    async (cover) => {
      const obs = await normalize({ clouds: [{ cover, base: 3000 }], cover });

      expect(obs.clouds).toEqual([{ cover, base_ft: 3000 }]);
      expect(obs.sky_condition).toBeNull();
    },
  );

  it('treats a blank cover as unreported rather than as a condition', async () => {
    const obs = await normalize({ clouds: [], cover: '   ' });

    expect(obs.sky_condition).toBeNull();
  });
});

describe('AviationWeatherService TAF sky condition', () => {
  /** Normalize one raw TAF forecast period through the real service path. */
  async function normalize(overrides: Partial<RawTafForecastPeriod>) {
    const period = { ...rawTafKSEA.fcsts[0]!, ...overrides };
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      jsonResponse([{ ...rawTafKSEA, fcsts: [period] }]),
    );
    const [taf] = await svc.fetchTaf(['KSEA'], createMockContext());
    return taf!.forecast_periods[0]!;
  }

  it.each(['SKC', 'NSC'])(
    'states a baseless %s layer as the period sky condition',
    async (cover) => {
      // 546 of the 723 live periods that normalize to no layers are one of
      // these — a forecast clear sky, published as a cover with no height.
      const period = await normalize({ clouds: [{ base: null, cover, type: null }] });

      expect(period.clouds).toEqual([]);
      expect(period.sky_condition).toBe(cover);
    },
  );

  it.each([null, []])(
    'reports %p upstream clouds as forecasting nothing about cloud',
    async (clouds) => {
      // A TEMPO or PROB group amending only visibility or weather. The
      // prevailing forecast's cloud stands; nothing here says it will be clear.
      const period = await normalize({ clouds, fcstChange: 'TEMPO' });

      expect(period.clouds).toEqual([]);
      expect(period.sky_condition).toBeNull();
    },
  );

  it('states no separate sky condition when the period carries real layers', async () => {
    const period = await normalize({
      clouds: [
        { base: 800, cover: 'OVC', type: null },
        { base: 1500, cover: 'BKN', type: 'CB' },
      ],
    });

    expect(period.sky_condition).toBeNull();
  });

  it('states no separate sky condition on an obscuration that kept its height', async () => {
    // The OVX layer takes its base from vertVis and renders as a layer, so the
    // period has a height to publish and needs no group beside it.
    const period = await normalize({
      clouds: [{ base: null, cover: 'OVX', type: null }],
      vertVis: 200,
    });

    expect(period.clouds).toEqual([{ cover: 'OVX', base_ft: 200, type: null }]);
    expect(period.sky_condition).toBeNull();
  });

  it('keeps a clear-sky forecast distinguishable from a vertVis carried onto it', async () => {
    // Live CYXU: `... 3/8SM FG VV001 BECMG 1312/1314 P6SM NSW SKC`. The BECMG
    // group forecasts a clearing sky while upstream repeats the base period's
    // vertVis onto it — the SKC must read as clear, not as a 100 ft ceiling.
    const period = await normalize({
      clouds: [{ base: null, cover: 'SKC', type: null }],
      vertVis: 100,
      fcstChange: 'BECMG',
    });

    expect(period.clouds).toEqual([]);
    expect(period.vertical_visibility_ft).toBeNull();
    expect(period.sky_condition).toBe('SKC');
  });

  it('carries a standalone probability group as its own change indicator', async () => {
    // A probability group with no temporary group after it — live KLRD, KCMH,
    // KABI, CYSC, CYQB. AWC reports it as PROB in its own right; only a
    // probability qualifying a temporary group folds into TEMPO. Across 2,416
    // live periods from three regional boxes the indicators tally null 648, FM
    // 986, TEMPO 378, BECMG 287, PROB 117 — roughly one period in twenty.
    const period = await normalize({ clouds: null, fcstChange: 'PROB', probability: 30 });

    expect(period).toMatchObject({
      change_type: 'PROB',
      probability: 30,
      clouds: [],
      sky_condition: null,
    });
  });
});

// ---------------------------------------------------------------------------
// Station reconciliation key (issue #31) — the registry's own `id` is the only
// identifier every entry carries, and the only one a lookup resolves against
// ---------------------------------------------------------------------------

describe('AviationWeatherService station identifiers', () => {
  it('carries the registry ID through normalization', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawStationKSEA]));
    const [station] = await svc.fetchStations({ stationIds: ['KSEA'] }, createMockContext());

    expect(station!.id).toBe('KSEA');
  });

  it('carries the registry ID for an entry with no ICAO, IATA, or FAA identifier', async () => {
    // 375 of 1,600 rows across four live bbox draws look like this, and a
    // lookup by that ID resolves — so `icao_id` cannot be the reconciliation key.
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([rawStationWASD2]));
    const [station] = await svc.fetchStations({ stationIds: ['WASD2'] }, createMockContext());

    expect(station!.id).toBe('WASD2');
    expect(station!.icao_id).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// TAF text AWC left undecoded (issue #39) — the decoder emits at most three
// cloud layers per period and puts whatever it could not decode into a
// per-period `notDecoded` string
// ---------------------------------------------------------------------------

describe('AviationWeatherService TAF undecoded text', () => {
  /** Normalize raw TAF forecast periods through the real service path. */
  async function normalizeAll(periods: Partial<RawTafForecastPeriod>[]) {
    const fcsts = periods.map((overrides) => ({ ...rawTafKSEA.fcsts[0]!, ...overrides }));
    vi.mocked(fetchWithTimeout).mockResolvedValue(jsonResponse([{ ...rawTafKSEA, fcsts }]));
    const [taf] = await svc.fetchTaf(['KSEA'], createMockContext());
    return taf!.forecast_periods;
  }

  /** Three decoded layers — AWC's per-period maximum — from live LGKR's `PROB40 TEMPO`. */
  const threeLayers = [
    { base: 1600, cover: 'SCT', type: null },
    { base: 1800, cover: 'FEW', type: 'CB' },
    { base: 2000, cover: 'BKN', type: null },
  ];

  it('decodes every layer AWC decoded, leaving its leftover text out of clouds', async () => {
    // Live LGKR: `PROB40 TEMPO … SCT016 FEW018CB BKN020 BKN080` decodes three
    // layers; `BKN080` is the fourth and is never parsed back into clouds.
    const [period] = await normalizeAll([{ clouds: threeLayers, notDecoded: 'BKN080 ' }]);

    expect(period!.clouds).toEqual([
      { cover: 'SCT', base_ft: 1600, type: null },
      { cover: 'FEW', base_ft: 1800, type: 'CB' },
      { cover: 'BKN', base_ft: 2000, type: null },
    ]);
  });

  it('carries the leftover text trimmed, beside the layers AWC decoded', async () => {
    // Upstream pads the value — live LGKR and VOML both arrive as `"BKN080 "`.
    const [period] = await normalizeAll([{ clouds: threeLayers, notDecoded: 'BKN080 ' }]);

    expect(period!.not_decoded).toBe('BKN080');
    expect(period!.clouds).toHaveLength(3);
  });

  it('carries a non-cloud group verbatim', async () => {
    // Live LFRB — a vertical-visibility group, not a numbered cloud layer.
    const [period] = await normalizeAll([{ notDecoded: 'VV///' }]);

    expect(period!.not_decoded).toBe('VV///');
    expect(period!.vertical_visibility_ft).toBeNull();
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['a whitespace-only string', '   '],
    ['an absent key', undefined],
  ])('reports %s as nothing left undecoded', async (_label, notDecoded) => {
    const [period] = await normalizeAll([
      notDecoded === undefined ? {} : { notDecoded: notDecoded as string | null },
    ]);

    expect(period!.not_decoded).toBeNull();
  });

  it('keeps the text on the period upstream attached it to', async () => {
    // Live LGKR: the `BKN080` comes from the TEMPO's raw text and upstream
    // attaches it to the BECMG after it, whose own text decoded in full. The
    // text cannot be reliably reassigned, so it is published where it arrived.
    const periods = await normalizeAll([
      { fcstChange: 'TEMPO', probability: 40, clouds: threeLayers, notDecoded: null },
      {
        fcstChange: 'BECMG',
        clouds: [{ base: 3000, cover: 'SCT', type: null }],
        notDecoded: 'BKN080 ',
      },
    ]);

    expect(periods.map((p) => p.not_decoded)).toEqual([null, 'BKN080']);
    expect(periods[0]!.clouds).toHaveLength(3);
    expect(periods[1]!.clouds).toEqual([{ cover: 'SCT', base_ft: 3000, type: null }]);
  });
});

// ---------------------------------------------------------------------------
// Upstream error bodies (issue #45) — AWC answers a request it rejects with a
// JSON envelope, `{"status":"error","error":"…"}`, and that text is the only
// part of the response that says what was wrong with the request
// ---------------------------------------------------------------------------

describe('AviationWeatherService upstream error bodies', () => {
  let http: FetchMockHarness;

  beforeEach(async () => {
    // The real fetchWithTimeout runs against a fetch fake here, so the error
    // under test is the one the framework builds from a non-2xx response —
    // its message, code, and `data.body` — rather than a hand-written copy.
    const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
      '@cyanheads/mcp-ts-core/utils',
    );
    vi.mocked(fetchWithTimeout).mockImplementation(actual.fetchWithTimeout);
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  /** AWC's error envelope carrying `error`. */
  function envelope(error: unknown): string {
    return JSON.stringify({ status: 'error', error });
  }

  /** Serve `response` to every request and return what `call` rejected with. */
  async function errorFor(
    response: Response,
    call: () => Promise<unknown> = () =>
      svc.fetchPireps(
        { bbox: { minLat: 40, minLon: -110, maxLat: 50, maxLon: -100 }, hours: 12 },
        createMockContext(),
      ),
  ): Promise<McpError> {
    http.route({ match: /^https:\/\/aviationweather\.gov\/api\/data\//, respond: response });
    try {
      await call();
    } catch (e) {
      return e as McpError;
    }
    throw new Error('service call resolved where it was expected to throw');
  }

  it('leaves a 200 carrying the envelope a retried ServiceUnavailable naming the AWC text', async () => {
    // The pre-existing branch, pinned before the 4xx path is added beside it.
    // It is transient, so the real backoff runs — on fake timers, to stay fast.
    vi.useFakeTimers();
    try {
      const pending = errorFor(new Response(envelope('Upstream maintenance'), { status: 200 }));
      await vi.runAllTimersAsync();
      const err = await pending;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.message).toMatch(/^AWC API error: Upstream maintenance/);
      expect(http.calls).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the fetch failure message on a 400 whose body is not JSON', async () => {
    const err = await errorFor(new Response('Bad Request', { status: 400 }));

    expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
    // The framework redacts the URL path and query out of fetch error messages.
    expect(err.message).toBe('Fetch failed for https://aviationweather.gov/…?…. Status: 400');
    expect(http.calls).toHaveLength(1);
  });

  it('keeps the fetch failure message on a 400 whose JSON is not the envelope', async () => {
    const err = await errorFor(
      new Response(JSON.stringify({ message: 'Invalid location specified' }), { status: 400 }),
    );

    expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(err.message).toMatch(/^Fetch failed for .*Status: 400$/);
  });

  it.each([
    ['an empty error string', ''],
    ['a whitespace-only error string', '   '],
    ['a non-string error', { detail: 'Invalid location specified' }],
  ])('keeps the fetch failure message on an envelope carrying %s', async (_label, error) => {
    const err = await errorFor(new Response(envelope(error), { status: 400 }));

    expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(err.message).toMatch(/^Fetch failed for .*Status: 400$/);
  });

  it('surfaces the AWC text as the message on a 400 carrying the envelope', async () => {
    // Live: `pirep?id=KISN` (closed 2019) answers exactly this.
    const err = await errorFor(
      new Response(envelope('Invalid location specified'), { status: 400 }),
    );

    expect(err).toBeInstanceOf(McpError);
    expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(err.message).toBe('AWC API error: Invalid location specified');
  });

  it('does not retry a request AWC rejected', async () => {
    await errorFor(new Response(envelope('Invalid location specified'), { status: 400 }));

    expect(http.calls).toHaveLength(1);
  });

  it('keeps the original fetch error as the cause, and the upstream detail on data', async () => {
    const body = envelope('Invalid location specified');
    const err = await errorFor(new Response(body, { status: 400 }));

    expect(err.cause).toBeInstanceOf(McpError);
    expect((err.cause as McpError).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect((err.cause as McpError).message).toMatch(/^Fetch failed for .*Status: 400$/);
    expect(err.data).toMatchObject({ status: 400, body });
  });

  it('trims the AWC text', async () => {
    const err = await errorFor(
      new Response(envelope('  Invalid location specified \n'), { status: 400 }),
    );

    expect(err.message).toBe('AWC API error: Invalid location specified');
  });

  it('keeps the code the status maps to on another 4xx', async () => {
    const err = await errorFor(new Response(envelope('No such product'), { status: 404 }));

    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.message).toBe('AWC API error: No such product');
  });

  it.each([
    ['fetchMetar', () => svc.fetchMetar({ stationIds: ['K0S9'], hours: 1 }, createMockContext())],
    ['fetchTaf', () => svc.fetchTaf(['K36U'], createMockContext())],
    [
      'fetchPireps',
      () =>
        svc.fetchPireps(
          { bbox: { minLat: 40, minLon: -110, maxLat: 50, maxLon: -100 }, hours: 12 },
          createMockContext(),
        ),
    ],
    ['fetchStations', () => svc.fetchStations({ stationIds: ['KSEA'] }, createMockContext())],
  ])('surfaces the AWC text through %s, whichever tool made the call', async (_method, call) => {
    // Live: `stationinfo` with neither IDs nor a box answers this 400.
    const text = 'Must specify station IDs or bounding box, zoom, and density';
    const err = await errorFor(new Response(envelope(text), { status: 400 }), call);

    expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(err.message).toBe(`AWC API error: ${text}`);
    expect(http.calls).toHaveLength(1);
  });

  it('leaves a 5xx carrying the envelope retried and unrewritten', async () => {
    // Only a 4xx is a rejection of the request; a 5xx is transient, retried, and
    // keeps its own classification. Retry-After 0 keeps the backoff instant.
    const err = await errorFor(
      new Response(envelope('Database unavailable'), {
        status: 503,
        headers: { 'retry-after': '0' },
      }),
    );

    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.message).not.toContain('AWC API error');
    expect(http.calls).toHaveLength(4);
  });
});
