/**
 * @fileoverview Current and historical SIGMETs and Center Weather Advisories.
 * @module mcp-server/tools/definitions/aviation-get-advisories
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { formatDegrees } from '@/mcp-server/tools/format-degrees.js';
import { continuationNotice, pageResults, pageSizeNotice } from '@/mcp-server/tools/result-page.js';
import {
  isAdvisoryHazard,
  supportsAdvisoryHazard,
} from '@/services/aviation-weather/advisory-products.js';
import { getAviationWeatherService } from '@/services/aviation-weather/aviation-weather-service.js';
import { isBboxOrdered } from '@/services/aviation-weather/bbox.js';
import { HistoryAnchorSchema } from '@/services/aviation-weather/history-anchor.js';
import type { AdvisorySummary, NormalizedAdvisory } from '@/services/aviation-weather/types.js';

const BboxSchema = z
  .object({
    minLat: z.number().min(-90).max(90).describe('Southern boundary latitude in decimal degrees.'),
    minLon: z
      .number()
      .min(-180)
      .max(180)
      .describe('Western boundary longitude in decimal degrees.'),
    maxLat: z.number().min(-90).max(90).describe('Northern boundary latitude in decimal degrees.'),
    maxLon: z
      .number()
      .min(-180)
      .max(180)
      .describe('Eastern boundary longitude in decimal degrees.'),
  })
  .describe(
    'Ordered geographic bounding box. Matches each geometry part by its bounding envelope, not exact polygon intersection; date-line-crossing source geometry is unwrapped.',
  );

const PolygonPointSchema = z
  .object({
    lat: z.number().describe('Latitude in decimal degrees.'),
    lon: z.number().describe('Longitude in decimal degrees.'),
  })
  .describe('A polygon vertex as a lat/lon coordinate pair.');

/** Fence scanning is a single pass even for a bulletin made entirely of backticks. */
function bulletinBlock(raw: string): string {
  let longest = 0;
  let run = 0;
  for (const character of raw) {
    run = character === '`' ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${raw}\n${fence}`;
}

/** Preserve the established paging keys and separate distinct rows with identical keys. */
function byAdvisory(a: NormalizedAdvisory, b: NormalizedAdvisory): number {
  for (const key of [
    'source',
    'issued_by',
    'series_id',
    'valid_from',
    'valid_to',
    'raw_text',
  ] as const) {
    const left = a[key] ?? '';
    const right = b[key] ?? '';
    if (left !== right) return left < right ? -1 : 1;
  }
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

export const aviationGetAdvisories = tool('aviation_get_advisories', {
  title: 'Get Aviation Advisories',
  description:
    'Get domestic SIGMETs, international SIGMETs (including oceanic products), and Center Weather Advisories from the NWS Aviation Weather Center. Omit as_of for current advisories or supply a UTC anchor for AWC’s point-in-time selection within 30 days. The decoded validity bounds can differ from the printed bulletin when a later issuance supersedes it. Filter by advisory_type, hazard, optional altitude_ft, or ordered bbox. Returns source coverage, decoded hazards/altitudes/movement, multipart geometry, and original bulletins; missing facts stay null. CWA cancellations are excluded and counted. Independent source failures retain healthy results with partial coverage. AIRMET requests are rejected; this tool does not retrieve AIRMETs. Use offset and limit to page through the available matches. Omit limit to return all remaining matches.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    advisory_type: z
      .enum(['sigmet', 'isigmet', 'cwa', 'airmet', 'all'])
      .default('all')
      .describe(
        'Product selection: sigmet is domestic SIGMETs, isigmet is international SIGMETs, cwa is Center Weather Advisories, and all reads all three independently. airmet is rejected with guidance to separate AIRMET products.',
      ),
    hazard: z
      .enum([
        'CONVECTIVE',
        'TURBULENCE',
        'ICING',
        'IFR',
        'TS',
        'MTW',
        'DS',
        'SS',
        'TC',
        'VA',
        'PCPN',
        'UNK',
        'MTN OBSCN',
        'SURFACE WIND',
        'LLWS',
      ])
      .optional()
      .describe(
        'Upstream hazard filter. TS and CONVECTIVE are thunderstorm aliases across every product, retaining source-native output hazards. Domestic also supports TURBULENCE, ICING, IFR. International also supports TURBULENCE, ICING, MTW (mountain wave), DS (duststorm), SS (sandstorm), TC (tropical cyclone), VA (volcanic ash). CWA also supports TURBULENCE, ICING, IFR, PCPN (precipitation), UNK (unknown). Incompatible sources are not_applicable; wholly incompatible selections are rejected. MTN OBSCN, SURFACE WIND and LLWS are not served and are rejected. A hazard-scoped zero says nothing about other hazards.',
      ),
    as_of: HistoryAnchorSchema.optional(),
    bbox: BboxSchema.optional(),
    altitude_ft: z
      .number()
      .min(0)
      .optional()
      .describe(
        'Altitude in feet MSL, rounded to the nearest 100 ft (ties upward). Local selection keeps possible overlaps with the inclusive ±3000 ft band, floored at zero. Open tops cannot exclude higher flights. CWAs with either bound unknown are retained.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'Maximum matches to return from offset. Optional, with no default. Pages are sorted by source, issuer, series, validity and bulletin text.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Zero-based start among selected, ordered advisories. Use nextOffset to continue over the currently available draw.',
      ),
  }),
  output: z.object({
    as_of: z
      .string()
      .optional()
      .describe('UTC reference time for the AWC archive selection. Absent for current results.'),
    advisories: z
      .array(
        z
          .object({
            advisory_type: z.string().describe('Product type: SIGMET, ISIGMET or CWA.'),
            source: z.enum(['sigmet', 'isigmet', 'cwa']).describe('Independent source product.'),
            series_id: z
              .string()
              .nullable()
              .describe('Advisory series identifier, or null when omitted.'),
            hazard: z
              .string()
              .nullable()
              .describe('Source-native hazard type, or null when omitted.'),
            severity: z
              .number()
              .nullable()
              .describe(
                'Source-native domestic severity value, without an inferred intensity scale; null when omitted.',
              ),
            issued_by: z
              .string()
              .nullable()
              .describe('Issuing office ICAO ID or CWSU code; null when omitted.'),
            issued_by_name: z
              .string()
              .nullable()
              .describe('Source-native CWA issuing-office name, or null when unavailable.'),
            tendency: z
              .string()
              .nullable()
              .describe(
                'International source-native tendency token (such as INTSF, WKN, NC), or null when unavailable; future tokens are preserved.',
              ),
            fir_id: z
              .string()
              .nullable()
              .describe('Flight information region identifier, or null when omitted.'),
            fir_name: z
              .string()
              .nullable()
              .describe('Flight information region name, or null when omitted.'),
            qualifier: z
              .string()
              .nullable()
              .describe('Source-native hazard qualifier, or null when omitted.'),
            valid_from: z
              .string()
              .nullable()
              .describe('AWC-decoded validity start in ISO 8601 (UTC), or null when omitted.'),
            valid_to: z
              .string()
              .nullable()
              .describe(
                'AWC-decoded validity end in ISO 8601 (UTC), or null when omitted. It can differ from the printed bulletin when a later issuance supersedes it.',
              ),
            altitude_low_ft: z
              .number()
              .nullable()
              .describe('Lower altitude bound in feet MSL, or null if not specified.'),
            altitude_high_ft: z
              .number()
              .nullable()
              .describe(
                'Decoded upper altitude in feet MSL, or null if unspecified. With altitude_high_open this is a level the top exceeds.',
              ),
            altitude_high_open: z
              .boolean()
              .describe(
                'True when the bulletin places the top above the decoded level. False means no such qualifier was established.',
              ),
            movement: z
              .object({
                direction_deg: z
                  .number()
                  .nullable()
                  .describe(
                    'Domestic source movement direction in degrees true (FROM semantics); null when omitted or international.',
                  ),
                direction_text: z
                  .string()
                  .nullable()
                  .optional()
                  .describe(
                    'International source-native direction text, without converting to domestic FROM-angle semantics; null when omitted.',
                  ),
                speed_kt: z
                  .number()
                  .nullable()
                  .describe('Decoded movement speed in knots, or null when omitted.'),
                stationary: z
                  .boolean()
                  .nullable()
                  .optional()
                  .describe(
                    'International stationarity: true for an explicit unquoted standalone STNR bulletin token, false for non-sentinel decoded direction with positive speed, null otherwise. Sentinel or zero alone is not stationarity; absent for domestic movement.',
                  ),
              })
              .nullable()
              .describe(
                'System movement vector, or null if unavailable. Domestic 180° at zero knots is suppressed when the bulletin gives no movement group.',
              ),
            polygon: z
              .array(PolygonPointSchema)
              .nullable()
              .describe(
                'Single-area compatibility boundary; null for multipart, line or missing geometry.',
              ),
            geometry: z
              .object({
                kind: z
                  .string()
                  .nullable()
                  .describe(
                    'Source-native geometry kind (AREA, AREAS, LINE), or null when omitted.',
                  ),
                parts: z
                  .array(z.array(PolygonPointSchema).describe('One intact source ring or line.'))
                  .describe('Separate rings or lines, never flattened into connecting edges.'),
              })
              .nullable()
              .describe(
                'Decoded source geometry, or null when no complete coordinates can be decoded.',
              ),
            raw_text: z
              .string()
              .nullable()
              .describe(
                'Original bulletin text, preserving line breaks and blank lines; null when omitted.',
              ),
          })
          .describe('An advisory selected by AWC, with source omissions preserved as null.'),
      )
      .describe('Advisories in the selected current or historical draw matching the filters.'),
  }),
  enrichment: {
    altitude_selection: z
      .object({
        requested_ft: z.number().describe('Requested altitude in feet MSL.'),
        level: z.number().describe('Effective integer flight level after nearest-100-ft rounding.'),
        band_low_ft: z
          .number()
          .describe('Inclusive search-band lower bound in feet MSL, clamped to zero.'),
        band_high_ft: z.number().describe('Inclusive search-band upper bound in feet MSL.'),
      })
      .optional()
      .describe('Applied altitude selection; absent when altitude_ft was omitted.'),
    coverage: z
      .array(
        z
          .object({
            source: z.enum(['sigmet', 'isigmet', 'cwa']).describe('Selected source product.'),
            status: z
              .enum(['ok', 'failed', 'not_applicable'])
              .describe(
                'Readable response, unavailable response or unsupported source/hazard pair.',
              ),
            drawn: z
              .number()
              .nullable()
              .describe(
                'Decoded active rows after cancellation removal and product/hazard/altitude selection, before bbox; null for failed or not_applicable sources.',
              ),
            cancelled: z
              .number()
              .nullable()
              .describe(
                'Excluded CWA cancellation notices; zero for readable feeds with none, null when coverage is unavailable.',
              ),
            altitude_filter: z
              .enum(['upstream', 'client'])
              .nullable()
              .describe(
                'Local altitude selection (client), or null when omitted or coverage unavailable. The upstream value is reserved for older results.',
              ),
            altitude_unknown: z
              .number()
              .nullable()
              .describe(
                'Retained rows with either decoded altitude bound unknown, before bbox; not a proven altitude match. Null without altitude selection or available coverage; describes only upstream-returned data.',
              ),
            message: z
              .string()
              .optional()
              .describe('Source failure, skipped-row or applicability explanation.'),
          })
          .describe('One selected source coverage result.'),
      )
      .describe('Coverage of selected sources, independent of bbox and limit.'),
    partial: z
      .boolean()
      .describe(
        'True when a source failed or unreadable rows were skipped; no complete-coverage claim is possible.',
      ),
    drawn: z
      .number()
      .optional()
      .describe(
        'With bbox: decoded active rows after cancellation removal and product/hazard/altitude selection, before geographic filtering; successful sources only.',
      ),
    matched: z
      .number()
      .optional()
      .describe('With bbox: rows intersecting any geometry part, before paging.'),
    returned: z
      .number()
      .optional()
      .describe('With bbox or explicit paging: rows returned after paging.'),
    unlocated: z
      .number()
      .optional()
      .describe('With bbox: drawn rows lacking decoded geometry; not known to be outside the box.'),
    total: z
      .number()
      .optional()
      .describe('With explicit paging: all available matches before applying offset and limit.'),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'With explicit paging: whether matches remain after this page. Check partial separately to gauge source coverage.',
      ),
    nextOffset: z
      .number()
      .int()
      .optional()
      .describe('Offset for the next page when more matches remain in the available draw.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Coverage, filtering, empty-result and paging guidance, including a size hint above 10 advisories without a limit. Failed sources never establish zero coverage.',
      ),
  },

  enrichmentTrailer: {
    nextOffset: { label: 'Next offset' },
    altitude_selection: {
      render: (selection) =>
        selection === undefined
          ? ''
          : `Altitude selection: requested ${selection.requested_ft} ft MSL; FL${selection.level}; ${selection.band_low_ft}–${selection.band_high_ft} ft MSL.`,
    },
    coverage: {
      render: (rows) =>
        rows
          .map(
            (row) =>
              `${row.source}: ${row.status}; drawn ${row.drawn ?? 'not established'}; cancelled ${row.cancelled ?? 'not established'}; altitude_filter ${row.altitude_filter ?? 'not applied or unavailable'}; altitude_unknown ${row.altitude_unknown ?? 'not established'}${row.altitude_unknown ? ' (retained unknown bounds, not proven altitude matches)' : ''}${row.message ? ` — ${row.message}` : ''}`,
          )
          .join('\n'),
    },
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
      when: 'The anchor is outside local retention or AWC rejected it under archive retention and no applicable source was readable.',
      recovery:
        'Use a UTC timestamp within the past 30 days and choose a more recent time if AWC rejects the anchor.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_bbox',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The bounding box is inverted — minLat > maxLat or minLon > maxLon.',
      recovery:
        'Ensure minLat <= maxLat and minLon <= maxLon. Swap the inverted min/max coordinates and retry.',
    },
    {
      reason: 'airmet_not_served',
      code: JsonRpcErrorCode.ValidationError,
      when: 'advisory_type "airmet" was requested, or an unsupported AIRMET-family hazard (MTN OBSCN, SURFACE WIND, LLWS).',
      recovery:
        'Use advisory_type "sigmet", "isigmet", "cwa" or "all" for SIGMET/CWA coverage. AIRMET information lives on separate products this tool does not read: the Graphical AIRMET (G-AIRMET), which replaced the textual AIRMET over the CONUS in January 2025, and Alaska textual AIRMETs. Call aviation_get_airmets for those two products.',
    },
    {
      reason: 'hazard_not_supported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No selected source supports the hazard.',
      recovery:
        'Choose a compatible advisory_type/hazard pair from the input descriptions, or omit the hazard filter.',
    },
    {
      reason: 'advisory_sources_failed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      retryable: true,
      when: 'Every applicable source failed or was unreadable.',
      recovery:
        'Retry later or request one advisory product separately; no weather absence was established.',
    },
  ],
  async handler(input, ctx) {
    if (input.bbox && !isBboxOrdered(input.bbox)) {
      throw ctx.fail(
        'invalid_bbox',
        'Bounding box is inverted: minLat must be <= maxLat and minLon <= maxLon.',
      );
    }

    // Rejected here rather than by narrowing the Zod enum, so the caller
    // receives the typed reason and its recovery instead of a bare -32602.
    if (input.advisory_type === 'airmet') {
      throw ctx.fail(
        'airmet_not_served',
        'advisory_type "airmet" is not served: this tool reads domestic/international SIGMETs and CWAs, not AIRMET products.',
      );
    }

    // Keep unsupported hazards distinct from a successfully observed zero draw.
    if (input.hazard && !isAdvisoryHazard(input.hazard)) {
      throw ctx.fail(
        'airmet_not_served',
        `Hazard "${input.hazard}" is not served: it is an AIRMET-family phenomenon with no counterpart in the selected advisory products.`,
      );
    }

    if (
      input.hazard &&
      input.advisory_type !== 'all' &&
      !supportsAdvisoryHazard(input.advisory_type, input.hazard)
    ) {
      throw ctx.fail(
        'hazard_not_supported',
        `${input.advisory_type} does not support hazard ${input.hazard}.`,
      );
    }

    const asOf = input.as_of;
    ctx.log.info('Fetching advisories', {
      advisoryType: input.advisory_type,
      hazard: input.hazard,
      hasBbox: !!input.bbox,
    });

    const svc = getAviationWeatherService();
    let summary: AdvisorySummary | undefined;
    const selected = await svc.fetchAdvisories(
      {
        advisoryType: input.advisory_type,
        ...(asOf !== undefined ? { asOf } : {}),
        ...(input.hazard ? { hazard: input.hazard } : {}),
        ...(input.bbox ? { bbox: input.bbox } : {}),
        ...(input.altitude_ft !== undefined ? { altitudeFt: input.altitude_ft } : {}),
        onSummary: (value) => {
          summary = value;
        },
      },
      ctx,
    );
    const paging = input.limit !== undefined || input.offset !== undefined;
    const { rows: advisories, nextOffset } = pageResults(
      paging ? selected.toSorted(byAdvisory) : selected,
      input.offset,
      input.limit,
    );

    // The count arrives only when AWC served a readable array, so an undefined
    // one is no draw at all rather than a draw of zero. With nothing observed
    // there is no stage to name, and defaulting it to zero would assert a
    // fair-weather sky the tool never saw.
    if (summary) {
      ctx.enrich({ coverage: summary.coverage, partial: summary.partial });
      if (summary.altitudeSelection) ctx.enrich({ altitude_selection: summary.altitudeSelection });
      const notices =
        asOf === undefined
          ? []
          : [
              'Validity bounds are decoded by AWC and can differ from the original bulletin when a later issuance supersedes it.',
            ];
      const scope = summary.coverage
        .filter((row) => row.status === 'ok')
        .map((row) => row.source)
        .join(', ');
      if (summary.partial)
        notices.push(
          'Coverage is partial; counts describe readable sources only. See coverage for unavailable products or skipped rows.',
        );
      if (!summary.drawn) {
        const decoded = asOf === undefined ? 'active advisories' : 'advisories';
        if (summary.altitudeSelection)
          notices.push(
            `No decoded ${decoded} after altitude selection. Omit altitude_ft to broaden the draw. Counts describe available records only.`,
          );
        notices.push(
          `No decoded ${decoded} in readable sources (${scope})${asOf === undefined ? '' : ` at ${asOf}`}${input.hazard ? ` with hazard ${input.hazard}; this says nothing about other hazards. Drop the hazard filter to broaden the draw.` : '.'}${input.bbox ? ' The bbox is not the cause: the draw was already empty and the bbox never applied.' : ''}`,
        );
      }
      if (input.bbox) {
        ctx.enrich({
          drawn: summary.drawn,
          matched: summary.matched,
          returned: advisories.length,
          unlocated: summary.unlocated,
        });
        const outside = summary.drawn - summary.matched - summary.unlocated;
        if (outside || summary.unlocated)
          notices.push(
            `Readable sources (${scope}) drew ${summary.drawn} after cancellation removal and product/hazard/altitude selection; bbox matched ${summary.matched}, excluded ${outside} located advisory(ies), and left ${summary.unlocated} unlocated (unknown intersection). Widen the bbox or drop it to see the full draw.`,
          );
      }
      if (paging) {
        const total = selected.length;
        const returned = advisories.length;
        ctx.enrich({ total, returned, truncated: nextOffset !== undefined });
        if (nextOffset !== undefined) {
          ctx.enrich({ nextOffset });
          notices.push(
            `Offset and limit returned ${returned} of ${total} available matches starting at offset ${input.offset ?? 0}.`,
            asOf === undefined
              ? continuationNotice(nextOffset)
              : `Repeat the same search and as_of with offset: ${nextOffset} to continue. Each page re-queries AWC for that anchor. Paging cannot recover rows withheld by AWC.`,
          );
        } else if (total > 0 && returned === 0) {
          notices.push('The offset is past the last match in the available draw.');
        }
      }
      if (input.limit === undefined && advisories.length > 10) {
        notices.push(
          pageSizeNotice(advisories.length, 'advisories', [
            input.advisory_type === 'all' &&
              (!input.hazard ||
                summary.coverage.filter((c) => c.status !== 'not_applicable').length > 1) &&
              'advisory_type',
            !input.hazard && 'hazard',
            !input.bbox && 'bbox',
            input.altitude_ft === undefined && 'altitude_ft',
          ]),
        );
      }
      if (notices.length) ctx.enrich.notice(notices.join(' '));
    }

    ctx.log.info('Advisories retrieved', { count: advisories.length, drawnRows: summary?.drawn });
    return { ...(asOf !== undefined ? { as_of: asOf } : {}), advisories };
  },

  format: (result) => {
    const lines: string[] = [
      result.as_of === undefined
        ? `**${result.advisories.length} active advisory(ies)**\n`
        : `**AWC archive at ${result.as_of}: ${result.advisories.length} advisory(ies)**\n`,
    ];
    for (const a of result.advisories) {
      lines.push(
        `## ${a.advisory_type}: ${a.series_id ?? 'not reported'} — ${a.hazard ?? 'not reported'}`,
      );
      lines.push(
        `**Source:** ${a.source} | **FIR:** ${a.fir_id ?? 'not reported'} — ${a.fir_name ?? 'not reported'} | **Qualifier:** ${a.qualifier ?? 'not reported'}`,
      );
      // An omitted source value stays explicitly unknown on both surfaces.
      lines.push(`**Severity:** ${a.severity != null ? a.severity : 'not reported'}`);
      lines.push(
        `**Issued by:** ${a.issued_by ?? 'not reported'} | **Office name:** ${a.issued_by_name ?? 'not reported'} | **Valid:** ${a.valid_from ?? 'not reported'} → ${a.valid_to ?? 'not reported'}`,
      );
      lines.push(`**Tendency:** ${a.tendency ?? 'not reported'}`);

      // A bound the advisory never stated is not SFC or UNL. Those name real
      // conditions — the hazard reaching the ground, or having no top — and
      // asserting either from a null claims what the issuing office did not.
      const altLow =
        a.altitude_low_ft != null ? `${a.altitude_low_ft.toLocaleString()} ft` : 'not specified';
      const altHigh =
        a.altitude_high_ft != null
          ? `${a.altitude_high_open ? 'above ' : ''}${a.altitude_high_ft.toLocaleString()} ft`
          : 'not specified';
      lines.push(`**Altitude:** ${altLow} – ${altHigh}`);

      const movDir =
        a.movement?.direction_deg != null ? `${a.movement.direction_deg}°` : 'unreported direction';
      const movSpd =
        a.movement?.speed_kt != null ? `${a.movement.speed_kt} kt` : 'unreported speed';
      if (
        a.movement &&
        (a.movement.direction_text !== undefined || a.movement.stationary !== undefined)
      ) {
        lines.push(
          `**Movement:** source direction ${a.movement.direction_text ?? 'not reported'}; degrees ${a.movement.direction_deg ?? 'not reported'}; ${movSpd}; ${a.movement.stationary === true ? 'stationary' : `stationary: ${a.movement.stationary === false ? 'false' : 'not reported'}`}`,
        );
      } else lines.push(`**Movement:** ${a.movement ? `${movDir} at ${movSpd}` : 'not reported'}`);

      if (a.polygon && a.polygon.length > 0) {
        const pts = a.polygon
          .map((p) => `${formatDegrees(p.lat)},${formatDegrees(p.lon)}`)
          .join(' → ');
        lines.push(`**Polygon (${a.polygon.length} pts):** ${pts}`);
      } else {
        lines.push('**Polygon:** not available as a single area');
      }
      if (a.geometry) {
        lines.push(`**Geometry kind:** ${a.geometry.kind ?? 'not reported'}`);
        if (
          a.geometry.parts.length === 1 &&
          a.polygon &&
          a.geometry.parts[0]?.length === a.polygon.length &&
          a.geometry.parts[0].every(
            (point, index) =>
              point.lat === a.polygon?.[index]?.lat && point.lon === a.polygon?.[index]?.lon,
          )
        )
          lines.push('**Geometry parts:** one part, identical to Polygon above.');
        else
          for (const [index, points] of a.geometry.parts.entries())
            lines.push(
              `**Geometry part ${index + 1}:** ${points.map((p) => `${formatDegrees(p.lat)},${formatDegrees(p.lon)}`).join(' → ')}`,
            );
      } else lines.push('**Geometry:** not reported');

      lines.push(
        `**Raw text:**\n${a.raw_text === null ? 'not reported' : bulletinBlock(a.raw_text)}`,
      );
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n').trim() }];
  },
});
