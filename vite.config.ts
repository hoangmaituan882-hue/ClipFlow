import { createReadStream, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const root = dirname(fileURLToPath(import.meta.url));
const externalFontsDir = resolve(root, 'src-tauri/resources/fonts');

// 所有窗口共用一个 index.html，按窗口标签选视图（src/main.tsx），每个视图按需懒加载。
export default defineConfig({
  plugins: [
    react(),
    {
      name: 'serve-external-notes-fonts',
      configureServer(server) {
        server.middlewares.use('/fonts', (req, res, next) => {
          const name = (req.url ?? '').split('?')[0]?.replace(/^\/+/, '') ?? '';
          if (!/^[A-Za-z0-9._-]+\.woff2$/.test(name)) {
            next();
            return;
          }
          const file = resolve(externalFontsDir, name);
          if (!existsSync(file)) {
            next();
            return;
          }
          res.setHeader('Content-Type', 'font/woff2');
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          createReadStream(file).pipe(res);
        });
      },
    },
  ],
  resolve: {
    alias: {
      '@': resolve(root, 'src'),
      // 仅按需引入 BudouX 的纯解析器与简体中文模型，避免打包未使用的日/繁/泰模型与 linkedom
      'budoux-parser': resolve(root, 'node_modules/budoux/module/parser.js'),
      'budoux-zh-hans': resolve(root, 'node_modules/budoux/module/data/models/zh-hans.js'),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: false,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  build: {
    // Windows：WebView2 跟随 Edge 自动更新，目标可以很新。
    // macOS：系统自带的 WebKit 跟着系统版本走，按最低支持的 macOS 13（Safari 16）出，
    // esbuild 会顺带给 backdrop-filter 这类属性补上 -webkit- 前缀
    target: process.env.TAURI_ENV_PLATFORM === 'darwin' ? 'safari16' : 'chrome110',
    minify: 'esbuild',
    sourcemap: false,
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        // 将分散在 130+ 个 <1KB 共享文件里的 lucide-react 图标合为单一缓存块，
        // 避免窗口冷启动产生大量碎片请求；不启用 experimentalMinChunkSize 以免把
        // DialogHostImpl / MotionTuningPanel / ColorPinView 等懒加载块重新合并回入口 index chunk。
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          if (
            norm.includes('node_modules/react/') ||
            norm.includes('node_modules/react-dom/') ||
            norm.includes('node_modules/scheduler/')
          ) {
            return 'react-vendor';
          }
          if (norm.includes('node_modules/lucide-react/')) {
            return 'lucide-icons';
          }
          return undefined;
        },
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
