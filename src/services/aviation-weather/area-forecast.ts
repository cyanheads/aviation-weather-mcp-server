/**
 * @fileoverview Map NWS warning areas to issuing offices and read AWC text bulletins.
 * @module services/aviation-weather/area-forecast
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import {
  McpError,
  notFound,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { getAviationWeatherService } from './aviation-weather-service.js';

/** Region names accepted by AWC /areafcst. */
export const alaskaRegions = [
  'aknorth',
  'akcentral',
  'akaleutian',
  'aksouth',
  'aksouthwest',
  'aksoutheast',
  'akpanhandle',
] as const;

/**
 * https://api.weather.gov/products/types/AFD/locations and each location's issuingOffice.
 * AWC returns the same 204 for invented offices as for real offices without an extract.
 */
const offices = new Map(
  'ABQ ABR AKQ ALY AMA APX ARX BGM BIS BMX BOI BOU BOX BRO BTV BUF BYZ CAE CAR CHS CLE CRP CTP CYS DDC DLH DMX DTX DVN EAX EKA EPZ EWX FFC FGF FGZ FSD FWD GGW GID GJT GLD GRB GRR GSP GYX HGX HNX HUN ICT ILM ILN ILX IND IWX JAN JAX JKL KEY LBF LCH LIX LKN LMK LOT LOX LSX LUB LWX LZK MAF MEG MFL MFR MHX MKX MLB MOB MPX MQT MRX MSO MTR OAX OHX OKX OTX OUN PAH PBZ PDT PHI PIH PQR PSR PUB RAH REV RIW RLX RNK SEW SGF SGX SHV SJT SLC STO TAE TBW TFX TOP TSA TWC UNR VEF'
    .split(' ')
    .map((cwa) => [cwa, `K${cwa}`]),
);
const alaskaOffices = ['PAFC', 'PAFG', 'PAJK'];
for (const office of alaskaOffices) offices.set(office.slice(1), office);
offices.set('HFO', 'PHFO');
offices.set('SJU', 'TJSJ');
offices.set('GUM', 'PGUM');
offices.set('PPG', 'NSTU');
const issuers = new Set(offices.values());

const Point = z.object({ properties: z.object({ cwa: z.string().regex(/^[A-Z]{3}$/) }) });
async function stationOffice(station: string, ctx: Context, deadline: number) {
  const positions = await getAviationWeatherService().fetchStationPositions([station], ctx);
  const position = positions.get(station);
  if (!position)
    throw notFound(`AWC could not establish a position for ${station}.`, {
      reason: 'station_position_unknown',
    });
  const point = `${position.lat.toFixed(4)},${position.lon.toFixed(4)}`;
  return withRetry(
    async ({ signal }) => {
      const response = await fetchWithTimeout(
        `https://api.weather.gov/points/${point}`,
        10_000,
        ctx,
        {
          signal,
          headers: {
            'User-Agent':
              'aviation-weather-mcp-server (https://github.com/cyanheads/aviation-weather-mcp-server)',
          },
          expectedStatuses: [404],
        },
      ).catch((error: unknown) => {
        if (error instanceof McpError && error.data?.status === 404)
          throw notFound(`NWS points returned no forecast coverage for ${station}.`, {
            reason: 'unsupported_point',
          });
        throw error;
      });
      const body = await response.text();
      signal.throwIfAborted();
      let data: unknown;
      try {
        data = JSON.parse(body);
      } catch (cause) {
        throw serviceUnavailable(
          'NWS points returned invalid JSON.',
          { retryable: false },
          { cause },
        );
      }
      const parsed = Point.safeParse(data);
      if (!parsed.success)
        throw serviceUnavailable('NWS points returned an unreadable warning area.', {
          retryable: false,
        });
      const cwa = parsed.data.properties.cwa;
      const office = offices.get(cwa);
      if (!office)
        throw notFound(`No AFD issuer is mapped for ${station} in NWS warning area ${cwa}.`, {
          reason: 'unsupported_point',
        });
      return office;
    },
    {
      signal: ctx.signal,
      context: ctx,
      operation: 'Resolve NWS forecast office',
      deadlineMs: Math.max(1, deadline - Date.now()),
    },
  );
}

// WMO YYGGgg is UTC day/hour/minute. Alaska's later FA line can differ from the bulletin time.
function issueTime(text: string, issuer: string, now: number, windowHours: number) {
  const header =
    /^\s*(?:\d{3}\s+)?(?:\(EXTRACTED FROM[ \t]+)?(?:FX[A-Z]{2}|FAAK)\d{2}[ \t]+([A-Z]{4})[ \t]+(\d{2})(\d{2})(\d{2})(?=[\s)]|$)/.exec(
      text,
    );
  if (!header || header[1] !== issuer) return null;
  const day = Number(header[2]);
  const hour = Number(header[3]);
  const minute = Number(header[4]);
  if (hour > 23 || minute > 59) return null;
  const anchor = new Date(now);
  for (const month of [anchor.getUTCMonth(), anchor.getUTCMonth() - 1]) {
    const date = new Date(Date.UTC(anchor.getUTCFullYear(), month, day, hour, minute));
    const age = now - date.getTime();
    if (date.getUTCDate() === day && age >= 0 && age <= windowHours * 3_600_000)
      return date.toISOString();
  }
  return null;
}

type Selector =
  { office: string } | { station_id: string } | { alaska_region: (typeof alaskaRegions)[number] };

/** Retrieve one current bulletin under a single budget covering position, office and product. */
export async function fetchAreaForecast(selector: Selector, ctx: Context) {
  const deadline = Date.now() + 45_000;
  const { awcBaseUrl, awcTimeoutMs } = getServerConfig();
  const office =
    'office' in selector
      ? selector.office
      : 'station_id' in selector
        ? await stationOffice(selector.station_id, ctx, deadline)
        : undefined;
  if (office && !issuers.has(office))
    throw validationError(`${office} is not a recognized NWS discussion issuer.`, {
      reason: 'unknown_office',
    });
  const region = 'alaska_region' in selector ? selector.alaska_region : undefined;
  const endpoint = office ? `fcstdisc?type=afd&cwa=${office}` : `areafcst?region=${region}`;
  const text = await withRetry(
    async ({ signal }) => {
      const response = await fetchWithTimeout(`${awcBaseUrl}/${endpoint}`, awcTimeoutMs, ctx, {
        signal,
      });
      if (response.status === 204) {
        const station = 'station_id' in selector ? ` (station ${selector.station_id})` : '';
        throw notFound(
          office
            ? `AWC returned no aviation extract for ${office}${station} within its six-hour window.`
            : `AWC returned no area forecast for ${region}.`,
          {
            reason: 'no_area_forecast',
            ...(office && alaskaOffices.includes(office)
              ? {
                  recovery: {
                    hint: `Choose an alaska_region for a zone forecast: ${alaskaRegions.join(', ')}.`,
                  },
                }
              : {}),
          },
        );
      }
      const raw = await response.text();
      signal.throwIfAborted();
      const start = raw.trimStart();
      if (
        response.status !== 200 ||
        !start ||
        start.startsWith('<') ||
        start.startsWith('{') ||
        start.startsWith('[')
      )
        throw serviceUnavailable('AWC returned an unreadable forecast bulletin.', {
          retryable: false,
        });
      return raw;
    },
    {
      signal: ctx.signal,
      context: ctx,
      operation: 'Fetch AWC area forecast',
      deadlineMs: Math.max(1, deadline - Date.now()),
    },
  );
  return {
    ...selector,
    ...(office ? { office } : {}),
    product: office ? ('aviation_discussion' as const) : ('alaska_area_forecast' as const),
    issue_time: issueTime(text, office ?? 'PAWU', Date.now(), office ? 6 : 24),
    text,
  };
}
