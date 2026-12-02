import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings: { MODELO_API_KEY: "clave-de-prueba-123456" } } })],
  // Las pruebas de integración importan el conector real del backend (../../backend/src); su única dependencia externa se resuelve aquí.
  resolve: { alias: { "@hono/zod-openapi": fileURLToPath(new URL("./node_modules/@hono/zod-openapi", import.meta.url)) } },
  test: { include: ["test/**/*.test.ts"] },
});
