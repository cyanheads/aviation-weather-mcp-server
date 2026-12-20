/**
 * @fileoverview Independent CONUS G-AIRMET forecasts and Alaska AIRMET advisories.
 * @module services/aviation-weather/airmet-products
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { isUpstreamCapped } from './awc-limits.js';
import { type GeographicBbox, intersectsGeometryEnvelope } from './bbox.js';
import { historyQuery } from './history-anchor.js';

/** Tool hazard selectors, normalized across the two feeds. */
export const airmetHazards = [
  'MTN OBSCN',
  'SURFACE WIND',
  'LLWS',
  'IFR',
  'ICING',
  'TURBULENCE',
  'FREEZING LEVEL',
] as const;
const airmetSources = ['gairmet', 'airmet'] as const;
/** Forecast snapshots published by each CONUS package. */
export const forecastHours = [0, 3, 6, 9, 12] as const;
type Source = (typeof airmetSources)[number];
type Hazard = (typeof airmetHazards)[number];
type ForecastHour = (typeof forecastHours)[number];

const selector: Record<Hazard, { gairmet?: string; alaska?: string; native: string[] }> = {
  'MTN OBSCN': { gairmet: 'mtn-obs', native: ['MT_OBSC', 'MT-OBSC'] },
  'SURFACE WIND': { gairmet: 'sfc-wind', native: ['SFC_WND', 'SFC-WIND'] },
  LLWS: { gairmet: 'llws', native: ['LLWS'] },
  IFR: { gairmet: 'ifr', alaska: 'ifr', native: ['IFR'] },
  ICING: { gairmet: 'ice', alaska: 'ice', native: ['ICE'] },
  TURBULENCE: { alaska: 'turb', native: ['TURB-HI', 'TURB-LO', 'TURB'] },
  'FREEZING LEVEL': { gairmet: 'fzlvl', native: ['FZLVL', 'M_FZLVL'] },
};

/** The caller has already checked applicability and bbox ordering. */
export interface AirmetParams {
  asOf?: string | undefined;
  bbox?: GeographicBbox | undefined;
  forecastHour?: ForecastHour | undefined;
  hazard?: Hazard | undefined;
  product: Source | 'all';
}

/** Distinct from a wire JSON array or a null/empty body. */
export const airmetNoContent = Symbol('airmet HTTP 204');

const PositionSchema = z
  .tuple([
    z.number().describe('Source longitude in decimal degrees; AWC may unwrap date-line geometry.'),
    z.number().describe('Latitude in decimal degrees.'),
  ])
  .describe('Position in longitude, latitude order.');
const PositionsSchema = z.array(PositionSchema).describe('An intact line or ring.');
const RingsSchema = z
  .array(PositionsSchema)
  .describe('Polygon rings, exterior followed by any holes.');
const GeometrySchema = z
  .union([
    z
      .object({
        type: z.literal('LineString').describe('Single line.'),
        coordinates: PositionsSchema,
      })
      .describe('An intact line.'),
    z
      .object({
        type: z.literal('MultiLineString').describe('Multiple lines.'),
        coordinates: z.array(PositionsSchema).describe('Separate lines.'),
      })
      .describe('Independent lines.'),
    z
      .object({ type: z.literal('Polygon').describe('Single polygon.'), coordinates: RingsSchema })
      .describe('A polygon with its rings.'),
    z
      .object({
        type: z.literal('MultiPolygon').describe('Multiple polygons.'),
        coordinates: z.array(RingsSchema).describe('Separate polygons and their rings.'),
      })
      .describe('Independent polygons.'),
    z.null().describe('Unavailable or unreadable geometry.'),
  ])
  .describe('Source geometry in GeoJSON order, or null when unavailable or unreadable.');

const AltitudeSchema = z
  .union([
    z.number().describe('Altitude in feet.'),
    z.string().describe('Source-native altitude reference.'),
    z.null().describe('Unknown altitude.'),
  ])
  .describe(
    'Numeric altitude in feet, source-native reference such as SFC or FZL, or null when unknown.',
  );

const common = {
  hazard: z.string().nullable().describe('Source-native hazard code, or null when unknown.'),
  base: AltitudeSchema,
  top: AltitudeSchema,
  geometry: GeometrySchema,
};

/** CONUS snapshots and Alaska validity intervals have different temporal contracts. */
export const AirmetSchema = z
  .discriminatedUnion('source', [
    z
      .object({
        source: z.literal('gairmet').describe('CONUS Graphical AIRMET forecast.'),
        ...common,
        tag: z.string().nullable().describe('Source forecast tag.'),
        product: z
          .string()
          .nullable()
          .describe('Native product label, such as SIERRA, TANGO or ZULU.'),
        forecast_hour: z
          .literal(forecastHours)
          .nullable()
          .describe('Forecast hour from the package cycle.'),
        valid_at: z.string().nullable().describe('UTC forecast snapshot time.'),
        issued_at: z.string().nullable().describe('UTC package issuance time.'),
        expires_at: z.string().nullable().describe('UTC package expiry time.'),
        severity: z.string().nullable().describe('Source-native severity code.'),
        frequency: z.string().nullable().describe('Source-native frequency code.'),
        status: z.string().nullable().describe('Source-native forecast status.'),
        due_to: z.string().nullable().describe('Source-native hazard explanation.'),
        freezing_level_base: AltitudeSchema,
        freezing_level_top: AltitudeSchema,
        contour_level: AltitudeSchema.describe(
          'Freezing level along the contour, in feet or as a source-native reference. A closed contour encoded as a polygon gives the level along its boundary. Null when unknown.',
        ),
      })
      .describe('CONUS Graphical AIRMET forecast snapshot.'),
    z
      .object({
        source: z.literal('airmet').describe('Alaska AIRMET advisory.'),
        ...common,
        region: z.string().nullable().describe('Source region code.'),
        zone: z.string().nullable().describe('Source zone name.'),
        valid_from: z.string().nullable().describe('UTC advisory validity start.'),
        valid_to: z.string().nullable().describe('UTC advisory validity end.'),
      })
      .describe('Alaska AIRMET validity-window advisory.'),
  ])
  .describe('An AIRMET-family forecast or advisory.');

/** What was established for one independently queried feed. */
export const AirmetCoverageSchema = z
  .object({
    source: z.enum(airmetSources).describe('Independent upstream product.'),
    status: z
      .enum(['ok', 'failed', 'not_applicable'])
      .describe('Draw availability for this selection.'),
    upstream_rows: z
      .number()
      .nullable()
      .describe('Raw draw count before local filtering, or null when unavailable.'),
    unreadable: z
      .number()
      .nullable()
      .describe('Rows that could not be decoded, or null when unavailable.'),
    unlocated: z
      .number()
      .nullable()
      .describe(
        'Hazard-selected rows with unavailable or unreadable geometry, or null when unavailable.',
      ),
    unknown_hazard: z
      .number()
      .nullable()
      .describe('Rows with an unknown hazard when filtering by hazard, or null when unavailable.'),
    upstream_capped: z
      .boolean()
      .nullable()
      .describe('True when the raw draw hit the AWC row cap, or null when unavailable.'),
    message: z.string().optional().describe('Coverage gap or source applicability explanation.'),
  })
  .describe('The coverage of one AIRMET source.');

type Row = z.infer<typeof AirmetSchema>;
type Coverage = z.infer<typeof AirmetCoverageSchema>;
type Geometry = NonNullable<Row['geometry']>;
type Position = z.infer<typeof PositionSchema>;

const object = z.record(z.string(), z.unknown());
const conus = z.array(z.unknown());
const alaska = z.object({ type: z.literal('FeatureCollection'), features: z.array(z.unknown()) });
const feature = z.object({ type: z.literal('Feature'), properties: object, geometry: z.unknown() });
const conusCoordinates = z.array(
  z.object({
    lon: z.union([z.number(), z.string()]),
    lat: z.union([z.number(), z.string()]),
  }),
);

function string(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function altitude(value: unknown): number | string | null {
  if (typeof value !== 'number') {
    const token = string(value);
    if (token === null || !/^-?\d+$/.test(token.trim())) return token;
  }
  const feet = Number(value) * 100;
  return Number.isFinite(feet) ? feet : null;
}

function time(value: unknown): string | null {
  const stamp =
    typeof value === 'number' ? value * 1000 : typeof value === 'string' ? Date.parse(value) : NaN;
  const date = new Date(stamp);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function samePosition(a: Position | undefined, b: Position | undefined): boolean {
  return a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1];
}

function validPositions(line: Position[], ring: boolean): boolean {
  return (
    line.length >= (ring ? 4 : 2) &&
    (!ring || samePosition(line.at(0), line.at(-1))) &&
    line.every(([, lat]) => Math.abs(lat) <= 90)
  );
}

function geojson(value: unknown): Geometry | null {
  const decoded = GeometrySchema.safeParse(value);
  if (!decoded.success || !decoded.data) return null;
  const shape = decoded.data;
  switch (shape.type) {
    case 'LineString':
      return validPositions(shape.coordinates, false) ? shape : null;
    case 'MultiLineString':
      return shape.coordinates.length &&
        shape.coordinates.every((part) => validPositions(part, false))
        ? shape
        : null;
    case 'Polygon':
      return shape.coordinates.length &&
        shape.coordinates.every((ring) => validPositions(ring, true))
        ? shape
        : null;
    case 'MultiPolygon':
      return shape.coordinates.length &&
        shape.coordinates.every(
          (rings) => rings.length && rings.every((ring) => validPositions(ring, true)),
        )
        ? shape
        : null;
  }
}

function conusGeometry(raw: Record<string, unknown>): Geometry | null {
  const coords = conusCoordinates.safeParse(raw.coords);
  if (
    !coords.success ||
    coords.data.some(({ lon, lat }) => String(lon).trim() === '' || String(lat).trim() === '')
  )
    return null;
  const coordinates = coords.data.map(({ lon, lat }) => [Number(lon), Number(lat)]);
  const kind = raw.geometryType ?? raw.geom;
  if (kind === 'LINE') return geojson({ type: 'LineString', coordinates });
  if (kind === 'AREA') return geojson({ type: 'Polygon', coordinates: [coordinates] });
  return null;
}

function decode(source: Source, value: unknown): Row | null {
  if (source === 'airmet') {
    const decoded = feature.safeParse(value);
    if (!decoded.success) return null;
    const { properties: raw, geometry } = decoded.data;
    const row = {
      source,
      region: string(raw.region),
      zone: string(raw.zone),
      hazard: string(raw.hazard),
      valid_from: time(raw.validTimeFrom),
      valid_to: time(raw.validTimeTo),
      base: altitude(raw.base),
      top: altitude(raw.top),
      geometry: geojson(geometry),
    };
    return Object.values(row)
      .slice(1)
      .some((field) => field !== null)
      ? row
      : null;
  }
  const decoded = object.safeParse(value);
  if (!decoded.success) return null;
  const raw = decoded.data;
  const row = {
    source,
    tag: string(raw.tag),
    product: string(raw.product),
    hazard: string(raw.hazard),
    forecast_hour: forecastHours.find((hour) => hour === raw.forecastHour) ?? null,
    valid_at: time(raw.validTime),
    issued_at: time(raw.issueTime),
    expires_at: time(raw.expireTime),
    severity: string(raw.severity),
    frequency: string(raw.frequency),
    status: string(raw.status),
    due_to: string(raw.due_to),
    base: altitude(raw.base),
    top: altitude(raw.top),
    freezing_level_base: altitude(raw.fzlbase),
    freezing_level_top: altitude(raw.fzltop),
    contour_level: altitude(raw.level),
    geometry: conusGeometry(raw),
  };
  return Object.values(row)
    .slice(1)
    .some((field) => field !== null)
    ? row
    : null;
}

function matchesBox(shape: Geometry, bbox: GeographicBbox): boolean {
  // Polygon holes are not separate areas. Matching uses exterior envelopes.
  const parts =
    shape.type === 'LineString'
      ? [shape.coordinates]
      : shape.type === 'MultiLineString'
        ? shape.coordinates
        : shape.type === 'Polygon'
          ? shape.coordinates.slice(0, 1)
          : shape.coordinates.flatMap((rings) => rings.slice(0, 1));
  return parts.some((part) =>
    intersectsGeometryEnvelope(
      bbox,
      part.map(([lon, lat]) => ({
        // The Adak–Attu polygon uses longitudes such as -190.7. Preserve
        // them on the wire and normalize only for the envelope calculation.
        lon: Math.abs(lon) <= 180 ? lon : (((lon % 360) + 540) % 360) - 180,
        lat,
      })),
    ),
  );
}

function unavailable(
  source: Source,
  status: 'failed' | 'not_applicable',
  message: string,
): Coverage {
  return {
    source,
    status,
    upstream_rows: null,
    unreadable: null,
    unlocated: null,
    unknown_hazard: null,
    upstream_capped: null,
    message,
  };
}

/** Fetch, decode and filter independent feeds without mistaking missing coverage for empty weather. */
export async function fetchAirmetProducts(
  params: AirmetParams,
  baseUrl: string,
  fetchJson: (url: string, context: Context) => Promise<unknown>,
  ctx: Context,
): Promise<{ rows: Row[]; coverage: Coverage[]; forecastHour: ForecastHour | undefined }> {
  const date = historyQuery(params.asOf);
  const sources = params.product === 'all' ? airmetSources : [params.product];
  const filters = params.hazard === undefined ? undefined : selector[params.hazard];
  const forecastHour = params.product !== 'airmet' ? (params.forecastHour ?? 0) : undefined;
  const context = { ...ctx, signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(45_000)]) };
  const outcomes = await Promise.allSettled(
    sources.map(async (source): Promise<{ rows: Row[]; coverage: Coverage }> => {
      if (source === 'airmet' && params.hazard === 'FREEZING LEVEL') {
        return {
          rows: [],
          coverage: unavailable(
            source,
            'not_applicable',
            'No Alaska freezing-level product is served by this endpoint.',
          ),
        };
      }
      const search = new URLSearchParams({ format: source === 'gairmet' ? 'json' : 'geojson' });
      if (source === 'gairmet') search.set('fore', String(forecastHour));
      const token = source === 'gairmet' ? filters?.gairmet : filters?.alaska;
      if (token) search.set('hazard', token);
      const raw = await fetchJson(`${baseUrl}/${source}?${search}${date}`, context);
      const draw =
        raw === airmetNoContent
          ? []
          : source === 'gairmet'
            ? conus.parse(raw)
            : alaska.parse(raw).features;
      const rows: Row[] = [];
      let unreadable = 0;
      let unlocated = 0;
      let unknownHazard = 0;
      for (const value of draw) {
        const row = decode(source, value);
        if (row === null) {
          unreadable++;
          continue;
        }
        if (filters) {
          if (row.hazard === null) {
            unknownHazard++;
            continue;
          }
          if (!filters.native.includes(row.hazard)) continue;
        }
        if (row.geometry === null) unlocated++;
        if (!params.bbox || (row.geometry && matchesBox(row.geometry, params.bbox))) rows.push(row);
      }
      const upstreamCapped = isUpstreamCapped(draw.length);
      const entirelyUnreadable = unreadable > 0 && unreadable === draw.length;
      return {
        rows,
        coverage: {
          source,
          status: entirelyUnreadable ? 'failed' : 'ok',
          upstream_rows: draw.length,
          unreadable,
          unlocated,
          unknown_hazard: unknownHazard,
          upstream_capped: upstreamCapped,
          ...(entirelyUnreadable
            ? { message: 'AWC returned rows, but none could be decoded.' }
            : {}),
        },
      };
    }),
  );
  ctx.signal.throwIfAborted();
  const rows: Row[] = [];
  let retentionError: McpError | undefined;
  const coverage = sources.map((source, index) => {
    const outcome = outcomes[index];
    if (outcome?.status !== 'fulfilled') {
      const error: unknown = outcome?.reason;
      if (
        params.asOf !== undefined &&
        error instanceof McpError &&
        error.data?.reason === 'outside_retention'
      ) {
        retentionError ??= error;
        return unavailable(
          source,
          'failed',
          'AWC rejected the anchor under its archive retention limit. Choose a more recent as_of.',
        );
      }
      return unavailable(
        source,
        'failed',
        'The AWC product could not be read. Retry this product separately.',
      );
    }
    rows.push(...outcome.value.rows);
    return outcome.value.coverage;
  });
  if (retentionError && !coverage.some(({ status }) => status === 'ok')) throw retentionError;
  return { rows, coverage, forecastHour };
}
