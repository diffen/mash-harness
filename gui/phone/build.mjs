// Cargo embeds this independent script. Do not include the desktop app or its bridge.
import { fileURLToPath } from "node:url";
import { build } from "vite";

if (!process.env.OUT_DIR) throw Error("Missing Cargo output directory.");
await build({
  configFile: false,
  publicDir: false,
  resolve: { conditions: ["module", "production"] },
  build: {
    target: "safari16",
    outDir: process.env.OUT_DIR,
    emptyOutDir: false,
    lib: {
      entry: fileURLToPath(new URL("./entry.ts", import.meta.url)),
      cssFileName: "phone",
      formats: ["iife"],
      name: "mashMarkdown",
      fileName: () => "markdown.js",
    },
  },
});
