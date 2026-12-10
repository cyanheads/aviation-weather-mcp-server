/**
 * @fileoverview Environment-file configuration before tool schema emission.
 * @module tests/config/server-config
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let directory: string;
const loadEnvFile = process.loadEnvFile.bind(process);

beforeEach(() => {
  vi.resetModules();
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
    expect(loader).toHaveBeenCalledOnce();
  });

  it('preserves exported values over environment-file values', async () => {
    const file = join(directory, '.env');
    writeFileSync(file, 'AWC_CLAMP_LIMITS=false\n');
    vi.stubEnv('AWC_CLAMP_LIMITS', 'true');
    vi.spyOn(process, 'loadEnvFile').mockImplementation(() => loadEnvFile(file));
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig().awcClampLimits).toBe(true);
  });

  it('accepts an absent file but preserves other read failures', async () => {
    const loader = vi
      .spyOn(process, 'loadEnvFile')
      .mockImplementation(() => loadEnvFile(join(directory, 'missing')));
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig().awcClampLimits).toBe(true);
    expect(loader).toHaveBeenCalledOnce();
    vi.resetModules();
    const cause = Object.assign(new Error('Unreadable environment file'), { code: 'EACCES' });
    loader.mockImplementation(() => {
      throw cause;
    });
    const fresh = await import('@/config/server-config.js');
    expect(() => fresh.getServerConfig()).toThrow(expect.objectContaining({ cause }));
  });
});
