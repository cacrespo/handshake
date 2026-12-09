import { defineConfig } from "vite";
import { resolve } from "path";

/**
 * Standalone ESM library build for @handshake/client (zero React, zero Leaflet).
 * Outputs web/dist-sdk/handshake-client.esm.js for direct consumption by
 * external web portals (such as cacrespo/hurlingham.xyz).
 */
export default defineConfig({
  publicDir: false,
  build: {
    outDir: "dist-sdk",
    emptyOutDir: true,
    lib: {
      entry: resolve(__dirname, "src/sdk/index.ts"),
      name: "HandshakeClient",
      formats: ["es"],
      fileName: () => "handshake-client.esm.js",
    },
    rollupOptions: {
      external: [],
    },
    sourcemap: true,
    minify: true,
  },
});
