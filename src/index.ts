#!/usr/bin/env node
/**
 * @fileoverview aviation-weather-mcp-server MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { aviationPreflightBrief } from './mcp-server/prompts/definitions/aviation-preflight-brief.prompt.js';
import { aviationFindStations } from './mcp-server/tools/definitions/aviation-find-stations.tool.js';
import { aviationGetAdvisories } from './mcp-server/tools/definitions/aviation-get-advisories.tool.js';
import { aviationGetAirmets } from './mcp-server/tools/definitions/aviation-get-airmets.tool.js';
import { aviationGetMetar } from './mcp-server/tools/definitions/aviation-get-metar.tool.js';
import { aviationGetPireps } from './mcp-server/tools/definitions/aviation-get-pireps.tool.js';
import { aviationGetTaf } from './mcp-server/tools/definitions/aviation-get-taf.tool.js';
import { initAviationWeatherService } from './services/aviation-weather/aviation-weather-service.js';

await createApp({
  name: 'aviation-weather-mcp-server',
  title: 'aviation-weather-mcp-server',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  tools: [
    aviationFindStations,
    aviationGetMetar,
    aviationGetTaf,
    aviationGetPireps,
    aviationGetAdvisories,
    aviationGetAirmets,
  ],
  resources: [],
  prompts: [aviationPreflightBrief],
  skills: 'skills',
  instructions: `Aviation weather from the NWS Aviation Weather Center (aviationweather.gov). Keyless, no API key required. Covers METARs, TAFs, PIREPs, domestic/international SIGMETs and Center Weather Advisories. aviation_get_advisories defaults to all three independent products; inspect coverage and partial before interpreting an empty result. TS and CONVECTIVE select thunderstorms across products. Optional altitude_ft rounds to the nearest 100 ft and selects a ±3000 ft band; inspect altitude_selection and per-source altitude_unknown because retained unknown CWA bounds do not prove an altitude match. Cancellation notices are excluded and counted separately. Use as_of for SIGMETs and CWAs at a past UTC instant. For CONUS G-AIRMET forecast slices and Alaska AIRMETs use aviation_get_airmets with the same optional as_of. Check snapshot times and validity intervals separately. Hawaii text AIRMETs are outside its coverage. Optional limit has no default; omit it to retrieve every available match.
IMPORTANT: This data is for informational purposes only. Flight operations in IMC or controlled airspace require an official preflight briefing from an authorized source (e.g., 1800wxbrief.com).
Weather tool and preflight station IDs are 4 ASCII letters or digits, case-insensitive and normalized to uppercase (e.g. KSEA, KJFK, K0S9). For a US IATA/FAA code, pass it in station_ids to aviation_find_stations and choose the intended station with a reported ICAO ID. Use bbox for discovery outside US alias coverage. Station finder also accepts other registry ID shapes. Re-query unprocessed station IDs before treating a batch as complete.`,
  /**
   * Tools answer from per-request reads (advisories fan out to three independent products) and none gates on
   * `ctx.requestInput`, so nothing here needs a session to carry state between
   * calls. Declared in code rather than only in the environment;
   * `MCP_SESSION_MODE` still wins when it is set.
   */
  sessionMode: 'stateless',
  setup(core) {
    initAviationWeatherService(core.config, core.storage);
  },
});
