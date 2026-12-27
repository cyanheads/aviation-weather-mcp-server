<div align="center">
  <h1>@cyanheads/aviation-weather-mcp-server</h1>
  <p><b>Get NWS METARs, TAFs, PIREPs, SIGMETs, CWAs, AIRMETs, regional forecasts and GFS winds aloft via MCP. STDIO or Streamable HTTP.</b>
  <div>8 Tools • 1 Resource • 1 Prompt</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.8.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/aviation-weather-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/aviation-weather-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/aviation-weather-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/aviation-weather-mcp-server/releases/latest/download/aviation-weather-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22aviation-weather-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Faviation-weather-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://aviation-weather.caseyjhand.com/mcp](https://aviation-weather.caseyjhand.com/mcp)

</div>

---

## Overview

Look up stations and runways, compare observations with forecast bulletins, and check pilot reports and advisories along a route. Regional discussions cover gaps in terminal forecasts. NOAA GFS supplies model winds and temperatures aloft.

### Tools

| Tool | Description |
|:-----|:------------|
| `aviation_find_stations` | Resolve airports and weather stations by identifier, bounding box, or US state. Returns ICAO/IATA/FAA IDs, coordinates, elevation, available data types, and runway data on named lookups. |
| `aviation_get_metar` | Get current or historical observations for named airports, a bounding box, or a US state. Returns decoded conditions, flight category, and the raw METAR. |
| `aviation_get_taf` | Get current or historical terminal forecasts, including amendments and named-station issuance history. Compare decoded periods with each raw TAF. |
| `aviation_get_pireps` | Get current or historical pilot reports near an airport or within a bounding box. Returns decoded conditions aloft, aircraft type, and the raw report. |
| `aviation_get_advisories` | Get current or historical domestic/international SIGMETs and Center Weather Advisories. Returns source coverage, hazard, severity, altitude, validity, movement, multipart geometry and original bulletins; omitted facts stay null. |
| `aviation_get_airmets` | Retrieve current or historical CONUS G-AIRMET forecast slices and Alaska AIRMETs with source coverage, altitude references and geometry. |
| `aviation_get_area_forecast` | Read the aviation section of a current NWS forecast discussion or an Alaska area forecast. |
| `aviation_get_winds_aloft` | Sample NOAA GFS forecast wind and temperature at specified positions and altitudes. |

### Prompts

| Prompt | Description |
|:-----|:------------|
| `aviation_preflight_brief` | Structure a preflight weather briefing for a flight, selecting weather calls from the supplied route, altitude and timing and synthesizing a weather-risk summary. |

### Resources

| Resource | Description |
|:---------|:------------|
| `skill://aviation-weather-guide/SKILL.md` | [Aviation weather guide](./skills/aviation-weather-guide/SKILL.md) for regional surveys, airport comparisons, and route assessments, with station identity, forecast timing, and incomplete coverage reconciled before drawing conclusions. |

---

## Capability reference

METARs, TAFs, PIREPs, SIGMET/CWA advisories and AIRMETs accept an optional UTC `as_of` timestamp within the past 30 days. Use `YYYY-MM-DDTHH:mm:ssZ` or `YYYY-MM-DDTHH:mm:ss.sssZ`. Omit the anchor for a current lookup.

For station discovery, METAR and TAF lookups, submit up to 100 `station_ids`. The finder processes the first 20 distinct IDs, METAR the first 10 and TAF the first 4. A deferred ID appears in `unprocessed` and sets `partial` to `true`. Resubmit those IDs with the same weather filters. `missing` covers queried IDs only. Set `AWC_CLAMP_LIMITS=false` to reject oversized batches at the processing limits.

Area METAR and TAF surveys, PIREPs, area station searches, SIGMET/CWA advisories and AIRMETs accept a zero-based `offset` and optional `limit`. Repeat the same query with the returned `nextOffset` to continue. Each call uses the currently available draw, which may change between pages. Paging cannot recover rows AWC withheld. Omitting `limit` returns every remaining match. Explicit limits above 400 are clamped with a notice on METAR and TAF surveys, PIREPs and area station searches. Set `AWC_CLAMP_LIMITS=false` to reject them.

Unlimited results include paging guidance above 10 TAF survey rows, 10 advisories or 40 AIRMETs. These thresholds never cut the result. AWC requests round overly precise bounding boxes outward to six decimal places after checking the original coordinate order.

### `aviation_find_stations` <sub>tool</sub>

- Each call processes up to 20 distinct identifiers. Exact registry IDs take precedence. For a three-character code without an exact match, the finder looks up published IATA and FAA aliases in the US snapshot. A shared code can return several stations.
- Discover stations within a geographic bounding box, or list stations for one of the 50 US states or DC via two-letter USPS code
- Returns `data_types` (METAR, TAF, etc.) so agents can confirm what's available before querying
- A `bbox` search reports when the draw reaches AWC's 400-row cap. Station pages order by ICAO identifier with identifier-less sites last. Named lookups reject `offset` and `limit`.
- Named results distinguish exact IDs, alias matches and unresolved codes. An unavailable alias lookup leaves coverage unknown. Read `alias_matches` on each matched station and `unchecked_aliases` on partial results. When the snapshot is unavailable and no exact station resolved, the tool reports `alias_lookup_unavailable`.
- The finder splits comma-separated entries and trims each token. The same input maximum applies before and after expansion. Empty tokens are invalid.
- State searches select US registry membership from a complete station snapshot refreshed on demand after 24 hours, including offshore and eastern-longitude Alaska records. Expired snapshots are never served after a failed refresh; retry or use `bbox`/`station_ids`. Geographic searches retain the stationinfo endpoint and its row cap
- Named lookups return `magnetic_declination` (signed degrees, east positive, and source text) and `runways` from one airport lookup. AWC gives no epoch for variation. Unrecognized variation syntax retains the original text. Area searches and missing airport records leave both fields null. A failed lookup preserves the station and adds a notice.
- Runway IDs, dimensions in feet, surface codes and raw alignments describe the published runway pair. AWC does not specify the north reference consistently. Verify it independently before comparing an alignment with true METAR or TAF winds.

---

### `aviation_get_metar` <sub>tool</sub>

- Choose one of `station_ids` (up to 10 distinct ICAO IDs processed per call), `bbox`, or `state` (a two-letter US state or DC code). Surveys report the latest drawn observation per station, ordered by station ID. Named lookups return every observation drawn and reject survey filters and paging.
- `hours` is a 1–720 hour lookback ending at `as_of` or the current time. It defaults to one hour. An empty named lookup reports its window. A station may be absent from the registry, lack METAR service, or have no report within that window.
- `flight_category` (for example, `["IFR", "LIFR"]`) filters a survey by each station's latest observation before paging. Unrated observations never match. An empty filtered survey reports the count it examined.
- Either mode can reach the upstream 400-row cap. Shorten the lookback or use successive earlier anchors to recover separate time windows. For bbox surveys, smaller boxes can recover geographic omissions. Treat missing named stations as unresolved when the draw is capped.
- Flight category (VFR/MVFR/IFR/LIFR) returned directly from the AWC API; decodes wind, visibility, present weather, and cloud layers alongside the raw METAR string
- Ceiling reports measured height or indefinite vertical visibility. With no cloud layers, inspect `sky_condition` to distinguish a clear report, an obscuration of unknown height, and missing sky data. A prevailing `M1/4SM` is less than 0.25 statute miles.
- `remarks_decoded` includes available sea-level pressure, three-hour pressure tendency, temperature extremes, precipitation totals and snow depth. An absent tendency can mean unreported or unchanged. AWC encodes trace precipitation as `0.005` inches. The object is null when AWC supplies none of these readings.
- `metar_type` distinguishes routine `METAR` from special `SPECI` observations
- Every batch reports which requested stations came back, naming missing IDs with recovery guidance

---

### `aviation_get_taf` <sub>tool</sub>

- Choose one of `station_ids` (up to 4 distinct ICAO IDs processed per call), `bbox`, or `state` (a two-letter US state or DC code). If a current named lookup has no forecast, try nearby stations by bbox or get regional context from `aviation_get_area_forecast`. Named lookups reject paging.
- METAR and TAF state surveys use AWC's weather selector. Use `aviation_find_stations` for state registry membership.
- An anchored lookup requests AWC's selection by issuance time. The selected forecast can start after the anchor. Check `valid_from` and `valid_to` before interpreting its periods.
- For named stations, set `hours` to 1–30 for the forecast valid at the start plus available issuances through `as_of` or now. Read `gaps` and `partial`. The walk stops at 40 requests or its deadline. Pass each entry in `continuations` back unchanged to preserve the exact start. An empty snapshot, an archive cutoff or multiple bulletins in the same minute can limit reconstruction.
- Structured periods preserve change groups and probabilities. `transition_end` is when a BECMG transition is expected to finish. Decoded fields include altimeter pressure in hPa, separately timed temperature extrema, and icing/turbulence layers with their source intensity codes and available altitude bounds. An unreported intensity is `null`, including when AWC decodes a layer but omits its intensity.
- Each forecast includes source remarks. `amended` is true for a recognized AMD header or a standalone `AMD` remark. Without that evidence it is false on a recognized header and null on an unrecognized one. `AMD NOT SKED` does not signal an amendment.
- Forecast obscurations keep their layer and carry the vertical visibility into them, rather than reading as clear sky; `sky_condition` distinguishes an unamended period from a stated clear sky
- Text the upstream decoder left undecoded — often a fourth cloud layer — is surfaced per period in `not_decoded` rather than dropped
- Low-level wind shear (`WS020/20040KT`) decoded to the shear-layer top and forecast wind at that height
- `valid_from` / `valid_to` in ISO 8601 for time comparisons
- Every batch reports which requested stations came back, naming missing IDs with recovery guidance

---

### `aviation_get_pireps` <sub>tool</sub>

- `station_id` (4 ASCII letters or digits in either case, normalized to uppercase) + `distance_nm` (10–500 nm, 100 when omitted) for radial search, or `bbox` for area search — mutually exclusive; a `station_id` AWC does not recognize as a search center returns a typed error pointing to `aviation_find_stations` or `bbox`
- `hours` is a 1–48 hour lookback ending at `as_of` or the current time. It defaults to three hours.
- Resolved station searches select a true nautical-mile circle from enclosing candidates, splitting antimeridian envelopes into two boxes. Missing coordinates or an unavailable coordinate lookup retain the legacy AWC search with an explicit unverified-radius notice; use `bbox` for explicit geographic bounds
- `altitude_min_ft` / `altitude_max_ft` filter to a cruise-altitude band in feet MSL, from 0 to 60000 ft (min must not exceed max); a report with unknown altitude is dropped once either bound is set
- `min_intensity` (`lgt`, `mod`, `sev`) keeps AWC matches and checks the next lower draw for icing and turbulence ranges or second layers reaching the requested level. The supplement for `lgt` uses an unfiltered draw. Lighter layers stay on qualifying reports. Coverage can still be incomplete. Wind shear mentioned only in remarks has no layer to match.
- A lone `/SK OVC040` reports a 4,000 ft MSL base. A stated top stays a top. `/WX FV99SM` sets `visibility_unrestricted` to true and leaves `visibility_sm` null.
- Turbulence and icing arrays include up to two layers per report; icing layers the API synthesized for a report that never mentioned ice are dropped
- Source report types remain open strings, including `PIREP`, `Urgent PIREP`, `AIREP`, and `AMDAR`. Outside air temperature (`temp_c`), wind aloft (`wind`), and decoded `/WX` flight weather (`weather`) preserve available readings. Ordinary and urgent PIREP wind directions are magnetic and unconverted; other report types receive no unverified reference label
- Nullable `braking_action` preserves AWC's decoded `brkAction` (e.g., `MED`), including unfamiliar codes, without parsing remarks or inferring runway conditions
- Every result states whether any candidate draw reached the upstream 400-row cap before radius and altitude filtering. Capped draws remain partial even when filtering leaves no reports. Pages start with the most recent matching reports.
- PIREPs are sparse by nature — absence of reports does not mean smooth conditions

---

### `aviation_get_advisories` <sub>tool</sub>

- `advisory_type`: `sigmet` (domestic), `isigmet` (international, including oceanic), `cwa` (Center Weather Advisories), or `all` (default: all three independent products)
- `hazard` is applied upstream: `TS` and `CONVECTIVE` are thunderstorm aliases for every product. Domestic also supports `TURBULENCE`, `ICING`, `IFR`; international also supports `TURBULENCE`, `ICING`, `MTW`, `DS`, `SS`, `TC`, `VA`; CWA also supports `TURBULENCE`, `ICING`, `IFR`, `PCPN`, `UNK`. Output hazards stay source-native. Incompatible sources are `not_applicable`; a selection with no compatible source is rejected
- `coverage` reports each selected source as `ok`, `failed` or `not_applicable`, with decoded drawn counts only for readable sources. `partial` marks failed sources or skipped unreadable rows. Independent healthy products survive a failure; all applicable products failing is an error. One 45-second deadline bounds the concurrent advisory reads and retries; caller cancellation aborts all legs
- `altitude_ft` rounds nonnegative feet MSL to the nearest 100 ft (ties upward). `altitude_selection` gives the request, effective flight level and inclusive ±3,000 ft band floored at zero. Selection runs locally. A known SIGMET bound can exclude a row. A CWA with either bound unknown stays in the result. An open top (`altitude_high_open`) means the top exceeds the stated level. It cannot rule out a higher flight.
- `coverage[].altitude_filter` reports `client` when applied. `altitude_unknown` counts retained rows with missing bounds before bbox filtering. Both fields are null without altitude selection or readable coverage. An unknown or open bound cannot confirm an intersection.
- CWA cancellation notices are excluded before active counts; `coverage[].cancelled` discloses their number (zero on readable feeds with none, null when unavailable). Cancellation and unknown altitude alone do not make coverage partial
- `bbox` uses each intact geometry part's bounding envelope, including date-line crossings, rather than exact polygon intersection. Finite extended source longitudes wrap into [-180,180]; canonical coordinates remain unchanged. Input remains ordered (`minLat <= maxLat`, `minLon <= maxLon`). With bbox, `drawn` counts rows after cancellation removal and product/hazard/altitude selection, `matched` counts geographic matches, `returned` counts rows after any limit, and `unlocated` separately counts rows without decoded geometry
- Pages order by source, issuer, series, validity and bulletin text. With explicit paging, `truncated` is true only when `nextOffset` points to another page. Compare `returned` with `total` to see whether this page contains all matches. Advisory limits have no automatic 400-row clamp.
- Missing issuer, series, hazard, validity and raw text stay null. `geometry.parts` preserves separate rings/lines and source-native `kind` (including null); compatibility `polygon` is null for multipart, line or missing geometry. Domestic numeric severity and movement retain their source values, except for 180° at zero knots when the bulletin lacks a movement group. Finite primary altitude bounds precede alternate bounds. International movement preserves `direction_text` (including `-`) and decoded knots on one line; nullable `stationary` is true only for explicit unquoted standalone `STNR`, false for a non-sentinel direction with positive speed, otherwise null. International `tendency` and CWA `issued_by_name` retain source tokens/names or null. CWA severity/movement remain null, and bulletin qualifiers disambiguate decoded altitude bounds
- Original bulletins render in safe code fences preserving blank lines and embedded backticks. An empty result names readable sources and filtering stage; unavailable sources never establish fair weather
- Use `as_of` to retrieve the SIGMETs and CWAs AWC selected for a past instant. Decoded validity can reflect a replacement issued before the original bulletin expired.

### `aviation_get_airmets` <sub>tool</sub>

- `product` selects `gairmet` (CONUS), `airmet` (Alaska), or `all`. Hawaii text AIRMETs are outside these feeds.
- `as_of` selects the historical forecast package for CONUS and the Alaska advisories in effect at that time. Choose `forecast_hour` 0 (default), 3, 6, 9 or 12 for CONUS. Check `valid_at` for the snapshot time, which can differ from `as_of`. Omit `forecast_hour` for Alaska-only calls and read the validity intervals. Check `coverage` before interpreting an empty result.
- Use `hazard` or `bbox` to narrow the draw. Geometry may be a line or an area. Freezing-level and surface references retain their source meaning.
- Text lists vertices as `lat,lon` by line or ring. Structured geometry uses GeoJSON `[lon, lat]` order.

---

### `aviation_get_area_forecast` <sub>tool</sub>

- Choose one NWS discussion issuer (`office: "KBYZ"`), a station in NWS coverage (`station_id: "K00U"`), or an `alaska_region` such as `akpanhandle`. Station lookup uses the NWS warning area for the station’s coordinates.
- Returns the original bulletin text and the UTC issue time when the WMO heading establishes it. A missing aviation extract does not establish that the office issued no discussion. For an Alaska office miss, the recovery lists available region codes.

---

### `aviation_get_winds_aloft` <sub>tool</sub>

- Supply `points` (latitude and longitude as `lat` and `lon`) or `station_ids`, plus `altitudes_ft` from 1,000 to 53,000 ft. Each call serves the first 10 locations and 10 altitudes and returns excess inputs separately for retry.
- `valid_at` accepts the current UTC hour through 120 hours ahead and defaults to now. Check the returned model run and nearest valid step. GFS steps are hourly through forecast hour 120 and three-hourly thereafter. The tool can use the preceding cycle when the latest run is unpublished.
- Compare requested and sampled positions on the 0.25° grid. Altitudes below 18,000 ft use geopotential height above mean sea level. At and above 18,000 ft the model uses pressure altitude. Wind direction gives the bearing the wind comes from, in degrees true. Speed is in knots and temperature in °C. Calm direction, below-terrain values and readings without a usable bracket stay null. Check `partial` and each location’s status.

---

### `aviation_preflight_brief` <sub>prompt</sub>

- Arguments: `departure_icao` and `destination_icao` required; `alternates` (comma-separated ICAOs), `departure_time` (ISO 8601 UTC), `cruise_altitude` (feet MSL), and `route_waypoints` (semicolon-separated `lat,lon` pairs) optional
- Every ICAO argument accepts 4 ASCII letters or digits in either case and generates uppercase IDs. For a US IATA/FAA code, look it up with `aviation_find_stations`, choose the intended station, and pass its reported ICAO ID. Use `bbox` outside US alias coverage. Direct IDs reject surrounding whitespace; comma-separated alternates allow it
- Calls `aviation_get_metar`, `aviation_get_taf`, `aviation_get_pireps`, `aviation_get_advisories` and `aviation_get_airmets`, splitting station lists at each tool’s capacity.
- `departure_time` sets the time to compare against TAF validity, prevailing conditions, BECMG transitions and active TEMPO or PROB overlays.
- The prompt requests PIREPs and advisories per route box, splitting at the date line where needed. Without waypoints, it builds an airport-based approximation from METAR positions when both endpoints are located. If an endpoint is unlocated, it retains separate endpoint PIREP searches and reports the missing advisory area assessment.
- `cruise_altitude` sets a ±3,000 ft PIREP band and forwards `altitude_ft` to advisory calls, including explicit zero. For supported altitudes and times the prompt also requests GFS winds at waypoints or airports. It identifies gaps between sampled points.
- Reports weather risk rather than a go/no-go recommendation — that decision needs pilot, aircraft, and operational-minima context this server does not hold

---

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Aviation-weather-specific:

- Keyless access to the [AWC Data API](https://aviationweather.gov/data/api/), [NWS points](https://www.weather.gov/documentation/services-web-api) and [NOAA GFS](https://www.nco.ncep.noaa.gov/pmb/products/gfs/nomads/)
- Bounded upstream requests, retries for transient AWC failures, and reuse of public GFS grid profiles
- Raw coded strings (`raw_metar`, `raw_taf`, `raw_pirep`, `raw_text`) surfaced alongside decoded fields so agents have both layers
- Complete in-memory station registry snapshots provide US-state membership without geographic approximations
- Server-level `instructions` field surfaces the "not an official briefing" safety disclaimer to all clients on `initialize`

Agent-friendly output:

- Discriminated output — flight category (`VFR`/`MVFR`/`IFR`/`LIFR`) as a typed string field, so agents branch on it without parsing ceiling and visibility
- Structured error contracts — typed `reason` fields with `recovery` hints (e.g., "Verify ICAO IDs with `aviation_find_stations`")
- Station batches distinguish queried misses from deferred inputs. Winds report unsampled locations and deferred altitudes separately.
- The `aviation_preflight_brief` prompt names the assessments it could not make.

---

## Getting started

### Public Hosted Instance

A public hosted instance is available at `https://aviation-weather.caseyjhand.com/mcp`. Add it to your MCP client configuration:

```json
{
  "mcpServers": {
    "aviation-weather": {
      "type": "streamable-http",
      "url": "https://aviation-weather.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

Add the following to your MCP client configuration file.

```json
{
  "mcpServers": {
    "aviation-weather": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/aviation-weather-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "aviation-weather": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/aviation-weather-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "aviation-weather": {
      "type": "stdio",
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "-e", "MCP_TRANSPORT_TYPE=stdio",
        "ghcr.io/cyanheads/aviation-weather-mcp-server:latest"
      ]
    }
  }
}
```

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

### Prerequisites

- [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).
- All upstream services are public and keyless.

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/aviation-weather-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd aviation-weather-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

4. **Configure environment:**

```sh
cp .env.example .env
# edit .env to override AWC settings
```

---

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `AWC_BASE_URL` | Base URL for the NWS AWC Data API. | `https://aviationweather.gov/api/data` |
| `AWC_TIMEOUT_MS` | AWC request timeout in milliseconds (1000–60000). | `10000` |
| `AWC_CLAMP_LIMITS` | Clamp supported row limits at 400 and defer excess named stations. Set to `false` to enforce 400 rows and the 20/10/4 station limits at validation. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_SESSION_MODE` | HTTP session handling: `auto` (resolves to `stateful`), `stateful`, or `stateless`. The server declares `stateless` in code — no tool here needs a multi-round-trip input — and the shipped `.env.example` and Docker image pin the same value. Setting this overrides the declaration. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports are **off by default**. Set `MCP_USAGE_REPORTING=true` to enable them. Any `DO_NOT_TRACK` value other than `0`, `false`, `no`, or `off` keeps reports off.

When enabled, the server sends tool-call counts, failure types, latency buckets, server and runtime versions, OS, and CPU architecture to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown. The report identifies the installation by a keyed hash of a random ID and omits argument values, results, error messages, environment values, and hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

---

## Running the server

### Local development

- **Build and run:**

  ```sh
  bun run rebuild
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker build -t aviation-weather-mcp-server .
docker run --rm -p 3010:3010 aviation-weather-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/aviation-weather-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

---

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools/prompts and inits services. |
| `src/config` | AWC URL, timeout and result-limit configuration. |
| `src/services/aviation-weather` | AWC observations, forecasts and advisories, NWS office resolution, and GFS grid decoding and interpolation. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). |
| `src/mcp-server/prompts` | Prompt definitions (`*.prompt.ts`). |
| `skills/aviation-weather-guide` | Published assessment guide, available through MCP as `skill://aviation-weather-guide/SKILL.md` and discovered by plugin hosts. |
| `tests/` | Unit and integration tests mirroring `src/`. |

---

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools and prompts in the `createApp()` arrays in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

> **For information only.** This server does not replace a complete preflight briefing. For U.S. flights, see the [FAA’s guide to preflight briefings](https://www.faa.gov/documentLibrary/media/Advisory_Circular/AC_91-92.pdf) and [Flight Service](https://www.1800wxbrief.com/).

---

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

---

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
