import type { Express } from 'express';
import { callLlmReal, validateServiceUrl } from '../drivers.ts';
import {
  buildSampleArchiveNotice,
  sendWecomRichReal,
  WECOM_STYLE_LABELS,
} from '../wecom.ts';
import type { WecomMsgStyle } from '../../types/cloudsub.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerAuditRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

  app.post('/api/system/clear_demo', (_req, res) => {
    store.clearDemoData();
    res.json({ ok: true, msg: '已清空预置示例数据，当前已切换为纯净生产空库（配置与网盘凭据已保留）' });
  });

  app.get('/api/system/backup', (_req, res) => {
    const backup = store.exportBackup();
    res.setHeader('Content-Disposition', 'attachment; filename="cloudsub-backup.json"');
    res.json(backup);
  });

  app.post('/api/system/backup/restore', (req, res) => {
    const result = store.restoreBackup(req.body);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/llm/test', async (_req, res) => {
    const chk = validateServiceUrl(store.cfg.llm_base, { allowLan: true });
    if (!chk.ok) {
      res.status(400).json({ ok: false, model: store.cfg.llm_model, reply: `地址被安全策略拦截：${chk.reason}` });
      return;
    }
    const result = await callLlmReal({
      base: store.cfg.llm_base,
      model: store.cfg.llm_model,
      apiKey: store.secrets.llm_api_key,
      prompt: '请只回复一行中文：CloudSub 连通正常。',
    });
    store.addLog(result.ok ? 'INFO' : 'WARN', 'LLM 自检', `${store.cfg.llm_model}：${result.reply.slice(0, 120)}`);
    store.persist();
    res.status(result.ok ? 200 : 502).json({
      ok: result.ok,
      model: store.cfg.llm_model,
      base: store.cfg.llm_base,
      reply: result.reply,
    });
  });

  app.post('/api/wecom/notify', async (req, res) => {
    const mode = req.body?.mode === 'all_styles' ? 'all_styles' : 'single';
    const rawStyle = req.body?.style;
    const requestedStyle: WecomMsgStyle =
      rawStyle === 'news' || rawStyle === 'mpnews' || rawStyle === 'textcard' || rawStyle === 'text'
        ? rawStyle
        : store.cfg.wecom_style || 'news';

    const realPoster =
      store.subs.find((s) => s.poster && /^https?:\/\//.test(s.poster))?.poster ||
      store.rankings.find((r) => r.poster && /^https?:\/\//.test(r.poster))?.poster ||
      '';

    const baseSendCfg = {
      corpid: store.cfg.wecom_corpid,
      secret: store.secrets.wecom_secret,
      agentid: store.cfg.wecom_agentid,
      touser: store.cfg.wecom_touser,
      proxy: store.cfg.wecom_proxy,
    };

    if (mode === 'all_styles') {
      const styles: Array<{ key: WecomMsgStyle; short: string }> = [
        { key: 'news', short: '1/4 海报大图' },
        { key: 'mpnews', short: '2/4 详情图文' },
        { key: 'textcard', short: '3/4 极简卡片' },
        { key: 'text', short: '4/4 结构化文本' },
      ];
      const results: Array<{ style: WecomMsgStyle; ok: boolean; actualStyle: WecomMsgStyle; msg: string }> = [];
      for (let i = 0; i < styles.length; i++) {
        const s = styles[i];
        const notice = buildSampleArchiveNotice({
          embyUrl: store.cfg.emby_url,
          publicUrl: store.cfg.public_url,
          styleLabel: s.short,
          posterUrl: realPoster || undefined,
        });
        const r = await sendWecomRichReal({ ...baseSendCfg, style: s.key }, notice);
        results.push({ style: s.key, ...r });
        if (!r.ok && i === 0 && /未配置|token|无效/.test(r.msg)) {
          break;
        }
        if (i < styles.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
      }
      const okCount = results.filter((r) => r.ok).length;
      const summaryMsg =
        okCount === styles.length
          ? '已依次发送全部 4 版微信兼容排版（海报大图 / 详情图文 / 极简卡片 / 结构化文本），请在微信中对比查看'
          : okCount > 0
            ? `已发送 ${okCount}/${styles.length} 版预览：${results.filter((r) => !r.ok).map((r) => r.msg).join('；')}`
            : results[0]?.msg || '发送失败';
      store.addLog(okCount > 0 ? 'INFO' : 'WARN', '企微推送', summaryMsg);
      store.persist();
      res.status(okCount > 0 ? 200 : 400).json({ ok: okCount > 0, results, msg: summaryMsg });
      return;
    }

    const useSample = req.body?.sample !== false;
    const notice = useSample
      ? buildSampleArchiveNotice({
          embyUrl: store.cfg.emby_url,
          publicUrl: store.cfg.public_url,
          styleLabel: WECOM_STYLE_LABELS[requestedStyle].split(' ')[0],
          posterUrl: realPoster || undefined,
        })
      : {
          kind: 'test' as const,
          badge: '通知测试',
          title: String(req.body?.title || '云影订阅测试通知'),
          subtitle: String(req.body?.text || `发送时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`),
          posterUrl: realPoster || undefined,
          jumpUrl: store.cfg.public_url || store.cfg.emby_url,
          btnText: '查看面板',
          fields: [
            { label: '当前风格', value: WECOM_STYLE_LABELS[requestedStyle], icon: '🎨', highlight: true },
            { label: '发送时间', value: new Date().toLocaleString('zh-CN', { hour12: false }), icon: '🕒' },
          ],
          footer: '云影订阅 CloudSub',
        };

    const result = await sendWecomRichReal({ ...baseSendCfg, style: requestedStyle }, notice);
    store.addLog(result.ok ? 'INFO' : 'WARN', '企微推送', result.msg);
    store.persist();
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/system/diagnostics', async (_req, res) => {
    const result = await store.runSystemDiagnosticsReal();
    res.json(result);
  });

  app.get('/api/audit/state', (_req, res) => {
    res.json({ ok: true, ...store.getFunctionalAuditState() });
  });

  app.post('/api/audit/start', (req, res) => {
    const body = req.body || {};
    const result = store.startFunctionalAudit({
      mode: body.mode === 'full' ? 'full' : 'incremental',
      aiEnabled: typeof body.aiEnabled === 'boolean' ? body.aiEnabled : undefined,
      aiScope: body.aiScope === 'all_batches' ? 'all_batches' : 'suspects_only',
      profileOverride:
        body.profileOverride === 'auto' || body.profileOverride === 'small' || body.profileOverride === 'large'
          ? body.profileOverride
          : undefined,
      allowTools: typeof body.allowTools === 'boolean' ? body.allowTools : undefined,
    });
    res.status(result.ok ? 200 : 409).json(result);
  });

  app.post('/api/audit/stop', (_req, res) => {
    res.json(store.stopFunctionalAudit());
  });

  app.post('/api/audit/finding/ignore', (req, res) => {
    const findingId = String(req.body?.findingId || '').trim();
    const ignored = req.body?.ignored !== false;
    if (!findingId) {
      res.status(400).json({ ok: false, msg: '缺少 findingId' });
      return;
    }
    const result = store.ignoreFunctionalAuditFinding(findingId, ignored);
    res.status(result.ok ? 200 : 404).json(result);
  });

  app.post('/api/audit/finding/queue-rectify', async (req, res) => {
    const body = req.body || {};
    const findingId = String(body.findingId || '').trim();
    if (!findingId) {
      res.status(400).json({ ok: false, msg: '缺少 findingId' });
      return;
    }
    const result = await store.queueFunctionalAuditFindingToRectify({
      findingId,
      tmdbId: body.tmdbId !== undefined ? Number(body.tmdbId) : undefined,
      mediaType: body.mediaType === 'movie' || body.mediaType === 'tv' ? body.mediaType : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      year: typeof body.year === 'string' ? body.year : undefined,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/audit/watermarks/reset', (_req, res) => {
    const result = store.resetFunctionalAuditWatermarks();
    res.status(result.ok ? 200 : 409).json(result);
  });

  app.post('/api/audit/test-search', async (req, res) => {
    const query = typeof req.body?.query === 'string' ? req.body.query : undefined;
    const result = await store.testLlmWebSearchReal(query);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/audit/report', async (req, res) => {
    const focusKeyword = typeof req.query.focus === 'string' ? req.query.focus.trim().slice(0, 80) : '';
    const includeDiagnostics = req.query.includeDiagnostics !== '0' && req.query.includeDiagnostics !== 'false';
    const download = req.query.download === '1' || req.query.download === 'true';
    const format = req.query.format === 'json' ? 'json' : 'md';
    try {
      const report = await store.buildReadOnlySelfCheckReportReal({
        focusKeyword,
        includeDiagnostics,
      });
      if (download) {
        const ext = format === 'json' ? 'json' : 'md';
        res.setHeader(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(`${report.fileNameBase}.${ext}`)}`
        );
        if (format === 'json') {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.send(JSON.stringify(report.json, null, 2));
        } else {
          res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
          res.send(report.markdown);
        }
        return;
      }
      res.json({ ok: true, ...report });
    } catch (err) {
      res.status(500).json({ ok: false, msg: `生成只读报告失败：${(err as Error).message}` });
    }
  });

  app.post('/api/settings/ext_tokens/generate', (req, res) => {
    const readonly = Boolean(req.body?.readonly);
    const created = store.generateExtToken(readonly);
    res.json({ ok: true, ...created });
  });

  app.post('/api/settings/ext_tokens/clear', (_req, res) => {
    store.clearExtTokens();
    res.json({ ok: true, msg: '已清空全部对外 API Token' });
  });
}
