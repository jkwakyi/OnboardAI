import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [react()],
  // One .env at the repository root configures both backend and frontend.
  // Vite only exposes VITE_-prefixed variables to client code.
  envDir: '..',
  server: {
    port: 5173,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    // Used only when tests run with --coverage, which CI does on every run.
    // The provider is installed by CI (see .github/workflows/ci.yml); to run
    // it locally, install @vitest/coverage-v8 at the same version as vitest.
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary', 'html'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/test/**', 'src/**/*.d.ts', 'src/main.tsx'],
    },
  },
})
