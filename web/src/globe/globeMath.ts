/**
 * Orthographic 3D globe projection, spherical culling, and Geohash grid math.
 *
 * Inspired by BitChat's zero-tile offline orthographic globe (Public Domain)
 * and adapted for Handshake's Space-Time Triad.
 */

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

export const MIN_ZOOM = 1.0;
export const MAX_ZOOM = 120_000.0;
export const MIN_PRECISION = 2;
export const MAX_PRECISION = 9;

export interface TrigTerms {
  sinLat: number;
  cosLat: number;
  sinLon: number;
  cosLon: number;
}

export interface Projection {
  /** Disc coordinates in units of globe radius; +x right, +y down. */
  x: number;
  y: number;
  /** Cosine of angular distance from center; negative on far hemisphere. */
  cosC: number;
}

export interface BoundingCap {
  capX: number;
  capY: number;
  capZ: number;
  capCullThreshold: number;
}

export interface GeohashBounds {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
  lat: number;
  lon: number;
}

export interface GeohashLevelInfo {
  level: "region" | "province" | "city" | "neighborhood" | "block" | "building";
  labelEs: string;
  labelEn: string;
  dimensionText: string;
}

export interface GeohashHierarchyItem extends GeohashLevelInfo {
  precision: number;
  geohash: string;
}

/**
 * Canonical BitChat-style spatial hierarchy levels exposed in the level selector.
 */
export const CANONICAL_GEOHASH_PRECISIONS = [2, 4, 5, 6, 7, 8] as const;

/**
 * Computes the complete nested geohash hierarchy (Región -> Edificio) for a coordinate.
 */
export function getGeohashHierarchy(lat: number, lon: number): GeohashHierarchyItem[] {
  const full = encodeGeohashFast(lat, lon, MAX_PRECISION);
  return CANONICAL_GEOHASH_PRECISIONS.map((precision) => ({
    precision,
    geohash: full.slice(0, precision),
    ...getGeohashCoverage(precision),
  }));
}

/**
 * Validates whether a string is a syntactically valid Base32 geohash (length 1..12).
 */
export function isValidGeohash(value: string): boolean {
  const clean = value.trim().replace(/^#/, "").toLowerCase();
  if (clean.length < 1 || clean.length > 12) return false;
  for (let i = 0; i < clean.length; i++) {
    if (BASE32.indexOf(clean[i]) === -1) return false;
  }
  return true;
}

export function normalizeLon(lon: number): number {
  let l = lon;
  while (l > 180) l -= 360;
  while (l < -180) l += 360;
  return l;
}

export function clampLat(lat: number): number {
  return Math.max(-85, Math.min(85, lat));
}

export function makeTrigTerms(lat: number, lon: number): TrigTerms {
  const latRad = lat * DEG_TO_RAD;
  const lonRad = lon * DEG_TO_RAD;
  return {
    sinLat: Math.sin(latRad),
    cosLat: Math.cos(latRad),
    sinLon: Math.sin(lonRad),
    cosLon: Math.cos(lonRad),
  };
}

/**
 * Precomputed per-frame orthographic projector centered at (centerLat, centerLon).
 * Eliminates redundant center trig and supports O(1) spherical bounding-cap culling.
 */
export class PreparedProjector {
  readonly centerLat: number;
  readonly centerLon: number;
  private readonly sinCenterLat: number;
  private readonly cosCenterLat: number;
  private readonly sinCenterLon: number;
  private readonly cosCenterLon: number;
  private readonly camX: number;
  private readonly camY: number;
  private readonly camZ: number;

  constructor(centerLat: number, centerLon: number) {
    this.centerLat = centerLat;
    this.centerLon = normalizeLon(centerLon);
    const latRad = this.centerLat * DEG_TO_RAD;
    const lonRad = this.centerLon * DEG_TO_RAD;
    this.sinCenterLat = Math.sin(latRad);
    this.cosCenterLat = Math.cos(latRad);
    this.sinCenterLon = Math.sin(lonRad);
    this.cosCenterLon = Math.cos(lonRad);
    this.camX = this.cosCenterLat * this.cosCenterLon;
    this.camY = this.cosCenterLat * this.sinCenterLon;
    this.camZ = this.sinCenterLat;
  }

  /** O(1) spherical bounding-cap horizon cull. */
  mayBeVisible(cap: BoundingCap): boolean {
    if (cap.capCullThreshold <= -1.5) return true;
    const dot = this.camX * cap.capX + this.camY * cap.capY + this.camZ * cap.capZ;
    return dot >= cap.capCullThreshold;
  }

  /** Projects precomputed trigonometric terms onto the unit sphere disc. */
  projectTerms(t: TrigTerms): Projection {
    const sinDeltaLon = t.sinLon * this.cosCenterLon - t.cosLon * this.sinCenterLon;
    const cosDeltaLon = t.cosLon * this.cosCenterLon + t.sinLon * this.sinCenterLon;
    return {
      x: t.cosLat * sinDeltaLon,
      y: -(this.cosCenterLat * t.sinLat - this.sinCenterLat * t.cosLat * cosDeltaLon),
      cosC: this.sinCenterLat * t.sinLat + this.cosCenterLat * t.cosLat * cosDeltaLon,
    };
  }

  /** Projects raw (lat, lon) in degrees onto the unit sphere disc. */
  projectLatLon(lat: number, lon: number): Projection {
    return this.projectTerms(makeTrigTerms(lat, lon));
  }

  /**
   * Inverse orthographic projection: maps normalized disc coordinates (dx, dy)
   * where +x is right, +y is down, and radius = 1 back to (lat, lon).
   * Returns null if outside the unit disc.
   */
  unproject(dx: number, dy: number): { lat: number; lon: number } | null {
    const rhoSq = dx * dx + dy * dy;
    if (rhoSq > 1.0) return null;
    if (rhoSq < 1e-12) {
      return { lat: this.centerLat, lon: this.centerLon };
    }
    const rho = Math.sqrt(rhoSq);
    const c = Math.asin(Math.min(1, rho));
    const sinC = rho;
    const cosC = Math.cos(c);

    // Screen y points down, north points up -> invert dy
    const yNorth = -dy;
    const sinLat = cosC * this.sinCenterLat + (yNorth * sinC * this.cosCenterLat) / rho;
    const lat = Math.asin(Math.max(-1, Math.min(1, sinLat))) * RAD_TO_DEG;

    const lonRad =
      this.centerLon * DEG_TO_RAD +
      Math.atan2(
        dx * sinC,
        rho * this.cosCenterLat * cosC - yNorth * this.sinCenterLat * sinC
      );
    const lon = normalizeLon(lonRad * RAD_TO_DEG);
    return { lat, lon };
  }
}

/**
 * Decodes a geohash into its full bounding box and center coordinates.
 */
export function decodeGeohashBounds(geohash: string): GeohashBounds {
  let isEven = true;
  let latMin = -90.0;
  let latMax = 90.0;
  let lonMin = -180.0;
  let lonMax = 180.0;

  const clean = geohash.trim().toLowerCase();
  for (let i = 0; i < clean.length; i++) {
    const cd = BASE32.indexOf(clean[i]);
    if (cd === -1) continue;
    for (let j = 0; j < 5; j++) {
      const mask = 1 << (4 - j);
      if (isEven) {
        const mid = (lonMin + lonMax) / 2;
        if (cd & mask) lonMin = mid;
        else lonMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if (cd & mask) latMin = mid;
        else latMax = mid;
      }
      isEven = !isEven;
    }
  }

  return {
    minLat: latMin,
    maxLat: latMax,
    minLon: lonMin,
    maxLon: lonMax,
    lat: (latMin + latMax) / 2,
    lon: (lonMin + lonMax) / 2,
  };
}

/**
 * Encodes (lat, lon) into a geohash string of given precision.
 */
export function encodeGeohashFast(lat: number, lon: number, precision: number): string {
  let isEven = true;
  let bit = 0;
  let ch = 0;
  let hash = "";

  let latMin = -90.0;
  let latMax = 90.0;
  let lonMin = -180.0;
  let lonMax = 180.0;

  const clampedLat = Math.max(-89.999999, Math.min(89.999999, lat));
  const normLon = normalizeLon(lon);

  while (hash.length < precision) {
    if (isEven) {
      const mid = (lonMin + lonMax) / 2;
      if (normLon >= mid) {
        ch |= 1 << (4 - bit);
        lonMin = mid;
      } else {
        lonMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (clampedLat >= mid) {
        ch |= 1 << (4 - bit);
        latMin = mid;
      } else {
        latMax = mid;
      }
    }
    isEven = !isEven;
    if (bit < 4) {
      bit++;
    } else {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

/**
 * Returns the target geohash plus its surrounding ring of cells (3x3 grid)
 * computed geometrically from the cell's lat/lon step.
 */
export function geohashGridCells(centerGeohash: string, radiusRings = 1): string[] {
  if (!centerGeohash) return [];
  const precision = centerGeohash.length;
  const b = decodeGeohashBounds(centerGeohash);
  const dLat = b.maxLat - b.minLat;
  const dLon = b.maxLon - b.minLon;

  const seen = new Set<string>();
  const cells: string[] = [];

  for (let rLat = -radiusRings; rLat <= radiusRings; rLat++) {
    for (let rLon = -radiusRings; rLon <= radiusRings; rLon++) {
      const lat = b.lat + rLat * dLat;
      if (lat < -89.9 || lat > 89.9) continue;
      const lon = normalizeLon(b.lon + rLon * dLon);
      const gh = encodeGeohashFast(lat, lon, precision);
      if (!seen.has(gh)) {
        seen.add(gh);
        cells.push(gh);
      }
    }
  }
  return cells;
}

/**
 * Maps a geohash precision (2..9) to an ideal orthographic zoom factor so the
 * selected cell frames comfortably around the center crosshair.
 */
export function zoomForPrecision(precision: number): number {
  switch (Math.max(MIN_PRECISION, Math.min(MAX_PRECISION, Math.round(precision)))) {
    case 2:
      return 1.35;
    case 3:
      return 6.5;
    case 4:
      return 28;
    case 5:
      return 180;
    case 6:
      return 780;
    case 7:
      return 5_200;
    case 8:
      return 24_000;
    case 9:
      return 95_000;
    default:
      return 180;
  }
}

/**
 * Derives the active geohash precision from the current orthographic zoom level.
 */
export function precisionForZoom(zoom: number): number {
  if (zoom < 3.2) return 2;
  if (zoom < 14) return 3;
  if (zoom < 75) return 4;
  if (zoom < 400) return 5;
  if (zoom < 2_200) return 6;
  if (zoom < 12_000) return 7;
  if (zoom < 50_000) return 8;
  return 9;
}

/**
 * Human-readable spatial scale metadata for a geohash precision, inspired by
 * BitChat's GeohashCoverage.
 */
export function getGeohashCoverage(precision: number): GeohashLevelInfo {
  const len = Math.max(1, Math.min(12, Math.round(precision)));
  const maxMetersMap: Record<number, number> = {
    1: 5_000_000,
    2: 1_250_000,
    3: 156_000,
    4: 39_100,
    5: 4_890,
    6: 1_220,
    7: 153,
    8: 38.2,
    9: 4.77,
    10: 1.19,
  };
  const meters = maxMetersMap[len] ?? 1.19 * Math.pow(0.25, len - 10);
  const dimensionText =
    meters >= 1000
      ? `~${meters >= 100_000 ? Math.round(meters / 1000) : (meters / 1000).toFixed(1)} km`
      : `~${meters >= 10 ? Math.round(meters) : meters.toFixed(1)} m`;

  if (len <= 2) {
    return { level: "region", labelEs: "Región", labelEn: "Region", dimensionText };
  }
  if (len <= 4) {
    return { level: "province", labelEs: "Provincia", labelEn: "Province", dimensionText };
  }
  if (len === 5) {
    return { level: "city", labelEs: "Ciudad", labelEn: "City", dimensionText };
  }
  if (len === 6) {
    return { level: "neighborhood", labelEs: "Barrio", labelEn: "Neighborhood", dimensionText };
  }
  if (len === 7) {
    return { level: "block", labelEs: "Manzana", labelEn: "Block", dimensionText };
  }
  return { level: "building", labelEs: "Edificio", labelEn: "Building", dimensionText };
}
