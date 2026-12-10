/**
 * @fileoverview Server-specific configuration for aviation-weather-mcp-server.
 * Reads AWC API and result-limit settings from the environment.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';
import { configurationError } from '@cyanheads/mcp-ts-core/errors';

const ServerConfigSchema = z.object({
  awcBaseUrl: z
    .string()
    .url()
    .default('https://aviationweather.gov/api/data')
    .describe('Base URL for the AWC Data API'),
  awcTimeoutMs: z.coerce
    .number()
    .int()
    .min(1000)
    .max(60000)
    .default(10000)
    .describe('Request timeout in milliseconds'),
  awcClampLimits: z.stringbool().default(true).describe('Clamp oversized result limits'),
});

let _config: z.infer<typeof ServerConfigSchema> | undefined;

/** Loads optional cwd .env before schema emission can cache server settings. */
export function getServerConfig(): z.infer<typeof ServerConfigSchema> {
  if (_config) return _config;
  try {
    process.loadEnvFile();
  } catch (cause) {
    if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) {
      throw configurationError('Failed to load .env from the working directory.', undefined, {
        cause,
      });
    }
  }
  // An explicit snapshot avoids the framework's second, best-effort preload.
  _config = parseEnvConfig(
    ServerConfigSchema,
    {
      awcBaseUrl: 'AWC_BASE_URL',
      awcTimeoutMs: 'AWC_TIMEOUT_MS',
      awcClampLimits: 'AWC_CLAMP_LIMITS',
    },
    { ...process.env },
  );
  return _config;
}
