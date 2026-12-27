/**
 * @fileoverview Supplemental PIREP matching against AWC's documented intensity codes.
 * @module services/aviation-weather/pirep-intensity
 */
import { z } from '@cyanheads/mcp-ts-core';
import type { NormalizedPirep } from './types.js';

const text = z.string().nullish();
const number = z.number().nullish();
/** A damaged supplemental row must not invalidate the requested draw. */
export const SupplementalPirepSchema = z.object({
  rawOb: z.string(),
  obsTime: z.number().min(-8.64e12).max(8.64e12),
  lat: z.number(),
  lon: z.number(),
  icaoId: text,
  acType: text,
  brkAction: text,
  fltLvl: number,
  pirepType: text,
  tbInt1: text,
  tbInt2: text,
  tbType1: text,
  tbType2: text,
  tbFreq1: text,
  tbFreq2: text,
  icgInt1: text,
  icgInt2: text,
  icgType1: text,
  icgType2: text,
  temp: number,
  visib: z.union([z.string(), z.number()]).nullish(),
  wxString: text,
  clouds: z.array(z.object({ cover: z.string(), base: number, top: number })).nullish(),
});

/** One lower draw can recover ranges and second layers missed by AWC's filter. */
export const lowerIntensity = { lgt: undefined, mod: 'lgt', sev: 'mod' } as const;
type Floor = keyof typeof lowerIntensity;

const floor = { lgt: 1, mod: 2, sev: 3 };
const shared = new Map([
  ['LGT', 1],
  ['LGT-MOD', 2],
  ['MOD', 2],
  ['MOD-SEV', 3],
  ['SEV', 3],
]);
const turbulence = new Map(shared)
  .set('SMTH-LGT', 1)
  .set('MOD-EXTM', 3)
  .set('SEV-EXTM', 3)
  .set('EXTM', 3);
const icing = new Map(shared).set('TRC-LGT', 1).set('HVY', 2);

/** Apply the upper endpoint only to recognized codes in the corresponding hazard. */
export function meetsIntensity(report: NormalizedPirep, minimum: Floor): boolean {
  const threshold = floor[minimum];
  return (
    report.turbulence.some(
      ({ intensity }) => (turbulence.get(intensity.trim()) ?? 0) >= threshold,
    ) || report.icing.some(({ intensity }) => (icing.get(intensity) ?? 0) >= threshold)
  );
}
