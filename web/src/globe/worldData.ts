/**
 * Bundled Natural Earth (Public Domain) world geometry loader for the zero-tile
 * offline orthographic globe.
 *
 * Precomputes per-vertex trig terms and O(1) spherical bounding-cap cull
 * thresholds once on first access so 60fps Canvas draws perform zero JSON parsing
 * and minimal trigonometry.
 */

import rawLand from "./data/world_land.json";
import rawBorders from "./data/world_borders.json";
import rawCities from "./data/world_cities.json";
import {
  type BoundingCap,
  type TrigTerms,
  makeTrigTerms,
  normalizeLon,
} from "./globeMath";

export interface GlobeRing extends BoundingCap {
  lats: number[];
  lons: number[];
  terms: TrigTerms[];
  wrapsPole: boolean;
}

export interface GlobeCity {
  name: string;
  lat: number;
  lon: number;
  rank: number;
  capital: boolean;
  megacity: boolean;
  pop: number;
  terms: TrigTerms;
}

export interface GlobeWorldData {
  land: GlobeRing[];
  borders: GlobeRing[];
  cities: GlobeCity[];
}

function buildRing(coords: number[][]): GlobeRing {
  const n = coords.length;
  const lats: number[] = new Array(n);
  const lons: number[] = new Array(n);
  const terms: TrigTerms[] = new Array(n);

  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  let dLonSum = 0;

  for (let i = 0; i < n; i++) {
    const lon = coords[i][0];
    const lat = coords[i][1];
    lats[i] = lat;
    lons[i] = lon;
    const t = makeTrigTerms(lat, lon);
    terms[i] = t;
    sumX += t.cosLat * t.cosLon;
    sumY += t.cosLat * t.sinLon;
    sumZ += t.sinLat;

    const prevLon = coords[i === 0 ? n - 1 : i - 1][0];
    dLonSum += normalizeLon(lon - prevLon);
  }

  const wrapsPole = Math.abs(dLonSum) > 180;
  const len = Math.sqrt(sumX * sumX + sumY * sumY + sumZ * sumZ);

  let capX = 0;
  let capY = 0;
  let capZ = 1;
  let capCullThreshold = -2.0; // Never cull degenerate/pole-wrapping rings

  if (!wrapsPole && len > 1e-6 && n > 0) {
    capX = sumX / len;
    capY = sumY / len;
    capZ = sumZ / len;

    // Find the farthest vertex from the cap center (smallest dot product = cos(maxAngle))
    let minDot = 1.0;
    for (let i = 0; i < n; i++) {
      const t = terms[i];
      const vx = t.cosLat * t.cosLon;
      const vy = t.cosLat * t.sinLon;
      const vz = t.sinLat;
      const dot = capX * vx + capY * vy + capZ * vz;
      if (dot < minDot) minDot = dot;
    }

    // Ring is strictly behind horizon if angular distance from camera to cap > 90° + maxAngle
    // cos(90° + maxAngle) = -sin(maxAngle) = -sqrt(1 - minDot^2)
    const clampedMin = Math.max(-1, Math.min(1, minDot));
    if (clampedMin > 0) {
      const sinMax = Math.sqrt(Math.max(0, 1 - clampedMin * clampedMin));
      // Small safety margin for coastline stroke/edges
      capCullThreshold = -sinMax - 0.04;
    }
  }

  return {
    lats,
    lons,
    terms,
    wrapsPole,
    capX,
    capY,
    capZ,
    capCullThreshold,
  };
}

function parseGeometryCollection(collection: { geometries: Array<{ type: string; coordinates: any }> }): GlobeRing[] {
  const rings: GlobeRing[] = [];
  for (const geom of collection.geometries) {
    if (geom.type === "Polygon") {
      for (const ring of geom.coordinates as number[][][]) {
        if (ring.length >= 3) rings.push(buildRing(ring));
      }
    } else if (geom.type === "MultiPolygon") {
      for (const poly of geom.coordinates as number[][][][]) {
        for (const ring of poly) {
          if (ring.length >= 3) rings.push(buildRing(ring));
        }
      }
    } else if (geom.type === "LineString") {
      const line = geom.coordinates as number[][];
      if (line.length >= 2) rings.push(buildRing(line));
    } else if (geom.type === "MultiLineString") {
      for (const line of geom.coordinates as number[][][]) {
        if (line.length >= 2) rings.push(buildRing(line));
      }
    }
  }
  return rings;
}

let cachedWorldData: GlobeWorldData | null = null;

/**
 * Returns the cached, precomputed Natural Earth world dataset (land, borders, cities).
 */
export function getWorldData(): GlobeWorldData {
  if (cachedWorldData) return cachedWorldData;

  const land = parseGeometryCollection(rawLand as any);
  const borders = parseGeometryCollection(rawBorders as any);
  const rawList = (rawCities as any).cities as Array<{
    n: string;
    r: number;
    cap: number;
    mega: number;
    pop?: number;
    lon: number;
    lat: number;
  }>;

  const cities: GlobeCity[] = rawList
    .map((c) => ({
      name: c.n,
      lat: c.lat,
      lon: c.lon,
      rank: c.r,
      capital: Boolean(c.cap),
      megacity: Boolean(c.mega),
      pop: c.pop ?? 0,
      terms: makeTrigTerms(c.lat, c.lon),
    }))
    .sort((a, b) => {
      if (a.megacity !== b.megacity) return a.megacity ? -1 : 1;
      if (a.capital !== b.capital) return a.capital ? -1 : 1;
      return b.pop - a.pop;
    });

  cachedWorldData = { land, borders, cities };
  return cachedWorldData;
}
