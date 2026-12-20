/**
 * @fileoverview Exercise one Node startup per working directory. The framework
 * caches successful .env reads in the process, outside Vitest's module graph.
 * @module tests/config/env-probe
 */
import { parseConfig } from '@cyanheads/mcp-ts-core/config';
import { getServerConfig } from '../../src/config/server-config.ts';

const load = process.loadEnvFile.bind(process);
let reads = 0;
process.loadEnvFile = () => {
  reads++;
  return load();
};

const settings = getServerConfig();
try {
  parseConfig();
  process.stdout.write(JSON.stringify({ settings, reads }));
} catch (error) {
  if (!error.cause?.code) throw error;
  process.stdout.write(JSON.stringify({ startupError: error.message, cause: error.cause.code }));
}
