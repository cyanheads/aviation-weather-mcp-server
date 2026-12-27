/**
 * @fileoverview GRIB2 bounds, forecast selection and vertical interpolation.
 * @module tests/services/aviation-weather/gfs
 */
import { describe, expect, it } from 'vitest';
import { decodeProfiles } from '@/services/aviation-weather/gfs-grib.js';
import { routeGrids, snap } from '@/services/aviation-weather/gfs-grid.js';
import { windsAt } from '@/services/aviation-weather/gfs-profile.js';
import { gfsFixture } from '../../fixtures/gfs.js';

const forecast = { runMs: Date.UTC(2026, 11, 27, 12), leadHours: 5 };
const grid = {
  west: -0.25,
  south: 0,
  width: 3,
  height: 1,
  nodes: [
    { lat: 0, lon: 0.25 },
    { lat: 0, lon: -0.25 },
    { lat: 0, lon: 0 },
  ],
};
describe('NOMADS GRIB2', () => {
  it('decodes constant fields, unsigned packed words spanning bytes, scale factors and wrapped indices', async () => {
    const bytes = gfsFixture();
    const stream = new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += 71) c.enqueue(bytes.subarray(i, i + 71));
        c.close();
      },
    });
    const profiles = await decodeProfiles(stream, grid, forecast);
    expect(profiles.map((p) => p.levels[0])).toEqual(
      [6.2, 0.2, 3.2].map((u) => ({ hPa: 1000, heightM: 100, kelvin: 280, u, v: 0 })),
    );
    expect(profiles.map((p) => p.surfaceM)).toEqual([20, 20, 20]);
  });
  it.each([
    ['magic', 0, 0],
    ['edition', 7, 1],
    ['length', 15, 178],
    ['run day', 31, 26],
    ['run hour', 32, 18],
    ['grid template', 50, 1],
    ['global width', 69, 5],
    ['height', 74, 2],
    ['lat origin', 85, 1],
    ['lon origin', 90, 1],
    ['grid-relative winds', 91, 56],
    ['last latitude', 95, 1],
    ['last longitude', 99, 1],
    ['spacing', 103, 1],
    ['scan', 108, 0],
    ['product template', 117, 8],
    ['wrong field', 119, 4],
    ['time unit', 126, 2],
    ['lead', 130, 4],
    ['surface type', 131, 1],
    ['pressure scale', 132, 2],
    ['unsupported level', 136, 9],
    ['count', 151, 2],
    ['packing', 153, 2],
    ['bit width', 162, 33],
    ['bitmap', 169, 0],
    ['field length', 173, 3],
    ['trailer', 178, 0],
    ['second field run', 211, 6],
  ] as const)('refuses wrong %s', async (_, offset, value) => {
    const bytes = gfsFixture();
    bytes[offset] = value;
    await expect(decodeProfiles(new Response(bytes).body!, grid, forecast)).rejects.toMatchObject({
      data: { reason: 'invalid_gfs_grid' },
    });
  });
  it('rejects a partial field, duplicate fields, missing surface HGT and off-grid indices', async () => {
    const bytes = gfsFixture();
    for (const body of [bytes.subarray(0, -1), bytes.subarray(0, -358), bytes.subarray(179)]) {
      await expect(decodeProfiles(new Response(body).body!, grid, forecast)).rejects.toThrow(
        /NOAA GFS/,
      );
    }
    bytes[118] = 0;
    bytes[119] = 0;
    await expect(decodeProfiles(new Response(bytes).body!, grid, forecast)).rejects.toThrow(
      /NOAA GFS/,
    );
    await expect(
      decodeProfiles(
        new Response(gfsFixture()).body!,
        { ...grid, nodes: [{ lat: 0, lon: 0.01 }] },
        forecast,
      ),
    ).rejects.toThrow(/NOAA GFS/);
  });
});

describe('selection and interpolation', () => {
  it('groups ten irregular route nodes across the date line and bounds sparse worldwide subsets', () => {
    const nodes = Array.from({ length: 10 }, (_, i) =>
      snap({ lat: -35.12 + i / 5, lon: i % 2 ? -179.81 : 179.8 }),
    );
    expect(routeGrids(nodes)).toMatchObject([{ west: 179.75, south: -35, width: 3, height: 8 }]);
    expect(snap({ lat: 90, lon: 180 })).toEqual({ lat: 90, lon: -180 });
    expect(snap({ lat: -90, lon: -180 })).toEqual({ lat: -90, lon: -180 });
    const groups = routeGrids([
      { lat: 90, lon: 0 },
      { lat: -90, lon: 120 },
      { lat: 30, lon: -150 },
    ]);
    expect(groups.length).toBeGreaterThan(1);
    expect(groups.flatMap((g) => g.nodes)).toHaveLength(3);
  });
  const low = { hPa: 1000, heightM: 104.8, kelvin: 273.15, u: -1, v: -10 };
  const high = { hPa: 975, heightM: 504.8, kelvin: 283.15, u: 1, v: -10 };
  const profile = { surfaceM: 104, levels: [low, high] };
  it('interpolates across north, retains zero speed and rejects missing or underground brackets', () => {
    expect(windsAt(profile, 1000)).toEqual({
      altitude_ft: 1000,
      direction_true_deg: 0,
      speed_kt: 19.4,
      temp_c: 5,
    });
    expect(windsAt({ ...profile, levels: [low, { ...high, v: 10 }] }, 1000)).toMatchObject({
      speed_kt: 0,
      direction_true_deg: null,
      temp_c: 5,
    });
    for (const surfaceM of [104.8, 105, 305])
      expect(windsAt({ ...profile, surfaceM }, 1000)).toMatchObject({
        speed_kt: null,
        direction_true_deg: null,
        temp_c: null,
      });
    expect(windsAt(profile, 2000).speed_kt).toBeNull();
  });
  it('switches to pressure altitude at 18000 ft and checks terrain against model heights', () => {
    const column = {
      surfaceM: 5500,
      levels: [
        { ...low, hPa: 550, heightM: 5600 },
        { ...high, hPa: 500, heightM: 6000 },
      ],
    };
    expect(windsAt(column, 17999).temp_c).toBeNull();
    expect(windsAt(column, 18000).temp_c).toBeCloseTo(8.4, 0);
    expect(windsAt({ ...column, surfaceM: 5601 }, 18000).temp_c).toBeNull();
    expect(
      windsAt(
        {
          ...column,
          levels: [
            { ...low, hPa: 150, heightM: 13500 },
            { ...high, hPa: 100, heightM: 15750 },
          ],
        },
        53000,
      ).temp_c,
    ).toBeCloseTo(9.9, 1);
  });
});
