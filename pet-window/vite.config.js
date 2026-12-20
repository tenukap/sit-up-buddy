import { defineConfig } from "vite";

export default defineConfig({
  // Tauri expects a fixed port and fails if it is taken, instead of silently moving.
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      // Don't reload the page when Rust files change; `tauri dev` rebuilds those itself.
      ignored: ["**/src-tauri/**"],
    },
  },
  // Keep Rust compiler errors visible in the terminal.
  clearScreen: false,
  build: {
    // WKWebView on macOS supports modern JS, so no need to down-compile much.
    target: "safari13",
    outDir: "dist",
  },
});
