import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Los tests de integración contra testnet solo corren con RELAYER_IT=1
    exclude: process.env.RELAYER_IT === "1" ? [] : ["test/integration/**"],
    testTimeout: process.env.RELAYER_IT === "1" ? 180_000 : 10_000,
    environment: "node",
    coverage: {
      // Solo con `npm run test:ci` (o --coverage). `npm test` sigue siendo rápido.
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "json-summary", "lcov"],
      reportsDirectory: "coverage",
      thresholds: {
        // El código que guarda estado se exige más que el resto: una rama sin
        // probar aquí es un caso de durabilidad sin probar.
        "src/db/**/*.ts": { branches: 90, functions: 90, lines: 90, statements: 90 },
        // Lo mismo para los cupos, el seudónimo y el origen de la IP, la purga y lo
        // que se escribe en los logs.
        "src/{clientIp,pseudonym,quotaStore,rateLimit,maintenance,state,logger}.ts": {
          branches: 90,
          functions: 90,
          lines: 90,
          statements: 90,
        },
      },
    },
  },
});
