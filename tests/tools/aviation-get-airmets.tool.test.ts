/**
 * @fileoverview AIRMET tool wire contract through the real AWC HTTP service.
 * @module tests/tools/aviation-get-airmets.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aviationGetAirmets } from '@/mcp-server/tools/definitions/aviation-get-airmets.tool.js';
import {
  getAviationWeatherService,
  initAviationWeatherService,
} from '@/services/aviation-weather/aviation-weather-service.js';

const ring = [
  [179, 55],
  [-179, 55],
  [-179, 57],
  [179, 55],
];
const hole = [
  [179.5, 55.5],
  [-179.5, 55.5],
  [-179.5, 56],
  [179.5, 55.5],
];
const western = [
  [-150, 55],
  [-149, 55],
  [-149, 56],
  [-150, 55],
];
const conus = {
  tag: '8C',
  forecastHour: 12,
  validTime: '2026-12-10T21:00:00.000Z',
  issueTime: 1796892300,
  expireTime: 1796914800,
  product: 'ZULU',
  base: 'FZL',
  top: '170',
  fzlbase: 'SFC',
  fzltop: '060',
  severity: 'MOD',
  hazard: 'ICE',
  geometryType: 'AREA',
  coords: [
    { lon: '-100', lat: '41' },
    { lon: '-101', lat: '42' },
    { lon: '-101', lat: '43' },
    { lon: '-100', lat: '41' },
  ],
};
const alaska = {
  type: 'Feature',
  properties: {
    hazard: 'MT-OBSC',
    region: 'JB',
    zone: 'Lynn Canal and Glacier Bay',
    top: 120,
    validTimeFrom: '2026-12-10T05:03:00.000Z',
    validTimeTo: '2026-12-10T17:00:00.000Z',
  },
  geometry: { type: 'MultiPolygon', coordinates: [[western], [ring, hole]] },
};
const collection = (...features: unknown[]) => ({ type: 'FeatureCollection', features });
let feeds: Record<string, () => Response>;
const http = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
  const source = new URL(String(input)).pathname.split('/').at(-1);
  if (source === undefined || !Object.hasOwn(feeds, source))
    throw new Error('Unexpected upstream request');
  return feeds[source]!();
});
const call = (input: Record<string, unknown> = {}) => runToolContract(aviationGetAirmets, input);
const textOf = (result: Awaited<ReturnType<typeof call>>) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-11T00:00:00Z') });
  feeds = {
    gairmet: () => Response.json([conus]),
    airmet: () => Response.json(collection(alaska)),
  };
  http.mockClear();
  vi.stubGlobal('fetch', http);
  initAviationWeatherService({} as AppConfig, {} as StorageService);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps the current product URLs and omits the anchor on undated calls', async () => {
  const result = await call();
  expect(result.structuredContent).not.toHaveProperty('as_of');
  expect(http.mock.calls.map(([url]) => new URL(String(url)).search)).toEqual([
    '?format=json&fore=0',
    '?format=geojson',
  ]);
});

it('preserves source-specific times, symbolic altitudes and deep geometry on both surfaces', async () => {
  const result = await call({ forecast_hour: 12 });
  expect(result.structuredContent).toMatchObject({
    partial: false,
    forecast_hour: 12,
    airmets: [
      {
        source: 'airmet',
        hazard: 'MT-OBSC',
        region: 'JB',
        zone: 'Lynn Canal and Glacier Bay',
        valid_from: '2026-12-10T05:03:00.000Z',
        valid_to: '2026-12-10T17:00:00.000Z',
        top: 12000,
        geometry: alaska.geometry,
      },
      {
        source: 'gairmet',
        valid_at: '2026-12-10T21:00:00.000Z',
        forecast_hour: 12,
        base: 'FZL',
        top: 17000,
        freezing_level_base: 'SFC',
        freezing_level_top: 6000,
        severity: 'MOD',
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [-100, 41],
              [-101, 42],
              [-101, 43],
              [-100, 41],
            ],
          ],
        },
      },
    ],
  });
  expect(textOf(result)).toContain('Lynn Canal and Glacier Bay');
  const text = textOf(result);
  for (const field of [
    'forecast_hour 12 · partial false',
    'airmet · `MT-OBSC`',
    'region `JB`',
    'base null · top 12000',
    'valid_from 2026-12-10T05:03:00.000Z · valid_to 2026-12-10T17:00:00.000Z',
    'MultiPolygon (lat,lon)',
    'Polygon 1 ring 1: 55,-150 → 55,-149 → 56,-149 → 55,-150',
    'Polygon 2 ring 1: 55,179 → 55,-179 → 57,-179 → 55,179',
    'Polygon 2 ring 2: 55.5,179.5 → 55.5,-179.5 → 56,-179.5 → 55.5,179.5',
    'gairmet · `ICE`',
    'product `ZULU` · tag `8C` · forecast_hour 12',
    'base `FZL` · top 17000',
    'valid_at 2026-12-10T21:00:00.000Z',
    'issued_at 2026-12-10T08:45:00.000Z · expires_at 2026-12-10T15:00:00.000Z',
    'severity `MOD` · frequency null · status null · due_to null',
    'freezing_level_base `SFC` · freezing_level_top 6000 · contour_level null',
    'Polygon 1 ring 1: 41,-100 → 42,-101 → 43,-101 → 41,-100',
    'gairmet (ok) · upstream_rows 1 · unreadable 0 · unlocated 0 · unknown_hazard 0 · upstream_capped false',
    'airmet (ok) · upstream_rows 1 · unreadable 0 · unlocated 0 · unknown_hazard 0 · upstream_capped false',
  ])
    expect(text).toContain(field);
  expect(result.structuredContent).toMatchObject({ total: 2, truncated: false });
  expect(text.match(/\*\*total:\*\* 2/g)).toHaveLength(1);
  expect(text.match(/\*\*truncated:\*\* false/g)).toHaveLength(1);
});

const as_of = '2026-12-10T10:00:00.123Z';
const archiveError = () =>
  Response.json(
    { status: 'error', error: 'Archive data is available for up to 30 days for date' },
    { status: 400 },
  );

it.each([0, 3, 6, 9, 12])(
  'anchors both feeds, applying fore=%i only to CONUS',
  async (forecast_hour) => {
    const result = await call({ as_of, forecast_hour, hazard: 'ICING' });
    expect(http.mock.calls.map(([url]) => new URL(String(url)).search)).toEqual([
      `?format=json&fore=${forecast_hour}&hazard=ice&date=2026-12-10T10%3A00%3A00.123Z`,
      '?format=geojson&hazard=ice&date=2026-12-10T10%3A00%3A00.123Z',
    ]);
    expect(result.structuredContent).toMatchObject({
      as_of,
      forecast_hour,
      airmets: [{ valid_at: conus.validTime, forecast_hour: 12 }],
    });
    expect(textOf(result)).toContain(`as_of ${as_of}`);
  },
);

it.each(['gairmet', 'airmet'])(
  'retains the other source when %s rejects the anchor',
  async (source) => {
    feeds[source] = archiveError;
    const other = source === 'gairmet' ? 'airmet' : 'gairmet';
    for (const total of [1, 0]) {
      if (!total) feeds[other] = () => new Response(null, { status: 204 });
      const result = await call({ as_of });
      expect(result.structuredContent).toMatchObject({
        as_of,
        total,
        partial: true,
        coverage: expect.arrayContaining([
          expect.objectContaining({
            source,
            status: 'failed',
            message: expect.stringContaining('archive retention'),
          }),
          expect.objectContaining({ source: other, status: 'ok', upstream_rows: total }),
        ]),
      });
      const text = textOf(result);
      expect(text).toContain('partial true');
      expect(text).toContain(`as_of ${as_of}`);
      expect(text).toContain(
        `${source} (failed) · upstream_rows null · unreadable null · unlocated null · unknown_hazard null · upstream_capped null`,
      );
      expect(text).toContain('archive retention');
    }
    const badRows = other === 'airmet' ? collection(null) : [null];
    for (const unreadable of [Response.json(badRows), Response.json({}), archiveError()]) {
      feeds[other] = () => unreadable;
      const result = await call({ as_of });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'outside_retention', recovery: { hint: expect.any(String) } } },
      });
      expect(textOf(result)).toContain('outside_retention');
    }
  },
);

it('pages ordered archive matches after bbox filtering and repeats the anchor through the last page', async () => {
  feeds.gairmet = () => Response.json(['C', 'B', 'A'].map((tag) => ({ ...conus, tag })));
  const query = {
    as_of,
    forecast_hour: 12,
    limit: 1,
    bbox: { minLat: 40, maxLat: 42, minLon: -101, maxLon: -100 },
  };
  const first = await call(query);
  expect(first.structuredContent).toMatchObject({
    total: 3,
    airmets: [{ tag: 'A' }],
    nextOffset: 1,
    truncated: true,
    notice: expect.stringContaining(`as_of ${as_of} with offset: 1`),
  });
  expect(textOf(first)).toContain(`as_of ${as_of} with offset: 1`);
  const last = await call({ ...query, offset: 2 });
  expect(last.structuredContent).toMatchObject({
    total: 3,
    airmets: [{ tag: 'C' }],
    truncated: false,
  });
  expect(textOf(last)).not.toContain('to continue');
  const past = await call({ ...query, offset: 3 });
  expect(past.structuredContent).toMatchObject({ as_of, total: 3, airmets: [], truncated: false });
  expect(textOf(past)).toContain('offset is past');
  expect(textOf(past)).toContain(`as_of ${as_of}`);
});

it('distinguishes expired archives, inapplicable feeds and non-retention HTTP failures', async () => {
  feeds.gairmet = archiveError;
  const filtered = await call({ as_of, hazard: 'FREEZING LEVEL' });
  expect(filtered.structuredContent).toMatchObject({
    error: { data: { reason: 'outside_retention' } },
  });
  expect(http).toHaveBeenCalledTimes(1);
  const current = await call({ product: 'gairmet' });
  expect(current.structuredContent).toMatchObject({
    error: { data: { reason: 'airmet_sources_failed' } },
  });
  feeds.gairmet = () => new Response('Invalid query', { status: 400 });
  const failure = await call({ as_of, product: 'gairmet' });
  expect(failure.structuredContent).toMatchObject({
    error: { data: { reason: 'airmet_sources_failed', coverage: [{ status: 'failed' }] } },
  });
  expect(textOf(failure)).toContain('Retry this product separately.');
});

it('enforces calendar validity and the inclusive rolling 30-day window before fan-out', async () => {
  expect((await call({ as_of: '2026-11-31T00:00:00Z' })).isError).toBe(true);
  for (const [anchor, reason] of [
    ['2026-12-11T00:00:00.001Z', 'future_as_of'],
    ['2026-11-10T23:59:59.999Z', 'outside_retention'],
  ] as const) {
    const result = await call({ as_of: anchor });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason, recovery: { hint: expect.stringContaining('UTC timestamp') } } },
    });
    expect(textOf(result)).toContain(reason);
  }
  expect(http).not.toHaveBeenCalled();
  for (const anchor of ['2026-11-11T00:00:00Z', '2026-12-11T00:00:00Z']) {
    expect((await call({ as_of: anchor })).structuredContent).toMatchObject({
      as_of: anchor,
      total: 2,
    });
  }
});

it('renders source punctuation, missing geometry and zeros literally', async () => {
  const due_to = '`*ICE* [link](x) `` <b> &amp; #';
  feeds.gairmet = () =>
    Response.json([
      {
        ...conus,
        forecastHour: 0,
        coords: null,
        base: 0,
        level: 0,
        status: ' NEW ',
        frequency: 'OCNL',
        due_to,
      },
    ]);
  const result = await call({ product: 'gairmet' });
  expect(result.structuredContent).toMatchObject({
    partial: true,
    airmets: [
      { geometry: null, base: 0, contour_level: 0, status: ' NEW ', frequency: 'OCNL', due_to },
    ],
  });
  const text = textOf(result);
  expect(text).toContain('Geometry null');
  expect(text).toContain('base 0');
  expect(text).toContain('contour_level 0');
  expect(text).toContain(
    `frequency \`OCNL\` · status \`  NEW  \` · due_to \`\`\` ${due_to} \`\`\``,
  );
});

it('separates multiline paths and keeps the Alaska interval on archive calls', async () => {
  const geometry = {
    type: 'MultiLineString',
    coordinates: [western.slice(0, 2), ring.slice(0, 2)],
  };
  feeds.airmet = () => Response.json(collection({ ...alaska, geometry }));
  const result = await call({ product: 'airmet', as_of });
  expect(result.structuredContent).toMatchObject({
    as_of,
    forecast_hour: null,
    airmets: [
      {
        geometry,
        valid_from: alaska.properties.validTimeFrom,
        valid_to: alaska.properties.validTimeTo,
      },
    ],
  });
  expect(textOf(result)).toContain('forecast_hour null');
  expect(textOf(result)).toContain(
    'MultiLineString (lat,lon)  \nLine 1: 55,-150 → 55,-149  \nLine 2: 55,179 → 55,-179',
  );
});

it.each([0, 3, 6, 9, 12])('uses the documented CONUS forecast hour %i', async (forecast_hour) => {
  feeds.gairmet = () => Response.json([{ ...conus, forecastHour: forecast_hour }]);
  expect((await call({ product: 'gairmet', forecast_hour })).isError).not.toBe(true);
  expect(new URL(String(http.mock.calls[0]?.[0])).searchParams.get('fore')).toBe(
    String(forecast_hour),
  );
});

it('matches an Alaska second polygon across the date line without widening to Greenwich', async () => {
  const bbox = { minLat: 54, maxLat: 58, minLon: -180, maxLon: -178 };
  const east = await call({ product: 'airmet', bbox });
  expect(east.structuredContent).toMatchObject({
    total: 1,
    airmets: [{ geometry: alaska.geometry }],
  });
  const greenwich = await call({ product: 'airmet', bbox: { ...bbox, minLon: -1, maxLon: 1 } });
  expect(greenwich.structuredContent).toMatchObject({ airmets: [], total: 0, partial: false });
});

it('keeps AWC’s unwrapped Adak-to-Attu longitudes and matches the opposite hemisphere', async () => {
  const coordinates = [
    [
      [-178, 53.1],
      [-190.7, 54],
      [-176, 52],
      [-178, 53.1],
    ],
  ];
  feeds.airmet = () =>
    Response.json(
      collection({
        ...alaska,
        properties: { ...alaska.properties, region: 'AK', zone: 'Adak to Attu' },
        geometry: { type: 'Polygon', coordinates },
      }),
    );
  const result = await call({
    product: 'airmet',
    bbox: { minLat: 52, maxLat: 54, minLon: 169, maxLon: 171 },
  });
  expect(result.structuredContent).toMatchObject({
    airmets: [{ zone: 'Adak to Attu', geometry: { type: 'Polygon', coordinates } }],
    total: 1,
    partial: false,
    coverage: [{ unlocated: 0 }],
  });
  expect(textOf(result)).toContain('53.1,-178 → 54,-190.7 → 52,-176 → 53.1,-178');
});

it('matches mountain obscuration with the documented CONUS query and locally in Alaska', async () => {
  feeds.gairmet = () => Response.json([{ ...conus, forecastHour: 0, hazard: 'MT_OBSC' }]);
  feeds.airmet = () =>
    Response.json(collection(alaska, { ...alaska, properties: { hazard: 'SFC-WIND' } }));
  expect((await call({ hazard: 'MTN OBSCN' })).structuredContent).toMatchObject({
    airmets: [{ hazard: 'MT-OBSC' }, { hazard: 'MT_OBSC' }],
  });
  const urls = http.mock.calls.map(([url]) => new URL(String(url)));
  expect(urls[0]?.searchParams.get('hazard')).toBe('mtn-obs');
  expect(urls[0]?.searchParams.get('fore')).toBe('0');
  expect(urls[1]?.searchParams.has('hazard')).toBe(false);
});

it('preserves both freezing-level shapes and declares Alaska not applicable', async () => {
  feeds.gairmet = () =>
    Response.json([
      {
        ...conus,
        forecastHour: 0,
        hazard: 'FZLVL',
        geometryType: 'LINE',
        coords: conus.coords.slice(0, 2),
        level: '040',
      },
      { ...conus, forecastHour: 0, tag: '9D', hazard: 'M_FZLVL' },
    ]);
  const result = await call({ hazard: 'FREEZING LEVEL' });
  expect(result.structuredContent).toMatchObject({
    airmets: [
      { hazard: 'FZLVL', contour_level: 4000, geometry: { type: 'LineString' } },
      { hazard: 'M_FZLVL', geometry: { type: 'Polygon' } },
    ],
    coverage: [{ status: 'ok' }, { status: 'not_applicable', upstream_rows: null }],
  });
  expect(textOf(result)).toContain('LineString (lat,lon)  \nLine 1: 41,-100 → 42,-101');
  expect(textOf(result)).toContain('airmet (not_applicable)');
  expect(textOf(result)).toContain('No Alaska freezing-level product');
  expect(http).toHaveBeenCalledTimes(1);
});

it('discloses unreadable, unlocated and unknown-hazard rows without silently establishing absence', async () => {
  feeds.airmet = () =>
    Response.json(
      collection(
        {},
        {
          ...alaska,
          geometry: { type: 'MultiPolygon', coordinates: [[western], [ring, hole.slice(0, 2)]] },
        },
        { ...alaska, properties: { region: 'JB' } },
      ),
    );
  const result = await call({
    product: 'airmet',
    hazard: 'MTN OBSCN',
    bbox: { minLat: 54, maxLat: 58, minLon: -180, maxLon: -178 },
  });
  expect(result.structuredContent).toMatchObject({
    airmets: [],
    partial: true,
    coverage: [{ status: 'ok', upstream_rows: 3, unreadable: 1, unlocated: 1, unknown_hazard: 1 }],
    notice: expect.stringContaining('could not be assessed'),
  });
  expect(textOf(result)).toContain('could not be assessed');
});

it('keeps readable coverage when an independent nonempty draw is unreadable', async () => {
  feeds.gairmet = () => Response.json([null, {}]);
  const result = await call();
  expect(result.structuredContent).toMatchObject({
    airmets: [{ source: 'airmet' }],
    partial: true,
    coverage: [
      { status: 'failed', upstream_rows: 2, unreadable: 2 },
      { status: 'ok', upstream_rows: 1 },
    ],
  });
});

it('retries a transient failure through the same AWC fetch while keeping the healthy leg', async () => {
  let attempts = 0;
  feeds.gairmet = () =>
    ++attempts < 3
      ? new Response('upstream unavailable', { status: 503 })
      : Response.json([{ ...conus, forecastHour: 0 }]);
  const pending = call();
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({ partial: false, total: 2 });
  const paths = http.mock.calls.map(([input]) => new URL(String(input)).pathname);
  expect(paths.filter((path) => path.endsWith('/gairmet'))).toHaveLength(3);
  expect(paths.filter((path) => path.endsWith('/airmet'))).toHaveLength(1);
});

it.each([undefined, as_of])(
  'propagates cancellation to both in-flight feeds at %s',
  async (asOf) => {
    const controller = new AbortController();
    const aborted: string[] = [];
    http.mockImplementationOnce(cancelOnSignal).mockImplementationOnce(cancelOnSignal);
    function cancelOnSignal(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const signal = init?.signal;
      if (!signal) throw new Error('Expected an AWC cancellation signal');
      return new Promise((_resolve, reject) =>
        signal.addEventListener(
          'abort',
          () => {
            aborted.push(new URL(String(input)).pathname);
            reject(signal.reason);
          },
          { once: true },
        ),
      );
    }
    const pending = getAviationWeatherService().fetchAirmets(
      { product: 'all', asOf },
      createMockContext({ signal: controller.signal }),
    );
    await Promise.resolve();
    controller.abort(new DOMException('Cancelled both AIRMET feeds', 'AbortError'));
    await expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Cancelled both AIRMET feeds',
    });
    expect(aborted).toEqual(['/api/data/gairmet', '/api/data/airmet']);
  },
);

it('distinguishes HTTP 204, an empty FeatureCollection and malformed HTTP 200 []', async () => {
  feeds.airmet = () => new Response(null, { status: 204 });
  expect((await call({ product: 'airmet' })).structuredContent).toMatchObject({
    total: 0,
    partial: false,
    coverage: [{ status: 'ok', upstream_rows: 0 }],
  });
  feeds.airmet = () => Response.json(collection());
  expect((await call({ product: 'airmet' })).structuredContent).toMatchObject({
    total: 0,
    partial: false,
  });
  feeds.airmet = () => Response.json([]);
  const malformed = await call({ product: 'airmet' });
  expect(malformed.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'airmet_sources_failed',
        coverage: [{ status: 'failed', upstream_rows: null }],
        recovery: { hint: expect.any(String) },
      },
    },
  });
  expect(textOf(malformed)).toContain('Retry the affected product');
  const failure = {
    source: 'airmet',
    status: 'failed',
    upstream_rows: null,
    unreadable: null,
    unlocated: null,
    unknown_hazard: null,
    upstream_capped: null,
    message: 'The AWC product could not be read. Retry this product separately.',
  };
  expect(malformed.structuredContent).toMatchObject({ error: { data: { coverage: [failure] } } });
  expect(textOf(malformed)).toContain(
    'airmet (failed). Upstream rows unknown, unreadable unknown, unlocated unknown, unknown hazard unknown, upstream capped unknown.',
  );
  expect(textOf(malformed)).toContain(failure.message);
});

it('offers paging only above the unlimited AIRMET threshold', async () => {
  feeds.gairmet = () =>
    Response.json(
      Array.from({ length: 41 }, (_, index) => ({
        ...conus,
        tag: String(index),
        forecastHour: 0,
      })),
    );
  const result = await call({ product: 'gairmet' });
  expect(result.structuredContent).toMatchObject({
    total: 41,
    notice: expect.stringMatching(/41 AIRMETs.*limit.*offset.*hazard.*bbox/),
  });
  expect(result.structuredContent).toMatchObject({
    notice: expect.not.stringContaining('product'),
  });
  expect(textOf(result)).toContain('41 AIRMETs');
  for (const input of [{ offset: 1 }, { limit: 41 }]) {
    const control = await call({ product: 'gairmet', ...input });
    expect(control.structuredContent).toMatchObject({ total: 41 });
    expect(textOf(control)).not.toContain('To page');
  }
});

it('reports a raw cap independently of paging and an offset beyond the available draw', async () => {
  feeds.gairmet = () =>
    Response.json(
      Array.from({ length: 400 }, (_, index) => ({
        ...conus,
        forecastHour: 0,
        tag: String(index).padStart(3, '0'),
      })),
    );
  const first = await call({ product: 'gairmet', limit: 1 });
  expect(first.structuredContent).toMatchObject({
    airmets: [{ tag: '000' }],
    total: 400,
    nextOffset: 1,
    truncated: true,
    partial: true,
    coverage: [{ upstream_rows: 400, upstream_capped: true }],
  });
  const next = await call({ product: 'gairmet', limit: 1, offset: 1 });
  expect(next.structuredContent).toMatchObject({ airmets: [{ tag: '001' }], nextOffset: 2 });
  const past = await call({ product: 'gairmet', limit: 1, offset: 401 });
  expect(past.structuredContent).toMatchObject({
    airmets: [],
    total: 400,
    truncated: false,
    notice: expect.stringContaining('offset is past'),
  });
  expect(past.structuredContent).not.toHaveProperty('nextOffset');
  expect(textOf(first)).toContain('row cap');
});

it.each([
  [{ product: 'airmet', forecast_hour: 0 }, 'forecast_hour_not_applicable'],
  [{ product: 'airmet', hazard: 'FREEZING LEVEL' }, 'hazard_not_supported'],
  [{ bbox: { minLat: 30, maxLat: 20, minLon: -150, maxLon: -149 } }, 'invalid_bbox'],
] as const)('rejects invalid selection %j before HTTP with reason %s', async (input, reason) => {
  const result = await call(input);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  expect(textOf(result)).toContain(reason);
  expect(http).not.toHaveBeenCalled();
});

it('rejects forecast hours outside the published slice domain before HTTP', async () => {
  expect((await call({ forecast_hour: 1 })).isError).toBe(true);
  expect(http).not.toHaveBeenCalled();
});
