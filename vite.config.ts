import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import {defineConfig} from 'vite';

function walkDirFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkDirFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.join(distDir, 'assets');
          if (fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
      // Pre-compress static JS/CSS/HTML/SVG assets once at build time (.br Q11 + .gz L9)
      // so runtime serving uses 0 CPU on both LAN and WAN.
      {
        name: 'precompress-dist-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) return;
          const distDir = path.resolve(__dirname, 'dist');
          const files = walkDirFiles(distDir);
          const compressibleRe = /\.(?:js|mjs|css|html|svg|json)$/i;
          for (const file of files) {
            if (!compressibleRe.test(file)) continue;
            const raw = fs.readFileSync(file);
            if (raw.length < 1024) continue;

            const brBuf = zlib.brotliCompressSync(raw, {
              params: {
                [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
                [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
              },
            });
            if (brBuf.length < raw.length) {
              fs.writeFileSync(`${file}.br`, brBuf);
            }

            const gzBuf = zlib.gzipSync(raw, {level: 9});
            if (gzBuf.length < raw.length) {
              fs.writeFileSync(`${file}.gz`, gzBuf);
            }
          }
        },
      },
    ],
    build: {
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('/hls.js/') || id.includes('\\hls.js\\')) return 'vendor-hls';
            if (id.includes('/qrcode/') || id.includes('\\qrcode\\')) return 'vendor-qrcode';
            if (id.includes('/lucide-react/') || id.includes('\\lucide-react\\')) return 'vendor-icons';
            if (
              id.includes('/motion/') ||
              id.includes('\\motion\\') ||
              id.includes('/framer-motion/') ||
              id.includes('\\framer-motion\\')
            ) {
              return 'vendor-motion';
            }
            if (
              id.includes('/react/') ||
              id.includes('\\react\\') ||
              id.includes('/react-dom/') ||
              id.includes('\\react-dom\\') ||
              id.includes('/scheduler/') ||
              id.includes('\\scheduler\\')
            ) {
              return 'vendor-react';
            }
            return undefined;
          },
        },
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
