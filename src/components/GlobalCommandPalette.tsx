import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Search,
  X,
  Radio,
  Wifi,
  AlertTriangle,
  Power,
  Server,
  Zap,
  RefreshCw,
  ArrowRight,
  LayoutDashboard,
  ListChecks,
  Sun,
  Moon,
} from 'lucide-react';
import type { OltRecord, OnuRecord } from '../services/mockDatabase';

export interface GlobalCommandPaletteProps {
  open: boolean;
  onClose: () => void;
  configuredOnus: OnuRecord[];
  unconfiguredOnus: OnuRecord[];
  olts: OltRecord[];
  isViewerUser: boolean;
  checkingSignalOnuId: number | null;
  onSelectOnu: (onuId: number) => void;
  onQuickSignalCheck: (onu: OnuRecord) => void;
  onQuickAuthorizeOnu: (onu: OnuRecord) => void;
  onSelectOlt: (oltId: number) => void;
  onNavigateView: (view: 'DASHBOARD' | 'UNCONFIGURED' | 'CONFIGURED' | 'OLTS_LIST') => void;
  themeMode?: 'dark' | 'light';
  onToggleTheme?: () => void;
}

type PaletteItem =
  | { kind: 'UNCFG'; id: string; onu: OnuRecord; oltName: string }
  | { kind: 'ONU'; id: string; onu: OnuRecord; oltName: string }
  | { kind: 'OLT'; id: string; olt: OltRecord }
  | { kind: 'THEME'; id: string; label: string; subtitle: string }
  | {
      kind: 'NAV';
      id: string;
      label: string;
      subtitle: string;
      view: 'DASHBOARD' | 'UNCONFIGURED' | 'CONFIGURED' | 'OLTS_LIST';
    };

export const GlobalCommandPalette: React.FC<GlobalCommandPaletteProps> = ({
  open,
  onClose,
  configuredOnus,
  unconfiguredOnus,
  olts,
  isViewerUser,
  checkingSignalOnuId,
  onSelectOnu,
  onQuickSignalCheck,
  onQuickAuthorizeOnu,
  onSelectOlt,
  onNavigateView,
  themeMode = 'dark',
  onToggleTheme,
}) => {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const oltsById = useMemo(() => {
    const map = new Map<number, OltRecord>();
    for (const o of olts) map.set(o.id, o);
    return map;
  }, [olts]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIndex(0);
      const t = setTimeout(() => inputRef.current?.focus(), 10);
      return () => clearTimeout(t);
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const out: PaletteItem[] = [];

    if (!q) {
      // Top unconfigured waiting auth first for instant field workflow
      for (const u of unconfiguredOnus.slice(0, 4)) {
        out.push({
          kind: 'UNCFG',
          id: `uncfg-${u.id}`,
          onu: u,
          oltName: oltsById.get(u.olt_id)?.name || `OLT-${u.olt_id}`,
        });
      }
      // Quick navigation entries
      out.push(
        {
          kind: 'NAV',
          id: 'nav-dashboard',
          label: 'Dashboard Overview',
          subtitle: 'Ringkasan KPI OLT, redaman, dan status jaringan',
          view: 'DASHBOARD',
        },
        {
          kind: 'NAV',
          id: 'nav-uncfg',
          label: 'Unconfigured ONUs',
          subtitle: `${unconfiguredOnus.length} ONU menunggu otorisasi`,
          view: 'UNCONFIGURED',
        },
        {
          kind: 'NAV',
          id: 'nav-cfg',
          label: 'Configured ONUs Inventory',
          subtitle: `${configuredOnus.length} ONU aktif terdaftar`,
          view: 'CONFIGURED',
        },
        {
          kind: 'NAV',
          id: 'nav-olts',
          label: 'OLT Devices',
          subtitle: `${olts.length} perangkat OLT terkelola`,
          view: 'OLTS_LIST',
        }
      );
      if (onToggleTheme) {
        out.push({
          kind: 'THEME',
          id: 'action-toggle-theme',
          label: themeMode === 'dark' ? 'Beralih ke Mode Terang (Light)' : 'Beralih ke Mode Gelap (Dark)',
          subtitle: 'Ubah tampilan antarmuka aplikasi secara instan',
        });
      }
      for (const olt of olts.slice(0, 4)) {
        out.push({ kind: 'OLT', id: `olt-${olt.id}`, olt });
      }
      return out;
    }

    const terms = q.split(/\s+/).filter(Boolean);
    const matchesAll = (haystack: string) =>
      terms.every((t) => haystack.includes(t));

    // 1. Unconfigured ONUs matching query
    for (const u of unconfiguredOnus) {
      const hay = `${u.serial_number} 1/${u.board}/${u.port} ${u.onu_type || ''}`.toLowerCase();
      if (matchesAll(hay)) {
        out.push({
          kind: 'UNCFG',
          id: `uncfg-${u.id}`,
          onu: u,
          oltName: oltsById.get(u.olt_id)?.name || `OLT-${u.olt_id}`,
        });
        if (out.length >= 6) break;
      }
    }

    // 2. Configured ONUs matching Name, SN, PPPoE, IP, or 1/board/port:index
    let matchedOnus = 0;
    for (const u of configuredOnus) {
      const coord = `1/${u.board}/${u.port}${u.onu_index != null ? `:${u.onu_index}` : ''}`;
      const hay = `${u.customer_name || ''} ${u.serial_number} ${u.pppoe_username || ''} ${u.ip_address || ''} ${u.external_id || ''} ${u.address || ''} ${coord}`.toLowerCase();
      if (matchesAll(hay)) {
        out.push({
          kind: 'ONU',
          id: `onu-${u.id}`,
          onu: u,
          oltName: oltsById.get(u.olt_id)?.name || `OLT-${u.olt_id}`,
        });
        matchedOnus++;
        if (matchedOnus >= 14) break;
      }
    }

    // 3. Matching OLTs
    for (const olt of olts) {
      const hay = `${olt.name} ${olt.ip_address} ${olt.hardware_model || ''}`.toLowerCase();
      if (matchesAll(hay)) {
        out.push({ kind: 'OLT', id: `olt-${olt.id}`, olt });
      }
    }

    if (
      onToggleTheme &&
      matchesAll('theme tema dark light gelap terang mode tampilan')
    ) {
      out.push({
        kind: 'THEME',
        id: 'action-toggle-theme',
        label: themeMode === 'dark' ? 'Beralih ke Mode Terang (Light)' : 'Beralih ke Mode Gelap (Dark)',
        subtitle: 'Ubah tampilan antarmuka aplikasi secara instan',
      });
    }

    return out;
  }, [query, configuredOnus, unconfiguredOnus, olts, oltsById, themeMode, onToggleTheme]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const executeItem = (item: PaletteItem) => {
    if (item.kind === 'ONU') {
      onSelectOnu(item.onu.id);
      onClose();
    } else if (item.kind === 'UNCFG') {
      if (!isViewerUser) {
        onQuickAuthorizeOnu(item.onu);
      } else {
        onNavigateView('UNCONFIGURED');
      }
      onClose();
    } else if (item.kind === 'OLT') {
      onSelectOlt(item.olt.id);
      onClose();
    } else if (item.kind === 'THEME') {
      onToggleTheme?.();
      onClose();
    } else if (item.kind === 'NAV') {
      onNavigateView(item.view);
      onClose();
    }
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((prev) => (items.length === 0 ? 0 : (prev + 1) % items.length));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((prev) =>
          items.length === 0 ? 0 : (prev - 1 + items.length) % items.length
        );
      } else if (e.key === 'Enter' && items[selectedIndex]) {
        e.preventDefault();
        executeItem(items[selectedIndex]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, items, selectedIndex]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[80] flex items-start justify-center bg-slate-950/75 px-4 pt-[10vh] backdrop-blur-xs"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Global ONU & OLT Quick Search"
    >
      <div
        className="w-full max-w-2xl overflow-hidden rounded-xl border border-[#d4dfee] dark:border-slate-700/90 bg-white dark:bg-[#0b1526] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Search Input Row */}
        <div className="flex items-center gap-3 border-b border-[#e5edf8] dark:border-slate-800 px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[#0d6efd] dark:text-sky-400" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Cari Nama Pelanggan, SN, PPPoE, IP WAN, 1/2/3:4, atau OLT..."
            className="w-full bg-transparent text-sm text-[#012970] dark:text-white placeholder:text-slate-500 focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="rounded p-1 text-[#6c7f99] dark:text-slate-400 hover:bg-[#eef4ff] dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white"
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded border border-[#d4dfee] dark:border-slate-700 px-1.5 py-0.5 font-mono text-[10px] text-[#6c7f99] dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
          >
            ESC
          </button>
        </div>

        {/* Results List */}
        <div className="max-h-[60vh] overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800/60">
          {items.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs text-[#6c7f99] dark:text-slate-400">
              Tidak ada ONU atau OLT yang cocok dengan{' '}
              <span className="font-mono text-[#334155] dark:text-slate-200">&ldquo;{query}&rdquo;</span>.
            </div>
          ) : (
            items.map((item, idx) => {
              const active = idx === selectedIndex;
              if (item.kind === 'ONU') {
                const o = item.onu;
                const isOnline = o.phase_state === 'working';
                const isLos = o.phase_state === 'LOS';
                const isPwr = o.phase_state === 'DyingGasp';
                const isChecking = checkingSignalOnuId === o.id;
                const rx = o.onu_rx_dbm;
                const rxTone =
                  rx == null
                    ? 'text-slate-500'
                    : rx <= -28
                      ? 'text-rose-400'
                      : rx <= -25
                        ? 'text-amber-400'
                        : 'text-emerald-400';

                return (
                  <div
                    key={item.id}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeItem(item)}
                    className={`flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 transition-colors ${
                      active ? 'bg-[#e8f1ff] dark:bg-sky-500/15' : 'hover:bg-[#eef4ff] dark:hover:bg-slate-900/80'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        {isOnline ? (
                          <Wifi className="h-3.5 w-3.5 shrink-0 text-[#198754] dark:text-emerald-400" />
                        ) : isLos ? (
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#dc3545] dark:text-rose-400" />
                        ) : isPwr ? (
                          <Power className="h-3.5 w-3.5 shrink-0 text-[#c2410c] dark:text-amber-400" />
                        ) : (
                          <Power className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                        )}
                        <span className="truncate text-xs font-semibold text-[#012970] dark:text-white">
                          {o.customer_name || o.serial_number}
                        </span>
                        <span className="font-mono text-[11px] tabular-nums text-[#6c7f99] dark:text-slate-400">
                          {o.serial_number}
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-[#6c7f99] dark:text-slate-400">
                        <span className="font-mono tabular-nums">
                          {item.oltName} · 1/{o.board}/{o.port}
                          {o.onu_index != null ? `:${o.onu_index}` : ''}
                        </span>
                        {o.pppoe_username && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono text-sky-700 dark:text-sky-300">{o.pppoe_username}</span>
                          </>
                        )}
                        {o.ip_address && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums text-emerald-700 dark:text-emerald-300">
                              {o.ip_address}
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2.5">
                      <span className={`font-mono text-xs font-semibold tabular-nums ${rxTone}`}>
                        {rx != null ? `${rx.toFixed(2)} dBm` : isOnline ? 'N/A' : o.phase_state}
                      </span>
                      <button
                        type="button"
                        disabled={isChecking}
                        onClick={(e) => {
                          e.stopPropagation();
                          onQuickSignalCheck(o);
                        }}
                        title="Cek sinyal optik & WAN IP real-time (Fast Signal)"
                        className="inline-flex items-center gap-1 rounded-md border border-[#d4dfee] dark:border-slate-700 bg-slate-100 dark:bg-slate-800/90 px-2 py-1 text-[11px] font-medium text-[#0a58ca] dark:text-sky-300 transition hover:border-sky-500/50 hover:bg-sky-600 hover:text-white disabled:opacity-50"
                      >
                        {isChecking ? (
                          <RefreshCw className="h-3 w-3 animate-spin" />
                        ) : (
                          <Zap className="h-3 w-3" />
                        )}
                        <span>Signal</span>
                      </button>
                    </div>
                  </div>
                );
              }

              if (item.kind === 'UNCFG') {
                const u = item.onu;
                return (
                  <div
                    key={item.id}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeItem(item)}
                    className={`flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 transition-colors ${
                      active ? 'bg-[#fff4e5] dark:bg-amber-500/15' : 'hover:bg-[#eef4ff] dark:hover:bg-slate-900/80'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <Radio className="h-3.5 w-3.5 shrink-0 text-[#c2410c] dark:text-amber-400" />
                        <span className="font-mono text-xs font-semibold text-amber-700 dark:text-amber-200">
                          {u.serial_number}
                        </span>
                        <span className="text-[11px] text-amber-400/90">Waiting Auth</span>
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] tabular-nums text-[#6c7f99] dark:text-slate-400">
                        {item.oltName} · Board {u.board} / Port {u.port} · {u.onu_type || 'GPON'}
                      </div>
                    </div>
                    {!isViewerUser && (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-sky-600 px-2.5 py-1 text-[11px] font-semibold text-white">
                        Quick Auth
                        <ArrowRight className="h-3 w-3" />
                      </span>
                    )}
                  </div>
                );
              }

              if (item.kind === 'OLT') {
                const olt = item.olt;
                const online = olt.status === 'ONLINE';
                return (
                  <div
                    key={item.id}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeItem(item)}
                    className={`flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 transition-colors ${
                      active ? 'bg-[#e8f1ff] dark:bg-sky-500/15' : 'hover:bg-[#eef4ff] dark:hover:bg-slate-900/80'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Server className="h-3.5 w-3.5 shrink-0 text-[#0d6efd] dark:text-sky-400" />
                      <div className="min-w-0">
                        <div className="truncate text-xs font-semibold text-[#012970] dark:text-white">
                          {olt.id} - {olt.name}
                        </div>
                        <div className="font-mono text-[11px] tabular-nums text-[#6c7f99] dark:text-slate-400">
                          {olt.ip_address}:{olt.telnet_port} · {olt.hardware_model || 'ZTE OLT'}
                        </div>
                      </div>
                    </div>
                    <span
                      className={`text-[11px] font-medium ${
                        online ? 'text-[#198754] dark:text-emerald-400' : 'text-[#dc3545] dark:text-rose-400'
                      }`}
                    >
                      {online ? 'Online' : 'Offline'}
                    </span>
                  </div>
                );
              }

              if (item.kind === 'THEME') {
                return (
                  <div
                    key={item.id}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeItem(item)}
                    className={`flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 transition-colors ${
                      active ? 'bg-[#e8f1ff] dark:bg-sky-500/15' : 'hover:bg-slate-100 dark:hover:bg-slate-900/80'
                    }`}
                  >
                    <div className="flex items-center gap-2.5">
                      {themeMode === 'dark' ? (
                        <Sun className="h-3.5 w-3.5 text-amber-500" />
                      ) : (
                        <Moon className="h-3.5 w-3.5 text-sky-500" />
                      )}
                      <div>
                        <div className="text-xs font-semibold text-[#012970] dark:text-slate-100">
                          {item.label}
                        </div>
                        <div className="text-[11px] text-[#6c7f99] dark:text-slate-400">
                          {item.subtitle}
                        </div>
                      </div>
                    </div>
                    <ArrowRight className="h-3.5 w-3.5 text-slate-500" />
                  </div>
                );
              }

              return (
                <div
                  key={item.id}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => executeItem(item)}
                  className={`flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 transition-colors ${
                    active ? 'bg-[#e8f1ff] dark:bg-sky-500/15' : 'hover:bg-slate-100 dark:hover:bg-slate-900/80'
                  }`}
                >
                  <div className="flex items-center gap-2.5">
                    {item.view === 'DASHBOARD' ? (
                      <LayoutDashboard className="h-3.5 w-3.5 text-[#6c7f99] dark:text-slate-400" />
                    ) : item.view === 'UNCONFIGURED' ? (
                      <Radio className="h-3.5 w-3.5 text-amber-500 dark:text-amber-400" />
                    ) : item.view === 'CONFIGURED' ? (
                      <ListChecks className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                    ) : (
                      <Server className="h-3.5 w-3.5 text-[#6c7f99] dark:text-slate-400" />
                    )}
                    <div>
                      <div className="text-xs font-semibold text-[#012970] dark:text-slate-100">{item.label}</div>
                      <div className="text-[11px] text-[#6c7f99] dark:text-slate-400">{item.subtitle}</div>
                    </div>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 text-slate-500" />
                </div>
              );
            })
          )}
        </div>

        {/* Footer Hint */}
        <div className="flex items-center justify-between border-t border-[#e5edf8] dark:border-slate-800 bg-slate-100/80 dark:bg-slate-950/60 px-4 py-2 text-[11px] text-slate-500">
          <div className="flex items-center gap-3 font-mono">
            <span>↑↓ Navigasi</span>
            <span>↵ Buka</span>
            <span>ESC Tutup</span>
          </div>
          <span className="font-mono tabular-nums">
            {configuredOnus.length} Configured · {unconfiguredOnus.length} Uncfg
          </span>
        </div>
      </div>
    </div>
  );
};
