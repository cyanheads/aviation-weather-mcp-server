/**
 * @fileoverview Corroborate lone PIREP cloud heights against the matching /SK group.
 * @module services/aviation-weather/pirep-clouds
 */
import type { NormalizedPirepCloudLayer, RawPirep } from './types.js';

/**
 * AWC sometimes puts a lone base in the top slot. Count all occurrences of each
 * cover in order, including explicit tops and bounded layers. A differing count
 * for that cover leaves the association ambiguous.
 */
function skyBases(rawOb: string) {
  const heights = new Map<string, (number | null)[]>();
  const sky = /\/SK(?=\s|FEW|SCT|BKN|OVC|\d)/.exec(rawOb);
  if (!sky || rawOb.slice(0, sky.index).includes('/RM')) return heights;
  const groups =
    rawOb.slice(sky.index + 3).split(/\/(?!\s*(?:FEW|SCT|BKN|OVC|\d|SKC|CLR))/, 1)[0] ?? '';
  const coverPattern = /(FEW|SCT|BKN|OVC)/g;
  let previous = 0;
  for (const occurrence of groups.matchAll(coverPattern)) {
    const cover = occurrence[0];
    const prefix = groups.slice(previous, occurrence.index);
    previous = occurrence.index + cover.length;
    const list = heights.get(cover) ?? [];
    const isolated = !prefix || /[\s/]$/.test(prefix);
    const base =
      isolated && !/TOPS?[\s-]*$/.test(prefix)
        ? /^\s*(\d{3})(?=(?:-(?:TOP\s*)?UNKN)?(?:\s|\/|$))/.exec(groups.slice(previous))
        : null;
    list.push(base ? Number(base[1]) * 100 : null);
    heights.set(cover, list);
  }
  for (const list of heights.values()) list.reverse();
  return heights;
}

/** Keep all AWC layers. A SKC or CLR statement has no vertical extent. */
export function pirepClouds({ clouds, rawOb }: RawPirep): NormalizedPirepCloudLayer[] | null {
  if (!clouds?.length) return null;
  const bases = clouds.some((c) => c.base === 0 && c.top != null && c.top > 0)
    ? skyBases(rawOb)
    : new Map<string, (number | null)[]>();
  const counts = new Map<string, number>();
  for (const { cover } of clouds) counts.set(cover, (counts.get(cover) ?? 0) + 1);
  return clouds.map(({ cover, base, top }) => {
    if (cover === 'SKC' || cover === 'CLR') return { cover, base_ft: null, top_ft: null };
    const heights = bases.get(cover);
    const remaining = counts.get(cover) ?? 0;
    counts.set(cover, remaining - 1);
    if (heights && heights.length !== remaining) bases.delete(cover);
    else if (heights?.pop() === top && base === 0 && top != null && top > 0) {
      return { cover, base_ft: top, top_ft: null };
    }
    return { cover, base_ft: base || null, top_ft: top || null };
  });
}
