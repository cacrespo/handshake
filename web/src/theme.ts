/**
 * Semantic theme system inspired by BitChat's ThemePalette:
 * - "glass"  (Liquid Glass): calm translucent surfaces, modern sans-serif, high-contrast focus.
 * - "matrix" (Matrix Terminal): crisp monospace, terminal green-on-black/white, ultra-dense & pure.
 * Both support dark and light color schemes.
 */

import type { GlobeColors } from "./globe/globeRenderer";

export type AppThemeMode = "glass" | "matrix";
export type ColorSchemeMode = "dark" | "light";

export function getGlobeColors(
  theme: AppThemeMode,
  scheme: ColorSchemeMode
): GlobeColors {
  const isDark = scheme === "dark";
  const fontFamily =
    theme === "matrix"
      ? "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace"
      : "'Inter', system-ui, -apple-system, sans-serif";

  if (theme === "matrix") {
    if (isDark) {
      return {
        background: "#020503",
        accent: "#22c55e",
        land: "#0e1d14",
        coastline: "rgba(34, 197, 94, 0.50)",
        border: "rgba(134, 239, 172, 0.28)",
        oceanCenter: "#050d08",
        oceanEdge: "#010402",
        atmosphere: "rgba(34, 197, 94, 0.18)",
        graticule: "rgba(34, 197, 94, 0.09)",
        grid: "rgba(134, 239, 172, 0.42)",
        gridSelectedFill: "rgba(34, 197, 94, 0.16)",
        label: "rgba(187, 247, 208, 0.78)",
        labelHalo: "#020503",
        beaconActive: "#22c55e",
        beaconTrusted: "#fbbf24",
        beaconUser: "#38bdf8",
        crosshair: "rgba(34, 197, 94, 0.90)",
        fontFamily,
      };
    }
    return {
      background: "#f6faf7",
      accent: "#007326",
      land: "#c6decb",
      coastline: "rgba(0, 115, 38, 0.55)",
      border: "rgba(35, 78, 48, 0.40)",
      oceanCenter: "#eaf3ec",
      oceanEdge: "#d4e6d8",
      atmosphere: "rgba(0, 115, 38, 0.14)",
      graticule: "rgba(0, 80, 26, 0.08)",
      grid: "rgba(0, 96, 32, 0.45)",
      gridSelectedFill: "rgba(0, 115, 38, 0.14)",
      label: "rgba(18, 52, 28, 0.85)",
      labelHalo: "#f6faf7",
      beaconActive: "#007326",
      beaconTrusted: "#b45309",
      beaconUser: "#0369a1",
      crosshair: "rgba(0, 115, 38, 0.90)",
      fontFamily,
    };
  }

  // Liquid Glass theme (default)
  if (isDark) {
    return {
      background: "#080b10",
      accent: "#38bdf8",
      land: "#15232b",
      coastline: "rgba(56, 189, 248, 0.42)",
      border: "rgba(148, 163, 184, 0.30)",
      oceanCenter: "#0b141c",
      oceanEdge: "#04080d",
      atmosphere: "rgba(56, 189, 248, 0.16)",
      graticule: "rgba(226, 232, 240, 0.06)",
      grid: "rgba(148, 163, 184, 0.45)",
      gridSelectedFill: "rgba(56, 189, 248, 0.15)",
      label: "rgba(203, 213, 225, 0.82)",
      labelHalo: "#080b10",
      beaconActive: "#34d399",
      beaconTrusted: "#fbbf24",
      beaconUser: "#38bdf8",
      crosshair: "rgba(248, 250, 252, 0.88)",
      fontFamily,
    };
  }

  return {
    background: "#f3f6fa",
    accent: "#0284c7",
    land: "#cfdce8",
    coastline: "rgba(2, 132, 199, 0.48)",
    border: "rgba(71, 85, 105, 0.38)",
    oceanCenter: "#e8eff6",
    oceanEdge: "#d6e2ee",
    atmosphere: "rgba(2, 132, 199, 0.14)",
    graticule: "rgba(15, 23, 42, 0.07)",
    grid: "rgba(51, 65, 85, 0.42)",
    gridSelectedFill: "rgba(2, 132, 199, 0.13)",
    label: "rgba(30, 41, 59, 0.85)",
    labelHalo: "#f3f6fa",
    beaconActive: "#059669",
    beaconTrusted: "#d97706",
    beaconUser: "#0284c7",
    crosshair: "rgba(15, 23, 42, 0.85)",
    fontFamily,
  };
}
