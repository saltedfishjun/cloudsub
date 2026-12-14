import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarCheck,
  CheckCircle2,
  LogOut,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  X,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import type {
  P115DeviceOption,
  Qr115InitResponse,
  Qr115StatusResponse,
  QrAliInitResponse,
  QrAliStatusResponse,
  SafeConfig,
} from '../types/cloudsub';

interface CloudQrLoginPanelProps {
  cfg: SafeConfig;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

const FALLBACK_115_DEVICES: P115DeviceOption[] = [
  { id: 'alipaymini', label: '支付宝小程序', group: '常用 / 小程序', hint: '独立小程序设备位，不挤占手机或电脑端登录', recommended: true },
  { id: 'wechatmini', label: '微信小程序', group: '常用 / 小程序', hint: '独立小程序设备位，适合长期后台挂载', recommended: true },
  { id: 'qandroid', label: '115 管理（安卓端）', group: '常用 / 小程序', hint: '115 组织/管理端通道，与日常主客户端隔离' },
  { id: 'web', label: '网页端 (Web)', group: '桌面 / 网页', hint: '浏览器网页版会话，与手机端互不冲突' },
  { id: 'windows', label: 'Windows 桌面端', group: '桌面 / 网页', hint: '115 电脑客户端 (Windows)' },
  { id: 'mac', label: 'macOS 桌面端', group: '桌面 / 网页', hint: '115 电脑客户端 (Mac)' },
  { id: 'linux', label: 'Linux 桌面端', group: '桌面 / 网页', hint: '115 桌面客户端 (Linux)' },
  { id: 'tv', label: '电视端 (Android TV)', group: '移动 / 平板 / 电视', hint: '115 电视大屏端通道，独立设备位，不挤手机与网页', recommended: true },
  { id: 'ipad', label: 'iPad 平板端', group: '移动 / 平板 / 电视', hint: 'iPad 客户端会话，不挤占 iPhone 手机端' },
  { id: 'android', label: '安卓手机端 (Android)', group: '移动 / 平板 / 电视', hint: '115 手机安卓客户端（若日常用安卓手机可能互踢）' },
  { id: 'ios', label: '苹果手机端 (iOS)', group: '移动 / 平板 / 电视', hint: '115 iPhone 客户端（若日常用 iPhone 可能互踢）' },
  { id: 'harmony', label: '鸿蒙手机端 (HarmonyOS)', group: '移动 / 平板 / 电视', hint: '115 鸿蒙客户端会话' },
];

const DEVICE_GROUPS: Array<P115DeviceOption['group']> = [
  '常用 / 小程序',
  '桌面 / 网页',
  '移动 / 平板 / 电视',
];

export function CloudQrLoginPanel({ cfg, onRefresh, onToast }: CloudQrLoginPanelProps) {
  const [devices, setDevices] = useState<P115DeviceOption[]>(FALLBACK_115_DEVICES);
  const [selectedApp, setSelectedApp] = useState<string>('alipaymini');
  const [customApp, setCustomApp] = useState<string>('');

  // 115 QR & Check-in state
  const [qr115Loading, setQr115Loading] = useState(false);
  const [qr115, setQr115] = useState<Qr115InitResponse | null>(null);
  const [qr115Msg, setQr115Msg] = useState<string>('');
  const [qr115Phase, setQr115Phase] = useState<'idle' | 'waiting' | 'scanned' | 'success' | 'expired'>('idle');
  const [checkingIn115, setCheckingIn115] = useState(false);
  const timer115Ref = useRef<number | null>(null);

  // Aliyun QR state
  const [qrAliLoading, setQrAliLoading] = useState(false);
  const [qrAli, setQrAli] = useState<QrAliInitResponse | null>(null);
  const [qrAliMsg, setQrAliMsg] = useState<string>('');
  const [qrAliPhase, setQrAliPhase] = useState<'idle' | 'waiting' | 'scanned' | 'success' | 'expired'>('idle');
  const timerAliRef = useRef<number | null>(null);

  // Manual write-only fallback inputs
  const [cookie115, setCookie115] = useState('');
  const [aliToken, setAliToken] = useState('');

  useEffect(() => {
    apiRequest<{ devices: P115DeviceOption[] }>('/api/cloud/115/devices')
      .then((res) => {
        if (Array.isArray(res.devices) && res.devices.length > 0) {
          setDevices(res.devices);
        }
      })
      .catch(() => {});
  }, []);

  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timer115Ref.current) window.clearInterval(timer115Ref.current);
      if (timerAliRef.current) window.clearInterval(timerAliRef.current);
    };
  }, []);

  const stop115Poll = () => {
    if (timer115Ref.current) {
      window.clearInterval(timer115Ref.current);
      timer115Ref.current = null;
    }
  };

  const stopAliPoll = () => {
    if (timerAliRef.current) {
      window.clearInterval(timerAliRef.current);
      timerAliRef.current = null;
    }
  };

  const effective115App = selectedApp === '__custom__' ? customApp.trim().toLowerCase() : selectedApp;

  const selectedDeviceInfo = useMemo(
    () => devices.find((d) => d.id === selectedApp) || null,
    [devices, selectedApp]
  );

  const loginAppLabel = useMemo(() => {
    if (!cfg.p115_login_app) return '';
    if (cfg.p115_login_app === 'manual') return '手动 Cookie';
    return devices.find((d) => d.id === cfg.p115_login_app)?.label || cfg.p115_login_app;
  }, [cfg.p115_login_app, devices]);

  const handleStart115Qr = async () => {
    if (!effective115App) {
      onToast('请先输入有效的 115 客户端标识（如 alipaymini、tv、qios）', 'error');
      return;
    }
    stop115Poll();
    setQr115Loading(true);
    setQr115(null);
    setQr115Phase('idle');
    setQr115Msg('正在请求 115 二维码…');

    try {
      const init = await apiRequest<Qr115InitResponse>(
        `/api/cloud/115/qrcode?app=${encodeURIComponent(effective115App)}`
      );
      if (!init.ok || !init.uid || !init.qr_data_url) {
        setQr115Phase('expired');
        setQr115Msg(init.error || '生成二维码失败');
        return;
      }

      setQr115(init);
      setQr115Phase('waiting');
      setQr115Msg(`请使用 115 App 扫码（目标设备：${init.app_label || init.app}）`);

      let ticks = 0;
      let pollInFlight = false;
      timer115Ref.current = window.setInterval(async () => {
        if (!mountedRef.current) {
          stop115Poll();
          return;
        }
        if (pollInFlight) return;
        ticks += 1;
        if (ticks > 75) {
          stop115Poll();
          setQr115Phase('expired');
          setQr115Msg('二维码已超时，请点击重新生成');
          return;
        }
        pollInFlight = true;
        try {
          const qs = new URLSearchParams({
            uid: String(init.uid || ''),
            time: String(init.time || ''),
            sign: String(init.sign || ''),
            app: String(init.app || effective115App),
          });
          const st = await apiRequest<Qr115StatusResponse>(`/api/cloud/115/qrcode/status?${qs.toString()}`);
          if (!mountedRef.current) return;
          if (st.status === 1) {
            setQr115Phase('scanned');
            setQr115Msg(st.msg || '已扫码，请在手机上点击确认…');
          } else if (st.status === 2) {
            stop115Poll();
            setQr115Phase('success');
            setQr115(null);
            setQr115Msg(st.msg || '115 扫码登录成功，凭据已保存');
            onToast(st.msg || '115 扫码登录成功');
            await onRefresh();
          } else if (st.status === -1 || st.status === -2) {
            stop115Poll();
            setQr115Phase('expired');
            setQr115Msg(st.msg || '二维码已失效或已取消');
          }
        } catch {
          // Transient polling hiccup: keep waiting until timeout
        } finally {
          pollInFlight = false;
        }
      }, 2000);
    } catch (err) {
      setQr115Phase('expired');
      setQr115Msg((err as Error).message);
      onToast((err as Error).message, 'error');
    } finally {
      setQr115Loading(false);
    }
  };

  const handleCancel115Qr = () => {
    stop115Poll();
    setQr115(null);
    setQr115Phase('idle');
    setQr115Msg('');
  };

  const handleStartAliQr = async () => {
    stopAliPoll();
    setQrAliLoading(true);
    setQrAli(null);
    setQrAliPhase('idle');
    setQrAliMsg('正在请求阿里云盘二维码…');

    try {
      const init = await apiRequest<QrAliInitResponse>('/api/cloud/ali/qrcode');
      if (!init.ok || !init.t || !init.ck || !init.qr_data_url) {
        setQrAliPhase('expired');
        setQrAliMsg(init.error || '生成阿里云盘二维码失败');
        return;
      }

      setQrAli(init);
      setQrAliPhase('waiting');
      setQrAliMsg('请使用阿里云盘 App 扫码登录');

      let ticks = 0;
      let pollInFlight = false;
      timerAliRef.current = window.setInterval(async () => {
        if (!mountedRef.current) {
          stopAliPoll();
          return;
        }
        if (pollInFlight) return;
        ticks += 1;
        if (ticks > 90) {
          stopAliPoll();
          setQrAliPhase('expired');
          setQrAliMsg('二维码已超时，请点击重新生成');
          return;
        }
        pollInFlight = true;
        try {
          const qs = new URLSearchParams({ t: String(init.t || ''), ck: String(init.ck || '') });
          const st = await apiRequest<QrAliStatusResponse>(`/api/cloud/ali/qrcode/status?${qs.toString()}`);
          if (!mountedRef.current) return;
          if (st.status === 'SCANED') {
            setQrAliPhase('scanned');
            setQrAliMsg(st.msg || '已扫码，请在阿里云盘 App 上确认…');
          } else if (st.status === 'CONFIRMED') {
            stopAliPoll();
            setQrAli(null);
            if (st.ok) {
              setQrAliPhase('success');
              setQrAliMsg(st.msg || '阿里云盘扫码登录成功');
              onToast(st.msg || '阿里云盘扫码登录成功');
              await onRefresh();
            } else {
              setQrAliPhase('expired');
              setQrAliMsg(st.msg || '已确认但未获取到令牌');
              onToast(st.msg || '阿里云盘登录未完成', 'error');
            }
          } else if (st.status === 'EXPIRED' || st.status === 'CANCELED') {
            stopAliPoll();
            setQrAliPhase('expired');
            setQrAliMsg(st.msg || '二维码已失效或已取消');
          }
        } catch {
          // Keep polling on transient network blip
        } finally {
          pollInFlight = false;
        }
      }, 2000);
    } catch (err) {
      setQrAliPhase('expired');
      setQrAliMsg((err as Error).message);
      onToast((err as Error).message, 'error');
    } finally {
      setQrAliLoading(false);
    }
  };

  const handleCancelAliQr = () => {
    stopAliPoll();
    setQrAli(null);
    setQrAliPhase('idle');
    setQrAliMsg('');
  };

  const handleSave115Cookie = async () => {
    if (!cookie115.trim()) return onToast('请先输入 115 Cookie', 'error');
    try {
      await apiRequest('/api/cloud/115/cookie', {
        method: 'POST',
        body: JSON.stringify({ cookie: cookie115.trim() }),
      });
      setCookie115('');
      stop115Poll();
      setQr115(null);
      setQr115Phase('success');
      setQr115Msg('115 Cookie 已手动写入服务端');
      onToast('115 Cookie 已安全写入服务端');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const handleLogout115 = async () => {
    try {
      await apiRequest('/api/cloud/115/logout', { method: 'POST', body: '{}' });
      setQr115Phase('idle');
      setQr115Msg('');
      onToast('已清除 115 登录凭据');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const handleCheckin115 = async () => {
    setCheckingIn115(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/cloud/115/checkin', {
        method: 'POST',
        body: '{}',
      });
      onToast(res.msg || '115 签到成功');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
      await onRefresh();
    } finally {
      setCheckingIn115(false);
    }
  };

  const handleSaveAliLogin = async () => {
    if (!aliToken.trim()) return onToast('请先输入阿里云盘 refresh_token', 'error');
    try {
      await apiRequest('/api/cloud/ali/login', {
        method: 'POST',
        body: JSON.stringify({ refresh_token: aliToken.trim() }),
      });
      setAliToken('');
      stopAliPoll();
      setQrAli(null);
      setQrAliPhase('success');
      setQrAliMsg('阿里云盘 refresh_token 已手动写入');
      onToast('阿里云盘凭据已更新并解除熔断');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const handleLogoutAli = async () => {
    try {
      await apiRequest('/api/cloud/ali/logout', { method: 'POST', body: '{}' });
      setQrAliPhase('idle');
      setQrAliMsg('');
      onToast('已清除阿里云盘登录凭据');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            115 与阿里云盘扫码登录（服务端只写隔离，永不回显明文凭据）
          </h3>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            115 支持按设备端手动选择登录通道，推荐选用小程序或电视端，避免与日常手机客户端互踢。
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
          本地生成二维码 · 凭据仅存服务端
        </span>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        {/* 115 QR & Credential Panel */}
        <div className="min-w-0 flex flex-col justify-between space-y-4 rounded-xl border border-slate-200 p-3.5 sm:p-4 dark:border-slate-800">
          <div className="space-y-3.5">
            <div className="flex flex-wrap items-start justify-between gap-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                  <Smartphone className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                  115 网盘扫码登录
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs">
                  <span
                    className={
                      cfg.has_115cookie
                        ? 'font-medium text-emerald-600 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }
                  >
                    {cfg.has_115cookie ? '已登录' : '未登录'}
                  </span>
                  {cfg.has_115cookie && cfg.p115_uid_masked && (
                    <>
                      <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                        UID {cfg.p115_uid_masked}
                      </span>
                    </>
                  )}
                  {cfg.has_115cookie && loginAppLabel && (
                    <>
                      <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
                      <span className="text-slate-500 dark:text-slate-400">{loginAppLabel}</span>
                    </>
                  )}
                </div>
              </div>

              {cfg.has_115cookie && (
                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={checkingIn115}
                    onClick={handleCheckin115}
                    className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1.5 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-100 disabled:opacity-50 whitespace-nowrap dark:border-sky-800/70 dark:bg-sky-950/60 dark:text-sky-300 dark:hover:bg-sky-900/60"
                  >
                    {checkingIn115 ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <CalendarCheck className="h-3.5 w-3.5" />
                    )}
                    {checkingIn115 ? '签到中…' : '立即签到'}
                  </button>
                  <button
                    type="button"
                    onClick={handleLogout115}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-rose-600 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-rose-400"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    清除凭据
                  </button>
                </div>
              )}
            </div>

            {cfg.has_115cookie && (cfg.checkin_115_last_msg || cfg.p115_login_app === 'web') && (
              <div className="rounded-lg border border-slate-200/80 bg-slate-50/70 px-3 py-2 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-400">
                {cfg.checkin_115_last_msg ? (
                  <div>
                    签到状态：
                    <span className="font-medium text-slate-800 dark:text-slate-200">
                      {cfg.checkin_115_last_msg}
                    </span>
                    {cfg.checkin_115_last_date && (
                      <span className="ml-1.5 font-mono text-[11px] text-slate-400">
                        ({cfg.checkin_115_last_date})
                      </span>
                    )}
                  </div>
                ) : null}
                {cfg.p115_login_app === 'web' && (
                  <div className="mt-0.5 text-[11px] text-amber-600 dark:text-amber-400">
                    提示：115 积分签到接口不支持纯网页端（web）Cookie，建议切换为支付宝小程序、电视端或移动端扫码。
                  </div>
                )}
              </div>
            )}

            {/* 115 Device Selector */}
            <div className="space-y-2">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  选择 115 登录设备端（共支持 {devices.length} 种预设及自定义端）
                </span>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <select
                    value={selectedApp}
                    onChange={(e) => {
                      setSelectedApp(e.target.value);
                      if (qr115) handleCancel115Qr();
                    }}
                    className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  >
                    {DEVICE_GROUPS.map((group) => (
                      <optgroup key={group} label={group}>
                        {devices
                          .filter((d) => d.group === group)
                          .map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.label} ({d.id}){d.recommended ? ' ★推荐' : ''}
                            </option>
                          ))}
                      </optgroup>
                    ))}
                    <optgroup label="高级">
                      <option value="__custom__">手动输入自定义客户端标识…</option>
                    </optgroup>
                  </select>

                  <button
                    type="button"
                    disabled={qr115Loading}
                    onClick={handleStart115Qr}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 dark:bg-sky-600 dark:hover:bg-sky-500"
                  >
                    {qr115Loading ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <QrCode className="h-3.5 w-3.5" />
                    )}
                    {qr115 ? '刷新二维码' : '生成二维码'}
                  </button>
                </div>
              </label>

              {selectedApp === '__custom__' ? (
                <input
                  value={customApp}
                  onChange={(e) => setCustomApp(e.target.value)}
                  placeholder="输入 115 客户端标识，如 apple_tv / qios / tv"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              ) : (
                selectedDeviceInfo && (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {selectedDeviceInfo.hint}
                  </p>
                )
              )}
            </div>

            {/* 115 QR Box */}
            {(qr115?.qr_data_url || qr115Msg) && (
              <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-4 dark:border-slate-800 dark:bg-slate-950/60">
                <div className="flex flex-col items-center gap-3 text-center">
                  {qr115?.qr_data_url && (
                    <div className="rounded-lg border border-slate-200 bg-white p-2.5 shadow-xs">
                      <img
                        src={qr115.qr_data_url}
                        alt={`115 ${qr115.app_label || qr115.app} 登录二维码`}
                        className="h-44 w-44 object-contain"
                      />
                    </div>
                  )}

                  <div className="space-y-1">
                    <div
                      className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                        qr115Phase === 'success'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : qr115Phase === 'scanned'
                            ? 'text-sky-600 dark:text-sky-400'
                            : qr115Phase === 'expired'
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      {qr115Phase === 'success' && <CheckCircle2 className="h-3.5 w-3.5" />}
                      <span>{qr115Msg}</span>
                    </div>
                    {qr115?.app && (
                      <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        登录通道：{qr115.app_label} ({qr115.app})
                      </div>
                    )}
                  </div>

                  {qr115?.qr_data_url && (
                    <button
                      type="button"
                      onClick={handleCancel115Qr}
                      className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs text-slate-500 transition-colors hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                    >
                      <X className="h-3 w-3" />
                      取消扫码
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Manual 115 Cookie Fallback */}
          <div className="border-t border-slate-200 pt-3 dark:border-slate-800">
            <div className="mb-1.5 text-xs font-medium text-slate-600 dark:text-slate-400">
              或手动粘贴 115 Cookie（备选）
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={cookie115}
                onChange={(e) => setCookie115(e.target.value)}
                placeholder="UID=...; CID=...; SEID=..."
                className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
              <button
                type="button"
                onClick={handleSave115Cookie}
                className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                写入
              </button>
            </div>
          </div>
        </div>

        {/* Aliyunpan QR & Credential Panel */}
        <div className="min-w-0 flex flex-col justify-between space-y-4 rounded-xl border border-slate-200 p-3.5 sm:p-4 dark:border-slate-800">
          <div className="space-y-3.5">
            <div className="flex flex-wrap items-start justify-between gap-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                  <QrCode className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                  阿里云盘扫码登录
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs">
                  <span
                    className={
                      cfg.ali_auth_circuit_open
                        ? 'font-medium text-rose-600 dark:text-rose-400'
                        : cfg.has_ali
                          ? 'font-medium text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                    }
                  >
                    {cfg.ali_auth_circuit_open ? '鉴权熔断（请重新扫码）' : cfg.has_ali ? '已登录' : '未登录'}
                  </span>
                  <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
                  <span className="text-slate-500 dark:text-slate-400">
                    用于阿里云盘资源接力与秒传至 115
                  </span>
                </div>
              </div>

              {cfg.has_ali && (
                <button
                  type="button"
                  onClick={handleLogoutAli}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-rose-600 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-rose-400"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  清除凭据
                </button>
              )}
            </div>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                打开手机阿里云盘 App 扫一扫确认授权，自动换取并保存 <code className="font-mono">refresh_token</code>，无需手动抓包。
              </p>
              <button
                type="button"
                disabled={qrAliLoading}
                onClick={handleStartAliQr}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                {qrAliLoading ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <QrCode className="h-3.5 w-3.5" />
                )}
                {qrAli ? '刷新二维码' : '生成二维码'}
              </button>
            </div>

            {/* Aliyun QR Box */}
            {(qrAli?.qr_data_url || qrAliMsg) && (
              <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-4 dark:border-slate-800 dark:bg-slate-950/60">
                <div className="flex flex-col items-center gap-3 text-center">
                  {qrAli?.qr_data_url && (
                    <div className="rounded-lg border border-slate-200 bg-white p-2.5 shadow-xs">
                      <img
                        src={qrAli.qr_data_url}
                        alt="阿里云盘扫码登录二维码"
                        className="h-44 w-44 object-contain"
                      />
                    </div>
                  )}

                  <div
                    className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                      qrAliPhase === 'success'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : qrAliPhase === 'scanned'
                          ? 'text-sky-600 dark:text-sky-400'
                          : qrAliPhase === 'expired'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-slate-700 dark:text-slate-200'
                    }`}
                  >
                    {qrAliPhase === 'success' && <CheckCircle2 className="h-3.5 w-3.5" />}
                    <span>{qrAliMsg}</span>
                  </div>

                  {qrAli?.qr_data_url && (
                    <button
                      type="button"
                      onClick={handleCancelAliQr}
                      className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs text-slate-500 transition-colors hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                    >
                      <X className="h-3 w-3" />
                      取消扫码
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Manual Aliyun refresh_token Fallback */}
          <div className="border-t border-slate-200 pt-3 dark:border-slate-800">
            <div className="mb-1.5 text-xs font-medium text-slate-600 dark:text-slate-400">
              或手动粘贴阿里云盘 refresh_token（备选）
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={aliToken}
                onChange={(e) => setAliToken(e.target.value)}
                placeholder="粘贴阿里云盘 refresh_token"
                className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
              <button
                type="button"
                onClick={handleSaveAliLogin}
                className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                写入
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
