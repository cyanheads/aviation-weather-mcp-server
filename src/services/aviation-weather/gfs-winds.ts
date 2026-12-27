/**
 * @fileoverview Paced NOAA NOMADS filter requests with one run per route.
 * @module services/aviation-weather/gfs-winds
 */
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { httpErrorFromResponse } from '@cyanheads/mcp-ts-core/utils';
import { decodeProfiles, pressureLevels } from './gfs-grib.js';
import { type Forecast, type Grid, type Point, routeGrids } from './gfs-grid.js';
import type { Profile } from './gfs-profile.js';

const HOUR_MS = 3_600_000;
const CYCLE_MS = 6 * HOUR_MS;
const SPACING_MS = 10_000;
export const windBatchSize = 10;
export const windAltitude = z
  .number()
  .int()
  .min(1000)
  .max(53000)
  .describe('Feet MSL below 18000 ft and pressure altitude in feet from 18000 ft.');
export const windTime = z
  .string()
  .max(24)
  .pipe(z.union([z.iso.datetime({ precision: -1 }), z.iso.datetime()]))
  .describe(
    'UTC ISO timestamp ending in Z from the current UTC hour through now plus 120 hours. Defaults to now.',
  );

/** UTC request bounds are inclusive. */
export function windWindow(nowMs: number) {
  return { min: Math.floor(nowMs / HOUR_MS) * HOUR_MS, max: nowMs + 120 * HOUR_MS };
}

function filterUrl(grid: Grid, { runMs, leadHours }: Forecast) {
  const stamp = new Date(runMs).toISOString();
  const cycle = stamp.slice(11, 13);
  const date = stamp.slice(0, 10).replaceAll('-', '');
  const url = new URL('https://nomads.ncep.noaa.gov/cgi-bin/filter_gfs_0p25.pl');
  const params = url.searchParams;
  params.set('file', `gfs.t${cycle}z.pgrb2.0p25.f${String(leadHours).padStart(3, '0')}`);
  for (const pressure of pressureLevels) params.set(`lev_${pressure}_mb`, 'on');
  for (const field of ['lev_surface', 'var_UGRD', 'var_VGRD', 'var_HGT', 'var_TMP'])
    params.set(field, 'on');
  params.set('subregion', '');
  const west = grid.west + (grid.west < 0 && grid.west + (grid.width - 1) / 4 < 0 ? 360 : 0);
  params.set('leftlon', String(west - 0.01));
  params.set('rightlon', String(west + (grid.width - 1) / 4 + 0.01));
  params.set('bottomlat', String(Math.max(-90, grid.south - 0.01)));
  params.set('toplat', String(Math.min(90, grid.south + (grid.height - 1) / 4 + 0.01)));
  params.set('dir', `/gfs.${date}/${cycle}/atmos`);
  return url;
}

/** NOMADS also returns 403 for policy failures. Only the explicit future-data page
 * means that the selected forecast file has not yet appeared.
 */
async function unpublished(response: Response) {
  if (response.status === 404) {
    await response.body?.cancel();
    return true;
  }
  if (response.status !== 403 || !response.body) return false;
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of response.body) {
    if (text.length + chunk.length > 8192) return false;
    text += decoder.decode(chunk, { stream: true });
  }
  return text.includes('<title>Request for Future Data</title>');
}

let nextFetchMs = 0;
// Only public model columns enter the cache. Station identities and caller coordinates stay local.
const cache = new Map<string, Profile>();
const nodeKey = ({ lat, lon }: Point) => `${lat},${lon}`;

async function fetchGrid(grid: Grid, forecast: Forecast, deadline: AbortSignal) {
  const url = filterUrl(grid, forecast);
  const keys = grid.nodes.map((p) => `${forecast.runMs}/${forecast.leadHours}/${nodeKey(p)}`);
  while (true) {
    deadline.throwIfAborted();
    const cached = keys.map((key) => cache.get(key));
    if (cached.every((column) => column !== undefined)) return cached;
    const waitMs = nextFetchMs - performance.now();
    if (waitMs <= 0) break;
    await delay(Math.ceil(waitMs), undefined, { signal: deadline });
  }
  nextFetchMs = performance.now() + SPACING_MS;
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(15_000)]);
  let profiles: Profile[];
  try {
    const response = await fetch(url, { signal, redirect: 'error' });
    if (await unpublished(response)) return null;
    if (!response.ok)
      throw await httpErrorFromResponse(response, { service: 'NOAA GFS', captureBody: false });
    if (!response.body) throw serviceUnavailable('The NOAA GFS filter returned no data.');
    profiles = await decodeProfiles(response.body, grid, forecast);
  } catch (error) {
    deadline.throwIfAborted();
    if (
      signal.aborted ||
      error instanceof TypeError ||
      (error instanceof DOMException && error.name === 'TimeoutError')
    ) {
      throw serviceUnavailable('NOAA GFS could not be reached. Retry later.', {}, { cause: error });
    }
    throw error;
  }
  for (const [i, key] of keys.entries()) {
    const column = profiles[i];
    assert(column);
    cache.set(key, column);
    if (cache.size > 1024) {
      const oldest = cache.keys().next();
      assert(!oldest.done);
      cache.delete(oldest.value);
    }
  }
  return profiles;
}

function step(runMs: number, targetMs: number): Forecast {
  const hours = (targetMs - runMs) / HOUR_MS;
  return { runMs, leadHours: hours <= 120 ? Math.round(hours) : 3 * Math.round(hours / 3) };
}

/** Snap the requested valid time separately for each cycle. Never mix output times. */
export async function fetchWinds(
  nodes: Point[],
  targetMs: number,
  nowMs: number,
  deadline: AbortSignal,
  caller: AbortSignal,
) {
  const profiles = new Map<string, Profile>();
  const unique = new Map(nodes.map((p) => [nodeKey(p), p]));
  const latest = Math.floor(nowMs / CYCLE_MS) * CYCLE_MS;
  let forecast = step(latest, targetMs);
  let failure: 'deadline' | 'unavailable' | null = null;
  for (const grid of routeGrids([...unique.values()])) {
    try {
      let columns = await fetchGrid(grid, forecast, deadline);
      if (!columns && !profiles.size && forecast.runMs === latest) {
        forecast = step(latest - CYCLE_MS, targetMs);
        columns = await fetchGrid(grid, forecast, deadline);
      }
      if (!columns)
        throw serviceUnavailable(
          'The selected NOAA GFS forecast is not yet published. Retry later.',
          { reason: 'gfs_unpublished' },
        );
      for (const [i, column] of columns.entries()) {
        const node = grid.nodes[i];
        assert(node);
        profiles.set(nodeKey(node), column);
      }
    } catch (error) {
      caller.throwIfAborted();
      if (deadline.aborted) failure = 'deadline';
      else if (error instanceof McpError && profiles.size) failure = 'unavailable';
      else throw error;
      break;
    }
  }
  caller.throwIfAborted();
  return {
    run_at: profiles.size ? new Date(forecast.runMs).toISOString() : null,
    valid_at: profiles.size
      ? new Date(forecast.runMs + forecast.leadHours * HOUR_MS).toISOString()
      : null,
    previous_cycle: forecast.runMs !== latest,
    failure,
    profileAt: (point: Point) => profiles.get(nodeKey(point)),
  };
}
