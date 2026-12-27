/** @fileoverview HTTP failures on supplemental AWC requests. @module tests/services/aviation-weather/optional-reads */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aviationFindStations } from '@/mcp-server/tools/definitions/aviation-find-stations.tool.js';
import { aviationGetPireps } from '@/mcp-server/tools/definitions/aviation-get-pireps.tool.js';
import { initAviationWeatherService } from '@/services/aviation-weather/aviation-weather-service.js';

const station = { id: 'KDEN', icaoId: 'KDEN', site: 'Denver', lat: 39.8466, lon: -104.6562 };
beforeEach(() => {
  initAviationWeatherService({} as AppConfig, {} as StorageService);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([400, 401, 403, 404, 405, 409, 422, 423, 424])(
  'retains the station when the airport lookup returns HTTP %i',
  async (status) => {
    const paths: string[] = [];
    vi.stubGlobal('fetch', async (url: URL | string) => {
      const path = new URL(url).pathname;
      paths.push(path);
      return path === '/api/data/stationinfo'
        ? Response.json([station])
        : new Response(null, { status });
    });
    const result = await runToolContract(aviationFindStations, { station_ids: ['KDEN'] });
    expect(paths).toEqual(['/api/data/stationinfo', '/api/data/airport']);
    expect(result.structuredContent).toMatchObject({
      stations: [{ icao_id: 'KDEN', runways: null, magnetic_declination: null }],
      notice: expect.stringContaining('Airport magnetic variation and runways are unavailable'),
    });
    expect(JSON.stringify(result.content)).toContain(
      'Airport magnetic variation and runways are unavailable',
    );
  },
);

it('retains an exact match when the alias registry refuses the request', async () => {
  const paths: string[] = [];
  vi.stubGlobal('fetch', async (url: URL | string) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === '/api/data/stationinfo') return Response.json([station]);
    return new Response(null, { status: path === '/api/data/airport' ? 204 : 422 });
  });
  const result = await runToolContract(aviationFindStations, { station_ids: ['KDEN', 'SEA'] });
  expect(paths).toEqual([
    '/api/data/stationinfo',
    '/data/cache/stations.cache.json.gz',
    '/api/data/airport',
  ]);
  expect(result.structuredContent).toMatchObject({
    stations: [{ icao_id: 'KDEN' }],
    unchecked_aliases: ['SEA'],
  });
  expect(JSON.stringify(result.content)).toContain('SEA');
});

it('falls back to the unverified radius when the position request is refused', async () => {
  const paths: string[] = [];
  vi.stubGlobal('fetch', async (url: URL | string) => {
    const path = new URL(url).pathname;
    paths.push(path);
    return new Response(null, { status: path === '/api/data/stationinfo' ? 422 : 204 });
  });
  const result = await runToolContract(aviationGetPireps, { station_id: 'KDEN' });
  expect(paths).toEqual(['/api/data/stationinfo', '/api/data/pirep']);
  expect(result.structuredContent).toMatchObject({
    error: {
      data: { reason: 'no_pireps_found' },
      message: expect.stringContaining('radius is unverified'),
    },
  });
  expect(JSON.stringify(result.content)).toContain('radius is unverified');
});

it('still rejects a refused primary station request', async () => {
  const request = vi.fn(async () => new Response(null, { status: 422 }));
  vi.stubGlobal('fetch', request);
  const result = await runToolContract(aviationFindStations, { station_ids: ['KDEN'] });
  expect(request).toHaveBeenCalledOnce();
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ error: { data: { status: 422 } } });
});
