/**
 * @fileoverview Query independent CONUS and Alaska AIRMET products.
 * @module mcp-server/tools/definitions/aviation-get-airmets
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { continuationNotice, pageResults } from '@/mcp-server/tools/result-page.js';
import {
  AirmetCoverageSchema,
  AirmetSchema,
  airmetHazards,
  forecastHours,
} from '@/services/aviation-weather/airmet-products.js';
import { getAviationWeatherService } from '@/services/aviation-weather/aviation-weather-service.js';
import { isBboxOrdered } from '@/services/aviation-weather/bbox.js';

/** Retrieve current Alaska advisories and one CONUS forecast slice. */
export const aviationGetAirmets = tool('aviation_get_airmets', {
  title: 'Get Aviation AIRMETs',
  description:
    'Get CONUS graphical AIRMET forecast snapshots and current Alaska AIRMET advisories from the NWS Aviation Weather Center. Filter by product, hazard or ordered bbox, and select a CONUS forecast hour. Coverage is limited to the contiguous US and Alaska. Check per-source coverage and partial before interpreting an empty result; G-AIRMET snapshots apply to a single forecast time.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    product: z
      .enum(['all', 'gairmet', 'airmet'])
      .default('all')
      .describe(
        'gairmet selects CONUS snapshots, airmet selects current Alaska advisories, and all fetches both independently.',
      ),
    forecast_hour: z
      .literal(forecastHours)
      .optional()
      .describe(
        'CONUS forecast hour from the selected forecast package. Defaults to 0 when CONUS is selected. Omit for Alaska-only requests.',
      ),
    hazard: z
      .enum(airmetHazards)
      .optional()
      .describe(
        'Select a hazard across both products. FREEZING LEVEL is CONUS-only and includes individual and multiple freezing levels. Output keeps source-native hazard codes.',
      ),
    bbox: z
      .object({
        minLat: z
          .number()
          .min(-90)
          .max(90)
          .describe('Southern boundary latitude in decimal degrees.'),
        minLon: z
          .number()
          .min(-180)
          .max(180)
          .describe('Western boundary longitude in decimal degrees.'),
        maxLat: z
          .number()
          .min(-90)
          .max(90)
          .describe('Northern boundary latitude in decimal degrees.'),
        maxLon: z
          .number()
          .min(-180)
          .max(180)
          .describe('Eastern boundary longitude in decimal degrees.'),
      })
      .optional()
      .describe(
        'Ordered geographic bounds. Matches a geometry part by its envelope, with antimeridian-aware source geometry.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Zero-based start among the selected rows in deterministic output order.'),
    limit: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Maximum rows on this page. Omit to return all remaining matches.'),
  }),
  output: z.object({
    airmets: z
      .array(AirmetSchema)
      .describe('Forecast snapshots and validity-window advisories on this page.'),
    coverage: z
      .array(AirmetCoverageSchema)
      .describe('Coverage of each requested product before paging.'),
    forecast_hour: z
      .literal(forecastHours)
      .nullable()
      .describe('Effective CONUS request hour, or null for Alaska-only searches.'),
    partial: z
      .boolean()
      .describe(
        'True when a selected source failed, its draw may be capped, or missing data prevents a complete assessment.',
      ),
  }),
  enrichment: {
    total: z.number().describe('Matches in the available draw before paging.'),
    nextOffset: z.number().optional().describe('Next offset when more matches remain.'),
    truncated: z.boolean().describe('Whether matches remain after this page.'),
    notice: z.string().optional().describe('Coverage, empty-result or continuation guidance.'),
  },
  errors: [
    {
      reason: 'invalid_bbox',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The bounding box bounds are inverted.',
      recovery: 'Use ordered bounds or separate date line boxes.',
    },
    {
      reason: 'forecast_hour_not_applicable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A forecast hour was provided for the Alaska-only selection.',
      recovery: 'Remove forecast_hour or select the CONUS product.',
    },
    {
      reason: 'hazard_not_supported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Freezing level was requested in Alaska only.',
      recovery: 'Select the CONUS product for freezing levels.',
    },
    {
      reason: 'airmet_sources_failed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'No applicable AIRMET source established coverage.',
      recovery: 'Retry the affected product or check AWC directly.',
    },
  ],
  async handler(input, ctx) {
    const { product, hazard, forecast_hour, bbox, offset, limit } = input;
    if (bbox && !isBboxOrdered(bbox)) throw ctx.fail('invalid_bbox');
    if (product === 'airmet' && forecast_hour !== undefined)
      throw ctx.fail('forecast_hour_not_applicable');
    if (product === 'airmet' && hazard === 'FREEZING LEVEL') throw ctx.fail('hazard_not_supported');
    const { rows, coverage, forecastHour } = await getAviationWeatherService().fetchAirmets(
      {
        product,
        hazard,
        forecastHour: forecast_hour,
        bbox,
      },
      ctx,
    );
    if (!coverage.some((source) => source.status === 'ok')) {
      const details = coverage.map(
        (row) =>
          `${row.source} (${row.status}). Upstream rows ${row.upstream_rows ?? 'unknown'}, unreadable ${row.unreadable ?? 'unknown'}, unlocated ${row.unlocated ?? 'unknown'}, unknown hazard ${row.unknown_hazard ?? 'unknown'}, upstream capped ${row.upstream_capped ?? 'unknown'}.${row.message ? ` ${row.message}` : ''}`,
      );
      throw ctx.fail(
        'airmet_sources_failed',
        ['No applicable AIRMET source established coverage.', ...details].join('\n'),
        { coverage },
      );
    }
    const partial = coverage.some(
      (source) =>
        source.status === 'failed' ||
        source.upstream_capped === true ||
        (source.unreadable ?? 0) > 0 ||
        (source.unlocated ?? 0) > 0 ||
        (source.unknown_hazard ?? 0) > 0,
    );
    const ordered = rows
      .map((row) => ({ row, key: JSON.stringify(row) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map(({ row }) => row);
    const page = pageResults(ordered, offset, limit);
    const notices: string[] = [];
    if (page.nextOffset !== undefined) {
      notices.push(continuationNotice(page.nextOffset));
    }
    if (coverage.some((source) => source.upstream_capped === true)) {
      notices.push(
        'An AWC draw reached its row cap. Paging cannot recover upstream-withheld records.',
      );
    }
    if (rows.length === 0) {
      notices.push(
        partial
          ? 'No matches were established within the available coverage. Some data could not be assessed.'
          : 'No AIRMETs matched the selected products and filters.',
      );
    } else if (page.rows.length === 0) {
      notices.push('The offset is past the last match in the available draw.');
    }
    ctx.enrich({
      total: rows.length,
      truncated: page.nextOffset !== undefined,
      ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
      ...(notices.length ? { notice: notices.join(' ') } : {}),
    });
    return { airmets: page.rows, coverage, forecast_hour: forecastHour ?? null, partial };
  },
});
