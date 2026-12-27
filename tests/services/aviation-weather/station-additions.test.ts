/** @fileoverview Station snapshot and airport enrichment boundary tests. @module tests/services/aviation-weather/station-additions */
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { aviationFindStations } from '@/mcp-server/tools/definitions/aviation-find-stations.tool.js';
import {
  AviationWeatherService,
  initAviationWeatherService,
} from '@/services/aviation-weather/aviation-weather-service.js';

vi.mock('@cyanheads/mcp-ts-core/utils', async (original) => ({
  ...(await original<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  fetchWithTimeout: vi.fn(),
}));

import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';

const raw = {
  id: 'KSEA',
  icaoId: 'KSEA',
  iataId: 'SEA',
  faaId: 'SEA',
  site: 'Seattle',
  lat: 47.44467,
  lon: -122.31442,
  elev: 132,
  state: 'WA',
  country: 'US',
  siteType: ['METAR'],
};
const service = () => new AviationWeatherService({} as AppConfig, {} as StorageService);
afterEach(() => {
  vi.mocked(fetchWithTimeout).mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it('resolves a three-character exact registry ID before considering aliases', async () => {
  vi.mocked(fetchWithTimeout).mockResolvedValue(
    new Response(JSON.stringify([{ ...raw, id: 'SEA', icaoId: null }])),
  );
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  const result = await runToolContract(aviationFindStations, { station_ids: ['sea', 'SEA'] });
  expect(result.structuredContent).toMatchObject({
    stations: [{ icao_id: null }],
    requested: ['sea', 'SEA'],
    returned: ['sea'],
    partial: false,
  });
  expect(fetchWithTimeout).toHaveBeenCalledOnce();
  expect(String(vi.mocked(fetchWithTimeout).mock.calls[0]?.[0])).toContain('/stationinfo?');
});

it('resolves aliases after stationinfo returns 204 and discloses the matching fields', async () => {
  vi.mocked(fetchWithTimeout).mockImplementation(async (url) => {
    if (String(url).includes('/stationinfo?')) return new Response(null, { status: 204 });
    if (String(url).includes('/data/cache/')) return new Response(gzipSync(JSON.stringify([raw])));
    return Response.json([
      {
        icaoId: 'KSEA',
        magdec: '16E',
        runways: [{ id: '16C/34C', dimension: '9426x150', surface: 'C', alignment: 180 }],
      },
    ]);
  });
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  const result = await runToolContract(aviationFindStations, { station_ids: ['sea', 'SEA'] });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({
    stations: [
      {
        icao_id: 'KSEA',
        alias_matches: [{ code: 'sea', fields: ['iataId', 'faaId'] }],
        magnetic_declination: { source: '16E', degrees: 16 },
        runways: [
          { id: '16C/34C', length_ft: 9426, width_ft: 150, surface: 'C', alignment_deg: 180 },
        ],
      },
    ],
    requested: ['sea', 'SEA'],
    returned: ['sea'],
    partial: false,
  });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining('sea (iataId, faaId)') });
  expect(JSON.stringify(result.content)).toContain(
    '16C/34C | 9426 × 150 ft | surface C | alignment 180°',
  );
  expect(JSON.stringify(result.content)).toContain('north reference unknown');
  expect(result.content[1]).toMatchObject({ text: expect.stringContaining('**Resolved:** sea') });
  expect(fetchWithTimeout).toHaveBeenCalledTimes(3);
});

it('joins exact rows and every US alias match, including rows without an ICAO ID', async () => {
  const rows = [
    { ...raw, id: 'KADH', icaoId: 'KADH', iataId: 'ADT', faaId: 'ADH', lat: 0 },
    { ...raw, id: 'KADT', icaoId: 'KADT', iataId: null, faaId: 'ADT' },
    { ...raw, id: 'K0S9', icaoId: 'K0S9', iataId: null, faaId: '0S9' },
    { ...raw, id: 'KK51', icaoId: null, iataId: null, faaId: 'K51', site: 'Medicine Lodge' },
    { ...raw, id: 'KP28', icaoId: 'KP28', iataId: null, faaId: 'K51' },
    { ...raw, id: 'EGLL', icaoId: 'EGLL', iataId: 'LHR', faaId: null, country: 'GB' },
  ];
  vi.mocked(fetchWithTimeout).mockImplementation(async (url) => {
    const endpoint = String(url);
    if (endpoint.includes('/data/cache/')) return new Response(gzipSync(JSON.stringify(rows)));
    if (endpoint.includes('/stationinfo?')) return Response.json([{ ...rows[0], lat: 34 }]);
    return Response.json([{ icaoId: 'KADH', magdec: '1W' }]);
  });
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  const result = await runToolContract(aviationFindStations, {
    station_ids: ['KADH', 'adt', 'ADT', 'ADH', '0S9', 'K51', 'LHR', 'ZZ', 'ZZZZZ'],
  });
  expect(result.structuredContent).toMatchObject({
    stations: [
      {
        icao_id: 'KADH',
        lat: 34,
        alias_matches: [
          { code: 'adt', fields: ['iataId'] },
          { code: 'ADH', fields: ['faaId'] },
        ],
        magnetic_declination: { source: '1W', degrees: -1 },
      },
      { icao_id: 'KADT', alias_matches: [{ code: 'adt', fields: ['faaId'] }] },
      { icao_id: 'K0S9', alias_matches: [{ code: '0S9', fields: ['faaId'] }] },
      {
        icao_id: null,
        name: 'Medicine Lodge',
        magnetic_declination: null,
        alias_matches: [{ code: 'K51', fields: ['faaId'] }],
      },
      { icao_id: 'KP28', alias_matches: [{ code: 'K51', fields: ['faaId'] }] },
    ],
    returned: ['KADH', 'adt', 'ADH', '0S9', 'K51'],
    missing: ['LHR', 'ZZ', 'ZZZZZ'],
    partial: true,
  });
  const content = JSON.stringify(result.content);
  expect(content).toContain('adt (iataId)');
  expect(content).toContain('ADH (faaId)');
  expect(content).toContain('adt (faaId)');
  expect(content).toContain('0S9 (faaId)');
  expect(content).toContain('Medicine Lodge');
  expect(content).toContain('K51 (faaId)');
  expect(content).toContain('ICAO: unknown | FAA: K51');
  expect(content).toContain('published US IATA/FAA alias matched: LHR');
  const requests = vi.mocked(fetchWithTimeout).mock.calls.map(([url]) => new URL(String(url)));
  expect(requests.map((url) => url.pathname)).toEqual([
    '/api/data/stationinfo',
    '/data/cache/stations.cache.json.gz',
    '/api/data/airport',
  ]);
  expect(requests[2]?.searchParams.get('ids')).toBe('KADH,KADT,K0S9,KP28');
});

it('uses the same snapshot for state and alias search and omits aliases outside the exact ASCII shape', async () => {
  vi.mocked(fetchWithTimeout).mockImplementation(async (url) =>
    String(url).includes('/data/cache/')
      ? new Response(gzipSync(JSON.stringify([raw])))
      : new Response(null, { status: 204 }),
  );
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  await runToolContract(aviationFindStations, { state: 'WA' });
  const result = await runToolContract(aviationFindStations, {
    station_ids: ['ſEA', 'SEA', 'SE', 'SEAAA', 'ZZZ'],
  });
  expect(result.structuredContent).toMatchObject({
    returned: ['SEA'],
    missing: ['ſEA', 'SE', 'SEAAA', 'ZZZ'],
    partial: true,
  });
  expect(
    vi.mocked(fetchWithTimeout).mock.calls.filter(([url]) => String(url).includes('/data/cache/')),
  ).toHaveLength(1);
});

it('distinguishes unchecked aliases from completed misses and preserves exact data', async () => {
  vi.mocked(fetchWithTimeout).mockImplementation(async (url) => {
    const endpoint = String(url);
    if (endpoint.includes('/data/cache/')) return new Response('invalid gzip');
    if (endpoint.includes('/stationinfo?') && endpoint.includes('KSEA'))
      return Response.json([raw]);
    return new Response(null, { status: 204 });
  });
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  const mixed = await runToolContract(aviationFindStations, {
    station_ids: ['KSEA', 'sea', 'SEA', 'ZZZZ'],
  });
  expect(mixed.structuredContent).toMatchObject({
    stations: [{ icao_id: 'KSEA' }],
    returned: ['KSEA'],
    missing: ['ZZZZ'],
    unchecked_aliases: ['sea'],
    partial: true,
  });
  expect(JSON.stringify(mixed.content)).toContain('US aliases not checked:** sea');
  expect(JSON.stringify(mixed.content)).toContain('Resolved to nothing:** ZZZZ');

  const failed = await runToolContract(aviationFindStations, { station_ids: ['SEA', '0S9'] });
  expect(failed.structuredContent).toMatchObject({
    error: {
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'alias_lookup_unavailable',
        recovery: { hint: expect.stringContaining('Retry station_ids') },
        retryable: true,
        unchecked_aliases: ['SEA', '0S9'],
      },
    },
  });
  expect(JSON.stringify(failed.content)).toContain('unavailable for alias lookup: SEA, 0S9');
  expect(JSON.stringify(failed.content)).toContain('Retry station_ids');
});

it('delivers station_not_found for completed alias misses and exact-only misses', async () => {
  vi.mocked(fetchWithTimeout).mockImplementation(async (url) =>
    String(url).includes('/data/cache/')
      ? new Response(gzipSync(JSON.stringify([raw])))
      : new Response(null, { status: 204 }),
  );
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  for (const station_ids of [
    ['ZZ', 'ZZZZZ'],
    ['LHR', 'ZZZ'],
  ]) {
    const result = await runToolContract(aviationFindStations, { station_ids });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'station_not_found' } },
    });
    expect(JSON.stringify(result.content)).toContain('alias lookup covers US stations');
  }
  expect(
    vi.mocked(fetchWithTimeout).mock.calls.map(([url]) => new URL(String(url)).pathname),
  ).toEqual([
    '/api/data/stationinfo',
    '/api/data/stationinfo',
    '/data/cache/stations.cache.json.gz',
  ]);
});

it.each(['', '{}'])(
  'requires a completed exact draw before attempting alias lookup for %j',
  async (body) => {
    vi.useFakeTimers();
    vi.mocked(fetchWithTimeout).mockImplementation(async () => new Response(body));
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const pending = runToolContract(aviationFindStations, { station_ids: ['SEA'] });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ServiceUnavailable },
    });
    expect(JSON.stringify(result.content)).toMatch(/AWC .*response/);
    expect(
      vi
        .mocked(fetchWithTimeout)
        .mock.calls.every(([url]) => String(url).includes('/stationinfo?')),
    ).toBe(true);
  },
);

it('propagates caller cancellation during an alias snapshot read', async () => {
  const started = Promise.withResolvers<void>();
  vi.mocked(fetchWithTimeout).mockImplementation(async (url, _ms, _ctx, options) => {
    if (String(url).includes('/stationinfo?')) return new Response(null, { status: 204 });
    started.resolve();
    return new Promise((_resolve, reject) =>
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
        once: true,
      }),
    );
  });
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  const controller = new AbortController();
  const pending = runToolContract(
    aviationFindStations,
    { station_ids: ['SEA'] },
    { context: { signal: controller.signal } },
  );
  await started.promise;
  controller.abort();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(JSON.stringify(result.content)).toMatch(/cancel|abort/i);
});

it('bounds the alias wait independently of the shared snapshot refresh', async () => {
  const budget = new AbortController();
  const refresh = new AbortController();
  const actualTimeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
    ms === 10_000 ? budget.signal : ms === 15_000 ? refresh.signal : actualTimeout(ms),
  );
  const snapshot = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  vi.mocked(fetchWithTimeout).mockImplementation(async (url) => {
    if (String(url).includes('/stationinfo?')) return new Response(null, { status: 204 });
    started.resolve();
    return snapshot.promise;
  });
  const svc = service();
  const unchecked = vi.fn();
  const named = svc.fetchStations(
    { stationIds: ['SEA'], onAliasLookupUnavailable: unchecked },
    createMockContext(),
  );
  await started.promise;
  const state = svc.fetchStations({ state: 'WA' }, createMockContext());
  budget.abort(new DOMException('alias wait expired', 'TimeoutError'));
  expect(await named).toEqual([]);
  expect(unchecked).toHaveBeenCalledExactlyOnceWith(['SEA']);
  snapshot.resolve(new Response(gzipSync(JSON.stringify([raw]))));
  expect(await state).toMatchObject([{ id: 'KSEA' }]);
  expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
});

it('characterizes base station coordinates and elevation independently of airport records', async () => {
  vi.mocked(fetchWithTimeout).mockImplementation(
    async (url) => new Response(JSON.stringify(String(url).includes('/airport?') ? [] : [raw])),
  );
  expect(
    await service().fetchStations({ stationIds: ['KSEA'] }, createMockContext()),
  ).toMatchObject([{ lat: 47.44467, lon: -122.31442, elevation_ft: 433 }]);
});
it('keeps the registry location when the airport has no coordinates or known variation', async () => {
  vi.mocked(fetchWithTimeout)
    .mockResolvedValueOnce(Response.json([{ ...raw, id: 'NZCH', icaoId: 'NZCH', lat: 0, lon: 0 }]))
    .mockResolvedValueOnce(Response.json([{ icaoId: 'NZCH', lat: null, lon: null, magdec: '--' }]));
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  const result = await runToolContract(aviationFindStations, { station_ids: ['nzch', 'NZCH'] });
  expect(result.structuredContent).toMatchObject({
    returned: ['nzch'],
    stations: [{ lat: 0, lon: 0, magnetic_declination: { source: '--', degrees: null } }],
  });
  expect(JSON.stringify(result.content)).toContain('unknown degrees; source: --');
  expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
});
it('joins published signed variation without replacing station coordinates', async () => {
  vi.mocked(fetchWithTimeout).mockImplementation(
    async (url) =>
      new Response(
        JSON.stringify(
          String(url).includes('/airport?') ? [{ icaoId: 'KSEA', magdec: '16E', lat: 0 }] : [raw],
        ),
      ),
  );
  expect(
    await service().fetchStations({ stationIds: ['KSEA'] }, createMockContext()),
  ).toMatchObject([{ lat: 47.44467, magnetic_declination: { degrees: 16, source: '16E' } }]);
});
it('joins captured airport records in one resolved-ICAO batch and preserves nonairport stations', async () => {
  const airports = await readFile(new URL('../../fixtures/airports.json', import.meta.url), 'utf8');
  const records = ['KSEA', 'KJFK', 'EGLL'].map((id) => ({ ...raw, id, icaoId: id }));
  records.push({ ...raw, id: 'WASD2', icaoId: '' });
  vi.mocked(fetchWithTimeout).mockImplementation(
    async (url) =>
      new Response(String(url).includes('/airport?') ? airports : JSON.stringify(records)),
  );
  const stations = await service().fetchStations(
    { stationIds: ['KSEA', 'KJFK', 'EGLL', 'WASD2'] },
    createMockContext(),
  );
  expect(stations.map((row) => row.magnetic_declination)).toEqual([
    { source: '16E', degrees: 16 },
    { source: '13W', degrees: -13 },
    { source: '0', degrees: 0 },
    null,
  ]);
  expect(stations.every((row) => row.lat === 47.44467)).toBe(true);
  expect(vi.mocked(fetchWithTimeout).mock.calls).toHaveLength(2);
  expect(String(vi.mocked(fetchWithTimeout).mock.calls[1]?.[0])).toContain(
    'ids=KSEA%2CKJFK%2CEGLL',
  );
});
it.each([true, false])(
  'joins one airport record per ID with FAA first in input = %s',
  async (faaFirst) => {
    const faa = {
      icaoId: 'CYYZ',
      source: 'FAA',
      magdec: '10W',
      runways: [{ id: '15R/33L', dimension: '9088x200', surface: 'A', alignment: 147 }],
    };
    const intl = {
      icaoId: 'cyyz',
      source: 'Intl',
      magdec: '--',
      runways: [{ id: '15R/33L', dimension: '9088x200', surface: 'A', alignment: 157 }],
    };
    const ids = ['CYYZ', 'NZCH', 'K0S9', 'CYVR', 'KSEA', 'EGLL', 'CYOW'];
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(Response.json(ids.map((id) => ({ ...raw, id, icaoId: id }))))
      .mockResolvedValueOnce(
        Response.json([
          ...(faaFirst ? [faa, intl] : [intl, faa]),
          {
            icaoId: 'NZCH',
            source: 'Intl',
            magdec: '--',
            runways: [{ id: '02/20', dimension: '10787x148', surface: 'H', alignment: 16 }],
          },
          { icaoId: 'NZCH', source: 'Intl', magdec: '0', runways: [] },
          {
            icaoId: 'K0S9',
            runways: [{ id: 'H1', dimension: '65x65', surface: 'A', alignment: null }],
          },
          {
            icaoId: 'CYVR',
            runways: [{ id: '13/31', dimension: '7300x200', surface: 'A', alignment: null }],
          },
          { icaoId: 'KSEA', runways: [] },
          {
            icaoId: 'CYOW',
            source: 'Intl',
            magdec: '14W',
            runways: [{ id: '14/32', dimension: '10005x200', surface: 'A', alignment: 140 }],
          },
          {
            icaoId: 'CYOW',
            source: 'FAA',
            magdec: '-',
            runways: [{ id: '14/32', dimension: '10000x200', surface: 'A', alignment: null }],
          },
        ]),
      );
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const result = await runToolContract(aviationFindStations, { station_ids: ids });
    expect(result.structuredContent).toMatchObject({
      stations: [
        {
          magnetic_declination: { degrees: -10 },
          runways: [{ id: '15R/33L', alignment_deg: 147 }],
        },
        {
          magnetic_declination: { source: '--', degrees: null },
          runways: [{ id: '02/20', alignment_deg: 16 }],
        },
        { runways: [{ id: 'H1', length_ft: 65, width_ft: 65, alignment_deg: null }] },
        { runways: [{ id: '13/31', length_ft: 7300, width_ft: 200, alignment_deg: null }] },
        { runways: [] },
        { runways: null },
        {
          magnetic_declination: { source: '-', degrees: null },
          runways: [{ id: '14/32', length_ft: 10000, alignment_deg: null }],
        },
      ],
      returned: ids,
      partial: false,
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain('alignment 147°');
    expect(text).not.toContain('157°');
    expect(text).toContain('02/20 | 10787 × 148 ft | surface H | alignment 16°');
    expect(text).toContain('H1 | 65 × 65 ft | surface A | alignment unknown');
    expect(text).toContain('13/31 | 7300 × 200 ft | surface A | alignment unknown');
    expect(text).toContain('Runways:** none listed');
    expect(text).toContain('Runways:** unknown');
    expect(text).toContain('14/32 | 10000 × 200 ft | surface A | alignment unknown');
    expect(text).not.toContain('14W');
    expect(JSON.stringify(result.structuredContent)).not.toMatch(/heading_(true|magnetic)_deg/);
  },
);

it('keeps usable runway fields independently of missing or unparseable dimensions', async () => {
  vi.mocked(fetchWithTimeout)
    .mockResolvedValueOnce(Response.json([raw]))
    .mockResolvedValueOnce(
      Response.json([
        {
          icaoId: 'KSEA',
          magdec: '0',
          runways: [
            { id: 'H2', dimension: ' 0 X 40 ', alignment: 0, surface: 'H.080' },
            { dimension: 'x80', surface: null },
            { dimension: '120×--' },
            { dimension: '125x50x75' },
            { dimension: '9007199254740993x25' },
            { dimension: null },
            {},
          ],
        },
      ]),
    );
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  const result = await runToolContract(aviationFindStations, { station_ids: ['KSEA'] });
  expect(result.structuredContent).toMatchObject({
    stations: [
      {
        magnetic_declination: { degrees: 0 },
        runways: [
          { id: 'H2', length_ft: 0, width_ft: 40, surface: 'H.080', alignment_deg: 0 },
          { id: null, length_ft: null, width_ft: 80, surface: null, alignment_deg: null },
          { length_ft: 120, width_ft: null },
          { length_ft: null, width_ft: null },
          { length_ft: null, width_ft: 25 },
          { length_ft: null, width_ft: null },
          { length_ft: null, width_ft: null },
        ],
      },
    ],
  });
  const text = JSON.stringify(result.content);
  expect(text).toContain('H2 | 0 × 40 ft | surface H.080 | alignment 0°');
  expect(text).toContain('unknown × 80 ft | surface unknown | alignment unknown');
  expect(text).toContain('120 × unknown ft');
});

it('bounds stationinfo retries by the total base deadline before enrichment', async () => {
  vi.useFakeTimers();
  vi.mocked(fetchWithTimeout).mockImplementation(
    async (_url, _ms, _ctx, options) =>
      new Promise((_resolve, reject) =>
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
          once: true,
        }),
      ),
  );
  const settled = service()
    .fetchStations({ stationIds: ['KSEA'] }, createMockContext())
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(await settled).toMatchObject({ code: JsonRpcErrorCode.Timeout });
  expect(fetchWithTimeout).toHaveBeenCalledOnce();
});
it('matches all US registry members of every supported state, including invalid source coordinates', async () => {
  const bytes = await readFile(new URL('../../fixtures/stations.cache.json.gz', import.meta.url));
  const { gunzipSync } = await import('node:zlib');
  const rows: (typeof raw)[] = JSON.parse(gunzipSync(bytes).toString());
  vi.mocked(fetchWithTimeout).mockImplementation(async () => new Response(bytes));
  const svc = service();
  const states =
    'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(
      ' ',
    );
  for (const state of states) {
    const found = await svc.fetchStations({ state }, createMockContext());
    expect(found.map((row) => row.id).sort()).toEqual(
      rows
        .filter((row) => row.country === 'US' && row.state === state)
        .map((row) => row.id)
        .sort(),
    );
    if (state === 'AK') expect(found.find((row) => row.id === 'ICYA2')?.lat).toBe(-99.99);
  }
  expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
});
it('keeps cached station data types isolated from returned records', async () => {
  vi.mocked(fetchWithTimeout).mockImplementation(
    async () => new Response(gzipSync(JSON.stringify([raw]))),
  );
  const svc = service();
  const first = await svc.fetchStations({ state: 'WA' }, createMockContext());
  expect(first).toHaveLength(1);
  first[0]?.data_types.push('POISON');
  const next = await svc.fetchStations({ state: 'WA' }, createMockContext());
  expect(next).toMatchObject([{ data_types: ['METAR'] }]);
  expect(fetchWithTimeout).toHaveBeenCalledOnce();
});
it('refreshes after 24h and refuses malformed replacement instead of serving expired data', async () => {
  vi.useFakeTimers();
  vi.mocked(fetchWithTimeout)
    .mockResolvedValueOnce(new Response(gzipSync(JSON.stringify([raw]))))
    .mockResolvedValueOnce(new Response(gzipSync('[{}]')))
    .mockResolvedValueOnce(new Response(gzipSync(JSON.stringify([{ ...raw, id: 'KBFI' }]))));
  const svc = service();
  expect(await svc.fetchStations({ state: 'wa' }, createMockContext())).toHaveLength(1);
  vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
  await expect(svc.fetchStations({ state: 'WA' }, createMockContext())).rejects.toThrow(
    /validation/,
  );
  expect(await svc.fetchStations({ state: 'WA' }, createMockContext())).toMatchObject([
    { id: 'KBFI' },
  ]);
});
it.each([
  ['16E', 16],
  ['13W', -13],
  ['03W', -3],
  ['0', 0],
  ['mystery', null],
  ['', null],
] as const)('preserves variation %s on both surfaces', async (source, degrees) => {
  vi.mocked(fetchWithTimeout).mockImplementation(
    async (url) =>
      new Response(
        JSON.stringify(
          String(url).includes('/airport?') ? [{ icaoId: 'KSEA', magdec: source }] : [raw],
        ),
      ),
  );
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  const result = await runToolContract(aviationFindStations, { station_ids: [' ksea, KSEA '] });
  expect(result.structuredContent).toMatchObject({
    stations: [{ magnetic_declination: { source, degrees } }],
    requested: ['ksea', 'KSEA'],
    returned: ['ksea'],
    partial: false,
  });
  const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  expect(text).toContain(`source: ${source}`);
  expect(text).toContain(degrees == null ? 'unknown degrees' : `${degrees}°`);
  expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
});
it('makes no airport request for state or bbox modes or nonairport identifiers', async () => {
  vi.mocked(fetchWithTimeout).mockImplementation(async (url) =>
    String(url).includes('/data/cache/')
      ? new Response(gzipSync(JSON.stringify([raw])))
      : new Response(JSON.stringify([{ ...raw, id: 'WASD2', icaoId: null }])),
  );
  const svc = service();
  const state = await svc.fetchStations({ state: 'WA' }, createMockContext());
  const bbox = await svc.fetchStations(
    { bbox: { minLat: 0, minLon: 0, maxLat: 1, maxLon: 1 } },
    createMockContext(),
  );
  const named = await svc.fetchStations({ stationIds: ['WASD2'] }, createMockContext());
  for (const stations of [state, bbox, named]) {
    expect(stations).toMatchObject([{ magnetic_declination: null, runways: null }]);
  }
  expect(
    vi.mocked(fetchWithTimeout).mock.calls.every(([url]) => !String(url).includes('/airport?')),
  ).toBe(true);
});
it.each([204, 200])(
  'keeps missing airport data unknown without a failure notice (HTTP %i)',
  async (status) => {
    vi.mocked(fetchWithTimeout).mockImplementation(async (url) =>
      String(url).includes('/airport?')
        ? new Response(status === 204 ? null : '[]', { status })
        : new Response(JSON.stringify([raw])),
    );
    const onAirportUnavailable = vi.fn();
    const stations = await service().fetchStations(
      { stationIds: ['KSEA'], onAirportUnavailable },
      createMockContext(),
    );
    expect(stations).toMatchObject([{ magnetic_declination: null, runways: null }]);
    expect(onAirportUnavailable).not.toHaveBeenCalled();
  },
);
it('discloses failed supplementary lookup on both surfaces alongside missing identifiers', async () => {
  vi.mocked(fetchWithTimeout).mockImplementation(async (url) => {
    if (String(url).includes('/airport?')) throw serviceUnavailable('offline');
    return new Response(JSON.stringify([raw]));
  });
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  const result = await runToolContract(aviationFindStations, { station_ids: ['KSEA', 'ZZZZ'] });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({
    stations: [{ magnetic_declination: null }],
    missing: ['ZZZZ'],
    partial: true,
    notice: expect.stringContaining('supplementary'),
  });
  const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  expect(text).toContain('supplementary');
  expect(text).toContain('magnetic variation and runways');
  expect(result.structuredContent).toMatchObject({
    stations: [{ runways: null }],
    notice: expect.stringContaining('magnetic variation and runways'),
  });
  expect(text).toContain('ZZZZ');
});
it.each(['rate-limit', 'node-body', 'bun-body'] as const)(
  'preserves station results and both-surface guidance after %s transport failure',
  async (failure) => {
    const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
      '@cyanheads/mcp-ts-core/utils',
    );
    vi.mocked(fetchWithTimeout).mockImplementation(actual.fetchWithTimeout);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/data/stationinfo') return new Response(JSON.stringify([raw]));
      if (url.pathname !== '/api/data/airport') throw new Error('Unexpected upstream request');
      if (failure === 'rate-limit') return new Response('rate limited', { status: 429 });
      const error =
        failure === 'node-body'
          ? new TypeError('terminated', {
              cause: Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }),
            })
          : Object.assign(new TypeError('socket closed'), { code: 'ECONNRESET' });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(error);
          },
        }),
      );
    });
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const result = await runToolContract(aviationFindStations, { station_ids: ['KSEA'] });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      stations: [{ name: 'Seattle', magnetic_declination: null }],
      notice: expect.stringContaining('supplementary'),
    });
    expect(
      result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
    ).toContain('supplementary');
  },
);
it('propagates programmer errors from airport enrichment', async () => {
  const bug = new TypeError('programmer error');
  vi.mocked(fetchWithTimeout).mockImplementation(async (url) => {
    if (String(url).includes('/airport?')) throw bug;
    return new Response(JSON.stringify([raw]));
  });
  await expect(service().fetchStations({ stationIds: ['KSEA'] }, createMockContext())).rejects.toBe(
    bug,
  );
});
it('bounds a hanging supplementary request to a three-second signal', async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const started = Promise.withResolvers<void>();
  vi.mocked(fetchWithTimeout).mockImplementation(async (url, _ms, _ctx, options) => {
    if (!String(url).includes('/airport?')) return new Response(JSON.stringify([raw]));
    started.resolve();
    return new Promise((_resolve, reject) =>
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
        once: true,
      }),
    );
  });
  const unavailable = vi.fn();
  const pending = service().fetchStations(
    { stationIds: ['KSEA'], onAirportUnavailable: unavailable },
    createMockContext(),
  );
  await started.promise;
  expect(AbortSignal.timeout).toHaveBeenCalledWith(3000);
  deadline.abort(new DOMException('deadline', 'TimeoutError'));
  expect(await pending).toMatchObject([{ id: 'KSEA', magnetic_declination: null }]);
  expect(unavailable).toHaveBeenCalledOnce();
});
it('propagates caller cancellation during supplementary fetch through both surfaces', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  vi.mocked(fetchWithTimeout).mockImplementation(async (url, _ms, _ctx, options) => {
    if (!String(url).includes('/airport?')) return new Response(JSON.stringify([raw]));
    started.resolve();
    return new Promise((_resolve, reject) =>
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
        once: true,
      }),
    );
  });
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  const pending = runToolContract(
    aviationFindStations,
    { station_ids: ['KSEA'] },
    { context: { signal: controller.signal } },
  );
  await started.promise;
  controller.abort();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
  ).toMatch(/cancel|abort/i);
});
it('shares a refresh while cancellation of one waiter leaves the other alive', async () => {
  const response = Promise.withResolvers<Response>();
  let refreshSignal: AbortSignal | undefined;
  vi.mocked(fetchWithTimeout).mockImplementation(async (_url, _ms, _ctx, options) => {
    refreshSignal = options?.signal;
    return response.promise;
  });
  const svc = service();
  const controller = new AbortController();
  const first = svc.fetchStations(
    { state: 'WA' },
    createMockContext({ signal: controller.signal }),
  );
  const second = svc.fetchStations({ state: 'WA' }, createMockContext());
  controller.abort();
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  expect(refreshSignal?.aborted).toBe(false);
  response.resolve(new Response(gzipSync(JSON.stringify([raw]))));
  expect(await second).toHaveLength(1);
  expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
});
it('cancels an abandoned refresh and prevents its late completion replacing the next refresh', async () => {
  const old = Promise.withResolvers<Response>();
  vi.mocked(fetchWithTimeout)
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(new Response(gzipSync(JSON.stringify([{ ...raw, id: 'KBFI' }]))));
  const svc = service();
  const controller = new AbortController();
  const first = svc.fetchStations(
    { state: 'WA' },
    createMockContext({ signal: controller.signal }),
  );
  controller.abort();
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  expect(vi.mocked(fetchWithTimeout).mock.calls[0]?.[3]?.signal?.aborted).toBe(true);
  expect(await svc.fetchStations({ state: 'WA' }, createMockContext())).toMatchObject([
    { id: 'KBFI' },
  ]);
  old.resolve(new Response(gzipSync(JSON.stringify([raw]))));
  expect(await svc.fetchStations({ state: 'WA' }, createMockContext())).toMatchObject([
    { id: 'KBFI' },
  ]);
});
it('reports a rejected snapshot as unavailable on both surfaces, never invalid_state or station_not_found', async () => {
  vi.mocked(fetchWithTimeout).mockRejectedValue(
    new McpError(JsonRpcErrorCode.InvalidParams, 'upstream refused'),
  );
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  const result = await runToolContract(aviationFindStations, { state: 'WA' });
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.ServiceUnavailable },
  });
  const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  expect(text).toContain('bbox or station_ids');
});
it('bounds a hanging snapshot fetch and shares the failed refresh among waiters', async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  vi.mocked(fetchWithTimeout).mockImplementation(
    async (_url, _ms, _ctx, options) =>
      new Promise((_resolve, reject) =>
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
          once: true,
        }),
      ),
  );
  const svc = service();
  const first = svc.fetchStations({ state: 'WA' }, createMockContext());
  const second = svc.fetchStations({ state: 'AK' }, createMockContext());
  expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  expect(AbortSignal.timeout).toHaveBeenCalledWith(15_000);
  deadline.abort(new DOMException('deadline', 'TimeoutError'));
  for (const pending of [first, second])
    await expect(pending).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
});
it.each(['node', 'bun'] as const)(
  'classifies a %s snapshot body interruption as unavailable',
  async (runtime) => {
    const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
      '@cyanheads/mcp-ts-core/utils',
    );
    vi.mocked(fetchWithTimeout).mockImplementation(actual.fetchWithTimeout);
    const error =
      runtime === 'node'
        ? new TypeError('terminated', {
            cause: Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }),
          })
        : Object.assign(new TypeError('socket closed'), { code: 'ECONNRESET' });
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(error);
            },
          }),
        ),
    );
    initAviationWeatherService({} as AppConfig, {} as StorageService);
    const result = await runToolContract(aviationFindStations, { state: 'WA' });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ServiceUnavailable },
    });
  },
);
it('does not accept a corrupt gzip or duplicate registry identities as a snapshot', async () => {
  vi.mocked(fetchWithTimeout)
    .mockResolvedValueOnce(new Response('invalid gzip'))
    .mockResolvedValueOnce(new Response(gzipSync(JSON.stringify([raw, raw]))));
  const svc = service();
  await expect(svc.fetchStations({ state: 'WA' }, createMockContext())).rejects.toMatchObject({
    code: JsonRpcErrorCode.ServiceUnavailable,
  });
  await expect(svc.fetchStations({ state: 'WA' }, createMockContext())).rejects.toMatchObject({
    code: JsonRpcErrorCode.ServiceUnavailable,
  });
});
