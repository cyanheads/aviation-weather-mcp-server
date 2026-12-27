---
name: aviation-weather-guide
description: Use aviation_* tools for regional weather surveys, airport comparisons, and route assessments that need station identity, forecast timing, or incomplete coverage reconciled before drawing conclusions.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.4"
---

## Scope

Use this guide to combine observations, forecasts, pilot reports, and active advisories. METAR, TAF, PIREP, SIGMET/CWA and AIRMET lookups accept a UTC `as_of` within the past 30 days. Include seconds and a trailing `Z`.

## Identifiers

For a US IATA or FAA code, pass the code in `station_ids` to aviation_find_stations. An alias can belong to several stations. Match the location and use the selected station’s reported ICAO ID in weather calls. If its ICAO ID is null, use an area search or select a nearby station with a reported ICAO ID. For international aliases, use a bounding box to discover the registry ID. Check the station’s available products before interpreting a missing TAF.

## Gates

- Before calling a regional survey complete, account for both upstream omissions and response limits. A METAR survey can silently omit lower-priority stations even below the reported row cap. A false truncation flag does not prove every station was included.
- Before reporting no relevant weather, distinguish an empty search from a filter that removed results, missing station data, and incomplete source coverage. State the area, time window, and products actually assessed.
- Before interpreting missing decoded cloud or hazard fields as benign conditions, read the raw report when the distinction matters. An empty cloud array is not itself clear sky; an empty PIREP hazard array is not an explicit negative report.
- Before extending an airport or endpoint assessment to a route, establish which parts of that route the searches covered. Missing route coordinates, forecast timing, or altitude context remain assessment gaps.

## Core chain

Resolve the airport and available products with aviation_find_stations when needed, retrieve observations and forecasts for the resolved station, then reconcile requested stations against those that returned data. Preserve missing stations in the assessment rather than silently comparing only the airports that answered.

When `unprocessed` is present, query those IDs separately before comparing airports. Keep the same time anchor and lookback. `missing` describes attempted lookups with no result. An `unchecked_aliases` entry still needs a registry lookup.

## Workflows

### Regional survey

Use aviation_get_metar and aviation_get_taf with `bbox` or `state` for conditions and forecasts across an area. If an airport has no TAF, check nearby terminals with a bbox. For current NWS coverage, use aviation_get_area_forecast with the station ID. A discussion covers a region and cannot fill the airport’s forecast gap. If an Alaska office lacks an aviation extract, choose the region covering the route from the returned options. Weather state searches use AWC's weather selector. Use aviation_find_stations for registry membership or to identify candidates for named follow-up. Its US state snapshot refreshes on demand after 24 hours.

To continue a limited response, reuse its search arguments and set `offset` to `nextOffset`. Later pages use the currently available draw. Preserve upstream-cap and partial-coverage notices across calls, and account for possible overlap or gaps if the draw changes. A condition filter and paging both operate on available matches. Use smaller boxes to recover geographic omissions or shorter METAR lookbacks with successive earlier anchors to collect separate time windows. Compare timestamps before selecting the latest overlapping METAR.

### Past conditions

Anchor METAR and PIREP lookbacks at the assessment time with `as_of`. A historical TAF lookup selects by issuance time. Check the returned issue time and forecast validity separately, since the forecast may have been issued by the anchor and begin later. Carry a retention rejection or an in-range data gap into the assessment. Pass the same anchor to aviation_get_advisories for SIGMETs and CWAs in force at that instant. AWC can shorten the decoded validity when a newer bulletin replaces an earlier one.

To reconstruct a forecast change, request the named airport’s TAF history with `hours`. Compare issuance times with the bulletin in force at the start. Follow each station’s continuation exactly and deduplicate overlapping bulletins. A missing snapshot between issuances can leave a gap. Current regional products cannot establish what was forecast in the past.

Use that anchor for aviation_get_airmets too. For CONUS, compare the selected forecast’s `valid_at` with the report time. The anchor selects the package and `forecast_hour` selects a slice within it. For Alaska, check the advisory interval instead.

### Airport comparison and route assessment

With direct tool calls, separate current conditions from trends: aviation_get_metar can return several observations per named station. Use their timestamps to select the current reading and retain earlier readings only when evaluating change.

Read aviation_get_taf at the relevant flight time. Start with the prevailing conditions inside `[valid_from, valid_to)`, then report each active TEMPO or PROB overlay, including combined PROB TEMPO, separately. Treat BECMG as a transition until `transition_end`. If that time is unknown, leave the establishment time unresolved. Carry forward prevailing elements unaffected by a conditional change. Retain missing or out-of-validity forecasts as gaps.

Named aviation_find_stations lookups supply source-published airport magnetic_declination when available, with east-positive signed degrees and exact source text. A null value is unknown; a supplementary lookup failure adds a notice without invalidating station identity. The source supplies no epoch, so do not describe this as a current geomagnetic model or apply an airport value to every PIREP report location. Runway alignment is a source value with an unspecified north reference. Confirm the runway end and bearing reference before comparing with a METAR or TAF wind.

For route weather, use route coordinates already known to the task when choosing an area search. The server does not geocode named waypoints. PIREPs near departure and destination alone do not establish conditions between them; sparse or absent reports do not establish smooth or ice-free conditions.

For future winds, sample route positions with aviation_get_winds_aloft. Match each sampled node and model validity to the intended position and leg time. Reuse the same requested time for deferred inputs. Check for a cycle change before combining batches. A missing bracket or an underground level gives no wind estimate. Keep model winds in degrees true separate from magnetic PIREP winds.

Read `altitude_high_open` on advisories before ruling out a flight above the displayed height. A storm top above a level has no stated ceiling. When a PIREP intensity search is incomplete, use smaller areas without the filter and inspect both layers.

Check aviation_get_airmets for the same established route boxes. Select a CONUS forecast hour whose published valid time fits the flight. Alaska AIRMETs carry validity intervals. Freezing-level contours can be open or closed. The reported level applies along the contour, including when AWC encodes it as a polygon. A base reported as FZL is relative to the freezing level. An empty draw provides no coverage for Hawaii.

The user-invoked aviation_preflight_brief prompt supplies its own call sequence and derives searches from the context supplied to it. Review that generated scope before using its output as a route assessment; direct-tool guidance above does not change what the prompt requests. Carry unassessed route segments and flight times into the final summary.
