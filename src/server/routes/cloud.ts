import type { Express } from 'express';
import {
  listP115Devices,
  poll115QrStatus,
  pollAliQrStatus,
  start115Qr,
  startAliQr,
} from '../cloudAuth.ts';
import {
  list115DirsReal,
  listAliDirsReal,
  refreshAliTokenReal,
  resetAliRateLimitState,
  runWith115Priority,
} from '../drivers.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerCloudRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

  app.get('/api/115/dirs', async (req, res) => {
    const cid = String(req.query.cid || '0');
    if (store.secrets.cookie115.trim()) {
      const live = await runWith115Priority('high', () =>
        list115DirsReal(store.secrets.cookie115, cid)
      );
      if (live.ok) {
        res.json({ ok: true, cid, dirs: live.dirs, live: true });
        return;
      }
      res.status(502).json({ ok: false, cid, dirs: [], live: true, msg: live.error });
      return;
    }
    res.json({ ok: true, cid, dirs: store.dirs115Map[cid] || [], live: false });
  });

  app.get('/api/ali/dirs', async (req, res) => {
    const parent = String(req.query.parent || 'root');
    if (store.secrets.ali_refresh_token.trim()) {
      const live = await listAliDirsReal(store.secrets.ali_refresh_token, parent, (newRt) => {
        store.secrets.ali_refresh_token = newRt;
        store.persist();
      });
      if (live.ok) {
        res.json({ ok: true, parent, dirs: live.dirs, live: true });
        return;
      }
      res.status(502).json({ ok: false, parent, dirs: [], live: true, msg: live.error });
      return;
    }
    res.json({ ok: true, parent, dirs: store.dirsAliMap[parent] || [], live: false });
  });

  app.get('/api/cloud/115/devices', (_req, res) => {
    res.json({ ok: true, devices: listP115Devices() });
  });

  app.get('/api/cloud/115/qrcode', async (req, res) => {
    const appName = String(req.query.app || 'alipaymini').trim();
    const result = await start115Qr(appName);
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    store.addLog('INFO', '115 扫码', `已生成 115 扫码登录二维码（设备端：${result.app_label || result.app}）`);
    res.json(result);
  });

  app.get('/api/cloud/115/qrcode/status', async (req, res) => {
    const uid = String(req.query.uid || '').trim();
    const time = String(req.query.time || '').trim();
    const sign = String(req.query.sign || '').trim();
    const appName = String(req.query.app || 'alipaymini').trim();

    const result = await poll115QrStatus({
      uid,
      time,
      sign,
      app: appName,
      onCookieSaved: (cookie, savedApp) => {
        const masked = store.set115Cookie(cookie, savedApp);
        store.addLog('INFO', '115 登录', `115（${savedApp}）扫码登录成功，凭据已持久化至本地 SQLite（UID ${masked}）`);
        store.persist();
        return masked;
      },
    });
    res.json(result);
  });

  app.post('/api/cloud/115/cookie', (req, res) => {
    const cookie = String(req.body?.cookie || '').trim();
    if (!cookie) {
      res.status(400).json({ ok: false, msg: 'Cookie 不能为空' });
      return;
    }
    const masked = store.set115Cookie(cookie, 'manual');
    store.addLog('INFO', '115 登录', `115 Cookie 已持久化至本地 SQLite（UID ${masked}，界面永不回显明文）`);
    store.persist();
    res.json({ ok: true, msg: '115 Cookie 已保存', uid_masked: masked });
  });

  app.post('/api/cloud/115/logout', (_req, res) => {
    store.secrets.cookie115 = '';
    store.cfg.p115_login_app = '';
    store.cfg.p115_uid_masked = '';
    store.cfg.checkin_115_last_date = '';
    store.cfg.checkin_115_last_msg = '';
    store.addLog('INFO', '115 退出', '已清除服务端保存的 115 网盘登录凭据');
    store.persist();
    res.json({ ok: true, msg: '已清除 115 登录凭据' });
  });

  app.post('/api/cloud/115/checkin', async (_req, res) => {
    const result = await store.checkin115Now();
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/cloud/ali/qrcode', async (_req, res) => {
    const result = await startAliQr();
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    store.addLog('INFO', '阿里云盘扫码', '已生成阿里云盘扫码登录二维码');
    res.json(result);
  });

  app.get('/api/cloud/ali/qrcode/status', async (req, res) => {
    const t = String(req.query.t || '').trim();
    const ck = String(req.query.ck || '').trim();
    const result = await pollAliQrStatus({
      t,
      ck,
      onTokenSaved: (refreshToken) => {
        store.secrets.ali_refresh_token = refreshToken;
        store.cfg.ali_auth_circuit_open = false;
        resetAliRateLimitState();
        store.addLog('INFO', '阿里云盘登录', '阿里云盘扫码登录成功，refresh_token 已持久化至本地 SQLite 并解除熔断');
        store.persist();
      },
    });
    res.json(result);
  });

  app.post('/api/cloud/ali/login', async (req, res) => {
    const rt = String(req.body?.refresh_token || '').trim();
    if (!rt) {
      res.status(400).json({ ok: false, msg: 'refresh_token 不能为空' });
      return;
    }
    store.secrets.ali_refresh_token = rt;
    resetAliRateLimitState();
    const check = await refreshAliTokenReal(rt, (newRt) => {
      store.secrets.ali_refresh_token = newRt;
    });
    store.cfg.ali_auth_circuit_open = Boolean(!check.ok && check.fatalAuth);
    store.addLog(check.ok ? 'INFO' : 'WARN', '阿里云盘登录', check.msg);
    store.persist();
    res.json({ ok: true, msg: check.ok ? check.msg : `已保存，但实时校验返回：${check.msg}` });
  });

  app.post('/api/cloud/ali/logout', (_req, res) => {
    store.secrets.ali_refresh_token = '';
    store.cfg.ali_auth_circuit_open = false;
    resetAliRateLimitState();
    store.addLog('INFO', '阿里云盘退出', '已清除服务端保存的阿里云盘 refresh_token');
    store.persist();
    res.json({ ok: true, msg: '已清除阿里云盘登录凭据' });
  });

  app.post('/api/cloud/ali/retry', async (_req, res) => {
    if (!store.secrets.ali_refresh_token.trim()) {
      res.status(400).json({ ok: false, msg: '尚未保存阿里云盘 refresh_token' });
      return;
    }
    resetAliRateLimitState();
    const check = await refreshAliTokenReal(store.secrets.ali_refresh_token, (newRt) => {
      store.secrets.ali_refresh_token = newRt;
    });
    store.cfg.ali_auth_circuit_open = Boolean(!check.ok && check.fatalAuth);
    store.addLog(check.ok ? 'INFO' : 'WARN', '阿里云盘重连', check.msg);
    store.persist();
    res.json({ ok: check.ok, msg: check.msg });
  });

  // 115 Cloud Download (Offline / Magnet) task tracking endpoints
  app.get('/api/offline/tasks', (_req, res) => {
    const items = store.offlineTasks.slice();
    const summary = {
      total: items.length,
      active: items.filter((t) => t.status === 'submitted' || t.status === 'downloading').length,
      completed: items.filter((t) => t.status === 'completed').length,
      archived: items.filter((t) => t.status === 'archived').length,
      failed: items.filter((t) => t.status === 'failed').length,
      dead_magnet_count: store.getDeadMagnetHashSet().size,
    };
    res.json({ ok: true, items, summary });
  });

  app.post('/api/offline/sync', async (req, res) => {
    const triggerArchive = req.body?.triggerArchive !== false;
    const result = await runWith115Priority('high', () =>
      store.pollOfflineTasksReal({ triggerArchive })
    );
    res.status(result.ok ? 200 : 502).json(result);
  });

  app.post('/api/offline/delete', (req, res) => {
    const id = Number(req.body?.id || 0) || undefined;
    const clearFinished = Boolean(req.body?.clearFinished);
    const result = store.deleteOfflineTask({ id, clearFinished });
    res.json(result);
  });

  app.post('/api/offline/retry', async (req, res) => {
    const id = Number(req.body?.id || 0);
    if (!id) {
      res.status(400).json({ ok: false, msg: '缺少云下载任务 ID' });
      return;
    }
    const result = await runWith115Priority('high', () => store.retryOfflineTaskReal(id));
    res.status(result.ok ? 200 : 502).json(result);
  });
}
