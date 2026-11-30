import type {
  OltRecord,
  OnuRecord,
  SmartOltDatabaseState,
} from '../../src/services/mockDatabase.js';
import {
  parseZteUncfgOutput,
  parseZteOnuStateOutput,
  parseZtePonPowerRxTable,
} from '../../src/services/oltEngine.js';
import type { SseEventType } from '../realtime/SseEventHub.js';

export type OnuAlertKind = 'LOS' | 'PWRFAIL' | 'LOW_SIGNAL' | 'RECOVERED';

export interface OnuOpticalAlert {
  id: string;
  tenantId: string;
  oltId: number;
  oltName: string;
  onuId: number;
  serialNumber: string;
  customerName: string;
  coord: string;
  kind: OnuAlertKind;
  message: string;
  rxDbm: number | null;
  phaseState: string;
  createdAt: string;
}

export interface BackgroundSchedulerDeps {
  getTenantIds: () => string[];
  loadState: (tenantId: string) => Promise<SmartOltDatabaseState>;
  saveState: (state: SmartOltDatabaseState, tenantId: string) => Promise<void>;
  isBlockedOlt: (olt: OltRecord) => boolean;
  executeLowPriorityTelnet: (
    olt: OltRecord,
    commands: string[],
    timeoutMs: number
  ) => Promise<{ ok: boolean; output: string; error?: string; skipped?: boolean; durationMs: number }>;
  recordOpticalSample: (sample: {
    onu_id: number;
    olt_id: number;
    onu_interface: string;
    recorded_at: number;
    download_mbps: number;
    upload_mbps: number;
    rx_bytes: number;
    tx_bytes: number;
    onu_rx_dbm: number | null;
    olt_rx_dbm: number | null;
    onu_tx_dbm: number | null;
    phase_state: string;
  }) => void;
  upsertSingleOnu: (tenantId: string, onu: OnuRecord) => void;
  broadcastSse: (
    tenantId: string,
    event: SseEventType,
    payload: Record<string, unknown>,
    targetOltId?: number
  ) => void;
}

export interface SchedulerStatsSnapshot {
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
}

const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
const MAX_ALERTS_PER_TENANT = 50;

export class OltBackgroundScheduler {
  private enabled = true;
  private started = false;
  private runningUncfg = false;
  private runningOptical = false;

  private uncfgTimer: NodeJS.Timeout | null = null;
  private opticalTimer: NodeJS.Timeout | null = null;
  private bootUncfgTimer: NodeJS.Timeout | null = null;
  private bootOpticalTimer: NodeJS.Timeout | null = null;

  private readonly uncfgIntervalMs = 60_000;
  private readonly opticalIntervalMs = 300_000;

  private lastUncfgRunAt: string | null = null;
  private lastOpticalRunAt: string | null = null;
  private totalUncfgCycles = 0;
  private totalOpticalCycles = 0;
  private totalOnusUpdated = 0;
  private totalAlertsRaised = 0;
  private lastError: string | null = null;

  private alertsByTenant = new Map<string, OnuOpticalAlert[]>();
  private alertCooldowns = new Map<string, number>();

  constructor(private readonly deps: BackgroundSchedulerDeps) {}

  start(): void {
    if (this.started) return;
    this.started = true;

    // Staggered boot so startup & initial user login stay instant
    this.bootUncfgTimer = setTimeout(() => {
      if (this.enabled) void this.runUncfgCycle();
    }, 20_000);

    this.bootOpticalTimer = setTimeout(() => {
      if (this.enabled) void this.runOpticalCycle();
    }, 45_000);

    this.uncfgTimer = setInterval(() => {
      if (this.enabled) void this.runUncfgCycle();
    }, this.uncfgIntervalMs);

    this.opticalTimer = setInterval(() => {
      if (this.enabled) void this.runOpticalCycle();
    }, this.opticalIntervalMs);

    // Don't keep Node event loop alive during graceful shutdown
    this.bootUncfgTimer.unref?.();
    this.bootOpticalTimer.unref?.();
    this.uncfgTimer.unref?.();
    this.opticalTimer.unref?.();
  }

  stop(): void {
    if (this.bootUncfgTimer) clearTimeout(this.bootUncfgTimer);
    if (this.bootOpticalTimer) clearTimeout(this.bootOpticalTimer);
    if (this.uncfgTimer) clearInterval(this.uncfgTimer);
    if (this.opticalTimer) clearInterval(this.opticalTimer);
    this.bootUncfgTimer = null;
    this.bootOpticalTimer = null;
    this.uncfgTimer = null;
    this.opticalTimer = null;
    this.started = false;
  }

  setEnabled(next: boolean): void {
    this.enabled = Boolean(next);
  }

  getStats(): SchedulerStatsSnapshot {
    return {
      enabled: this.enabled,
      runningUncfgCycle: this.runningUncfg,
      runningOpticalCycle: this.runningOptical,
      uncfgIntervalMs: this.uncfgIntervalMs,
      opticalIntervalMs: this.opticalIntervalMs,
      lastUncfgRunAt: this.lastUncfgRunAt,
      lastOpticalRunAt: this.lastOpticalRunAt,
      totalUncfgCycles: this.totalUncfgCycles,
      totalOpticalCycles: this.totalOpticalCycles,
      totalOnusUpdated: this.totalOnusUpdated,
      totalAlertsRaised: this.totalAlertsRaised,
      lastError: this.lastError,
    };
  }

  getAlerts(tenantId: string, allowedOltIds?: number[] | null): OnuOpticalAlert[] {
    const list = this.alertsByTenant.get(tenantId) || [];
    if (allowedOltIds !== undefined && allowedOltIds !== null) {
      return list.filter((a) => allowedOltIds.includes(a.oltId));
    }
    return list;
  }

  clearAlerts(tenantId: string): void {
    this.alertsByTenant.set(tenantId, []);
  }

  private pushAlert(alert: OnuOpticalAlert): void {
    const cooldownKey = `${alert.tenantId}:${alert.onuId}:${alert.kind}`;
    const now = Date.now();
    const prevTs = this.alertCooldowns.get(cooldownKey) || 0;
    if (now - prevTs < ALERT_COOLDOWN_MS) return;
    this.alertCooldowns.set(cooldownKey, now);

    // Opportunistically prune old cooldown keys
    if (this.alertCooldowns.size > 2000) {
      for (const [k, ts] of this.alertCooldowns.entries()) {
        if (now - ts > ALERT_COOLDOWN_MS) this.alertCooldowns.delete(k);
      }
    }

    const existing = this.alertsByTenant.get(alert.tenantId) || [];
    const next = [alert, ...existing].slice(0, MAX_ALERTS_PER_TENANT);
    this.alertsByTenant.set(alert.tenantId, next);
    this.totalAlertsRaised++;

    this.deps.broadcastSse(
      alert.tenantId,
      'onu_alert',
      { alert },
      alert.oltId
    );
  }

  async triggerNow(
    kind: 'uncfg' | 'optical',
    onlyTenantId?: string
  ): Promise<{ started: boolean; message: string }> {
    if (kind === 'uncfg') {
      if (this.runningUncfg) {
        return { started: false, message: 'Siklus Unconfigured Discovery sedang berjalan.' };
      }
      void this.runUncfgCycle(onlyTenantId);
      return { started: true, message: 'Background Scan Unconfigured (LOW priority) dimulai.' };
    }
    if (this.runningOptical) {
      return { started: false, message: 'Siklus Optical Health Audit sedang berjalan.' };
    }
    void this.runOpticalCycle(onlyTenantId);
    return { started: true, message: 'Background Optical & Phase Audit (LOW priority) dimulai.' };
  }

  private async runUncfgCycle(onlyTenantId?: string): Promise<void> {
    if (this.runningUncfg) return;
    this.runningUncfg = true;
    try {
      const tenantIds = onlyTenantId ? [onlyTenantId] : this.deps.getTenantIds();
      for (const tenantId of tenantIds) {
        let state: SmartOltDatabaseState;
        try {
          state = await this.deps.loadState(tenantId);
        } catch {
          continue;
        }
        const onlineOlts = (state.olts || []).filter(
          (o) => o.status === 'ONLINE' && !this.deps.isBlockedOlt(o)
        );
        for (const olt of onlineOlts) {
          try {
            const res = await this.deps.executeLowPriorityTelnet(
              olt,
              ['show gpon onu uncfg'],
              8500
            );
            if (!res.ok || res.skipped || !res.output) continue;

            const discovered = parseZteUncfgOutput(res.output);
            const latestState = await this.deps.loadState(tenantId);
            const prevUncfg = latestState.onus.filter(
              (u) => u.olt_id === olt.id && !u.is_authorized
            );
            const prevSnSet = new Set(
              prevUncfg.map((u) => String(u.serial_number || '').toUpperCase())
            );
            const nextSnSet = new Set(
              discovered.map((d) => String(d.serialNumber || '').toUpperCase())
            );

            // Skip DB write if discovered SN set is completely unchanged
            const sameCount = prevSnSet.size === nextSnSet.size;
            let allMatch = sameCount;
            if (allMatch) {
              for (const sn of nextSnSet) {
                if (!prevSnSet.has(sn)) {
                  allMatch = false;
                  break;
                }
              }
            }
            if (allMatch) continue;

            const discoveredIso = new Date().toISOString();
            const existingUncfgBySn = new Map(
              prevUncfg.map((u) => [String(u.serial_number || '').toUpperCase(), u])
            );
            const preservedOnus = latestState.onus.filter((u) => {
              if (u.olt_id !== olt.id) return true;
              if (!u.is_authorized) return false;
              return !nextSnSet.has(String(u.serial_number || '').toUpperCase());
            });
            let nextId = Math.max(0, ...latestState.onus.map((u) => u.id)) + 1;

            const newUncfg: OnuRecord[] = discovered.map((d) => {
              const snUpper = d.serialNumber.toUpperCase();
              const prev = existingUncfgBySn.get(snUpper);
              const matchedPon = latestState.pon_ports.find(
                (p) => p.olt_id === olt.id && p.port_number === d.port && (p.slot || 3) === d.slot
              );
              const defaultVlan =
                latestState.vlans.find((v) => v.olt_id === olt.id && v.vlan_id === 101)?.id ||
                latestState.vlans[0]?.id ||
                101;
              return {
                id: prev?.id || nextId++,
                olt_id: olt.id,
                pon_port_id: matchedPon?.id || prev?.pon_port_id || 1,
                board: d.slot || 1,
                port: d.port || 1,
                onu_index: null,
                serial_number: snUpper,
                onu_type: d.onuModel || 'ALL',
                is_authorized: false,
                customer_name: null,
                address: null,
                external_id: snUpper,
                zone_id: null,
                odb_id: null,
                odb_port: null,
                vlan_id: defaultVlan,
                speed_profile_id: 1,
                tcont_profile_id: 1,
                onu_mode: 'Routing',
                wan_mode: 'PPPOE',
                config_method: 'OMCI',
                wan_remote_access: 'Enabled from everywhere in the internet',
                wan_remote_allowed_subnet: '0.0.0.0/0',
                tr069_profile_id: 1,
                tr069_status: 'DISABLED',
                tr069_last_inform: null,
                wifi_ssid: null,
                wifi_password: null,
                pppoe_username: null,
                pppoe_password: null,
                hotspot_bridge_vlan: null,
                admin_state: 'ENABLED',
                phase_state: 'Unconfigured',
                onu_rx_dbm: null,
                onu_tx_dbm: null,
                olt_rx_dbm: null,
                distance_m: 0,
                temperature_c: 0,
                ip_address: null,
                firmware_ver: d.firmwareVersion || 'V2.1.0',
                detected_ago: prev?.detected_ago || discoveredIso,
                last_online_at: prev?.last_online_at || discoveredIso,
                last_offline_reason: 'Waiting Authorization',
              };
            });

            const nextState: SmartOltDatabaseState = {
              ...latestState,
              onus: [...preservedOnus, ...newUncfg],
            };
            await this.deps.saveState(nextState, tenantId);
            this.deps.broadcastSse(
              tenantId,
              'uncfg_discovered',
              {
                oltId: olt.id,
                discoveredCount: newUncfg.length,
                uncfgOnus: newUncfg,
                updatedAt: discoveredIso,
              },
              olt.id
            );
          } catch (err) {
            this.lastError = (err as Error).message;
          }
        }
      }
      this.totalUncfgCycles++;
      this.lastUncfgRunAt = new Date().toISOString();
    } finally {
      this.runningUncfg = false;
    }
  }

  private async runOpticalCycle(onlyTenantId?: string): Promise<void> {
    if (this.runningOptical) return;
    this.runningOptical = true;
    try {
      const tenantIds = onlyTenantId ? [onlyTenantId] : this.deps.getTenantIds();
      for (const tenantId of tenantIds) {
        let state: SmartOltDatabaseState;
        try {
          state = await this.deps.loadState(tenantId);
        } catch {
          continue;
        }

        const onlineOlts = (state.olts || []).filter(
          (o) => o.status === 'ONLINE' && !this.deps.isBlockedOlt(o)
        );
        for (const olt of onlineOlts) {
          try {
            const oltAuthOnus = state.onus.filter(
              (u) => u.olt_id === olt.id && u.is_authorized && u.onu_index && u.onu_index > 0
            );
            if (oltAuthOnus.length === 0) continue;

            // Collect unique GPON ports with active ONUs (cap 16 ports per cycle for gentle VTY load)
            const uniquePorts = Array.from(
              new Set(oltAuthOnus.map((u) => `1/${u.board}/${u.port}`))
            ).slice(0, 16);

            const cmds = [
              'show gpon onu state',
              ...uniquePorts.map((bp) => `show pon power onu-rx gpon-olt_${bp}`),
            ];

            const res = await this.deps.executeLowPriorityTelnet(olt, cmds, 18_000);
            if (!res.ok || res.skipped || !res.output) continue;

            const parsedStates = parseZteOnuStateOutput(res.output);
            const stateByKey = new Map<string, typeof parsedStates[number]>();
            for (const s of parsedStates) {
              stateByKey.set(s.fullInterface.toLowerCase(), s);
            }
            const powerRxMap = parseZtePonPowerRxTable(res.output);

            if (stateByKey.size === 0 && powerRxMap.size === 0) continue;

            const latestState = await this.deps.loadState(tenantId);
            const nowMs = Date.now();
            const nowIso = new Date(nowMs).toISOString();
            let modified = false;
            const changedOnus: OnuRecord[] = [];

            const updatedOnus = latestState.onus.map((u) => {
              if (u.olt_id !== olt.id || !u.is_authorized || !u.onu_index) return u;
              const coord = `1/${u.board}/${u.port}:${u.onu_index}`;
              const key = `gpon-onu_${coord}`.toLowerCase();
              const st = stateByKey.get(key);
              const rxVal = powerRxMap.has(key) ? powerRxMap.get(key)! : undefined;
              if (!st && rxVal === undefined) return u;

              const prevPhase = u.phase_state;
              const nextPhase = st ? st.phaseState : u.phase_state;
              const nextRx =
                nextPhase === 'working'
                  ? rxVal !== undefined
                    ? rxVal
                    : u.onu_rx_dbm
                  : null;

              const phaseChanged = nextPhase !== prevPhase;
              const rxChanged =
                typeof nextRx === 'number' &&
                (u.onu_rx_dbm === null || Math.abs(nextRx - u.onu_rx_dbm) >= 0.15);

              if (!phaseChanged && !rxChanged) return u;

              modified = true;
              const nextOnu: OnuRecord = {
                ...u,
                phase_state: nextPhase,
                onu_rx_dbm: nextRx,
                ...(nextPhase !== 'working' ? { ip_address: null } : {}),
              };
              changedOnus.push(nextOnu);

              // Record optical telemetry sample for historical graphs
              this.deps.recordOpticalSample({
                onu_id: nextOnu.id,
                olt_id: olt.id,
                onu_interface: `gpon-onu_${coord}`,
                recorded_at: nowMs,
                download_mbps: 0,
                upload_mbps: 0,
                rx_bytes: 0,
                tx_bytes: 0,
                onu_rx_dbm: nextRx,
                olt_rx_dbm: nextOnu.olt_rx_dbm,
                onu_tx_dbm: nextOnu.onu_tx_dbm,
                phase_state: nextPhase,
              });

              // Evaluate smart alert transitions
              const custName = nextOnu.customer_name || nextOnu.serial_number;
              if (prevPhase === 'working' && nextPhase === 'LOS') {
                this.pushAlert({
                  id: `al_${nowMs}_${nextOnu.id}_los`,
                  tenantId,
                  oltId: olt.id,
                  oltName: olt.name,
                  onuId: nextOnu.id,
                  serialNumber: nextOnu.serial_number,
                  customerName: custName,
                  coord,
                  kind: 'LOS',
                  message: `Optical LOS terdeteksi pada ${custName} (${coord})`,
                  rxDbm: null,
                  phaseState: nextPhase,
                  createdAt: nowIso,
                });
              } else if (prevPhase === 'working' && nextPhase === 'DyingGasp') {
                this.pushAlert({
                  id: `al_${nowMs}_${nextOnu.id}_pwr`,
                  tenantId,
                  oltId: olt.id,
                  oltName: olt.name,
                  onuId: nextOnu.id,
                  serialNumber: nextOnu.serial_number,
                  customerName: custName,
                  coord,
                  kind: 'PWRFAIL',
                  message: `Power Fail / DyingGasp pada ${custName} (${coord})`,
                  rxDbm: null,
                  phaseState: nextPhase,
                  createdAt: nowIso,
                });
              } else if (
                (prevPhase === 'LOS' || prevPhase === 'DyingGasp' || prevPhase === 'OffLine') &&
                nextPhase === 'working'
              ) {
                this.pushAlert({
                  id: `al_${nowMs}_${nextOnu.id}_rec`,
                  tenantId,
                  oltId: olt.id,
                  oltName: olt.name,
                  onuId: nextOnu.id,
                  serialNumber: nextOnu.serial_number,
                  customerName: custName,
                  coord,
                  kind: 'RECOVERED',
                  message: `${custName} kembali Online${nextRx !== null ? ` (${nextRx.toFixed(2)} dBm)` : ''}`,
                  rxDbm: nextRx,
                  phaseState: nextPhase,
                  createdAt: nowIso,
                });
              } else if (
                nextPhase === 'working' &&
                typeof nextRx === 'number' &&
                nextRx <= -27.5
              ) {
                this.pushAlert({
                  id: `al_${nowMs}_${nextOnu.id}_low`,
                  tenantId,
                  oltId: olt.id,
                  oltName: olt.name,
                  onuId: nextOnu.id,
                  serialNumber: nextOnu.serial_number,
                  customerName: custName,
                  coord,
                  kind: 'LOW_SIGNAL',
                  message: `Redaman kritis ${nextRx.toFixed(2)} dBm pada ${custName} (${coord})`,
                  rxDbm: nextRx,
                  phaseState: nextPhase,
                  createdAt: nowIso,
                });
              }

              return nextOnu;
            });

            if (modified) {
              await this.deps.saveState({ ...latestState, onus: updatedOnus }, tenantId);
              this.totalOnusUpdated += changedOnus.length;
              // Push individual SSE updates for up to 25 changed ONUs so UI refreshes live
              for (const c of changedOnus.slice(0, 25)) {
                this.deps.upsertSingleOnu(tenantId, c);
                this.deps.broadcastSse(
                  tenantId,
                  'onu_signal_updated',
                  {
                    onuId: c.id,
                    oltId: olt.id,
                    updatedFields: {
                      phase_state: c.phase_state,
                      onu_rx_dbm: c.onu_rx_dbm,
                      ip_address: c.ip_address,
                    },
                    updatedAt: nowIso,
                  },
                  olt.id
                );
              }
            }
          } catch (err) {
            this.lastError = (err as Error).message;
          }
        }
      }
      this.totalOpticalCycles++;
      this.lastOpticalRunAt = new Date().toISOString();
    } finally {
      this.runningOptical = false;
    }
  }
}
