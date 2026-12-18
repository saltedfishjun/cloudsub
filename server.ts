import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { embyProxyManager } from './src/server/embyProxy.ts';
import {
  createExpressCompressionMiddleware,
  createPrecompressedStaticMiddleware,
} from './src/server/httpCompression.ts';
import { startBackgroundScheduler } from './src/server/scheduler.ts';
import { store } from './src/server/store.ts';
import { registerAuditRoutes } from './src/server/routes/audit.ts';
import { registerAuthRoutes } from './src/server/routes/auth.ts';
import { registerCloudRoutes } from './src/server/routes/cloud.ts';
import { registerEmbyRoutes } from './src/server/routes/emby.ts';
import { registerExtRoutes } from './src/server/routes/ext.ts';
import { registerInstantRoutes } from './src/server/routes/instant.ts';
import { registerLibraryRoutes } from './src/server/routes/library.ts';
import { registerMiscRoutes } from './src/server/routes/misc.ts';
import { registerPendingRoutes } from './src/server/routes/pending.ts';
import { registerRectifyRoutes } from './src/server/routes/rectify.ts';
import { registerSettingsRoutes } from './src/server/routes/settings.ts';
import { registerStagingRoutes } from './src/server/routes/staging.ts';
import { registerStandaloneRoutes } from './src/server/routes/standalone.ts';
import { registerStateRoutes } from './src/server/routes/state.ts';
import { registerStrmRoutes } from './src/server/routes/strm.ts';
import { registerSubscriptionRoutes } from './src/server/routes/subscriptions.ts';
import { registerTmdbRoutes } from './src/server/routes/tmdb.ts';
import { registerTransferRoutes } from './src/server/routes/transfer.ts';
import { registerWebPlayRoutes } from './src/server/routes/webPlay.ts';
import { registerWebPlayContextRoutes } from './src/server/routes/webPlayContext.ts';
import type { BaseRouteDeps } from './src/server/routes/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production' || process.argv.includes('--prod');
const spaPrecompressedStatic = createPrecompressedStaticMiddleware(path.resolve(__dirname, 'dist'), { maxAgeSec: 0 });

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(createExpressCompressionMiddleware());
  app.use('/api/emby/covers/upload', express.json({ limit: '10mb' }));
  app.use('/api/system/backup/restore', express.json({ limit: '16mb' }));
  app.use(express.json({ limit: '256kb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  const baseDeps: BaseRouteDeps = { store, embyProxyManager, port: PORT };

  const { webAuthMiddleware } = registerAuthRoutes(app, { db: store.db });
  app.use('/api', webAuthMiddleware);

  registerExtRoutes(app, baseDeps);
  const rankingHelpers = registerStateRoutes(app, baseDeps);
  registerTmdbRoutes(app, { ...baseDeps, ...rankingHelpers });
  registerSubscriptionRoutes(app, baseDeps);
  registerTransferRoutes(app, baseDeps);
  registerPendingRoutes(app, baseDeps);
  registerEmbyRoutes(app, baseDeps);
  registerLibraryRoutes(app, baseDeps);
  const { reconcileEmbyProxy } = registerStrmRoutes(app, baseDeps);
  registerStandaloneRoutes(app, baseDeps);
  registerWebPlayContextRoutes(app, baseDeps);
  registerWebPlayRoutes(app, baseDeps);
  registerInstantRoutes(app, baseDeps);
  registerMiscRoutes(app, baseDeps);
  registerStagingRoutes(app, baseDeps);
  registerRectifyRoutes(app, baseDeps);
  registerCloudRoutes(app, baseDeps);
  registerSettingsRoutes(app, { ...baseDeps, reconcileEmbyProxy });
  registerAuditRoutes(app, baseDeps);

  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: '请求的接口不存在' });
  });

  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const e = err as { status?: number; statusCode?: number; type?: string; message?: string };
    if (e?.type === 'entity.parse.failed' || e?.status === 400) {
      res.status(400).json({ ok: false, error: '请求体 JSON 格式不正确' });
      return;
    }
    if (e?.type === 'entity.too.large' || e?.status === 413) {
      res.status(413).json({ ok: false, error: '请求体大小超出限制' });
      return;
    }
    console.error(`[CloudSub] Unhandled error on ${req.method} ${req.originalUrl}:`, err);
    if (req.path.startsWith('/api')) {
      res.status(500).json({ ok: false, error: '服务器内部处理异常，请查看运行日志' });
      return;
    }
    res.status(500).send('Internal Server Error');
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const distAssetsDir = path.join(distDir, 'assets');
    const assetsImgDir = path.resolve(__dirname, 'src/assets/images');
    if (fs.existsSync(assetsImgDir)) {
      app.use('/src/assets/images', express.static(assetsImgDir, { maxAge: '7d' }));
    }
    if (fs.existsSync(distAssetsDir)) {
      app.use(
        '/assets',
        createPrecompressedStaticMiddleware(distAssetsDir, { maxAgeSec: 30 * 86400, immutable: true }),
        express.static(distAssetsDir, { maxAge: '30d', immutable: true })
      );
    }
    app.use(
      createPrecompressedStaticMiddleware(distDir, { maxAgeSec: 0 }),
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('*', (req, res, next) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        // Serve pre-compressed index.html if available (0 CPU)
        const origUrl = req.url;
        req.url = '/index.html';
        spaPrecompressedStatic(req, res, () => {
          req.url = origUrl;
          res.setHeader('Cache-Control', 'no-cache');
          res.sendFile(indexHtml);
        });
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
      void next;
    });
  }

  let stopScheduler: (() => void) | null = null;
  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[CloudSub] Server running on http://0.0.0.0:${PORT} (DB: ${store.db.dbPath})`);
    stopScheduler = startBackgroundScheduler();
    reconcileEmbyProxy().catch((err) => {
      console.error('[CloudSub] Emby 302 Proxy init error:', err);
    });
  });

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[CloudSub] Received ${signal}, stopping scheduler/proxy and flushing SQLite state...`);
    try {
      stopScheduler?.();
    } catch {
      // ignore scheduler stop error
    }
    const finishExit = () => {
      try {
        store.flushPersist();
      } catch (err) {
        console.error('[CloudSub] Error flushing SQLite during shutdown:', err);
      }
      try {
        store.db.close();
      } catch {
        // ignore close error
      }
      process.exit(0);
    };
    // Force exit after 4s in case keep-alive sockets hang
    const forceTimer = setTimeout(finishExit, 4000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();

    Promise.allSettled([
      embyProxyManager.stop(),
      new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      }),
    ]).finally(() => {
      clearTimeout(forceTimer);
      finishExit();
    });
  };

  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('beforeExit', () => {
    store.flushPersist();
  });
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    console.error('[CloudSub] Unhandled promise rejection:', reason);
    try {
      store.addLog('ERROR', '系统异常', `捕获未处理异步异常：${msg.slice(0, 200)}`);
    } catch {
      // ignore secondary log error
    }
  });
}

startServer().catch((err) => {
  console.error('[CloudSub] Failed to start server:', err);
  process.exit(1);
});
