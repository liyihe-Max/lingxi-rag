import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    host: '127.0.0.1',
    strictPort: true,
    // 架构不变：前端 5173 → 本机薄代理 8400 → 92 的 RAGFlow
    proxy: {
      '/api': { target: 'http://127.0.0.1:8400', changeOrigin: true },
      '/rag': { target: 'http://127.0.0.1:8400', changeOrigin: true },
    },
  },
});
