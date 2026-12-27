/**
 * @fileoverview Interpolate a GFS column at MSL heights or standard pressure altitudes.
 * @module services/aviation-weather/gfs-profile
 */
type Level = { hPa: number; heightM: number; u: number; v: number; kelvin: number };
export type Profile = { surfaceM: number; levels: Level[] };

/** ICAO standard atmosphere, first lapse-rate layer and the isothermal layer above 11 km. */
function pressureAltitudeM(hPa: number): number {
  return hPa >= 226.3206
    ? (288.15 / 0.0065) * (1 - (hPa / 1013.25) ** ((287.05287 * 0.0065) / 9.80665))
    : 11000 + ((287.05287 * 216.65) / 9.80665) * Math.log(226.3206 / hPa);
}

/** Only adjacent pressure surfaces strictly above model terrain may bracket a sample. */
export function windsAt(profile: Profile, altitudeFt: number) {
  const height = (level: Level) =>
    altitudeFt < 18000 ? level.heightM : pressureAltitudeM(level.hPa);
  const target = altitudeFt * 0.3048;
  for (const [i, high] of profile.levels.entries()) {
    const low = profile.levels[i - 1];
    if (!low || low.heightM <= profile.surfaceM || high.heightM <= low.heightM) continue;
    const lowerM = height(low);
    const upperM = height(high);
    if (target < lowerM || target > upperM) continue;
    const fraction = (target - lowerM) / (upperM - lowerM);
    const interpolate = (key: 'u' | 'v' | 'kelvin') => low[key] + fraction * (high[key] - low[key]);
    const u = interpolate('u');
    const v = interpolate('v');
    const speed_kt = Math.round((Math.hypot(u, v) * 36000) / 1852) / 10;
    return {
      altitude_ft: altitudeFt,
      direction_true_deg:
        speed_kt === 0 ? null : (Math.round((Math.atan2(-u, -v) * 180) / Math.PI) + 360) % 360,
      speed_kt,
      temp_c: Math.round((interpolate('kelvin') - 273.15) * 10) / 10,
    };
  }
  return { altitude_ft: altitudeFt, direction_true_deg: null, speed_kt: null, temp_c: null };
}
