/**
 * @fileoverview TAF history contract at the AWC fetch boundary.
 * @module tests/tools/taf-history
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aviationGetTaf } from '@/mcp-server/tools/definitions/aviation-get-taf.tool.js';
import { initAviationWeatherService } from '@/services/aviation-weather/aviation-weather-service.js';

const end = '2026-12-04T12:00:00.000Z';
const start = '2026-12-03T23:00:00.000Z';
const base = { station_ids: ['KDFW'], hours: 13, as_of: end };
const call = (input: Record<string, unknown>) => runToolContract(aviationGetTaf, input);
const fetchMock = vi.fn<(url: string | URL) => Promise<Response>>();
const empty = () => new Response(null, { status: 204 });
const row = (issueTime: string, icaoId = 'KDFW') => ({
  icaoId,
  issueTime,
  rawTAF: `TAF ${icaoId} ${issueTime}`,
  validTimeFrom: Date.parse('2026-12-03T21:00:00Z') / 1000,
  validTimeTo: Date.parse('2026-12-05T00:00:00Z') / 1000,
  fcsts: [],
});
let clock = 0;
beforeEach(() => {
  initAviationWeatherService({} as AppConfig, {} as StorageService);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(end));
  clock += 2000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.stubGlobal(
    'fetch',
    fetchMock.mockReset().mockImplementation(async () => empty()),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('walks issue time and independently selects the starting bulletin', async () => {
  const earlier = '2026-12-03T20:51:00.000Z';
  const latest = '2026-12-04T11:41:00.000Z';
  const amendment = '2026-12-04T02:56:00.000Z';
  const queries: string[] = [];
  fetchMock.mockImplementation(async (url) => {
    clock += 700;
    const params = new URL(url).searchParams;
    const date = params.get('date');
    queries.push(`${params.get('time')} ${date}`);
    const time = date === end ? latest : date === '2026-12-04T11:40:00.000Z' ? amendment : earlier;
    return Response.json([row(time)]);
  });
  const result = await call(base);
  expect(queries).toEqual([
    `valid ${start}`,
    `issue ${end}`,
    'issue 2026-12-04T11:40:00.000Z',
    'issue 2026-12-04T02:55:00.000Z',
  ]);
  expect(result.structuredContent).toMatchObject({
    forecasts: [latest, amendment, earlier].map((issued_at) => ({ issued_at })),
    window_start: start,
    window_end: end,
    partial: false,
  });
  const text = JSON.stringify(result.content);
  for (const value of [start, end, earlier, amendment, latest]) expect(text).toContain(value);
});

it.each([
  [{ state: 'wa', hours: 1 }, 'history_requires_stations', 'Provide station_ids'],
  [
    { bbox: { minLat: 1, minLon: 2, maxLat: 3, maxLon: 4 }, window_start: start, as_of: end },
    'history_requires_stations',
    'Provide station_ids',
  ],
  [{ ...base, window_start: start }, 'invalid_history_window', 'omit hours'],
  [{ station_ids: ['KSEA'], window_start: start }, 'invalid_history_window', 'omit hours'],
  [
    { station_ids: ['KSEA'], window_start: end, as_of: start },
    'invalid_history_window',
    'omit hours',
  ],
  [
    { station_ids: ['KSEA'], window_start: '2026-12-03T05:59:59.999Z', as_of: end },
    'invalid_history_window',
    'omit hours',
  ],
  [{ ...base, as_of: '2026-12-04T12:00:00.001Z' }, 'future_as_of', 'current time'],
  [{ ...base, as_of: '2026-11-04T11:59:59.999Z' }, 'outside_retention', 'past 30 days'],
] as const)('rejects %j before the first probe', async (input, reason, hint) => {
  const result = await call(input);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.stringContaining(hint) } } },
  });
  expect(JSON.stringify(result.content)).toContain(hint);
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([0, 1.5, 31])('rejects invalid hours %i', (hours) => {
  expect(aviationGetTaf.input.safeParse({ ...base, hours }).success).toBe(false);
});

it('keeps exact millisecond continuations across two interruptions and isolates deferred and missing stations', async () => {
  const earlier = '2026-12-03T20:51:00.000Z';
  const latest = '2026-12-04T11:41:00.000Z';
  const amendment = '2026-12-04T02:56:00.000Z';
  const initial = '2026-12-04T11:59:59.123Z';
  const window_start = '2026-12-03T22:59:59.123Z';
  const requested = ['KSEA', 'KSEA', 'KDFW', 'KJFK', 'KPDX', 'KSFO'];
  let failure = '2026-12-04T11:40:00.000Z';
  fetchMock.mockImplementation(async (url) => {
    clock += 700;
    const params = new URL(url).searchParams;
    if (params.get('ids') === 'KSEA') return empty();
    const date = params.get('date');
    if (date === failure) return new Response('busy', { status: 503 });
    const issue =
      date === initial ? latest : date === '2026-12-04T11:40:00.000Z' ? amendment : earlier;
    return Response.json([row(issue)]);
  });
  const first = await call({
    station_ids: ['ksea', ...requested.slice(1)],
    hours: 13,
    as_of: initial,
  });
  const resume = { station_ids: ['KDFW'], window_start, as_of: failure };
  const tail = ['KJFK', 'KPDX'].map((id) => ({ station_ids: [id], window_start, as_of: initial }));
  expect(first.structuredContent).toMatchObject({
    requested,
    partial: true,
    missing: ['KSEA', 'KSEA'],
    unprocessed: ['KSFO'],
    returned: ['KDFW'],
    forecasts: [{ issued_at: latest }, { issued_at: earlier }],
    continuations: [resume, ...tail],
  });
  const text = JSON.stringify(first.content);
  for (const value of [
    failure,
    initial,
    window_start,
    'KSEA',
    'KSFO',
    'KJFK',
    'KPDX',
    'snapshot failed',
  ])
    expect(text).toContain(value);
  failure = '2026-12-04T02:55:00.000Z';
  const second = await call(resume);
  const final = { ...resume, as_of: failure };
  expect(second.structuredContent).toMatchObject({
    partial: true,
    window_start,
    continuations: [final],
    forecasts: [{ issued_at: amendment }, { issued_at: earlier }],
  });
  failure = '';
  const third = await call(final);
  expect(third.structuredContent).toMatchObject({
    partial: false,
    window_start,
    forecasts: [{ issued_at: earlier }],
  });
  expect(third.structuredContent).not.toHaveProperty('continuations');
});

it('counts every validity and issuance draw against 40 even with no data', async () => {
  fetchMock.mockImplementation(async () => {
    clock += 700;
    return empty();
  });
  const result = await call({ station_ids: ['KSEA', 'KPDX', 'KDFW', 'KJFK'], hours: 30 });
  expect(fetchMock).toHaveBeenCalledTimes(40);
  const window_start = '2026-12-03T06:00:00.000Z';
  expect(result.structuredContent).toMatchObject({
    partial: true,
    forecasts: [],
    missing: ['KSEA'],
    gaps: ['KSEA', 'KPDX'],
    continuations: [
      { station_ids: ['KPDX'], window_start, as_of: '2026-12-04T05:00:00.000Z' },
      { station_ids: ['KDFW'], window_start, as_of: end },
      { station_ids: ['KJFK'], window_start, as_of: end },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('40-request');
});

it('probes across holes and repeated issues, retaining distinct bulletins on an inclusive boundary', async () => {
  const earlier = '2026-12-04T10:00:00.000Z';
  const snapshots = [
    Response.json([row(end)]),
    empty(),
    Response.json([row(end)]),
    Response.json([row(earlier), row(earlier), { ...row(earlier), rawTAF: 'correction' }]),
  ];
  fetchMock.mockImplementation(async () => {
    clock += 700;
    const next = snapshots.shift();
    if (!next) throw Error('extra draw');
    return next;
  });
  const result = await call({ ...base, hours: 2 });
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(result.structuredContent).toMatchObject({
    partial: true,
    gaps: ['KDFW'],
    forecasts: [{ issued_at: earlier }, { raw_taf: 'correction' }],
  });
  expect(JSON.stringify(result.content)).toContain('unresolved gaps');
});

it('skips expired history at the exact rolling limit', async () => {
  const as_of = '2026-11-04T12:00:00.000Z';
  fetchMock.mockImplementation(async () => {
    clock += 700;
    return Response.json([row(as_of)]);
  });
  const result = await call({ ...base, as_of });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0]?.[0])).toContain('time=issue');
  expect(result.structuredContent).toMatchObject({
    partial: true,
    gaps: ['KDFW'],
    forecasts: [{ issued_at: as_of }],
  });
  expect(result.structuredContent).not.toHaveProperty('continuations');
  expect(JSON.stringify(result.content)).toContain('retention');
});

it('treats a server-side retention cutoff as permanent', async () => {
  fetchMock.mockImplementation(async () => {
    clock += 700;
    return Response.json(
      { status: 'error', error: 'Data is available for up to 30 days for date' },
      { status: 400 },
    );
  });
  const result = await call(base);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(result.structuredContent).toMatchObject({ partial: true, gaps: ['KDFW'], forecasts: [] });
  expect(result.structuredContent).not.toHaveProperty('continuations');
  expect(JSON.stringify(result.content)).toContain('retention');
});

it('never converts cancellation into partial history', async () => {
  const ctrl = new AbortController();
  fetchMock.mockImplementation(async () => {
    clock += 700;
    ctrl.abort();
    return empty();
  });
  const result = await runToolContract(aviationGetTaf, base, { context: { signal: ctrl.signal } });
  expect(result.isError).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('retains results and resumes at the interrupted probe when the shared deadline expires', async () => {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
    ms === 45000 ? deadline.signal : timeout(ms),
  );
  const earlier = '2026-12-03T20:51:00.000Z';
  fetchMock.mockImplementation(async () => {
    clock += 700;
    if (fetchMock.mock.calls.length === 1) return Response.json([row(earlier)]);
    deadline.abort(new DOMException('timeout', 'TimeoutError'));
    return empty();
  });
  const result = await call(base);
  expect(result.structuredContent).toMatchObject({
    partial: true,
    forecasts: [{ issued_at: earlier }],
    continuations: [{ station_ids: ['KDFW'], as_of: end, window_start: start }],
  });
  expect(JSON.stringify(result.content)).toContain('deadline');
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('deduplicates a forecast issued exactly at the start across both snapshots', async () => {
  fetchMock.mockImplementation(async () => {
    clock += 700;
    return Response.json([row(start)]);
  });
  const result = await call(base);
  expect(result.structuredContent).toMatchObject({
    partial: false,
    forecasts: [{ issued_at: start }],
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
