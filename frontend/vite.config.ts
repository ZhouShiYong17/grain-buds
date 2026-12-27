import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.FM_VITE_PORT || 5173),
    strictPort: true,
    proxy: { "/api": { target: process.env.FM_API || "http://127.0.0.1:8765", changeOrigin: true } },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    chunkSizeWarningLimit: 1800,
    rollupOptions: {
      output: {
        manualChunks: {
          echarts: ["echarts"],
          react: ["react", "react-dom", "react-router"],
          vendor: ["@tanstack/react-query", "@tanstack/react-table", "radix-ui", "sonner", "cmdk", "zod", "react-hook-form"],
        },
      },
    },
  },
});
