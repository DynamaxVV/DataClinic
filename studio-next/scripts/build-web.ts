import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

await build({
  configFile: false,
  root: path.resolve(rootDir, "web"),
  plugins: [solidPlugin()],
  resolve: {
    alias: {
      "@shared": path.resolve(rootDir, "shared"),
      "@web": path.resolve(rootDir, "web"),
    },
  },
  build: {
    outDir: path.resolve(rootDir, "web/dist"),
    emptyOutDir: true,
    target: "es2022",
    minify: "esbuild",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          "solid-vendor": ["solid-js", "solid-js/web", "solid-js/store"],
        },
      },
    },
  },
});
