/** @fileoverview Station identifier expansion regressions. @module tests/tools/station-expansion */
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect, it, vi } from 'vitest';
import { aviationFindStations } from '@/mcp-server/tools/definitions/aviation-find-stations.tool.js';
import type { NormalizedStation } from '@/services/aviation-weather/types.js';

const { fetchStations, add } = vi.hoisted(() => ({ fetchStations: vi.fn(), add: vi.fn() }));
vi.mock('@cyanheads/mcp-ts-core/utils', async (importActual) => {
  const actual = await importActual<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return {
    ...actual,
    createCounter: (name: string, description: string) =>
      name === 'aviation_weather.station_batch.clamped'
        ? { add }
        : actual.createCounter(name, description),
  };
});
vi.mock('@/services/aviation-weather/aviation-weather-service.js', () => ({
  getAviationWeatherService: () => ({ fetchStations }),
}));
const station: NormalizedStation = {
  id: 'KSEA',
  icao_id: 'KSEA',
  iata_id: 'SEA',
  faa_id: 'SEA',
  name: 'Seattle',
  lat: 47,
  lon: -122,
  elevation_ft: 0,
  state: 'WA',
  country: 'US',
  data_types: [],
  runways: null,
};
it('logs and counts one clamp only for distinct deferrals', async () => {
  const ctx = createMockContext({ errors: aviationFindStations.errors });
  const log = vi.spyOn(ctx.log, 'notice');
  add.mockClear();
  fetchStations.mockResolvedValue([station]);
  const ids = ['KSEA', ...Array.from({ length: 19 }, (_, i) => `site${i}`)];
  for (const tail of [[], ['ksea'], ['A', 'B', 'A']]) {
    await aviationFindStations.handler(
      aviationFindStations.input.parse({ station_ids: [...ids, ...tail] }),
      ctx,
    );
  }
  expect(log).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledWith('Station batch clamped', {
    tool: 'aviation_find_stations',
    requestedDistinct: 22,
    capacity: 20,
  });
  expect(add).toHaveBeenCalledOnce();
  expect(add).toHaveBeenCalledWith(1, { tool: 'aviation_find_stations' });
});
it('characterizes first-spelling reconciliation with duplicate identifiers', async () => {
  fetchStations.mockResolvedValue([station]);
  const ctx = createMockContext({ errors: aviationFindStations.errors });
  await aviationFindStations.handler(
    aviationFindStations.input.parse({ station_ids: ['ksea', 'KSEA'] }),
    ctx,
  );
  expect(getEnrichment(ctx)).toMatchObject({
    requested: ['ksea', 'KSEA'],
    returned: ['ksea'],
    partial: false,
  });
  expect(fetchStations).toHaveBeenLastCalledWith(
    expect.objectContaining({ stationIds: ['ksea', 'KSEA'] }),
    ctx,
  );
});
it('expands and trims comma tokens before querying and reconciliation', async () => {
  fetchStations.mockResolvedValue([station]);
  const ctx = createMockContext({ errors: aviationFindStations.errors });
  await aviationFindStations.handler(
    aviationFindStations.input.parse({ station_ids: [' ksea, KSEA '] }),
    ctx,
  );
  expect(getEnrichment(ctx)).toMatchObject({
    requested: ['ksea', 'KSEA'],
    returned: ['ksea'],
    partial: false,
  });
  expect(fetchStations).toHaveBeenLastCalledWith(
    expect.objectContaining({ stationIds: ['ksea', 'KSEA'] }),
    ctx,
  );
});
it.each(['KSEA,,KJFK', ',KSEA', 'KSEA,', 'KSEA,  '])(
  'rejects empty tokens in %s before I/O',
  async (id) => {
    fetchStations.mockClear();
    const ctx = createMockContext({ errors: aviationFindStations.errors });
    await expect(
      aviationFindStations.handler(aviationFindStations.input.parse({ station_ids: [id] }), ctx),
    ).rejects.toMatchObject({ data: { reason: 'invalid_station_ids' } });
    expect(fetchStations).not.toHaveBeenCalled();
  },
);
it('rejects more than twenty expanded identifiers in strict mode', async () => {
  vi.stubEnv('AWC_CLAMP_LIMITS', 'false');
  vi.resetModules();
  try {
    const { aviationFindStations: strict } = await import(
      '@/mcp-server/tools/definitions/aviation-find-stations.tool.js'
    );
    const ctx = createMockContext({ errors: strict.errors });
    await expect(
      strict.handler(strict.input.parse({ station_ids: [Array(21).fill('KSEA').join(',')] }), ctx),
    ).rejects.toMatchObject({ data: { reason: 'invalid_station_ids' } });
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});
it('validates expanded tokens before deduplication', async () => {
  fetchStations.mockClear();
  for (const tail of [',KSEA', ',']) {
    const result = await runToolContract(aviationFindStations, {
      station_ids: [`${Array(100).fill('KSEA').join(',')}${tail}`],
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_station_ids' } },
    });
  }
  expect(fetchStations).not.toHaveBeenCalled();
});
it('budgets aliases separately from Unicode lookalikes and identifies unchecked aliases', async () => {
  const other = Array.from({ length: 17 }, (_, i) => `site${i}`);
  const ids = ['ksea', ...other, 'ſEA', 'SEA'];
  fetchStations.mockImplementation(({ onAliasLookupUnavailable }) => {
    onAliasLookupUnavailable(['SEA']);
    return [station];
  });
  const result = await runToolContract(aviationFindStations, {
    station_ids: [...ids, 'KSEA', ' foo,FOO '],
  });
  expect(fetchStations).toHaveBeenLastCalledWith(
    expect.objectContaining({ stationIds: ids }),
    expect.anything(),
  );
  expect(result.structuredContent).toMatchObject({
    returned: ['ksea'],
    missing: [...other, 'ſEA'],
    unchecked_aliases: ['SEA'],
    unprocessed: ['foo'],
    partial: true,
    notice: expect.stringMatching(/registry.*snapshot.*Retry.*foo/),
  });
  expect(JSON.stringify(result.content)).toContain('**Unprocessed:** foo');
});
it.each(['station_not_found', 'alias_lookup_unavailable'])(
  'retains the retry batch on %s',
  async (reason) => {
    const ids = Array.from({ length: 19 }, (_, i) => `site${i}`);
    fetchStations.mockImplementation(({ onAliasLookupUnavailable }) => {
      if (reason === 'alias_lookup_unavailable') onAliasLookupUnavailable(['SEA']);
      return [];
    });
    const result = await runToolContract(aviationFindStations, {
      station_ids: [...ids, 'SEA', 'ksea'],
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason, unprocessed: ['ksea'], recovery: { hint: expect.any(String) } } },
    });
    expect(JSON.stringify(result.content)).toMatch(/Retry.*ksea/);
    if (reason === 'station_not_found') {
      expect(result.structuredContent).toMatchObject({
        error: { message: expect.stringContaining('queried IDs') },
      });
      expect(JSON.stringify(result.content)).toContain('queried IDs');
    }
  },
);
it('allows 100 expanded repeats without deferring or marking a partial result', async () => {
  fetchStations.mockResolvedValue([station]);
  const result = await runToolContract(aviationFindStations, {
    station_ids: [Array(100).fill('KSEA').join(',')],
  });
  expect(result.structuredContent).toMatchObject({
    requested: Array(100).fill('KSEA'),
    returned: ['KSEA'],
    partial: false,
  });
  expect(result.structuredContent).not.toHaveProperty('unprocessed');
  expect(result.structuredContent).not.toHaveProperty('notice');
  expect(fetchStations).toHaveBeenLastCalledWith(
    expect.objectContaining({ stationIds: ['KSEA'] }),
    expect.anything(),
  );
});
it('accepts exactly twenty expanded tokens without silently dropping duplicates', async () => {
  fetchStations.mockResolvedValue([station]);
  const result = await runToolContract(aviationFindStations, {
    station_ids: [Array(20).fill('ksea').join(',')],
  });
  expect(result.structuredContent).toMatchObject({
    requested: Array(20).fill('ksea'),
    returned: ['ksea'],
    partial: false,
  });
});
it('renders invalid-token recovery on both response surfaces', async () => {
  const result = await runToolContract(aviationFindStations, { station_ids: ['KSEA,'] });
  expect(result.structuredContent).toMatchObject({
    error: {
      data: { reason: 'invalid_station_ids', recovery: { hint: expect.stringContaining('1–100') } },
    },
  });
  const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  expect(text).toContain('station_ids');
  expect(text).toContain('1–100');
  expect(text).toContain('empty tokens');
});
