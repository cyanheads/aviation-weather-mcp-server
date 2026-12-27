/**
 * @fileoverview Supplementary airport variation and runway data for named stations.
 * @module services/aviation-weather/station-airports
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import type { NormalizedStation, StationRunway } from './types.js';

const RunwaySchema = z.object({
  id: z.string().nullish(),
  dimension: z.string().nullish(),
  surface: z.string().nullish(),
  alignment: z.number().nullish(),
});

const AirportsSchema = z.array(
  z.object({
    icaoId: z.string(),
    source: z.string().nullish(),
    magdec: z.string().nullish(),
    runways: z.array(RunwaySchema).nullish(),
  }),
);

function dimensionFeet(value: string | undefined): number | null {
  const digits = value?.trim();
  if (!digits || !/^\d+$/.test(digits)) return null;
  const feet = Number(digits);
  return Number.isSafeInteger(feet) ? feet : null;
}

function normalizeRunway(runway: z.infer<typeof RunwaySchema>): StationRunway {
  const dimensions = runway.dimension?.split(/[xX×]/, 3);
  const pair = dimensions?.length === 2 ? dimensions : undefined;
  return {
    id: runway.id ?? null,
    surface: runway.surface ?? null,
    length_ft: dimensionFeet(pair?.[0]),
    width_ft: dimensionFeet(pair?.[1]),
    // Neither source nor country establishes whether this is true or magnetic.
    alignment_deg: runway.alignment ?? null,
  };
}

function magneticVariation(source: string | null | undefined) {
  if (source == null) return null;
  const match = /^(\d+(?:\.\d+)?)([EW])$/.exec(source);
  const parsedDegrees =
    source === '0' ? 0 : match ? Number(match[1]) * (match[2] === 'W' ? -1 : 1) : null;
  const degrees = parsedDegrees !== null && Number.isFinite(parsedDegrees) ? parsedDegrees : null;
  return { degrees, source };
}

/** Enrich only resolved airport IDs in one request bounded to three seconds including body reading. */
export async function enrichStationAirports(
  stations: NormalizedStation[],
  baseUrl: string,
  timeoutMs: number,
  ctx: Context,
  onUnavailable?: () => void,
): Promise<NormalizedStation[]> {
  const ids = [
    ...new Set(
      stations.flatMap((station) => (station.icao_id ? [station.icao_id.toUpperCase()] : [])),
    ),
  ];
  if (ids.length === 0) return stations;
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(3_000)]);
  try {
    const response = await fetchWithTimeout(
      `${baseUrl}/airport?ids=${encodeURIComponent(ids.join(','))}&format=json`,
      Math.min(timeoutMs, 3_000),
      ctx,
      { signal },
    );
    let text: string;
    try {
      text = response.status === 204 ? '[]' : await response.text();
    } catch (cause) {
      // Body transport failures are native errors on both supported runtimes.
      const transportError =
        cause instanceof Error && 'code' in cause
          ? cause
          : cause instanceof Error
            ? cause.cause
            : undefined;
      const transportCode =
        transportError instanceof Error && 'code' in transportError
          ? transportError.code
          : undefined;
      if (
        typeof transportCode !== 'string' ||
        !['UND_ERR_SOCKET', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT'].includes(
          transportCode,
        )
      )
        throw cause;
      throw serviceUnavailable('AWC airport response could not be read.', undefined, {
        cause,
      });
    }
    signal.throwIfAborted();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw serviceUnavailable('AWC airport response was not JSON.', undefined, {
        cause,
      });
    }
    const airports = AirportsSchema.safeParse(parsed);
    if (!airports.success) throw serviceUnavailable('AWC airport response failed validation.');
    const byIcao = new Map<string, (typeof airports.data)[number]>();
    for (const airport of airports.data) {
      const id = airport.icaoId.toUpperCase();
      const prior = byIcao.get(id);
      if (!prior || (prior.source !== 'FAA' && airport.source === 'FAA')) byIcao.set(id, airport);
    }
    return stations.map((station) => {
      const airport = station.icao_id && byIcao.get(station.icao_id.toUpperCase());
      if (!airport) return station;
      return {
        ...station,
        magnetic_declination: magneticVariation(airport.magdec),
        runways: airport.runways?.map(normalizeRunway) ?? null,
      };
    });
  } catch (error) {
    ctx.signal.throwIfAborted();
    const operational =
      (signal.aborted &&
        (error === signal.reason ||
          (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)))) ||
      (error instanceof McpError &&
        (error.data?.errorSource === 'FetchHttpError' ||
          [
            JsonRpcErrorCode.InvalidParams,
            JsonRpcErrorCode.NotFound,
            JsonRpcErrorCode.ServiceUnavailable,
            JsonRpcErrorCode.RateLimited,
            JsonRpcErrorCode.Timeout,
            JsonRpcErrorCode.Unauthorized,
            JsonRpcErrorCode.Forbidden,
          ].includes(error.code)));
    if (!operational) throw error;
    onUnavailable?.();
    return stations;
  }
}
