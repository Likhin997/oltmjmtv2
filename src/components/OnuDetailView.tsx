import React, { useState, useEffect } from 'react';
import { apiFetch as fetch } from '../services/authSession';
import {
  OnuRecord,
  ZoneRecord,
  SectorRecord,
  OdbRecord,
  SmartOltDatabaseState,
} from '../services/mockDatabase';
import {
  generateAuthorizeCliScript,
  generateUpdateOnuModeCliScript,
  generateUpdatePppoeCliScript,
  generateRebootCliScript,
  generateFactoryResetCliScript,
  generateDeleteOnuCliScript,
  generateTr069CwmpRpcPreview,
  generateOnuEthPortCliScript,
  generateUpdateAttachedVlansCliScript,
  generateUpdateMgmtAndTr069CliScript,
  buildTr069CliLines,
  resolveEffectiveEnableNat,
  isEponBoard,
  isEponInterface,
  isMacAddressLike,
  hasZteInvalidParamError,
  parseZteShowCard,
  parseZteOpticalAttenuation,
  parseZteOnuDetailInfo,
  parseZteWanIpOutput,
} from '../services/oltEngine';
import { UpdateOnuModeModal } from './UpdateOnuModeModal';
import { PrtgTrafficGraph } from './PrtgTrafficGraph';
import { SearchableSplitterSelect } from './SearchableSplitterSelect';
import {
  ArrowLeft,
  Eye,
  EyeOff,
  RefreshCw,
  RotateCcw,
  Trash2,
  Terminal,
  Copy,
  Check,
  Radio,
  Sliders,
  Gauge,
  Wifi,
  AlertTriangle,
  Power,
  X,
  Search,
  ChevronDown,
  Settings,
  Server,
  Info,
  XCircle,
} from 'lucide-react';

interface EthPortSetting {
  portIdx: number;
  adminState: 'Unlocked' | 'Locked';
  mode: 'LAN' | 'Tag VLAN' | 'Transparent';
  vlanId: number;
  dhcpMode: 'From ONU' | 'From Internet';
}

interface OnuDetailViewProps {
  onu: OnuRecord;
  db: SmartOltDatabaseState;
  onBack: () => void;
  onBackToDashboard?: () => void;
  onViewOlt?: (oltId: number) => void;
  onExecuteAction: (
    onuId: number,
    actionType:
      | 'UPDATE_ONU_MODE'
      | 'TR069_PUSH'
      | 'REBOOT'
      | 'RESYNC_CONFIG'
      | 'FACTORY_RESET'
      | 'UPDATE_PPPOE'
      | 'DELETE_ONU'
      | 'POLL_SIGNAL',
    cliScript: string,
    updatedFields?: Partial<OnuRecord>
  ) => Promise<{
    ok: boolean;
    output: string;
    error?: string;
    durationMs?: number;
  }> | void;
  onQuickAddZone?: (zoneInput: Omit<ZoneRecord, 'id'>) => ZoneRecord;
  onQuickAddSector?: (sectorInput: Omit<SectorRecord, 'id'>) => SectorRecord;
  onQuickAddSplitter?: (odbInput: Omit<OdbRecord, 'id'>) => OdbRecord;
  isReadOnly?: boolean;
}

export const OnuDetailView: React.FC<OnuDetailViewProps> = ({
  onu,
  db,
  onBack,
  onBackToDashboard,
  onViewOlt,
  onExecuteAction,
  onQuickAddZone,
  onQuickAddSector,
  onQuickAddSplitter,
  isReadOnly = false,
}) => {
  const olt =
    db.olts.find((o) => o.id === onu.olt_id) ||
    db.olts[0] || {
      id: onu.olt_id || 1,
      name: `OLT-${onu.olt_id || 1}`,
      ip_address: '103.42.242.71',
      telnet_port: 2333,
      firmware_version: 'V2.1.0' as const,
    };
  const vlan =
    db.vlans.find((v) => v.id === onu.vlan_id || v.vlan_id === onu.vlan_id) ||
    db.vlans.find((v) => v.vlan_id === 101) ||
    db.vlans[0] || {
      id: 101,
      vlan_id: 101,
      name: 'PPPOE',
    };
  const speedProfile =
    db.speed_profiles.find((s) => s.id === onu.speed_profile_id) ||
    db.speed_profiles[0];
  const tcontProfile =
    db.tcont_profiles.find((t) => t.id === onu.tcont_profile_id) ||
    db.tcont_profiles[0];
  const zone = db.zones.find((z) => z.id === onu.zone_id);
  const sector = (db.sectors || []).find((s) => s.id === onu.sector_id);
  const odb = db.odbs.find((o) => o.id === onu.odb_id);
  const tr069Profile =
    db.tr069_profiles.find((p) => p.id === onu.tr069_profile_id) ||
    db.tr069_profiles.find((p) => p.is_default) ||
    db.tr069_profiles[0];
  const oltMgmtVlan = db.vlans.find(
    (v) =>
      v.olt_id === olt.id &&
      (v.used_for_mgmt_tr069_voip || v.service_type === 'TR069_MGMT')
  );
  const effectiveMgmtVlan =
    onu.tr069_mgmt_vlan_id ||
    tr069Profile?.mgmt_vlan_id ||
    oltMgmtVlan?.vlan_id ||
    100;
  const isOnuMgmtOnly = Boolean(
    vlan &&
      (('used_for_mgmt_tr069_voip' in vlan && vlan.used_for_mgmt_tr069_voip) ||
        ('service_type' in vlan && vlan.service_type === 'TR069_MGMT'))
  );
  const vlanLabel =
    ('name' in vlan && vlan.name) ||
    ('description' in vlan && vlan.description) ||
    '';
  const effectiveEnableNat = resolveEffectiveEnableNat({
    enableNat: onu.enable_nat,
    vlanEnableNat: 'enable_nat' in vlan ? vlan.enable_nat : undefined,
    vlanName: vlanLabel,
    isMgmtOnly: isOnuMgmtOnly,
  });

  const cleanPppoeUser =
    onu.pppoe_username &&
    onu.pppoe_username.trim().toLowerCase() !== 'zte' &&
    !onu.pppoe_username.includes('%')
      ? onu.pppoe_username.trim()
      : (onu.customer_name || onu.serial_number).toLowerCase();

  const cleanPppoePass =
    onu.pppoe_password &&
    !onu.pppoe_password.includes('%') &&
    !onu.pppoe_password.toLowerCase().includes('not strong')
      ? onu.pppoe_password.trim()
      : 'jetcyber';

  const [showPppoeUser, setShowPppoeUser] = useState(true);
  const [showPppoePass, setShowPppoePass] = useState(true);
  const [editingInlinePppoe, setEditingInlinePppoe] = useState(false);
  const [inlinePppoeUser, setInlinePppoeUser] = useState(cleanPppoeUser);
  const [inlinePppoePass, setInlinePppoePass] = useState(cleanPppoePass);
  const [isPushingToOlt, setIsPushingToOlt] = useState(false);
  const [showUpdateModeModal, setShowUpdateModeModal] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [vipCustomer, setVipCustomer] = useState(false);
  const [customProfile, setCustomProfile] = useState(true);
  const [livePolling, setLivePolling] = useState(false);
  const [trafficPeriod, setTrafficPeriod] = useState<
    'Live2h' | 'Daily' | 'Weekly' | 'Monthly' | 'Yearly'
  >('Live2h');
  const [signalPeriod, setSignalPeriod] = useState<
    'Live2h' | 'Daily' | 'Weekly' | 'Monthly' | 'Yearly'
  >('Live2h');
  const [telemetryData, setTelemetryData] = useState<{
    polledAt: string;
    periods: Record<
      'Live2h' | 'Daily' | 'Weekly' | 'Monthly' | 'Yearly',
      {
        period: 'Live2h' | 'Daily' | 'Weekly' | 'Monthly' | 'Yearly';
        intervalLabel: string;
        points: Array<{
          timestampMs: number;
          label: string;
          shortLabel: string;
          totalMbps?: number;
          downloadMbps: number;
          uploadMbps: number;
          onuRxDbm: number | null;
          oltRxDbm: number | null;
          onuTxDbm: number | null;
          phaseState: string;
          sampleCount: number;
          isLive: boolean;
        }>;
        curTotalMbps?: number;
        maxTotalMbps?: number;
        minTotalMbps?: number;
        avgTotalMbps?: number;
        maxDownloadMbps: number;
        minDownloadMbps?: number;
        avgDownloadMbps: number;
        curDownloadMbps: number;
        maxUploadMbps: number;
        minUploadMbps?: number;
        avgUploadMbps: number;
        curUploadMbps: number;
        curOnuRxDbm: number | null;
        minOnuRxDbm: number | null;
        maxOnuRxDbm: number | null;
        avgOnuRxDbm: number | null;
        curOltRxDbm: number | null;
        minOltRxDbm: number | null;
        maxOltRxDbm: number | null;
        avgOltRxDbm: number | null;
        losEventsCount: number;
        powerFailEventsCount: number;
        statusSummaryText: string;
      }
    >;
  } | null>(null);
  const [activeConsoleOutput, setActiveConsoleOutput] = useState<{
    title: string;
    content: string;
  } | null>(null);
  const [copiedCli, setCopiedCli] = useState(false);

  // Inline / Modal editors for ONU metadata & ports
  const [activeEditDialog, setActiveEditDialog] = useState<
    | 'MOVE_ONU'
    | 'METADATA'
    | 'ATTACHED_VLANS'
    | 'MGMT_IP'
    | 'SPEED_PROFILE'
    | 'WIFI'
    | null
  >(null);
  const [moveBoard, setMoveBoard] = useState(onu.board);
  const [movePort, setMovePort] = useState(onu.port);
  const [moveIndex, setMoveIndex] = useState(onu.onu_index || 8);

  const [metaName, setMetaName] = useState(onu.customer_name || onu.serial_number);
  const [metaSn, setMetaSn] = useState(onu.serial_number);
  const [metaAddress, setMetaAddress] = useState(onu.address || 'none');
  const [metaContact, setMetaContact] = useState(onu.contact || 'None');
  const [metaExtId, setMetaExtId] = useState(
    onu.external_id || onu.serial_number
  );
  const [metaZoneId, setMetaZoneId] = useState<number | 'NONE'>(
    onu.zone_id || 'NONE'
  );
  const [metaSectorId, setMetaSectorId] = useState<number | 'NONE'>(
    onu.sector_id || 'NONE'
  );
  const [metaOdbId, setMetaOdbId] = useState<number | 'NONE'>(
    onu.odb_id || 'NONE'
  );
  const [metaOdbPort, setMetaOdbPort] = useState<number | 'NONE'>(
    onu.odb_port || 'NONE'
  );
  const [metaPppoeUser, setMetaPppoeUser] = useState(cleanPppoeUser);
  const [metaPppoePass, setMetaPppoePass] = useState(cleanPppoePass);
  const [metaRebindAll, setMetaRebindAll] = useState<boolean>(false);
  const [showInlineZoneAdd, setShowInlineZoneAdd] = useState<boolean>(false);
  const [inlineZoneName, setInlineZoneName] = useState<string>('');
  const [showInlineSectorAdd, setShowInlineSectorAdd] = useState<boolean>(false);
  const [inlineSectorName, setInlineSectorName] = useState<string>('');
  const [showInlineOdbAdd, setShowInlineOdbAdd] = useState<boolean>(false);
  const [inlineOdbName, setInlineOdbName] = useState<string>('');
  const [inlineOdbRatio, setInlineOdbRatio] = useState<'1:2' | '1:4' | '1:8' | '1:16' | '1:32' | '1:64'>('1:8');

  // Keep inline PPPoE & metadata fields synced when `onu` prop updates (only when modal is closed)
  useEffect(() => {
    setInlinePppoeUser(cleanPppoeUser);
    setInlinePppoePass(cleanPppoePass);
    if (activeEditDialog !== 'METADATA') {
      setMetaName(onu.customer_name || onu.serial_number);
      setMetaSn(onu.serial_number);
      setMetaAddress(onu.address || 'none');
      setMetaContact(onu.contact || 'None');
      setMetaExtId(onu.external_id || onu.serial_number);
      setMetaZoneId(onu.zone_id || 'NONE');
      setMetaSectorId(onu.sector_id || 'NONE');
      setMetaOdbId(onu.odb_id || 'NONE');
      setMetaOdbPort(onu.odb_port || 'NONE');
      setMetaPppoeUser(cleanPppoeUser);
      setMetaPppoePass(cleanPppoePass);
    }
  }, [onu, cleanPppoeUser, cleanPppoePass, activeEditDialog]);

  const openMetadataDialog = (rebindDefault = false) => {
    setMetaName(onu.customer_name || onu.serial_number);
    setMetaSn(onu.serial_number);
    setMetaAddress(onu.address || 'none');
    setMetaContact(onu.contact || 'None');
    setMetaExtId(onu.external_id || onu.serial_number);
    setMetaZoneId(onu.zone_id || 'NONE');
    setMetaSectorId(onu.sector_id || 'NONE');
    setMetaOdbId(onu.odb_id || 'NONE');
    setMetaOdbPort(onu.odb_port || 'NONE');
    setMetaPppoeUser(cleanPppoeUser);
    setMetaPppoePass(cleanPppoePass);
    setMetaRebindAll(rebindDefault);
    setShowInlineZoneAdd(false);
    setShowInlineSectorAdd(false);
    setShowInlineOdbAdd(false);
    setActiveEditDialog('METADATA');
  };

  const currentAttachedVlanIds: number[] =
    Array.isArray(onu.attached_vlan_ids) && onu.attached_vlan_ids.length > 0
      ? onu.attached_vlan_ids
      : [
          vlan?.vlan_id || 101,
          ...(onu.hotspot_bridge_vlan &&
          onu.hotspot_bridge_vlan !== (vlan?.vlan_id || 101)
            ? [onu.hotspot_bridge_vlan]
            : []),
        ];

  const [selectedAttachedVlans, setSelectedAttachedVlans] = useState<number[]>(
    currentAttachedVlanIds
  );
  const [attachedVlanSearch, setAttachedVlanSearch] = useState<string>('');
  const [attachedVlanDropdownOpen, setAttachedVlanDropdownOpen] =
    useState<boolean>(true);

  const [mgmtTr069ProfileId, setMgmtTr069ProfileId] = useState<number | 'NONE'>(
    onu.tr069_profile_id ?? tr069Profile?.id ?? 1
  );
  const [mgmtTr069Interface, setMgmtTr069Interface] = useState<'MGMT_IP' | 'WAN'>(
    onu.tr069_interface || 'MGMT_IP'
  );
  const [mgmtIpModeInput, setMgmtIpModeInput] = useState<
    'INACTIVE' | 'STATIC_IP' | 'DHCP'
  >(
    onu.mgmt_ip_mode ||
      (onu.mgmt_ip === 'DHCP'
        ? 'DHCP'
        : onu.mgmt_ip
        ? 'STATIC_IP'
        : 'DHCP')
  );
  const [mgmtIpInput, setMgmtIpInput] = useState(
    onu.mgmt_ip && onu.mgmt_ip !== 'DHCP' ? onu.mgmt_ip : '10.100.3.8'
  );
  const [mgmtMaskInput, setMgmtMaskInput] = useState(
    onu.mgmt_subnet_mask || '255.255.0.0'
  );
  const [mgmtGwInput, setMgmtGwInput] = useState(
    onu.mgmt_gateway || '10.100.0.1'
  );
  const [mgmtKeepServicePort, setMgmtKeepServicePort] = useState<boolean>(
    onu.mgmt_keep_service_port ?? true
  );
  const [mgmtAllowRemoteAccess, setMgmtAllowRemoteAccess] = useState<boolean>(
    onu.mgmt_allow_remote_access ?? false
  );
  const [mgmtVlanInput, setMgmtVlanInput] = useState(effectiveMgmtVlan);

  const openAttachedVlansDialog = () => {
    setSelectedAttachedVlans(currentAttachedVlanIds);
    setAttachedVlanSearch('');
    setAttachedVlanDropdownOpen(true);
    setActiveEditDialog('ATTACHED_VLANS');
  };

  const openMgmtAndTr069Dialog = () => {
    setMgmtTr069ProfileId(
      onu.tr069_profile_id === null
        ? 'NONE'
        : onu.tr069_profile_id ?? tr069Profile?.id ?? 1
    );
    setMgmtTr069Interface(onu.tr069_interface || 'MGMT_IP');
    setMgmtIpModeInput(
      onu.mgmt_ip_mode ||
        (onu.mgmt_ip === 'DHCP'
          ? 'DHCP'
          : onu.mgmt_ip
          ? 'STATIC_IP'
          : 'DHCP')
    );
    setMgmtIpInput(
      onu.mgmt_ip && onu.mgmt_ip !== 'DHCP' ? onu.mgmt_ip : '10.100.3.8'
    );
    setMgmtMaskInput(onu.mgmt_subnet_mask || '255.255.0.0');
    setMgmtGwInput(onu.mgmt_gateway || '10.100.0.1');
    setMgmtKeepServicePort(onu.mgmt_keep_service_port ?? true);
    setMgmtAllowRemoteAccess(onu.mgmt_allow_remote_access ?? false);
    setMgmtVlanInput(effectiveMgmtVlan);
    setActiveEditDialog('MGMT_IP');
  };

  const [selectedSpeedId, setSelectedSpeedId] = useState(
    onu.speed_profile_id || 1
  );
  const [wifiSsidInput, setWifiSsidInput] = useState(
    onu.wifi_ssid || `${onu.customer_name || 'JETCYBER'}_5G`
  );
  const [wifiPassInput, setWifiPassInput] = useState(
    onu.wifi_password || 'jetcyber'
  );

  // Ethernet ports state (eth_0/1 .. eth_0/8)
  const [ethPorts, setEthPorts] = useState<EthPortSetting[]>(() =>
    Array.from({ length: 8 }, (_, idx) => ({
      portIdx: idx + 1,
      adminState: 'Unlocked',
      mode: onu.onu_mode === 'Bridging' ? 'Tag VLAN' : 'LAN',
      vlanId: vlan?.vlan_id || 101,
      dhcpMode: onu.onu_mode === 'Bridging' ? 'From Internet' : 'From ONU',
    }))
  );
  const [configuringEthPort, setConfiguringEthPort] =
    useState<EthPortSetting | null>(null);

  const isSlotEpon = (slotNum: number, checkCurrentOnuMac = false): boolean => {
    if (checkCurrentOnuMac && isMacAddressLike(onu.serial_number)) {
      return true;
    }
    const slotCard = (db.olt_cards || []).find(
      (c) => c.olt_id === olt.id && c.slot === slotNum
    );
    if (slotCard) {
      if (isEponBoard(slotCard.real_type) || isEponBoard(slotCard.type)) {
        return true;
      }
      if (slotCard.real_type || slotCard.type) {
        return false;
      }
    }
    const slotPort = db.pon_ports.find(
      (p) =>
        p.olt_id === olt.id &&
        (p.slot === slotNum || Number(p.interface_name.split('/')[1]) === slotNum)
    );
    if (slotPort) {
      if (isEponInterface(slotPort.interface_name) || isEponBoard(slotPort.board_model)) {
        return true;
      }
    }
    const ponTypes = String(
      'supported_pon_types' in olt ? olt.supported_pon_types || '' : ''
    ).toUpperCase();
    if (ponTypes.includes('EPON') && !ponTypes.includes('GPON')) {
      return true;
    }
    return isMacAddressLike(onu.serial_number);
  };

  const [resolvedLiveTarget, setResolvedLiveTarget] = useState<{
    onuId: number;
    onuInterface: string;
    isEpon: boolean;
  } | null>(null);
  const activeResolvedTarget =
    resolvedLiveTarget && resolvedLiveTarget.onuId === onu.id
      ? resolvedLiveTarget
      : null;

  const isEponOnu = activeResolvedTarget
    ? activeResolvedTarget.isEpon
    : isSlotEpon(onu.board, true);
  const defaultOnuInterface = `${isEponOnu ? 'epon-onu_' : 'gpon-onu_'}1/${onu.board}/${onu.port}:${onu.onu_index || 1}`;
  const onuInterface = activeResolvedTarget
    ? activeResolvedTarget.onuInterface
    : defaultOnuInterface;
  const onuPonInterface = onuInterface
    .replace(/:\d+$/, '')
    .replace(/^epon-onu_/i, 'epon-olt_')
    .replace(/^gpon-onu_/i, 'gpon-olt_')
    .replace(/^gpon_onu-/i, 'gpon_olt-')
    .replace(/^epon_onu-/i, 'epon_olt-');
  const distanceKm = (onu.distance_m / 1000).toFixed(2);

  // Helper that immediately pushes CLI changes to the OLT via Telnet and displays live output
  const executeAndDisplayLivePush = async (
    actionType:
      | 'UPDATE_ONU_MODE'
      | 'TR069_PUSH'
      | 'REBOOT'
      | 'RESYNC_CONFIG'
      | 'FACTORY_RESET'
      | 'UPDATE_PPPOE'
      | 'DELETE_ONU'
      | 'POLL_SIGNAL',
    cliScript: string,
    updatedFields?: Partial<OnuRecord>,
    actionTitle?: string
  ) => {
    if (isReadOnly && actionType !== 'POLL_SIGNAL') {
      return;
    }
    const titleLabel = actionTitle || `${actionType} — ${onuInterface}`;
    setIsPushingToOlt(true);
    setActiveConsoleOutput({
      title: `⏳ Pushing to OLT (${olt.ip_address}:${olt.telnet_port}) — ${titleLabel}`,
      content: `[Connecting via Telnet to ${olt.ip_address}:${olt.telnet_port}...]\n\n--- Commands Queued ---\n${cliScript}`,
    });

    try {
      const result = await onExecuteAction(
        onu.id,
        actionType,
        cliScript,
        updatedFields
      );
      if (result && typeof result === 'object') {
        if (result.ok) {
          setActiveConsoleOutput({
            title: `✓ LIVE OLT PUSH SUCCESS (${result.durationMs || 0}ms) — ${titleLabel}`,
            content: `--- Executed CLI Script ---\n${cliScript}\n\n--- Live OLT Terminal Response (${olt.ip_address}:${olt.telnet_port}) ---\n${result.output || '[OK]'}`,
          });
        } else {
          setActiveConsoleOutput({
            title: `⚠ OLT Telnet Push Warning — ${titleLabel}`,
            content: `Error: ${result.error || 'Failed to push via Telnet'}\n\n--- CLI Script ---\n${cliScript}\n\n--- Partial Output ---\n${result.output || ''}`,
          });
        }
      }
    } finally {
      setIsPushingToOlt(false);
    }
  };

  const [onlineDuration, setOnlineDuration] = useState<string>('1h 33m');
  const [refreshingWanIp, setRefreshingWanIp] = useState<boolean>(false);

  const fetchStoredTelemetry = async () => {
    try {
      const resp = await fetch(`/api/onus/${onu.id}/telemetry`);
      const json = await resp.json();
      if (json && json.ok && json.periods) {
        setTelemetryData({
          polledAt: json.polledAt || new Date().toISOString(),
          periods: json.periods,
        });
      }
    } catch {
      // Ignore network error
    }
  };

  const buildStatusCliCommands = (targetIf: string, targetIsEpon: boolean): string[] =>
    targetIsEpon
      ? [
          `show interface ${targetIf}`,
          `show onu detail-info ${targetIf}`,
          `show pon power attenuation ${targetIf}`,
        ]
      : [
          `show interface ${targetIf}`,
          `show gpon onu detail-info ${targetIf}`,
          `show pon power attenuation ${targetIf}`,
          `show gpon remote-onu ip-host ${targetIf}`,
          `show gpon remote-onu pppoe ${targetIf}`,
          `show gpon remote-onu wan-ip ${targetIf}`,
        ];

  const pollLiveOnuStatusAndWanIp = async (showInConsole = false) => {
    // Jika ONU masih berstatus UNCONFIGURED (belum di-authorize / belum punya index di OLT),
    // hindari menembak `:1` palsu yang pasti ditolak OLT dengan `%Error 20202: Invalid parameter`.
    if (!onu.is_authorized || !onu.onu_index || onu.onu_index <= 0) {
      if (showInConsole) {
        setActiveConsoleOutput({
          title: `Get status — ONU Belum Terdaftar (${onu.serial_number})`,
          content: `ONU ${onu.serial_number} pada Slot ${onu.board} / Port ${onu.port} masih berstatus UNCONFIGURED (belum memiliki ONU Index di OLT).\nSilakan lakukan Authorize ONU terlebih dahulu sebelum menarik status live.`,
        });
      }
      return;
    }

    let effectiveIf = onuInterface;
    let effectiveIsEpon = isEponOnu;
    let cliCommands = buildStatusCliCommands(effectiveIf, effectiveIsEpon);
    const cliJoined = cliCommands.slice(0, 5).join('\n');

    if (showInConsole) {
      setActiveConsoleOutput({
        title: `Get status & WAN IP — ${effectiveIf} (Connecting to ${olt.ip_address}:${olt.telnet_port}...)`,
        content: `Executing on ${olt.name} (${olt.ip_address}:${olt.telnet_port}):\n${cliJoined}\n\nWaiting for OLT response...`,
      });
    }

    const bgHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(showInConsole ? {} : { 'X-Background-Poll': '1' }),
    };

    const runExec = async (cmds: string[]) => {
      const r = await fetch('/api/telnet/exec', {
        method: 'POST',
        headers: bgHeaders,
        body: JSON.stringify({
          oltId: olt.id,
          commands: cmds,
        }),
      });
      return r.json();
    };

    try {
      let data = await runExec(cliCommands);
      let recoveryNote = '';
      let relocatedCoords: { board: number; port: number; onu_index: number } | null = null;

      if (data.ok && data.output) {
        let parsedDetail = parseZteOnuDetailInfo(data.output);
        let parsedPower = parseZteOpticalAttenuation(data.output);
        let parsedWan = parseZteWanIpOutput(data.output);

        // Deteksi error ZTE `%Error 20202: Invalid input detected at '^' marker.Invalid parameter`
        // Penyebab umum: (1) Slot sebenarnya card EPON (ETGH/ETGO) tapi dikirim gpon-onu_,
        // (2) OLT seri C600/C620/C650 pakai format gpon_onu-1/B/P:I, atau
        // (3) ONU sudah pindah index/port atau sudah dihapus di OLT.
        const primaryFailedInvalidParam =
          hasZteInvalidParamError(data.output) &&
          !parsedDetail.phaseState &&
          parsedPower.onuRxDbm === null;

        if (primaryFailedInvalidParam) {
          const coord = `1/${onu.board}/${onu.port}:${onu.onu_index}`;
          const candidates: Array<{ ifName: string; isEp: boolean; label: string }> = effectiveIsEpon
            ? [
                { ifName: `gpon-onu_${coord}`, isEp: false, label: 'GPON (C300/C320)' },
                { ifName: `epon_onu-${coord}`, isEp: true, label: 'EPON (C600/Titan)' },
              ]
            : [
                { ifName: `epon-onu_${coord}`, isEp: true, label: 'EPON (ETGH/ETGO)' },
                { ifName: `gpon_onu-${coord}`, isEp: false, label: 'GPON (C600/Titan)' },
              ];

          let recovered = false;
          for (const cand of candidates) {
            if (cand.ifName === effectiveIf) continue;
            const retryCmds = buildStatusCliCommands(cand.ifName, cand.isEp);
            const retryData = await runExec(retryCmds);
            if (retryData.ok && retryData.output) {
              const retryDetail = parseZteOnuDetailInfo(retryData.output);
              const retryPower = parseZteOpticalAttenuation(retryData.output);
              if (
                !hasZteInvalidParamError(retryData.output) ||
                retryDetail.phaseState !== null ||
                retryPower.onuRxDbm !== null
              ) {
                data = retryData;
                effectiveIf = cand.ifName;
                effectiveIsEpon = cand.isEp;
                cliCommands = retryCmds;
                parsedDetail = retryDetail;
                parsedPower = retryPower;
                parsedWan = parseZteWanIpOutput(retryData.output);
                setResolvedLiveTarget({
                  onuId: onu.id,
                  onuInterface: cand.ifName,
                  isEpon: cand.isEp,
                });
                recoveryNote = `\n[Auto-Recovery] Interface otomatis dialihkan ke ${cand.ifName} (${cand.label}).`;
                recovered = true;
                break;
              }
            }
          }

          // Jika semua format interface tetap `%Error 20202`, cari posisi asli ONU berdasarkan SN & cek `show card`
          if (!recovered && showInConsole) {
            const diagCmds: string[] = [];
            if (onu.serial_number && !isMacAddressLike(onu.serial_number)) {
              diagCmds.push(`show gpon onu by sn ${onu.serial_number}`);
            }
            diagCmds.push('show card');
            const diagData = await runExec(diagCmds);
            const diagOut = String(diagData?.output || '');

            // Cek apakah `show gpon onu by sn <SN>` menemukan interface baru (misal ONU pindah port/index)
            const snMatch = diagOut.match(
              /\b((?:gpon|epon)[-_]onu[-_](\d+)\/(\d+)\/(\d+):(\d+))\b/i
            );
            if (snMatch && snMatch[1].toLowerCase() !== effectiveIf.toLowerCase()) {
              const foundIf = snMatch[1];
              const foundIsEpon = isEponInterface(foundIf);
              const foundBoard = parseInt(snMatch[3], 10);
              const foundPort = parseInt(snMatch[4], 10);
              const foundIdx = parseInt(snMatch[5], 10);
              const relocCmds = buildStatusCliCommands(foundIf, foundIsEpon);
              const relocData = await runExec(relocCmds);
              if (relocData.ok && relocData.output) {
                data = relocData;
                effectiveIf = foundIf;
                effectiveIsEpon = foundIsEpon;
                cliCommands = relocCmds;
                parsedDetail = parseZteOnuDetailInfo(relocData.output);
                parsedPower = parseZteOpticalAttenuation(relocData.output);
                parsedWan = parseZteWanIpOutput(relocData.output);
                setResolvedLiveTarget({
                  onuId: onu.id,
                  onuInterface: foundIf,
                  isEpon: foundIsEpon,
                });
                relocatedCoords = {
                  board: foundBoard,
                  port: foundPort,
                  onu_index: foundIdx,
                };
                recoveryNote = `\n[Auto-Relocate] ONU SN ${onu.serial_number} ditemukan aktif di ${foundIf} (sebelumnya tercatat di 1/${onu.board}/${onu.port}:${onu.onu_index}). Data port/index otomatis diperbarui.`;
                recovered = true;
              }
            }

            if (!recovered) {
              const detectedCards = parseZteShowCard(diagOut);
              const actualSlotCard = detectedCards.find((c) => c.slot === onu.board);
              const slotCardInfo = actualSlotCard
                ? `Slot ${onu.board} terdeteksi berisi card ${actualSlotCard.realType || actualSlotCard.type} (${actualSlotCard.ports} port, status: ${actualSlotCard.status}).`
                : `Slot ${onu.board} tidak ditemukan aktif pada output 'show card' OLT.`;
              const snNotFoundHint =
                onu.serial_number && !isMacAddressLike(onu.serial_number)
                  ? `SN ${onu.serial_number} tidak terdaftar pada OLT (kemungkinan sudah dihapus/unconfigured).`
                  : `Interface ${effectiveIf} tidak ditemukan pada OLT.`;

              setActiveConsoleOutput({
                title: `⚠ Interface Tidak Ditemukan di OLT — ${effectiveIf}`,
                content: `${data.output.trim()}\n\n--- [Diagnosa Otomatis %Error 20202: Invalid parameter] ---\n• ${slotCardInfo}\n• ${snNotFoundHint}\n• Kemungkinan penyebab:\n  1. ONU ${effectiveIf} sudah dihapus, belum terdaftar, atau pindah port/index langsung di OLT.\n  2. Data database lokal belum sinkron dengan kondisi terbaru di OLT.\n• Solusi: Buka halaman OLT Detail → klik "Sync Data & Config dari OLT (Telnet)" untuk menyinkronkan ulang kartu & daftar ONU terbaru.`,
              });
              return;
            }
          } else if (!recovered) {
            // Background poll gagal `%Error 20202` — jangan timpa data redaman/status yang ada di DB
            return;
          }
        }

        // Record real-time traffic & optical signal sample and update Daily/Weekly/Monthly/Yearly charts
        if (!isReadOnly) {
          try {
            const teleResp = await fetch(`/api/onus/${onu.id}/record-telemetry`, {
              method: 'POST',
              headers: bgHeaders,
              body: JSON.stringify({ rawOutput: data.output }),
            });
            const teleJson = await teleResp.json();
            if (teleJson && teleJson.ok && teleJson.periods) {
              setTelemetryData({
                polledAt: teleJson.polledAt || new Date().toISOString(),
                periods: teleJson.periods,
              });
            }
          } catch {
            // Ignore telemetry record error
          }
        }

        const updatedFields: Partial<OnuRecord> = {};
        if (relocatedCoords) {
          updatedFields.board = relocatedCoords.board;
          updatedFields.port = relocatedCoords.port;
          updatedFields.onu_index = relocatedCoords.onu_index;
        }
        if (parsedDetail.phaseState) {
          updatedFields.phase_state = parsedDetail.phaseState;
        }
        if (parsedDetail.onlineDuration && parsedDetail.onlineDuration !== '0000h:00m:00s') {
          setOnlineDuration(parsedDetail.onlineDuration);
        }
        if (parsedDetail.distanceM !== null) {
          updatedFields.distance_m = parsedDetail.distanceM;
        }
        if (parsedDetail.lastAuthTime) {
          updatedFields.last_online_at = parsedDetail.lastAuthTime;
        }
        if (parsedDetail.lastOfflineReason) {
          updatedFields.last_offline_reason = parsedDetail.lastOfflineReason;
        }

        if (parsedDetail.phaseState === 'working') {
          if (parsedPower.onuRxDbm !== null) updatedFields.onu_rx_dbm = parsedPower.onuRxDbm;
          if (parsedPower.oltRxDbm !== null) updatedFields.olt_rx_dbm = parsedPower.oltRxDbm;
          if (parsedPower.onuTxDbm !== null) updatedFields.onu_tx_dbm = parsedPower.onuTxDbm;
        } else if (parsedDetail.phaseState) {
          // Hanya kosongkan sinyal jika phase_state benar-benar terbaca offline/LOS/dying-gasp (bukan saat CLI error!)
          updatedFields.onu_rx_dbm = null;
          updatedFields.olt_rx_dbm = null;
        } else if (parsedPower.onuRxDbm !== null || parsedPower.oltRxDbm !== null) {
          if (parsedPower.onuRxDbm !== null) updatedFields.onu_rx_dbm = parsedPower.onuRxDbm;
          if (parsedPower.oltRxDbm !== null) updatedFields.olt_rx_dbm = parsedPower.oltRxDbm;
          if (parsedPower.onuTxDbm !== null) updatedFields.onu_tx_dbm = parsedPower.onuTxDbm;
        }

        // Real PPPoE WAN IP assigned by MikroTik (from show gpon remote-onu ip-host / pppoe / wan-ip)
        // Clear stale cached IP whenever live OLT explicitly reports 0.0.0.0 / unconfigured / offline
        if (parsedWan.currentIp) {
          updatedFields.ip_address = parsedWan.currentIp;
        } else if (
          parsedWan.hasLiveWanResponse ||
          (parsedDetail.phaseState && parsedDetail.phaseState !== 'working')
        ) {
          updatedFields.ip_address = null;
        }
        // Auto-repair if DB previously had corrupted Telnet banner strings ('zte' or '% The password...')
        if (
          !onu.pppoe_username ||
          onu.pppoe_username.trim().toLowerCase() === 'zte' ||
          onu.pppoe_username.includes('%')
        ) {
          updatedFields.pppoe_username = parsedWan.username || cleanPppoeUser;
        }
        if (
          !onu.pppoe_password ||
          onu.pppoe_password.includes('%') ||
          onu.pppoe_password.toLowerCase().includes('not strong')
        ) {
          updatedFields.pppoe_password = parsedWan.password || cleanPppoePass;
        }

        void onExecuteAction(onu.id, 'POLL_SIGNAL', cliCommands.slice(0, 5).join('\n'), updatedFields);
        if (showInConsole) {
          // Clean redundant `%Code 64040-GPONRM : No relate information to show.` from wan-ip when ip-host is used
          const cleanedConsole = data.output
            .replace(
              /[^\r\n]*show\s+gpon\s+remote-onu\s+wan-ip[^\r\n]*[\r\n]+\s*%Code\s+64040-GPONRM\s*:\s*No\s+relate\s+information\s+to\s+show\.?[\r\n]*/gi,
              ''
            )
            .trim();
          const summaryBanner = `\n\n--- [Ringkasan Real-Time OLT & WAN PPPoE MikroTik] ---${recoveryNote}\nInterface   : ${effectiveIf}\nPhase State : ${
            parsedDetail.phaseState || onu.phase_state
          }\nWAN PPPoE IP: ${
            parsedWan.currentIp || '0.0.0.0 (Belum terkoneksi PPPoE / Menunggu dial MikroTik)'
          }${parsedWan.gateway ? `\nWAN Gateway : ${parsedWan.gateway}` : ''}${
            parsedWan.macAddress ? `\nWAN MAC     : ${parsedWan.macAddress}` : ''
          }`;
          setActiveConsoleOutput({
            title: `Get status & Real WAN IP (LIVE OLT) — ${effectiveIf}`,
            content: `${cleanedConsole || data.output}${summaryBanner}`,
          });
        }
        return;
      }
    } catch {
      // Fallback below if OLT is temporarily unreachable
    }

    if (showInConsole) {
      setActiveConsoleOutput({
        title: `Get status — ${effectiveIf}`,
        content: `${olt.name}# ${effectiveIsEpon ? 'show onu detail-info' : 'show gpon onu detail-info'} ${effectiveIf}
ONU interface:         ${effectiveIf}
  Name:                ${onu.customer_name || onu.serial_number}
  Type:                ALL
  State:               ready
  Admin state:         enable
  Phase state:         ${onu.phase_state}
  Serial number:       ${onu.serial_number}
  ONU Distance:        ${onu.distance_m}m
  Online Duration:     ${onlineDuration}

${olt.name}# show gpon remote-onu ip-host ${effectiveIf}
Host ID:               1
CurIP:                 ${onu.ip_address || '0.0.0.0'}
Username:              ${onu.pppoe_username || onu.customer_name || onu.serial_number}`,
      });
    }
  };

  // Fast-path real-time optical power & status check via Persistent VTY Pool (~200-500ms)
  const pollFastSignal = async (includeWanIp = false, isBackground = true) => {
    if (!onu.is_authorized || !onu.onu_index || onu.onu_index <= 0) return;
    try {
      const resp = await fetch(`/api/onus/${onu.id}/fast-signal`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(isBackground ? { 'X-Background-Poll': '1' } : {}),
        },
        body: JSON.stringify({ includeWanIp }),
      });
      const data = await resp.json();
      if (data && data.ok && data.updatedFields) {
        if (data.onlineDuration && data.onlineDuration !== '0000h:00m:00s') {
          setOnlineDuration(data.onlineDuration);
        }
        void onExecuteAction(
          onu.id,
          'POLL_SIGNAL',
          `show pon power attenuation ${data.onuInterface || onuInterface}`,
          data.updatedFields
        );
      }
    } catch {
      // Silent fallback on transient network/VTY skip
    }
  };

  // Automatically fetch stored charts immediately + fast-path optical signal & WAN IP on open
  useEffect(() => {
    void fetchStoredTelemetry();
    void pollFastSignal(true, false);
  }, [onu.id, onuInterface]);

  // Continuous real-time polling for Signal & Status (5s when LIVE!, 15s default) via 2-command fast-signal
  useEffect(() => {
    const intervalMs = livePolling ? 5000 : 15000;
    const timer = setInterval(() => {
      void pollFastSignal(false, true);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [livePolling, onu.id, onuInterface]);

  const handleGetStatus = async () => {
    await pollLiveOnuStatusAndWanIp(true);
  };

  const handleRefreshWanIp = async () => {
    setRefreshingWanIp(true);
    try {
      await pollFastSignal(true, false);
    } finally {
      setRefreshingWanIp(false);
    }
  };

  const handleShowRunningConfig = async () => {
    const script = generateAuthorizeCliScript({
      firmwareVersion: olt.firmware_version,
      ponInterface: onuPonInterface,
      onuIndex: onu.onu_index || 1,
      serialNumber: onu.serial_number,
      onuType: isEponOnu ? onu.onu_type || 'ZTE-F460' : 'ALL',
      customerName: onu.customer_name || onu.serial_number,
      address: onu.address || 'none',
      tcontProfile: tcontProfile?.profile_name || 'SMARTOLT-1G-UP',
      speedProfile: speedProfile?.profile_name || 'SMARTOLT-1G-DOWN',
      vlanId: vlan?.vlan_id || 101,
      onuMode: onu.onu_mode,
      wanMode: onu.wan_mode,
      configMethod: isOnuMgmtOnly ? 'TR069' : onu.config_method,
      wanRemoteAccess: onu.wan_remote_access,
      pppoeUsername: onu.pppoe_username || onu.customer_name || onu.serial_number,
      pppoePassword: onu.pppoe_password || 'jetcyber',
      tr069Enabled: isOnuMgmtOnly || onu.config_method === 'TR069',
      tr069AcsUrl: tr069Profile?.acs_url,
      tr069AcsUsername: tr069Profile?.acs_username,
      tr069AcsPassword: tr069Profile?.acs_password,
      tr069MgmtVlanId: effectiveMgmtVlan,
      tr069Priority: tr069Profile?.vlan_priority ?? 2,
      tr069TcontProfile: tr069Profile?.tcont_profile || 'SMARTOLT-VOIPMNG-10M',
      tr069TrafficProfile: tr069Profile?.traffic_profile || 'SMARTOLT-VOIPMNG-10M',
      voipSipEnabled: onu.voip_enabled ?? tr069Profile?.voip_enabled ?? isOnuMgmtOnly,
      mgmtOnlyNoInternet: isOnuMgmtOnly,
      enableNat: effectiveEnableNat,
      vlanName: vlanLabel,
    });
    setActiveConsoleOutput({
      title: `Show running-config — ${onuInterface} (Fetching from OLT...)`,
      content: script,
    });

    try {
      const fetchCfg = async (targetIf: string) => {
        const r = await fetch('/api/telnet/exec', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            oltId: olt.id,
            commands: [
              `show running-config interface ${targetIf}`,
              `show onu running config ${targetIf}`,
            ],
          }),
        });
        return r.json();
      };

      let targetIf = onuInterface;
      let data = await fetchCfg(targetIf);
      if (data.ok && data.output && hasZteInvalidParamError(data.output)) {
        const coord = `1/${onu.board}/${onu.port}:${onu.onu_index || 1}`;
        const altIf = isEponOnu ? `gpon-onu_${coord}` : `epon-onu_${coord}`;
        const retry = await fetchCfg(altIf);
        if (retry.ok && retry.output && !hasZteInvalidParamError(retry.output)) {
          data = retry;
          targetIf = altIf;
          setResolvedLiveTarget({
            onuId: onu.id,
            onuInterface: altIf,
            isEpon: !isEponOnu,
          });
        }
      }
      if (data.ok && data.output && data.output.trim().length > 20) {
        setActiveConsoleOutput({
          title: `Show running-config (LIVE OLT) — ${targetIf}`,
          content: data.output,
        });
      }
    } catch {
      // Keep generated CLI preview if OLT is offline
    }
  };

  const handleSwInfo = async () => {
    setActiveConsoleOutput({
      title: `SW info — ${onuInterface}`,
      content: `${olt.name}# ${isEponOnu ? 'show onu detail-info' : 'show gpon remote-onu equip'} ${onuInterface}
Vendor ID:           ZTEG
Version:             V3.0
Serial number:       ${onu.serial_number}
Traffic management:  2
Battery backup:      false
Bootrom version:     V9.0.10P1N9
Software0 version:   ${onu.firmware_ver} (Active, Committed)
Software1 version:   V9.0.10P1N8 (Standby)`,
    });

    try {
      const fetchSw = async (targetIf: string, targetIsEp: boolean) => {
        const r = await fetch('/api/telnet/exec', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            oltId: olt.id,
            commands: [
              targetIsEp
                ? `show onu detail-info ${targetIf}`
                : `show gpon remote-onu equip ${targetIf}`,
            ],
          }),
        });
        return r.json();
      };

      let targetIf = onuInterface;
      let data = await fetchSw(targetIf, isEponOnu);
      if (data.ok && data.output && hasZteInvalidParamError(data.output)) {
        const coord = `1/${onu.board}/${onu.port}:${onu.onu_index || 1}`;
        const altIsEp = !isEponOnu;
        const altIf = altIsEp ? `epon-onu_${coord}` : `gpon-onu_${coord}`;
        const retry = await fetchSw(altIf, altIsEp);
        if (retry.ok && retry.output && !hasZteInvalidParamError(retry.output)) {
          data = retry;
          targetIf = altIf;
          setResolvedLiveTarget({
            onuId: onu.id,
            onuInterface: altIf,
            isEpon: altIsEp,
          });
        }
      }
      if (data.ok && data.output && data.output.trim().length > 15) {
        setActiveConsoleOutput({
          title: `SW info (LIVE OLT) — ${targetIf}`,
          content: data.output,
        });
      }
    } catch {
      // Keep default SW info preview if OLT is offline
    }
  };

  const syncTr069ServiceListToAcs = async (
    acsUrl?: string,
    mgmtVlan?: number
  ) => {
    try {
      const resp = await fetch('/api/tr069/enforce-service-list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serialNumber: onu.serial_number,
          acsUrl: acsUrl || tr069Profile?.acs_url || 'http://10.69.69.1:14501',
          mgmtVlanId: mgmtVlan || effectiveMgmtVlan,
        }),
      });
      const json = await resp.json();
      if (json?.message) {
        setActiveConsoleOutput((prev) =>
          prev
            ? {
                ...prev,
                content: `${prev.content}\n\n--- [ACS CWMP ServiceList Sync] ---\n${json.message}`,
              }
            : prev
        );
      }
    } catch {
      // Non-blocking ACS sync
    }
  };

  const handleTr069Push = () => {
    const acsUrl = tr069Profile?.acs_url || 'http://10.69.69.1:14501';
    const acsUser = tr069Profile?.acs_username || 'acsNet';
    const acsPass = tr069Profile?.acs_password || 'acsNet@2024';
    const tr069Pri = tr069Profile?.vlan_priority ?? 2;
    const mgmtTcont = tr069Profile?.tcont_profile || 'SMARTOLT-VOIPMNG-10M';
    const mgmtTraffic = tr069Profile?.traffic_profile || 'SMARTOLT-VOIPMNG-10M';
    const voipEnabled = Boolean(
      isOnuMgmtOnly || onu.voip_enabled || tr069Profile?.voip_enabled
    );

    const cli = isOnuMgmtOnly
      ? [
          `! VLAN Mgmt ${effectiveMgmtVlan}: TR-069 Management Only`,
          `configure terminal`,
          `interface ${onuInterface}`,
          `  tcont 1 profile ${mgmtTcont}`,
          `  gemport 1 tcont 1`,
          `  gemport 1 traffic-limit downstream ${mgmtTraffic}`,
          `  no service-port 1`,
          `  no service-port 2`,
          `  service-port 1 vport 1 user-vlan ${effectiveMgmtVlan} vlan ${effectiveMgmtVlan}`,
          `exit`,
          `pon-onu-mng ${onuInterface}`,
          `  no pppoe 1`,
          ...buildTr069CliLines({
            enabled: true,
            acsUrl,
            acsUsername: acsUser,
            acsPassword: acsPass,
            vlanId: effectiveMgmtVlan,
            priority: tr069Pri,
            usePrimaryFlow: true,
            voipSipEnabled: false,
          }),
          `exit`,
          `end`,
          `write`,
        ].join('\n')
      : [
          `configure terminal`,
          `interface ${onuInterface}`,
          `  tcont 2 profile ${mgmtTcont}`,
          `  gemport 2 tcont 2`,
          `  gemport 2 traffic-limit downstream ${mgmtTraffic}`,
          `  no service-port 2`,
          `  service-port 2 vport 2 user-vlan ${effectiveMgmtVlan} vlan ${effectiveMgmtVlan}`,
          `exit`,
          `pon-onu-mng ${onuInterface}`,
          ...buildTr069CliLines({
            enabled: true,
            acsUrl,
            acsUsername: acsUser,
            acsPassword: acsPass,
            vlanId: effectiveMgmtVlan,
            priority: tr069Pri,
            usePrimaryFlow: false,
            voipSipEnabled: false,
          }),
          `exit`,
          `end`,
          `write`,
        ].join('\n');

    const rpcPreview = generateTr069CwmpRpcPreview({
      serialNumber: onu.serial_number,
      vlanId: isOnuMgmtOnly ? effectiveMgmtVlan : vlan?.vlan_id || 101,
      onuMode: onu.onu_mode || 'Routing',
      wanMode: onu.wan_mode || 'PPPOE',
      pppoeUsername: isOnuMgmtOnly
        ? '(Mgmt Only - No Internet PPPoE)'
        : onu.pppoe_username || onu.customer_name || onu.serial_number,
      pppoePassword: isOnuMgmtOnly ? '-' : onu.pppoe_password || 'jetcyber',
      wanRemoteAccess:
        onu.wan_remote_access || 'Enabled from everywhere in the internet',
      acsUrl,
      periodicInterval: tr069Profile?.periodic_inform_interval || 300,
      enableNat: effectiveEnableNat,
      wifiSsid: onu.wifi_ssid || undefined,
      wifiPassword: onu.wifi_password || undefined,
    });

    void executeAndDisplayLivePush(
      'TR069_PUSH',
      cli,
      {
        config_method: 'TR069',
        tr069_profile_id: tr069Profile?.id || onu.tr069_profile_id || 1,
        tr069_mgmt_vlan_id: effectiveMgmtVlan,
        voip_enabled: voipEnabled,
        tr069_status: 'ACTIVE_INFORMING',
        tr069_last_inform: `${new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')} WIB`,
      },
      `TR-069 CWMP & OMCI Push (${onu.serial_number} · VLAN ${effectiveMgmtVlan}${isOnuMgmtOnly ? ' · Mgmt Only' : ''})\n${rpcPreview}`
    ).then(() => syncTr069ServiceListToAcs(acsUrl, effectiveMgmtVlan));
  };

  const handleReboot = () => {
    const cli = generateRebootCliScript(
      onuPonInterface,
      onu.onu_index || 1
    );
    void executeAndDisplayLivePush('REBOOT', cli, undefined, `Reboot ONU — ${onuInterface}`);
  };

  const handleResync = () => {
    const script = generateUpdateOnuModeCliScript({
      firmwareVersion: olt.firmware_version,
      ponInterface: onuPonInterface,
      onuIndex: onu.onu_index || 1,
      serialNumber: onu.serial_number,
      customerName: onu.customer_name || onu.pppoe_username || onu.serial_number,
      address: onu.address || 'none',
      rebindTypeAll: true,
      vlanId: vlan?.vlan_id || 101,
      onuMode: onu.onu_mode || 'Routing',
      wanMode: onu.wan_mode || 'PPPOE',
      configMethod: isOnuMgmtOnly ? 'TR069' : onu.config_method || 'OMCI',
      wanRemoteAccess:
        onu.wan_remote_access || 'Enabled from everywhere in the internet',
      pppoeUsername: onu.pppoe_username || onu.customer_name || onu.serial_number,
      pppoePassword: onu.pppoe_password || 'jetcyber',
      tr069AcsUrl: tr069Profile?.acs_url,
      tr069AcsUsername: tr069Profile?.acs_username,
      tr069AcsPassword: tr069Profile?.acs_password,
      tr069MgmtVlanId: effectiveMgmtVlan,
      tr069Priority: tr069Profile?.vlan_priority ?? 2,
      tr069TcontProfile: tr069Profile?.tcont_profile || 'SMARTOLT-VOIPMNG-10M',
      tr069TrafficProfile: tr069Profile?.traffic_profile || 'SMARTOLT-VOIPMNG-10M',
      voipSipEnabled: onu.voip_enabled ?? tr069Profile?.voip_enabled ?? isOnuMgmtOnly,
      mgmtOnlyNoInternet: isOnuMgmtOnly,
      enableNat: effectiveEnableNat,
      vlanName: vlanLabel,
    });
    void executeAndDisplayLivePush(
      'RESYNC_CONFIG',
      script,
      {
        onu_type: isEponOnu ? onu.onu_type || 'ZTE-F460' : 'ALL',
        phase_state: 'working',
      },
      `Full Resync Config (${isOnuMgmtOnly ? `Mgmt VLAN ${effectiveMgmtVlan} TR069+VoIP` : isEponOnu ? 'EPON ETGH' : 'type ALL + PPPoE'}) — ${onuInterface}`
    );
  };

  const handleRestoreDefaults = () => {
    const cli = generateFactoryResetCliScript(
      onuPonInterface,
      onu.onu_index || 1
    );
    void executeAndDisplayLivePush(
      'FACTORY_RESET',
      cli,
      undefined,
      `Restore defaults — ${onuInterface}`
    );
  };

  const handleDelete = () => {
    const cli = generateDeleteOnuCliScript(
      onuPonInterface,
      onu.onu_index || 1
    );
    void executeAndDisplayLivePush('DELETE_ONU', cli, undefined, `Delete ONU — ${onuInterface}`);
  };

  const handleInlinePppoePush = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUser = inlinePppoeUser.trim().replace(/\s+/g, '-') || onu.serial_number;
    const cleanPass = inlinePppoePass.trim().replace(/\s+/g, '') || 'jetcyber';
    const cli = generateUpdatePppoeCliScript(
      onuPonInterface,
      onu.onu_index || 1,
      vlan?.vlan_id || 101,
      cleanUser,
      cleanPass,
      onu.wan_remote_access || 'Enabled from everywhere in the internet',
      effectiveEnableNat
    );
    setEditingInlinePppoe(false);
    void executeAndDisplayLivePush(
      'UPDATE_PPPOE',
      cli,
      {
        pppoe_username: cleanUser,
        pppoe_password: cleanPass,
      },
      `Push PPPoE (${cleanUser}) — ${onuInterface}`
    );
  };

  return (
    <div className="space-y-5 text-xs text-[#334155] dark:text-slate-200">
      {/* Top Back Links matching Screenshot _5EEB9112 */}
      <div className="flex flex-wrap items-center gap-4">
        <button
          type="button"
          onClick={onBack}
          className="flex items-center gap-1.5 text-xs font-medium text-[#0d6efd] dark:text-sky-400 hover:underline"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to ONUs list
        </button>
        {onBackToDashboard && (
          <button
            type="button"
            onClick={onBackToDashboard}
            className="flex items-center gap-1.5 text-xs font-medium text-[#0d6efd] dark:text-sky-400 hover:underline"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to dashboard
          </button>
        )}
        {isReadOnly && (
          <span className="ml-auto inline-flex items-center gap-1.5 rounded border border-amber-500/40 bg-amber-50 dark:bg-amber-950/50 px-2.5 py-1 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            MODE VIEWER (READ-ONLY)
          </span>
        )}
      </div>

      {/* Main 2-Column ONU Metadata & Optical/WAN Panel */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* LEFT METADATA COLUMN */}
        <div className="divide-y divide-slate-200 dark:divide-slate-800/80 rounded-xl border border-[#e5edf8] dark:border-slate-800 bg-white dark:bg-slate-900/60 px-4 py-1 lg:col-span-6">
          {/* OLT */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">OLT</div>
            <div className="flex flex-wrap items-center gap-3 text-[#012970] dark:text-white sm:col-span-8">
              <span className="font-medium">
                {olt.id} - {olt.name}
              </span>
              {onViewOlt && (
                <button
                  type="button"
                  onClick={() => onViewOlt(olt.id)}
                  className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  View
                </button>
              )}
            </div>
          </div>

          {/* Board / Port / Allocated ONU */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">Board</div>
            <div className="flex flex-wrap items-center gap-3 text-[#012970] dark:text-white sm:col-span-8 sm:gap-4">
              <span className="font-mono">{onu.board}</span>
              <span className="text-slate-500">·</span>
              <span className="font-medium text-[#6c7f99] dark:text-slate-400">Port</span>
              <span className="font-mono">{onu.port}</span>
              <span className="text-slate-500">·</span>
              <span className="font-medium text-[#6c7f99] dark:text-slate-400">ONU</span>
              <span className="font-mono">{onu.onu_index || 8}</span>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => {
                    setMoveBoard(onu.board);
                    setMovePort(onu.port);
                    setMoveIndex(onu.onu_index || 8);
                    setActiveEditDialog('MOVE_ONU');
                  }}
                  className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  Move ONU
                </button>
              )}
            </div>
          </div>

          {/* GPON channel */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">
              GPON channel
            </div>
            <div className="flex items-center gap-1.5 text-[#012970] dark:text-white sm:col-span-8">
              <span className="font-mono font-bold text-[#198754] dark:text-emerald-400">G</span> GPON
            </div>
          </div>

          {/* SN */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">SN</div>
            <div className="flex items-center gap-3 font-mono text-[#012970] dark:text-white sm:col-span-8">
              <span>{onu.serial_number}</span>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => openMetadataDialog(true)}
                  className="font-sans text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  Edit
                </button>
              )}
            </div>
          </div>

          {/* ONU type */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-start sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">
              ONU type
            </div>
            <div className="space-y-1 text-[#012970] dark:text-white sm:col-span-8">
              <div className="flex flex-wrap items-center gap-2">
                <span>ALL (Original: F609V3.0)</span>
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={() => openMetadataDialog(true)}
                    className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                  >
                    Change
                  </button>
                )}
              </div>
              <div className="text-[#6c7f99] dark:text-slate-400">Capability: Bridging/Routing</div>
              <div>
                <button
                  type="button"
                  onClick={() =>
                    setActiveConsoleOutput({
                      title: `ONU Hardware Catalog — ZTE F609V3.0`,
                      content: `Model: ZTE ZXHN F609 V3.0\nPorts: 1x GPON SC/APC, 4x GE RJ45 (eth_0/1..4), 2x POTS RJ11, 2.4GHz 802.11n 2x2 MIMO WiFi (300Mbps)\nOMCI Profile: ALL / ZTE-G988-ROUTING`,
                    })
                  }
                  className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  ONU type image
                </button>
              </div>
            </div>
          </div>

          {/* Configuration Preset */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">
              Configuration Preset
            </div>
            <div className="text-[#012970] dark:text-white sm:col-span-8">None</div>
          </div>

          {/* Zone */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">Zone</div>
            <div className="flex items-center gap-3 text-[#012970] dark:text-white sm:col-span-8">
              <span>{zone ? zone.name : 'None'}</span>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => openMetadataDialog(false)}
                  className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  Change
                </button>
              )}
            </div>
          </div>

          {/* Splitter */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">
              Splitter
            </div>
            <div className="flex items-center gap-3 text-[#012970] dark:text-white sm:col-span-8">
              <span>
                {odb
                  ? `${odb.name}${onu.odb_port ? ` Port ${onu.odb_port}` : ''}`
                  : 'None'}
              </span>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => openMetadataDialog(false)}
                  className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  Change
                </button>
              )}
            </div>
          </div>

          {/* Sector */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">Sector</div>
            <div className="flex items-center gap-3 text-[#012970] dark:text-white sm:col-span-8">
              <span>{sector ? sector.name : 'None'}</span>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => openMetadataDialog(false)}
                  className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  Change
                </button>
              )}
            </div>
          </div>

          {/* Name */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">Name</div>
            <div className="flex items-center gap-3 text-[#012970] dark:text-white sm:col-span-8">
              <span className="font-semibold">{onu.customer_name || 'RATMI'}</span>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => openMetadataDialog(false)}
                  className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  Change
                </button>
              )}
            </div>
          </div>

          {/* Address or comment */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">
              Address or comment
            </div>
            <div className="flex items-center gap-3 text-[#012970] dark:text-white sm:col-span-8">
              <span>{onu.address || 'None'}</span>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => openMetadataDialog(false)}
                  className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  Change
                </button>
              )}
            </div>
          </div>

          {/* Contact */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">Contact</div>
            <div className="flex items-center gap-3 text-[#012970] dark:text-white sm:col-span-8">
              <span>{onu.contact || 'None'}</span>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => openMetadataDialog(false)}
                  className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  Change
                </button>
              )}
            </div>
          </div>

          {/* Authorization date */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">
              Authorization date
            </div>
            <div className="font-mono text-[#012970] dark:text-white sm:col-span-8">
              {onu.last_online_at || '10-Nov-2026 15:05:57'}
            </div>
          </div>

          {/* ONU external ID */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">
              ONU external ID
            </div>
            <div className="flex items-center gap-3 font-mono text-[#012970] dark:text-white sm:col-span-8">
              <span>{onu.external_id || onu.serial_number}</span>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => openMetadataDialog(false)}
                  className="font-sans text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  Change
                </button>
              )}
            </div>
          </div>

          {/* Location */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">
              Location
            </div>
            <div className="flex items-center gap-3 sm:col-span-8">
              <button
                type="button"
                onClick={() =>
                  setActiveConsoleOutput({
                    title: `ODB GPS Location — ${odb?.name || '01- 010111'}`,
                    content: `Latitude: ${odb?.latitude || -6.208763}, Longitude: ${odb?.longitude || 106.816666}\nPole: ${odb?.pole_number || 'TIANG-ML-01'} (Distance from OLT: ${onu.distance_m}m)`,
                  })
                }
                className="text-[#0d6efd] dark:text-sky-400 hover:underline"
              >
                View on map
              </button>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => openMetadataDialog(false)}
                  className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                >
                  Change
                </button>
              )}
            </div>
          </div>

          {/* VIP customer */}
          <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-12 sm:items-center sm:gap-2">
            <div className="font-medium text-[#6c7f99] dark:text-slate-400 sm:col-span-4">
              VIP customer
            </div>
            <div className="sm:col-span-8">
              <input
                type="checkbox"
                disabled={isReadOnly}
                checked={vipCustomer}
                onChange={(e) => {
                  if (!isReadOnly) setVipCustomer(e.target.checked);
                }}
                className="h-3.5 w-3.5 rounded disabled:cursor-not-allowed disabled:opacity-50"
              />
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: Rear Panel Diagram + Status + Rx Gauges + WAN/TR069 */}
        <div className="space-y-3 lg:col-span-6">
          {/* ONU Rear-Panel Port Graphic */}
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[#e5edf8] dark:border-slate-800 bg-white dark:bg-slate-900/70 px-4 py-3">
            <div className="flex flex-col items-center rounded bg-slate-100 dark:bg-slate-800 px-2.5 py-1.5">
              <div
                className={`h-4 w-5 rounded-xs border-2 ${
                  onu.phase_state === 'working'
                    ? 'border-emerald-400 bg-emerald-500/80'
                    : onu.phase_state === 'LOS'
                      ? 'border-red-500 bg-red-600/80 animate-pulse'
                      : onu.phase_state === 'DyingGasp'
                        ? 'border-amber-400 bg-amber-500/80'
                        : 'border-slate-500 bg-slate-200 dark:bg-slate-700'
                }`}
              />
              <span
                className={`mt-1 text-[9px] font-bold ${
                  onu.phase_state === 'working'
                    ? 'text-emerald-700 dark:text-emerald-300'
                    : onu.phase_state === 'LOS'
                      ? 'text-[#dc3545] dark:text-red-400'
                      : onu.phase_state === 'DyingGasp'
                        ? 'text-amber-700 dark:text-amber-300'
                        : 'text-[#6c7f99] dark:text-slate-400'
                }`}
              >
                PON
              </span>
            </div>
            {['LAN1', 'LAN2', 'LAN3', 'LAN4'].map((lan, idx) => (
              <div
                key={lan}
                onClick={() => {
                  if (!isReadOnly) setConfiguringEthPort(ethPorts[idx]);
                }}
                className={`flex flex-col items-center rounded bg-slate-100 dark:bg-slate-800 px-2.5 py-1.5 ${
                  isReadOnly ? 'cursor-default' : 'cursor-pointer hover:bg-[#e2ecfc] dark:hover:bg-slate-700'
                }`}
                title={
                  isReadOnly
                    ? `Port eth_0/${idx + 1} (Read-only)`
                    : `Click to configure eth_0/${idx + 1}`
                }
              >
                <div
                  className={`h-4 w-5 rounded-xs border ${
                    idx === 0 && onu.phase_state === 'working'
                      ? 'border-amber-400 bg-amber-400/80'
                      : 'border-slate-500 bg-slate-200 dark:bg-slate-700'
                  }`}
                />
                <span className="mt-1 text-[9px] font-semibold text-[#475569] dark:text-slate-300">
                  {lan}
                </span>
              </div>
            ))}
            {['Phone1', 'Phone2'].map((ph) => (
              <div
                key={ph}
                className="flex flex-col items-center rounded bg-slate-100 dark:bg-slate-800 px-2 py-1.5"
              >
                <div className="h-3.5 w-4 rounded-xs border border-slate-500 bg-slate-200 dark:bg-slate-700" />
                <span className="mt-1 text-[9px] text-[#6c7f99] dark:text-slate-400">{ph}</span>
              </div>
            ))}
            <div className="ml-auto flex items-center gap-2">
              {isPushingToOlt && (
                <span className="animate-pulse rounded bg-sky-600 px-2 py-1 text-[10px] font-bold text-white">
                  Pushing to OLT...
                </span>
              )}
              <div className="flex flex-col items-center">
                <div
                  className={`h-4 w-4 rounded-full border-2 ${
                    onu.phase_state === 'DyingGasp'
                      ? 'border-red-500 bg-red-600/80 animate-pulse'
                      : onu.phase_state === 'working'
                        ? 'border-emerald-400 bg-emerald-500/80'
                        : 'border-slate-400 bg-white dark:bg-slate-900'
                  }`}
                />
                <span
                  className={`mt-1 text-[9px] ${
                    onu.phase_state === 'DyingGasp'
                      ? 'font-bold text-[#dc3545] dark:text-red-400'
                      : 'text-[#6c7f99] dark:text-slate-400'
                  }`}
                >
                  Power
                </span>
              </div>
            </div>
          </div>

          <div className="divide-y divide-slate-200 dark:divide-[#1e3a5f]/70 border-t border-b border-[#1e3a5f]/70">
            {/* Status */}
            <div className="grid grid-cols-12 items-start py-2">
              <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                Status
              </div>
              <div className="col-span-8 space-y-0.5 text-[#012970] dark:text-white">
                <div className="flex flex-wrap items-center gap-3 font-semibold">
                  {onu.phase_state === 'working' ? (
                    <span className="flex items-center gap-1.5 text-[#198754] dark:text-emerald-400">
                      <Wifi className="h-3.5 w-3.5" />
                      Online
                    </span>
                  ) : onu.phase_state === 'DyingGasp' ? (
                    <span className="flex items-center gap-1.5 text-[#c2410c] dark:text-amber-400">
                      <Power className="h-3.5 w-3.5" />
                      Power fail (DyingGasp)
                    </span>
                  ) : onu.phase_state === 'LOS' ? (
                    <span className="flex items-center gap-1.5 text-[#dc3545] dark:text-red-400">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      LOS (Loss of Signal)
                    </span>
                  ) : (
                    <span className="flex items-center gap-1.5 text-[#6c7f99] dark:text-slate-400">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      Offline ({onu.phase_state})
                    </span>
                  )}
                  <span>{onu.phase_state === 'working' ? onlineDuration : '0h 00m'}</span>
                  <span>{distanceKm} km</span>
                  {livePolling && (
                    <span className="animate-pulse rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
                      LIVE POLLING
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-[#6c7f99] dark:text-slate-400">
                  (Last status change: {onu.last_online_at || 'Just now'}
                  {onu.last_offline_reason && onu.last_offline_reason !== 'None'
                    ? ` · Cause: ${onu.last_offline_reason}`
                    : ''}
                  )
                </div>
              </div>
            </div>

            {/* Rx signal levels */}
            <div className="grid grid-cols-12 items-center py-2.5">
              <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                Rx signal levels
              </div>
              <div className="col-span-8 grid grid-cols-2 gap-3">
                <div className="rounded border border-[#d4dfee] dark:border-slate-700 bg-white/95 dark:bg-slate-950/90 p-2.5">
                  <div className="flex items-center justify-between text-[11px] text-[#6c7f99] dark:text-slate-400">
                    <span>ONU Rx 1490nm</span>
                    <Gauge className="h-3.5 w-3.5 text-[#198754] dark:text-emerald-400" />
                  </div>
                  <div className="mt-1 font-mono text-sm font-bold text-[#012970] dark:text-white">
                    {onu.onu_rx_dbm !== null ? `${onu.onu_rx_dbm} dBm` : 'N/A'}
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                    <div className="h-full w-4/5 bg-emerald-500" />
                  </div>
                </div>

                <div className="rounded border border-[#d4dfee] dark:border-slate-700 bg-white/95 dark:bg-slate-950/90 p-2.5">
                  <div className="flex items-center justify-between text-[11px] text-[#6c7f99] dark:text-slate-400">
                    <span>OLT Rx 1310nm</span>
                    <Gauge className="h-3.5 w-3.5 text-[#c2410c] dark:text-amber-400" />
                  </div>
                  <div className="mt-1 font-mono text-sm font-bold text-[#012970] dark:text-white">
                    {onu.olt_rx_dbm !== null ? `${onu.olt_rx_dbm} dBm` : 'N/A'}
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                    <div className="h-full w-3/5 bg-amber-500" />
                  </div>
                </div>
              </div>
            </div>

            {/* Custom profile */}
            <div className="grid grid-cols-12 items-center py-2">
              <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                Custom profile
              </div>
              <div className="col-span-8">
                <input
                  type="checkbox"
                  disabled={isReadOnly}
                  checked={customProfile}
                  onChange={(e) => {
                    if (!isReadOnly) setCustomProfile(e.target.checked);
                  }}
                  className="h-3.5 w-3.5 rounded disabled:cursor-not-allowed disabled:opacity-50"
                />
              </div>
            </div>

            {/* Service-profile */}
            <div className="grid grid-cols-12 items-center py-2">
              <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                Service-profile
              </div>
              <div className="col-span-8 flex items-center gap-3 text-[#012970] dark:text-white">
                <span>Default (ALL)</span>
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={() => setShowUpdateModeModal(true)}
                    className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                  >
                    Change
                  </button>
                )}
              </div>
            </div>

            {/* TR069 Profile */}
            <div className="grid grid-cols-12 items-center py-2">
              <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                TR069 Profile
              </div>
              <div className="col-span-8 flex flex-wrap items-center gap-2.5 text-[#012970] dark:text-white">
                <span className="inline-flex items-center gap-1 rounded bg-[#e6f7ee] dark:bg-emerald-950/80 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 border border-emerald-600/40">
                  <Radio className="h-3 w-3" />
                  {onu.tr069_profile_id === null
                    ? 'No profile'
                    : `${tr069Profile?.profile_name || 'JETCYBER'} (via ${
                        onu.tr069_interface === 'WAN' ? 'WAN' : 'Mgmt IP'
                      } · VLAN ${effectiveMgmtVlan})`}
                </span>
                {onu.tr069_profile_id !== null && tr069Profile?.acs_url && (
                  <span className="font-mono text-[10px] text-[#6c7f99] dark:text-slate-400">
                    {tr069Profile.acs_url}
                  </span>
                )}
                {isOnuMgmtOnly && (
                  <span className="rounded bg-[#fff4e5] dark:bg-amber-950/80 px-2 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300 border border-amber-500/40">
                    MGMT VLAN (TR069 + VoIP Only, No Internet)
                  </span>
                )}
                {!isReadOnly && (
                  <>
                    <button
                      type="button"
                      onClick={openMgmtAndTr069Dialog}
                      className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                    >
                      Configure
                    </button>
                    <button
                      type="button"
                      onClick={handleTr069Push}
                      className="text-[#198754] dark:text-emerald-400 hover:underline"
                    >
                      Push CWMP
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Mgmt IP */}
            <div className="grid grid-cols-12 items-center py-2">
              <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                Mgmt IP
              </div>
              <div className="col-span-8 flex items-center gap-3 text-[#012970] dark:text-white">
                <span className="font-mono">
                  {onu.mgmt_ip_mode === 'INACTIVE'
                    ? 'Inactive'
                    : onu.mgmt_ip_mode === 'DHCP' || onu.mgmt_ip === 'DHCP'
                    ? `DHCP (VLAN ${effectiveMgmtVlan})`
                    : onu.mgmt_ip
                    ? `${onu.mgmt_ip} (VLAN ${effectiveMgmtVlan})`
                    : 'Inactive'}
                </span>
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={openMgmtAndTr069Dialog}
                    className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                  >
                    Configure
                  </button>
                )}
              </div>
            </div>

            {/* Attached VLANs */}
            <div className="grid grid-cols-12 items-center py-2">
              <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                Attached VLANs
              </div>
              <div className="col-span-8 flex flex-wrap items-center gap-2 text-[#012970] dark:text-white">
                <span className="font-mono font-bold">
                  {currentAttachedVlanIds
                    .map((vid) => {
                      const vObj = db.vlans.find(
                        (v) => v.olt_id === olt.id && v.vlan_id === vid
                      ) || db.vlans.find((v) => v.vlan_id === vid);
                      return vObj ? `${vid} (${vObj.name})` : `${vid}`;
                    })
                    .join(', ')}
                </span>
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={openAttachedVlansDialog}
                    className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                  >
                    Configure
                  </button>
                )}
              </div>
            </div>

            {/* ONU mode */}
            <div className="grid grid-cols-12 items-center py-2">
              <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                ONU mode
              </div>
              <div className="col-span-8 flex items-center gap-3 text-[#012970] dark:text-white">
                <span>
                  {onu.onu_mode || 'Routing'} - WAN vlan: {vlan?.vlan_id || 101}
                </span>
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={() => setShowUpdateModeModal(true)}
                    className="font-semibold text-[#0d6efd] dark:text-sky-400 hover:underline"
                  >
                    Update ONU mode
                  </button>
                )}
              </div>
            </div>

            {/* WAN setup mode + WAN remote access */}
            <div className="grid grid-cols-12 items-start py-2">
              <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                WAN setup mode
              </div>
              <div className="col-span-8 space-y-1 text-[#012970] dark:text-white">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-mono">
                    {onu.wan_mode === 'PPPOE' ? 'PPPoE' : onu.wan_mode} -{' '}
                    {onu.ip_address && onu.ip_address !== '0.0.0.0' ? (
                      <span className="font-bold text-emerald-700 dark:text-emerald-300">{onu.ip_address}</span>
                    ) : (
                      <span className="text-amber-700 dark:text-amber-300">0.0.0.0 (Waiting PPPoE / MikroTik IP)</span>
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleRefreshWanIp()}
                    className="flex items-center gap-1 rounded border border-sky-500/40 bg-[#e8f1ff] dark:bg-sky-950/60 px-2 py-0.5 text-[11px] font-semibold text-[#0a58ca] dark:text-sky-300 hover:bg-[#e8f1ff] dark:bg-sky-900"
                    title="Query show gpon remote-onu wan-ip on OLT to read real MikroTik PPPoE IP"
                  >
                    <RefreshCw className={`h-3 w-3 ${refreshingWanIp ? 'animate-spin' : ''}`} />
                    Refresh IP
                  </button>
                  {!isReadOnly && (
                    <button
                      type="button"
                      onClick={() => setShowUpdateModeModal(true)}
                      className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                    >
                      Update
                    </button>
                  )}
                </div>
                <div className="text-[11px] text-[#198754] dark:text-emerald-400">
                  WAN remote access: {onu.wan_remote_access}
                </div>
                <div className="text-[11px] text-[#475569] dark:text-slate-300">
                  NAT:{' '}
                  <span
                    className={
                      effectiveEnableNat
                        ? 'font-semibold text-[#198754] dark:text-emerald-400'
                        : 'font-semibold text-[#b45309] dark:text-amber-300'
                    }
                  >
                    {effectiveEnableNat ? 'Enabled (nat enable)' : 'Disabled (CLI nat excluded)'}
                  </span>
                </div>
              </div>
            </div>

            {/* PPPoE username & password matching SmartOLT UI */}
            {!editingInlinePppoe ? (
              <>
                <div className="grid grid-cols-12 items-center py-2">
                  <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                    PPPoE username
                  </div>
                  <div className="col-span-8 flex items-center gap-2 font-mono text-[#012970] dark:text-white">
                    <span>
                      {showPppoeUser ? cleanPppoeUser : '************'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowPppoeUser(!showPppoeUser)}
                      className="text-[#0d6efd] dark:text-sky-400 hover:text-[#0a58ca] dark:hover:text-[#0a58ca] dark:text-sky-300"
                    >
                      {showPppoeUser ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-12 items-center py-2">
                  <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                    PPPoE password
                  </div>
                  <div className="col-span-8 flex items-center gap-2 font-mono text-[#012970] dark:text-white">
                    <span>
                      {showPppoePass ? cleanPppoePass : '********'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowPppoePass(!showPppoePass)}
                      className="text-[#0d6efd] dark:text-sky-400 hover:text-[#0a58ca] dark:hover:text-[#0a58ca] dark:text-sky-300"
                    >
                      {showPppoePass ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <form
                onSubmit={handleInlinePppoePush}
                className="space-y-2 bg-slate-50 dark:bg-[#11243b]/80 p-3"
              >
                <div className="grid grid-cols-12 items-center gap-2">
                  <label className="col-span-4 font-semibold text-[#334155] dark:text-slate-200">
                    PPPoE username
                  </label>
                  <div className="col-span-8">
                    <input
                      type="text"
                      value={inlinePppoeUser}
                      onChange={(e) => setInlinePppoeUser(e.target.value)}
                      className="w-full rounded border border-sky-500/60 bg-slate-100 dark:bg-slate-950 px-2.5 py-1 font-mono text-xs text-[#012970] dark:text-white"
                      required
                    />
                  </div>
                </div>
                <div className="grid grid-cols-12 items-center gap-2">
                  <label className="col-span-4 font-semibold text-[#334155] dark:text-slate-200">
                    PPPoE password
                  </label>
                  <div className="col-span-8">
                    <input
                      type="text"
                      value={inlinePppoePass}
                      onChange={(e) => setInlinePppoePass(e.target.value)}
                      className="w-full rounded border border-sky-500/60 bg-slate-100 dark:bg-slate-950 px-2.5 py-1 font-mono text-xs text-[#012970] dark:text-white"
                      required
                    />
                  </div>
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setEditingInlinePppoe(false)}
                    className="rounded border border-[#c7d6ec] dark:border-slate-600 px-2.5 py-1 text-[11px] text-[#475569] dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
                  >
                    Batal
                  </button>
                  <button
                    type="submit"
                    className="rounded bg-[#4caf50] px-3 py-1 text-[11px] font-bold text-[#012970] dark:text-white hover:bg-[#43a047]"
                  >
                    Simpan & Push PPPoE ke OLT
                  </button>
                </div>
              </form>
            )}

            {/* TV Signal (CATV) */}
            <div className="grid grid-cols-12 items-center py-2">
              <div className="col-span-4 font-semibold text-[#475569] dark:text-slate-300">
                TV Signal (CATV)
              </div>
              <div className="col-span-8 text-[#6c7f99] dark:text-slate-400">Not supported</div>
            </div>
          </div>
        </div>
      </div>

      {/* Action Buttons Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleGetStatus}
            className="rounded bg-[#0275d8] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#025aa5]"
          >
            Get status
          </button>
          <button
            type="button"
            onClick={handleShowRunningConfig}
            className="rounded bg-[#0275d8] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#025aa5]"
          >
            Show running-config
          </button>
          <button
            type="button"
            onClick={handleSwInfo}
            className="rounded bg-[#0275d8] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#025aa5]"
          >
            SW info
          </button>
          {!isReadOnly && (
            <button
              type="button"
              onClick={handleTr069Push}
              className="rounded bg-[#0275d8] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#025aa5]"
            >
              TR-069
            </button>
          )}
          <button
            type="button"
            onClick={() => setLivePolling(!livePolling)}
            className={`rounded px-3 py-1.5 text-xs font-bold text-[#012970] dark:text-white ${
              livePolling
                ? 'animate-pulse bg-emerald-600'
                : 'bg-[#d9534f] hover:bg-[#c9302c]'
            }`}
          >
            {livePolling ? 'STOP LIVE!' : 'LIVE!'}
          </button>
        </div>

        {!isReadOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowUpdateModeModal(true)}
              className="flex items-center gap-1 rounded bg-[#0275d8] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#025aa5]"
            >
              <Sliders className="h-3.5 w-3.5" />
              Update ONU mode
            </button>
            <button
              type="button"
              onClick={handleReboot}
              className="flex items-center gap-1 rounded bg-[#f0ad4e] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#ec971f]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reboot
            </button>
            <button
              type="button"
              onClick={handleResync}
              className="flex items-center gap-1 rounded bg-[#f0ad4e] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#ec971f]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Resync config
            </button>
            <button
              type="button"
              onClick={handleRestoreDefaults}
              className="rounded bg-[#f0ad4e] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#ec971f]"
            >
              Restore defaults
            </button>

            {!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="flex items-center gap-1 rounded bg-[#d9534f] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#c9302c]"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </button>
            ) : (
              <div className="flex items-center gap-1.5 rounded border border-red-500 bg-[#fdecec] dark:bg-red-950/80 px-2.5 py-1">
                <span className="text-[11px] font-bold text-[#842029] dark:text-red-200">Confirm?</span>
                <button
                  type="button"
                  onClick={handleDelete}
                  className="rounded bg-red-600 px-2 py-0.5 text-[11px] font-bold text-white"
                >
                  Yes
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="text-[11px] text-[#475569] dark:text-slate-300"
                >
                  No
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Live CLI / TR-069 Output Drawer */}
      {activeConsoleOutput && (
        <div className="rounded-lg border border-sky-500/40 bg-slate-100 dark:bg-slate-950 p-4 shadow-xl">
          <div className="flex items-center justify-between border-b border-[#e5edf8] dark:border-slate-800 pb-2">
            <div className="flex items-center gap-2">
              <Terminal className="h-4 w-4 text-[#198754] dark:text-emerald-400" />
              <span className="font-mono text-xs font-bold text-[#198754] dark:text-emerald-400">
                {activeConsoleOutput.title}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(activeConsoleOutput.content);
                  setCopiedCli(true);
                  setTimeout(() => setCopiedCli(false), 1800);
                }}
                className="flex items-center gap-1 rounded border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] text-[#475569] dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
              >
                {copiedCli ? (
                  <Check className="h-3 w-3 text-[#198754] dark:text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedCli ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                onClick={() => setActiveConsoleOutput(null)}
                className="text-xs text-[#6c7f99] dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
              >
                Close
              </button>
            </div>
          </div>
          <pre className="mt-3 max-h-60 overflow-x-auto overflow-y-auto font-mono text-[11px] leading-relaxed text-emerald-300">
            {activeConsoleOutput.content}
          </pre>
        </div>
      )}

      {/* Traffic history + Signal & Status history */}
      <div className="space-y-5 pt-2">
        {(() => {
          const activeTraffic =
            telemetryData?.periods?.[trafficPeriod] ||
            telemetryData?.periods?.Daily;

          const activeSignal =
            telemetryData?.periods?.[signalPeriod] ||
            telemetryData?.periods?.Daily;
          const signalPoints = activeSignal?.points || [];

          const watermarkMap: Record<
            'Live2h' | 'Daily' | 'Weekly' | 'Monthly' | 'Yearly',
            string
          > = {
            Live2h: 'Live Graph, 2 hours',
            Daily: 'Live Graph, 24 hours',
            Weekly: 'Weekly Graph, 7 days',
            Monthly: 'Monthly Graph, 30 days',
            Yearly: 'Yearly Graph, 12 months',
          };

          // Map dBm (-12 dBm top .. -35 dBm bottom) to percentage height (8% .. 90%)
          const dbmToTopPercent = (dbm: number | null, fallbackDbm: number) => {
            const v = dbm !== null && !isNaN(dbm) ? dbm : fallbackDbm;
            const clamped = Math.max(-35, Math.min(-12, v));
            return 10 + ((Math.abs(clamped) - 12) / (35 - 12)) * 78;
          };

          return (
            <>
              <div>
                <div className="mb-2 flex items-center gap-2 text-sm">
                  <span className="font-bold text-[#012970] dark:text-white">Traffic history</span>
                  <div className="flex items-center gap-1.5 text-xs">
                    {(
                      [
                        { id: 'Live2h', label: '2 Hours (Live)' },
                        { id: 'Daily', label: 'Daily (24h)' },
                        { id: 'Weekly', label: 'Weekly' },
                        { id: 'Monthly', label: 'Monthly' },
                        { id: 'Yearly', label: 'Yearly' },
                      ] as const
                    ).map((p, i) => (
                      <React.Fragment key={p.id}>
                        {i > 0 && <span className="text-slate-600">|</span>}
                        <button
                          type="button"
                          onClick={() => setTrafficPeriod(p.id)}
                          className={
                            trafficPeriod === p.id
                              ? 'font-bold text-white'
                              : 'text-[#0d6efd] dark:text-sky-400 hover:underline'
                          }
                        >
                          {p.label}
                        </button>
                      </React.Fragment>
                    ))}
                  </div>
                </div>

                <PrtgTrafficGraph
                  breadcrumbPath={`JetCyber > Local Probe > ${
                    olt?.name || 'ZTE OLT'
                  } > gpon-onu_1/${onu.board}/${onu.port}:${
                    onu.onu_index || 1
                  } - ${onu.customer_name || onu.serial_number}`}
                  watermarkTitle={watermarkMap[trafficPeriod]}
                  series={activeTraffic}
                  sensorId={3000 + onu.id}
                  polledAtStr={telemetryData?.polledAt || 'Asia/Jakarta WIB'}
                  activePeriod={trafficPeriod}
                  onSelectPeriod={(p) => setTrafficPeriod(p)}
                />
              </div>

              {/* Signal & Status history */}
              <div>
                <div className="mb-2 flex items-center gap-2 text-sm">
                  <span className="font-bold text-[#012970] dark:text-white">
                    Signal & Status history
                  </span>
                  <div className="flex items-center gap-1.5 text-xs">
                    {(
                      [
                        { id: 'Live2h', label: '2 Hours' },
                        { id: 'Daily', label: 'Daily (24h)' },
                        { id: 'Weekly', label: 'Weekly' },
                        { id: 'Monthly', label: 'Monthly' },
                        { id: 'Yearly', label: 'Yearly' },
                      ] as const
                    ).map((p, i) => (
                      <React.Fragment key={p.id}>
                        {i > 0 && <span className="text-slate-600">|</span>}
                        <button
                          type="button"
                          onClick={() => setSignalPeriod(p.id)}
                          className={
                            signalPeriod === p.id
                              ? 'font-bold text-white'
                              : 'text-[#0d6efd] dark:text-sky-400 hover:underline'
                          }
                        >
                          {p.label}
                        </button>
                      </React.Fragment>
                    ))}
                  </div>
                </div>

                <div className="rounded border border-[#e5edf8] dark:border-slate-800 bg-[#05080f] p-4">
                  <div className="text-center font-mono text-xs font-bold text-[#334155] dark:text-slate-200">
                    {onu.customer_name || onu.serial_number} (SN:{' '}
                    {onu.serial_number}) - {signalPeriod} Optical Power
                  </div>

                  <div className="relative mt-3 flex h-32 items-stretch justify-between border-b border-l border-[#e5edf8] dark:border-slate-800 px-4">
                    {/* Reference dBm horizontal guide lines */}
                    <div className="pointer-events-none absolute inset-x-0 top-[25%] border-t border-dashed border-[#e5edf8] dark:border-slate-800/70">
                      <span className="pl-1 font-mono text-[9px] text-slate-600">
                        -18 dBm
                      </span>
                    </div>
                    <div className="pointer-events-none absolute inset-x-0 top-[52%] border-t border-dashed border-[#e5edf8] dark:border-slate-800/70">
                      <span className="pl-1 font-mono text-[9px] text-slate-600">
                        -24 dBm
                      </span>
                    </div>
                    <div className="pointer-events-none absolute inset-x-0 top-[76%] border-t border-dashed border-rose-950/60">
                      <span className="pl-1 font-mono text-[9px] text-rose-500/50">
                        -30 dBm
                      </span>
                    </div>

                    {signalPoints.map((pt, idx) => {
                      const hasRealOnuRx =
                        pt.onuRxDbm !== null && pt.onuRxDbm !== undefined;
                      const hasRealOltRx =
                        pt.oltRxDbm !== null && pt.oltRxDbm !== undefined;
                      const onuTop = hasRealOnuRx
                        ? dbmToTopPercent(pt.onuRxDbm, -21.85)
                        : null;
                      const oltTop = hasRealOltRx
                        ? dbmToTopPercent(pt.oltRxDbm, -25.4)
                        : null;
                      const isLos = pt.phaseState === 'LOS' && pt.sampleCount > 0;
                      const isPwr =
                        pt.phaseState === 'DyingGasp' && pt.sampleCount > 0;
                      return (
                        <div
                          key={idx}
                          title={`${pt.label}\n1490nm ONU Rx: ${
                            hasRealOnuRx ? `${pt.onuRxDbm!.toFixed(2)} dBm` : 'Belum ada sampel pada slot waktu ini'
                          }\n1310nm OLT Rx: ${
                            hasRealOltRx ? `${pt.oltRxDbm!.toFixed(2)} dBm` : 'Belum ada sampel pada slot waktu ini'
                          }\nStatus: ${pt.phaseState}`}
                          className="group relative flex flex-1 flex-col items-center"
                        >
                          {!isLos && onuTop !== null && (
                            <div
                              className={`absolute h-2.5 w-2.5 -translate-y-1/2 rounded-full transition-transform group-hover:scale-125 ${
                                pt.isLive
                                  ? 'bg-emerald-300 ring-2 ring-emerald-400/60'
                                  : 'bg-emerald-400'
                              }`}
                              style={{ top: `${onuTop}%` }}
                            />
                          )}
                          {!isLos && oltTop !== null && (
                            <div
                              className={`absolute h-2.5 w-2.5 -translate-y-1/2 rounded-full transition-transform group-hover:scale-125 ${
                                pt.isLive
                                  ? 'bg-amber-300 ring-2 ring-amber-400/60'
                                  : 'bg-amber-400'
                              }`}
                              style={{ top: `${oltTop}%` }}
                            />
                          )}
                          {/* Bottom status indicator dot for LOS / Power Fail / Working */}
                          <div
                            className={`mt-auto mb-1 h-1.5 w-3 rounded-sm ${
                              isLos
                                ? 'bg-rose-500'
                                : isPwr
                                ? 'bg-amber-500'
                                : hasRealOnuRx || pt.isLive
                                ? 'bg-emerald-500/50'
                                : 'bg-slate-100/60 dark:bg-slate-800/40'
                            }`}
                          />
                        </div>
                      );
                    })}
                  </div>

                  {/* X-axis period labels */}
                  {signalPoints.length > 0 && (
                    <div className="mt-1 flex items-center justify-between px-4 font-mono text-[10px] text-slate-500">
                      {signalPoints.map((pt, idx) => (
                        <span
                          key={idx}
                          className="flex-1 text-center truncate"
                        >
                          {pt.shortLabel}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="mt-2 flex flex-wrap items-center justify-between font-mono text-[11px] text-[#6c7f99] dark:text-slate-400">
                    <div className="flex flex-wrap items-center gap-4">
                      <span className="text-[#198754] dark:text-emerald-400">
                        ■ 1490 nm ONU Rx:{' '}
                        {(
                          activeSignal?.curOnuRxDbm ??
                          onu.onu_rx_dbm ??
                          -21.85
                        ).toFixed(2)}{' '}
                        dBm
                        {activeSignal?.avgOnuRxDbm !== null &&
                          activeSignal?.avgOnuRxDbm !== undefined && (
                            <span className="text-[#6c7f99] dark:text-slate-400">
                              {' '}
                              (Avg {activeSignal.avgOnuRxDbm.toFixed(2)} dBm)
                            </span>
                          )}
                      </span>
                      <span className="text-[#c2410c] dark:text-amber-400">
                        ■ 1310 nm OLT Rx:{' '}
                        {(
                          activeSignal?.curOltRxDbm ??
                          onu.olt_rx_dbm ??
                          -25.4
                        ).toFixed(2)}{' '}
                        dBm
                        {activeSignal?.avgOltRxDbm !== null &&
                          activeSignal?.avgOltRxDbm !== undefined && (
                            <span className="text-[#6c7f99] dark:text-slate-400">
                              {' '}
                              (Avg {activeSignal.avgOltRxDbm.toFixed(2)} dBm)
                            </span>
                          )}
                      </span>
                    </div>
                    <span>
                      {activeSignal?.statusSummaryText ||
                        `Status: ${onu.phase_state === 'working' ? 'Working' : onu.phase_state}`}
                    </span>
                  </div>
                </div>
              </div>
            </>
          );
        })()}
      </div>

      {/* Speed profiles Table + Ethernet ports Table + WiFi Section */}
      <div className="space-y-5 pt-2">
        {/* Speed profiles */}
        <div>
          <div className="mb-2 flex items-center gap-3">
            <h3 className="text-sm font-bold text-[#012970] dark:text-white">Speed profiles</h3>
            {!isReadOnly && (
              <button
                type="button"
                onClick={() => {
                  setSelectedSpeedId(onu.speed_profile_id || 1);
                  setActiveEditDialog('SPEED_PROFILE');
                }}
                className="rounded bg-[#0275d8] px-2.5 py-1 text-[11px] font-bold text-white hover:bg-[#025aa5]"
              >
                Add / Change
              </button>
            )}
          </div>
          <div className="overflow-x-auto rounded border border-slate-200 dark:border-[#1e3a5f] bg-white/95 dark:bg-[#0c1c30]/90">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 dark:border-[#1e3a5f] bg-[#f4f7fc] dark:bg-[#142942] text-[#475569] dark:text-slate-300">
                <tr>
                  <th className="px-3 py-2">Service-port</th>
                  <th className="px-3 py-2">User VLAN</th>
                  <th className="px-3 py-2">Download</th>
                  <th className="px-3 py-2">Upload</th>
                  <th className="px-3 py-2">Action</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-b border-[#1e3a5f]/50">
                  <td className="px-3 py-2 font-mono">1</td>
                  <td className="px-3 py-2 font-mono">{vlan?.vlan_id || 101}</td>
                  <td className="px-3 py-2 font-semibold text-[#012970] dark:text-white">
                    {speedProfile?.profile_name || 'SMARTOLT-1G-DOWN'}
                  </td>
                  <td className="px-3 py-2 font-semibold text-[#012970] dark:text-white">
                    {speedProfile?.profile_name || 'SMARTOLT-1G-UP'}
                  </td>
                  <td className="px-3 py-2">
                    {!isReadOnly ? (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedSpeedId(onu.speed_profile_id || 1);
                          setActiveEditDialog('SPEED_PROFILE');
                        }}
                        className="text-[#0d6efd] dark:text-sky-400 hover:underline"
                      >
                        Configure
                      </button>
                    ) : (
                      <span className="text-slate-500">Read-Only</span>
                    )}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        {/* Ethernet ports (eth_0/1 .. eth_0/8) */}
        <div>
          <h3 className="mb-2 text-sm font-bold text-[#012970] dark:text-white">Ethernet ports</h3>
          <div className="overflow-x-auto rounded border border-slate-200 dark:border-[#1e3a5f] bg-white/95 dark:bg-[#0c1c30]/90">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 dark:border-[#1e3a5f] bg-[#f4f7fc] dark:bg-[#142942] text-[#475569] dark:text-slate-300">
                <tr>
                  <th className="px-3 py-2">Port</th>
                  <th className="px-3 py-2">Admin state</th>
                  <th className="px-3 py-2">Mode</th>
                  <th className="px-3 py-2">DHCP</th>
                  <th className="px-3 py-2">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1e3a5f]/50">
                {ethPorts.map((ep) => (
                  <tr key={ep.portIdx} className="hover:bg-slate-50 dark:hover:bg-[#f4f7fc] dark:bg-[#132842]/60">
                    <td className="px-3 py-1.5 font-mono text-[#012970] dark:text-white">
                      eth_0/{ep.portIdx}
                    </td>
                    <td
                      className={`px-3 py-1.5 ${
                        ep.adminState === 'Unlocked'
                          ? 'text-[#198754] dark:text-emerald-400'
                          : 'text-[#dc3545] dark:text-red-400'
                      }`}
                    >
                      {ep.adminState}
                    </td>
                    <td className="px-3 py-1.5 text-[#334155] dark:text-slate-200">
                      {ep.mode === 'Tag VLAN'
                        ? `Tag VLAN ${ep.vlanId}`
                        : ep.mode}
                    </td>
                    <td className="px-3 py-1.5 text-[#475569] dark:text-slate-300">{ep.dhcpMode}</td>
                    <td className="px-3 py-1.5">
                      {!isReadOnly ? (
                        <button
                          type="button"
                          onClick={() => setConfiguringEthPort(ep)}
                          className="font-semibold text-[#0d6efd] dark:text-sky-400 hover:underline"
                        >
                          Configure
                        </button>
                      ) : (
                        <span className="text-slate-500">Read-Only</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* WiFi Section */}
        <div className="flex flex-wrap items-center gap-3 pb-4">
          <span className="text-sm font-bold text-[#012970] dark:text-white">WiFi</span>
          {!isReadOnly && (
            <button
              type="button"
              onClick={() => {
                setWifiSsidInput(onu.wifi_ssid || 'RATMI_JETCYBER');
                setWifiPassInput(onu.wifi_password || 'jetcyber');
                setActiveEditDialog('WIFI');
              }}
              className="rounded bg-[#0275d8] px-3 py-1 text-xs font-bold text-white hover:bg-[#025aa5]"
            >
              Enable / Configure WiFi
            </button>
          )}
          <span className="font-mono text-xs text-[#6c7f99] dark:text-slate-400">
            SSID:{' '}
            <strong className="text-[#334155] dark:text-slate-200">
              {onu.wifi_ssid || 'RATMI_JETCYBER'}
            </strong>{' '}
            · WPA2 Passphrase:{' '}
            <strong className="text-[#334155] dark:text-slate-200">
              {onu.wifi_password || 'jetcyber'}
            </strong>
          </span>
        </div>
      </div>

      {/* ===================================================================
          MODAL: UPDATE ONU MODE (WAN VLAN, Routing/Bridging, PPPoE, WAN Remote Access, TR-069)
         =================================================================== */}
      {showUpdateModeModal && !isReadOnly && (
        <UpdateOnuModeModal
          onu={onu}
          db={db}
          onClose={() => setShowUpdateModeModal(false)}
          onConfirmUpdate={(_onuId, updatedFields, generatedCli) => {
            setShowUpdateModeModal(false);
            void executeAndDisplayLivePush(
              'UPDATE_ONU_MODE',
              generatedCli,
              updatedFields,
              `Update ONU mode & PPPoE — ${onuInterface}`
            );
          }}
        />
      )}

      {/* ===================================================================
          MODAL: CONFIGURE ETHERNET PORT (eth_0/1 .. eth_0/8)
         =================================================================== */}
      {configuringEthPort && !isReadOnly && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-xl border border-[#d4dfee] dark:border-slate-700 bg-slate-50 dark:bg-[#151c28] p-6 text-xs text-[#012970] dark:text-slate-100 shadow-2xl">
            <div className="mb-3 flex items-center justify-between border-b border-[#d4dfee] dark:border-slate-700 pb-3">
              <h3 className="text-base font-bold text-[#012970] dark:text-white">
                Configure ONU Ethernet Port —{' '}
                <span className="font-mono text-[#0d6efd] dark:text-sky-400">
                  eth_0/{configuringEthPort.portIdx}
                </span>
              </h3>
              <button
                type="button"
                onClick={() => setConfiguringEthPort(null)}
                className="text-[#6c7f99] dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setEthPorts((prev) =>
                  prev.map((item) =>
                    item.portIdx === configuringEthPort.portIdx
                      ? configuringEthPort
                      : item
                  )
                );
                const cli = generateOnuEthPortCliScript({
                  ponInterface: onuPonInterface,
                  onuIndex: onu.onu_index || 1,
                  ethPort: `eth_0/${configuringEthPort.portIdx}`,
                  adminState: configuringEthPort.adminState,
                  mode: configuringEthPort.mode,
                  vlanId: configuringEthPort.vlanId,
                  dhcpMode: configuringEthPort.dhcpMode,
                });
                const portIdx = configuringEthPort.portIdx;
                setConfiguringEthPort(null);
                void executeAndDisplayLivePush(
                  'RESYNC_CONFIG',
                  cli,
                  undefined,
                  `Configure Ethernet Port eth_0/${portIdx} — ${onuInterface}`
                );
              }}
              className="space-y-3"
            >
              <div>
                <label className="block font-bold text-[#334155] dark:text-slate-200">
                  Admin State
                </label>
                <select
                  value={configuringEthPort.adminState}
                  onChange={(e) =>
                    setConfiguringEthPort({
                      ...configuringEthPort,
                      adminState: e.target.value as 'Unlocked' | 'Locked',
                    })
                  }
                  className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-2 text-[#012970] dark:text-white"
                >
                  <option value="Unlocked">Unlocked (Active)</option>
                  <option value="Locked">Locked (Shutdown)</option>
                </select>
              </div>
              <div>
                <label className="block font-bold text-[#334155] dark:text-slate-200">
                  Port VLAN Mode
                </label>
                <select
                  value={configuringEthPort.mode}
                  onChange={(e) =>
                    setConfiguringEthPort({
                      ...configuringEthPort,
                      mode: e.target.value as 'LAN' | 'Tag VLAN' | 'Transparent',
                    })
                  }
                  className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-2 text-[#012970] dark:text-white"
                >
                  <option value="LAN">LAN (Routed via ONU NAT)</option>
                  <option value="Tag VLAN">
                    Tag VLAN (Bridge Specific VLAN to this LAN port)
                  </option>
                  <option value="Transparent">Transparent</option>
                </select>
              </div>
              {configuringEthPort.mode === 'Tag VLAN' && (
                <div>
                  <label className="block font-bold text-[#334155] dark:text-slate-200">
                    VLAN ID for `eth_0/{configuringEthPort.portIdx}`
                  </label>
                  <select
                    value={configuringEthPort.vlanId}
                    onChange={(e) =>
                      setConfiguringEthPort({
                        ...configuringEthPort,
                        vlanId: Number(e.target.value),
                      })
                    }
                    className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-2 font-mono text-[#012970] dark:text-white"
                  >
                    {db.vlans.map((v) => (
                      <option key={v.id} value={v.vlan_id}>
                        {v.vlan_id} - {v.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div>
                <label className="block font-bold text-[#334155] dark:text-slate-200">
                  DHCP Server Source
                </label>
                <select
                  value={configuringEthPort.dhcpMode}
                  onChange={(e) =>
                    setConfiguringEthPort({
                      ...configuringEthPort,
                      dhcpMode: e.target.value as 'From ONU' | 'From Internet',
                    })
                  }
                  className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-2 text-[#012970] dark:text-white"
                >
                  <option value="From ONU">From ONU (Internal LAN DHCP)</option>
                  <option value="From Internet">
                    From Internet (Core Router / Hotspot Gateway)
                  </option>
                </select>
              </div>
              <div className="flex justify-end gap-3 border-t border-[#d4dfee] dark:border-slate-700 pt-3">
                <button
                  type="button"
                  onClick={() => setConfiguringEthPort(null)}
                  className="px-3 py-1.5 text-[#0d6efd] dark:text-sky-400"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded bg-[#4caf50] px-4 py-1.5 font-bold text-[#012970] dark:text-white"
                >
                  Update & Push Port eth_0/{configuringEthPort.portIdx}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ===================================================================
          MODAL: MOVE ONU / METADATA / ATTACHED VLANS / MGMT IP / SPEED PROFILE / WIFI
         =================================================================== */}
      {activeEditDialog && !isReadOnly && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-xs">
          <div
            className={`w-full ${
              activeEditDialog === 'MGMT_IP' || activeEditDialog === 'ATTACHED_VLANS'
                ? 'max-w-lg'
                : 'max-w-md'
            } rounded-xl border border-[#d4dfee] dark:border-slate-700 bg-slate-50 dark:bg-[#151c28] p-6 text-xs text-[#012970] dark:text-slate-100 shadow-2xl`}
          >
            <div className="mb-4 flex items-center justify-between border-b border-[#d4dfee] dark:border-slate-700 pb-3">
              <h3 className="text-base font-bold text-[#012970] dark:text-white">
                {activeEditDialog === 'MOVE_ONU' && 'Move ONU to Another PON Port'}
                {activeEditDialog === 'METADATA' && 'Edit & Push ONU Details (Name, SN, PPPoE, Zone)'}
                {activeEditDialog === 'ATTACHED_VLANS' && 'Update attached VLANs'}
                {activeEditDialog === 'MGMT_IP' && 'Update Management and VoIP IP'}
                {activeEditDialog === 'SPEED_PROFILE' && 'Configure ONU Speed Profile'}
                {activeEditDialog === 'WIFI' && 'Configure ONU WiFi (OMCI / TR-069 CWMP)'}
              </h3>
              <button
                type="button"
                onClick={() => setActiveEditDialog(null)}
                className="text-[#6c7f99] dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {activeEditDialog === 'MOVE_ONU' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const targetIsEpon = isSlotEpon(moveBoard);
                  const targetPonIf = `${targetIsEpon ? 'epon-olt_' : 'gpon-olt_'}1/${moveBoard}/${movePort}`;
                  const targetOnuIf = `${targetIsEpon ? 'epon-onu_' : 'gpon-onu_'}1/${moveBoard}/${movePort}:${moveIndex}`;
                  const reAuthCli = generateAuthorizeCliScript({
                    firmwareVersion: olt.firmware_version,
                    ponInterface: targetPonIf,
                    onuIndex: moveIndex,
                    onuType: targetIsEpon ? onu.onu_type || 'ZTE-F460' : 'ALL',
                    serialNumber: onu.serial_number,
                    customerName: onu.customer_name || onu.serial_number,
                    address: onu.address || 'none',
                    tcontProfile: tcontProfile?.profile_name || 'SMARTOLT-1G-UP',
                    speedProfile:
                      speedProfile?.profile_name || 'SMARTOLT-1G-DOWN',
                    vlanId: vlan?.vlan_id || 101,
                    onuMode: onu.onu_mode || 'Routing',
                    wanMode: onu.wan_mode || 'PPPOE',
                    configMethod: isOnuMgmtOnly ? 'TR069' : onu.config_method || 'OMCI',
                    wanRemoteAccess:
                      onu.wan_remote_access ||
                      'Enabled from everywhere in the internet',
                    pppoeUsername:
                      onu.pppoe_username ||
                      onu.customer_name ||
                      onu.serial_number,
                    pppoePassword: onu.pppoe_password || 'jetcyber',
                    tr069Enabled: isOnuMgmtOnly || onu.config_method === 'TR069',
                    tr069AcsUrl: tr069Profile?.acs_url,
                    tr069AcsUsername: tr069Profile?.acs_username,
                    tr069AcsPassword: tr069Profile?.acs_password,
                    tr069MgmtVlanId: effectiveMgmtVlan,
                    tr069Priority: tr069Profile?.vlan_priority ?? 2,
                    tr069TcontProfile: tr069Profile?.tcont_profile || 'SMARTOLT-VOIPMNG-10M',
                    tr069TrafficProfile: tr069Profile?.traffic_profile || 'SMARTOLT-VOIPMNG-10M',
                    voipSipEnabled: onu.voip_enabled ?? tr069Profile?.voip_enabled ?? isOnuMgmtOnly,
                    mgmtOnlyNoInternet: isOnuMgmtOnly,
                    enableNat: effectiveEnableNat,
                    vlanName: vlanLabel,
                  });
                  const cli = [
                    'configure terminal',
                    `interface ${onuPonInterface}`,
                    `  no onu ${onu.onu_index || 1}`,
                    'exit',
                    'end',
                    reAuthCli,
                  ].join('\n');
                  setActiveEditDialog(null);
                  void executeAndDisplayLivePush(
                    'RESYNC_CONFIG',
                    cli,
                    {
                      board: moveBoard,
                      port: movePort,
                      onu_index: moveIndex,
                    },
                    `Move & Re-provision ONU ${onu.serial_number} -> ${targetOnuIf}`
                  );
                }}
                className="space-y-3"
              >
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="block font-bold">Board</label>
                    <input
                      type="number"
                      value={moveBoard}
                      onChange={(e) => setMoveBoard(Number(e.target.value))}
                      className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-2.5 py-1.5 font-mono text-[#012970] dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block font-bold">Port</label>
                    <input
                      type="number"
                      value={movePort}
                      onChange={(e) => setMovePort(Number(e.target.value))}
                      className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-2.5 py-1.5 font-mono text-[#012970] dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block font-bold">ONU Index</label>
                    <input
                      type="number"
                      value={moveIndex}
                      onChange={(e) => setMoveIndex(Number(e.target.value))}
                      className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-2.5 py-1.5 font-mono text-[#012970] dark:text-white"
                    />
                  </div>
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="submit"
                    className="rounded bg-[#4caf50] px-4 py-1.5 font-bold text-[#012970] dark:text-white"
                  >
                    Move & Push to OLT
                  </button>
                </div>
              </form>
            )}

            {activeEditDialog === 'METADATA' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const cleanDbName =
                    metaName.trim().toUpperCase() ||
                    metaSn.trim().toUpperCase();
                  const cleanCliName =
                    cleanDbName.replace(/\s+/g, '-') ||
                    metaSn.trim().toUpperCase();
                  const cleanSn =
                    metaSn.trim().toUpperCase() || onu.serial_number;
                  const cleanPppoeUserVal =
                    metaPppoeUser.trim().replace(/\s+/g, '-') || cleanCliName;
                  const cleanPppoePassVal =
                    metaPppoePass.trim().replace(/\s+/g, '') || 'jetcyber';
                  const rebindSnOrType =
                    metaRebindAll || cleanSn !== onu.serial_number;

                  const cliFieldsChanged =
                    rebindSnOrType ||
                    cleanDbName !== (onu.customer_name || '').trim().toUpperCase() ||
                    metaAddress.trim() !== (onu.address || 'none').trim() ||
                    cleanPppoeUserVal !== cleanPppoeUser ||
                    cleanPppoePassVal !== cleanPppoePass;

                  const updatedMetadataFields: Partial<OnuRecord> = {
                    customer_name: cleanDbName,
                    serial_number: cleanSn,
                    onu_type: 'ALL',
                    pppoe_username: cleanPppoeUserVal,
                    pppoe_password: cleanPppoePassVal,
                    address: metaAddress.trim() || 'none',
                    contact: metaContact.trim() || 'None',
                    external_id: metaExtId.trim() || cleanSn,
                    zone_id: metaZoneId === 'NONE' ? null : metaZoneId,
                    sector_id: metaSectorId === 'NONE' ? null : metaSectorId,
                    odb_id: metaOdbId === 'NONE' ? null : metaOdbId,
                    odb_port: metaOdbPort === 'NONE' ? null : metaOdbPort,
                  };

                  setActiveEditDialog(null);

                  if (!cliFieldsChanged) {
                    // Only SmartOLT Database fields (Zone, Splitter/ODP, Sector, Contact, External ID) changed —
                    // save immediately to Database without running unnecessary Telnet CLI commands!
                    void onExecuteAction(
                      onu.id,
                      'UPDATE_ONU_MODE',
                      '# [DB-ONLY] Update Zone / ODP / Sector / Contact Metadata',
                      updatedMetadataFields
                    );
                    return;
                  }

                  const cli = generateUpdateOnuModeCliScript({
                    firmwareVersion: olt.firmware_version,
                    ponInterface: onuPonInterface,
                    onuIndex: onu.onu_index || 1,
                    serialNumber: cleanSn,
                    customerName: cleanCliName,
                    address: metaAddress.trim() || 'none',
                    rebindTypeAll: rebindSnOrType,
                    vlanId: vlan?.vlan_id || 101,
                    onuMode: onu.onu_mode || 'Routing',
                    wanMode: onu.wan_mode || 'PPPOE',
                    configMethod: isOnuMgmtOnly ? 'TR069' : onu.config_method || 'OMCI',
                    wanRemoteAccess:
                      onu.wan_remote_access ||
                      'Enabled from everywhere in the internet',
                    pppoeUsername: cleanPppoeUserVal,
                    pppoePassword: cleanPppoePassVal,
                    tr069AcsUrl: tr069Profile?.acs_url,
                    tr069AcsUsername: tr069Profile?.acs_username,
                    tr069AcsPassword: tr069Profile?.acs_password,
                    tr069MgmtVlanId: effectiveMgmtVlan,
                    tr069Priority: tr069Profile?.vlan_priority ?? 2,
                    tr069TcontProfile:
                      tr069Profile?.tcont_profile || 'SMARTOLT-VOIPMNG-10M',
                    tr069TrafficProfile:
                      tr069Profile?.traffic_profile || 'SMARTOLT-VOIPMNG-10M',
                    mgmtOnlyNoInternet: isOnuMgmtOnly,
                  });

                  void executeAndDisplayLivePush(
                    'UPDATE_ONU_MODE',
                    cli,
                    updatedMetadataFields,
                    `Save & Push ONU Config (${cleanDbName}) — ${onuInterface}`
                  );
                }}
                className="space-y-2.5"
              >
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block font-bold">Customer Name</label>
                    <input
                      type="text"
                      value={metaName}
                      onChange={(e) => setMetaName(e.target.value)}
                      className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-1.5 font-mono text-[#012970] dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block font-bold">Serial Number (SN)</label>
                    <input
                      type="text"
                      value={metaSn}
                      onChange={(e) => setMetaSn(e.target.value.toUpperCase())}
                      className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-1.5 font-mono text-[#012970] dark:text-white"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block font-bold text-emerald-700 dark:text-emerald-300">
                      PPPoE Username
                    </label>
                    <input
                      type="text"
                      value={metaPppoeUser}
                      onChange={(e) => setMetaPppoeUser(e.target.value)}
                      className="mt-1 w-full rounded border border-emerald-600/60 bg-white dark:bg-[#1c2536] px-3 py-1.5 font-mono text-[#012970] dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block font-bold text-emerald-700 dark:text-emerald-300">
                      PPPoE Password
                    </label>
                    <input
                      type="text"
                      value={metaPppoePass}
                      onChange={(e) => setMetaPppoePass(e.target.value)}
                      className="mt-1 w-full rounded border border-emerald-600/60 bg-white dark:bg-[#1c2536] px-3 py-1.5 font-mono text-[#012970] dark:text-white"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <div className="flex items-center justify-between">
                      <label className="block font-bold">Zone</label>
                      {onQuickAddZone && (
                        <button
                          type="button"
                          onClick={() => setShowInlineZoneAdd((v) => !v)}
                          className="text-[11px] font-bold text-[#198754] dark:text-emerald-400 hover:underline"
                        >
                          {showInlineZoneAdd ? 'Tutup' : '+ Zone Baru'}
                        </button>
                      )}
                    </div>
                    <select
                      value={metaZoneId}
                      onChange={(e) =>
                        setMetaZoneId(
                          e.target.value === 'NONE'
                            ? 'NONE'
                            : Number(e.target.value)
                        )
                      }
                      className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-1.5 text-[#012970] dark:text-white"
                    >
                      <option value="NONE">None</option>
                      {db.zones.map((z) => (
                        <option key={z.id} value={z.id}>
                          {z.name}
                        </option>
                      ))}
                    </select>
                    {showInlineZoneAdd && onQuickAddZone && (
                      <div className="mt-1.5 flex items-center gap-1.5 rounded border border-emerald-500/40 bg-[#f4f7fc] dark:bg-[#0d1f33] p-1.5">
                        <input
                          type="text"
                          value={inlineZoneName}
                          onChange={(e) => setInlineZoneName(e.target.value)}
                          placeholder="Nama Zone baru..."
                          className="w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-[#f4f7fc] dark:bg-[#152840] px-2 py-1 text-[11px] text-[#012970] dark:text-white"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            if (!inlineZoneName.trim()) return;
                            const created = onQuickAddZone({
                              name: inlineZoneName.trim().toUpperCase(),
                              code: `ZN-0${db.zones.length + 1}`,
                              city_district: 'Lebak',
                              description: `Zone ${inlineZoneName.trim().toUpperCase()}`,
                            });
                            setMetaZoneId(created.id);
                            setInlineZoneName('');
                            setShowInlineZoneAdd(false);
                          }}
                          className="shrink-0 rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-500"
                        >
                          Tambah
                        </button>
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="flex items-center justify-between">
                      <label className="block font-bold">Sector</label>
                      {onQuickAddSector && (
                        <button
                          type="button"
                          onClick={() => setShowInlineSectorAdd((v) => !v)}
                          className="text-[11px] font-bold text-[#198754] dark:text-emerald-400 hover:underline"
                        >
                          {showInlineSectorAdd ? 'Tutup' : '+ Sector Baru'}
                        </button>
                      )}
                    </div>
                    <select
                      value={metaSectorId}
                      onChange={(e) =>
                        setMetaSectorId(
                          e.target.value === 'NONE'
                            ? 'NONE'
                            : Number(e.target.value)
                        )
                      }
                      className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-1.5 text-[#012970] dark:text-white"
                    >
                      <option value="NONE">None</option>
                      {(db.sectors || []).map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                    {showInlineSectorAdd && onQuickAddSector && (
                      <div className="mt-1.5 flex items-center gap-1.5 rounded border border-emerald-500/40 bg-[#f4f7fc] dark:bg-[#0d1f33] p-1.5">
                        <input
                          type="text"
                          value={inlineSectorName}
                          onChange={(e) => setInlineSectorName(e.target.value)}
                          placeholder="Nama Sector/RK..."
                          className="w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-[#f4f7fc] dark:bg-[#152840] px-2 py-1 text-[11px] text-[#012970] dark:text-white"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            if (!inlineSectorName.trim()) return;
                            const created = onQuickAddSector({
                              name: inlineSectorName.trim().toUpperCase(),
                              code: `SEC-0${(db.sectors || []).length + 1}`,
                              zone_id:
                                metaZoneId === 'NONE'
                                  ? db.zones[0]?.id ?? null
                                  : metaZoneId,
                              olt_id: onu.olt_id,
                              pon_port_id: onu.pon_port_id,
                              description: `Sector ${inlineSectorName.trim().toUpperCase()}`,
                            });
                            setMetaSectorId(created.id);
                            setInlineSectorName('');
                            setShowInlineSectorAdd(false);
                          }}
                          className="shrink-0 rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-500"
                        >
                          Tambah
                        </button>
                      </div>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <div className="flex items-center justify-between">
                      <label className="block font-bold">Splitter (ODB/ODP)</label>
                      {onQuickAddSplitter && (
                        <button
                          type="button"
                          onClick={() => setShowInlineOdbAdd((v) => !v)}
                          className="text-[11px] font-bold text-[#198754] dark:text-emerald-400 hover:underline"
                        >
                          {showInlineOdbAdd ? 'Tutup' : '+ ODP Baru'}
                        </button>
                      )}
                    </div>
                    <SearchableSplitterSelect
                      className="mt-1"
                      value={metaOdbId}
                      onChange={(val) => setMetaOdbId(val)}
                      splitters={db.odbs}
                      onus={db.onus}
                      zones={db.zones}
                      noneLabel="None"
                      maxVisibleItems={10}
                    />
                    {showInlineOdbAdd && onQuickAddSplitter && (
                      <div className="mt-1.5 space-y-1.5 rounded border border-emerald-500/40 bg-[#f4f7fc] dark:bg-[#0d1f33] p-1.5">
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={inlineOdbName}
                            onChange={(e) => setInlineOdbName(e.target.value)}
                            placeholder="Nama ODP (mis. ODP-ML-01)..."
                            className="w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-[#f4f7fc] dark:bg-[#152840] px-2 py-1 text-[11px] text-[#012970] dark:text-white"
                          />
                          <select
                            value={inlineOdbRatio}
                            onChange={(e) =>
                              setInlineOdbRatio(
                                e.target.value as
                                  | '1:2'
                                  | '1:4'
                                  | '1:8'
                                  | '1:16'
                                  | '1:32'
                                  | '1:64'
                              )
                            }
                            className="rounded border border-[#c7d6ec] dark:border-slate-600 bg-[#f4f7fc] dark:bg-[#152840] px-1.5 py-1 font-mono text-[11px] text-[#012970] dark:text-white"
                          >
                            <option value="1:4">1:4</option>
                            <option value="1:8">1:8</option>
                            <option value="1:16">1:16</option>
                          </select>
                          <button
                            type="button"
                            onClick={() => {
                              if (!inlineOdbName.trim()) return;
                              const totalPorts =
                                Number(inlineOdbRatio.split(':')[1]) || 8;
                              const created = onQuickAddSplitter({
                                name: inlineOdbName.trim().toUpperCase(),
                                zone_id:
                                  metaZoneId === 'NONE'
                                    ? db.zones[0]?.id || 1
                                    : metaZoneId,
                                sector_id:
                                  metaSectorId === 'NONE' ? null : metaSectorId,
                                olt_id: onu.olt_id,
                                pon_port_id: onu.pon_port_id,
                                splitter_ratio: inlineOdbRatio,
                                total_ports: totalPorts,
                                pole_number: `TIANG-0${db.odbs.length + 1}`,
                                latitude: -6.355,
                                longitude: 106.251,
                                description: `ODP ${inlineOdbName.trim().toUpperCase()}`,
                              });
                              setMetaOdbId(created.id);
                              if (metaOdbPort === 'NONE') {
                                setMetaOdbPort(onu.onu_index || 1);
                              }
                              setInlineOdbName('');
                              setShowInlineOdbAdd(false);
                            }}
                            className="shrink-0 rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-500"
                          >
                            Tambah
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                  <div>
                    <label className="block font-bold">Splitter Port</label>
                    <select
                      value={metaOdbPort}
                      onChange={(e) =>
                        setMetaOdbPort(
                          e.target.value === 'NONE'
                            ? 'NONE'
                            : Number(e.target.value)
                        )
                      }
                      className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-1.5 font-mono text-[#012970] dark:text-white"
                    >
                      <option value="NONE">None</option>
                      {Array.from(
                        {
                          length:
                            db.odbs.find((o) => o.id === metaOdbId)?.total_ports ||
                            16,
                        },
                        (_, idx) => idx + 1
                      ).map((p) => (
                        <option key={p} value={p}>
                          Port {p}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div>
                  <label className="flex items-center gap-2 text-xs text-[#334155] dark:text-slate-200">
                    <input
                      type="checkbox"
                      checked={metaRebindAll}
                      onChange={(e) => setMetaRebindAll(e.target.checked)}
                      className="h-3.5 w-3.5 rounded"
                    />
                    <span>Re-register ONU as type ALL on OLT</span>
                  </label>
                </div>
                <div>
                  <label className="block font-bold">Address or comment</label>
                  <input
                    type="text"
                    value={metaAddress}
                    onChange={(e) => setMetaAddress(e.target.value)}
                    className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-1.5 text-[#012970] dark:text-white"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block font-bold">Contact</label>
                    <input
                      type="text"
                      value={metaContact}
                      onChange={(e) => setMetaContact(e.target.value)}
                      className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-1.5 text-[#012970] dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block font-bold">ONU External ID</label>
                    <input
                      type="text"
                      value={metaExtId}
                      onChange={(e) => setMetaExtId(e.target.value)}
                      className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-1.5 font-mono text-[#012970] dark:text-white"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setActiveEditDialog(null)}
                    className="px-3 py-1.5 text-[#475569] dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="rounded bg-[#4caf50] px-4 py-1.5 font-bold text-[#012970] dark:text-white hover:bg-[#43a047]"
                  >
                    Save Changes
                  </button>
                </div>
              </form>
            )}

            {activeEditDialog === 'ATTACHED_VLANS' && (() => {
              const allOltVlans =
                db.vlans.filter((v) => v.olt_id === olt.id).length > 0
                  ? db.vlans.filter((v) => v.olt_id === olt.id)
                  : db.vlans;
              // Kecualikan VLAN Mgmt (100 - TR069) dari daftar Attached VLANs user/internet agar VLAN Mgmt tetap murni TR069 ONLY
              const oltVlanList = allOltVlans.filter(
                (v) =>
                  !v.used_for_mgmt_tr069_voip &&
                  v.service_type !== 'TR069_MGMT' &&
                  v.vlan_id !== effectiveMgmtVlan
              );
              const filteredVlans = oltVlanList.filter((v) => {
                if (!attachedVlanSearch.trim()) return true;
                const q = attachedVlanSearch.trim().toLowerCase();
                return (
                  String(v.vlan_id).includes(q) ||
                  (v.name || '').toLowerCase().includes(q) ||
                  (v.description || '').toLowerCase().includes(q)
                );
              });
              const allFilteredSelected =
                filteredVlans.length > 0 &&
                filteredVlans.every((v) =>
                  selectedAttachedVlans.includes(v.vlan_id)
                );
              const selectedSummaryLabel =
                selectedAttachedVlans.length > 0
                  ? selectedAttachedVlans
                      .map((vid) => {
                        const match = allOltVlans.find((v) => v.vlan_id === vid);
                        return match
                          ? `${vid} - ${match.name || match.description}`
                          : `${vid}`;
                      })
                      .join(', ')
                  : 'Select VLANs...';

              return (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const finalVlans = (
                      selectedAttachedVlans.length > 0
                        ? selectedAttachedVlans
                        : [vlan?.vlan_id || 101]
                    ).filter((vid) => vid !== effectiveMgmtVlan);

                    const cli = generateUpdateAttachedVlansCliScript({
                      ponInterface: onuPonInterface,
                      onuIndex: onu.onu_index || 1,
                      attachedVlanIds: finalVlans,
                      existingVlanIds: currentAttachedVlanIds,
                      mgmtVlanId: effectiveMgmtVlan,
                    });
                    const primaryVlanObj = allOltVlans.find(
                      (v) => v.vlan_id === finalVlans[0]
                    );
                    setActiveEditDialog(null);

                    // Jika VLAN sudah ada di ONU (`cli` kosong), jangan push config ke OLT!
                    if (!cli.trim()) {
                      setActiveConsoleOutput({
                        title: `Skip Push Config (VLAN Sudah Ada di ONU) — ${onuInterface}`,
                        content: `[SKIP PUSH CONFIG] VLAN (${finalVlans.join(
                          ', '
                        )}) sudah terpasang di ONU ${onuInterface} (${
                          onu.serial_number
                        }).\nSistem tidak melakukan push config ulang ke OLT/ONU agar sesi WAN & TR-069 ACS tidak terganggu.`,
                      });
                      return;
                    }

                    void executeAndDisplayLivePush(
                      'RESYNC_CONFIG',
                      cli,
                      {
                        attached_vlan_ids: finalVlans,
                        vlan_id: primaryVlanObj?.id || onu.vlan_id,
                        hotspot_bridge_vlan:
                          finalVlans.length > 1 ? finalVlans[1] : null,
                      },
                      `Update Attached VLANs (${finalVlans.join(', ')}) — ${onuInterface}`
                    );
                  }}
                  className="space-y-4"
                >
                  <div className="grid grid-cols-12 items-start gap-3">
                    <label className="col-span-3 pt-2.5 text-right text-sm font-bold text-[#334155] dark:text-slate-200">
                      VLANs
                    </label>
                    <div className="relative col-span-9">
                      <button
                        type="button"
                        onClick={() =>
                          setAttachedVlanDropdownOpen((prev) => !prev)
                        }
                        className="flex w-full items-center justify-between rounded-md border border-blue-500 bg-white dark:bg-[#1c2536] px-3.5 py-2.5 text-left text-sm font-medium text-[#012970] dark:text-white shadow-inner"
                      >
                        <span className="truncate">{selectedSummaryLabel}</span>
                        <ChevronDown className="h-4 w-4 shrink-0 text-[#475569] dark:text-slate-300" />
                      </button>

                      {attachedVlanDropdownOpen && (
                        <div className="mt-1 overflow-hidden rounded-md border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-[#0f1722] shadow-2xl">
                          {/* Search Box inside Dropdown (Screenshot 1) */}
                          <div className="p-2.5 border-b border-[#e5edf8] dark:border-slate-800">
                            <div className="flex items-center overflow-hidden rounded border border-[#d4dfee] dark:border-slate-700 bg-[#f4f7fc] dark:bg-[#182232]">
                              <div className="flex items-center justify-center px-2.5 text-[#6c7f99] dark:text-slate-400 border-r border-[#d4dfee] dark:border-slate-700 py-2">
                                <Search className="h-4 w-4" />
                              </div>
                              <input
                                type="text"
                                value={attachedVlanSearch}
                                onChange={(e) =>
                                  setAttachedVlanSearch(e.target.value)
                                }
                                placeholder="Search"
                                className="w-full bg-transparent px-3 py-2 text-sm text-[#012970] dark:text-white placeholder-slate-400 focus:outline-hidden"
                              />
                              <button
                                type="button"
                                onClick={() => setAttachedVlanSearch('')}
                                className="flex items-center justify-center border-l border-[#d4dfee] dark:border-slate-700 px-2.5 py-2 text-[#475569] dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
                              >
                                <XCircle className="h-4 w-4" />
                              </button>
                            </div>
                          </div>

                          {/* Select All Checkbox */}
                          <label className="flex cursor-pointer items-center gap-3 border-b border-[#e5edf8] dark:border-slate-800/80 px-4 py-2.5 text-sm font-bold text-[#012970] dark:text-white hover:bg-[#f4f7fc] dark:bg-[#16263d]">
                            <input
                              type="checkbox"
                              checked={allFilteredSelected}
                              onChange={() => {
                                if (allFilteredSelected) {
                                  const filteredIds = new Set(
                                    filteredVlans.map((v) => v.vlan_id)
                                  );
                                  const remaining = selectedAttachedVlans.filter(
                                    (id) => !filteredIds.has(id)
                                  );
                                  setSelectedAttachedVlans(remaining);
                                } else {
                                  const combined = Array.from(
                                    new Set([
                                      ...selectedAttachedVlans,
                                      ...filteredVlans.map((v) => v.vlan_id),
                                    ])
                                  );
                                  setSelectedAttachedVlans(combined);
                                }
                              }}
                              className="h-4 w-4 rounded accent-blue-500"
                            />
                            <span>Select all</span>
                          </label>

                          {/* Multi-Select VLAN Checkboxes */}
                          <div className="max-h-52 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800/60">
                            {filteredVlans.map((v) => {
                              const isChecked = selectedAttachedVlans.includes(
                                v.vlan_id
                              );
                              return (
                                <label
                                  key={v.id}
                                  className={`flex cursor-pointer items-center gap-3 px-4 py-2.5 text-sm text-[#012970] dark:text-white transition ${
                                    isChecked
                                      ? 'bg-[#e8f1ff] dark:bg-[#12263f] font-semibold'
                                      : 'hover:bg-[#f0f5ff] dark:hover:bg-[#162234]'
                                  }`}
                                >
                                  <input
                                    type="checkbox"
                                    checked={isChecked}
                                    onChange={() => {
                                      setSelectedAttachedVlans((prev) =>
                                        prev.includes(v.vlan_id)
                                          ? prev.filter((id) => id !== v.vlan_id)
                                          : [...prev, v.vlan_id]
                                      );
                                    }}
                                    className="h-4 w-4 rounded accent-blue-500"
                                  />
                                  <span>
                                    {v.vlan_id} - {v.name || v.description}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Helper Info Box (Screenshot 1) */}
                  <div className="space-y-2 rounded-md border border-[#d4dfee] dark:border-slate-700/80 bg-[#f4f7fc] dark:bg-[#182232] p-3.5 text-xs leading-relaxed text-[#475569] dark:text-slate-300">
                    <div className="flex items-start gap-2">
                      <Info className="mt-0.5 h-4 w-4 shrink-0 text-[#6c7f99] dark:text-slate-400" />
                      <span>
                        Select from the list the VLANs you want to attach to this ONU.
                      </span>
                    </div>
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#6c7f99] dark:text-slate-400" />
                      <span>
                        After changing the attached VLANs list, go to Ethernet ports or WiFi sections to assign VLANs as desired.
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-4 border-t border-[#d4dfee] dark:border-slate-700 pt-4">
                    <button
                      type="button"
                      onClick={() => setActiveEditDialog(null)}
                      className="px-3 py-2 text-sm font-semibold text-[#0d6efd] dark:text-sky-400 hover:text-[#0a58ca] dark:hover:text-[#0a58ca] dark:text-sky-300"
                    >
                      Close
                    </button>
                    <button
                      type="submit"
                      className="rounded-md bg-[#4caf50] px-5 py-2 text-sm font-bold text-[#012970] dark:text-white shadow hover:bg-[#43a047]"
                    >
                      Update
                    </button>
                  </div>
                </form>
              );
            })()}

            {activeEditDialog === 'MGMT_IP' && (() => {
              const selectedProf =
                mgmtTr069ProfileId === 'NONE'
                  ? null
                  : db.tr069_profiles.find((p) => p.id === mgmtTr069ProfileId) ||
                    tr069Profile;
              const oltVlanOptions =
                db.vlans.filter((v) => v.olt_id === olt.id).length > 0
                  ? db.vlans.filter((v) => v.olt_id === olt.id)
                  : db.vlans;
              const hasVlan100 = oltVlanOptions.some((v) => v.vlan_id === 100);

              return (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trEnabled = mgmtTr069ProfileId !== 'NONE' && Boolean(selectedProf);
                    const cli = generateUpdateMgmtAndTr069CliScript({
                      ponInterface: onuPonInterface,
                      onuIndex: onu.onu_index || 1,
                      tr069Enabled: trEnabled,
                      tr069Interface: mgmtTr069Interface,
                      acsUrl: selectedProf?.acs_url,
                      acsUsername: selectedProf?.acs_username,
                      acsPassword: selectedProf?.acs_password,
                      mgmtIpMode: mgmtIpModeInput,
                      mgmtIpAddress: mgmtIpInput,
                      mgmtSubnetMask: mgmtMaskInput,
                      mgmtGateway: mgmtGwInput,
                      keepServicePortActive: mgmtKeepServicePort,
                      allowRemoteAccessToMgmtIp: mgmtAllowRemoteAccess,
                      mgmtVlanId: mgmtVlanInput,
                      wanVlanId: vlan?.vlan_id || 101,
                      priority: selectedProf?.vlan_priority ?? 2,
                      tcontProfile:
                        selectedProf?.tcont_profile || 'SMARTOLT-VOIPMNG-10M',
                      trafficProfile:
                        selectedProf?.traffic_profile || 'SMARTOLT-VOIPMNG-10M',
                      voipSipEnabled: false,
                    });

                    setActiveEditDialog(null);
                    void executeAndDisplayLivePush(
                      'TR069_PUSH',
                      cli,
                      {
                        tr069_profile_id:
                          mgmtTr069ProfileId === 'NONE'
                            ? null
                            : selectedProf?.id || 1,
                        tr069_interface: mgmtTr069Interface,
                        config_method: trEnabled ? 'TR069' : 'OMCI',
                        tr069_status: trEnabled ? 'ACTIVE_INFORMING' : 'DISABLED',
                        tr069_last_inform: trEnabled
                          ? `${new Date(Date.now() + 7 * 3600 * 1000)
                              .toISOString()
                              .slice(0, 19)
                              .replace('T', ' ')} WIB`
                          : onu.tr069_last_inform,
                        mgmt_ip_mode: mgmtIpModeInput,
                        mgmt_ip:
                          mgmtIpModeInput === 'INACTIVE'
                            ? null
                            : mgmtIpModeInput === 'DHCP'
                            ? 'DHCP'
                            : mgmtIpInput,
                        mgmt_subnet_mask:
                          mgmtIpModeInput === 'STATIC_IP' ? mgmtMaskInput : null,
                        mgmt_gateway:
                          mgmtIpModeInput === 'STATIC_IP' ? mgmtGwInput : null,
                        mgmt_keep_service_port: mgmtKeepServicePort,
                        mgmt_allow_remote_access: mgmtAllowRemoteAccess,
                        tr069_mgmt_vlan_id: mgmtVlanInput,
                      },
                      `Update Management & VoIP IP (${
                        trEnabled ? selectedProf?.profile_name : 'No TR069'
                      } · Mgmt ${mgmtIpModeInput} · VLAN ${mgmtVlanInput}) — ${onuInterface}`
                    ).then(() => {
                      if (trEnabled) {
                        return syncTr069ServiceListToAcs(
                          selectedProf?.acs_url,
                          mgmtVlanInput
                        );
                      }
                    });
                  }}
                  className="space-y-4"
                >
                  {/* Section 1: TR069 Profile (Screenshot 2) */}
                  <div className="rounded-lg border border-[#d4dfee] dark:border-slate-700/90 bg-[#f4f7fc] dark:bg-[#16202e]">
                    <div className="flex items-center gap-2 border-b border-[#d4dfee] dark:border-slate-700/80 px-4 py-2.5 text-sm font-bold text-[#0d6efd] dark:text-sky-400">
                      <Settings className="h-4 w-4" />
                      <span>TR069 Profile</span>
                    </div>
                    <div className="space-y-4 p-4">
                      <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-12">
                        <label className="text-sm font-bold text-[#0d6efd] dark:text-sky-400 sm:col-span-4 sm:text-right sm:pr-3">
                          TR069 Profile
                        </label>
                        <div className="sm:col-span-8">
                          <select
                            value={mgmtTr069ProfileId}
                            onChange={(e) => {
                              const val = e.target.value;
                              if (val === 'NONE') {
                                setMgmtTr069ProfileId('NONE');
                              } else {
                                const nextId = Number(val);
                                setMgmtTr069ProfileId(nextId);
                                const prof = db.tr069_profiles.find(
                                  (p) => p.id === nextId
                                );
                                if (prof && prof.mgmt_vlan_id) {
                                  setMgmtVlanInput(prof.mgmt_vlan_id);
                                }
                              }
                            }}
                            className="w-full rounded-md border border-blue-500 bg-white dark:bg-[#1c2536] px-3.5 py-2 text-sm font-medium text-[#012970] dark:text-white focus:outline-hidden"
                          >
                            {db.tr069_profiles.map((prof) => (
                              <option key={prof.id} value={prof.id}>
                                {prof.profile_name}
                              </option>
                            ))}
                            <option value="NONE">No profile</option>
                          </select>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-12">
                        <label className="text-sm font-bold text-[#334155] dark:text-slate-200 sm:col-span-4 sm:text-right sm:pr-3">
                          Tr069 interface
                        </label>
                        <div className="flex items-center gap-3 text-sm text-[#012970] dark:text-white sm:col-span-8">
                          <label className="flex cursor-pointer items-center gap-2">
                            <input
                              type="radio"
                              name="tr069Interface"
                              checked={mgmtTr069Interface === 'MGMT_IP'}
                              onChange={() => setMgmtTr069Interface('MGMT_IP')}
                              className="h-4 w-4 accent-blue-500"
                            />
                            <span>via Mgmt IP</span>
                          </label>
                          <span className="text-slate-500">/</span>
                          <label className="flex cursor-pointer items-center gap-2">
                            <input
                              type="radio"
                              name="tr069Interface"
                              checked={mgmtTr069Interface === 'WAN'}
                              onChange={() => setMgmtTr069Interface('WAN')}
                              className="h-4 w-4 accent-blue-500"
                            />
                            <span>via WAN</span>
                          </label>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Section 2: Mgmt IP (Screenshot 2) */}
                  <div className="rounded-lg border border-[#d4dfee] dark:border-slate-700/90 bg-[#f4f7fc] dark:bg-[#16202e]">
                    <div className="flex items-center gap-2 border-b border-[#d4dfee] dark:border-slate-700/80 px-4 py-2.5 text-sm font-bold text-[#0d6efd] dark:text-sky-400">
                      <Server className="h-4 w-4" />
                      <span>Mgmt IP</span>
                    </div>
                    <div className="space-y-4 p-4">
                      <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-12">
                        <label className="text-sm font-bold text-[#334155] dark:text-slate-200 sm:col-span-4 sm:text-right sm:pr-3">
                          Mgmt IP mode
                        </label>
                        <div className="flex flex-wrap items-center gap-4 text-sm text-[#012970] dark:text-white sm:col-span-8">
                          <label className="flex cursor-pointer items-center gap-2">
                            <input
                              type="radio"
                              name="mgmtIpMode"
                              checked={mgmtIpModeInput === 'INACTIVE'}
                              onChange={() => setMgmtIpModeInput('INACTIVE')}
                              className="h-4 w-4 accent-blue-500"
                            />
                            <span>Inactive</span>
                          </label>
                          <label className="flex cursor-pointer items-center gap-2">
                            <input
                              type="radio"
                              name="mgmtIpMode"
                              checked={mgmtIpModeInput === 'STATIC_IP'}
                              onChange={() => setMgmtIpModeInput('STATIC_IP')}
                              className="h-4 w-4 accent-blue-500"
                            />
                            <span>Static IP</span>
                          </label>
                          <label className="flex cursor-pointer items-center gap-2">
                            <input
                              type="radio"
                              name="mgmtIpMode"
                              checked={mgmtIpModeInput === 'DHCP'}
                              onChange={() => setMgmtIpModeInput('DHCP')}
                              className="h-4 w-4 accent-blue-500"
                            />
                            <span>DHCP</span>
                          </label>
                        </div>
                      </div>

                      {mgmtIpModeInput === 'STATIC_IP' && (
                        <div className="grid grid-cols-1 gap-2.5 rounded border border-[#d4dfee] dark:border-slate-700 bg-white dark:bg-slate-900/60 p-3 sm:col-span-8 sm:col-start-5">
                          <div>
                            <label className="block text-xs font-semibold text-[#475569] dark:text-slate-300">
                              IPv4 Address
                            </label>
                            <input
                              type="text"
                              value={mgmtIpInput}
                              onChange={(e) => setMgmtIpInput(e.target.value)}
                              className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-2.5 py-1.5 font-mono text-xs text-[#012970] dark:text-white"
                            />
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            <div>
                              <label className="block text-xs font-semibold text-[#475569] dark:text-slate-300">
                                Subnet Mask
                              </label>
                              <input
                                type="text"
                                value={mgmtMaskInput}
                                onChange={(e) => setMgmtMaskInput(e.target.value)}
                                className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-2.5 py-1.5 font-mono text-xs text-[#012970] dark:text-white"
                              />
                            </div>
                            <div>
                              <label className="block text-xs font-semibold text-[#475569] dark:text-slate-300">
                                Gateway
                              </label>
                              <input
                                type="text"
                                value={mgmtGwInput}
                                onChange={(e) => setMgmtGwInput(e.target.value)}
                                className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-2.5 py-1.5 font-mono text-xs text-[#012970] dark:text-white"
                              />
                            </div>
                          </div>
                        </div>
                      )}

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
                        <div className="space-y-3 sm:col-span-8 sm:col-start-5">
                          <label className="flex cursor-pointer items-center gap-2.5 text-sm text-[#012970] dark:text-white">
                            <input
                              type="checkbox"
                              checked={mgmtKeepServicePort}
                              onChange={(e) =>
                                setMgmtKeepServicePort(e.target.checked)
                              }
                              className="h-4 w-4 rounded accent-blue-500"
                            />
                            <span>Keep service port active</span>
                            <span
                              title="Menjaga service-port VLAN Mgmt tetap aktif meskipun mode IP diatur ke Inactive"
                              className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-sky-500 text-[10px] font-bold text-slate-950"
                            >
                              i
                            </span>
                          </label>

                          <label className="flex cursor-pointer items-start gap-2.5 text-sm text-[#012970] dark:text-white">
                            <input
                              type="checkbox"
                              checked={mgmtAllowRemoteAccess}
                              onChange={(e) =>
                                setMgmtAllowRemoteAccess(e.target.checked)
                              }
                              className="mt-0.5 h-4 w-4 rounded accent-blue-500"
                            />
                            <span className="leading-snug">
                              Allow remote access to Mgmt IP from everywhere
                            </span>
                          </label>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-12">
                        <label className="text-sm font-bold text-[#334155] dark:text-slate-200 sm:col-span-4 sm:text-right sm:pr-3">
                          Mgmt VLAN-ID
                        </label>
                        <div className="sm:col-span-8">
                          <select
                            value={mgmtVlanInput}
                            onChange={(e) =>
                              setMgmtVlanInput(Number(e.target.value))
                            }
                            className="w-full rounded-md border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3.5 py-2 text-sm font-medium text-[#012970] dark:text-white focus:border-blue-500 focus:outline-hidden"
                          >
                            {!hasVlan100 && (
                              <option value={100}>100 - TR069</option>
                            )}
                            {oltVlanOptions.map((v) => (
                              <option key={v.id} value={v.vlan_id}>
                                {v.vlan_id} - {v.name || v.description}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-4 border-t border-[#d4dfee] dark:border-slate-700 pt-4">
                    <button
                      type="button"
                      onClick={() => setActiveEditDialog(null)}
                      className="px-3 py-2 text-sm font-semibold text-[#0d6efd] dark:text-sky-400 hover:text-[#0a58ca] dark:hover:text-[#0a58ca] dark:text-sky-300"
                    >
                      Close
                    </button>
                    <button
                      type="submit"
                      className="rounded-md bg-[#4caf50] px-5 py-2 text-sm font-bold text-[#012970] dark:text-white shadow hover:bg-[#43a047]"
                    >
                      Update
                    </button>
                  </div>
                </form>
              );
            })()}

            {activeEditDialog === 'SPEED_PROFILE' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const sp =
                    db.speed_profiles.find((s) => s.id === selectedSpeedId) ||
                    db.speed_profiles[0];
                  const downName = sp?.profile_name || 'SMARTOLT-1G-DOWN';
                  const upName = downName.includes('-DOWN')
                    ? downName.replace('-DOWN', '-UP')
                    : 'SMARTOLT-1G-UP';
                  const cli = [
                    'configure terminal',
                    `interface ${onuInterface}`,
                    `  tcont 1 profile ${upName}`,
                    '  gemport 1 tcont 1',
                    `  gemport 1 traffic-limit downstream ${downName}`,
                    'exit',
                    'end',
                    'write',
                  ].join('\n');
                  setActiveEditDialog(null);
                  void executeAndDisplayLivePush(
                    'RESYNC_CONFIG',
                    cli,
                    {
                      speed_profile_id: selectedSpeedId,
                    },
                    `Update Speed Profile (${downName}) — ${onuInterface}`
                  );
                }}
                className="space-y-3"
              >
                <div>
                  <label className="block font-bold">
                    Download / Upload Speed Profile
                  </label>
                  <select
                    value={selectedSpeedId}
                    onChange={(e) => setSelectedSpeedId(Number(e.target.value))}
                    className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-2 text-[#012970] dark:text-white"
                  >
                    {db.speed_profiles.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.profile_name} ({s.download_kbps / 1000} Mbps)
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="submit"
                    className="rounded bg-[#4caf50] px-4 py-1.5 font-bold text-[#012970] dark:text-white"
                  >
                    Apply & Push Speed Profile
                  </button>
                </div>
              </form>
            )}

            {activeEditDialog === 'WIFI' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const cleanSsid = wifiSsidInput.trim().replace(/\s+/g, '_');
                  const cleanPass = wifiPassInput.trim().replace(/\s+/g, '');
                  const cliLines = [
                    'configure terminal',
                    `pon-onu-mng ${onuInterface}`,
                    '  wifi enable',
                    `  ssid ctrl wifi_0/1 name ${cleanSsid}`,
                  ];
                  if (cleanPass && cleanPass.length >= 8) {
                    cliLines.push(
                      `  ssid auth wpa wifi_0/1 wpa2-psk encrypt aes key ${cleanPass}`
                    );
                  } else if (cleanPass) {
                    cliLines.push(
                      `  ssid auth wpa wifi_0/1 wpa2-psk encrypt aes key ${cleanPass}`
                    );
                  } else {
                    cliLines.push(`  ssid auth wep wifi_0/1 open-system`);
                  }
                  cliLines.push('exit', 'end', 'write');
                  const cli = cliLines.join('\n');
                  setActiveEditDialog(null);
                  void executeAndDisplayLivePush(
                    'TR069_PUSH',
                    cli,
                    {
                      wifi_enabled: true,
                      wifi_ssid: cleanSsid,
                      wifi_password: cleanPass,
                    },
                    `Push ONU WiFi SSID (${cleanSsid}) — ${onuInterface}`
                  );
                }}
                className="space-y-3"
              >
                <div>
                  <label className="block font-bold">WiFi 2.4GHz / 5GHz SSID</label>
                  <input
                    type="text"
                    value={wifiSsidInput}
                    onChange={(e) => setWifiSsidInput(e.target.value)}
                    className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-1.5 font-mono text-[#012970] dark:text-white"
                  />
                </div>
                <div>
                  <label className="block font-bold">WPA2/WPA3 Passphrase</label>
                  <input
                    type="text"
                    value={wifiPassInput}
                    onChange={(e) => setWifiPassInput(e.target.value)}
                    className="mt-1 w-full rounded border border-[#c7d6ec] dark:border-slate-600 bg-white dark:bg-[#1c2536] px-3 py-1.5 font-mono text-[#012970] dark:text-white"
                  />
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="submit"
                    className="rounded bg-[#4caf50] px-4 py-1.5 font-bold text-[#012970] dark:text-white"
                  >
                    Apply & Push WiFi Settings
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
