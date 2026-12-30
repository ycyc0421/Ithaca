/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `ithaca serve` listens on 127.0.0.1:4280 by default. During `pnpm run ui:dev`
// the Vite dev server proxies the API, auth bootstrap and SSE stream to it.
// `changeOrigin` keeps the Host header pointing at the daemon so its
// DNS-rebinding guard accepts the proxied request.
const daemon = process.env.ITHACA_DAEMON_URL ?? "http://127.0.0.1:4280";

export default defineConfig({
  plugins: [react()],
  base: "/",
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": { target: daemon, changeOrigin: true },
      "/auth": { target: daemon, changeOrigin: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit: 0,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "react", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: "ink", test: /node_modules[\\/]/ },
          ],
        },
      },
    },
  },
  test: {
    environment: "happy-dom",
    include: ["tests/**/*.test.{ts,tsx}"],
    setupFiles: ["tests/setup.ts"],
    restoreMocks: true,
  },
});
