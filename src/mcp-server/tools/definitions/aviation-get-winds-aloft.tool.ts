/**
 * @fileoverview Point forecasts for cruise winds and temperatures.
 * @module mcp-server/tools/definitions/aviation-get-winds-aloft
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { internalError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getAviationWeatherService } from '@/services/aviation-weather/aviation-weather-service.js';
import { type Point, snap } from '@/services/aviation-weather/gfs-grid.js';
import { windsAt } from '@/services/aviation-weather/gfs-profile.js';
import {
  fetchWinds,
  windAltitude,
  windBatchSize,
  windTime,
  windWindow,
} from '@/services/aviation-weather/gfs-winds.js';

const point = z
  .strictObject({
    lat: z.number().min(-90).max(90).describe('Latitude in decimal degrees.'),
    lon: z.number().min(-180).max(180).describe('Longitude in decimal degrees, east positive.'),
  })
  .describe('Position in decimal degrees.');
const station = z
  .string()
  .regex(
    /^[A-Za-z0-9]{4}$/,
    'Use a 4-character ICAO ID containing ASCII letters or digits (e.g., KSEA, K0S9), in either case. For a US IATA/FAA code, pass it in station_ids to aviation_find_stations and choose the intended station with a reported ICAO ID. Use bbox for discovery outside US alias coverage.',
  )
  .describe('ICAO ID, four ASCII letters or digits, case-insensitive.');
const sample = z
  .object({
    altitude_ft: windAltitude,
    direction_true_deg: z
      .number()
      .nullable()
      .describe('Wind from, degrees true. Null for calm or unavailable winds.'),
    speed_kt: z
      .number()
      .nullable()
      .describe('Wind speed in knots to one decimal place, null without a usable bracket.'),
    temp_c: z
      .number()
      .nullable()
      .describe('Temperature in degrees Celsius, null without a usable bracket.'),
  })
  .describe('Model guidance for one altitude.');

/** Forecast a route at one model time using point or station inputs. */
export const aviationGetWindsAloft = tool('aviation_get_winds_aloft', {
  title: 'Get Winds and Temperatures Aloft',
  description:
    'Get NOAA GFS 0.25° model guidance at the nearest grid nodes for either points or station_ids. Processes the first 10 locations and 10 altitudes. Uses the nearest model step (hourly through forecast hour 120, then three-hourly), trying the previous run if unpublished. Check valid_at and partial. For information only. Obtain an official preflight briefing from an authorized source.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    points: z
      .array(point)
      .min(1)
      .optional()
      .describe(
        'Route points in order, for example [{ "lat": 47.45, "lon": -122.31 }]. Omit station_ids.',
      ),
    station_ids: z
      .array(station)
      .min(1)
      .optional()
      .describe('ICAO station IDs such as KSEA and K0S9. Omit points.'),
    altitudes_ft: z
      .array(windAltitude)
      .min(1)
      .describe(
        'Requested altitudes, 1000–53000 ft. Use MSL below 18000 ft and standard pressure altitude at or above it.',
      ),
    valid_at: windTime.optional(),
  }),
  output: z.object({
    requested_at: z
      .string()
      .describe('Requested forecast validity in UTC, defaulting to the call time.'),
    run_at: z
      .string()
      .nullable()
      .describe('GFS initialization in UTC, null when no grid was sampled.'),
    valid_at: z
      .string()
      .nullable()
      .describe('Actual model validity in UTC, null when no grid was sampled.'),
    previous_cycle: z
      .boolean()
      .describe('The latest cycle was unpublished and the previous one was requested.'),
    partial: z.boolean().describe('Any unresolved station, unavailable sample or deferred input.'),
    locations: z
      .array(
        z
          .object({
            station_id: station.nullable().describe('Uppercase station ID, null for point input.'),
            requested: point
              .nullable()
              .describe('Supplied coordinates or station position, null when unresolved.'),
            sampled: point
              .nullable()
              .describe('Grid node actually sampled, null when unavailable.'),
            status: z
              .enum(['sampled', 'unresolved', 'deadline', 'unavailable'])
              .describe(
                'Sampled profile, unknown station position, exceeded request budget or unavailable model data.',
              ),
            forecasts: z
              .array(sample)
              .describe(
                'Values in altitude order. Missing brackets give null values. Empty if no model grid was sampled.',
              ),
          })
          .describe('Location and sampled vertical profile.'),
      )
      .describe('Processed locations in request order.'),
    altitudes_ft: z.array(windAltitude).describe('Requested altitudes within this batch.'),
    unprocessed_station_ids: z.array(station).describe('Station IDs beyond the batch, for retry.'),
    unprocessed_points: z.array(point).describe('Points beyond the batch, for retry.'),
    unprocessed_altitudes_ft: z
      .array(windAltitude)
      .describe('Altitudes beyond the batch, for retry.'),
  }),
  enrichment: {
    notice: z.string().describe('Model source, coverage gaps, recovery and briefing limitations.'),
  },
  errors: [
    {
      reason: 'location_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Both location selectors were supplied or neither was supplied.',
      recovery: 'Supply exactly one of points or station_ids.',
    },
    {
      reason: 'outside_forecast_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'valid_at is outside the supported window.',
      recovery: 'Use a UTC timestamp within the reported bounds or omit valid_at for now.',
    },
    {
      reason: 'invalid_gfs_grid',
      code: JsonRpcErrorCode.SerializationError,
      when: 'The model subset cannot be verified or decoded.',
      recovery: 'Retry later or consult an authorized aviation weather source.',
      thrownBy: 'service',
    },
    {
      reason: 'gfs_unpublished',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The forecast has not been published for either cycle.',
      recovery: 'Wait for NOAA to publish the forecast and try again.',
      retryable: true,
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    if (input.points && input.station_ids) throw ctx.fail('location_selector');
    const ids = input.station_ids?.slice(0, windBatchSize).map((id) => id.toUpperCase());
    const now = Date.now();
    const target = input.valid_at ? Date.parse(input.valid_at) : now;
    const { min, max } = windWindow(now);
    if (target < min || target > max)
      throw ctx.fail(
        'outside_forecast_window',
        `valid_at must be between ${new Date(min).toISOString()} and ${new Date(max).toISOString()} inclusive.`,
      );
    const deadline = AbortSignal.any([ctx.signal, AbortSignal.timeout(48_000)]);
    deadline.throwIfAborted();
    let requests: { station_id: string | null; requested: Point | null }[];
    if (ids) {
      const positions = await getAviationWeatherService().fetchStationPositions(ids, {
        ...ctx,
        signal: deadline,
      });
      requests = ids.map((station_id) => {
        const p = positions.get(station_id);
        return { station_id, requested: p ? { lat: p.lat, lon: p.lon } : null };
      });
    } else if (input.points)
      requests = input.points
        .slice(0, windBatchSize)
        .map((requested) => ({ station_id: null, requested }));
    else throw ctx.fail('location_selector');
    const altitudes_ft = input.altitudes_ft.slice(0, windBatchSize);
    const nodes = requests.flatMap(({ requested }) => (requested ? [snap(requested)] : []));
    const { profileAt, failure, ...timing } = await fetchWinds(
      nodes,
      target,
      now,
      deadline,
      ctx.signal,
    );
    const locations = requests.map((request) => {
      const sampled = request.requested ? snap(request.requested) : null;
      const profile = sampled && profileAt(sampled);
      if (!profile) {
        if (sampled && !failure) throw internalError('Missing GFS column for a completed grid.');
        return {
          ...request,
          sampled: null,
          status: sampled && failure ? failure : ('unresolved' as const),
          forecasts: [],
        };
      }
      return {
        ...request,
        sampled,
        status: 'sampled' as const,
        forecasts: altitudes_ft.map((ft) => windsAt(profile, ft)),
      };
    });
    const unprocessed_station_ids = input.station_ids?.slice(windBatchSize) ?? [];
    const unprocessed_points = input.points?.slice(windBatchSize) ?? [];
    const unprocessed_altitudes_ft = input.altitudes_ft.slice(windBatchSize);
    const gaps: string[] = [];
    if (
      unprocessed_points.length ||
      unprocessed_station_ids.length ||
      unprocessed_altitudes_ft.length
    )
      gaps.push('Retry unprocessed inputs in batches of up to 10 locations and 10 altitudes.');
    if (locations.some((l) => l.status === 'unresolved'))
      gaps.push(
        'Station positions marked unresolved could not be established. Verify IDs with aviation_find_stations or pass coordinates.',
      );
    if (failure)
      gaps.push('Some model data could not be retrieved. Retry affected locations separately.');
    if (locations.some((l) => l.forecasts.some((f) => f.speed_kt === null)))
      gaps.push(
        'Null speeds and temperatures indicate no usable above-ground bracket, including below model terrain.',
      );
    ctx.enrich.notice(
      [
        'NOAA GFS 0.25° model guidance. Heights below 18000 ft are MSL, higher levels use pressure altitude. For information only. Obtain an official preflight briefing from an authorized source.',
        ...gaps,
      ].join(' '),
    );
    return {
      requested_at: new Date(target).toISOString(),
      ...timing,
      partial: gaps.length > 0,
      locations,
      altitudes_ft,
      unprocessed_station_ids,
      unprocessed_points,
      unprocessed_altitudes_ft,
    };
  },
  format: (result) => [{ type: 'text', text: JSON.stringify(result) }],
});
