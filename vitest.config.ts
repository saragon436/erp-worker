import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['src/**/*.test.ts'] } },
      // Requiere PostgreSQL con el esquema de erp-api (migraciones aplicadas) y Valkey.
      { test: { name: 'integration', include: ['test/**/*.int.test.ts'], fileParallelism: false, testTimeout: 20_000 } },
    ],
  },
});
