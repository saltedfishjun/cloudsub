import type { Express } from 'express';
import { clean115EmptyDirsReal, runWith115Priority } from '../drivers.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerStagingRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

  app.get('/api/staging/archive_log', (_req, res) => {
    res.json({ items: store.archiveLedger });
  });

  app.post('/api/staging/archive', async (req, res) => {
    const dry = Boolean(req.body?.dry);
    const result = await runWith115Priority('high', () => store.archiveStaging115(dry));
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/staging/clean_empty', async (_req, res) => {
    const parts: string[] = [];
    let removedTotal = 0;
    let ok = true;

    await runWith115Priority('high', async () => {
      if (store.secrets.cookie115.trim()) {
        const cleaned = await clean115EmptyDirsReal(store.secrets.cookie115, store.cfg.cdir_cid || '0');
        parts.push(cleaned.msg);
        removedTotal += cleaned.removed;
        if (!cleaned.ok) ok = false;

        const expiredClean = await store.clean115ExpiredStagingNow();
        parts.push(expiredClean.msg);
        removedTotal += expiredClean.removed;
        if (!expiredClean.ok) ok = false;
      }
      if (store.secrets.ali_refresh_token.trim()) {
        const aliClean = await store.cleanAliTempNow();
        parts.push(aliClean.msg);
        removedTotal += aliClean.removed;
        if (!aliClean.ok) ok = false;
      }
    });
    if (parts.length === 0) {
      parts.push('未登录 115 或阿里云盘，请先在「网盘与分类路径」扫码登录后执行清理');
    }

    const msg = parts.join('；');
    store.addLog(ok ? 'INFO' : 'WARN', '空目录与暂存清理', msg);
    store.persist();
    res.json({ ok, removed: removedTotal, msg });
  });

  app.post('/api/staging/merge_dupes', async (_req, res) => {
    const result = await runWith115Priority('high', () => store.merge115DuplicateFolders());
    res.status(result.ok ? 200 : 400).json(result);
  });
}
