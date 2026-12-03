/**
 * Pure HTML5 2D Canvas renderer for the zero-tile offline orthographic globe.
 *
 * Features:
 * - Zero WebGL, zero external tile servers, 100% offline & privacy-preserving.
 * - Seamless infinite zoom from planetary view (precision 2) to building level (precision 9).
 * - Adaptive motion detail (full / balanced / fast) during drag/zoom.
 * - Geohash lattice overlay with selected cell highlight and neighbor labels.
 * - Live spatial activity beacons (aggregating local, P2P, and trusted messages).
 */

import {
  PreparedProjector,
  type TrigTerms,
  decodeGeohashBounds,
  geohashGridCells,
  makeTrigTerms,
} from "./globeMath";
import type { GlobeRing, GlobeWorldData } from "./worldData";

export type GlobeMotionDetail = "full" | "balanced" | "fast";

export interface GlobeColors {
  background: string;
  accent: string;
  land: string;
  coastline: string;
  border: string;
  oceanCenter: string;
  oceanEdge: string;
  atmosphere: string;
  graticule: string;
  grid: string;
  gridSelectedFill: string;
  label: string;
  labelHalo: string;
  beaconActive: string;
  beaconTrusted: string;
  beaconUser: string;
  crosshair: string;
  fontFamily: string;
}

export interface GlobeActivityBeacon {
  geohash: string;
  lat: number;
  lon: number;
  terms: TrigTerms;
  count: number;
  hasTrusted: boolean;
  hasPinned: boolean;
  sampleText?: string;
}

export interface GlobeRenderParams {
  width: number;
  height: number;
  centerLat: number;
  centerLon: number;
  zoom: number;
  selectedGeohash: string;
  userCoords: [number, number];
  detail: GlobeMotionDetail;
  colors: GlobeColors;
  world: GlobeWorldData;
  beacons: GlobeActivityBeacon[];
  pulsePhase: number;
}

interface GraticuleCurves {
  full: TrigTerms[][];
  balanced: TrigTerms[][];
  fast: TrigTerms[][];
}

function buildGraticuleCurves(step: number): TrigTerms[][] {
  const curves: TrigTerms[][] = [];
  for (let lat = -75; lat <= 75; lat += 15) {
    const line: TrigTerms[] = [];
    for (let lon = -180; lon <= 180; lon += step) {
      line.push(makeTrigTerms(lat, lon));
    }
    curves.push(line);
  }
  for (let lon = -180; lon < 180; lon += 15) {
    const line: TrigTerms[] = [];
    for (let lat = -90; lat <= 90; lat += step) {
      line.push(makeTrigTerms(lat, lon));
    }
    curves.push(line);
  }
  return curves;
}

let cachedGraticules: GraticuleCurves | null = null;
function getGraticules(detail: GlobeMotionDetail): TrigTerms[][] {
  if (!cachedGraticules) {
    cachedGraticules = {
      full: buildGraticuleCurves(5),
      balanced: buildGraticuleCurves(10),
      fast: buildGraticuleCurves(15),
    };
  }
  return cachedGraticules[detail];
}

/**
 * Computes base globe radius for a given viewport size and zoom multiplier.
 */
export function computeGlobeRadius(width: number, height: number, zoom: number): number {
  const baseRadius = Math.min(width, height) * 0.42;
  return baseRadius * zoom;
}

function drawRingPolyline(
  ctx: CanvasRenderingContext2D,
  ring: GlobeRing,
  projector: PreparedProjector,
  cx: number,
  cy: number,
  r: number,
  stride: number,
  closePath: boolean,
  width: number,
  height: number
) {
  const n = ring.terms.length;
  if (n < 2) return;

  let started = false;
  let prevX = 0;
  let prevY = 0;
  let prevVisible = false;
  const maxJumpSq = (r * 0.35) * (r * 0.35);
  const pad = Math.max(width, height) * 0.6;

  const limit = closePath ? n + 1 : n;
  for (let idx = 0; idx < limit; idx += stride) {
    const i = idx >= n ? 0 : idx;
    const p = projector.projectTerms(ring.terms[i]);
    const sx = cx + p.x * r;
    const sy = cy + p.y * r;

    if (p.cosC >= -0.02) {
      // Rough viewport clamp to avoid astronomically large canvas coords at high zoom
      const inBounds = sx > -pad && sx < width + pad && sy > -pad && sy < height + pad;
      if (!started || !prevVisible) {
        if (inBounds || r < width * 3) {
          ctx.moveTo(sx, sy);
          started = true;
        }
      } else {
        const dx = sx - prevX;
        const dy = sy - prevY;
        if (dx * dx + dy * dy > maxJumpSq && r < width * 2) {
          ctx.moveTo(sx, sy);
        } else {
          ctx.lineTo(sx, sy);
        }
      }
      prevX = sx;
      prevY = sy;
      prevVisible = true;
    } else {
      prevVisible = false;
    }
  }
}

function drawGeohashCellPath(
  ctx: CanvasRenderingContext2D,
  geohash: string,
  projector: PreparedProjector,
  cx: number,
  cy: number,
  r: number
): { centerX: number; centerY: number; visible: boolean; pixelWidth: number; cosC: number } {
  const b = decodeGeohashBounds(geohash);
  const spanLat = b.maxLat - b.minLat;
  const spanLon = b.maxLon - b.minLon;
  // Spherical adaptive subdivision (BitChat-inspired) so large precision-2/3/4 cells curve cleanly along the globe
  const steps = Math.min(32, Math.max(4, Math.ceil(spanLat / 1.5)));
  const pts: Array<{ x: number; y: number; cosC: number }> = [];

  // North edge (minLon -> maxLon at maxLat)
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    pts.push(projector.projectLatLon(b.maxLat, b.minLon + spanLon * t));
  }
  // East edge (maxLat -> minLat at maxLon)
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    pts.push(projector.projectLatLon(b.maxLat - spanLat * t, b.maxLon));
  }
  // South edge (maxLon -> minLon at minLat)
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    pts.push(projector.projectLatLon(b.minLat, b.maxLon - spanLon * t));
  }
  // West edge (minLat -> maxLat at minLon)
  for (let s = 1; s < steps; s++) {
    const t = s / steps;
    pts.push(projector.projectLatLon(b.minLat + spanLat * t, b.minLon));
  }

  const centerProj = projector.projectLatLon(b.lat, b.lon);
  const visibleCount = pts.filter((p) => p.cosC > 0.005).length;
  if (visibleCount < 3 || centerProj.cosC <= -0.1) {
    return { centerX: 0, centerY: 0, visible: false, pixelWidth: 0, cosC: centerProj.cosC };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  ctx.beginPath();
  let moved = false;
  for (const p of pts) {
    if (p.cosC <= -0.02) continue;
    const sx = cx + p.x * r;
    const sy = cy + p.y * r;
    if (sx < minX) minX = sx;
    if (sx > maxX) maxX = sx;
    if (!moved) {
      ctx.moveTo(sx, sy);
      moved = true;
    } else {
      ctx.lineTo(sx, sy);
    }
  }
  ctx.closePath();

  return {
    centerX: cx + centerProj.x * r,
    centerY: cy + centerProj.y * r,
    visible: true,
    pixelWidth: maxX - minX,
    cosC: centerProj.cosC,
  };
}

function drawHaloedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  color: string,
  haloColor: string,
  haloWidth = 3
) {
  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineWidth = haloWidth;
  ctx.strokeStyle = haloColor;
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.restore();
}

/**
 * Renders one full orthographic globe frame onto a 2D Canvas context.
 */
export function renderGlobeFrame(ctx: CanvasRenderingContext2D, params: GlobeRenderParams): void {
  const {
    width,
    height,
    centerLat,
    centerLon,
    zoom,
    selectedGeohash,
    userCoords,
    detail,
    colors,
    world,
    beacons,
    pulsePhase,
  } = params;

  if (width <= 0 || height <= 0) return;

  const cx = width / 2;
  const cy = height / 2;
  const r = computeGlobeRadius(width, height, zoom);
  const coverRadius = Math.hypot(cx, cy) + 2;
  const discCoversScreen = r > coverRadius;
  const gradientsMatter = r < Math.min(width, height) * 8;
  const projector = new PreparedProjector(centerLat, centerLon);

  const stride = detail === "full" ? 1 : 2;
  const showBorders = detail !== "fast" && zoom < 350;
  const showCityLabels = detail === "full" && zoom < 6000;

  // 1. Background
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = colors.background;
  ctx.fillRect(0, 0, width, height);

  // 2. Atmosphere glow (only when globe edge is visible)
  if (!discCoversScreen) {
    const atmoRadius = r * 1.2;
    const atmoGrad = ctx.createRadialGradient(cx, cy, r * 0.85, cx, cy, atmoRadius);
    atmoGrad.addColorStop(0, colors.atmosphere);
    atmoGrad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = atmoGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, atmoRadius, 0, Math.PI * 2);
    ctx.fill();
  }

  // 3. Ocean sphere (or flat ocean fill at extreme zoom)
  ctx.save();
  if (!discCoversScreen) {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.clip();
  }

  if (gradientsMatter) {
    const oceanGrad = ctx.createRadialGradient(
      cx - r * 0.28,
      cy - r * 0.32,
      r * 0.05,
      cx,
      cy,
      r * 1.35
    );
    oceanGrad.addColorStop(0, colors.oceanCenter);
    oceanGrad.addColorStop(0.7, colors.oceanCenter);
    oceanGrad.addColorStop(1, colors.oceanEdge);
    ctx.fillStyle = oceanGrad;
  } else {
    ctx.fillStyle = colors.oceanCenter;
  }
  ctx.fillRect(0, 0, width, height);

  // 4. Graticule (only useful below very deep zoom)
  if (zoom < 120) {
    ctx.beginPath();
    ctx.strokeStyle = colors.graticule;
    ctx.lineWidth = 0.8;
    const curves = getGraticules(detail);
    for (const curve of curves) {
      let drawing = false;
      for (let i = 0; i < curve.length; i++) {
        const p = projector.projectTerms(curve[i]);
        if (p.cosC > 0) {
          const sx = cx + p.x * r;
          const sy = cy + p.y * r;
          if (!drawing) {
            ctx.moveTo(sx, sy);
            drawing = true;
          } else {
            ctx.lineTo(sx, sy);
          }
        } else {
          drawing = false;
        }
      }
    }
    ctx.stroke();
  }

  // 5. Landmasses (Natural Earth 110m — skipped only when zoomed past city-block precision where vector coast is far away)
  if (zoom < 8000) {
    ctx.beginPath();
    for (const ring of world.land) {
      if (!projector.mayBeVisible(ring)) continue;
      drawRingPolyline(ctx, ring, projector, cx, cy, r, stride, true, width, height);
    }
    ctx.fillStyle = colors.land;
    ctx.fill();
    ctx.strokeStyle = colors.coastline;
    ctx.lineWidth = Math.max(0.7, Math.min(1.6, 0.9 + Math.log10(zoom + 1) * 0.25));
    ctx.stroke();
  }

  // 6. Country Borders (admin-0)
  if (showBorders) {
    ctx.beginPath();
    for (const ring of world.borders) {
      if (!projector.mayBeVisible(ring)) continue;
      drawRingPolyline(ctx, ring, projector, cx, cy, r, stride, false, width, height);
    }
    ctx.strokeStyle = colors.border;
    ctx.lineWidth = 0.7;
    ctx.stroke();
  }

  // 7. Geohash Grid (BitChat-style selected double-stroke halo + 8 neighbors + haloed labels)
  if (selectedGeohash) {
    const gridRingRadius = zoom > 400 ? 2 : 1;
    const cells = geohashGridCells(selectedGeohash, gridRingRadius);

    // Draw neighbor cells first with subtle fill & crisp outline
    const labelQueue: Array<{ text: string; x: number; y: number; selected: boolean; cosC: number }> = [];

    for (const cell of cells) {
      if (cell === selectedGeohash) continue;
      const metrics = drawGeohashCellPath(ctx, cell, projector, cx, cy, r);
      if (!metrics.visible) continue;

      ctx.save();
      ctx.globalAlpha = 0.05;
      ctx.fillStyle = colors.grid;
      ctx.fill();
      ctx.restore();

      ctx.strokeStyle = colors.grid;
      ctx.lineWidth = 0.9;
      ctx.stroke();

      if (metrics.pixelWidth > 46 && metrics.cosC > 0.12) {
        labelQueue.push({
          text: `#${cell}`,
          x: metrics.centerX,
          y: metrics.centerY,
          selected: false,
          cosC: metrics.cosC,
        });
      }
    }

    // Draw selected cell prominently on top with soft outer halo + razor-sharp inner stroke
    const sel = drawGeohashCellPath(ctx, selectedGeohash, projector, cx, cy, r);
    if (sel.visible) {
      ctx.fillStyle = colors.gridSelectedFill;
      ctx.fill();

      ctx.save();
      ctx.globalAlpha = 0.34;
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = 4.6;
      ctx.stroke();
      ctx.restore();

      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = 2.0;
      ctx.stroke();

      if (sel.pixelWidth > 36) {
        // Position selected label slightly below the center crosshair so it never collides with reticle
        labelQueue.push({
          text: `#${selectedGeohash}`,
          x: sel.centerX,
          y: sel.centerY + 22,
          selected: true,
          cosC: sel.cosC,
        });
      }
    }

    // Render haloed geohash labels in a final pass so they sit cleanly above all grid lines
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const lbl of labelQueue) {
      ctx.font = lbl.selected
        ? `700 12px ${colors.fontFamily}`
        : `500 10px ${colors.fontFamily}`;
      ctx.save();
      ctx.globalAlpha = lbl.selected ? 1.0 : Math.min(0.85, Math.max(0.35, lbl.cosC));
      drawHaloedText(
        ctx,
        lbl.text,
        lbl.x,
        lbl.y,
        lbl.selected ? colors.accent : colors.label,
        colors.labelHalo,
        lbl.selected ? 3.5 : 2.6
      );
      ctx.restore();
    }
  }

  // 8. Cities (progressive rank visibility + collision avoidance)
  if (zoom >= 1.0 && zoom < 8000) {
    const maxRank =
      zoom < 1.8 ? 3 : zoom < 4 ? 5 : zoom < 14 ? 7 : zoom < 60 ? 9 : 12;
    const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    ctx.font = `500 10.5px ${colors.fontFamily}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";

    for (const city of world.cities) {
      if (city.rank > maxRank && !city.megacity && !(city.capital && zoom > 2.2)) {
        continue;
      }
      const p = projector.projectTerms(city.terms);
      if (p.cosC <= 0.08) continue;
      const sx = cx + p.x * r;
      const sy = cy + p.y * r;
      if (sx < 12 || sx > width - 12 || sy < 12 || sy > height - 12) continue;

      // City dot
      ctx.fillStyle = colors.label;
      ctx.beginPath();
      ctx.arc(sx, sy, city.megacity || city.capital ? 2.1 : 1.4, 0, Math.PI * 2);
      ctx.fill();

      if (showCityLabels && placedBoxes.length < 28) {
        const textW = city.name.length * 6.4 + 10;
        const box = { x1: sx + 4, y1: sy - 7, x2: sx + 4 + textW, y2: sy + 7 };
        const overlaps = placedBoxes.some(
          (b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2)
        );
        if (!overlaps) {
          placedBoxes.push(box);
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = colors.labelHalo;
          ctx.strokeText(city.name, sx + 5, sy);
          ctx.fillStyle = colors.label;
          ctx.fillText(city.name, sx + 5, sy);
        }
      }
    }
  }

  // 9. User Position Beacon (subtle hollow ring)
  const userProj = projector.projectLatLon(userCoords[0], userCoords[1]);
  if (userProj.cosC > 0) {
    const ux = cx + userProj.x * r;
    const uy = cy + userProj.y * r;
    if (ux > -20 && ux < width + 20 && uy > -20 && uy < height + 20) {
      ctx.strokeStyle = colors.beaconUser;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(ux, uy, 6 + Math.sin(pulsePhase * 2) * 1.5, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = colors.beaconUser;
      ctx.beginPath();
      ctx.arc(ux, uy, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 10. Live Spatial Activity Beacons (Handshake messages & swarms)
  for (const beacon of beacons) {
    const p = projector.projectTerms(beacon.terms);
    if (p.cosC <= 0.02) continue;
    const bx = cx + p.x * r;
    const by = cy + p.y * r;
    if (bx < -24 || bx > width + 24 || by < -24 || by > height + 24) continue;

    const beaconColor = beacon.hasTrusted ? colors.beaconTrusted : colors.beaconActive;
    const baseSize = Math.min(9, 4 + Math.log2(beacon.count + 1) * 1.8);
    const pulse = (Math.sin(pulsePhase * 2.5 + beacon.lat) + 1) * 0.5;

    // Outer pulse ring
    ctx.save();
    ctx.globalAlpha = 0.25 + pulse * 0.25;
    ctx.fillStyle = beaconColor;
    ctx.beginPath();
    ctx.arc(bx, by, baseSize + 4 + pulse * 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Core dot
    ctx.fillStyle = beaconColor;
    ctx.beginPath();
    ctx.arc(bx, by, baseSize * 0.72, 0, Math.PI * 2);
    ctx.fill();

    // Count pill when multiple messages share the cell
    if (beacon.count > 1 && detail === "full") {
      ctx.font = `700 9.5px ${colors.fontFamily}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = colors.labelHalo;
      ctx.strokeStyle = colors.labelHalo;
      ctx.lineWidth = 2.5;
      ctx.strokeText(`${beacon.count}`, bx, by - baseSize - 5);
      ctx.fillStyle = beaconColor;
      ctx.fillText(`${beacon.count}`, bx, by - baseSize - 5);
    }
  }

  // 11. Subtle Globe Rim Stroke
  if (!discCoversScreen) {
    ctx.strokeStyle = colors.coastline;
    ctx.lineWidth = 1.0;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.restore();

  // 12. Center Crosshair Reticle (always centered on screen)
  ctx.save();
  ctx.strokeStyle = colors.crosshair;
  ctx.lineWidth = 1.25;
  const gap = 5;
  const arm = 12;

  ctx.beginPath();
  ctx.moveTo(cx - arm, cy);
  ctx.lineTo(cx - gap, cy);
  ctx.moveTo(cx + gap, cy);
  ctx.lineTo(cx + arm, cy);
  ctx.moveTo(cx, cy - arm);
  ctx.lineTo(cx, cy - gap);
  ctx.moveTo(cx, cy + gap);
  ctx.lineTo(cx, cy + arm);
  ctx.stroke();

  ctx.fillStyle = colors.crosshair;
  ctx.beginPath();
  ctx.arc(cx, cy, 1.8, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}
