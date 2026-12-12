import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';

const appPackage = JSON.parse(readFileSync('package.json', 'utf8')) as { version?: string };
const appVersion = appPackage.version ?? '2.0.0';

const MIME_TYPES: Record<string, string> = {
  '.cube': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
  '.icns': 'application/octet-stream',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wav': 'audio/wav',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function serveBundledAssetsDev(): Plugin {
  return {
    name: 'zrjd2-serve-assets-dev',
    apply: 'serve',
    configureServer(server) {
      const assetsRoot = resolve(process.cwd(), 'assets');
      server.middlewares.use((req, res, next) => {
        const pathname = decodeURIComponent((req.url ?? '').split('?')[0]);
        if (!pathname.startsWith('/assets/')) {
          next();
          return;
        }
        const rel = pathname.slice('/assets/'.length);
        const target = resolve(assetsRoot, rel);
        if (!target.startsWith(assetsRoot + sep) || !existsSync(target) || !statSync(target).isFile()) {
          next();
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', MIME_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream');
        res.end(readFileSync(target));
      });
    },
  };
}

export default defineConfig({
  base: './',
  publicDir: 'public',
  plugins: [react(), serveBundledAssetsDev()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src'),
    },
  },
  server: {
    port: 5199,
    strictPort: true,
    watch: {
      ignored: ['**/release/**', '**/dist-electron/**', '**/dist-cli/**', '**/test-fixtures/**'],
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2500,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/, priority: 10, includeDependenciesRecursively: false },
          ],
        },
      },
    },
  },
});
