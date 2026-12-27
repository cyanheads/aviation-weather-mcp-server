/**
 * @fileoverview Query independent CONUS and Alaska AIRMET products.
 * @module mcp-server/tools/definitions/aviation-get-airmets
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { continuationNotice, pageResults, pageSizeNotice } from '@/mcp-server/tools/result-page.js';
import {
  AirmetCoverageSchema,
  AirmetSchema,
  airmetHazards,
  forecastHours,
} from '@/services/aviation-weather/airmet-products.js';
import { getAviationWeatherService } from '@/services/aviation-weather/aviation-weather-service.js';
import { isBboxOrdered } from '@/services/aviation-weather/bbox.js';
import { HistoryAnchorSchema } from '@/services/aviation-weather/history-anchor.js';

/** Keep source punctuation literal. CommonMark folds line breaks inside code spans. */
function literal(value: string | number | null): string {
  if (typeof value !== 'string') return String(value);
  const text = /[\r\n\0\\]/.test(value) ? JSON.stringify(value) : value;
  if (!text.includes('`') && text === text.trim()) return `\`${text}\``;
  const width = text.match(/`+/g)?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0;
  const fence = '`'.repeat(width + 1);
  return `${fence} ${text} ${fence}`;
}

function formatGeometry(geometry: z.infer<typeof AirmetSchema>['geometry']): string {
  if (!geometry) return 'Geometry null';
  const lines = [`${geometry.type} (lat,lon)`];
  function part(label: string, positions: [number, number][]) {
    lines.push(`${label}: ${positions.map(([lon, lat]) => `${lat},${lon}`).join(' → ')}`);
  }
  if (geometry.type === 'LineString' || geometry.type === 'MultiLineString') {
    const paths = geometry.type === 'LineString' ? [geometry.coordinates] : geometry.coordinates;
    for (const [index, path] of paths.entries()) part(`Line ${index + 1}`, path);
  } else {
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    for (const [p, rings] of polygons.entries()) {
      for (const [r, ring] of rings.entries()) part(`Polygon ${p + 1} ring ${r + 1}`, ring);
    }
  }
  return lines.join('  \n');
}

/** Retrieve Alaska advisories and one CONUS forecast slice. */
export const aviationGetAirmets = tool('aviation_get_airmets', {
  title: 'Get Aviation AIRMETs',
  description:
    'Get CONUS graphical AIRMET forecasts and Alaska AIRMET advisories from the NWS Aviation Weather Center. Omit as_of for current data or supply a UTC anchor within 30 days. The anchor selects a CONUS forecast package and Alaska validity intervals. The CONUS snapshot time depends on forecast_hour and can differ from as_of. Filter by product, hazard or ordered bbox. Check per-source coverage and partial before interpreting an empty result.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    as_of: HistoryAnchorSchema.optional(),
    product: z
      .enum(['all', 'gairmet', 'airmet'])
      .default('all')
      .describe(
        'gairmet selects CONUS snapshots, airmet selects Alaska advisories, and all fetches both independently.',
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
    as_of: z
      .string()
      .optional()
      .describe('UTC reference time for the AWC archive selection. Absent for current results.'),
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
    notice: z
      .string()
      .optional()
      .describe(
        'Coverage, empty-result and paging guidance, including a size hint above 40 AIRMETs without a limit.',
      ),
  },
  errors: [
    {
      reason: 'future_as_of',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The historical reference time is in the future.',
      recovery: 'Use a UTC timestamp at or before the current time.',
      thrownBy: 'service',
    },
    {
      reason: 'outside_retention',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The anchor is older than 30 days or AWC rejected it under archive retention and no applicable source was readable.',
      recovery:
        'Use a UTC timestamp within the past 30 days and choose a more recent time if AWC rejects the anchor.',
      thrownBy: 'service',
    },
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
    const { product, hazard, forecast_hour, bbox, offset, limit, as_of } = input;
    if (bbox && !isBboxOrdered(bbox)) throw ctx.fail('invalid_bbox');
    if (product === 'airmet' && forecast_hour !== undefined)
      throw ctx.fail('forecast_hour_not_applicable');
    if (product === 'airmet' && hazard === 'FREEZING LEVEL') throw ctx.fail('hazard_not_supported');
    const { rows, coverage, forecastHour } = await getAviationWeatherService().fetchAirmets(
      {
        product,
        asOf: as_of,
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
      notices.push(
        as_of === undefined
          ? continuationNotice(page.nextOffset)
          : `Repeat the same filters and as_of ${as_of} with offset: ${page.nextOffset} to continue. Each page re-queries AWC for that anchor. Paging cannot recover rows withheld by AWC.`,
      );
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
    if (limit === undefined && page.rows.length > 40) {
      notices.push(
        pageSizeNotice(page.rows.length, 'AIRMETs', [
          product === 'all' &&
            hazard !== 'FREEZING LEVEL' &&
            (forecast_hour === undefined ? 'product' : 'product=gairmet'),
          !hazard && 'hazard',
          !bbox && 'bbox',
        ]),
      );
    }
    ctx.enrich({
      total: rows.length,
      truncated: page.nextOffset !== undefined,
      ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
      ...(notices.length ? { notice: notices.join(' ') } : {}),
    });
    return {
      ...(as_of === undefined ? {} : { as_of }),
      airmets: page.rows,
      coverage,
      forecast_hour: forecastHour ?? null,
      partial,
    };
  },
  format: ({ airmets, forecast_hour, partial, as_of, coverage }) => {
    const sections = [
      `**${airmets.length} AIRMETs** · forecast_hour ${forecast_hour} · partial ${partial}${as_of === undefined ? '' : ` · as_of ${as_of}`}`,
    ];
    for (const c of coverage) {
      sections.push(
        `${c.source} (${c.status}) · upstream_rows ${c.upstream_rows} · unreadable ${c.unreadable} · unlocated ${c.unlocated} · unknown_hazard ${c.unknown_hazard} · upstream_capped ${c.upstream_capped}${c.message ? ` · ${literal(c.message)}` : ''}`,
      );
    }
    for (const row of airmets) {
      const lines = [
        `**${row.source} · ${literal(row.hazard)}** · base ${literal(row.base)} · top ${literal(row.top)} (ft or source reference)`,
      ];
      if (row.source === 'gairmet') {
        lines.push(
          `product ${literal(row.product)} · tag ${literal(row.tag)} · forecast_hour ${row.forecast_hour}`,
          `valid_at ${row.valid_at} · issued_at ${row.issued_at} · expires_at ${row.expires_at}`,
          `severity ${literal(row.severity)} · frequency ${literal(row.frequency)} · status ${literal(row.status)} · due_to ${literal(row.due_to)}`,
          `freezing_level_base ${literal(row.freezing_level_base)} · freezing_level_top ${literal(row.freezing_level_top)} · contour_level ${literal(row.contour_level)}`,
        );
      } else {
        lines.push(
          `region ${literal(row.region)} · zone ${literal(row.zone)} · valid_from ${row.valid_from} · valid_to ${row.valid_to}`,
        );
      }
      lines.push(formatGeometry(row.geometry));
      sections.push(lines.join('  \n'));
    }
    return [{ type: 'text', text: sections.join('\n\n') }];
  },
});
