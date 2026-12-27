/**
 * @fileoverview Area forecast selection, bulletin fidelity and recovery at the HTTP boundary.
 * @module tests/tools/aviation-get-area-forecast.tool.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aviationGetAreaForecast } from '@/mcp-server/tools/definitions/aviation-get-area-forecast.tool.js';
import { aviationGetTaf } from '@/mcp-server/tools/definitions/aviation-get-taf.tool.js';
import { initAviationWeatherService } from '@/services/aviation-weather/aviation-weather-service.js';

const http = vi.fn<typeof fetch>();
const empty = () => new Response(null, { status: 204 });
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-01T00:15:00Z') });
  vi.stubGlobal('fetch', http.mockReset());
  initAviationWeatherService({} as AppConfig, {} as StorageService);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('leaves a station without a terminal forecast unresolved by TAF', async () => {
  http.mockResolvedValueOnce(empty());
  const result = await runToolContract(aviationGetTaf, { station_ids: ['k00u'] });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'no_taf_available' } },
  });
  expect(JSON.stringify(result.content)).toContain('K00U');
});

const call = (args: Record<string, unknown>) => runToolContract(aviationGetAreaForecast, args);
const textOf = (result: Awaited<ReturnType<typeof call>>) =>
  result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
const station = (id: string) => Response.json([{ id, lat: 45.74529, lon: -107.66064 }]);
const point = (cwa: string, gridId: string | null = null) =>
  Response.json({ properties: { cwa, gridId } });
const bulletin = '(EXTRACTED FROM FXUS65 KBYZ 312350 CCA)\r\n\r\n  **wind**   \n\n';

it('retains the requested station and exact aviation extract across a year boundary', async () => {
  http
    .mockResolvedValueOnce(station('K00U'))
    .mockResolvedValueOnce(point('BYZ'))
    .mockResolvedValueOnce(new Response(bulletin));
  const result = await call({ stationId: ' k00u ', office: '' });
  expect(result.structuredContent).toEqual({
    product: 'aviation_discussion',
    station_id: 'K00U',
    office: 'KBYZ',
    issue_time: '2026-12-31T23:50:00.000Z',
    text: bulletin,
  });
  for (const value of ['aviation_discussion', 'K00U', 'KBYZ', '2026-12-31T23:50:00.000Z', bulletin])
    expect(textOf(result)).toContain(value);
  expect(http.mock.calls.map(([url]) => String(url))).toEqual([
    'https://aviationweather.gov/api/data/stationinfo?ids=K00U&format=json',
    'https://api.weather.gov/points/45.7453,-107.6606',
    'https://aviationweather.gov/api/data/fcstdisc?type=afd&cwa=KBYZ',
  ]);
});

function expectFailure(result: Awaited<ReturnType<typeof call>>, reason: string, hint: string) {
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.stringContaining(hint) } } },
  });
  expect(textOf(result)).toContain(reason);
  expect(textOf(result)).toContain(hint);
}
it.each([
  [{}, 'missing_location', 'station_id'],
  [{ office: 'KBYZ', station_id: 'K00U' }, 'conflicting_location', 'station_id'],
  [{ office: 'PAFC', region: 'aknorth' }, 'conflicting_location', 'station_id'],
  [{ icao: 'PAAC', alaskaRegion: 'aknorth' }, 'conflicting_location', 'station_id'],
  [{ office: 'KZZZ' }, 'unknown_office', 'KBYZ'],
  [{ office: 'KAFC' }, 'unknown_office', 'KBYZ'],
  [{ office: 'PGUM', cwa: 'KBYZ' }, 'invalid_arguments', 'office'],
  [{ office: 'K0BC' }, 'invalid_arguments', 'four-letter'],
  [{ station_id: 'ßABC' }, 'invalid_arguments', 'aviation_find_stations'],
  [{ alaska_region: 'bogus' }, 'invalid_arguments', 'aknorth'],
] as const)('rejects %j before any upstream call', async (args, reason, hint) => {
  expectFailure(await call(args), reason, hint);
  expect(http).not.toHaveBeenCalled();
});

it.each([
  ['PANC', 'AFC', 'PAFC', 'AER'],
  ['PAAC', 'AFG', 'PAFG', 'AFG'],
  ['PAJN', 'AJK', 'PAJK', 'AJK'],
  ['PHNL', 'HFO', 'PHFO', 'HFO'],
  ['TJSJ', 'SJU', 'TJSJ', 'SJU'],
  ['PGUM', 'GUM', 'PGUM', 'GUM'],
  ['NSTU', 'PPG', 'NSTU', null],
] as const)('resolves %s via %s to %s independently of gridId', async (id, cwa, office, grid) => {
  const raw = `(EXTRACTED FROM FXAK67 ${office} 010005)\nNo local date\n\u0003\n`;
  http
    .mockResolvedValueOnce(station(id))
    .mockResolvedValueOnce(point(cwa, grid))
    .mockResolvedValueOnce(new Response(raw));
  const result = await call({ icao: id });
  expect(result.structuredContent).toMatchObject({
    station_id: id,
    office,
    text: raw,
    issue_time: '2027-01-01T00:05:00.000Z',
  });
  expect(textOf(result)).toContain(office);
  expect(textOf(result)).toContain(raw);
  expect(String(http.mock.calls[2]?.[0])).toContain(`?type=afd&cwa=${office}`);
});

const regions = [
  'aknorth',
  'akcentral',
  'akaleutian',
  'aksouth',
  'aksouthwest',
  'aksoutheast',
  'akpanhandle',
];
it.each(regions)(
  'preserves %s and uses WMO rather than FA time across leap day',
  async (region) => {
    vi.setSystemTime(new Date('2028-03-01T01:00:00Z'));
    const raw = '\n000\nFAAK59 PAWU 292314\nFA9W  \nFAIC FA 292315\n~~~\n**AK**\n';
    http.mockResolvedValueOnce(new Response(raw));
    const result = await call({ region: region.toUpperCase(), station_id: '' });
    expect(result.structuredContent).toEqual({
      alaska_region: region,
      product: 'alaska_area_forecast',
      text: raw,
      issue_time: '2028-02-29T23:14:00.000Z',
    });
    for (const token of ['alaska_area_forecast', region, '2028-02-29T23:14:00.000Z', '~~~~\n', raw])
      expect(textOf(result)).toContain(token);
    expect(String(http.mock.calls[0]?.[0])).toContain(`/areafcst?region=${region}`);
  },
);

it.each(['000000', '312460', '312360', '010016', '311814', '301200', '01000', '0100000'])(
  'leaves uncertain heading %s undated',
  async (stamp) => {
    const raw = `(EXTRACTED FROM FXAK67 PAJK ${stamp})\nPAJK 010000\n`;
    http.mockResolvedValueOnce(new Response(raw));
    const result = await call({ cwa: 'pajk' });
    expect(result.structuredContent).toMatchObject({ office: 'PAJK', issue_time: null, text: raw });
    expect(textOf(result)).toContain('issue_time unknown');
    expect(textOf(result)).toContain(raw);
  },
);

it('keeps a discussion without a WMO header', async () => {
  http.mockResolvedValueOnce(new Response('National Weather Service Juneau AK\nWind.'));
  const result = await call({ office: 'PAJK' });
  expect(result.structuredContent).toMatchObject({ issue_time: null });
  expect(textOf(result)).toContain('Wind.');
});

it('distinguishes unresolved positions, unsupported points and unrecognized warning areas', async () => {
  http.mockResolvedValueOnce(empty());
  expectFailure(
    await call({ station_id: 'ZZZZ' }),
    'station_position_unknown',
    'aviation_find_stations',
  );
  for (const response of [
    Response.json(
      { type: 'https://api.weather.gov/problems/InvalidPoint', status: 404 },
      { status: 404 },
    ),
    point('ZZZ'),
  ]) {
    http.mockResolvedValueOnce(station('EGLL')).mockResolvedValueOnce(response);
    expectFailure(await call({ station_id: 'EGLL' }), 'unsupported_point', 'aviation_get_taf');
  }
  expect(http).toHaveBeenCalledTimes(5);
});

it.each([{ office: 'PAFC' }, { office: 'PAJK' }, { station_id: 'PAAC' }])(
  'offers every Alaska region for a 204 on %j',
  async (args) => {
    if ('station_id' in args)
      http.mockResolvedValueOnce(station('PAAC')).mockResolvedValueOnce(point('AFG'));
    http.mockResolvedValueOnce(empty());
    const result = await call(args);
    expectFailure(result, 'no_area_forecast', regions.join(', '));
    expect(textOf(result)).toContain('office' in args ? String(args.office) : 'PAFG');
    if ('station_id' in args) {
      expect(textOf(result)).toContain('PAAC');
      expect(result.structuredContent).toMatchObject({
        error: { message: expect.stringContaining('PAAC') },
      });
    }
    expect(textOf(result)).toContain('six-hour');
  },
);
it.each([{ office: 'PGUM' }, { alaska_region: 'aknorth' }])(
  'does not redirect unrelated misses to Alaska on %j',
  async (args) => {
    http.mockResolvedValueOnce(empty());
    const result = await call(args);
    expectFailure(result, 'no_area_forecast', 'Retry later');
    expect(textOf(result)).not.toContain('akpanhandle');
  },
);

it.each(['', '  ', '<html>Outage', '{"error":"bad request"}', '[]'])(
  'distinguishes malformed HTTP 200 %j from no bulletin',
  async (body) => {
    http.mockResolvedValueOnce(new Response(body));
    const result = await call({ office: 'KBYZ' });
    expect(result.structuredContent).toMatchObject({ error: { code: -32000 } });
    expect(textOf(result)).toContain('unreadable');
    expect(http).toHaveBeenCalledOnce();
  },
);

it.each([Response.json({ properties: { gridId: 'AER' } }), new Response('not JSON')])(
  'treats unreadable points as a service failure',
  async (response) => {
    http.mockResolvedValueOnce(station('PANC')).mockResolvedValueOnce(response);
    const result = await call({ station_id: 'PANC' });
    expect(result.structuredContent).toMatchObject({ error: { code: -32000 } });
    expect(textOf(result)).toContain('NWS points');
    expect(http).toHaveBeenCalledTimes(2);
  },
);

it('retries only the failed leg and keeps the exact response', async () => {
  http
    .mockResolvedValueOnce(station('K00U'))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(point('BYZ'))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response(bulletin));
  const pending = call({ station_id: 'K00U' });
  await vi.runAllTimersAsync();
  expect((await pending).structuredContent).toMatchObject({ text: bulletin });
  expect(http).toHaveBeenCalledTimes(5);
});

it('cancels an in-flight point lookup without issuing a bulletin request', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  http.mockResolvedValueOnce(station('K00U')).mockImplementationOnce(
    (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) throw new Error('missing signal');
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        started.resolve();
      }),
  );
  const pending = runToolContract(
    aviationGetAreaForecast,
    { station_id: 'K00U' },
    { context: { signal: controller.signal } },
  );
  await started.promise;
  controller.abort();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
  expect(textOf(result)).toContain('was aborted.');
  expect(http).toHaveBeenCalledTimes(2);
});

it('keeps the same deadline across station resolution, points, bulletin and backoff', async () => {
  http
    .mockResolvedValueOnce(station('K00U'))
    .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '25' } }))
    .mockResolvedValueOnce(point('BYZ'))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '21' } }));
  const pending = call({ station_id: 'K00U' });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({
    error: { code: -32003, data: { retryAfter: 21 } },
  });
  expect(http).toHaveBeenCalledTimes(4);
});
it('keeps an AWC outage distinct from HTTP 204 after exhausting retries', async () => {
  http.mockImplementation(async () => new Response(null, { status: 503 }));
  const pending = call({ office: 'KBYZ' });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({ error: { code: -32000 } });
  expect(textOf(result)).not.toContain('no_area_forecast');
  expect(http).toHaveBeenCalledTimes(4);
});
