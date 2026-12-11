import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5740,
    strictPort: true,
    proxy: {
      "/v2": {
        target: "http://localhost:8787",
        changeOrigin: false,
        ws: true,
      },
      "/healthz": {
        target: "http://localhost:8787",
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
