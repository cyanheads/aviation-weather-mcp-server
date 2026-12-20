/**
 * @fileoverview Environment-file configuration before tool schema emission.
 * @module tests/config/server-config
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '@cyanheads/mcp-ts-core/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let directory: string;
const loadEnvFile = process.loadEnvFile.bind(process);

function startup(): unknown {
  const probe = fileURLToPath(new URL('./env-probe.mjs', import.meta.url));
  return JSON.parse(
    execFileSync('node', [probe], { cwd: directory, encoding: 'utf8', timeout: 5000 }),
  );
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'aviation-config-test-'));
  for (const key of ['AWC_BASE_URL', 'AWC_TIMEOUT_MS', 'AWC_CLAMP_LIMITS'])
    vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true });
});

describe('server environment file', () => {
  it('loads AWC settings before a tool advertises its input schema', async () => {
    const file = join(directory, '.env');
    writeFileSync(
      file,
      'AWC_CLAMP_LIMITS=false\nAWC_BASE_URL=https://example.test/data\nAWC_TIMEOUT_MS=2345\n',
    );
    const loader = vi.spyOn(process, 'loadEnvFile').mockImplementation(() => loadEnvFile(file));
    const { aviationFindStations } = await import(
      '@/mcp-server/tools/definitions/aviation-find-stations.tool.js'
    );
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig()).toEqual({
      awcClampLimits: false,
      awcBaseUrl: 'https://example.test/data',
      awcTimeoutMs: 2345,
    });
    expect(aviationFindStations.input.safeParse({ state: 'WA', limit: 401 }).success).toBe(false);
    parseConfig();
    expect(loader).toHaveBeenCalledOnce();
  });

  it('preserves exported values over environment-file values', () => {
    const file = join(directory, '.env');
    writeFileSync(file, 'AWC_CLAMP_LIMITS=false\n');
    vi.stubEnv('AWC_CLAMP_LIMITS', 'true');
    expect(startup()).toMatchObject({ settings: { awcClampLimits: true }, reads: 1 });
  });

  it('accepts an absent file', () => {
    expect(startup()).toMatchObject({ settings: { awcClampLimits: true }, reads: 1 });
  });

  it('defers read failures to framework startup with their cause', () => {
    mkdirSync(join(directory, '.env'));
    expect(startup()).toEqual({
      startupError: 'Failed to load .env from the working directory.',
      cause: expect.any(String),
    });
  });
});
