/**
 * @fileoverview METAR remarks AWC decoded into numeric observations.
 * @module services/aviation-weather/metar-remarks
 */
import { z } from '@cyanheads/mcp-ts-core';

const sources = {
  sea_level_pressure_hpa: 'slp',
  pressure_tendency_3h_hpa: 'presTend',
  temp_max_6h_c: 'maxT',
  temp_min_6h_c: 'minT',
  temp_max_24h_c: 'maxT24',
  temp_min_24h_c: 'minT24',
  precip_1h_in: 'precip',
  precip_3h_in: 'pcp3hr',
  precip_6h_in: 'pcp6hr',
  precip_24h_in: 'pcp24hr',
  snow_depth_in: 'snow',
} as const;

/** AWC omits individual readings, including some unchanged tendencies. */
export type RawRemarks = Partial<Record<(typeof sources)[keyof typeof sources], number | null>>;

const precip = (hours: number) =>
  z.number().optional().describe(`Precipitation over ${hours} h in inches. 0.005 denotes a trace.`);

/** Only reported values are present, with no inferred zeros. */
export const MetarRemarksSchema = z
  .object({
    sea_level_pressure_hpa: z
      .number()
      .optional()
      .describe('Sea-level pressure in hPa, distinct from the altimeter setting.'),
    pressure_tendency_3h_hpa: z
      .number()
      .optional()
      .describe(
        'Signed pressure change over 3 h in hPa. An omitted change may be unchanged or unreported.',
      ),
    temp_max_6h_c: z.number().optional().describe('Maximum temperature over 6 h in °C.'),
    temp_min_6h_c: z.number().optional().describe('Minimum temperature over 6 h in °C.'),
    temp_max_24h_c: z.number().optional().describe('Maximum temperature over 24 h in °C.'),
    temp_min_24h_c: z.number().optional().describe('Minimum temperature over 24 h in °C.'),
    precip_1h_in: precip(1),
    precip_3h_in: precip(3),
    precip_6h_in: precip(6),
    precip_24h_in: precip(24),
    snow_depth_in: z.number().optional().describe('Snow depth in inches.'),
  })
  .nullable()
  .describe('Numeric readings decoded by AWC from remarks, or null when none are available.');

const keys = MetarRemarksSchema.unwrap().keyof().options;

/** Preserve AWC trace values and explicit zeros without parsing free-text remarks. */
export function metarRemarks(raw: RawRemarks): z.infer<typeof MetarRemarksSchema> {
  let readings: z.infer<typeof MetarRemarksSchema> = null;
  for (const key of keys) {
    const reading = raw[sources[key]];
    if (typeof reading === 'number' && Number.isFinite(reading)) {
      readings ??= {};
      readings[key] = reading;
    }
  }
  return readings;
}
