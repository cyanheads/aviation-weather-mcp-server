/**
 * @fileoverview Named station input limits and ordered request selection.
 * @module mcp-server/tools/station-batch
 */
import { type ContextLogger, z } from '@cyanheads/mcp-ts-core';
import { createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { STATION_ALIAS_CODE } from '@/services/aviation-weather/station-snapshot.js';

/** Distinct station IDs processed per call, including when larger inputs are accepted. */
export const stationCapacities = {
  aviation_find_stations: 20,
  aviation_get_metar: 10,
  aviation_get_taf: 4,
} as const;
type NamedTool = keyof typeof stationCapacities;

const clampedBatches = createCounter(
  'aviation_weather.station_batch.clamped',
  'Named station requests with deferred identifiers',
);

/** Apply the same limit before and after comma expansion, before deduplication. */
export function submittedLimit(tool: NamedTool) {
  return getServerConfig().awcClampLimits ? 100 : stationCapacities[tool];
}

/** Defer reading configuration until validation or wire schema emission. */
export function stationArray(tool: NamedTool, item: z.ZodString) {
  return z
    .array(item)
    .min(1)
    .check((ctx) => {
      const maximum = submittedLimit(tool);
      if (ctx.value.length > maximum)
        ctx.issues.push({
          code: 'too_big',
          origin: 'array',
          maximum,
          inclusive: true,
          input: ctx.value,
        });
    })
    .meta({
      get maxItems() {
        return submittedLimit(tool);
      },
    })
    .optional();
}

/** Preserve in-cap query duplicates and repeated weather misses. Above capacity
 * only query distinct IDs, retaining all processed occurrences for reconciliation.
 */
export function stationBatch(
  tool: NamedTool,
  requested: string[],
  log: Pick<ContextLogger, 'notice'>,
) {
  const capacity = stationCapacities[tool];
  if (requested.length <= capacity) {
    return { requested, processed: requested, query: requested, retry: '', deferred: {} };
  }

  const query: string[] = [];
  const processed: string[] = [];
  const unprocessed: string[] = [];
  // A non-ASCII token can fold to a valid US alias without being eligible for alias lookup.
  const selected = new Map<string, boolean>();
  for (const id of requested) {
    const key =
      tool === 'aviation_find_stations' && STATION_ALIAS_CODE.test(id)
        ? `alias:${id.toUpperCase()}`
        : id.toUpperCase();
    if (!selected.has(key)) {
      const fits = query.length < capacity;
      selected.set(key, fits);
      if (fits) query.push(id);
      else unprocessed.push(id);
    }
    if (selected.get(key)) processed.push(id);
  }
  let retry = '';
  if (unprocessed.length) {
    retry = ` Retry unprocessed station IDs in station_ids batches of up to ${capacity}: ${unprocessed.join(', ')}.`;
    log.notice('Station batch clamped', { tool, requestedDistinct: selected.size, capacity });
    clampedBatches.add(1, { tool });
  }
  return {
    requested,
    processed,
    query,
    retry,
    deferred: unprocessed.length ? { unprocessed } : {},
  };
}
