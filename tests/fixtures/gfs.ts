/**
 * @fileoverview Controlled GRIB2 columns built on a NOMADS subset header.
 * @module tests/fixtures/gfs
 */
import { Buffer } from 'node:buffer';

/** Three nodes at 359.75°, 0° and 0.25° E. The U field encodes 1, 16 and 31 in five bits. */
export function gfsFixture(cycle = 12, lead = 5) {
  const parts: Buffer[] = [];
  function field(param: number, hPa: number, value: number) {
    const b = Buffer.from(
      [
        '47524942ffff000200000000000000b3',
        '00000015010007000002010107ea0c1b0c00000001',
        '000000480300000000030000000006000000000000000000000000000000000000030000000100000000ffffffff000000001571597030000000000003d0900003d0900003d09040',
        '00000022040000000003050200600000000100000005640000002710ff0000000000',
        '0000001505000000030000467d1bbd000000000000',
        '0000000606ff0000000507',
      ].join(''),
      'hex',
    );
    b[32] = cycle;
    b.writeUInt16BE(param, 118);
    b.writeUInt32BE(lead, 127);
    if (hPa === 0) b[131] = 1;
    b.writeUInt32BE(hPa * 100, 133);
    b.writeFloatBE(value, 154);
    parts.push(b);
    if (param === 514) {
      b[15] = 181;
      b[159] = 1;
      b[161] = 1;
      b[162] = 5;
      b[173] = 7;
      parts.push(Buffer.from([0b00001100, 0b00111110]));
    }
    parts.push(Buffer.from('7777'));
  }
  for (const pressure of [
    1000, 975, 950, 925, 900, 850, 800, 750, 700, 650, 600, 550, 500, 450, 400, 350, 300, 250, 200,
    150, 100,
  ]) {
    field(773, pressure, 100 + (1000 - pressure) * 10);
    field(0, pressure, 280);
    field(514, pressure, 0);
    field(515, pressure, 0);
  }
  field(773, 0, 20);
  field(0, 0, 313);
  return Buffer.concat(parts);
}
