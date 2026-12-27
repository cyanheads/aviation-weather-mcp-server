/**
 * @fileoverview Shared bounding-box validation helper for the AWC tools.
 * Lives apart from the service module so the pure predicate stays importable in
 * handler tests that fully mock the service singleton.
 * @module services/aviation-weather/bbox
 */

/**
 * True when a bounding box has correctly-ordered bounds — `minLat <= maxLat`
 * and `minLon <= maxLon`. A degenerate (zero-area) box is ordered; an inverted
 * box is not. Shared by every tool that accepts a bbox so inverted input is
 * rejected before it reaches the upstream API or client-side filters.
 */
export function isBboxOrdered(bbox: GeographicBbox): boolean {
  return bbox.minLat <= bbox.maxLat && bbox.minLon <= bbox.maxLon;
}

/** Ordered bounds in decimal degrees. */
export interface GeographicBbox {
  maxLat: number;
  maxLon: number;
  minLat: number;
  minLon: number;
}

/** Enclose the requested area at AWC's six-decimal limit. Circle searches use a coarser candidate box before the exact distance check. */
export function awcBbox(box: GeographicBbox, decimals: 4 | 6 = 6): string {
  function outward(value: number, direction: -1 | 1) {
    const nearest = Number(value.toFixed(decimals));
    if ((nearest - value) * direction >= 0) return nearest;
    return Number((nearest + direction / 10 ** decimals).toFixed(decimals));
  }
  return [
    outward(box.minLat, -1),
    outward(box.minLon, -1),
    outward(box.maxLat, 1),
    outward(box.maxLon, 1),
  ].join(',');
}

/** Bounding-envelope intersection; consecutive vertices cross the date line by their shortest arc. */
export function intersectsGeometryEnvelope(
  bbox: GeographicBbox,
  points: { lat: number; lon: number }[],
): boolean {
  let minLat = 90;
  let maxLat = -90;
  let minLon = Number.POSITIVE_INFINITY;
  let maxLon = Number.NEGATIVE_INFINITY;
  let previousRaw = 0;
  let unwrapped = 0;
  let first = true;
  for (const point of points) {
    let delta = point.lon - previousRaw;
    if (delta > 180) delta -= 360;
    else if (delta < -180) delta += 360;
    unwrapped = first ? point.lon : unwrapped + delta;
    first = false;
    previousRaw = point.lon;
    minLon = Math.min(minLon, unwrapped);
    maxLon = Math.max(maxLon, unwrapped);
    minLat = Math.min(minLat, point.lat);
    maxLat = Math.max(maxLat, point.lat);
  }
  if (maxLat < bbox.minLat || minLat > bbox.maxLat) return false;
  const firstShift = Math.ceil((minLon - bbox.maxLon) / 360);
  const lastShift = Math.floor((maxLon - bbox.minLon) / 360);
  return firstShift <= lastShift;
}
