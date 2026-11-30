import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const betaKey = process.env.BETA_ACCESS_KEY ?? env.BETA_ACCESS_KEY;
  const proxy = {
    '/api': {
      target: process.env.API_UPSTREAM ?? env.API_UPSTREAM ?? 'http://127.0.0.1:3001',
      changeOrigin: true,
      rewrite: (path: string) => path.replace(/^\/api(?=\/|$)/, ''),
      headers: betaKey ? { 'x-beta-key': betaKey } : undefined,
      proxyTimeout: 300_000,
    },
  };
  return {
    plugins: [react(), tailwindcss()],
    server: { proxy },
    preview: {
      allowedHosts: true,
      proxy,
    },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
  };
});
