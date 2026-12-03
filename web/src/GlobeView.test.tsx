import { describe, it, expect, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import GlobeView, { type GlobeMarker } from "./GlobeView";
import {
  PreparedProjector,
  decodeGeohashBounds,
  encodeGeohashFast,
  geohashGridCells,
  getGeohashCoverage,
  getGeohashHierarchy,
  isValidGeohash,
  precisionForZoom,
  zoomForPrecision,
} from "./globe/globeMath";
import { getWorldData } from "./globe/worldData";
import { buildActivityBeacons } from "./globe/ZeroTileGlobe";

describe("Zero-Tile Orthographic Globe Math & Geohash Grid", () => {
  it("projects and unprojects lat/lon coordinates accurately across the visible hemisphere", () => {
    const projector = new PreparedProjector(-34.6037, -58.3816); // Centered on Buenos Aires

    const testCases = [
      { lat: -34.6037, lon: -58.3816 }, // Center (Buenos Aires)
      { lat: -33.4489, lon: -70.6693 }, // Santiago
      { lat: -23.5505, lon: -46.6333 }, // Sao Paulo
      { lat: 0, lon: -60 },             // Amazon
    ];

    for (const { lat, lon } of testCases) {
      const p = projector.projectLatLon(lat, lon);
      expect(p.cosC).toBeGreaterThan(0);

      const recovered = projector.unproject(p.x, p.y);
      expect(recovered).not.toBeNull();
      expect(recovered!.lat).toBeCloseTo(lat, 3);
      expect(recovered!.lon).toBeCloseTo(lon, 3);
    }

    // Antipode (near Shanghai/Tokyo) must be on the far hemisphere (cosC < 0)
    const farSide = projector.projectLatLon(35.6762, 139.6503);
    expect(farSide.cosC).toBeLessThan(0);

    // Points outside unit disc unproject to null
    expect(projector.unproject(1.2, 0.5)).toBeNull();
  });

  it("generates accurate 3x3 geohash neighbor grids and human-readable coverage scales", () => {
    const center = encodeGeohashFast(-34.6037, -58.3816, 5);
    expect(center).toHaveLength(5);

    const bounds = decodeGeohashBounds(center);
    expect(bounds.lat).toBeCloseTo(-34.6037, 1);
    expect(bounds.lon).toBeCloseTo(-58.3816, 1);
    expect(bounds.maxLat).toBeGreaterThan(bounds.minLat);
    expect(bounds.maxLon).toBeGreaterThan(bounds.minLon);

    const grid = geohashGridCells(center, 1);
    expect(grid).toContain(center);
    expect(grid.length).toBe(9);

    expect(getGeohashCoverage(2).level).toBe("region");
    expect(getGeohashCoverage(5).level).toBe("city");
    expect(getGeohashCoverage(6).level).toBe("neighborhood");
    expect(getGeohashCoverage(7).level).toBe("block");
    expect(getGeohashCoverage(8).level).toBe("building");

    // Precision <-> Zoom roundtrip consistency
    for (let p = 2; p <= 9; p++) {
      expect(precisionForZoom(zoomForPrecision(p))).toBe(p);
    }

    // Complete 6-level hierarchy (Región -> Edificio)
    const hierarchy = getGeohashHierarchy(-34.6037, -58.3816);
    expect(hierarchy).toHaveLength(6);
    expect(hierarchy.map((h) => h.precision)).toEqual([2, 4, 5, 6, 7, 8]);
    expect(hierarchy[0].labelEs).toBe("Región");
    expect(hierarchy[2].labelEs).toBe("Ciudad");
    expect(hierarchy[5].labelEs).toBe("Edificio");
    // Each deeper level must start with its parent prefix
    for (let i = 1; i < hierarchy.length; i++) {
      expect(hierarchy[i].geohash.startsWith(hierarchy[i - 1].geohash)).toBe(true);
    }

    // Geohash syntax validation
    expect(isValidGeohash("69y7p")).toBe(true);
    expect(isValidGeohash("#dr5re")).toBe(true);
    expect(isValidGeohash("invalid!")).toBe(false);
    expect(isValidGeohash("")).toBe(false);
  });

  it("loads bundled Natural Earth (Public Domain) world land, borders, and cities offline", () => {
    const world = getWorldData();
    expect(world.land.length).toBeGreaterThan(100);
    expect(world.borders.length).toBeGreaterThan(200);
    expect(world.cities.length).toBeGreaterThan(500);

    const buenosAires = world.cities.find((c) =>
      c.name.toLowerCase().includes("buenos aires")
    );
    expect(buenosAires).toBeDefined();
    expect(buenosAires!.lat).toBeCloseTo(-34.6, 0);
  });

  it("aggregates message markers into spatial activity beacons per geohash cell", () => {
    const markers: GlobeMarker[] = [
      {
        id: "1",
        lat: -34.6037,
        lon: -58.3816,
        geohash: "69y7p2d",
        text: "Hola BA 1",
        author: "aaaa",
        timestamp: 1700000000,
        isLocal: true,
        isTrusted: false,
      },
      {
        id: "2",
        lat: -34.604,
        lon: -58.382,
        geohash: "69y7p2e",
        text: "Hola BA 2",
        author: "bbbb",
        timestamp: 1700000010,
        isLocal: false,
        isTrusted: true,
      },
    ];

    const beacons = buildActivityBeacons(markers, 5);
    expect(beacons).toHaveLength(1);
    expect(beacons[0].geohash).toBe("69y7p");
    expect(beacons[0].count).toBe(2);
    expect(beacons[0].hasTrusted).toBe(true);
  });
});

describe("GlobeView Component (Zero-Tile Canvas)", () => {
  const dummyMarkers: GlobeMarker[] = [
    {
      id: "test-1",
      lat: -34.6037,
      lon: -58.3816,
      geohash: "69y7p2d",
      text: "Mensaje desde Buenos Aires",
      author: "abcdef0123456789",
      timestamp: 1700000000,
      isLocal: true,
      isTrusted: false,
    },
  ];

  it("renders level selector pills, #geohash teleportation, bookmarks, and precision stepping", () => {
    const onSelectLocation = vi.fn();
    const onPrecisionChange = vi.fn();
    const onToggleSavePlace = vi.fn();
    const onSwitchTo2D = vi.fn();

    render(
      <GlobeView
        markers={dummyMarkers}
        userCoords={[-34.6037, -58.3816]}
        activeCoords={[-34.6037, -58.3816]}
        activePrecision={5}
        savedPlaces={[]}
        onToggleSavePlace={onToggleSavePlace}
        onPrecisionChange={onPrecisionChange}
        onSelectLocation={onSelectLocation}
        onSwitchTo2D={onSwitchTo2D}
      />
    );

    expect(screen.getByTestId("globe-view-fallback")).toBeInTheDocument();
    expect(screen.getByText(/Globo Ortográfico Offline \(Zero-Tile\)/i)).toBeInTheDocument();
    expect(screen.getByText(/1 mensajes en red P2P/i)).toBeInTheDocument();

    // Level selector pills: click "Barrio" (precision 6) directly
    const barrioTab = screen.getByRole("tab", { name: /Barrio/i });
    fireEvent.click(barrioTab);
    expect(onPrecisionChange).toHaveBeenCalledWith(6);

    // Click "Región" (precision 2)
    const regionTab = screen.getByRole("tab", { name: /Región/i });
    fireEvent.click(regionTab);
    expect(onPrecisionChange).toHaveBeenCalledWith(2);

    // Direct #geohash teleportation to New York (#dr5re)
    const teleportInput = screen.getByLabelText(/Teletransportar a geohash/i);
    fireEvent.change(teleportInput, { target: { value: "#dr5re" } });
    fireEvent.submit(teleportInput.closest("form")!);
    expect(onPrecisionChange).toHaveBeenCalledWith(5);
    expect(onSelectLocation).toHaveBeenLastCalledWith(
      expect.closeTo(40.71, 0),
      expect.closeTo(-74.0, 0),
      "dr5re"
    );

    // Bookmark current place
    const saveBtn = screen.getByRole("button", { name: /Guardar lugar/i });
    fireEvent.click(saveBtn);
    expect(onToggleSavePlace).toHaveBeenCalledWith("dr5re");

    // Precision stepper buttons work
    const plusBtn = screen.getByRole("button", { name: /Aumentar precisión/i });
    fireEvent.click(plusBtn);
    expect(onPrecisionChange).toHaveBeenCalledWith(6);

    const switchBtn = screen.getByTestId("globe-switch-2d");
    fireEvent.click(switchBtn);
    expect(onSwitchTo2D).toHaveBeenCalledTimes(1);
  });
});
