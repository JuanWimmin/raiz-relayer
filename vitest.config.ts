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
        // El diario de tareas: lo que decide si un sobre se aplicó, caducó o no se sabe.
        "src/journal/**/*.ts": { branches: 90, functions: 90, lines: 90, statements: 90 },
        // Quién puede emitir una credencial y con qué: invitaciones, la firma del
        // operador y la auditoría. Una rama sin probar aquí es un permiso sin probar.
        "src/invites/**/*.ts": { branches: 90, functions: 90, lines: 90, statements: 90 },
        "src/operator/**/*.ts": { branches: 90, functions: 90, lines: 90, statements: 90 },
        "src/audit/**/*.ts": { branches: 90, functions: 90, lines: 90, statements: 90 },
        // Y qué queda en la base de cada credencial de v2 que se revoca.
        "src/credentials/**/*.ts": { branches: 90, functions: 90, lines: 90, statements: 90 },
        // El verificador de atestaciones: una rama sin probar aquí es una llave falsa que pasa por buena.
        "src/attest/**/*.ts": { branches: 90, functions: 90, lines: 90, statements: 90 },
        // El pago diferido: una rama sin probar aquí es un recibo firmado de más.
        "src/pockets/**/*.ts": { branches: 90, functions: 90, lines: 90, statements: 90 },
        // El índice de eventos: qué se guarda de la cadena, una sola vez, y qué consta que falta.
        "src/events/**/*.ts": { branches: 90, functions: 90, lines: 90, statements: 90 },
        // Lo mismo para los cupos, el seudónimo y el origen de la IP, la purga, las
        // peticiones repetidas en curso y lo que se escribe en los logs.
        "src/{clientIp,pseudonym,quotaStore,rateLimit,maintenance,state,logger,idempotency}.ts": {
          branches: 90,
          functions: 90,
          lines: 90,
          statements: 90,
        },
      },
    },
  },
});
