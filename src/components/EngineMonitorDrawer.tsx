import React, { useState, useEffect, useCallback } from 'react';
import { apiFetch as fetch } from '../services/authSession';
import {
  X,
  Activity,
  RefreshCw,
  AlertTriangle,
  Power,
  Wifi,
  Radio,
  Server,
  Trash2,
  Play,
  Pause,
  ArrowRight,
} from 'lucide-react';

export interface OnuOpticalAlertItem {
  id: string;
  tenantId: string;
  oltId: number;
  oltName: string;
  onuId: number;
  serialNumber: string;
  customerName: string;
  coord: string;
  kind: 'LOS' | 'PWRFAIL' | 'LOW_SIGNAL' | 'RECOVERED';
  message: string;
  rxDbm: number | null;
  phaseState: string;
  createdAt: string;
}

interface PoolEndpointSnapshot {
  endpoint: string;
  connected: boolean;
  busy: boolean;
  queued: number;
  lastUsedAgoMs: number;
  reusedCount: number;
}

interface EngineStatsResponse {
  ok: boolean;
  sseClients: number;
  profileCacheEntries: number;
  pool: {
    activeConnections: number;
    queuedJobs: number;
    totalExecuted: number;
    reusedSessionHits: number;
    freshLogins: number;
    endpoints: PoolEndpointSnapshot[];
  };
  scheduler: {
    enabled: boolean;
    runningUncfgCycle: boolean;
    runningOpticalCycle: boolean;
    uncfgIntervalMs: number;
    opticalIntervalMs: number;
    lastUncfgRunAt: string | null;
    lastOpticalRunAt: string | null;
    totalUncfgCycles: number;
    totalOpticalCycles: number;
    totalOnusUpdated: number;
    totalAlertsRaised: number;
    lastError: string | null;
  };
  alerts: OnuOpticalAlertItem[];
}

interface EngineMonitorDrawerProps {
  open: boolean;
  onClose: () => void;
  canControlScheduler: boolean;
  liveAlerts: OnuOpticalAlertItem[];
  onSyncAlerts: (alerts: OnuOpticalAlertItem[]) => void;
  onSelectOnu: (onuId: number) => void;
  onToast: (msg: string) => void;
}

function formatShortTime(iso: string | null): string {
  if (!iso) return 'Belum berjalan';
  try {
    return new Date(iso).toLocaleTimeString('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export const EngineMonitorDrawer: React.FC<EngineMonitorDrawerProps> = ({
  open,
  onClose,
  canControlScheduler,
  liveAlerts,
  onSyncAlerts,
  onSelectOnu,
  onToast,
}) => {
  const [stats, setStats] = useState<EngineStatsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [triggering, setTriggering] = useState<'uncfg' | 'optical' | 'toggle' | null>(null);

  const fetchStats = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await fetch('/api/system/engine-stats', {
        headers: { 'X-Background-Poll': '1' },
      });
      if (!resp.ok) return;
      const data = (await resp.json()) as EngineStatsResponse;
      if (data?.ok) {
        setStats(data);
        if (Array.isArray(data.alerts)) {
          onSyncAlerts(data.alerts);
        }
      }
    } catch {
      // ignore transient error
    } finally {
      setLoading(false);
    }
  }, [onSyncAlerts]);

  useEffect(() => {
    if (!open) return;
    void fetchStats();
    const timer = setInterval(() => void fetchStats(), 8000);
    return () => clearInterval(timer);
  }, [open, fetchStats]);

  const handleToggleScheduler = async () => {
    if (!stats || triggering) return;
    setTriggering('toggle');
    try {
      const nextEnabled = !stats.scheduler.enabled;
      const resp = await fetch('/api/system/scheduler/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      const data = await resp.json();
      if (data?.ok) {
        onToast(
          nextEnabled
            ? 'Background OLT Scheduler diaktifkan.'
            : 'Background OLT Scheduler dijeda.'
        );
        void fetchStats();
      }
    } finally {
      setTriggering(null);
    }
  };

  const handleTrigger = async (kind: 'uncfg' | 'optical') => {
    if (triggering) return;
    setTriggering(kind);
    try {
      const resp = await fetch('/api/system/scheduler/trigger', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind }),
      });
      const data = await resp.json();
      if (data?.message) {
        onToast(data.message);
      }
      setTimeout(() => void fetchStats(), 1200);
    } finally {
      setTriggering(null);
    }
  };

  const handleClearAlerts = async () => {
    try {
      const resp = await fetch('/api/system/alerts/clear', { method: 'POST' });
      if (resp.ok) {
        onSyncAlerts([]);
        onToast('Riwayat alert optik & LOS dibersihkan.');
      }
    } catch {
      // ignore
    }
  };

  if (!open) return null;

  const alertsToShow = liveAlerts.length > 0 ? liveAlerts : stats?.alerts || [];

  return (
    <div
      className="fixed inset-0 z-[75] flex justify-end bg-slate-950/70 backdrop-blur-xs"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="OLT Polling Engine & Optical Alerts"
    >
      <div
        className="flex h-full w-full max-w-xl flex-col border-l border-[#e5edf8] dark:border-slate-800 bg-white dark:bg-[#0b1526] text-[#012970] dark:text-slate-100 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[#e5edf8] dark:border-slate-800 px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-[#012970] dark:text-white">
              OLT Engine &amp; Optical Alerts
            </h2>
            <p className="mt-0.5 text-[11px] text-[#6c7f99] dark:text-slate-400">
              Background scheduler, persistent VTY pool, dan notifikasi gangguan real-time.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void fetchStats()}
              disabled={loading}
              className="rounded-lg border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 p-1.5 text-[#475569] dark:text-slate-300 hover:bg-[#eef4ff] dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white disabled:opacity-50"
              title="Refresh statistik engine"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-[#6c7f99] dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white"
              aria-label="Tutup panel"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 text-xs">
          {/* Section 1: Background Scheduler Status & Controls */}
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 font-semibold text-[#012970] dark:text-white">
                <Activity className="h-4 w-4 text-[#0d6efd] dark:text-sky-400" />
                <span>Background Polling Daemon</span>
              </div>
              {canControlScheduler && stats && (
                <button
                  type="button"
                  disabled={triggering === 'toggle'}
                  onClick={() => void handleToggleScheduler()}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-[11px] font-semibold transition ${
                    stats.scheduler.enabled
                      ? 'border border-amber-500/40 bg-[#fff4e5] dark:bg-amber-950/40 text-[#b45309] dark:text-amber-300 hover:bg-[#fff4e5] dark:bg-amber-900/50'
                      : 'bg-emerald-600 text-white hover:bg-emerald-500'
                  }`}
                >
                  {stats.scheduler.enabled ? (
                    <>
                      <Pause className="h-3 w-3" />
                      <span>Jeda Daemon</span>
                    </>
                  ) : (
                    <>
                      <Play className="h-3 w-3" />
                      <span>Aktifkan</span>
                    </>
                  )}
                </button>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="rounded-lg border border-[#e5edf8] dark:border-slate-800 bg-white dark:bg-slate-900/70 p-2.5">
                <div className="text-[11px] text-[#6c7f99] dark:text-slate-400">Status Daemon</div>
                <div
                  className={`mt-1 font-mono text-xs font-bold ${
                    stats?.scheduler.enabled ? 'text-[#198754] dark:text-emerald-400' : 'text-[#c2410c] dark:text-amber-400'
                  }`}
                >
                  {stats?.scheduler.enabled ? 'ACTIVE' : 'PAUSED'}
                </div>
              </div>
              <div className="rounded-lg border border-[#e5edf8] dark:border-slate-800 bg-white dark:bg-slate-900/70 p-2.5">
                <div className="text-[11px] text-[#6c7f99] dark:text-slate-400">SSE Clients</div>
                <div className="mt-1 font-mono text-xs font-bold tabular-nums text-[#012970] dark:text-white">
                  {stats?.sseClients ?? 0} tab
                </div>
              </div>
              <div className="rounded-lg border border-[#e5edf8] dark:border-slate-800 bg-white dark:bg-slate-900/70 p-2.5">
                <div className="text-[11px] text-[#6c7f99] dark:text-slate-400">Uncfg Cycles</div>
                <div className="mt-1 font-mono text-xs font-bold tabular-nums text-[#012970] dark:text-white">
                  {stats?.scheduler.totalUncfgCycles ?? 0}
                </div>
              </div>
              <div className="rounded-lg border border-[#e5edf8] dark:border-slate-800 bg-white dark:bg-slate-900/70 p-2.5">
                <div className="text-[11px] text-[#6c7f99] dark:text-slate-400">Optical Audits</div>
                <div className="mt-1 font-mono text-xs font-bold tabular-nums text-[#012970] dark:text-white">
                  {stats?.scheduler.totalOpticalCycles ?? 0}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#6c7f99] dark:text-slate-400">
              <span className="font-mono tabular-nums">
                Uncfg terakhir: {formatShortTime(stats?.scheduler.lastUncfgRunAt ?? null)} · Optical:{' '}
                {formatShortTime(stats?.scheduler.lastOpticalRunAt ?? null)}
              </span>
              {canControlScheduler && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={triggering !== null || stats?.scheduler.runningUncfgCycle}
                    onClick={() => void handleTrigger('uncfg')}
                    className="inline-flex items-center gap-1 rounded-md border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-[#0a58ca] dark:text-sky-300 hover:bg-[#eef4ff] dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white disabled:opacity-50"
                  >
                    <Radio className="h-3 w-3" />
                    <span>{stats?.scheduler.runningUncfgCycle ? 'Scanning...' : 'Scan Uncfg'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={triggering !== null || stats?.scheduler.runningOpticalCycle}
                    onClick={() => void handleTrigger('optical')}
                    className="inline-flex items-center gap-1 rounded-md border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-[#146c43] dark:text-emerald-300 hover:bg-[#eef4ff] dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white disabled:opacity-50"
                  >
                    <Activity className="h-3 w-3" />
                    <span>{stats?.scheduler.runningOpticalCycle ? 'Auditing...' : 'Audit Optical'}</span>
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* Section 2: Persistent VTY Session Pool */}
          <section className="space-y-2.5 border-t border-[#e5edf8] dark:border-slate-800/80 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-[#012970] dark:text-white">
                <Server className="h-4 w-4 text-[#0d6efd] dark:text-sky-400" />
                <span>Persistent VTY Session Pool</span>
              </div>
              <span className="font-mono text-[11px] tabular-nums text-[#6c7f99] dark:text-slate-400">
                Reuse {stats?.pool?.reusedSessionHits ?? 0}/{stats?.pool?.totalExecuted ?? 0} · Cache:{' '}
                {stats?.profileCacheEntries ?? 0}
              </span>
            </div>

            {!stats || !stats.pool?.endpoints || stats.pool.endpoints.length === 0 ? (
              <div className="rounded-lg border border-[#e5edf8] dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50 px-3.5 py-3 text-[11px] text-[#6c7f99] dark:text-slate-400">
                Belum ada sesi Telnet VTY aktif. Sesi otomatis terbuka &amp; dipertahankan 75 detik saat perintah OLT dijalankan.
              </div>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-[#e5edf8] dark:border-slate-800 bg-white dark:bg-slate-900/60">
                <table className="w-full text-left text-[11px]">
                  <thead className="border-b border-[#e5edf8] dark:border-slate-800 bg-white dark:bg-slate-900 text-[#6c7f99] dark:text-slate-400">
                    <tr>
                      <th className="px-3 py-2">Target OLT</th>
                      <th className="px-2 py-2">State</th>
                      <th className="px-2 py-2 text-right">Queue</th>
                      <th className="px-2 py-2 text-right">Reused</th>
                      <th className="px-3 py-2 text-right">Idle</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800/60 font-mono tabular-nums">
                    {stats.pool.endpoints.map((s) => (
                      <tr key={s.endpoint}>
                        <td className="px-3 py-2 text-[#334155] dark:text-slate-200">{s.endpoint}</td>
                        <td className="px-2 py-2">
                          <span
                            className={
                              s.busy
                                ? 'text-[#0d6efd] dark:text-sky-400 font-semibold'
                                : s.connected
                                  ? 'text-[#198754] dark:text-emerald-400 font-semibold'
                                  : 'text-slate-500'
                            }
                          >
                            {s.busy ? 'BUSY' : s.connected ? 'WARM' : 'IDLE'}
                          </span>
                        </td>
                        <td className="px-2 py-2 text-right text-[#475569] dark:text-slate-300">{s.queued}</td>
                        <td className="px-2 py-2 text-right text-emerald-700 dark:text-emerald-300">{s.reusedCount}x</td>
                        <td className="px-3 py-2 text-right text-[#6c7f99] dark:text-slate-400">
                          {s.lastUsedAgoMs >= 0 ? `${Math.round(s.lastUsedAgoMs / 1000)}s` : '-'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Section 3: Real-Time Optical & LOS Alert Feed */}
          <section className="space-y-2.5 border-t border-[#e5edf8] dark:border-slate-800/80 pt-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 font-semibold text-[#012970] dark:text-white">
                <AlertTriangle className="h-4 w-4 text-[#c2410c] dark:text-amber-400" />
                <span>Real-Time Optical &amp; LOS Alerts ({alertsToShow.length})</span>
              </div>
              {canControlScheduler && alertsToShow.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleClearAlerts()}
                  className="inline-flex items-center gap-1 text-[11px] text-[#6c7f99] dark:text-slate-400 hover:text-[#b02a37] dark:hover:text-[#b02a37] dark:text-rose-300"
                >
                  <Trash2 className="h-3 w-3" />
                  <span>Bersihkan</span>
                </button>
              )}
            </div>

            {alertsToShow.length === 0 ? (
              <div className="rounded-lg border border-[#e5edf8] dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50 px-3.5 py-6 text-center text-[11px] text-[#6c7f99] dark:text-slate-400">
                Tidak ada gangguan optical LOS, Power Fail, atau redaman kritis (&le; -27.5 dBm) yang terdeteksi.
              </div>
            ) : (
              <div className="divide-y divide-slate-200 dark:divide-slate-800/70 rounded-lg border border-[#e5edf8] dark:border-slate-800 bg-white dark:bg-slate-900/60">
                {alertsToShow.map((a) => {
                  const tone =
                    a.kind === 'LOS'
                      ? 'text-rose-400'
                      : a.kind === 'PWRFAIL' || a.kind === 'LOW_SIGNAL'
                        ? 'text-amber-400'
                        : 'text-emerald-400';
                  const label =
                    a.kind === 'LOS'
                      ? 'Optical LOS'
                      : a.kind === 'PWRFAIL'
                        ? 'Power Fail'
                        : a.kind === 'LOW_SIGNAL'
                          ? 'Low Signal'
                          : 'Recovered';
                  return (
                    <div
                      key={a.id}
                      onClick={() => {
                        onSelectOnu(a.onuId);
                        onClose();
                      }}
                      className="flex cursor-pointer items-start justify-between gap-3 px-3.5 py-2.5 transition hover:bg-[#f0f5ff] dark:hover:bg-slate-800/60"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          {a.kind === 'LOS' ? (
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#dc3545] dark:text-rose-400" />
                          ) : a.kind === 'PWRFAIL' ? (
                            <Power className="h-3.5 w-3.5 shrink-0 text-[#c2410c] dark:text-amber-400" />
                          ) : a.kind === 'LOW_SIGNAL' ? (
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#c2410c] dark:text-amber-400" />
                          ) : (
                            <Wifi className="h-3.5 w-3.5 shrink-0 text-[#198754] dark:text-emerald-400" />
                          )}
                          <span className={`text-[11px] font-semibold ${tone}`}>{label}</span>
                          <span aria-hidden="true" className="text-slate-600">
                            ·
                          </span>
                          <span className="truncate font-semibold text-[#012970] dark:text-white">
                            {a.customerName}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-[#475569] dark:text-slate-300">{a.message}</div>
                        <div className="mt-0.5 font-mono text-[10px] tabular-nums text-slate-500">
                          {a.oltName} · {a.coord} · {a.serialNumber} · {formatShortTime(a.createdAt)}
                        </div>
                      </div>
                      <ArrowRight className="mt-1 h-3.5 w-3.5 shrink-0 text-slate-500" />
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};
