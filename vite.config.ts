import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The desktop app serves the build at app://ezpiano/ (electron/main.cjs).
const base = '/'

/** Dev server: the same isolation headers the desktop app sends (enables WASM threads). */
const isolationHeaders = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' }

export default defineConfig({
  base,
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders },
  worker: {
    format: 'es',
    // onnxruntime-web's WASM files are emitted by Vite next to the chunk that loads them (self-hosted, no CDN).
    // Basic Pitch + TensorFlow.js get a stable name so they stay out of the precache (only used for non-piano audio).
    rollupOptions: {
      output: {
        chunkFileNames: (chunk) =>
          chunk.moduleIds.some((id) => id.includes('@spotify/basic-pitch') || id.includes('@tensorflow'))
            ? 'assets/basic-pitch-[hash].js'
            : 'assets/[name]-[hash].js',
      },
    },
  },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  build: { target: 'es2022', chunkSizeWarningLimit: 2500 },
  plugins: [
    react(),
  ],
})
