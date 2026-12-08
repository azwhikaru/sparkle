import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { resolve } from 'node:path'
import { copyFile, mkdir, cp } from 'node:fs/promises'
import { existsSync } from 'node:fs'

const root = import.meta.dirname
export default defineConfig({
  root: resolve(root, 'src/android'),
  base: './',
  define: {
    __SPARKLE_SYSTEM_CORE_PATH__: JSON.stringify(''),
    __SPARKLE_SYSTEM_SERVICE_PATH__: JSON.stringify(''),
    'process.platform': JSON.stringify('android')
  },
  resolve: {
    alias: [
      { find: '@renderer', replacement: resolve(root, 'src/renderer/src') },
      { find: 'node:crypto', replacement: resolve(root, 'src/android/adapters/crypto.ts') },
      { find: 'node:net', replacement: resolve(root, 'src/android/adapters/net.ts') },
      { find: /^os$/, replacement: resolve(root, 'src/android/adapters/os.ts') }
    ]
  },
  plugins: [
    {
      name: 'android-renderer-style-sources',
      enforce: 'pre',
      transform(source, id) {
        const normalized = id.replaceAll('\\', '/')
        if (
          !normalized.endsWith('/src/renderer/src/assets/main.css') &&
          !normalized.endsWith('/src/renderer/src/assets/floating.css')
        )
          return
        return `${source}\n@source "../";\n@source "../../../android";\n`
      }
    },
    react(),
    tailwindcss(),
    {
      name: 'android-core-data',
      async closeBundle() {
        const target = resolve(root, 'out/android/core-data')
        await mkdir(target, { recursive: true })
        for (const name of [
          'country.mmdb',
          'geoip.dat',
          'geosite.dat',
          'geoip.metadb',
          'ASN.mmdb'
        ]) {
          const source = resolve(root, 'extra/files', name)
          if (existsSync(source)) await copyFile(source, resolve(target, name))
        }
        const licenses = resolve(root, 'out/android/licenses')
        await mkdir(licenses, { recursive: true })
        await copyFile(resolve(root, 'LICENSE'), resolve(licenses, 'GPL-3.0.txt'))
        await copyFile(
          resolve(root, 'android/THIRD_PARTY_NOTICES.md'),
          resolve(licenses, 'THIRD_PARTY_NOTICES.txt')
        )
        await copyFile(resolve(root, '.android-tools/substore/LICENSE'), resolve(licenses, 'Sub-Store-AGPL-3.0.txt'))
        await mkdir(resolve(root, 'out/android/substore'), { recursive: true })
        await copyFile(resolve(root, '.android-tools/substore/sub-store.min.js'), resolve(root, 'out/android/substore/backend.js'))
        await cp(resolve(root, 'extra/files/sub-store-frontend'), resolve(root, 'out/android/substore/frontend'), {
          recursive: true, filter: (path) => !/\.(gz|br)$/.test(path)
        })
      }
    }
  ],
  build: {
    outDir: resolve(root, 'out/android'), emptyOutDir: true,
    rollupOptions: { input: { main: resolve(root, 'src/android/index.html'), substore: resolve(root, 'src/android/substore-host.html') } }
  }
})
