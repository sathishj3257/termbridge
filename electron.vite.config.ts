import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { resolve } from 'node:path'

export default defineConfig({
  // @noble/hashes is ESM-only, so it is bundled into the (CommonJS) main build.
  main: { plugins: [externalizeDepsPlugin({ exclude: ['@noble/hashes'] })] },
  preload: { plugins: [externalizeDepsPlugin()] },
  // Two pages: the app (index.html) and the small timer alarm pop-up (alarm.html, its own bundle).
  renderer: {
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html'), alarm: resolve(__dirname, 'src/renderer/alarm.html') }
      }
    }
  }
})
