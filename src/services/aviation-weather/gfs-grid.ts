/**
 * @fileoverview Route subsets on the cyclic GFS quarter-degree grid.
 * @module services/aviation-weather/gfs-grid
 */
export type Point = { lat: number; lon: number };
export type Grid = { west: number; south: number; width: number; height: number; nodes: Point[] };
export type Forecast = { runMs: number; leadHours: number };

/** Canonical longitude is [-180, 180), including the shared date-line node. */
export function snap(point: Point): Point {
  const lat = Math.round(point.lat * 4) / 4;
  const lon = Math.round(point.lon * 4) / 4;
  return { lat: lat === 0 ? 0 : lat, lon: ((lon + 540) % 360) - 180 };
}

/** Remove the largest gap so both the date line and Greenwich can lie inside a subset. */
function envelope(nodes: Point[]): Grid {
  const lons = nodes.map((p) => p.lon).sort((a, b) => a - b);
  let west = Math.min(...lons);
  let prior = Math.max(...lons) - 360;
  let gap = 0;
  for (const lon of lons) {
    const size = lon - prior;
    if (size > gap) {
      gap = size;
      west = lon;
    }
    prior = lon;
  }
  const lats = nodes.map((p) => p.lat);
  const south = Math.min(...lats);
  return {
    west,
    south,
    width: 1 + (360 - gap) * 4,
    height: 1 + (Math.max(...lats) - south) * 4,
    nodes,
  };
}

/** Minimize extra cells per merge. Keep nearby routes together and split distant clusters
 * to avoid a global download while allowing time for another cycle if needed.
 */
export function routeGrids(nodes: Point[]): Grid[] {
  const groups = nodes.map((p) => envelope([p]));
  while (groups.length > 1) {
    let best: { i: number; j: number; grid: Grid; cost: number } | undefined;
    for (const [i, a] of groups.entries()) {
      for (const [j, b] of groups.entries()) {
        if (j <= i) continue;
        const grid = envelope([...a.nodes, ...b.nodes]);
        const cells = grid.width * grid.height;
        if (cells > 180_000) continue;
        const cost = cells - a.width * a.height - b.width * b.height;
        if (!best || cost < best.cost) best = { i, j, grid, cost };
      }
    }
    if (!best || (groups.length <= 3 && best.cost > 25_000)) break;
    groups[best.i] = best.grid;
    groups.splice(best.j, 1);
  }
  return groups;
}
