import React, { useState, useEffect, useMemo, useRef } from 'react';
import { apiFetch as fetch } from '../services/authSession';
import type { OnuRecord, SmartOltDatabaseState } from '../services/mockDatabase';
import {
  findNextAvailableOnuIndex,
  generateAuthorizeCliScript,
  isEponBoard,
  isEponInterface,
  isMacAddressLike,
  resolveEffectiveEnableNat,
  type OnuModeOption,
  type WanModeOption,
} from '../services/oltEngine';
import { X, Zap, RefreshCw, ExternalLink, Terminal, Check } from 'lucide-react';

interface QuickAuthorizeDrawerProps {
  onu: OnuRecord | null;
  db: SmartOltDatabaseState;
  onClose: () => void;
  onOpenFullForm: (onu: OnuRecord) => void;
  onConfirmAuthorize: (
    onuId: number,
    updatedFields: Partial<OnuRecord>,
    generatedCli: string,
    allocatedOnuIndex: number
  ) => void;
}

interface SavedQuickPreset {
  vlanRecordId?: number;
  onuMode?: OnuModeOption;
  wanMode?: WanModeOption;
  zoneId?: number | 'NONE';
  odbId?: number | 'NONE';
  onuType?: string;
  speedProfileId?: number;
  tcontProfileId?: number;
}

const presetStorageKey = (oltId: number) => `smartolt_quick_auth_preset_olt_${oltId}`;

function readPreset(oltId: number): SavedQuickPreset {
  try {
    const raw = window.localStorage.getItem(presetStorageKey(oltId));
    if (!raw) return {};
    return JSON.parse(raw) as SavedQuickPreset;
  } catch {
    return {};
  }
}

function savePreset(oltId: number, preset: SavedQuickPreset): void {
  try {
    window.localStorage.setItem(presetStorageKey(oltId), JSON.stringify(preset));
  } catch {
    // ignore storage errors
  }
}

export const QuickAuthorizeDrawer: React.FC<QuickAuthorizeDrawerProps> = ({
  onu,
  db,
  onClose,
  onOpenFullForm,
  onConfirmAuthorize,
}) => {
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const [liveUsedIndices, setLiveUsedIndices] = useState<number[]>([]);
  const [liveExistingSnIndex, setLiveExistingSnIndex] = useState<number | null>(null);
  const [liveOltOnuTypes, setLiveOltOnuTypes] = useState<string[]>([]);
  const [checkingPon, setCheckingPon] = useState(false);

  const [customerName, setCustomerName] = useState('');
  const [address, setAddress] = useState('');
  const [onuMode, setOnuMode] = useState<OnuModeOption>('Routing');
  const [wanMode, setWanMode] = useState<WanModeOption>('PPPOE');
  const [pppoeUsername, setPppoeUsername] = useState('');
  const [pppoePassword, setPppoePassword] = useState('');
  const [vlanRecordId, setVlanRecordId] = useState<number>(101);
  const [onuType, setOnuType] = useState<string>('ALL');
  const [zoneId, setZoneId] = useState<number | 'NONE'>('NONE');
  const [odbId, setOdbId] = useState<number | 'NONE'>('NONE');
  const [speedProfileId, setSpeedProfileId] = useState<number>(1);
  const [tcontProfileId, setTcontProfileId] = useState<number>(1);
  const [showCliPreview, setShowCliPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const olt = useMemo(() => {
    if (!onu) return db.olts[0];
    return db.olts.find((o) => o.id === onu.olt_id) || db.olts[0];
  }, [db.olts, onu]);

  const detectedIsEpon = useMemo(() => {
    if (!onu) return false;
    const slotCard = (db.olt_cards || []).find(
      (c) => c.olt_id === onu.olt_id && c.slot === onu.board
    );
    if (slotCard) return isEponBoard(slotCard.real_type || slotCard.type);
    const slotPort = db.pon_ports.find(
      (p) => p.olt_id === onu.olt_id && (p.slot === onu.board || p.port_number === onu.port)
    );
    if (slotPort) {
      return isEponInterface(slotPort.interface_name) || isEponBoard(slotPort.board_model);
    }
    return isMacAddressLike(onu.serial_number);
  }, [db.olt_cards, db.pon_ports, onu]);

  // Load remembered per-OLT defaults whenever a new unconfigured ONU opens in the drawer
  useEffect(() => {
    if (!onu) return;
    const saved = readPreset(onu.olt_id);
    const oltVlans = db.vlans.filter((v) => v.olt_id === onu.olt_id);
    const defaultVlan =
      (saved.vlanRecordId && db.vlans.some((v) => v.id === saved.vlanRecordId)
        ? saved.vlanRecordId
        : null) ||
      oltVlans.find((v) => v.vlan_id === 101)?.id ||
      oltVlans[0]?.id ||
      db.vlans[0]?.id ||
      101;

    setCustomerName('');
    setAddress('');
    setPppoeUsername('');
    setPppoePassword('');
    setOnuMode(saved.onuMode || 'Routing');
    setWanMode(saved.wanMode || 'PPPOE');
    setVlanRecordId(defaultVlan);
    setOnuType(saved.onuType || (detectedIsEpon ? 'ZTE-F460' : 'ALL'));
    setZoneId(
      saved.zoneId !== undefined
        ? saved.zoneId
        : onu.zone_id || db.zones[0]?.id || 'NONE'
    );
    setOdbId(saved.odbId !== undefined ? saved.odbId : onu.odb_id || 'NONE');
    setSpeedProfileId(saved.speedProfileId || db.speed_profiles[0]?.id || 1);
    setTcontProfileId(saved.tcontProfileId || db.tcont_profiles[0]?.id || 1);
    setShowCliPreview(false);
    setSubmitting(false);

    const t = setTimeout(() => nameInputRef.current?.focus(), 40);
    return () => clearTimeout(t);
  }, [onu?.id]);

  // Query live PON port indices to guarantee collision-free onu_index
  useEffect(() => {
    if (!onu) return;
    let cancelled = false;
    setCheckingPon(true);
    fetch(`/api/olts/${onu.olt_id}/check-pon-indices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        board: onu.board,
        port: onu.port,
        serialNumber: onu.serial_number,
      }),
    })
      .then((r) => r.json())
      .then((data) => {
        if (cancelled || !data) return;
        if (Array.isArray(data.usedIndices)) {
          setLiveUsedIndices(data.usedIndices);
          setLiveExistingSnIndex(
            typeof data.existingSnIndex === 'number' ? data.existingSnIndex : null
          );
        }
        if (Array.isArray(data.availableOnuTypes)) {
          setLiveOltOnuTypes(data.availableOnuTypes);
        }
      })
      .catch(() => {
        // Fallback to local DB indices
      })
      .finally(() => {
        if (!cancelled) setCheckingPon(false);
      });
    return () => {
      cancelled = true;
    };
  }, [onu?.id]);

  const ponPort = useMemo(() => {
    if (!onu) return undefined;
    return (
      db.pon_ports.find(
        (p) => p.olt_id === onu.olt_id && (p.slot || 3) === onu.board && p.port_number === onu.port
      ) || db.pon_ports.find((p) => p.olt_id === onu.olt_id && p.port_number === onu.port)
    );
  }, [db.pon_ports, onu]);

  const maxCapacity = ponPort?.max_onu_capacity || 128;

  const allocatedOnuIndex = useMemo(() => {
    if (!onu) return 1;
    if (liveExistingSnIndex !== null && liveExistingSnIndex > 0) return liveExistingSnIndex;
    const dbIndices = db.onus
      .filter(
        (item) =>
          item.is_authorized &&
          item.onu_index !== null &&
          item.serial_number.toUpperCase() !== onu.serial_number.toUpperCase() &&
          item.olt_id === onu.olt_id &&
          item.board === onu.board &&
          item.port === onu.port
      )
      .map((item) => item.onu_index as number);
    const used = Array.from(new Set([...dbIndices, ...liveUsedIndices]));
    return findNextAvailableOnuIndex(used, maxCapacity);
  }, [db.onus, liveUsedIndices, liveExistingSnIndex, onu, maxCapacity]);

  const availableVlans = useMemo(() => {
    if (!onu) return db.vlans;
    const perOlt = db.vlans.filter((v) => v.olt_id === onu.olt_id);
    return perOlt.length > 0 ? perOlt : db.vlans;
  }, [db.vlans, onu]);

  const selectedVlanObj = useMemo(
    () => db.vlans.find((v) => v.id === vlanRecordId) || availableVlans[0],
    [db.vlans, availableVlans, vlanRecordId]
  );

  const selectedSpeedObj = useMemo(
    () => db.speed_profiles.find((s) => s.id === speedProfileId) || db.speed_profiles[0],
    [db.speed_profiles, speedProfileId]
  );

  const selectedTcontObj = useMemo(
    () => db.tcont_profiles.find((t) => t.id === tcontProfileId) || db.tcont_profiles[0],
    [db.tcont_profiles, tcontProfileId]
  );

  const onuTypeChoices = useMemo(() => {
    const set = new Set<string>();
    set.add(detectedIsEpon ? 'ZTE-F460' : 'ALL');
    for (const t of liveOltOnuTypes) set.add(t);
    for (const t of db.onu_types || []) set.add(t.type_name);
    return Array.from(set);
  }, [liveOltOnuTypes, db.onu_types, detectedIsEpon]);

  const generatedCli = useMemo(() => {
    if (!onu) return '';
    const ponIf = `${detectedIsEpon ? 'epon' : 'gpon'}-olt_1/${onu.board}/${onu.port}`;
    const effectiveWan: WanModeOption = onuMode === 'Bridging' ? 'BRIDGE' : wanMode;
    return generateAuthorizeCliScript({
      firmwareVersion: (olt?.firmware_version as 'V2.1.0' | 'V1.2.5P3') || 'V2.1.0',
      ponInterface: ponIf,
      onuIndex: allocatedOnuIndex,
      serialNumber: onu.serial_number,
      onuType,
      customerName: customerName.trim() || onu.serial_number,
      address: address.trim() || 'none',
      tcontProfile: selectedTcontObj?.profile_name || 'SMARTOLT-1G-UP',
      speedProfile: selectedSpeedObj?.profile_name || 'SMARTOLT-1G-DOWN',
      vlanId: selectedVlanObj?.vlan_id || 101,
      onuMode,
      wanMode: effectiveWan,
      configMethod: 'OMCI',
      wanRemoteAccess: 'Enabled from everywhere in the internet',
      wanRemoteAllowedSubnet: '0.0.0.0/0',
      pppoeUsername: effectiveWan === 'PPPOE' ? pppoeUsername.trim() : undefined,
      pppoePassword: effectiveWan === 'PPPOE' ? pppoePassword.trim() : undefined,
      enableNat: resolveEffectiveEnableNat({
        vlanEnableNat: selectedVlanObj?.enable_nat,
        vlanName: selectedVlanObj?.description || null,
      }),
      vlanName: selectedVlanObj?.description || undefined,
    });
  }, [
    onu,
    olt,
    detectedIsEpon,
    allocatedOnuIndex,
    onuType,
    customerName,
    address,
    selectedTcontObj,
    selectedSpeedObj,
    selectedVlanObj,
    onuMode,
    wanMode,
    pppoeUsername,
    pppoePassword,
  ]);

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!onu || submitting) return;
    if (onuMode === 'Routing' && wanMode === 'PPPOE' && (!pppoeUsername.trim() || !pppoePassword.trim())) {
      return;
    }

    setSubmitting(true);
    savePreset(onu.olt_id, {
      vlanRecordId,
      onuMode,
      wanMode,
      zoneId,
      odbId,
      onuType,
      speedProfileId,
      tcontProfileId,
    });

    const effectiveWan: WanModeOption = onuMode === 'Bridging' ? 'BRIDGE' : wanMode;
    const updatedFields: Partial<OnuRecord> = {
      olt_id: onu.olt_id,
      board: onu.board,
      port: onu.port,
      onu_index: allocatedOnuIndex,
      onu_type: onuType,
      customer_name: customerName.trim() || onu.serial_number,
      address: address.trim() || 'none',
      external_id: onu.serial_number,
      zone_id: zoneId === 'NONE' ? null : zoneId,
      odb_id: odbId === 'NONE' ? null : odbId,
      vlan_id: selectedVlanObj?.id || vlanRecordId,
      speed_profile_id: selectedSpeedObj?.id || speedProfileId,
      tcont_profile_id: selectedTcontObj?.id || tcontProfileId,
      onu_mode: onuMode,
      wan_mode: effectiveWan,
      config_method: 'OMCI',
      pppoe_username: effectiveWan === 'PPPOE' ? pppoeUsername.trim() : null,
      pppoe_password: effectiveWan === 'PPPOE' ? pppoePassword.trim() : null,
    };

    onConfirmAuthorize(onu.id, updatedFields, generatedCli, allocatedOnuIndex);
    onClose();
  };

  useEffect(() => {
    if (!onu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        handleSubmit();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onu, submitting, customerName, pppoeUsername, pppoePassword, onuMode, wanMode, generatedCli]);

  if (!onu) return null;

  const isPppoeMissing =
    onuMode === 'Routing' && wanMode === 'PPPOE' && (!pppoeUsername.trim() || !pppoePassword.trim());

  return (
    <div
      className="fixed inset-0 z-[75] flex justify-end bg-slate-950/70 backdrop-blur-xs"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Quick Authorize ONU"
    >
      <div
        className="flex h-full w-full max-w-lg flex-col border-l border-[#e5edf8] dark:border-slate-800 bg-white dark:bg-[#0b1526] text-[#012970] dark:text-slate-100 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#e5edf8] dark:border-slate-800 px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-[#6c7f99] dark:text-slate-400">
              <span className="font-semibold text-[#0d6efd] dark:text-sky-400">Quick Authorize</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{olt?.name || `OLT-${onu.olt_id}`}</span>
            </div>
            <h2 className="mt-0.5 font-mono text-base font-bold text-[#012970] dark:text-white">
              {onu.serial_number}
            </h2>
            <div className="mt-1 flex items-center gap-2 font-mono text-[11px] tabular-nums text-[#6c7f99] dark:text-slate-400">
              <span>
                {detectedIsEpon ? 'EPON' : 'GPON'} 1/{onu.board}/{onu.port}:
                <strong className="text-[#198754] dark:text-emerald-400">{allocatedOnuIndex}</strong>
              </span>
              {checkingPon && (
                <span className="inline-flex items-center gap-1 text-[#0d6efd] dark:text-sky-400">
                  <RefreshCw className="h-3 w-3 animate-spin" />
                  cek port...
                </span>
              )}
              {!checkingPon && (
                <span className="inline-flex items-center gap-1 text-[#198754] dark:text-emerald-400">
                  <Check className="h-3 w-3" />
                  slot siap
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[#6c7f99] dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white"
            aria-label="Tutup Quick Authorize"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          {/* Customer Name & Address */}
          <div className="space-y-3">
            <div>
              <label className="mb-1 block font-medium text-[#475569] dark:text-slate-300">
                Nama Pelanggan
              </label>
              <input
                ref={nameInputRef}
                type="text"
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                placeholder={`Contoh: BUDI-SANTOSO (kosong = ${onu.serial_number})`}
                className="w-full rounded-lg border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs text-[#012970] dark:text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block font-medium text-[#475569] dark:text-slate-300">
                Alamat / Catatan <span className="text-slate-500">(opsional)</span>
              </label>
              <input
                type="text"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="Jl. Merdeka No. 10"
                className="w-full rounded-lg border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs text-[#012970] dark:text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
              />
            </div>
          </div>

          {/* Mode + WAN Selector */}
          <div className="grid grid-cols-2 gap-3 border-t border-[#e5edf8] dark:border-slate-800/80 pt-4">
            <div>
              <label className="mb-1 block font-medium text-[#475569] dark:text-slate-300">ONU Mode</label>
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-white dark:bg-slate-900 p-1 border border-[#e5edf8] dark:border-slate-800">
                {(['Routing', 'Bridging'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => {
                      setOnuMode(m);
                      if (m === 'Bridging') setWanMode('BRIDGE');
                      else if (wanMode === 'BRIDGE') setWanMode('PPPOE');
                    }}
                    className={`rounded-md py-1.5 text-[11px] font-semibold transition ${
                      onuMode === m
                        ? 'bg-sky-600 text-white'
                        : 'text-[#6c7f99] dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="mb-1 block font-medium text-[#475569] dark:text-slate-300">VLAN Internet</label>
              <select
                value={vlanRecordId}
                onChange={(e) => setVlanRecordId(Number(e.target.value))}
                className="w-full rounded-lg border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 font-mono text-xs text-[#012970] dark:text-white focus:border-sky-500 focus:outline-none"
              >
                {availableVlans.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.vlan_id} — {v.description || 'Internet'}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* WAN Mode + PPPoE Credentials (when Routing) */}
          {onuMode === 'Routing' && (
            <div className="space-y-3 rounded-lg border border-[#e5edf8] dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50 p-3">
              <div className="flex items-center justify-between">
                <span className="font-medium text-[#475569] dark:text-slate-300">WAN Setup</span>
                <div className="flex items-center gap-1 rounded-md bg-slate-100 dark:bg-slate-950 p-0.5 border border-[#e5edf8] dark:border-slate-800">
                  {(
                    [
                      { id: 'PPPOE', label: 'PPPoE' },
                      { id: 'DHCP', label: 'DHCP' },
                      { id: 'ONU_WEBPAGE', label: 'Webpage' },
                    ] as const
                  ).map((wm) => (
                    <button
                      key={wm.id}
                      type="button"
                      onClick={() => setWanMode(wm.id)}
                      className={`rounded px-2.5 py-1 text-[11px] font-semibold transition ${
                        wanMode === wm.id
                          ? 'bg-emerald-600 text-white'
                          : 'text-[#6c7f99] dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {wm.label}
                    </button>
                  ))}
                </div>
              </div>

              {wanMode === 'PPPOE' && (
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="mb-1 block text-[11px] text-[#6c7f99] dark:text-slate-400">
                      PPPoE Username *
                    </label>
                    <input
                      type="text"
                      value={pppoeUsername}
                      onChange={(e) => setPppoeUsername(e.target.value)}
                      placeholder="user_pppoe"
                      className="w-full rounded-lg border border-[#d4dfee] dark:border-slate-700 bg-slate-100 dark:bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-[#012970] dark:text-white focus:border-sky-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[#6c7f99] dark:text-slate-400">
                      PPPoE Password *
                    </label>
                    <input
                      type="text"
                      value={pppoePassword}
                      onChange={(e) => setPppoePassword(e.target.value)}
                      placeholder="password"
                      className="w-full rounded-lg border border-[#d4dfee] dark:border-slate-700 bg-slate-100 dark:bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-[#012970] dark:text-white focus:border-sky-500 focus:outline-none"
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Zone, Splitter, ONU Type & Speed */}
          <div className="grid grid-cols-2 gap-3 border-t border-[#e5edf8] dark:border-slate-800/80 pt-4">
            <div>
              <label className="mb-1 block font-medium text-[#475569] dark:text-slate-300">ONU Type</label>
              <select
                value={onuType}
                onChange={(e) => setOnuType(e.target.value)}
                className="w-full rounded-lg border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 font-mono text-xs text-[#012970] dark:text-white focus:border-sky-500 focus:outline-none"
              >
                {onuTypeChoices.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block font-medium text-[#475569] dark:text-slate-300">Zone</label>
              <select
                value={zoneId}
                onChange={(e) =>
                  setZoneId(e.target.value === 'NONE' ? 'NONE' : Number(e.target.value))
                }
                className="w-full rounded-lg border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-xs text-[#012970] dark:text-white focus:border-sky-500 focus:outline-none"
              >
                <option value="NONE">— Tanpa Zone —</option>
                {db.zones.map((z) => (
                  <option key={z.id} value={z.id}>
                    {z.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block font-medium text-[#475569] dark:text-slate-300">Splitter / ODP</label>
              <select
                value={odbId}
                onChange={(e) =>
                  setOdbId(e.target.value === 'NONE' ? 'NONE' : Number(e.target.value))
                }
                className="w-full rounded-lg border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-xs text-[#012970] dark:text-white focus:border-sky-500 focus:outline-none"
              >
                <option value="NONE">— Tanpa ODP —</option>
                {db.odbs.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block font-medium text-[#475569] dark:text-slate-300">Speed Profile</label>
              <select
                value={speedProfileId}
                onChange={(e) => setSpeedProfileId(Number(e.target.value))}
                className="w-full rounded-lg border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 font-mono text-xs text-[#012970] dark:text-white focus:border-sky-500 focus:outline-none"
              >
                {db.speed_profiles.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.profile_name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Collapsible CLI Preview */}
          <div className="border-t border-[#e5edf8] dark:border-slate-800/80 pt-3">
            <button
              type="button"
              onClick={() => setShowCliPreview((v) => !v)}
              className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#6c7f99] dark:text-slate-400 hover:text-[#0a58ca] dark:hover:text-[#0a58ca] dark:text-sky-300"
            >
              <Terminal className="h-3.5 w-3.5" />
              <span>{showCliPreview ? 'Sembunyikan Preview CLI' : 'Lihat Preview CLI ZTE'}</span>
            </button>
            {showCliPreview && (
              <pre className="mt-2 max-h-44 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-800 bg-[#0b1320] dark:bg-slate-950 p-3 font-mono text-[11px] leading-relaxed text-emerald-300">
                {generatedCli}
              </pre>
            )}
          </div>
        </form>

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#e5edf8] dark:border-slate-800 bg-slate-100/80 dark:bg-slate-950/70 px-5 py-3.5">
          <button
            type="button"
            onClick={() => {
              const target = onu;
              onClose();
              onOpenFullForm(target);
            }}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#6c7f99] dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            <span>Form Lengkap</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-xs font-medium text-[#475569] dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white"
            >
              Batal
            </button>
            <button
              type="button"
              disabled={submitting || checkingPon || isPppoeMissing}
              onClick={() => handleSubmit()}
              title={
                isPppoeMissing
                  ? 'Isi PPPoE Username & Password terlebih dahulu'
                  : 'Eksekusi Authorize ke OLT (Ctrl+Enter)'
              }
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Zap className="h-3.5 w-3.5" />
              <span>Authorize Now</span>
              <span className="hidden font-mono text-[10px] text-sky-700 dark:text-sky-200 sm:inline">
                (Ctrl+↵)
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
