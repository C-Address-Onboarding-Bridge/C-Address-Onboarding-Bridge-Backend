import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The example consumes the workspace SDK and hooks straight from their TS
// sources, so it always exercises the code in this repo — no local publish
// step is needed. The dev server proxies API calls to the mock server so the
// browser never hits CORS.
const sdkSrc = fileURLToPath(new URL('../../sdk/src', import.meta.url));
const hooksSrc = fileURLToPath(new URL('../../hooks/src', import.meta.url));
const MOCK_PORT = process.env.MOCK_PORT ?? '3099';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      { find: '@c-address-bridge/sdk/testing', replacement: `${sdkSrc}/testing/index.ts` },
      { find: '@c-address-bridge/sdk', replacement: `${sdkSrc}/index.ts` },
      { find: '@c-address-bridge/react-hooks', replacement: `${hooksSrc}/index.ts` },
    ],
  },
  server: {
    port: 5173,
    proxy: {
      '/api': `http://localhost:${MOCK_PORT}`,
      '/health': `http://localhost:${MOCK_PORT}`,
    },
  },
});
