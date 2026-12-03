import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import App from './App';
import { toHex, fromHex, encodeGeohash, decodeGeohash, canonicalStringify } from './utils';
import { initDB, saveMessage, getAllMessages, clearAll } from './storage/db';

// Mock Leaflet and react-leaflet since Leaflet requires full canvas/DOM in jsdom
vi.mock('react-leaflet', () => ({
  MapContainer: ({ children }: any) => <div data-testid="mock-map">{children}</div>,
  TileLayer: () => <div data-testid="mock-tile-layer" />,
  Marker: ({ children }: any) => <div data-testid="mock-marker">{children}</div>,
  Popup: ({ children }: any) => <div data-testid="mock-popup">{children}</div>,
  Circle: () => <div data-testid="mock-circle" />,
  useMap: () => ({
    setView: vi.fn(),
    flyTo: vi.fn(),
    getCenter: () => ({ lat: -34.6, lng: -58.38 }),
    getZoom: () => 13,
  }),
  useMapEvents: () => null,
}));

describe('Hex & Geohash Utilities', () => {
  it('converts between Uint8Array and Hex string bidirectionally', () => {
    const original = new Uint8Array([0, 15, 255, 128, 64]);
    const hex = toHex(original);
    expect(hex).toBe('000fff8040');

    const recovered = fromHex(hex);
    expect(Array.from(recovered)).toEqual(Array.from(original));
  });

  it('encodes and decodes geohashes accurately', () => {
    const lat = -34.6037;
    const lon = -58.3816;
    const hash = encodeGeohash(lat, lon, 7);
    expect(hash).toHaveLength(7);

    const decoded = decodeGeohash(hash);
    expect(decoded.lat).toBeCloseTo(lat, 1);
    expect(decoded.lon).toBeCloseTo(lon, 1);
  });

  it('produces canonical recursively sorted JSON matching Python sort_keys', () => {
    const unordered = {
      z: 1,
      a: {
        d: 4,
        b: 2,
        c: [ { y: 2, x: 1 } ]
      }
    };
    const serialized = canonicalStringify(unordered);
    expect(serialized).toBe('{"a":{"b":2,"c":[{"x":1,"y":2}],"d":4},"z":1}');
  });
});

describe('App Component', () => {
  beforeEach(async () => {
    localStorage.clear();
    await initDB();
    await clearAll();
  });

  it('renders the header title and Dejar mensaje action button', () => {
    render(<App />);
    expect(screen.getByText('Handshake')).toBeInTheDocument();
    expect(screen.getByText('Space-Time Conexions')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Dejar mensaje/i })).toBeInTheDocument();
  });

  it('opens and closes the composer modal when clicking Dejar mensaje and cancel', () => {
    render(<App />);

    const openBtn = screen.getByRole('button', { name: /Dejar mensaje/i });
    fireEvent.click(openBtn);

    // Composer modal textarea should now be in the document
    const textarea = screen.getByPlaceholderText(/Escribe el mensaje que quedará anclado/i);
    expect(textarea).toBeInTheDocument();

    // Close the modal
    const cancelBtn = screen.getByRole('button', { name: /Cancelar/i });
    fireEvent.click(cancelBtn);

    expect(screen.queryByPlaceholderText(/Escribe el mensaje que quedará anclado/i)).not.toBeInTheDocument();
  });

  it('renders the P2P live HUD with WebRTC peers, active geohash, and handshake-sync status', () => {
    render(<App />);
    expect(screen.getByText(/Peers:/i)).toBeInTheDocument();
    expect(screen.getByText(/Celda:/i)).toBeInTheDocument();
    expect(screen.getByText(/Handshake-Sync:/i)).toBeInTheDocument();
  });

  it('toggles seamlessly between Zero-Tile Offline Globe view and 2D Map view', () => {
    render(<App />);

    // Initially in Zero-Tile Globe mode (fallback in jsdom)
    expect(screen.getByTestId('globe-view-fallback')).toBeInTheDocument();
    expect(screen.getByText(/Globo Ortográfico Offline/i)).toBeInTheDocument();

    // Click on "Mapa 2D" via the view mode switcher button title
    const map2dBtn = screen.getByTitle('Vista de Mapa 2D Local');
    fireEvent.click(map2dBtn);

    // Now 2D Map is active
    expect(screen.getByTestId('mock-map')).toBeInTheDocument();
    expect(screen.getByText(/Vista Globo 3D/i)).toBeInTheDocument();

    // Click back on "Globo" via the view mode switcher button title
    const globe3dBtn = screen.getByTitle('Vista Global 3D (Zero-Tile Offline)');
    fireEvent.click(globe3dBtn);

    // Globe mode is restored
    expect(screen.getByTestId('globe-view-fallback')).toBeInTheDocument();
  });

  it('switches cleanly between Liquid Glass and Matrix themes and dark/light schemes', () => {
    const { container } = render(<App />);
    const rootEl = container.querySelector('#root');
    expect(rootEl).toHaveAttribute('data-theme', 'glass');
    expect(rootEl).toHaveAttribute('data-scheme', 'dark');

    const themeBtn = screen.getByRole('button', { name: /Cambiar tema Matrix o Glass/i });
    fireEvent.click(themeBtn);
    expect(rootEl).toHaveAttribute('data-theme', 'matrix');

    const schemeBtn = screen.getByRole('button', { name: /Cambiar modo claro u oscuro/i });
    fireEvent.click(schemeBtn);
    expect(rootEl).toHaveAttribute('data-scheme', 'light');
  });

  it('filters messages interactively via the stream search bar', async () => {
    const now = Math.floor(Date.now() / 1000);
    await saveMessage({
      version: "1.0",
      header: {
        type: "PUBLIC",
        owner_pk: null,
        author_pk: "pubkey_search_1",
        parent_signature: null,
        signature: "search_sig_1"
      },
      anchor: {
        timestamp: now,
        geohash: "69y7p2d",
        proof: { type: "GPS", data: "-34.6037,-58.3816" }
      },
      content: { text: "Encuentro en el Obelisco" },
      is_local: true
    });
    await saveMessage({
      version: "1.0",
      header: {
        type: "PUBLIC",
        owner_pk: null,
        author_pk: "pubkey_search_2",
        parent_signature: null,
        signature: "search_sig_2"
      },
      anchor: {
        timestamp: now,
        geohash: "69y7p2d",
        proof: { type: "GPS", data: "-34.6037,-58.3816" }
      },
      content: { text: "Café en Palermo" },
      is_local: true
    });

    render(<App />);
    expect(await screen.findByText('"Encuentro en el Obelisco"')).toBeInTheDocument();
    expect(await screen.findByText('"Café en Palermo"')).toBeInTheDocument();

    const searchInput = screen.getByLabelText(/Buscar mensajes/i);
    fireEvent.change(searchInput, { target: { value: 'Obelisco' } });

    expect(screen.getByText('"Encuentro en el Obelisco"')).toBeInTheDocument();
    expect(screen.queryByText('"Café en Palermo"')).not.toBeInTheDocument();
  });

  it('filters messages strictly by selected geohash level prefix when toggling cell scope', async () => {
    const now = Math.floor(Date.now() / 1000);
    await saveMessage({
      version: "1.0",
      header: {
        type: "PUBLIC",
        owner_pk: null,
        author_pk: "pubkey_ba",
        parent_signature: null,
        signature: "scope_sig_ba"
      },
      anchor: {
        timestamp: now,
        geohash: "69y7p2d",
        proof: { type: "GPS", data: "-34.6037,-58.3816" }
      },
      content: { text: "Mensaje en Buenos Aires" },
      is_local: true
    });
    await saveMessage({
      version: "1.0",
      header: {
        type: "PUBLIC",
        owner_pk: null,
        author_pk: "pubkey_ny",
        parent_signature: null,
        signature: "scope_sig_ny"
      },
      anchor: {
        timestamp: now,
        geohash: "dr5regw",
        proof: { type: "GPS", data: "40.7128,-74.0060" }
      },
      content: { text: "Mensaje en Nueva York" },
      is_local: true
    });

    render(<App />);
    expect(await screen.findByText('"Mensaje en Buenos Aires"')).toBeInTheDocument();
    expect(await screen.findByText('"Mensaje en Nueva York"')).toBeInTheDocument();

    // Activate strict cell prefix filter (default coords are Buenos Aires -> #69y7p)
    const scopeBtn = screen.getByRole('button', { name: /Todo \+ Celda/i });
    fireEvent.click(scopeBtn);

    expect(screen.getByText('"Mensaje en Buenos Aires"')).toBeInTheDocument();
    expect(screen.queryByText('"Mensaje en Nueva York"')).not.toBeInTheDocument();

    // Teleport to New York (#dr5re) -> now NY message appears and BA message is filtered out
    const teleportInput = screen.getByLabelText(/Teletransportar a geohash/i);
    fireEvent.change(teleportInput, { target: { value: '#dr5re' } });
    fireEvent.submit(teleportInput.closest('form')!);

    expect(await screen.findByText('"Mensaje en Nueva York"')).toBeInTheDocument();
    expect(screen.queryByText('"Mensaje en Buenos Aires"')).not.toBeInTheDocument();
  });

  it('filters messages by 12-month & year selector and reveals all epochs with Mostrar todo', async () => {
    const currentYear = new Date().getFullYear();
    const janTs = Math.floor(new Date(currentYear, 0, 15, 12, 0, 0).getTime() / 1000);
    const julPrevYearTs = Math.floor(new Date(currentYear - 1, 6, 10, 12, 0, 0).getTime() / 1000);

    await saveMessage({
      version: "1.0",
      header: {
        type: "PUBLIC",
        owner_pk: null,
        author_pk: "pubkey_jan",
        parent_signature: null,
        signature: "time_sig_jan"
      },
      anchor: {
        timestamp: janTs,
        geohash: "69y7p2d",
        proof: { type: "GPS", data: "-34.6037,-58.3816" }
      },
      content: { text: "Huella de Enero actual" },
      is_local: true
    });

    await saveMessage({
      version: "1.0",
      header: {
        type: "PUBLIC",
        owner_pk: null,
        author_pk: "pubkey_prev",
        parent_signature: null,
        signature: "time_sig_prev"
      },
      anchor: {
        timestamp: julPrevYearTs,
        geohash: "69y7p2d",
        proof: { type: "GPS", data: "-34.6037,-58.3816" }
      },
      content: { text: "Huella de Julio año pasado" },
      is_local: true
    });

    render(<App />);

    // Select January of current year -> only Jan message visible
    fireEvent.click(screen.getByRole('button', { name: 'Ene' }));
    expect(await screen.findByText('"Huella de Enero actual"')).toBeInTheDocument();
    expect(screen.queryByText('"Huella de Julio año pasado"')).not.toBeInTheDocument();

    // Step to previous year and click Jul -> only previous July message visible
    fireEvent.click(screen.getByRole('button', { name: /Año anterior/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Jul' }));
    expect(await screen.findByText('"Huella de Julio año pasado"')).toBeInTheDocument();
    expect(screen.queryByText('"Huella de Enero actual"')).not.toBeInTheDocument();

    // Click "Mostrar todo" -> both messages across different years appear
    fireEvent.click(screen.getByRole('button', { name: /Mostrar todo/i }));
    expect(await screen.findByText('"Huella de Enero actual"')).toBeInTheDocument();
    expect(await screen.findByText('"Huella de Julio año pasado"')).toBeInTheDocument();
  });

  it('supports sovereign location selection in composer modal', () => {
    render(<App />);

    // Open composer
    const openBtn = screen.getByRole('button', { name: /Dejar mensaje/i });
    fireEvent.click(openBtn);

    // Verify sovereign location selector
    expect(screen.getByText(/Ubicación Soberana de Publicación/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Punto seleccionado en Mapa\/Globo/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /GPS actual/i })).toBeInTheDocument();

    // Toggle location mode
    const pickedBtn = screen.getByRole('button', { name: /Punto seleccionado en Mapa\/Globo/i });
    expect(pickedBtn).toHaveClass('active');

    const gpsBtn = screen.getByRole('button', { name: /GPS actual/i });
    fireEvent.click(gpsBtn);
    expect(gpsBtn).toHaveClass('active');
  });

  it('loads persisted messages from IndexedDB on initial mount and displays in timeline', async () => {
    // Pre-populate IndexedDB with a message
    const now = Math.floor(Date.now() / 1000);
    await saveMessage({
      version: "1.0",
      header: {
        type: "PUBLIC",
        owner_pk: null,
        author_pk: "pubkey_test_author_123456",
        parent_signature: null,
        timestamp: now,
        signature: "persisted_sig_001"
      },
      location: {
        geohash: "6gyf4a1",
        proof: { type: "GPS", data: "-34.6037,-58.3816" }
      },
      content: {
        text: "Sovereign Graffiti Persisted in IndexedDB"
      },
      is_local: true
    });

    render(<App />);

    // Wait for the message text to appear in timeline
    expect(await screen.findByText('"Sovereign Graffiti Persisted in IndexedDB"')).toBeInTheDocument();
  });

  it('supports pinning and unpinning messages with IndexedDB persistence', async () => {
    const now = Math.floor(Date.now() / 1000);
    await saveMessage({
      version: "1.0",
      header: {
        type: "PUBLIC",
        owner_pk: null,
        author_pk: "pubkey_test_pin_author",
        parent_signature: null,
        timestamp: now,
        signature: "pin_test_sig_002"
      },
      location: {
        geohash: "6gyf4a1",
        proof: { type: "GPS", data: "-34.6037,-58.3816" }
      },
      content: {
        text: "Message to Pin"
      },
      is_local: true
    });

    render(<App />);

    expect(await screen.findByText('"Message to Pin"')).toBeInTheDocument();

    // Click pin button (present on timeline card and map marker popup)
    const pinBtns = screen.getAllByRole('button', { name: /📌 Fijar/i });
    expect(pinBtns.length).toBeGreaterThan(0);
    fireEvent.click(pinBtns[0]);

    // Should now say "📌 Fijado"
    const pinnedBtns = await screen.findAllByRole('button', { name: /📌 Fijado/i });
    expect(pinnedBtns.length).toBeGreaterThan(0);

    // Check IndexedDB
    await waitFor(async () => {
      const all = await getAllMessages();
      const stored = all.find(m => m.signature === "pin_test_sig_002");
      expect(stored?.is_pinned).toBe(1);
    });
  });

  it('displays Sovereign Storage status in settings modal storage tab', async () => {
    render(<App />);

    // Open Settings Modal
    const settingsBtn = screen.getByRole('button', { name: /Nodo & Ajustes/i });
    fireEvent.click(settingsBtn);

    // Click Storage tab
    const storageTab = screen.getByRole('button', { name: /Custodia & Archivos/i });
    fireEvent.click(storageTab);

    // Verify Sovereign Storage info is displayed
    expect(screen.getByText(/Almacenamiento Soberano Local-First \(Pilar 4\)/i)).toBeInTheDocument();
    expect(screen.getByText(/IndexedDB Activo/i)).toBeInTheDocument();
    expect(screen.getByText(/handshake_db/i)).toBeInTheDocument();
  });
});
