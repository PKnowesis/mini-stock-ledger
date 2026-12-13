import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The browser calls /api/... on the Vite server, which forwards to the Fastify API.
// This avoids CORS: from the browser's point of view everything is the same origin.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:3000' },
  },
});
