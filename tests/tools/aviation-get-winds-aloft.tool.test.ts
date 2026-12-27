/**
 * @fileoverview Forecast route, model cycle and failure contracts at the fetch boundary.
 * @module tests/tools/aviation-get-winds-aloft.tool
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aviationGetWindsAloft as tool } from '@/mcp-server/tools/definitions/aviation-get-winds-aloft.tool.js';
import { initAviationWeatherService } from '@/services/aviation-weather/aviation-weather-service.js';
import { fetchWinds } from '@/services/aviation-weather/gfs-winds.js';
import { gfsFixture } from '../fixtures/gfs.js';

const points = [
  { lat: 0.002, lon: -0.249 },
  { lat: 0, lon: 0.01 },
  { lat: 0.1, lon: 0.301 },
];
const base = { points, altitudes_ft: [1000] };
const request = vi.fn<(url: URL | string, options: RequestInit) => Promise<Response>>();
let clock = 0;
beforeEach(() => {
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-27T17:15:00Z'));
  clock += 20000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.stubGlobal('fetch', request.mockReset());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('aviation_get_winds_aloft', () => {
  it.each([
    [{ altitudes_ft: [1000] }, 'location_selector', 'points or station_ids'],
    [{ ...base, station_ids: ['KSEA'] }, 'location_selector', 'points or station_ids'],
    [
      { ...base, valid_at: '2026-12-27T16:59:59Z' },
      'outside_forecast_window',
      '2026-12-27T17:00:00.000Z',
    ],
    [
      { ...base, valid_at: '2027-01-01T17:15:00.001Z' },
      'outside_forecast_window',
      '2027-01-01T17:15:00.000Z',
    ],
  ] as const)('rejects %j before I/O', async (input, reason, hint) => {
    const result = await runToolContract(tool, tool.input.parse(input));
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason, recovery: { hint: expect.any(String) } } },
    });
    expect(JSON.stringify(result.content)).toContain(hint);
    expect(request).not.toHaveBeenCalled();
  });
  it.each([
    { ...base, points: [] },
    { ...base, altitudes_ft: [] },
    { ...base, points: [{ lat: 0, lon: 0, alt: 1 }] },
    { ...base, points: [{ lat: 91, lon: 1 }] },
    { ...base, points: [{ lat: 0, lon: -181 }] },
    { ...base, altitudes_ft: [999] },
    { ...base, altitudes_ft: [53001] },
    { ...base, valid_at: '2026-02-30T17:15Z' },
    { station_ids: ['SEA'], altitudes_ft: [1000] },
    { station_ids: ['kßa'], altitudes_ft: [1000] },
  ])('validates the full input %j', (input) =>
    expect(tool.input.safeParse(input).success).toBe(false),
  );

  it('keeps every requested point and deferred value while caching only model columns', async () => {
    request.mockResolvedValueOnce(new Response(gfsFixture()));
    const submitted = [...points, ...Array(7).fill(points[0]), { lat: 90, lon: 180 }];
    const result = await runToolContract(tool, {
      points: submitted,
      altitudes_ft: [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 18000, 53000, 1700],
      valid_at: '',
    });
    expect(result.structuredContent).toMatchObject({
      partial: true,
      run_at: '2026-12-27T12:00:00.000Z',
      valid_at: '2026-12-27T17:00:00.000Z',
      previous_cycle: false,
      unprocessed_points: [{ lat: 90, lon: 180 }],
      unprocessed_altitudes_ft: [1700],
      notice: expect.stringContaining('official preflight briefing'),
    });
    const parsed = tool.output.parse(result.structuredContent);
    expect(parsed.locations).toHaveLength(10);
    expect(parsed.locations[0]?.forecasts).toHaveLength(10);
    expect(parsed.locations[1]).toMatchObject({
      sampled: { lat: 0, lon: 0 },
      requested: points[1],
      status: 'sampled',
    });
    expect(parsed.locations[1]?.forecasts[0]).toEqual({
      altitude_ft: 1000,
      speed_kt: 6.2,
      temp_c: 6.9,
      direction_true_deg: 270,
    });
    expect(parsed.locations[0]?.forecasts).toEqual(parsed.locations[9]?.forecasts);
    expect(result.content[0]).toMatchObject({ type: 'text', text: JSON.stringify(parsed) });
    expect(JSON.stringify(result.content)).toContain('official preflight briefing');
    const other = await runToolContract(tool, {
      points: [{ lat: 0.001, lon: -0.1 }],
      altitudes_ft: [5000],
    });
    expect(other.structuredContent).toMatchObject({
      partial: false,
      locations: [
        {
          station_id: null,
          requested: { lat: 0.001, lon: -0.1 },
          sampled: { lat: 0, lon: 0 },
          forecasts: [{ altitude_ft: 5000, speed_kt: 6.2 }],
        },
      ],
    });
    expect(request).toHaveBeenCalledTimes(1);
    const url = new URL(String(request.mock.calls[0]?.[0]));
    expect(url.searchParams.get('leftlon')).toBe('-0.26');
    expect(url.searchParams.get('rightlon')).toBe('0.26');
    expect(url.searchParams.get('lev_surface')).toBe('on');
    request.mockResolvedValueOnce(Response.json([{ id: 'K0S9', lat: 0.04, lon: 0.11 }]));
    const stations = await runToolContract(tool, {
      station_ids: ['k0s9', ...Array(9).fill('ZZZZ'), 'KSEA'],
      altitudes_ft: [3000],
    });
    const output = tool.output.parse(stations.structuredContent);
    expect(output.locations[0]).toMatchObject({
      station_id: 'K0S9',
      status: 'sampled',
      requested: { lat: 0.04, lon: 0.11 },
    });
    expect(output.locations[1]).toMatchObject({
      station_id: 'ZZZZ',
      status: 'unresolved',
      requested: null,
      sampled: null,
      forecasts: [],
    });
    expect(output.unprocessed_station_ids).toEqual(['KSEA']);
    expect(stations.content[0]).toMatchObject({ text: JSON.stringify(output) });
    expect(request).toHaveBeenCalledTimes(2);
    expect(String(request.mock.calls[1]?.[0])).not.toContain('KSEA');
    clock += 10000;
    request.mockResolvedValueOnce(new Response(gfsFixture(12, 6)));
    expect(
      (await runToolContract(tool, { ...base, valid_at: '2026-12-27T17:30Z' })).structuredContent,
    ).toMatchObject({ valid_at: '2026-12-27T18:00:00.000Z' });
    expect(request).toHaveBeenCalledTimes(3);
    clock += 10000;
    vi.setSystemTime(new Date('2026-12-27T23:15Z'));
    request.mockResolvedValueOnce(new Response(gfsFixture(18, 5)));
    expect((await runToolContract(tool, base)).structuredContent).toMatchObject({
      run_at: '2026-12-27T18:00:00.000Z',
    });
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('marks a missing above-ground bracket as partial without dropping the higher flight level', async () => {
    const bytes = gfsFixture(12, 7);
    // Surface HGT precedes surface TMP. Keep the 1000 hPa isobar underground.
    bytes.writeFloatBE(250, bytes.length - 358 + 154);
    request.mockResolvedValueOnce(new Response(bytes));
    const result = await runToolContract(tool, {
      points,
      altitudes_ft: [1000, 18000],
      valid_at: '2026-12-27T19:00Z',
    });
    const output = tool.output.parse(result.structuredContent);
    expect(output.partial).toBe(true);
    expect(output.locations[1]?.forecasts).toEqual([
      { altitude_ft: 1000, direction_true_deg: null, speed_kt: null, temp_c: null },
      { altitude_ft: 18000, direction_true_deg: 270, speed_kt: 6.2, temp_c: 6.9 },
    ]);
    expect(result.content[0]).toMatchObject({ text: JSON.stringify(output) });
    for (const surface of [result.content, result.structuredContent])
      expect(JSON.stringify(surface)).toContain('no usable above-ground bracket');
  });

  it('retains successful grids after a later NOAA failure and names the unsampled point', async () => {
    request
      .mockImplementationOnce(async () => {
        clock += 10000;
        return new Response(gfsFixture(12, 9));
      })
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const result = await runToolContract(tool, {
      points: [...points, { lat: 90, lon: 180 }],
      altitudes_ft: [1000],
      valid_at: '2026-12-27T21:00Z',
    });
    const output = tool.output.parse(result.structuredContent);
    expect(output.partial).toBe(true);
    expect(output.locations[0]?.status).toBe('sampled');
    expect(output.locations[3]).toMatchObject({
      requested: { lat: 90, lon: 180 },
      sampled: null,
      status: 'unavailable',
      forecasts: [],
    });
    expect(result.content[0]).toMatchObject({ text: JSON.stringify(output) });
    expect(JSON.stringify(result.content)).toContain('Retry affected locations');
  });

  it('does not draw any grid when every station position is unknown', async () => {
    request.mockResolvedValueOnce(Response.json([]));
    const result = await runToolContract(tool, { station_ids: ['ZZZZ'], altitudes_ft: [53000] });
    expect(result.structuredContent).toMatchObject({
      partial: true,
      run_at: null,
      valid_at: null,
      locations: [{ status: 'unresolved', forecasts: [] }],
    });
    expect(JSON.stringify(result.content)).toContain('unresolved');
    expect(request).toHaveBeenCalledOnce();
  });

  it('recomputes the nearest step on the previous cycle after the explicit future-data 403', async () => {
    request
      .mockImplementationOnce(async () => {
        clock += 10000;
        return new Response('<title>Request for Future Data</title>', { status: 403 });
      })
      .mockResolvedValueOnce(new Response(gfsFixture(6, 126)));
    const result = await runToolContract(tool, { ...base, valid_at: '2027-01-01T11:00:00.000Z' });
    expect(result.structuredContent).toMatchObject({
      previous_cycle: true,
      run_at: '2026-12-27T06:00:00.000Z',
      valid_at: '2027-01-01T12:00:00.000Z',
    });
    expect(request.mock.calls.map(([url]) => new URL(url).searchParams.get('file'))).toEqual([
      'gfs.t12z.pgrb2.0p25.f119',
      'gfs.t06z.pgrb2.0p25.f126',
    ]);
    expect(JSON.stringify(result.content)).toContain('2027-01-01T12:00:00.000Z');
  });
  it('distinguishes policy denial from an unpublished forecast', async () => {
    request.mockResolvedValueOnce(new Response('Forbidden', { status: 403 }));
    const result = await runToolContract(tool, { ...base, valid_at: '2027-01-01T17:15Z' });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('403');
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0]?.[0])).toContain('f126');
  });
  it.each(['invalid_gfs_grid', 'gfs_unpublished'])(
    'surfaces %s with recovery on both outputs',
    async (reason) => {
      request.mockImplementation(async () => {
        clock += 10000;
        return reason === 'invalid_gfs_grid'
          ? new Response(gfsFixture())
          : new Response(null, { status: 404 });
      });
      const result = await runToolContract(tool, { ...base, valid_at: '2026-12-27T20:00Z' });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason, recovery: { hint: expect.any(String) } } },
      });
      const text = JSON.stringify(result.content);
      expect(text).toContain(reason);
      expect(text).toContain(reason === 'invalid_gfs_grid' ? 'Retry later' : 'Wait for NOAA');
      expect(request).toHaveBeenCalledTimes(reason === 'invalid_gfs_grid' ? 1 : 2);
    },
  );

  it('preserves previous samples on deadline and propagates caller cancellation', async () => {
    const budget = new AbortController();
    const caller = new AbortController();
    const now = Date.UTC(2026, 11, 27, 16);
    const nodes = [
      { lat: 0, lon: -0.25 },
      { lat: 0, lon: 0.25 },
      { lat: 90, lon: 180 },
    ];
    request.mockImplementationOnce(async () => {
      budget.abort();
      return new Response(gfsFixture(12, 4));
    });
    const result = await fetchWinds(nodes, now, now, budget.signal, caller.signal);
    expect(result.failure).toBe('deadline');
    expect(result.profileAt({ lat: 0, lon: 0.25 })?.surfaceM).toBe(20);
    expect(result.profileAt({ lat: 90, lon: 180 })).toBeUndefined();
    const promise = tool.handler(
      tool.input.parse({ ...base, valid_at: '2026-12-27T22:00Z' }),
      createMockContext({ signal: caller.signal, errors: tool.errors }),
    );
    caller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(request).toHaveBeenCalledOnce();
  });
});
