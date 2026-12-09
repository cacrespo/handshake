import React, { useState, useEffect, useRef, useMemo } from "react";
import { MapContainer, TileLayer, Marker, Popup, useMap, useMapEvents, Circle } from "react-leaflet";
import L from "leaflet";
import {
  Folder, RefreshCw, Upload, Download, MapPin,
  Clock, Send, Layers, Moon, Sun, Globe, Satellite,
  Settings, Plus, X, Copy, Check, Shield, HardDrive, Terminal, MessageSquarePlus,
  Radio, Navigation, Search, MessageSquare, ChevronLeft, ChevronRight
} from "lucide-react";
import "./App.css";
import GlobeView, { type GlobeMarker } from "./GlobeView";
import { getGeohashCoverage } from "./globe/globeMath";
import type { AppThemeMode, ColorSchemeMode } from "./theme";

// Fix Leaflet marker icons in Vite/React
delete (L.Icon.Default.prototype as any)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
});

import {
  createHandshakeClient,
  type HandshakeClient,
  type LogEntry,
  type PeerInfo,
  encodeGeohash,
  decodeGeohash,
  verifyMessage,
  getMessageTimestamp,
  getMessageGeohash,
} from "./sdk";



function getDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371e3; // metres
  const phi1 = lat1 * Math.PI / 180;
  const phi2 = lat2 * Math.PI / 180;
  const deltaPhi = (lat2 - lat1) * Math.PI / 180;
  const deltaLambda = (lon2 - lon1) * Math.PI / 180;

  const a = Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) *
    Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c; // in metres
}

function getAuthorAvatar(pubkey: string) {
  if (!pubkey) return { bg: "#3b82f6", initials: "??", snippet: "anon" };
  let hash = 0;
  for (let i = 0; i < pubkey.length; i++) {
    hash = pubkey.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hue1 = Math.abs(hash % 360);
  const hue2 = (hue1 + 50) % 360;
  const initials = pubkey.substring(0, 2).toUpperCase();
  const bg = `linear-gradient(135deg, hsl(${hue1}, 75%, 48%), hsl(${hue2}, 85%, 38%))`;
  return { bg, initials, snippet: pubkey.substring(0, 8) };
}

// Map updater component to sync viewport with smooth flyTo
function MapController({ center, target }: { center: [number, number]; target: [number, number] | null }) {
  const map = useMap();
  useEffect(() => {
    if (target) {
      map.flyTo(target, 15, { animate: true, duration: 1.5 });
    } else {
      map.setView(center, map.getZoom());
    }
  }, [center, target, map]);
  return null;
}

// Map events handler to sync coords state on click
function MapEventsTracker({
  onClick,
  onClearTarget,
  onZoomOutToGlobe
}: {
  onClick: (lat: number, lon: number) => void;
  onClearTarget: () => void;
  onZoomOutToGlobe?: () => void;
}) {
  useMapEvents({
    click: (e) => {
      onClick(e.latlng.lat, e.latlng.lng);
    },
    movestart: () => {
      onClearTarget();
    },
    zoomend: (e) => {
      if (onZoomOutToGlobe && e.target.getZoom() <= 3) {
        onZoomOutToGlobe();
      }
    }
  });
  return null;
}

type MapStyle = "clean_light" | "comic" | "streets_hd" | "satellite" | "dark_gray";

interface MapStyleConfig {
  id: MapStyle;
  label: string;
  url: string;
  attribution: string;
  maxZoom: number;
}

const MAP_STYLES: Record<MapStyle, MapStyleConfig> = {
  clean_light: {
    id: "clean_light",
    label: "Minimalista Claro (Limpio)",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
    attribution: 'Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ',
    maxZoom: 16,
  },
  comic: {
    id: "comic",
    label: "Estilo Cómic / Ilustración",
    url: "https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png",
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, Tiles by <a href="https://www.hotosm.org/">HOT</a>',
    maxZoom: 19,
  },
  streets_hd: {
    id: "streets_hd",
    label: "Calles HD (Esri)",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
    attribution: 'Tiles &copy; Esri &mdash; Source: Esri, DeLorme, NAVTEQ, USGS',
    maxZoom: 19,
  },
  satellite: {
    id: "satellite",
    label: "Satélite HD (Esri)",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    attribution: 'Tiles &copy; Esri &mdash; Source: Esri, i-cubed, USDA, USGS',
    maxZoom: 19,
  },
  dark_gray: {
    id: "dark_gray",
    label: "Dark Canvas (Esri)",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
    attribution: 'Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ',
    maxZoom: 16,
  },
};

export default function App() {
  const [coords, setCoords] = useState<[number, number]>([-34.6037, -58.3816]);
  const [gpsCoords, setGpsCoords] = useState<[number, number] | null>(null);
  const [viewMode, setViewMode] = useState<"globe" | "map">("globe");
  const [globePrecision, setGlobePrecision] = useState<number>(5);
  const [appTheme, setAppTheme] = useState<AppThemeMode>(() => {
    const saved = localStorage.getItem("handshake_theme");
    return saved === "matrix" ? "matrix" : "glass";
  });
  const [colorScheme, setColorScheme] = useState<ColorSchemeMode>(() => {
    const saved = localStorage.getItem("handshake_scheme");
    return saved === "light" ? "light" : "dark";
  });
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [mobilePane, setMobilePane] = useState<"messages" | "globe">("messages");
  const [spatialScope, setSpatialScope] = useState<"all" | "cell">("all");
  const [savedPlaces, setSavedPlaces] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem("handshake_saved_places");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const [composerLocationMode, setComposerLocationMode] = useState<"parent" | "gps" | "picked">("picked");
  const [geohash, setGeohash] = useState<string>(() => encodeGeohash(-34.6037, -58.3816));
  const [publicKey, setPublicKey] = useState<string>("");
  const [folderName, setFolderName] = useState<string>("");
  const [localGraffitis, setLocalGraffitis] = useState<any[]>([]);
  const [remoteGraffitis, setRemoteGraffitis] = useState<any[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [wsStatus, setWsStatus] = useState<"connected" | "disconnected" | "connecting">("disconnected");
  const [connectedPeers, setConnectedPeers] = useState<PeerInfo[]>([]);
  const nowInit = new Date();
  const [selectedYear, setSelectedYear] = useState<number>(nowInit.getFullYear());
  const [selectedMonth, setSelectedMonth] = useState<number>(nowInit.getMonth());
  const [mapStyle, setMapStyle] = useState<MapStyle>("clean_light");
  const [showStyleMenu, setShowStyleMenu] = useState<boolean>(false);
  const [writeTimeMode, setWriteTimeMode] = useState<"slider" | "now" | "custom">("slider");
  const [customWriteDate, setCustomWriteDate] = useState<string>("");
  const [viewAllTime, setViewAllTime] = useState<boolean>(false);

  const MONTH_SHORT_ES = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
  const MONTH_LONG_ES = [
    "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
    "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"
  ];

  const getMonthRange = (year: number, month: number) => {
    const start = new Date(year, month, 1, 0, 0, 0, 0);
    const end = new Date(year, month + 1, 0, 23, 59, 59, 999);
    return {
      start: Math.floor(start.getTime() / 1000),
      end: Math.floor(end.getTime() / 1000)
    };
  };

  const getSelectedEpochLabel = (year: number, month: number) =>
    `${MONTH_LONG_ES[month]} ${year}`;

  const getSelectedEpochCode = (year: number, month: number) =>
    `${year}-${String(month + 1).padStart(2, "0")}`;

  const getTargetTimestamp = (): number => {
    if (writeTimeMode === "custom" && customWriteDate) {
      return Math.floor(new Date(customWriteDate).getTime() / 1000);
    }
    if (writeTimeMode === "slider" && !viewAllTime) {
      const now = new Date();
      if (selectedYear !== now.getFullYear() || selectedMonth !== now.getMonth()) {
        const d = new Date(selectedYear, selectedMonth, Math.min(now.getDate(), 28), now.getHours(), now.getMinutes(), now.getSeconds());
        return Math.floor(d.getTime() / 1000);
      }
    }
    return Math.floor(Date.now() / 1000);
  };

  const getTargetTimeLabel = (): string => {
    if (writeTimeMode === "custom" && customWriteDate) {
      return new Date(customWriteDate).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" });
    }
    if (writeTimeMode === "slider") {
      const now = new Date();
      if (viewAllTime || (selectedYear === now.getFullYear() && selectedMonth === now.getMonth())) {
        return `Ahora (${MONTH_SHORT_ES[now.getMonth()]} ${now.getFullYear()})`;
      }
      return `${MONTH_SHORT_ES[selectedMonth]} ${selectedYear} (${getSelectedEpochCode(selectedYear, selectedMonth)})`;
    }
    return "Ahora (Tiempo Real)";
  };
  const [newGraffitiContent, setNewGraffitiContent] = useState("");
  const [replyingTo, setReplyingTo] = useState<any | null>(null);
  const getComposerActiveCoords = (): [number, number] => {
    if (composerLocationMode === "parent" && replyingTo) {
      try {
        const gh = getMessageGeohash(replyingTo);
        const decoded = decodeGeohash(gh);
        return [decoded.lat, decoded.lon];
      } catch (e) {
        return coords;
      }
    }
    if (composerLocationMode === "gps" && gpsCoords) {
      return gpsCoords;
    }
    return coords;
  };

  const activeComposerCoords = getComposerActiveCoords();
  const activeComposerGeohash = encodeGeohash(activeComposerCoords[0], activeComposerCoords[1]);

  const [trustedAuthors, setTrustedAuthors] = useState<string[]>([]);
  const [pinnedSignatures, setPinnedSignatures] = useState<Set<string>>(new Set());
  const [mapTarget, setMapTarget] = useState<[number, number] | null>(null);
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isComposerOpen, setIsComposerOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"identity" | "storage" | "network">("identity");
  const [copiedKey, setCopiedKey] = useState(false);
  const [folderHandle, setFolderHandle] = useState<any>(null);

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(true);
    setTimeout(() => setCopiedKey(false), 2000);
    addLog("Clave pública copiada al portapapeles.", "info");
  };

  const clientRef = useRef<HandshakeClient | null>(null);

  const addLog = (text: string, type: "info" | "success" | "warning" | "danger" = "info") => {
    const timestamp = new Date().toLocaleTimeString();
    setLogs(prev => [{ text, type, timestamp }, ...prev].slice(0, 100));
  };

  const syncMessagesFromClient = (client: HandshakeClient) => {
    const ownPk = client.getPublicKey();
    const all = client.getMessages();
    const locals: any[] = [];
    const remotes: any[] = [];
    for (const m of all) {
      if (m.is_local || (ownPk && m.header?.author_pk === ownPk)) {
        locals.push(m);
      } else {
        remotes.push(m);
      }
    }
    setLocalGraffitis(locals);
    setRemoteGraffitis(remotes);
    setPinnedSignatures(client.getPinnedSignatures());
    setTrustedAuthors(client.getTrustedPeers());
  };

  // 1. Initialize headless @handshake/client SDK (Ed25519 identity + IndexedDB + WebSocket/WebRTC)
  useEffect(() => {
    const trackerUrl = (import.meta as any).env?.VITE_TRACKER_URL as string | undefined;
    const client = createHandshakeClient({
      trackerUrl,
      geohashes: [encodeGeohash(-34.6037, -58.3816)],
    });
    clientRef.current = client;
    setPublicKey(client.getPublicKey());

    const offStatus = client.on("status", (nextStatus) => setWsStatus(nextStatus));
    const offPeers = client.on("peers", (nextPeers) => setConnectedPeers(nextPeers));
    const offLog = client.on("log", (entry) => {
      setLogs((prev) => [entry, ...prev].slice(0, 100));
    });
    const offMessage = client.on("message", () => {
      syncMessagesFromClient(client);
    });

    void client.init().then(() => {
      setPublicKey(client.getPublicKey());
      syncMessagesFromClient(client);
    });

    // Try to resolve optional browser GPS
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (position) => {
          const lat = position.coords.latitude;
          const lon = position.coords.longitude;
          setCoords([lat, lon]);
          setGpsCoords([lat, lon]);
          const gh = encodeGeohash(lat, lon);
          setGeohash(gh);
          addLog(`GPS coordinates resolved: ${lat.toFixed(5)}, ${lon.toFixed(5)} (Geohash: ${gh})`, "info");
        },
        () => {
          addLog("Could not fetch GPS, defaulting to Buenos Aires coordinates.", "warning");
        }
      );
    }

    return () => {
      offStatus();
      offPeers();
      offLog();
      offMessage();
      client.destroy();
      clientRef.current = null;
    };
  }, []);

  // Update geohash and SDK spatial subscription when coordinates change
  useEffect(() => {
    const gh = encodeGeohash(coords[0], coords[1]);
    setGeohash(gh);
    clientRef.current?.setGeohashes([gh]);
  }, [coords]);

  const generateNewIdentity = (): string => {
    const client = clientRef.current;
    if (!client) return "";
    const pubHex = client.regenerateIdentity();
    setPublicKey(pubHex);
    return pubHex;
  };

  const exportKey = () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const keyData = JSON.stringify(client.exportKey(), null, 2);
      const blob = new Blob([keyData], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `handshake_identity_${publicKey.substring(0, 8)}.key`;
      a.click();
      URL.revokeObjectURL(url);
      addLog("Identity exported as .key file", "success");
    } catch (err: any) {
      addLog(`Error exporting key: ${err.message}`, "danger");
    }
  };

  const importKey = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const client = clientRef.current;
    if (!file || !client) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const derivedPubHex = client.importKey(event.target?.result as string);
        setPublicKey(derivedPubHex);
      } catch (err: any) {
        addLog(`Error parsing key file: ${err.message}`, "danger");
      }
    };
    reader.readAsText(file);
  };

  // 2. Optional Local Folder Backup (File System Access API)
  const selectLocalFolder = async () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const handle = await (window as any).showDirectoryPicker();
      setFolderHandle(handle);
      setFolderName(handle.name);
      addLog(`Folder selected: '${handle.name}'. Scanning for messages...`, "info");

      const messages = await readDirectoryRecursive(handle);
      for (const msg of messages) {
        await client.ingestExternalMessage(msg, { isLocal: true });
      }
      syncMessagesFromClient(client);
      addLog(`Found ${messages.length} valid local messages. Seeding started!`, "success");
    } catch (err: any) {
      if (err.name !== "AbortError") {
        addLog(`File System API error: ${err.message}.`, "warning");
      }
    }
  };

  async function readDirectoryRecursive(dirHandle: any): Promise<any[]> {
    const list: any[] = [];
    for await (const entry of dirHandle.values()) {
      if (entry.kind === "file" && (entry.name.endsWith(".msg") || entry.name.endsWith(".keep"))) {
        const file = await entry.getFile();
        const text = await file.text();
        try {
          const json = JSON.parse(text);
          if (verifyMessage(json)) {
            list.push(json);
          }
        } catch (e) {
          console.error("JSON parse error on file", entry.name, e);
        }
      } else if (entry.kind === "directory") {
        const subList = await readDirectoryRecursive(entry);
        list.push(...subList);
      }
    }
    return list;
  }

  // 3. Tracker Connection & Publishing via @handshake/client
  const connectTracker = () => {
    clientRef.current?.connect();
  };

  const handleCreateGraffiti = async () => {
    const client = clientRef.current;
    if (!newGraffitiContent.trim() || !client) return;

    const targetTimestamp = getTargetTimestamp();
    try {
      const signedMsg = await client.publish({
        lat: activeComposerCoords[0],
        lon: activeComposerCoords[1],
        geohash: activeComposerGeohash,
        text: newGraffitiContent,
        parentSignature: replyingTo ? replyingTo.header.signature : null,
        timestamp: targetTimestamp,
      });

      if (folderHandle) {
        await writeMessageToLocalFolder(signedMsg);
      }
      syncMessagesFromClient(client);
      setCoords(activeComposerCoords);
      setGeohash(activeComposerGeohash);
      setNewGraffitiContent("");
      setReplyingTo(null);
      const dateFormatted = new Date(targetTimestamp * 1000).toLocaleString("es-AR", {
        dateStyle: "short",
        timeStyle: "short",
      });
      addLog(`Created and signed space-time message for: ${dateFormatted}!`, "success");
    } catch (err: any) {
      addLog(`Error al publicar mensaje: ${err.message}`, "danger");
    }
  };

  const toggleTrust = async (authorPk: string) => {
    const client = clientRef.current;
    if (!client) return;
    const isCurrentlyTrusted = trustedAuthors.includes(authorPk);
    if (isCurrentlyTrusted) {
      await client.untrustPeer(authorPk);
    } else {
      await client.trustPeer(authorPk, authorPk.substring(0, 8));
    }
    setTrustedAuthors(client.getTrustedPeers());
    addLog(
      isCurrentlyTrusted
        ? `Removed author ${authorPk.substring(0, 8)} from trust network.`
        : `Handshaked & Trusted author ${authorPk.substring(0, 8)}!`,
      "success"
    );
  };

  const handleTogglePin = async (signature: string) => {
    const client = clientRef.current;
    if (!signature || !client) return;
    const nextState = !pinnedSignatures.has(signature);
    try {
      if (nextState) {
        await client.pin(signature);
      } else {
        await client.unpin(signature);
      }
      syncMessagesFromClient(client);
      addLog(
        nextState ? "Mensaje fijado en tu memoria local (IndexedDB)." : "Mensaje desfijado.",
        "info"
      );
    } catch (err: any) {
      addLog(`Error al fijar/desfijar mensaje: ${err.message}`, "danger");
    }
  };

  const handleCardClick = (targetCoords: [number, number]) => {
    setMapTarget(targetCoords);
    setCoords(targetCoords);
    addLog(`Centering map on selected message: ${targetCoords[0].toFixed(5)}, ${targetCoords[1].toFixed(5)}`, "info");
  };

  const writeMessageToLocalFolder = async (msg: any) => {
    if (!folderHandle) return;
    try {
      const msgTs = getMessageTimestamp(msg);
      const msgGh = getMessageGeohash(msg);
      const dt = new Date(msgTs * 1000);
      const epoch = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
      const data = new TextEncoder().encode(`${msgGh}:${epoch}`);
      const hashBuffer = await crypto.subtle.digest("SHA-1", data);
      const infoHashHex = Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      const subDirHandle = await folderHandle.getDirectoryHandle(infoHashHex, { create: true });
      const filename = `${msgTs}_${msg.header.author_pk.substring(0, 8)}.msg`;
      const fileHandle = await subDirHandle.getFileHandle(filename, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(JSON.stringify(msg, null, 2));
      await writable.close();
      addLog(`Mensaje guardado en carpeta local y seedeando: ${filename}`, "success");
    } catch (err: any) {
      addLog(`Error al guardar mensaje en carpeta local: ${err.message}`, "danger");
    }
  };

  const saveAndSeedMessage = async (msg: any) => {
    const client = clientRef.current;
    if (!client) return;
    await client.ingestExternalMessage(msg, { isLocal: true, skipVerification: true });
    syncMessagesFromClient(client);
    if (folderHandle) {
      await writeMessageToLocalFolder(msg);
    } else {
      addLog("Mensaje persistido en almacenamiento local soberano (IndexedDB).", "success");
    }
  };

  // Persist theme & color scheme preferences
  useEffect(() => {
    localStorage.setItem("handshake_theme", appTheme);
  }, [appTheme]);

  useEffect(() => {
    localStorage.setItem("handshake_scheme", colorScheme);
  }, [colorScheme]);

  useEffect(() => {
    localStorage.setItem("handshake_saved_places", JSON.stringify(savedPlaces));
  }, [savedPlaces]);

  const handleToggleSavePlace = (gh: string) => {
    const clean = gh.trim().toLowerCase();
    if (!clean) return;
    setSavedPlaces((prev) =>
      prev.includes(clean) ? prev.filter((item) => item !== clean) : [clean, ...prev].slice(0, 12)
    );
  };

  const activeCellPrefix = useMemo(
    () => (geohash || encodeGeohash(coords[0], coords[1], 7)).slice(0, globePrecision).toLowerCase(),
    [geohash, coords, globePrecision]
  );

  // Combine lists of graffitis to show on map
  const allGraffitis = useMemo(() => [...localGraffitis, ...remoteGraffitis], [localGraffitis, remoteGraffitis]);

  // Per-month activity counts for the currently selected year (lights up dots on the 12-month grid)
  const monthMessageCounts = useMemo(() => {
    const counts = new Array<number>(12).fill(0);
    allGraffitis.forEach((g) => {
      const ts = getMessageTimestamp(g);
      if (!ts) return;
      const d = new Date(ts * 1000);
      if (d.getFullYear() === selectedYear) {
        counts[d.getMonth()] += 1;
      }
    });
    return counts;
  }, [allGraffitis, selectedYear]);

  // Map markers for the Zero-Tile Orthographic Globe (reacting dynamically to the Temporal Horizon)
  const globeMarkers: GlobeMarker[] = useMemo(() => {
    const list: GlobeMarker[] = [];
    const monthRange = getMonthRange(selectedYear, selectedMonth);
    allGraffitis.forEach((g, idx) => {
      try {
        const ts = getMessageTimestamp(g);
        if (!viewAllTime && (ts < monthRange.start || ts > monthRange.end)) {
          return;
        }
        const gh = getMessageGeohash(g);
        const gCoords = decodeGeohash(gh);
        const isLocal = localGraffitis.some(lg => lg.header.signature === g.header.signature);
        const isTrusted = trustedAuthors.includes(g.header.author_pk);
        const isPinned = pinnedSignatures.has(g.header?.signature) || g.is_pinned === 1;
        list.push({
          id: g.header.signature || `g-${idx}`,
          lat: gCoords.lat,
          lon: gCoords.lon,
          geohash: gh,
          text: g.content?.text || "",
          author: g.header.author_pk || "Unknown",
          timestamp: ts,
          isLocal,
          isTrusted,
          isPinned,
          raw: g
        });
      } catch {
        // Ignore invalid geohash
      }
    });
    return list;
  }, [allGraffitis, localGraffitis, trustedAuthors, pinnedSignatures, selectedYear, selectedMonth, viewAllTime]);

  const activeCoverage = useMemo(() => getGeohashCoverage(globePrecision), [globePrecision]);
  
  // Filter by time (Year + Month epoch or Show All), text query, AND spatial scope
  const filteredGraffitis = allGraffitis.filter(g => {
    // 1. Filtro temporal por Mes y Año (a menos que esté activo "Mostrar todo")
    if (!viewAllTime) {
      const monthRange = getMonthRange(selectedYear, selectedMonth);
      const ts = getMessageTimestamp(g);
      if (ts < monthRange.start || ts > monthRange.end) {
        return false;
      }
    }

    // 2. Filtro de búsqueda de texto / geohash / autor
    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      const textMatch = (g.content?.text || "").toLowerCase().includes(q);
      const ghMatch = getMessageGeohash(g).toLowerCase().includes(q);
      const authorMatch = (g.header?.author_pk || "").toLowerCase().includes(q);
      if (!textMatch && !ghMatch && !authorMatch) {
        return false;
      }
    }
    
    // 3. Filtro espacial: por prefijo de celda Geohash activa o visibilidad local/confiable
    const msgGh = getMessageGeohash(g).toLowerCase();
    if (spatialScope === "cell") {
      return msgGh.startsWith(activeCellPrefix);
    }

    const isLocallyOwned = g.header.author_pk === publicKey;
    const isLocallyStored = localGraffitis.some(lg => lg.header.signature === g.header.signature);
    if (isLocallyOwned || isLocallyStored) return true;

    if (msgGh.startsWith(activeCellPrefix)) return true;

    try {
      const gCoords = decodeGeohash(msgGh);
      const distance = getDistance(coords[0], coords[1], gCoords.lat, gCoords.lon);
      const isTrusted = trustedAuthors.includes(g.header.author_pk);
      const visibilityRadius = isTrusted ? 1000 : 200; // 1km if trusted (Handshake Multiplier), 200m if not
      return distance <= visibilityRadius;
    } catch {
      return false;
    }
  });

  // Helper to build recursive thread trees from flat messages list
  const buildThreadTrees = (graffitis: any[]) => {
    const map: { [sig: string]: any & { replies: any[] } } = {};
    graffitis.forEach(g => {
      if (g.header && g.header.signature) {
        map[g.header.signature] = { ...g, replies: [] };
      }
    });
    const roots: any[] = [];
    graffitis.forEach(g => {
      if (!g.header || !g.header.signature) return;
      const mapped = map[g.header.signature];
      const parentSig = g.header.parent_signature;
      if (parentSig && map[parentSig]) {
        map[parentSig].replies.push(mapped);
      } else {
        roots.push(mapped);
      }
    });
    // Sort roots by timestamp
    roots.sort((a, b) => getMessageTimestamp(a) - getMessageTimestamp(b));
    const sortReplies = (node: any) => {
      node.replies.sort((a: any, b: any) => getMessageTimestamp(a) - getMessageTimestamp(b));
      node.replies.forEach(sortReplies);
    };
    roots.forEach(sortReplies);
    return roots;
  };

  // Recursive component to render clean threaded message cards
  const ThreadedCard = ({ node, depth = 0 }: { node: any; depth: number }) => {
    const isLocal = localGraffitis.some(g => g.header.signature === node.header.signature);
    const isTrusted = trustedAuthors.includes(node.header.author_pk);
    const isPinned = pinnedSignatures.has(node.header?.signature) || node.is_pinned === 1;
    const nodeGh = getMessageGeohash(node);
    const gCoords = decodeGeohash(nodeGh);
    const dist = getDistance(coords[0], coords[1], gCoords.lat, gCoords.lon);
    const avatar = getAuthorAvatar(node.header.author_pk);
    const nodeTs = getMessageTimestamp(node);
    const msgDate = new Date(nodeTs * 1000);

    return (
      <div className={depth > 0 ? "thread-branch" : "thread-root"}>
        <article
          className={`timeline-card ${isTrusted ? "trusted" : isLocal ? "local" : "remote"}`}
          onClick={() => handleCardClick([gCoords.lat, gCoords.lon])}
        >
          <div className="card-header-top">
            <div className="card-author-identity">
              <div className="avatar-identicon" style={{ background: avatar.bg }}>
                {avatar.initials}
              </div>
              <span className="card-author-hash">#{avatar.snippet}</span>
              <span className={`card-origin-tag ${isTrusted ? "trusted" : isLocal ? "local" : "remote"}`}>
                {isTrusted ? "Confiable" : isLocal ? "Local" : "P2P"}
              </span>
            </div>

            <div className="card-meta-right">
              <span className="card-distance-chip">
                <MapPin size={10} />
                {dist < 1000 ? `${dist.toFixed(0)}m` : `${(dist / 1000).toFixed(1)}km`}
              </span>
              <span className="card-meta-sep">·</span>
              <span className="card-time">
                {msgDate.toLocaleDateString("es-AR", { day: "2-digit", month: "short" })}{" "}
                {msgDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </span>
            </div>
          </div>

          <div className="card-content">
            "{node.content.text}"
          </div>

          <div className="card-footer">
            <code className="card-geohash">#{nodeGh.substring(0, 7)}</code>
            <div className="card-footer-actions">
              <button
                type="button"
                className={`card-action-btn ${isPinned ? "active" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleTogglePin(node.header.signature);
                }}
                title={isPinned ? "Desfijar de tu memoria local" : "Fijar en tu memoria local"}
              >
                {isPinned ? "📌 Fijado" : "📌 Fijar"}
              </button>
              {node.header.author_pk !== publicKey && (
                <button
                  type="button"
                  className="card-action-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    setReplyingTo(node);
                    setComposerLocationMode("parent");
                    setIsComposerOpen(true);
                  }}
                >
                  Responder
                </button>
              )}
              {!isLocal && (
                <button
                  type="button"
                  className="card-action-btn active"
                  onClick={(e) => {
                    e.stopPropagation();
                    saveAndSeedMessage(node);
                  }}
                >
                  Custodiar
                </button>
              )}
            </div>
          </div>
        </article>
        {node.replies.map((reply: any, idx: number) => (
          <ThreadedCard key={`reply-${node.header.signature}-${idx}`} node={reply} depth={depth + 1} />
        ))}
      </div>
    );
  };

  return (
    <div id="root" data-theme={appTheme} data-scheme={colorScheme}>
      {/* Minimal Unified AppTopBar (BitChat-inspired ultra-clean chrome) */}
      <header className="app-header">
        <div className="header-leading">
          <div className="logo-container">
            <Radio size={16} className="logo-icon" />
            <div className="logo-titles">
              <span className="logo-text">Handshake</span>
              <span className="subtitle">Space-Time Conexions</span>
            </div>
          </div>

          <div className="header-p2p-hud" aria-label="Estado de red P2P">
            <span className={`hud-whisper ${connectedPeers.length > 0 ? "active" : ""}`} title="Nodos P2P WebRTC conectados">
              <span className={`p2p-pulse-dot ${connectedPeers.length > 0 ? "emerald" : "amber"}`} />
              <span>Peers: <code>{connectedPeers.length}</code></span>
            </span>
            <span className="hud-sep">·</span>
            <span className="hud-whisper" title="Geohash espacial activo">
              <span>Celda: <code>#{activeCellPrefix}</code></span>
            </span>
            <span className="hud-sep">·</span>
            <button
              type="button"
              className={`hud-whisper hud-whisper-btn ${wsStatus === "connected" ? "active" : ""}`}
              onClick={connectTracker}
              disabled={wsStatus === "connecting"}
              title="Estado Handshake-Sync — click para reconectar Tracker"
            >
              <span>Handshake-Sync: <code>{wsStatus === "connected" ? "Live" : wsStatus === "connecting" ? "..." : "Standby"}</code></span>
            </button>
          </div>
        </div>

        <div className="header-status">
          {/* Spatial Engine Switcher (Zero-Tile Globe vs optional 2D Map) */}
          <div className="view-mode-toggle">
            <button
              className={`view-mode-btn ${viewMode === "globe" ? "active" : ""}`}
              onClick={() => setViewMode("globe")}
              title="Vista Global 3D (Zero-Tile Offline)"
            >
              <Globe size={13} />
              <span>Globo</span>
            </button>
            <button
              className={`view-mode-btn ${viewMode === "map" ? "active" : ""}`}
              onClick={() => setViewMode("map")}
              title="Vista de Mapa 2D Local"
            >
              <Layers size={13} />
              <span>Mapa 2D</span>
            </button>
          </div>

          {/* Quiet Ghost Theme & Scheme Switcher (Glass / Matrix + Dark / Light) */}
          <div className="theme-toggle-group" role="group" aria-label="Tema visual">
            <button
              type="button"
              className={`theme-chip-btn ${appTheme === "matrix" ? "active" : ""}`}
              onClick={() => setAppTheme(appTheme === "glass" ? "matrix" : "glass")}
              title={appTheme === "glass" ? "Cambiar a tema Matrix (monospace)" : "Cambiar a tema Liquid Glass"}
              aria-label="Cambiar tema Matrix o Glass"
            >
              <Terminal size={12} />
              <span>{appTheme === "matrix" ? "Matrix" : "Glass"}</span>
            </button>
            <button
              type="button"
              className="theme-icon-btn"
              onClick={() => setColorScheme(colorScheme === "dark" ? "light" : "dark")}
              title={colorScheme === "dark" ? "Cambiar a modo claro" : "Cambiar a modo oscuro"}
              aria-label="Cambiar modo claro u oscuro"
            >
              {colorScheme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
            </button>
          </div>

          <button
            className={`btn btn-ghost btn-compact ${isSettingsOpen ? "btn-active-toggle" : ""}`}
            onClick={() => setIsSettingsOpen(true)}
            title="Configuración de Nodo, Identidad y Custodia"
          >
            <Settings size={14} />
            <span>Nodo & Ajustes</span>
          </button>

          <button
            className="btn btn-ghost btn-icon-only"
            onClick={() => setIsHelpOpen(true)}
            title="Información sobre el protocolo"
            aria-label="Ayuda"
          >
            ?
          </button>

          <button
            className="btn btn-primary btn-header-write"
            onClick={() => {
              setReplyingTo(null);
              setComposerLocationMode("picked");
              setIsComposerOpen(true);
            }}
            title="Dejar un mensaje en las coordenadas seleccionadas"
          >
            <Plus size={14} />
            <span>Dejar mensaje</span>
          </button>
        </div>
      </header>

      {/* Mobile Compact Pane Switcher (Message-First by default on narrow viewports) */}
      <div className="mobile-pane-switcher">
        <button
          type="button"
          className={`mobile-pane-btn ${mobilePane === "messages" ? "active" : ""}`}
          onClick={() => setMobilePane("messages")}
        >
          <MessageSquare size={14} />
          <span>Mensajes ({filteredGraffitis.length})</span>
        </button>
        <button
          type="button"
          className={`mobile-pane-btn ${mobilePane === "globe" ? "active" : ""}`}
          onClick={() => setMobilePane("globe")}
        >
          <Globe size={14} />
          <span>Globo #{geohash.substring(0, globePrecision)}</span>
        </button>
      </div>

      {/* Adaptive Two-Column Split Layout: 50% Message Hero + Temporal Horizon | 50% Zero-Tile Globe */}
      <div className={`app-layout mobile-show-${mobilePane}`}>
        {/* Column 1: Sovereign Message Stream & Integrated Temporal Horizon (The Hero) */}
        <section className="timeline" aria-label="Flujo de mensajes soberanos">
          <div className="timeline-header">
            <div className="timeline-header-row">
              <div className="timeline-place-identity">
                <h3 className="timeline-title">
                  <span>#{activeCellPrefix}</span>
                </h3>
                <span className="timeline-scale-tag">
                  {activeCoverage.labelEs} · {activeCoverage.dimensionText}
                </span>
              </div>
              <div className="timeline-header-badges">
                <button
                  type="button"
                  className={`btn btn-secondary btn-xs ${spatialScope === "cell" ? "btn-active-toggle" : ""}`}
                  onClick={() => setSpatialScope(spatialScope === "cell" ? "all" : "cell")}
                  title={
                    spatialScope === "cell"
                      ? `Filtrando estrictamente mensajes dentro de #${activeCellPrefix}`
                      : `Mostrando custodia local y entorno — click para filtrar solo #${activeCellPrefix}`
                  }
                >
                  {spatialScope === "cell" ? `Solo #${activeCellPrefix}` : "Todo + Celda"}
                </button>
                <span className="badge badge-info">
                  {filteredGraffitis.length} mensajes
                </span>
              </div>
            </div>

            {/* BitChat ChatSearchBar-inspired compact search */}
            <div className="stream-search-bar">
              <Search size={13} className="stream-search-icon" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Buscar mensajes, #geohash o clave..."
                className="stream-search-input"
                aria-label="Buscar mensajes"
              />
              {searchQuery && (
                <button
                  type="button"
                  className="stream-search-clear"
                  onClick={() => setSearchQuery("")}
                  aria-label="Limpiar búsqueda"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            {/* Temporal Horizon: Year Selector + 12-Month Grid + Show All Toggle */}
            <div className="temporal-horizon-bar" aria-label="Filtro temporal por año y mes">
              <div className="temporal-horizon-top">
                <div className="temporal-horizon-label">
                  <Clock size={12} />
                  <strong>
                    {viewAllTime ? "Mostrando todo" : getSelectedEpochLabel(selectedYear, selectedMonth)}
                  </strong>
                  {!viewAllTime && (
                    <code className="temporal-epoch-code">
                      {getSelectedEpochCode(selectedYear, selectedMonth)}
                    </code>
                  )}
                </div>

                <div className="temporal-top-controls">
                  <div className="year-stepper" role="group" aria-label="Selector de año">
                    <button
                      type="button"
                      className="year-step-btn"
                      onClick={() => {
                        setSelectedYear((y) => y - 1);
                        setViewAllTime(false);
                      }}
                      title="Año anterior"
                      aria-label="Año anterior"
                    >
                      <ChevronLeft size={13} />
                    </button>
                    <input
                      type="number"
                      className="year-input"
                      value={selectedYear}
                      onChange={(e) => {
                        const val = parseInt(e.target.value, 10);
                        if (!Number.isNaN(val) && val >= 1 && val <= 9999) {
                          setSelectedYear(val);
                          setViewAllTime(false);
                        }
                      }}
                      aria-label="Año seleccionado"
                    />
                    <button
                      type="button"
                      className="year-step-btn"
                      onClick={() => {
                        setSelectedYear((y) => y + 1);
                        setViewAllTime(false);
                      }}
                      title="Año siguiente"
                      aria-label="Año siguiente"
                    >
                      <ChevronRight size={13} />
                    </button>
                  </div>

                  <button
                    type="button"
                    className={`btn btn-secondary btn-xs ${viewAllTime ? "btn-active-toggle" : ""}`}
                    onClick={() => setViewAllTime(!viewAllTime)}
                    aria-pressed={viewAllTime}
                    title="Mostrar todos los mensajes sin filtrar por fecha"
                  >
                    Mostrar todo
                  </button>
                </div>
              </div>

              <div className="month-grid" role="group" aria-label="Selector de meses">
                {MONTH_SHORT_ES.map((label, monthIdx) => {
                  const isActive = !viewAllTime && selectedMonth === monthIdx;
                  const count = monthMessageCounts[monthIdx];
                  return (
                    <button
                      key={label}
                      type="button"
                      className={`month-pill ${isActive ? "active" : ""} ${count > 0 ? "has-activity" : ""}`}
                      aria-pressed={isActive}
                      onClick={() => {
                        setSelectedMonth(monthIdx);
                        setViewAllTime(false);
                      }}
                      title={`${MONTH_LONG_ES[monthIdx]} ${selectedYear}${count > 0 ? ` · ${count} mensajes` : ""}`}
                    >
                      <span>{label}</span>
                      {count > 0 && <span className="month-activity-dot" aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="timeline-list">
            {filteredGraffitis.length === 0 ? (
              <div className="timeline-empty">
                <MapPin size={26} />
                <p className="timeline-empty-title">
                  {searchQuery ? "Sin coincidencias para esa búsqueda" : "Celda sin mensajes en este período"}
                </p>
                <span className="timeline-empty-hint">
                  Mové el globo para explorar otras celdas o usá <strong>"Dejar mensaje"</strong> para publicar el primer mensaje aquí.
                </span>
              </div>
            ) : (
              buildThreadTrees(filteredGraffitis).map((node, idx) => (
                <ThreadedCard key={`root-${idx}`} node={node} depth={0} />
              ))
            )}
          </div>
        </section>

        {/* Column 2: Zero-Tile Offline Orthographic Globe / Optional 2D Map Viewport */}
        <section className="map-container" aria-label="Selector espacial">
          {viewMode === "globe" ? (
            <GlobeView
              markers={globeMarkers}
              userCoords={gpsCoords ?? coords}
              activeCoords={coords}
              activePrecision={globePrecision}
              savedPlaces={savedPlaces}
              onToggleSavePlace={handleToggleSavePlace}
              onPrecisionChange={setGlobePrecision}
              theme={appTheme}
              colorScheme={colorScheme}
              onSelectLocation={(lat, lon) => {
                setCoords([lat, lon]);
                setMapTarget([lat, lon]);
              }}
              onComposeHere={(lat, lon) => {
                setCoords([lat, lon]);
                setReplyingTo(null);
                setComposerLocationMode("picked");
                setIsComposerOpen(true);
              }}
              onSwitchTo2D={() => {
                setMapTarget(coords);
                setViewMode("map");
              }}
            />
          ) : (
            <>
              <button
                className="btn btn-secondary map-return-globe-btn"
                onClick={() => setViewMode("globe")}
                title="Volver al Globo Ortográfico Offline"
              >
                <Globe size={14} />
                <span>Vista Globo 3D</span>
              </button>

              {/* Floating Map Style Selector */}
          <div className="map-style-selector">
            <button 
              className="map-style-btn" 
              onClick={() => setShowStyleMenu(!showStyleMenu)}
              title="Cambiar estilo visual del mapa"
            >
              <Layers size={18} />
              <span>{MAP_STYLES[mapStyle].label}</span>
            </button>
            
            {showStyleMenu && (
              <div className="map-style-dropdown">
                <button 
                  className={`map-style-option ${mapStyle === 'clean_light' ? 'active' : ''}`}
                  onClick={() => { setMapStyle('clean_light'); setShowStyleMenu(false); }}
                >
                  <Sun size={14} />
                  <span>Minimalista Claro (Limpio)</span>
                </button>
                <button 
                  className={`map-style-option ${mapStyle === 'comic' ? 'active' : ''}`}
                  onClick={() => { setMapStyle('comic'); setShowStyleMenu(false); }}
                >
                  <Globe size={14} />
                  <span>Estilo Cómic / Ilustración</span>
                </button>
                <button 
                  className={`map-style-option ${mapStyle === 'streets_hd' ? 'active' : ''}`}
                  onClick={() => { setMapStyle('streets_hd'); setShowStyleMenu(false); }}
                >
                  <Globe size={14} />
                  <span>Calles HD (Esri)</span>
                </button>
                <button 
                  className={`map-style-option ${mapStyle === 'satellite' ? 'active' : ''}`}
                  onClick={() => { setMapStyle('satellite'); setShowStyleMenu(false); }}
                >
                  <Satellite size={14} />
                  <span>Satélite HD (Esri)</span>
                </button>
                <button 
                  className={`map-style-option ${mapStyle === 'dark_gray' ? 'active' : ''}`}
                  onClick={() => { setMapStyle('dark_gray'); setShowStyleMenu(false); }}
                >
                  <Moon size={14} />
                  <span>Dark Canvas (Esri)</span>
                </button>
              </div>
            )}
          </div>

          <MapContainer 
            center={coords} 
            zoom={14} 
            className={`leaflet-map map-style-${mapStyle}`}
            zoomControl={false}
          >
            <TileLayer
              key={mapStyle}
              attribution={MAP_STYLES[mapStyle].attribution}
              url={MAP_STYLES[mapStyle].url}
              maxZoom={MAP_STYLES[mapStyle].maxZoom}
            />

            <MapController center={coords} target={mapTarget} />
            <MapEventsTracker 
              onClick={(lat, lon) => {
                setCoords([lat, lon]);
              }} 
              onClearTarget={() => setMapTarget(null)}
              onZoomOutToGlobe={() => setViewMode("globe")}
            />

            {/* Visibility Rings */}
            <Circle 
              center={coords} 
              radius={200} 
              pathOptions={{ color: 'var(--accent)', fillColor: 'var(--accent)', fillOpacity: 0.08, dashArray: '4, 4' }} 
            />
            <Circle 
              center={coords} 
              radius={1000} 
              pathOptions={{ color: 'var(--accent-hover)', fillColor: 'var(--accent-hover)', fillOpacity: 0.03, dashArray: '8, 8' }} 
            />

            {/* User Node Marker */}
            <Marker 
              position={coords}
              icon={L.divIcon({
                className: "custom-marker",
                html: `
                  <div class="user-beacon">
                    <div class="user-beacon-ping"></div>
                    <div class="user-beacon-core"></div>
                  </div>
                `,
                iconSize: [28, 28],
                iconAnchor: [14, 14]
              })}
            >
              <Popup className="handshake-popup">
                <div className="popup-card">
                  <div className="popup-badge you">Tu Posición (Seeder)</div>
                  <div className="popup-meta">
                    <div><strong>Geohash:</strong> <code>{geohash}</code></div>
                    <div><strong>ID:</strong> <code>{publicKey.substring(0, 10)}...</code></div>
                  </div>
                  <button 
                    className="btn btn-primary popup-btn" 
                    style={{ marginTop: "6px" }}
                    onClick={() => {
                      setReplyingTo(null);
                      setIsComposerOpen(true);
                    }}
                  >
                    ✍️ Dejar mensaje aquí
                  </button>
                </div>
              </Popup>
            </Marker>

            {/* Graffiti Markers */}
            {filteredGraffitis.map((graf, idx) => {
              try {
                const isLocal = localGraffitis.some(g => g.header.signature === graf.header.signature);
                const grafGh = getMessageGeohash(graf);
                const grafCoords = decodeGeohash(grafGh);
                const grafTs = getMessageTimestamp(graf);
                const isTrusted = trustedAuthors.includes(graf.header.author_pk);
                const typeClass = isTrusted ? 'trusted' : isLocal ? 'local' : 'remote';
                
                return (
                  <Marker 
                    key={`graf-${idx}`} 
                    position={[grafCoords.lat, grafCoords.lon]}
                    icon={L.divIcon({
                      className: "custom-marker",
                      html: `
                        <div class="graffiti-pin ${typeClass}">
                          <div class="graffiti-pin-glow"></div>
                          <div class="graffiti-pin-dot"></div>
                        </div>
                      `,
                      iconSize: [26, 26],
                      iconAnchor: [13, 13]
                    })}
                  >
                    <Popup className="handshake-popup">
                      <div className="popup-card">
                        <div className="popup-header">
                          <span className={`badge ${isTrusted ? "badge-success" : isLocal ? "badge-success" : "badge-warning"}`}>
                            {isTrusted ? "★ Contacto Confiable" : isLocal ? "● Seeding Local" : "⚡ P2P Sincronizado"}
                          </span>
                        </div>
                        <p className="popup-text">"{graf.content.text}"</p>
                        <div className="popup-details">
                          <span><strong>Autor:</strong> <code>{graf.header.author_pk.substring(0, 8)}...</code></span>
                          <span><strong>Fecha:</strong> {new Date(grafTs * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ({new Date(grafTs * 1000).toLocaleDateString()})</span>
                          <span><strong>Geohash:</strong> <code>{grafGh}</code></span>
                        </div>
                        <div className="popup-actions">
                          <button 
                            className={`btn ${pinnedSignatures.has(graf.header?.signature) ? "btn-primary" : "btn-secondary"} popup-btn`}
                            onClick={() => handleTogglePin(graf.header?.signature)}
                            title={pinnedSignatures.has(graf.header?.signature) ? "Desfijar de tu memoria local" : "Fijar en tu memoria local"}
                          >
                            {pinnedSignatures.has(graf.header?.signature) ? "📌 Fijado" : "📌 Fijar"}
                          </button>
                          {graf.header.author_pk !== publicKey && (
                            <>
                              <button 
                                className="btn btn-secondary popup-btn" 
                                onClick={() => toggleTrust(graf.header.author_pk)}
                              >
                                🤝 {isTrusted ? "Desconfiar" : "Handshake"}
                              </button>
                              <button 
                                className="btn btn-secondary popup-btn" 
                                onClick={() => {
                                  setReplyingTo(graf);
                                  setIsComposerOpen(true);
                                }}
                              >
                                💬 Responder
                              </button>
                            </>
                          )}
                          {!isLocal && (
                            <button 
                              className="btn btn-primary popup-btn" 
                              onClick={() => saveAndSeedMessage(graf)}
                            >
                              📥 Guardar
                            </button>
                          )}
                        </div>
                      </div>
                    </Popup>
                  </Marker>
                );
              } catch (e) {
                return null;
              }
            })}
          </MapContainer>
            </>
          )}
        </section>
      </div>

      {/* Floating Composer Modal (Punto 2) */}
      {isComposerOpen && (
        <div className="modal-overlay" onClick={() => setIsComposerOpen(false)}>
          <div className="modal-content composer-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <MessageSquarePlus size={20} style={{ color: "var(--accent)" }} />
                <h2 style={{ fontSize: "18px", fontWeight: 700 }}>Dejar Mensaje Espacio-Temporal</h2>
              </div>
              <button className="modal-close-btn" onClick={() => setIsComposerOpen(false)}>
                <X size={18} />
              </button>
            </div>

            {replyingTo && (
              <div className="composer-reply-banner">
                <div>
                  <span style={{ fontSize: "11px", color: "var(--accent)", fontWeight: 600 }}>RESPONDIENDO A:</span>
                  <div style={{ fontSize: "12px", color: "var(--text-primary)", fontStyle: "italic", marginTop: "2px" }}>
                    "{replyingTo.content.text.substring(0, 80)}{replyingTo.content.text.length > 80 ? '...' : ''}"
                  </div>
                </div>
                <button 
                  className="reply-cancel-btn"
                  onClick={() => setReplyingTo(null)}
                >
                  <X size={14} /> Cancelar hilo
                </button>
              </div>
            )}

            {/* Space-Time Indicators */}
            <div className="composer-meta-bar">
              <div className="composer-meta-item" title="Coordenadas espaciales donde se anclará el mensaje">
                <MapPin size={13} style={{ color: "var(--neon-cyan)" }} />
                <span>Geohash: <code>{activeComposerGeohash.substring(0, 7)}</code> ({activeComposerCoords[0].toFixed(4)}, {activeComposerCoords[1].toFixed(4)})</span>
              </div>
              <div className="composer-meta-item" title="Momento temporal de anclaje">
                <Clock size={13} style={{ color: "var(--neon-amber)" }} />
                <span className="composer-time-tag">{getTargetTimeLabel()}</span>
              </div>
            </div>

            {/* Sovereign Location Selector (Declarative Location Principle) */}
            <div className="composer-location-section">
              <div className="composer-location-title">
                <MapPin size={13} style={{ color: "var(--neon-cyan)" }} />
                <span>Ubicación Soberana de Publicación</span>
              </div>
              
              <div className="composer-location-options">
                {replyingTo && (
                  <button
                    type="button"
                    className={`loc-option-btn ${composerLocationMode === "parent" ? "active" : ""}`}
                    onClick={() => setComposerLocationMode("parent")}
                    title="Responder anclado en la misma ubicación del mensaje original"
                  >
                    <MapPin size={13} />
                    <span>Misma ubicación que mensaje original</span>
                  </button>
                )}

                <button
                  type="button"
                  className={`loc-option-btn ${composerLocationMode === "picked" ? "active" : ""}`}
                  onClick={() => setComposerLocationMode("picked")}
                  title="Anclar en las coordenadas seleccionadas en el mapa o globo"
                >
                  <Globe size={13} />
                  <span>Punto seleccionado en Mapa/Globo</span>
                </button>

                <button
                  type="button"
                  className={`loc-option-btn ${composerLocationMode === "gps" ? "active" : ""}`}
                  onClick={() => {
                    setComposerLocationMode("gps");
                    if (!gpsCoords && navigator.geolocation) {
                      navigator.geolocation.getCurrentPosition(
                        pos => {
                          const newGps: [number, number] = [pos.coords.latitude, pos.coords.longitude];
                          setGpsCoords(newGps);
                        },
                        () => {
                          addLog("No se pudo obtener coordenadas GPS.", "warning");
                        }
                      );
                    }
                  }}
                  title="Anclar en la posición GPS de tu dispositivo"
                >
                  <Navigation size={13} />
                  <span>GPS actual ({gpsCoords ? `${gpsCoords[0].toFixed(2)}, ${gpsCoords[1].toFixed(2)}` : "Detectar"})</span>
                </button>
              </div>

              <div className="composer-resolved-coords">
                <span>Geohash anclaje: <code>{activeComposerGeohash.substring(0, 7)}</code></span>
                <span>Lat/Lon: <code>{activeComposerCoords[0].toFixed(5)}, {activeComposerCoords[1].toFixed(5)}</code></span>
              </div>
            </div>

            {/* Time Mode Switcher */}
            <div className="composer-time-options">
              <button 
                type="button"
                className={`time-pill-btn ${writeTimeMode === 'slider' ? 'active' : ''}`}
                onClick={() => setWriteTimeMode('slider')}
                title="Anclar en el mes y año seleccionados en el filtro temporal"
              >
                ⏳ Época ({MONTH_SHORT_ES[selectedMonth]} {selectedYear})
              </button>
              <button 
                type="button"
                className={`time-pill-btn ${writeTimeMode === 'now' ? 'active' : ''}`}
                onClick={() => setWriteTimeMode('now')}
                title="Anclar en el momento exacto actual"
              >
                ⚡ Ahora
              </button>
              <button 
                type="button"
                className={`time-pill-btn ${writeTimeMode === 'custom' ? 'active' : ''}`}
                onClick={() => setWriteTimeMode('custom')}
                title="Elegir una fecha u hora específica en el futuro o pasado"
              >
                📅 Fecha exacta
              </button>
            </div>

            {writeTimeMode === 'custom' && (
              <div className="custom-datetime-container">
                <input 
                  type="datetime-local" 
                  className="form-input custom-date-input"
                  value={customWriteDate}
                  onChange={(e) => setCustomWriteDate(e.target.value)}
                />
              </div>
            )}

            <div className="composer-textarea-wrapper">
              <textarea 
                className="form-input composer-textarea"
                rows={4}
                placeholder={replyingTo ? "Escribe tu respuesta al hilo..." : "Escribe el mensaje que quedará anclado en este lugar y momento..."}
                value={newGraffitiContent}
                onChange={(e) => setNewGraffitiContent(e.target.value)}
                autoFocus
              />
              <div className="composer-footer-bar">
                <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                  Firmado soberanamente con tu clave Ed25519
                </span>
                <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                  {newGraffitiContent.length} caracteres
                </span>
              </div>
            </div>

            <div className="modal-actions">
              <button className="btn btn-secondary" onClick={() => setIsComposerOpen(false)}>
                Cancelar
              </button>
              <button 
                className="btn btn-primary btn-submit-graffiti" 
                onClick={async () => {
                  await handleCreateGraffiti();
                  setIsComposerOpen(false);
                }}
                disabled={!newGraffitiContent.trim()}
              >
                <Send size={15} />
                <span>Firmar y Publicar</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating Node & Settings Modal (Punto 3 - Oculta la parte técnica) */}
      {isSettingsOpen && (
        <div className="modal-overlay" onClick={() => setIsSettingsOpen(false)}>
          <div className="modal-content settings-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <Settings size={20} style={{ color: "var(--accent)" }} />
                <h2 style={{ fontSize: "18px", fontWeight: 700 }}>Panel de Nodo & Configuración</h2>
              </div>
              <button className="modal-close-btn" onClick={() => setIsSettingsOpen(false)}>
                <X size={18} />
              </button>
            </div>

            {/* Settings Tabs */}
            <div className="settings-nav-tabs">
              <button 
                className={`tab-btn ${settingsTab === 'identity' ? 'active' : ''}`}
                onClick={() => setSettingsTab('identity')}
              >
                <Shield size={14} /> Identidad Criptográfica
              </button>
              <button 
                className={`tab-btn ${settingsTab === 'storage' ? 'active' : ''}`}
                onClick={() => setSettingsTab('storage')}
              >
                <HardDrive size={14} /> Custodia & Archivos
              </button>
              <button 
                className={`tab-btn ${settingsTab === 'network' ? 'active' : ''}`}
                onClick={() => setSettingsTab('network')}
              >
                <Terminal size={14} /> Enjambre P2P & Logs ({connectedPeers.length})
              </button>
            </div>

            <div className="settings-tab-body">
              {settingsTab === 'identity' && (
                <div className="tab-pane">
                  <div className="info-card">
                    <span style={{ fontSize: "11px", color: "var(--text-muted)", fontWeight: 600 }}>CLAVE PÚBLICA (IDENTIFICADOR)</span>
                    <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                      <div className="pubkey-display" style={{ flex: 1 }}>{publicKey || "Generando..."}</div>
                      <button 
                        className="btn btn-secondary" 
                        style={{ padding: "8px 12px" }}
                        onClick={() => copyToClipboard(publicKey)}
                        title="Copiar clave pública"
                      >
                        {copiedKey ? <Check size={14} style={{ color: "#10b981" }} /> : <Copy size={14} />}
                      </button>
                    </div>
                    <div className="btn-group" style={{ marginTop: "8px" }}>
                      <button className="btn btn-secondary" onClick={exportKey} title="Exportar archivo .key">
                        <Download size={14} /> Exportar .key
                      </button>
                      <label className="btn btn-secondary" style={{ cursor: "pointer" }} title="Importar archivo .key">
                        <Upload size={14} /> Importar .key
                        <input type="file" accept=".key" onChange={importKey} style={{ display: "none" }} />
                      </label>
                      <button className="btn btn-danger" onClick={generateNewIdentity} title="Generar nueva identidad">
                        <RefreshCw size={14} /> Regenerar Claves
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {settingsTab === 'storage' && (
                <div className="tab-pane">
                  <div className="info-card">
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "var(--neon-cyan)" }}>
                        Almacenamiento Soberano Local-First (Pilar 4)
                      </span>
                      <span className="badge badge-success" style={{ fontSize: "10px" }}>IndexedDB Activo</span>
                    </div>
                    <p style={{ fontSize: "12px", color: "var(--text-muted)", lineHeight: "1.4", margin: 0 }}>
                      Tus mensajes creados, mensajes descubiertos y contactos de confianza se persisten en la base de datos local <code>handshake_db</code> de forma soberana e independiente de servidores.
                    </p>
                    <div style={{ display: "flex", gap: "12px", fontSize: "11px", color: "var(--text-secondary)", marginTop: "4px" }}>
                      <span>Mensajes totales: <strong style={{ color: "var(--text-primary)" }}>{allGraffitis.length}</strong></span>
                      <span>Fijados: <strong style={{ color: "var(--text-primary)" }}>{pinnedSignatures.size}</strong></span>
                      <span>Contactos: <strong style={{ color: "var(--text-primary)" }}>{trustedAuthors.length}</strong></span>
                    </div>
                  </div>

                  <div className="info-card" style={{ marginTop: "12px" }}>
                    <div className="folder-header">
                      <span className="folder-path">{folderName ? `Carpeta activa: ${folderName}` : "Sin carpeta vinculada"}</span>
                      {folderName && (
                        <span className="badge badge-success">
                          <span className="status-dot active"></span> Seeding Local Activo
                        </span>
                      )}
                    </div>
                    <button className="btn btn-primary" onClick={selectLocalFolder}>
                      <Folder size={16} /> {folderName ? "Cambiar Carpeta de Seeding" : "Vincular Carpeta de Disco Local"}
                    </button>
                    <p style={{ fontSize: "12px", color: "var(--text-muted)", lineHeight: "1.4" }}>
                      Opcional: Guarda tus mensajes en archivos .msg directamente en tu sistema de archivos para respaldo físico externo.
                    </p>
                    {localGraffitis.length > 0 && (
                      <div style={{ marginTop: "10px" }}>
                        <span style={{ fontSize: "11px", color: "#9ca3af", fontWeight: 600 }}>TUS MENSAJES LOCALES ({localGraffitis.length})</span>
                        <div className="graffiti-list" style={{ maxHeight: "150px", overflowY: "auto", marginTop: "6px" }}>
                          {localGraffitis.map((g, i) => (
                            <div key={i} className="graffiti-item">
                              <div className="graffiti-content">"{g.content.text}"</div>
                              <div className="graffiti-meta">
                                <span>{getMessageGeohash(g).substring(0, 7)}</span>
                                <span>{new Date(getMessageTimestamp(g) * 1000).toLocaleDateString()}</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {settingsTab === 'network' && (
                <div className="tab-pane">
                  <div className="info-card" style={{ gap: "8px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: "12px" }}>
                      <span>Vecinos P2P en zona:</span>
                      <span style={{ fontWeight: 600, color: "var(--accent)" }}>{connectedPeers.length} peers conectados</span>
                    </div>
                    <div className="logs-container" style={{ height: "200px" }}>
                      {logs.length === 0 ? (
                        <div className="log-entry" style={{ color: "#6b7280" }}>Consola de actividad P2P lista...</div>
                      ) : (
                        logs.map((log, i) => (
                          <div key={i} className={`log-entry log-${log.type}`}>
                            [{log.timestamp}] {log.text}
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Help Modal */}
      {isHelpOpen && (
        <div className="modal-overlay" onClick={() => setIsHelpOpen(false)}>
          <div className="modal-content" onClick={e => e.stopPropagation()} style={{ width: "560px", maxWidth: "95vw" }}>
            <h2 style={{ marginBottom: "14px", display: "flex", alignItems: "center", gap: "10px", fontSize: "20px" }}>
              🤝 Acerca de Handshake
            </h2>
            <p style={{ color: "var(--text-secondary)", marginBottom: "14px", lineHeight: "1.6", fontSize: "14px" }}>
              <strong>Handshake</strong> es un protocolo de <strong>memoria digital espacio-temporal y mensajes soberanos</strong> donde el territorio y el tiempo son los protagonistas.
            </p>
            
            <div style={{ display: "flex", flexDirection: "column", gap: "10px", marginBottom: "18px" }}>
              <div style={{ background: "rgba(0, 0, 0, 0.25)", padding: "10px 14px", borderRadius: "8px", borderLeft: "3px solid var(--accent)" }}>
                <strong style={{ color: "var(--text-primary)", fontSize: "13px" }}>📍 El Territorio y el Tiempo como Protagonistas</strong>
                <p style={{ fontSize: "12px", color: "var(--text-secondary)", marginTop: "3px", lineHeight: "1.4" }}>
                  Sin cuentas, perfiles ni algoritmos de retención. Los mensajes están anclados a coordenadas físicas y a momentos temporales elegidos por el autor (presente, pasado o futuro).
                </p>
              </div>

              <div style={{ background: "rgba(0, 0, 0, 0.25)", padding: "10px 14px", borderRadius: "8px", borderLeft: "3px solid #10b981" }}>
                <strong style={{ color: "var(--text-primary)", fontSize: "13px" }}>🔏 Autenticidad e Integridad Criptográfica</strong>
                <p style={{ fontSize: "12px", color: "var(--text-secondary)", marginTop: "3px", lineHeight: "1.4" }}>
                  Cada mensaje es texto plano firmado con claves matemáticas Ed25519. Cualquier persona puede leerlo en el territorio, pero nadie puede falsificar tu autoría ni alterar una sola coma.
                </p>
              </div>

              <div style={{ background: "rgba(0, 0, 0, 0.25)", padding: "10px 14px", borderRadius: "8px", borderLeft: "3px solid #f59e0b" }}>
                <strong style={{ color: "var(--text-primary)", fontSize: "13px" }}>⚡ Sincronización P2P Soberana</strong>
                <p style={{ fontSize: "12px", color: "var(--text-secondary)", marginTop: "3px", lineHeight: "1.4" }}>
                  Los datos viajan de navegador a navegador vía WebRTC sin un servidor central que almacene tus mensajes. Cada nodo es custodio de la memoria digital local.
                </p>
              </div>

              <div style={{ background: "rgba(0, 0, 0, 0.25)", padding: "10px 14px", borderRadius: "8px", borderLeft: "3px solid #a855f7" }}>
                <strong style={{ color: "var(--text-primary)", fontSize: "13px" }}>🤝 El Handshake Presencial</strong>
                <p style={{ fontSize: "12px", color: "var(--text-secondary)", marginTop: "3px", lineHeight: "1.4" }}>
                  Al encontrarte cara a cara con alguien y escanear su clave pública, tu vista expande el radio de visibilidad y destaca visualmente sus mensajes con inmunidad de custodia.
                </p>
              </div>
            </div>

            <div style={{ display: "flex", gap: "10px" }}>
              <a 
                href="https://github.com/cacrespo/handshake" 
                target="_blank" 
                rel="noopener noreferrer"
                className="btn btn-secondary"
                style={{ flex: 1, textDecoration: "none", justifyContent: "center" }}
              >
                Código en GitHub
              </a>
              <button 
                className="btn btn-primary" 
                style={{ flex: 1 }}
                onClick={() => setIsHelpOpen(false)}
              >
                Entendido
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
