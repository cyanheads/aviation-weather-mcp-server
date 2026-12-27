/**
 * @fileoverview Bounded named-station TAF snapshots with exact resumable windows.
 * @module services/aviation-weather/taf-history
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import type { AviationWeatherService } from './aviation-weather-service.js';
import { historyQuery, RETENTION_MS } from './history-anchor.js';
import type { NormalizedTaf } from './types.js';

const iso = (ms: number) => new Date(ms).toISOString();
const HOUR_MS = 3_600_000;
let nextProbeMs = 0;

/** Share AWC's 100 requests/minute allowance across simultaneous history walks. */
async function waitForSlot(signal: AbortSignal) {
  while (true) {
    signal.throwIfAborted();
    const waitMs = nextProbeMs - performance.now();
    if (waitMs <= 0) break;
    await delay(Math.ceil(waitMs), undefined, { signal });
  }
  nextProbeMs = performance.now() + 600;
}

/** The validity lookup and every issuance probe share the same deadline and request count. */
export async function tafHistory(
  svc: AviationWeatherService,
  ctx: Context,
  ids: string[],
  startMs: number,
  endMs: number,
) {
  historyQuery(iso(endMs));
  const deadline = AbortSignal.timeout(45_000);
  const signal = AbortSignal.any([ctx.signal, deadline]);
  const stations = [...new Set(ids)];
  const forecasts: NormalizedTaf[] = [];
  const gaps = new Set<string>();
  const continuations: { station_ids: string[]; as_of: string; window_start: string }[] = [];
  let remaining = 40;
  let stopped: string | undefined;
  let cutoff = false;
  for (const station of stations) {
    let cursor = endMs;
    const rows = new Map<string, NormalizedTaf>();
    let time: 'valid' | 'issue' = 'valid';
    while (!stopped && cursor >= startMs) {
      ctx.signal.throwIfAborted();
      const anchor = time === 'valid' ? startMs : cursor;
      if (anchor < Date.now() - RETENTION_MS) {
        cutoff = true;
        gaps.add(station);
        if (time === 'issue') break;
        time = 'issue';
        continue;
      }
      if (!remaining) {
        stopped = 'Reached the 40-request limit.';
        break;
      }
      let snapshot: NormalizedTaf[];
      try {
        await waitForSlot(signal);
        remaining--;
        snapshot = await svc.fetchTafSnapshot(station, iso(anchor), time, { ...ctx, signal });
        signal.throwIfAborted();
      } catch (error) {
        ctx.signal.throwIfAborted();
        if (error instanceof McpError && error.data?.reason === 'outside_retention') {
          cutoff = true;
          gaps.add(station);
          if (time === 'issue') break;
          time = 'issue';
          continue;
        }
        if (deadline.aborted) stopped = 'Reached the 45-second deadline.';
        else if (
          error instanceof McpError ||
          (error instanceof Error && error.name === 'TimeoutError')
        )
          stopped = 'An AWC snapshot failed.';
        else throw error;
        break;
      }
      if (time === 'valid') {
        for (const row of snapshot) {
          if (
            Date.parse(row.valid_from) <= startMs &&
            startMs < Date.parse(row.valid_to) &&
            Date.parse(row.issued_at) <= startMs
          )
            rows.set(`${Date.parse(row.issued_at)}:${row.raw_taf}`, row);
        }
        if (!rows.size) gaps.add(station);
        time = 'issue';
        continue;
      }
      let earliest = Infinity;
      for (const row of snapshot) {
        const issued = Date.parse(row.issued_at);
        if (issued > cursor) {
          gaps.add(station);
          continue;
        }
        if (issued >= startMs) rows.set(`${issued}:${row.raw_taf}`, row);
        earliest = Math.min(earliest, issued);
      }
      if (earliest !== Infinity) {
        cursor = earliest - 60_000;
      } else {
        // AWC can return 204 between two issuances. Probe earlier without claiming continuity.
        gaps.add(station);
        if (cursor === startMs) break;
        cursor = Math.max(startMs, cursor - HOUR_MS);
      }
    }
    forecasts.push(
      ...[...rows.values()].sort((a, b) => Date.parse(b.issued_at) - Date.parse(a.issued_at)),
    );
    if (stopped) {
      if (cursor < Date.now() - RETENTION_MS) {
        cutoff = true;
        gaps.add(station);
      } else
        continuations.push({
          station_ids: [station],
          as_of: iso(cursor),
          window_start: iso(startMs),
        });
    }
  }
  ctx.signal.throwIfAborted();
  const notice = [
    'AWC snapshots can miss multiple issues in the same minute.',
    gaps.size &&
      'History has unresolved gaps. Hourly probes across empty or non-advancing snapshots can miss brief issuances.',
    cutoff && 'AWC retention cut off older history. Expired snapshots cannot be retried.',
    stopped,
    continuations.length && 'Retry each continuation separately. The starting bulletin may repeat.',
  ]
    .filter(Boolean)
    .join(' ');
  return { forecasts, gaps: [...gaps], continuations, notice };
}
