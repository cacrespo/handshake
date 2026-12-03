import React, { useEffect, useRef, useState, useMemo, useCallback } from "react";
import {
  Crosshair,
  Flame,
  Minus,
  Plus,
  Navigation,
  Layers,
  Star,
  Compass,
} from "lucide-react";
import {
  MAX_PRECISION,
  MAX_ZOOM,
  MIN_PRECISION,
  MIN_ZOOM,
  PreparedProjector,
  clampLat,
  decodeGeohashBounds,
  encodeGeohashFast,
  getGeohashCoverage,
  getGeohashHierarchy,
  isValidGeohash,
  makeTrigTerms,
  normalizeLon,
  precisionForZoom,
  zoomForPrecision,
} from "./globeMath";
import {
  type GlobeActivityBeacon,
  type GlobeMotionDetail,
  computeGlobeRadius,
  renderGlobeFrame,
} from "./globeRenderer";
import { getWorldData } from "./worldData";
import { type AppThemeMode, type ColorSchemeMode, getGlobeColors } from "../theme";

export interface ZeroTileMarker {
  id: string;
  lat: number;
  lon: number;
  geohash: string;
  text: string;
  author: string;
  timestamp: number;
  isLocal: boolean;
  isTrusted: boolean;
  isPinned?: boolean;
  raw?: any;
}

export interface ZeroTileGlobeProps {
  markers: ZeroTileMarker[];
  userCoords: [number, number];
  activeCoords: [number, number];
  activePrecision: number;
  savedPlaces?: string[];
  onToggleSavePlace?: (geohash: string) => void;
  onPrecisionChange?: (precision: number) => void;
  onSelectLocation: (lat: number, lon: number, geohash: string) => void;
  onComposeHere?: (lat: number, lon: number, geohash: string) => void;
  onSwitchTo2D?: () => void;
  theme?: AppThemeMode;
  colorScheme?: ColorSchemeMode;
  className?: string;
}

export function buildActivityBeacons(
  markers: ZeroTileMarker[],
  precision: number
): GlobeActivityBeacon[] {
  const bucketPrecision = Math.max(2, Math.min(7, precision));
  const map = new Map<
    string,
    { count: number; hasTrusted: boolean; hasPinned: boolean; sampleText?: string }
  >();

  for (const m of markers) {
    const gh =
      m.geohash && m.geohash.length >= bucketPrecision
        ? m.geohash.slice(0, bucketPrecision).toLowerCase()
        : encodeGeohashFast(m.lat, m.lon, bucketPrecision);
    const existing = map.get(gh);
    if (existing) {
      existing.count += 1;
      existing.hasTrusted = existing.hasTrusted || m.isTrusted;
      existing.hasPinned = existing.hasPinned || Boolean(m.isPinned);
    } else {
      map.set(gh, {
        count: 1,
        hasTrusted: m.isTrusted,
        hasPinned: Boolean(m.isPinned),
        sampleText: m.text,
      });
    }
  }

  const beacons: GlobeActivityBeacon[] = [];
  for (const [gh, stats] of map.entries()) {
    const bounds = decodeGeohashBounds(gh);
    beacons.push({
      geohash: gh,
      lat: bounds.lat,
      lon: bounds.lon,
      terms: makeTrigTerms(bounds.lat, bounds.lon),
      count: stats.count,
      hasTrusted: stats.hasTrusted,
      hasPinned: stats.hasPinned,
      sampleText: stats.sampleText,
    });
  }
  return beacons.sort((a, b) => b.count - a.count);
}

/**
 * Interactive Zero-Tile Offline Orthographic 2D Canvas Globe.
 *
 * Inspired by BitChat's GeohashPickerView + Location Channels:
 * - Zero external tile servers, zero WebGL overhead, 100% offline.
 * - Fixed center crosshair selects the active geohash cell.
 * - Interactive 6-level Geohash Hierarchy selector (Región -> Edificio) with live counts.
 * - Direct #geohash teleportation & Saved Places bookmarks.
 * - Drag to spin with inertia, scroll/pinch to zoom seamlessly into the geohash grid.
 */
export const ZeroTileGlobe: React.FC<ZeroTileGlobeProps> = ({
  markers,
  userCoords,
  activeCoords,
  activePrecision,
  savedPlaces = [],
  onToggleSavePlace,
  onPrecisionChange,
  onSelectLocation,
  onComposeHere,
  onSwitchTo2D,
  theme = "glass",
  colorScheme = "dark",
  className = "",
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [canvasUnavailable, setCanvasUnavailable] = useState(false);
  const [teleportInput, setTeleportInput] = useState("");
  const [teleportError, setTeleportError] = useState(false);

  // Camera state stored in ref for smooth 60fps animation without React re-render per frame
  const cameraRef = useRef({
    lat: activeCoords[0],
    lon: activeCoords[1],
    zoom: zoomForPrecision(activePrecision),
    targetLat: activeCoords[0],
    targetLon: activeCoords[1],
    targetZoom: zoomForPrecision(activePrecision),
    velLat: 0,
    velLon: 0,
    isDragging: false,
    isAnimating: false,
    lastPointerX: 0,
    lastPointerY: 0,
    pointerDownX: 0,
    pointerDownY: 0,
    didDrag: false,
    lastInteractionAt: 0,
  });

  const [hudState, setHudState] = useState(() => {
    const clampedP = Math.max(MIN_PRECISION, Math.min(MAX_PRECISION, activePrecision));
    return {
      lat: activeCoords[0],
      lon: activeCoords[1],
      precision: clampedP,
      geohash: encodeGeohashFast(activeCoords[0], activeCoords[1], clampedP),
    };
  });

  const world = useMemo(() => getWorldData(), []);
  const colors = useMemo(() => getGlobeColors(theme, colorScheme), [theme, colorScheme]);
  const beacons = useMemo(
    () => buildActivityBeacons(markers, hudState.precision),
    [markers, hudState.precision]
  );

  // Compute nested geohash hierarchy (Región -> Edificio) with live message counts per level
  const hierarchyLevels = useMemo(() => {
    const levels = getGeohashHierarchy(hudState.lat, hudState.lon);
    return levels.map((item) => {
      const count = markers.reduce((acc, m) => {
        const mgh = (m.geohash || encodeGeohashFast(m.lat, m.lon, 7)).toLowerCase();
        return mgh.startsWith(item.geohash) ? acc + 1 : acc;
      }, 0);
      return { ...item, count };
    });
  }, [hudState.lat, hudState.lon, markers]);

  const propsRef = useRef({
    colors,
    beacons,
    userCoords,
    onSelectLocation,
    onPrecisionChange,
  });
  propsRef.current = {
    colors,
    beacons,
    userCoords,
    onSelectLocation,
    onPrecisionChange,
  };

  // Sync external activeCoords changes smoothly (e.g., clicking a message or saved place)
  useEffect(() => {
    const cam = cameraRef.current;
    const dLat = Math.abs(activeCoords[0] - cam.lat);
    const dLon = Math.abs(normalizeLon(activeCoords[1] - cam.lon));
    if (!cam.isDragging && (dLat > 0.0005 || dLon > 0.0005)) {
      cam.targetLat = activeCoords[0];
      cam.targetLon = activeCoords[1];
      cam.isAnimating = true;
      const p = precisionForZoom(cam.targetZoom);
      setHudState({
        lat: activeCoords[0],
        lon: activeCoords[1],
        precision: p,
        geohash: encodeGeohashFast(activeCoords[0], activeCoords[1], p),
      });
    }
  }, [activeCoords]);

  // Sync external precision changes
  useEffect(() => {
    const cam = cameraRef.current;
    const clampedP = Math.max(MIN_PRECISION, Math.min(MAX_PRECISION, activePrecision));
    const currentP = precisionForZoom(cam.targetZoom);
    if (!cam.isDragging && currentP !== clampedP) {
      cam.targetZoom = zoomForPrecision(clampedP);
      cam.isAnimating = true;
      setHudState((prev) => ({
        ...prev,
        precision: clampedP,
        geohash: encodeGeohashFast(prev.lat, prev.lon, clampedP),
      }));
    }
  }, [activePrecision]);

  const commitCurrentCell = useCallback(() => {
    const cam = cameraRef.current;
    const p = precisionForZoom(cam.zoom);
    const gh = encodeGeohashFast(cam.lat, cam.lon, p);
    setHudState((prev) => {
      if (
        prev.geohash === gh &&
        prev.precision === p &&
        Math.abs(prev.lat - cam.lat) < 0.0002 &&
        Math.abs(prev.lon - cam.lon) < 0.0002
      ) {
        return prev;
      }
      return { lat: cam.lat, lon: cam.lon, precision: p, geohash: gh };
    });
    propsRef.current.onPrecisionChange?.(p);
    propsRef.current.onSelectLocation(cam.lat, cam.lon, gh);
  }, []);

  const selectPrecision = useCallback((targetPrecision: number) => {
    const cam = cameraRef.current;
    const nextP = Math.max(MIN_PRECISION, Math.min(MAX_PRECISION, targetPrecision));
    cam.targetZoom = zoomForPrecision(nextP);
    cam.targetLat = cam.lat;
    cam.targetLon = cam.lon;
    cam.velLat = 0;
    cam.velLon = 0;
    cam.isAnimating = true;
    cam.lastInteractionAt = performance.now();

    const gh = encodeGeohashFast(cam.lat, cam.lon, nextP);
    setHudState({ lat: cam.lat, lon: cam.lon, precision: nextP, geohash: gh });
    propsRef.current.onPrecisionChange?.(nextP);
    propsRef.current.onSelectLocation(cam.lat, cam.lon, gh);
  }, []);

  const stepPrecision = useCallback(
    (delta: number) => {
      const cam = cameraRef.current;
      const currentP = precisionForZoom(cam.targetZoom);
      selectPrecision(currentP + delta);
    },
    [selectPrecision]
  );

  const flyToCoordinates = useCallback((lat: number, lon: number, targetPrecision?: number) => {
    const cam = cameraRef.current;
    cam.targetLat = clampLat(lat);
    cam.targetLon = normalizeLon(lon);
    const nextP =
      targetPrecision !== undefined
        ? Math.max(MIN_PRECISION, Math.min(MAX_PRECISION, targetPrecision))
        : precisionForZoom(cam.zoom);
    cam.targetZoom = zoomForPrecision(nextP);
    cam.velLat = 0;
    cam.velLon = 0;
    cam.isAnimating = true;
    cam.lastInteractionAt = performance.now();

    const gh = encodeGeohashFast(cam.targetLat, cam.targetLon, nextP);
    setHudState({ lat: cam.targetLat, lon: cam.targetLon, precision: nextP, geohash: gh });
    propsRef.current.onPrecisionChange?.(nextP);
    propsRef.current.onSelectLocation(cam.targetLat, cam.targetLon, gh);
  }, []);

  const teleportToGeohash = useCallback(
    (rawGeohash: string) => {
      const clean = rawGeohash.trim().replace(/^#/, "").toLowerCase();
      if (!isValidGeohash(clean)) {
        setTeleportError(true);
        return false;
      }
      setTeleportError(false);
      const bounds = decodeGeohashBounds(clean);
      const targetP = Math.max(MIN_PRECISION, Math.min(MAX_PRECISION, clean.length));
      flyToCoordinates(bounds.lat, bounds.lon, targetP);
      return true;
    },
    [flyToCoordinates]
  );

  const handleTeleportSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (teleportToGeohash(teleportInput)) {
      setTeleportInput("");
    }
  };

  // Main render & physics loop
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) {
      setCanvasUnavailable(true);
      return;
    }

    let width = container.clientWidth || 640;
    let height = container.clientHeight || 480;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      if (!container || !canvas) return;
      width = container.clientWidth || 640;
      height = container.clientHeight || 480;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };
    resize();

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(resize);
      resizeObserver.observe(container);
    } else {
      window.addEventListener("resize", resize);
    }

    let rafId = 0;
    let lastTime = performance.now();
    let hudSyncCounter = 0;

    const frame = (now: number) => {
      rafId = requestAnimationFrame(frame);
      const dt = Math.min(0.05, (now - lastTime) / 1000);
      lastTime = now;

      const cam = cameraRef.current;
      let moving = cam.isDragging;

      // Smooth flight animation
      if (cam.isAnimating && !cam.isDragging) {
        const ease = 1 - Math.exp(-10 * dt);
        const dLat = cam.targetLat - cam.lat;
        const dLon = normalizeLon(cam.targetLon - cam.lon);
        const logZoom = Math.log(cam.zoom);
        const targetLogZoom = Math.log(cam.targetZoom);
        const dLogZoom = targetLogZoom - logZoom;

        cam.lat = clampLat(cam.lat + dLat * ease);
        cam.lon = normalizeLon(cam.lon + dLon * ease);
        cam.zoom = Math.exp(logZoom + dLogZoom * ease);

        if (Math.abs(dLat) < 0.0005 && Math.abs(dLon) < 0.0005 && Math.abs(dLogZoom) < 0.004) {
          cam.lat = cam.targetLat;
          cam.lon = cam.targetLon;
          cam.zoom = cam.targetZoom;
          cam.isAnimating = false;
        } else {
          moving = true;
        }
      } else if (
        !cam.isDragging &&
        (Math.abs(cam.velLat) > 0.0001 || Math.abs(cam.velLon) > 0.0001)
      ) {
        // Inertia decay
        cam.lat = clampLat(cam.lat + cam.velLat);
        cam.lon = normalizeLon(cam.lon + cam.velLon);
        const damping = Math.pow(0.88, dt * 60);
        cam.velLat *= damping;
        cam.velLon *= damping;
        moving = true;

        if (Math.abs(cam.velLat) < 0.0005 && Math.abs(cam.velLon) < 0.0005) {
          cam.velLat = 0;
          cam.velLon = 0;
          commitCurrentCell();
        }
      }

      const detail: GlobeMotionDetail = moving ? "balanced" : "full";
      const precision = precisionForZoom(cam.zoom);
      const selectedGeohash = encodeGeohashFast(cam.lat, cam.lon, precision);

      // Update HUD state periodically while moving so crosshair readout feels live
      hudSyncCounter++;
      if (hudSyncCounter % 4 === 0) {
        setHudState((prev) => {
          if (prev.geohash === selectedGeohash && prev.precision === precision) {
            return prev;
          }
          return { lat: cam.lat, lon: cam.lon, precision, geohash: selectedGeohash };
        });
      }

      ctx!.save();
      ctx!.scale(dpr, dpr);
      renderGlobeFrame(ctx!, {
        width,
        height,
        centerLat: cam.lat,
        centerLon: cam.lon,
        zoom: cam.zoom,
        selectedGeohash,
        userCoords: propsRef.current.userCoords,
        detail,
        colors: propsRef.current.colors,
        world,
        beacons: propsRef.current.beacons,
        pulsePhase: now / 1000,
      });
      ctx!.restore();
    };

    rafId = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(rafId);
      if (resizeObserver) resizeObserver.disconnect();
      else window.removeEventListener("resize", resize);
    };
  }, [world, commitCurrentCell]);

  // Pointer & Wheel interaction handlers
  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const cam = cameraRef.current;
    cam.isDragging = true;
    cam.isAnimating = false;
    cam.velLat = 0;
    cam.velLon = 0;
    cam.lastPointerX = e.clientX;
    cam.lastPointerY = e.clientY;
    cam.pointerDownX = e.clientX;
    cam.pointerDownY = e.clientY;
    cam.didDrag = false;
    cam.lastInteractionAt = performance.now();
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const cam = cameraRef.current;
    if (!cam.isDragging || !containerRef.current) return;

    const dx = e.clientX - cam.lastPointerX;
    const dy = e.clientY - cam.lastPointerY;
    if (Math.hypot(e.clientX - cam.pointerDownX, e.clientY - cam.pointerDownY) > 4) {
      cam.didDrag = true;
    }

    const width = containerRef.current.clientWidth || 640;
    const height = containerRef.current.clientHeight || 480;
    const r = computeGlobeRadius(width, height, cam.zoom);

    const degPerPx = (180 / Math.PI) / Math.max(1, r);
    const cosLatScale = Math.max(0.18, Math.cos((cam.lat * Math.PI) / 180));

    const dLat = dy * degPerPx;
    const dLon = (-dx * degPerPx) / cosLatScale;

    cam.lat = clampLat(cam.lat + dLat);
    cam.lon = normalizeLon(cam.lon + dLon);
    cam.velLat = dLat * 0.45;
    cam.velLon = dLon * 0.45;
    cam.lastPointerX = e.clientX;
    cam.lastPointerY = e.clientY;
    cam.lastInteractionAt = performance.now();
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const cam = cameraRef.current;
    if (!cam.isDragging) return;
    cam.isDragging = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if capture already released
    }

    if (!cam.didDrag && containerRef.current) {
      // Tap / Click to focus tapped cell or coordinate smoothly under the crosshair!
      const rect = containerRef.current.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const r = computeGlobeRadius(rect.width, rect.height, cam.zoom);
      const dx = (x - rect.width / 2) / r;
      const dy = (y - rect.height / 2) / r;
      const projector = new PreparedProjector(cam.lat, cam.lon);
      const hit = projector.unproject(dx, dy);
      if (hit) {
        flyToCoordinates(hit.lat, hit.lon);
        return;
      }
    }

    if (Math.abs(cam.velLat) < 0.002 && Math.abs(cam.velLon) < 0.002) {
      commitCurrentCell();
    }
  };

  const handleDoubleClick = () => {
    stepPrecision(1);
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const cam = cameraRef.current;
    const factor = Math.exp(-e.deltaY * 0.0022);
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, cam.zoom * factor));
    cam.zoom = nextZoom;
    cam.targetZoom = nextZoom;
    cam.isAnimating = false;
    cam.lastInteractionAt = performance.now();

    const p = precisionForZoom(nextZoom);
    const gh = encodeGeohashFast(cam.lat, cam.lon, p);
    setHudState({ lat: cam.lat, lon: cam.lon, precision: p, geohash: gh });
    propsRef.current.onPrecisionChange?.(p);
    propsRef.current.onSelectLocation(cam.lat, cam.lon, gh);
  };

  const matchingActivityCount = useMemo(() => {
    const sel = hudState.geohash.toLowerCase();
    return beacons.reduce((sum, b) => {
      if (b.geohash === sel || b.geohash.startsWith(sel) || sel.startsWith(b.geohash)) {
        return sum + b.count;
      }
      return sum;
    }, 0);
  }, [beacons, hudState.geohash]);

  const coverage = useMemo(() => getGeohashCoverage(hudState.precision), [hudState.precision]);
  const isCurrentSaved = savedPlaces.includes(hudState.geohash);

  const renderLevelSelectorStrip = () => (
    <div
      className="globe-level-strip"
      role="tablist"
      aria-label="Niveles de precisión Geohash"
    >
      {hierarchyLevels.map((lvl) => {
        const isActive = hudState.precision === lvl.precision;
        return (
          <button
            key={lvl.precision}
            type="button"
            role="tab"
            aria-selected={isActive}
            className={`globe-level-pill ${isActive ? "active" : ""}`}
            onClick={() => selectPrecision(lvl.precision)}
            title={`${lvl.labelEs} (#${lvl.geohash} · ${lvl.dimensionText})`}
          >
            <span className="level-pill-name">{lvl.labelEs}</span>
            <code className="level-pill-hash">#{lvl.geohash}</code>
            {lvl.count > 0 && <span className="level-pill-count">{lvl.count}</span>}
          </button>
        );
      })}
    </div>
  );

  if (canvasUnavailable) {
    return (
      <div
        className={`zero-tile-globe-fallback ${className}`}
        data-testid="globe-view-fallback"
      >
        <div className="globe-fallback-card">
          <div className="globe-fallback-title">
            <Crosshair size={16} />
            <span>Globo Ortográfico Offline (Zero-Tile)</span>
          </div>
          <div className="globe-fallback-meta">
            <code data-testid="globe-selected-geohash">#{hudState.geohash}</code> ·{" "}
            {coverage.labelEs} ({coverage.dimensionText}) · {markers.length} mensajes en red P2P
          </div>
          {renderLevelSelectorStrip()}
          <form className="globe-teleport-form" onSubmit={handleTeleportSubmit}>
            <input
              type="text"
              value={teleportInput}
              onChange={(e) => {
                setTeleportInput(e.target.value);
                setTeleportError(false);
              }}
              placeholder="Ir a #geohash (ej: 69y7p)"
              aria-label="Teletransportar a geohash"
              className={`globe-teleport-input ${teleportError ? "error" : ""}`}
            />
            <button type="submit" className="btn btn-secondary btn-xs">
              Ir
            </button>
          </form>
          <div className="globe-fallback-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => stepPrecision(-1)}
              aria-label="Disminuir precisión"
            >
              <Minus size={14} />
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => stepPrecision(1)}
              aria-label="Aumentar precisión"
            >
              <Plus size={14} />
            </button>
            {onToggleSavePlace && (
              <button
                type="button"
                className={`btn btn-secondary ${isCurrentSaved ? "btn-active-toggle" : ""}`}
                onClick={() => onToggleSavePlace(hudState.geohash)}
                aria-label={isCurrentSaved ? "Quitar lugar guardado" : "Guardar lugar"}
              >
                <Star size={14} />
              </button>
            )}
            {onSwitchTo2D && (
              <button
                type="button"
                className="btn btn-secondary"
                data-testid="globe-switch-2d"
                onClick={onSwitchTo2D}
              >
                <Layers size={14} />
                <span>Mapa 2D</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`zero-tile-globe-container ${className}`}
      data-testid="zero-tile-globe"
    >
      <canvas
        ref={canvasRef}
        className="zero-tile-globe-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onDoubleClick={handleDoubleClick}
        onWheel={handleWheel}
        aria-label="Globo ortográfico offline selector de celda Geohash"
      />

      {/* Top Chrome: Quick #geohash Teleport + Saved Places + Action Icons */}
      <div className="globe-top-chrome-stack">
        <div className="globe-top-chrome">
          <form className="globe-teleport-form" onSubmit={handleTeleportSubmit}>
            <Compass size={13} className="globe-teleport-icon" />
            <input
              type="text"
              value={teleportInput}
              onChange={(e) => {
                setTeleportInput(e.target.value);
                setTeleportError(false);
              }}
              placeholder="Ir a #geohash..."
              aria-label="Teletransportar a geohash"
              className={`globe-teleport-input ${teleportError ? "error" : ""}`}
            />
          </form>

          <div className="globe-top-actions">
            {onToggleSavePlace && (
              <button
                type="button"
                className={`globe-icon-btn ${isCurrentSaved ? "active" : ""}`}
                onClick={() => onToggleSavePlace(hudState.geohash)}
                title={isCurrentSaved ? "Quitar de lugares guardados" : "Guardar celda en lugares"}
                aria-label={isCurrentSaved ? "Quitar lugar guardado" : "Guardar lugar"}
              >
                <Star size={14} fill={isCurrentSaved ? "currentColor" : "none"} />
              </button>
            )}
            <button
              type="button"
              className="globe-icon-btn"
              onClick={() => flyToCoordinates(userCoords[0], userCoords[1], 5)}
              title="Centrar en mi ubicación"
              aria-label="Centrar en mi ubicación"
            >
              <Navigation size={14} />
            </button>
            {onSwitchTo2D && (
              <button
                type="button"
                className="globe-icon-btn"
                data-testid="globe-switch-2d"
                onClick={onSwitchTo2D}
                title="Cambiar a Mapa 2D"
                aria-label="Cambiar a Mapa 2D"
              >
                <Layers size={14} />
              </button>
            )}
          </div>
        </div>

        {/* Saved Places Quick-Teleport Chips (BitChat Bookmarks style) */}
        {savedPlaces.length > 0 && (
          <div className="globe-bookmarks-row" aria-label="Lugares guardados">
            {savedPlaces.map((gh) => (
              <button
                key={gh}
                type="button"
                className={`globe-bookmark-chip ${hudState.geohash === gh ? "active" : ""}`}
                onClick={() => teleportToGeohash(gh)}
                title={`Teletransportar a #${gh}`}
              >
                <Star size={10} fill="currentColor" />
                <span>#{gh}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Bottom Chrome: Interactive Level Hierarchy Strip + Crosshair Readout & Precision Stepper */}
      <div className="globe-bottom-stack">
        {renderLevelSelectorStrip()}

        <div className="globe-bottom-chrome">
          <div className="globe-cell-readout">
            <div className="globe-cell-top-row">
              <span className="globe-cell-hash" data-testid="globe-selected-geohash">
                #{hudState.geohash}
              </span>
              {matchingActivityCount > 0 && (
                <span
                  className="globe-activity-badge"
                  title={`${matchingActivityCount} mensajes en esta zona`}
                >
                  <Flame size={11} />
                  <span>{matchingActivityCount}</span>
                </span>
              )}
            </div>
            <span className="globe-cell-coverage">
              {coverage.labelEs} · {coverage.dimensionText} ·{" "}
              {hudState.lat.toFixed(3)}, {hudState.lon.toFixed(3)}
            </span>
          </div>

          <div className="globe-controls-group">
            <div className="globe-precision-stepper" role="group" aria-label="Precisión Geohash">
              <button
                type="button"
                className="stepper-btn"
                onClick={() => stepPrecision(-1)}
                disabled={hudState.precision <= MIN_PRECISION}
                title="Alejar (menor precisión geohash)"
                aria-label="Disminuir precisión"
              >
                <Minus size={14} />
              </button>
              <span className="stepper-divider" />
              <button
                type="button"
                className="stepper-btn"
                onClick={() => stepPrecision(1)}
                disabled={hudState.precision >= MAX_PRECISION}
                title="Acercar (mayor precisión geohash)"
                aria-label="Aumentar precisión"
              >
                <Plus size={14} />
              </button>
            </div>

            {onComposeHere && (
              <button
                type="button"
                className="globe-select-cta"
                onClick={() =>
                  onComposeHere(hudState.lat, hudState.lon, hudState.geohash)
                }
                title="Dejar un mensaje en la celda bajo la mira"
              >
                Dejar mensaje
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default ZeroTileGlobe;
