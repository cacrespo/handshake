import ZeroTileGlobe, {
  type ZeroTileMarker,
} from "./globe/ZeroTileGlobe";
import type { AppThemeMode, ColorSchemeMode } from "./theme";

export type GlobeMarker = ZeroTileMarker;

export interface GlobeViewProps {
  markers: GlobeMarker[];
  userCoords: [number, number];
  activeCoords: [number, number];
  activePrecision?: number;
  savedPlaces?: string[];
  onToggleSavePlace?: (geohash: string) => void;
  onPrecisionChange?: (precision: number) => void;
  onSelectLocation: (lat: number, lon: number, geohash?: string) => void;
  onComposeHere?: (lat: number, lon: number, geohash: string) => void;
  onSwitchTo2D?: () => void;
  theme?: AppThemeMode;
  colorScheme?: ColorSchemeMode;
  className?: string;
}

/**
 * Handshake Space-Time Globe View.
 * Powered by a zero-tile, 100% offline 2D Canvas orthographic renderer
 * using bundled Natural Earth (Public Domain) land, borders, and cities.
 */
export default function GlobeView({
  markers,
  userCoords,
  activeCoords,
  activePrecision = 5,
  savedPlaces = [],
  onToggleSavePlace,
  onPrecisionChange,
  onSelectLocation,
  onComposeHere,
  onSwitchTo2D,
  theme = "glass",
  colorScheme = "dark",
  className = "",
}: GlobeViewProps) {
  return (
    <ZeroTileGlobe
      markers={markers}
      userCoords={userCoords}
      activeCoords={activeCoords}
      activePrecision={activePrecision}
      savedPlaces={savedPlaces}
      onToggleSavePlace={onToggleSavePlace}
      onPrecisionChange={onPrecisionChange}
      onSelectLocation={(lat, lon, gh) => onSelectLocation(lat, lon, gh)}
      onComposeHere={onComposeHere}
      onSwitchTo2D={onSwitchTo2D}
      theme={theme}
      colorScheme={colorScheme}
      className={className}
    />
  );
}
