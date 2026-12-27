/**
 * @fileoverview Regional aviation context from NWS discussions and Alaska forecasts.
 * @module mcp-server/tools/definitions/aviation-get-area-forecast.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { alaskaRegions, fetchAreaForecast } from '@/services/aviation-weather/area-forecast.js';

/** Fetch the current text for one forecast office, station or Alaska region. */
export const aviationGetAreaForecast = tool('aviation_get_area_forecast', {
  title: 'Get aviation discussion or Alaska area forecast',
  description:
    'Get regional context when a TAF is unavailable. Choose office or station_id for an NWS aviation discussion from the past six hours, or alaska_region for an Alaska area forecast. Regional products do not replace a terminal forecast.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    office: z
      .string()
      .regex(/^[a-zA-Z]{4}$/, 'Use a four-letter issuing office such as KBYZ or PAJK.')
      .optional()
      .describe(
        'NWS discussion issuer such as KBYZ or PAJK. Use four ASCII letters in either case.',
      ),
    station_id: z
      .string()
      .regex(
        /^[a-zA-Z0-9]{4}$/,
        'Use a four-character ICAO ID such as K00U. Resolve US IATA/FAA codes with aviation_find_stations.',
      )
      .optional()
      .describe(
        'Four-character station ID within NWS coverage, e.g. K00U. Resolves its forecast office.',
      ),
    alaska_region: z
      .enum(alaskaRegions)
      .optional()
      .describe('Alaska region for a text area forecast from AWC.'),
  }),
  inputAliases: { cwa: 'office', region: 'alaska_region', icao: 'station_id' },
  output: z.object({
    product: z
      .enum(['aviation_discussion', 'alaska_area_forecast'])
      .describe('AWC product retrieved.'),
    office: z.string().optional().describe('NWS issuing office for an aviation discussion.'),
    station_id: z.string().optional().describe('Requested station for an office lookup.'),
    alaska_region: z
      .enum(alaskaRegions)
      .optional()
      .describe('Requested region for an Alaska area forecast.'),
    issue_time: z
      .string()
      .nullable()
      .describe('UTC issue time from the WMO heading, null if the date cannot be established.'),
    text: z.string().describe('Verbatim AWC bulletin including whitespace and line breaks.'),
  }),
  errors: [
    {
      reason: 'missing_location',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No selector was provided.',
      recovery: 'Provide one office, station_id or alaska_region.',
    },
    {
      reason: 'conflicting_location',
      code: JsonRpcErrorCode.ValidationError,
      when: 'More than one selector was supplied.',
      recovery: 'Choose only one of office, station_id or alaska_region.',
    },
    {
      reason: 'unknown_office',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The office is outside the NWS discussion roster.',
      recovery: 'Use an NWS issuing office such as KBYZ, or provide station_id instead.',
      thrownBy: 'service',
    },
    {
      reason: 'station_position_unknown',
      code: JsonRpcErrorCode.NotFound,
      when: 'AWC could not establish the requested station position.',
      recovery: 'Check the station with aviation_find_stations or specify its issuing office.',
      thrownBy: 'service',
    },
    {
      reason: 'unsupported_point',
      code: JsonRpcErrorCode.NotFound,
      when: 'NWS points has no mapped discussion office for the station.',
      recovery: 'Specify a known NWS office or try aviation_get_taf for terminal coverage.',
      thrownBy: 'service',
    },
    {
      reason: 'no_area_forecast',
      code: JsonRpcErrorCode.NotFound,
      when: 'AWC returned HTTP 204 for the requested product.',
      severity: 'notice',
      recovery: 'Retry later or check aviation_get_taf for a terminal forecast.',
      thrownBy: 'service',
    },
  ],
  handler(input, ctx) {
    const { office, station_id, alaska_region } = input;
    if ([office, station_id, alaska_region].filter(Boolean).length > 1)
      throw ctx.fail('conflicting_location');
    if (office) return fetchAreaForecast({ office: office.toUpperCase() }, ctx);
    if (station_id) return fetchAreaForecast({ station_id: station_id.toUpperCase() }, ctx);
    if (alaska_region) return fetchAreaForecast({ alaska_region }, ctx);
    throw ctx.fail('missing_location');
  },
  format: ({ product, office, station_id, alaska_region, issue_time, text }) => {
    const heading = [
      product,
      office,
      station_id,
      alaska_region,
      `issue_time ${issue_time ?? 'unknown'}`,
    ]
      .filter(Boolean)
      .join(' · ');
    let width = 3;
    for (const run of text.matchAll(/~+/g)) width = Math.max(width, run[0].length + 1);
    const fence = '~'.repeat(width);
    return [{ type: 'text', text: `${heading}\n\n${fence}\n${text}\n${fence}` }];
  },
});
