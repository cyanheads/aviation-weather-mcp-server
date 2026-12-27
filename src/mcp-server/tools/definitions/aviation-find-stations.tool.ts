/**
 * @fileoverview Tool to resolve airport/weather stations by identifier, bounding box, or US state.
 * @module mcp-server/tools/definitions/aviation-find-stations
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { formatDegrees } from '@/mcp-server/tools/format-degrees.js';
import {
  cappedLimitSchema,
  clampResultLimit,
  continuationNotice,
  pageResults,
} from '@/mcp-server/tools/result-page.js';
import { stationArray, stationBatch, submittedLimit } from '@/mcp-server/tools/station-batch.js';
import { getAviationWeatherService } from '@/services/aviation-weather/aviation-weather-service.js';
import { AWC_MAX_ROWS, isUpstreamCapped } from '@/services/aviation-weather/awc-limits.js';
import { isBboxOrdered } from '@/services/aviation-weather/bbox.js';
import { STATION_ALIAS_CODE } from '@/services/aviation-weather/station-snapshot.js';
import { isSupportedState } from '@/services/aviation-weather/supported-states.js';
import type { NormalizedStation } from '@/services/aviation-weather/types.js';

/** Bounding box schema shared across tools. */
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
  .describe('Geographic bounding box for spatial queries.');

/** An exact-ID miss covers the registry. A completed alias miss covers US entries. */
function unresolvedStationNotice(missing: string[]): string {
  const aliasShaped = missing.filter((id) => STATION_ALIAS_CODE.test(id));
  const notCarried = missing.filter((id) => !STATION_ALIAS_CODE.test(id));
  const lines: string[] = [];
  if (notCarried.length > 0) {
    lines.push(
      `Not present in the AWC station registry: ${notCarried.join(', ')}. The registry does not list every station, so this says nothing about whether the site exists. Search by bbox or state to find nearby reporting stations.`,
    );
  }
  if (aliasShaped.length > 0) {
    lines.push(
      `No exact registry ID or published US IATA/FAA alias matched: ${aliasShaped.join(', ')}. Use the station's ICAO ID or search by bbox if you know its location outside US alias coverage.`,
    );
  }
  return lines.join(' ');
}

/**
 * The paging order: `icao_id` ascending, rows carrying none
 * last, ties broken by the registry `id` ascending.
 *
 * Stations carry no natural rank, so a limit without a defined order returns a
 * different subset each call for the same query. Ordering on the registry `id`
 * alone gives one and is useless: a live California draw holds 270 rows of
 * which 49 are identifier-less NDBC sites, and the numeric ids many of them
 * carry sort ahead of every `K***` airport, so the first ten rows were ten
 * buoys with no identifier and no data products — nothing a caller can hand to
 * `aviation_get_metar`, and no way to see why, since decision 22 keeps `id` out
 * of the output. Leading on `icao_id` puts airports on the first page and
 * leaves the identifier-less rows reachable at the tail rather than dropped.
 *
 * `id` stays as the tiebreak because it is unique and present on every row,
 * which is what makes the order total — `icao_id` is null across those 49 rows
 * and cannot separate them. Both are compared by code unit rather than by
 * locale, so the order cannot move with the runtime's collation.
 */
function byStationIdentifier(a: NormalizedStation, b: NormalizedStation): number {
  if (a.icao_id !== b.icao_id) {
    if (a.icao_id == null) return 1;
    if (b.icao_id == null) return -1;
    return a.icao_id < b.icao_id ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Distinguish paging from upstream coverage.
 */
function pageNotice(shown: number, matched: number, offset: number, capped: boolean): string {
  const scope = capped
    ? `${matched} station(s) that matched inside the capped draw`
    : `${matched} matching station(s)`;
  return `The requested offset and limit returned ${shown} of ${scope} starting at offset ${offset}, ordered by ICAO identifier ascending with identifier-less stations last. That is not the upstream cap: every station counted here was examined.`;
}

/**
 * Stations past which an area search that set no `limit` is told the lever
 * exists. It is the largest multiple of 10 whose `structuredContent` fits the
 * framework's 24,000-byte overflow budget at the heaviest measured per-station
 * cost — see decision 36 in docs/design.md.
 */
const SIZE_NOTICE_THRESHOLD = 100;

/**
 * The size lever, for an area result that is large only because the call set
 * no `limit`. It names the order a limit selects under, since that order —
 * not the geography — decides which stations a bounded result keeps.
 */
function sizeNotice(shown: number): string {
  return `This result returned ${shown} stations because no limit was set. Setting limit bounds the response without changing the area searched, keeping the first stations by ICAO identifier ascending, with identifier-less stations last.`;
}

/**
 * Recovery guidance for a request the registry rejected, branched on the mode
 * that built the query. The catch that raises this reads a classification
 * rather than a mode, so a single hint would advise a bbox caller about
 * `station_ids` entries they never sent.
 */
function upstreamRejectionHint(mode: 'station_ids' | 'bbox' | 'state'): string {
  if (mode === 'station_ids') {
    return 'Each station_ids token must be one identifier with no embedded space or separator other than commas between tokens. To search by location use bbox or state instead.';
  }
  if (mode === 'bbox') {
    return 'The bounding box this call sent was refused rather than answered. Retry with a smaller box, or name the stations directly with station_ids.';
  }
  return 'The complete state registry could not be read. Retry the state search, use an explicit bbox, or name the stations directly with station_ids.';
}

/**
 * Recovery guidance for a search that resolved to nothing, branched on the mode
 * for decision 28's reason: the contract entry has to hold for every mode, and a
 * single hint would tell an area search to "use bbox or state" — the mode it is
 * already in.
 */
function notFoundHint(mode: 'station_ids' | 'bbox' | 'state'): string {
  if (mode === 'station_ids') {
    return "Check the station's registry ID (for airports, usually its ICAO ID). Three-character IATA/FAA alias lookup covers US stations. Use bbox or state to discover identifiers by location.";
  }
  if (mode === 'bbox') {
    return 'The registry lists no station inside this bounding box. Widen the box, or name the stations directly with station_ids.';
  }
  return 'The registry returned no station for this state. Search the same area with an explicit bbox, or name the stations directly with station_ids.';
}

export const aviationFindStations = tool('aviation_find_stations', {
  title: 'Find Aviation Weather Stations',
  description:
    'Resolve airports and weather reporting stations by exact registry ID or published US IATA/FAA alias, or discover stations within a bounding box or US state. Returns identifiers, coordinates, elevation and data types (METAR, TAF, SYNOP, etc.). Named lookups also return published magnetic variation and runways when available. Exact registry IDs include ICAO, buoy and mesonet IDs. Alias lookup returns every US match after an exact miss. Provide exactly one of station_ids, bbox, or state. limit caps the response for bbox and state searches without changing the area searched.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    station_ids: stationArray(
      'aviation_find_stations',
      z
        .string()
        // Not the four-character pattern the weather tools use: the registry
        // carries buoys and mesonet sites with no ICAO, IATA, or FAA
        // identifier at all, so a shape constraint would reject a working
        // search. Empty and whitespace-only are the only rejectable entries.
        .regex(/\S/, 'Each station_ids entry must not be empty or whitespace-only.')
        .describe('One station identifier or comma-separated identifiers (e.g., KSEA,KJFK).'),
    ).describe(
      'Supply up to maxItems identifiers after splitting commas and trimming. Empty tokens are rejected. The first 20 distinct identifiers are checked. Retry unprocessed IDs separately. Exact registry IDs take precedence (e.g., KSEA, K0S9, NUET2). After an exact miss, three ASCII letters or digits (e.g., SEA, 0S9) are checked against published US IATA and FAA aliases. Use bbox to discover stations by location outside US alias coverage.',
    ),
    bbox: BboxSchema.optional(),
    state: z
      .string()
      .length(2)
      .optional()
      .describe(
        'Two-letter USPS code for one of the 50 US states or DC (e.g., "WA") to list all stations in that jurisdiction. US territories are not supported — use bbox for those.',
      ),
    limit: cappedLimitSchema().describe(
      `Maximum stations to return from offset. The served maximum is ${AWC_MAX_ROWS} when limit is supplied. Only for bbox or state. Omit to return all remaining matches.`,
    ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Zero-based start among matching stations ordered by ICAO identifier ascending, identifier-less stations last. Only for bbox or state. Use nextOffset to continue over the currently available draw.',
      ),
  }),
  output: z.object({
    stations: z
      .array(
        z
          .object({
            icao_id: z
              .string()
              .nullable()
              .describe(
                'ICAO station ID, 4 uppercase letters or digits (e.g., KSEA, K0S9), or null if not assigned.',
              ),
            iata_id: z.string().nullable().describe('IATA 3-letter code, or null if not assigned.'),
            faa_id: z.string().nullable().describe('FAA identifier, or null if not assigned.'),
            alias_matches: z
              .array(
                z
                  .object({
                    code: z.string().describe('Requested alias, retaining its first spelling.'),
                    fields: z
                      .array(z.enum(['iataId', 'faaId']))
                      .describe('Published AWC fields that matched.'),
                  })
                  .describe('A requested alias and the registry fields that matched it.'),
              )
              .optional()
              .describe('Published US aliases that resolved to this station after an exact miss.'),
            name: z.string().describe('Human-readable site name.'),
            lat: z.number().describe('Latitude in decimal degrees.'),
            lon: z.number().describe('Longitude in decimal degrees.'),
            elevation_ft: z
              .number()
              .nullable()
              .describe(
                'Station elevation in feet MSL. 0 is a sea-level site; null means no elevation is on file upstream, so it is unknown.',
              ),
            state: z
              .string()
              .describe('US state abbreviation, or empty string for non-US stations.'),
            country: z.string().describe('Country code or name.'),
            data_types: z
              .array(z.string().describe('An available data type (e.g., "METAR", "TAF", "SYNOP").'))
              .describe('List of data products available at this station.'),
            magnetic_declination: z
              .object({
                degrees: z
                  .number()
                  .nullable()
                  .describe(
                    'Source-published magnetic variation in degrees, east positive and west negative; null for unrecognized source syntax.',
                  ),
                source: z
                  .string()
                  .describe(
                    'Exact magdec string from the AWC airport record; no epoch is supplied.',
                  ),
              })
              .nullable()
              .optional()
              .describe(
                'Published airport magnetic variation for named lookups; null when absent, unavailable, or an area search. Not a current geomagnetic model.',
              ),
            runways: z
              .array(
                z
                  .object({
                    id: z
                      .string()
                      .nullable()
                      .describe('Published runway or helipad ID, e.g. 16C/34C or H1.'),
                    length_ft: z
                      .number()
                      .nullable()
                      .describe('Published length in feet, or null if unknown.'),
                    width_ft: z
                      .number()
                      .nullable()
                      .describe('Published width in feet, or null if unknown.'),
                    surface: z.string().nullable().describe('AWC surface code as published.'),
                    alignment_deg: z
                      .number()
                      .nullable()
                      .describe(
                        'Raw alignment in degrees, or null if unknown. AWC does not specify true or magnetic north. Do not compare directly with METAR or TAF winds, which use true north.',
                      ),
                  })
                  .describe('One published runway or helipad.'),
              )
              .nullable()
              .describe(
                'Named lookups use one airport record for both variation and runways, preferring FAA over other sources. An empty array means none listed. Null for area searches or unavailable data.',
              ),
          })
          .describe('An aviation weather reporting station.'),
      )
      .describe('Matching stations.'),
  }),
  errors: [
    {
      reason: 'invalid_station_ids',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Comma-separated station_ids contain an empty token or expand beyond the advertised maxItems.',
      recovery: 'Stay within maxItems after splitting commas and remove empty tokens.',
    },
    {
      reason: 'station_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No queried ID matched a station, or the bbox or state search found none.',
      // An identifier the registry does not list is an ordinary answer to a
      // lookup, not an incident.
      severity: 'notice',
      // The hint the throw site sends is branched on the search mode — see
      // `notFoundHint`. This entry states the mode-agnostic form.
      recovery:
        'Check the registry ID or US alias for named lookups. Widen a bounding box or replace a state search with an explicit bounding box.',
    },
    {
      reason: 'alias_lookup_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The US snapshot could not check eligible aliases and no exact station resolved.',
      recovery: 'Retry station_ids, use exact registry IDs, or search by bounding box.',
      retryable: true,
    },
    {
      reason: 'missing_search_criteria',
      code: JsonRpcErrorCode.ValidationError,
      when: 'None of station_ids, bbox, or state was provided.',
      recovery:
        'Provide at least one of: station_ids (array of IDs), bbox (lat/lon bounds), or state (2-letter US state abbreviation).',
    },
    {
      reason: 'conflicting_location',
      code: JsonRpcErrorCode.ValidationError,
      when: 'More than one of station_ids, bbox, or state was provided.',
      recovery:
        'Provide exactly one location mode per call. Use station_ids for registry IDs or US aliases, or use bbox or state to discover stations by location.',
    },
    {
      reason: 'invalid_bbox',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The bounding box is inverted — minLat > maxLat or minLon > maxLon.',
      recovery:
        'Ensure minLat <= maxLat and minLon <= maxLon. Swap the inverted min/max coordinates and retry.',
    },
    {
      reason: 'invalid_state',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The state code is not one of the 50 US states or DC.',
      recovery:
        'Use a USPS two-letter code for one of the 50 US states or DC (e.g., WA, TX, DC). US territories such as PR, VI, GU, MP, and AS are not supported — their stations carry no state value upstream, so search them with bbox instead.',
    },
    {
      reason: 'conflicting_limit',
      code: JsonRpcErrorCode.ValidationError,
      when: 'limit was provided together with station_ids, where the caller has already named the set.',
      recovery:
        'Drop limit to look up named identifiers, or replace station_ids with bbox or state to run an area search the limit can bound.',
    },
    {
      reason: 'conflicting_offset',
      code: JsonRpcErrorCode.ValidationError,
      when: 'offset was provided together with station_ids.',
      recovery:
        'Drop offset to resolve every named station, or use bbox or state to page through an area search.',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The AWC station registry rejected the request as malformed rather than answering it.',
      // The hint the throw site actually sends is branched on the search mode —
      // see `upstreamRejectionHint`. This entry states the mode-agnostic form,
      // which is what a client reading the catalog ahead of a call can act on.
      recovery:
        'Check station_ids tokens for embedded spaces or unsupported separators, or retry with a bounding box covering the area you meant.',
    },
  ],

  enrichment: {
    truncated: z
      .boolean()
      .describe(
        'True when the upstream draw hit the AWC row cap, so stations inside the search area are missing from this result. False affirms the area was drawn in full, which a count alone cannot establish.',
      ),
    shown: z
      .number()
      .describe(
        'Stations in this result, counted after any client-side state filter and request pagination.',
      ),
    limited: z
      .boolean()
      .optional()
      .describe(
        'True when the limit withheld matches at or after the requested offset. Present only when the call supplied a limit. Upstream coverage is reported separately.',
      ),
    matched: z
      .number()
      .optional()
      .describe(
        'Stations that matched this query before paging. Present when offset was supplied or limit withheld matches. If upstream was truncated, this counts matches in the capped draw.',
      ),
    nextOffset: z
      .number()
      .int()
      .optional()
      .describe('Offset for the next page when more matches remain in the available draw.'),
    cap: z
      .number()
      .optional()
      .describe(
        'The upstream row maximum that was applied to the draw. Present only on a truncated result.',
      ),
    upstreamRows: z
      .number()
      .optional()
      .describe(
        'Rows AWC returned before the client-side state filter ran. Present only on a truncated state query the filter then narrowed, where the post-filter count sits below the cap and so cannot reveal the truncation on its own.',
      ),
    requested: z
      .array(z.string().describe('A station identifier as requested.'))
      .optional()
      .describe(
        'Station identifiers this call asked for, spelled as the caller wrote them and in the order given. Present only on a station_ids lookup — the bbox and state modes ask for an area, not a list.',
      ),
    returned: z
      .array(z.string().describe('A requested identifier that resolved to a station.'))
      .optional()
      .describe(
        'Requested identifiers that resolved, spelled as the caller wrote them rather than as upstream returned them. Deduplicated the way upstream deduplicates: a repeated or differently-cased identifier appears once, under its first spelling. Present only on a station_ids lookup.',
      ),
    unprocessed: z
      .array(z.string().describe('A distinct identifier to retry.'))
      .optional()
      .describe(
        'Station IDs beyond the lookup capacity, in request order. Absent when every ID was checked.',
      ),
    partial: z
      .boolean()
      .optional()
      .describe(
        'True when an ID was deferred or a requested identifier was unresolved or its alias check could not run. False affirms every requested identifier resolved. Use this flag to assess coverage because case variants and duplicate IDs collapse, and one alias can match multiple stations. Present only on a station_ids lookup.',
      ),
    missing: z
      .array(z.string().describe('A requested identifier that resolved to no station.'))
      .optional()
      .describe(
        'Requested identifiers with no exact match and no matching US alias when eligible. Deduplicated like returned. Absent when none are missing.',
      ),
    unchecked_aliases: z
      .array(z.string().describe('A requested alias whose snapshot lookup was unavailable.'))
      .optional()
      .describe('Exact misses whose US alias check could not run, deduplicated like returned.'),
    notice: z
      .string()
      .optional()
      .describe(
        `Guidance for bbox row caps, paging and clamped limits, area results above ${SIZE_NOTICE_THRESHOLD} stations with no limit or offset, unresolved identifiers, or unavailable magnetic variation and runways. State snapshots are complete and never reach the stationinfo row cap. A failed airport lookup does not invalidate station identity.`,
      ),
  },

  enrichmentTrailer: {
    truncated: { label: 'Truncated at the upstream row cap' },
    shown: { label: 'Stations returned' },
    cap: { label: 'Upstream row maximum' },
    upstreamRows: { label: 'Rows drawn before the state filter' },
    limited: { label: 'Limited by the request' },
    matched: { label: 'Stations matched before the limit' },
    nextOffset: { label: 'Next offset' },
    requested: { render: (ids) => `**Requested:** ${ids?.join(', ')}` },
    returned: { render: (ids) => `**Resolved:** ${ids?.join(', ')}` },
    missing: { render: (ids) => `**Resolved to nothing:** ${ids?.join(', ')}` },
    unchecked_aliases: { render: (ids) => `**US aliases not checked:** ${ids?.join(', ')}` },
    unprocessed: { render: (ids) => `**Unprocessed:** ${ids?.join(', ')}` },
    partial: { label: 'Partial result' },
  },

  async handler(input, ctx) {
    // Whitespace around an identifier is not a caller error worth failing a
    // batch over, and upstream will not tolerate it: `ids=KSEA ,KJFK` answers
    // HTTP 400 and loses both stations. Trimmed once here, so the outgoing
    // query, the reconciliation, and the disclosure all read the same value and
    // no invisible padding travels into the trailer as a caller's "spelling".
    const requested = input.station_ids?.flatMap((id) =>
      id.split(',').map((token) => token.trim()),
    );

    if (!requested?.length && !input.bbox && !input.state) {
      throw ctx.fail(
        'missing_search_criteria',
        'At least one of station_ids, bbox, or state is required.',
      );
    }

    const locationModeCount =
      (requested?.length ? 1 : 0) + (input.bbox ? 1 : 0) + (input.state ? 1 : 0);
    if (locationModeCount > 1) {
      throw ctx.fail('conflicting_location', 'Provide exactly one of station_ids, bbox, or state.');
    }

    if (input.bbox && !isBboxOrdered(input.bbox)) {
      throw ctx.fail(
        'invalid_bbox',
        'Bounding box is inverted: minLat must be <= maxLat and minLon <= maxLon.',
      );
    }

    if (input.state && !isSupportedState(input.state)) {
      throw ctx.fail('invalid_state', `Unsupported state code: ${input.state}.`);
    }

    // A location-mode mistake is reported ahead of this, matching the order the
    // sibling tools use for a filter that belongs to only one mode.
    if (requested?.length && input.limit != null) {
      throw ctx.fail(
        'conflicting_limit',
        'limit bounds an area search and has no effect on a named list of identifiers.',
      );
    }
    if (requested?.length && input.offset !== undefined) {
      throw ctx.fail('conflicting_offset', 'offset applies only to bbox and state searches.');
    }

    const maximum = submittedLimit('aviation_find_stations');
    if (requested && (requested.length > maximum || requested.some((id) => id.length === 0))) {
      throw ctx.fail(
        'invalid_station_ids',
        `station_ids must expand to 1–${maximum} nonempty identifiers. Remove empty tokens.`,
        {
          recovery: {
            hint: `Provide 1–${maximum} identifiers after splitting commas and remove empty tokens.`,
          },
        },
      );
    }
    const batch = requested
      ? stationBatch('aviation_find_stations', requested, ctx.log)
      : undefined;
    const stationIds = batch?.query;

    ctx.log.info('Finding aviation stations', {
      stationIds,
      hasBbox: !!input.bbox,
      state: input.state,
      ...(input.limit != null ? { limit: input.limit } : {}),
    });

    const mode = stationIds?.length ? 'station_ids' : input.bbox ? 'bbox' : 'state';
    const svc = getAviationWeatherService();
    let airportUnavailable = false;
    let uncheckedAliases: string[] = [];
    let stations: NormalizedStation[];
    try {
      stations = await svc.fetchStations(
        {
          ...(stationIds?.length ? { stationIds } : {}),
          ...(input.bbox ? { bbox: input.bbox } : {}),
          ...(input.state ? { state: input.state } : {}),
          onAliasLookupUnavailable: (codes) => {
            uncheckedAliases = codes;
          },
          onAirportUnavailable: () => {
            airportUnavailable = true;
          },
        },
        ctx,
      );
    } catch (error) {
      // AWC answers a request it cannot parse with HTTP 400, which the
      // framework's status ladder classifies InvalidParams and annotates with
      // the endpoint that was called and the body it answered with. Neither
      // belongs in a caller-facing payload, and neither says what to change, so
      // that one code is re-raised as the declared reason carrying a hint. The
      // cause is threaded through, so the upstream detail stays in the logs.
      // Every other classification bubbles as it was — a 5xx is still
      // ServiceUnavailable and an abandoned request is still RequestCancelled.
      if (error instanceof McpError && error.code === JsonRpcErrorCode.InvalidParams) {
        // The classification says nothing about which mode built the query, so
        // the hint is chosen here rather than taken from the contract entry —
        // otherwise a bbox caller is advised about station_ids entries they
        // never sent.
        throw ctx.fail(
          'upstream_rejected',
          `The AWC station registry rejected this request as malformed.${batch?.retry ?? ''}`,
          { ...batch?.deferred, recovery: { hint: upstreamRejectionHint(mode) } },
          { cause: error },
        );
      }
      throw error;
    }

    if (stations.length === 0) {
      if (uncheckedAliases.length) {
        throw ctx.fail(
          'alias_lookup_unavailable',
          `The US station snapshot was unavailable for alias lookup: ${uncheckedAliases.join(', ')}.${batch?.retry ?? ''}`,
          { ...batch?.deferred, unchecked_aliases: uncheckedAliases },
        );
      }
      throw ctx.fail(
        'station_not_found',
        batch?.retry
          ? `No stations matched the queried IDs.${batch.retry}`
          : 'No stations found matching the search criteria.',
        {
          ...batch?.deferred,
          recovery: { hint: notFoundHint(mode) },
        },
      );
    }

    const matched = stations.length;
    const { limit, notice: clampNotice } = clampResultLimit(
      input.limit,
      'aviation_find_stations',
      ctx.log,
    );
    const paging = limit !== undefined || input.offset !== undefined;
    const { rows: shownStations, nextOffset } = pageResults(
      paging ? stations.toSorted(byStationIdentifier) : stations,
      input.offset,
      limit,
    );
    const shown = shownStations.length;
    const limited = limit !== undefined && nextOffset !== undefined;

    // Complete state snapshots are not subject to stationinfo's row cap.
    const drawnRows = matched;
    const capped = mode === 'bbox' && isUpstreamCapped(drawnRows);
    const scope = 'stations inside the box are missing from this result';

    // The cap, the limit, and the size lever are separate disclosures sharing
    // one notice, and every notice writer is last-wins — so each states its own
    // case in turn and the notice is written once. None of them fires on a
    // station_ids lookup, so reconciliation can own its notice independently.
    const notice = [
      capped
        ? `AWC served ${drawnRows} rows for this query, its per-request maximum, so ${scope}. Re-run over smaller bbox quadrants and union the results — a smaller box is the only narrowing lever the stationinfo endpoint offers.`
        : null,
      clampNotice,
      limited || (input.offset ?? 0) > 0
        ? pageNotice(shown, matched, input.offset ?? 0, capped)
        : null,
      nextOffset === undefined ? null : continuationNotice(nextOffset),
      !stationIds?.length && !paging && shown > SIZE_NOTICE_THRESHOLD ? sizeNotice(shown) : null,
    ]
      .filter(Boolean)
      .join(' ');

    if (capped) {
      ctx.enrich.truncated({ shown, cap: AWC_MAX_ROWS, guidance: notice });
    } else {
      ctx.enrich({ truncated: false, shown });
      if (notice) ctx.enrich.notice(notice);
    }

    // A caller who set no limit already knows none applied, so the affirmative
    // `limited: false` is only owed to one who did — where it separates a limit
    // that bit from one that had nothing to withhold.
    if (input.limit != null) ctx.enrich({ limited });
    if (limited || input.offset !== undefined) ctx.enrich({ matched });
    if (nextOffset !== undefined) ctx.enrich({ nextOffset });

    const namedNotices: string[] = [];
    if (batch) {
      const exactIds = new Set(stations.filter((s) => !s.aliasOnly).map((s) => s.id.toUpperCase()));
      const resolvedAliases = new Set(
        stations.flatMap((s) => s.alias_matches?.map(({ code }) => code.toUpperCase()) ?? []),
      );
      const unchecked = new Set(uncheckedAliases.map((id) => id.toUpperCase()));
      const returned: string[] = [];
      const missing: string[] = [];
      // Both lists deduplicate on the same key upstream folds on, so a repeat
      // lands in neither twice: naming one unresolved identifier twice would
      // repeat it in the notice as well.
      const seen = new Set<string>();
      for (const requestedId of batch.processed) {
        const key = requestedId.toUpperCase();
        const aliasEligible = STATION_ALIAS_CODE.test(requestedId);
        const exact = exactIds.has(key);
        // A Unicode token that folds to an ASCII alias must not consume its slot.
        const dedupeKey = exact || aliasEligible ? key : `:${key}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        if (exact || (aliasEligible && resolvedAliases.has(key))) returned.push(requestedId);
        else if (!aliasEligible || !unchecked.has(key)) missing.push(requestedId);
      }
      ctx.enrich({
        requested: batch.requested,
        ...batch.deferred,
        returned,
        partial: missing.length > 0 || uncheckedAliases.length > 0 || !!batch.retry,
      });
      if (missing.length > 0) {
        ctx.enrich({ missing });
        namedNotices.push(unresolvedStationNotice(missing));
      }
      if (uncheckedAliases.length) {
        ctx.enrich({ unchecked_aliases: uncheckedAliases });
        namedNotices.push(
          'The US station snapshot was unavailable for the unchecked aliases. Retry station_ids or provide exact registry IDs.',
        );
      }
    }
    if (airportUnavailable) {
      namedNotices.push(
        'Airport magnetic variation and runways are unavailable because the supplementary AWC airport lookup failed or timed out. Station results remain valid. Retry station_ids to request airport data.',
      );
    }
    if (batch?.retry) namedNotices.push(batch.retry.trim());
    if (namedNotices.length) ctx.enrich.notice(namedNotices.join(' '));

    ctx.log.info('Stations found', { count: shown, matched, drawnRows });
    return { stations: shownStations };
  },

  format: (result) => {
    const lines: string[] = [`**${result.stations.length} station(s) found**\n`];
    for (const s of result.stations) {
      lines.push(`## ${s.name}`);
      const ids = [
        s.icao_id || s.alias_matches ? `ICAO: ${s.icao_id ?? 'unknown'}` : null,
        s.iata_id ? `IATA: ${s.iata_id}` : null,
        s.faa_id ? `FAA: ${s.faa_id}` : null,
      ]
        .filter(Boolean)
        .join(' | ');
      // Some AWC sites (mesonet stations, DC's WASD2) carry no identifier at all.
      if (ids) lines.push(`**IDs:** ${ids}`);
      for (const match of s.alias_matches ?? []) {
        lines.push(`**Matched alias:** ${match.code} (${match.fields.join(', ')})`);
      }
      lines.push(
        `**Location:** ${formatDegrees(s.lat)}, ${formatDegrees(s.lon)} | **Elevation:** ${s.elevation_ft != null ? `${s.elevation_ft} ft` : 'unknown'}`,
      );
      if (s.state || s.country) {
        lines.push(`**Region:** ${[s.state, s.country].filter(Boolean).join(', ')}`);
      }
      // An empty list is the answer for 55 of 139 stations in one live bbox —
      // dropping the line makes it read as products that were simply not shown.
      lines.push(
        `**Data types:** ${s.data_types.length > 0 ? s.data_types.join(', ') : 'none listed'}`,
      );
      if (s.magnetic_declination !== undefined)
        lines.push(
          `**Magnetic variation:** ${s.magnetic_declination === null ? 'unknown' : `${s.magnetic_declination.degrees === null ? 'unknown degrees' : `${s.magnetic_declination.degrees}° (east positive)`}; source: ${s.magnetic_declination.source}`}`,
        );
      if (!s.runways?.length) {
        lines.push(`**Runways:** ${s.runways ? 'none listed' : 'unknown'}`);
        continue;
      }
      lines.push(
        '**Runways:** north reference unknown. Do not compare alignments directly with METAR or TAF winds, which use true north.',
      );
      for (const runway of s.runways) {
        const alignment = runway.alignment_deg === null ? 'unknown' : `${runway.alignment_deg}°`;
        lines.push(
          `- ${runway.id ?? 'unknown'} | ${runway.length_ft ?? 'unknown'} × ${runway.width_ft ?? 'unknown'} ft | surface ${runway.surface ?? 'unknown'} | alignment ${alignment}`,
        );
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
