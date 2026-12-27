/**
 * @fileoverview NOAA GFS GRIB2 subsets, templates 3.0, 4.0 and 5.0.
 * @module services/aviation-weather/gfs-grib
 */
import { Buffer } from 'node:buffer';
import { serializationError } from '@cyanheads/mcp-ts-core/errors';
import type { Forecast, Grid } from './gfs-grid.js';
import type { Profile } from './gfs-profile.js';

/** Isobaric surfaces bracketing the supported height and pressure range. */
export const pressureLevels = [
  1000, 975, 950, 925, 900, 850, 800, 750, 700, 650, 600, 550, 500, 450, 400, 350, 300, 250, 200,
  150, 100,
];
const HEIGHT = 0x0305;
const TEMP = 0;
const U = 0x0202;
const V = 0x0203;

function check(ok: boolean): asserts ok {
  if (!ok)
    throw serializationError(
      'The NOAA GFS response did not match the requested forecast grid or supported GRIB2 format.',
      { reason: 'invalid_gfs_grid' },
    );
}

function signed(value: number, signBit: number) {
  return value >= signBit ? signBit - value : value;
}

function verifyGrid(s: Buffer, grid: Grid) {
  const { width, height, west, south } = grid;
  check(s[5] === 0 && s.readUInt32BE(6) === width * height && s.readUInt32BE(10) === 0);
  check(s.readUInt32BE(30) === width && s.readUInt32BE(34) === height && s.readUInt32BE(38) === 0);
  const lat = (offset: number) => signed(s.readUInt32BE(offset), 2 ** 31) / 1e6;
  const lon = (offset: number) => s.readUInt32BE(offset) / 1e6;
  check(lat(46) === south && lon(50) === (west + 360) % 360);
  check(lat(55) === south + (height - 1) / 4 && lon(59) === (west + 360 + (width - 1) / 4) % 360);
  // Earth-relative vectors, positive i then positive j, adjacent points in i.
  check(
    s[54] === 48 && s[71] === 64 && s.readUInt32BE(63) === 250000 && s.readUInt32BE(67) === 250000,
  );
}

/** Simple packing uses sign-magnitude scales and MSB-first, non-byte-aligned samples. */
function sample(data: Buffer, packing: Buffer, index: number) {
  const bits = packing.readUInt8(19);
  let word = 0;
  for (let bit = index * bits; bit < (index + 1) * bits; bit++) {
    word = word * 2 + ((data.readUInt8(bit >> 3) >> (7 - (bit % 8))) & 1);
  }
  const binary = signed(packing.readUInt16BE(15), 32768);
  const decimal = signed(packing.readUInt16BE(17), 32768);
  const value = (packing.readFloatBE(11) + word * 2 ** binary) * 10 ** -decimal;
  check(Number.isFinite(value));
  return value;
}

/** Stream one field at a time. Check the first grid before accepting its data section. */
export async function decodeProfiles(
  body: ReadableStream<Uint8Array>,
  grid: Grid,
  forecast: Forecast,
): Promise<Profile[]> {
  const reader = body.getReader();
  let chunk: Uint8Array = new Uint8Array();
  async function read(size: number) {
    const result = Buffer.allocUnsafe(size);
    for (let pos = 0; pos < size; ) {
      if (!chunk.length) {
        const next = await reader.read();
        check(!next.done);
        chunk = next.value;
      }
      const count = Math.min(chunk.length, size - pos);
      result.set(chunk.subarray(0, count), pos);
      chunk = chunk.subarray(count);
      pos += count;
    }
    return result;
  }
  const count = grid.width * grid.height;
  const indices = grid.nodes.map(({ lat, lon }) => {
    const x = ((lon - grid.west + 360) % 360) * 4;
    const y = (lat - grid.south) * 4;
    check(
      Number.isInteger(x) && x < grid.width && Number.isInteger(y) && y >= 0 && y < grid.height,
    );
    return x + y * grid.width;
  });
  const fields = new Map<number, number[]>();
  const key = (hPa: number, param: number) => hPa * 65536 + param;
  const run = new Date(forecast.runMs);
  try {
    while (true) {
      const header = await read(175);
      check(header.toString('latin1', 0, 4) === 'GRIB' && header[6] === 0 && header[7] === 2);
      function section(offset: number, size: number, id: number) {
        check(header.readUInt32BE(offset) === size && header[offset + 4] === id);
        return header.subarray(offset, offset + size);
      }
      const ref = section(16, 21, 1);
      check(
        ref.readUInt16BE(5) === 7 &&
          ref.readUInt16BE(12) === run.getUTCFullYear() &&
          ref[14] === run.getUTCMonth() + 1 &&
          ref[15] === run.getUTCDate() &&
          ref[16] === run.getUTCHours() &&
          ref.readUInt16BE(17) === 0,
      );
      verifyGrid(section(37, 72, 3), grid);
      const product = section(109, 34, 4);
      check(
        product.readUInt32BE(5) === 0 &&
          product[17] === 1 &&
          product.readUInt32BE(18) === forecast.leadHours,
      );
      const param = product.readUInt16BE(9);
      const hPa = product.readUInt32BE(24) / 100;
      check(product[23] === 0 && product[28] === 255);
      if (product[22] === 1) check(hPa === 0 && (param === HEIGHT || param === TEMP));
      else
        check(
          product[22] === 100 &&
            pressureLevels.includes(hPa) &&
            [TEMP, HEIGHT, U, V].includes(param),
        );
      const field = key(hPa, param);
      check(!fields.has(field));
      const packing = section(143, 21, 5);
      check(
        packing.readUInt32BE(5) === count &&
          packing.readUInt16BE(9) === 0 &&
          packing.readUInt8(19) <= 32 &&
          packing[20] === 0,
      );
      check(section(164, 6, 6)[5] === 255);
      const size = Math.ceil((count * packing.readUInt8(19)) / 8);
      section(170, 5 + size, 7);
      check(header.readBigUInt64BE(8) === BigInt(179 + size));
      const data = await read(size + 4);
      check(data.toString('latin1', size) === '7777');
      fields.set(
        field,
        indices.map((index) => sample(data, packing, index)),
      );
      if (!chunk.length) {
        const next = await reader.read();
        if (next.done) break;
        chunk = next.value;
      }
    }
  } finally {
    await reader.cancel();
  }
  return indices.map((_, i) => {
    function get(hPa: number, param: number) {
      const value = fields.get(key(hPa, param))?.[i];
      check(value !== undefined);
      return value;
    }
    return {
      surfaceM: get(0, HEIGHT),
      levels: pressureLevels.map((hPa) => ({
        hPa,
        heightM: get(hPa, HEIGHT),
        u: get(hPa, U),
        v: get(hPa, V),
        kelvin: get(hPa, TEMP),
      })),
    };
  });
}
