import express from 'express';
import { AsyncLocalStorage } from 'async_hooks';
import net from 'net';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import pg from 'pg';
import Database from 'better-sqlite3';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import {
  INITIAL_DB_STATE,
  DEFAULT_APP_USERS,
  SmartOltDatabaseState,
  OltRecord,
  PonPortRecord,
  UplinkPortRecord,
  OltCardRecord,
  VlanRecord,
  OnuRecord,
  AppUserRecord,
  TenantRecord,
  TenantWithStats,
} from './src/services/mockDatabase.js';
import {
  cleanZteCliText,
  isEponBoard,
  isEponInterface,
  parseZteRunningConfig,
  parseZteUncfgOutput,
  parseZteOnuStateOutput,
  parseZteOnuBaseinfoOutput,
  parseZteCardOutput,
  parseZteOnuDetailInfo,
  parseZteMultiOnuDetailInfo,
  parseZteWanIpOutput,
  parseZteMultiWanIpOutput,
  parseZtePonPowerRxTable,
  parseZteOpticalAttenuation,
  parseZteInterfaceTraffic,
  parseZteMultiInterfaceTraffic,
  findNextAvailableOnuIndex,
} from './src/services/oltEngine.js';
import { OltSessionPool, TelnetJobPriority } from './server/olt/OltSessionPool.js';
import { OnuIndexStore } from './server/db/OnuIndexStore.js';
import { sseEventHub } from './server/realtime/SseEventHub.js';
import { OltBackgroundScheduler } from './server/jobs/OltBackgroundScheduler.js';

function isOltSlotEpon(
  state: Pick<SmartOltDatabaseState, 'olt_cards' | 'pon_ports' | 'olts'>,
  oltId: number,
  slotNum: number
): boolean {
  const card = (state.olt_cards || []).find((c) => c.olt_id === oltId && c.slot === slotNum);
  if (card) {
    return isEponBoard(card.real_type || card.type);
  }
  const port = (state.pon_ports || []).find(
    (p) => p.olt_id === oltId && (p.slot === slotNum || Number(p.interface_name.split('/')[1]) === slotNum)
  );
  if (port) {
    return isEponInterface(port.interface_name) || isEponBoard(port.board_model);
  }
  const olt = (state.olts || []).find((o) => o.id === oltId);
  const ponTypes = String(olt?.supported_pon_types || '').toUpperCase();
  if (ponTypes.includes('EPON') && !ponTypes.includes('GPON')) return true;
  return false;
}

function hasOltEponBoard(
  state: Pick<SmartOltDatabaseState, 'olt_cards' | 'pon_ports' | 'olts'>,
  oltId: number
): boolean {
  const olt = (state.olts || []).find((o) => o.id === oltId);
  if (String(olt?.supported_pon_types || '').toUpperCase().includes('EPON')) return true;
  if ((state.olt_cards || []).some((c) => c.olt_id === oltId && isEponBoard(c.real_type || c.type))) {
    return true;
  }
  if (
    (state.pon_ports || []).some(
      (p) => p.olt_id === oltId && (isEponInterface(p.interface_name) || isEponBoard(p.board_model))
    )
  ) {
    return true;
  }
  return false;
}

function buildPonOltIf(
  state: Pick<SmartOltDatabaseState, 'olt_cards' | 'pon_ports' | 'olts'>,
  oltId: number,
  board: number,
  port: number
): { isEpon: boolean; oltIf: string; onuIf: (idx: number) => string } {
  const isEpon = isOltSlotEpon(state, oltId, board);
  const oltIf = `${isEpon ? 'epon-olt_' : 'gpon-olt_'}1/${board}/${port}`;
  return {
    isEpon,
    oltIf,
    onuIf: (idx: number) => `${isEpon ? 'epon-onu_' : 'gpon-onu_'}1/${board}/${port}:${idx}`,
  };
}

function dedupeUplinkPorts(uplinks: UplinkPortRecord[] | undefined | null): UplinkPortRecord[] {
  if (!Array.isArray(uplinks) || uplinks.length <= 1) {
    return Array.isArray(uplinks) ? uplinks : [];
  }
  const byKey = new Map<string, UplinkPortRecord>();
  const scoreUplink = (u: UplinkPortRecord): number => {
    let score = 0;
    if (u.description && u.description.trim().length > 0) score += 2;
    if (u.tagged_vlans && !/^(?:Hybrid:\s*(?:102|none))?$/i.test(u.tagged_vlans.trim())) score += 3;
    if (u.pvid_untag && u.pvid_untag !== 41 && u.pvid_untag !== 1) score += 1;
    if (u.signal_dbm && u.signal_dbm.trim().length > 0) score += 1;
    return score;
  };
  for (const item of uplinks) {
    if (!item || !item.name) continue;
    const key = `${item.olt_id}:${item.name.trim().toLowerCase()}`;
    const prev = byKey.get(key);
    if (!prev || scoreUplink(item) > scoreUplink(prev)) {
      byKey.set(key, prev ? { ...prev, ...item, id: prev.id } : item);
    }
  }
  const parseTuple = (ifName: string): [number, number, number] => {
    const m = ifName.match(/_(\d+)\/(\d+)\/(\d+)$/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [99, 99, 99];
  };
  return Array.from(byKey.values()).sort((a, b) => {
    if (a.olt_id !== b.olt_id) return a.olt_id - b.olt_id;
    const [a1, a2, a3] = parseTuple(a.name);
    const [b1, b2, b3] = parseTuple(b.name);
    return a1 - b1 || a2 - b2 || a3 - b3 || a.name.localeCompare(b.name);
  });
}

process.env.TZ = 'Asia/Jakarta';
dotenv.config();

// ============================================================================
// 0. EXPRESS APP & GLOBAL HTTP SECURITY HARDENING
// ============================================================================
const { Pool } = pg;
const app = express();

// Nonaktifkan header X-Powered-By & ETag agar fingerprint Node.js/Express tidak terekspos ke Shodan
app.disable('x-powered-by');
app.set('etag', false);
app.set('trust proxy', 1);
app.use(express.json({ limit: '60mb' }));

// Blokir langsung probe scanner umum (Shodan/bot/vulnerability scanner) tanpa respons fingerprint
const BLOCKED_PROBE_PATTERNS = [
  /^\/\.(env|git|hg|svn|aws|htaccess|htpasswd|DS_Store)/i,
  /^\/(wp-admin|wp-login|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma|adminer|server-status|cgi-bin|boaform|HNAP1)/i,
  /\.(php|asp|aspx|jsp|cgi|sql|bak|old|orig|swp)$/i,
];
app.use((req, res, next) => {
  const reqPath = req.path || '';
  if (!reqPath.startsWith('/api/') && BLOCKED_PROBE_PATTERNS.some((rx) => rx.test(reqPath))) {
    res.status(404).end();
    return;
  }
  next();
});

// Rate-limiter global per IP untuk endpoint /api (anti-DDoS / scraping / brute-force)
const globalApiRateWindow = new Map<string, { count: number; resetAt: number }>();
app.use('/api', (req, res, next) => {
  const now = Date.now();
  if (globalApiRateWindow.size > 5000) {
    for (const [k, v] of globalApiRateWindow.entries()) {
      if (v.resetAt <= now) globalApiRateWindow.delete(k);
    }
  }
  const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
  const existing = globalApiRateWindow.get(clientIp);
  if (!existing || existing.resetAt <= now) {
    globalApiRateWindow.set(clientIp, { count: 1, resetAt: now + 60_000 });
    next();
    return;
  }
  if (existing.count >= 300) {
    res.status(429).json({ ok: false, error: 'Too many requests. Please slow down.' });
    return;
  }
  existing.count++;
  next();
});

// Transparent Gzip compression for large JSON API responses (>8 KB) — shrinks 10,000 ONUs from ~10MB to ~650KB
app.use('/api', (req, res, next) => {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (!acceptEncoding.includes('gzip')) {
    next();
    return;
  }
  const origJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    try {
      const jsonStr = JSON.stringify(body);
      if (jsonStr.length < 8192) {
        return origJson(body);
      }
      const buf = Buffer.from(jsonStr, 'utf8');
      zlib.gzip(buf, { level: 4 }, (err, compressed) => {
        if (err || res.headersSent) {
          if (!res.headersSent) {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.send(buf);
          }
          return;
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', String(compressed.length));
        res.end(compressed);
      });
      return res;
    } catch {
      return origJson(body);
    }
  }) as typeof res.json;
  next();
});

// Pasang HTTP Security Headers di semua response tanpa memblokir iframe preview
app.use((req, res, next) => {
  res.removeHeader('X-Powered-By');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  if (process.env.NODE_ENV === 'production' && process.cwd() !== '/app/applet') {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (req.secure || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
  }
  if (req.path.startsWith('/api')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
});

// Password bootstrap admin disimpan HANYA di server (tidak pernah dibundle ke frontend JS)
const DEFAULT_ADMIN_PASSWORD = process.env.ADMIN_DEFAULT_PASSWORD || '11013009';

/**
 * Validasi host/IP tujuan agar server tidak rentan terhadap SSRF
 * ke alamat metadata cloud (169.254.0.0/16), wildcard 0.0.0.0, atau loopback internal.
 */
function isBlockedSsrfHost(
  rawHost: string,
  options: { allowLoopback?: boolean } = {}
): boolean {
  const host = String(rawHost || '').trim().toLowerCase();
  if (!host || host.length > 253 || !/^[a-z0-9.\-:[\]]+$/.test(host)) {
    return true;
  }
  const cleanHost = host.replace(/^\[|\]$/g, '');
  if (
    cleanHost === '0.0.0.0' ||
    cleanHost === '::' ||
    cleanHost === 'metadata.google.internal' ||
    cleanHost === 'metadata' ||
    cleanHost.startsWith('169.254.') ||
    cleanHost.startsWith('fe80:')
  ) {
    return true;
  }
  if (!options.allowLoopback) {
    if (
      cleanHost === 'localhost' ||
      cleanHost === '::1' ||
      cleanHost.startsWith('127.')
    ) {
      return true;
    }
  }
  return false;
}

function isValidTcpPort(port: unknown): boolean {
  const num = Number(port);
  return Number.isInteger(num) && num >= 1 && num <= 65535;
}

// ============================================================================
// 1. POSTGRESQL CONNECTION CONFIG (Default: localhost:5436, user: likhin)
// ============================================================================
export interface PgConnectionConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

function isValidPgIdentifier(name: string): boolean {
  return /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(name);
}

const pgSslConfig =
  String(process.env.PG_SSL || '').toLowerCase() === 'true'
    ? { rejectUnauthorized: String(process.env.PG_SSL_REJECT_UNAUTHORIZED || 'true').toLowerCase() !== 'false' }
    : undefined;

let currentPgConfig: PgConnectionConfig = {
  host: process.env.PG_HOST || 'localhost',
  port: Number(process.env.PG_PORT || 5436),
  user: process.env.PG_USER || 'likhin',
  password:
    process.env.PG_PASSWORD ??
    (process.env.NODE_ENV === 'production' ? '' : '11013009'),
  database: process.env.PG_DATABASE || 'smartolt_db',
};

let pgPool: pg.Pool | null = null;
let activeDbEngine = `PostgreSQL (${currentPgConfig.host}:${currentPgConfig.port})`;
let pgConnected = false;
let pgLastError: string | null = null;

// Local SQLite fallback when running inside cloud preview where user's localhost:5436 is not present.
// When running inside the AI Studio workspace (/app/applet), store runtime SQLite files in /tmp
// so binary .sqlite / .sqlite-shm / .sqlite-wal files are never committed to GitHub.
const isAiStudioWorkspace = process.cwd() === '/app/applet';
const dataDir = isAiStudioWorkspace
  ? '/tmp/smartolt_data'
  : path.resolve(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}
const sqlitePath =
  process.env.SQLITE_PATH || path.join(dataDir, 'smartolt_live.sqlite');
const sqliteDb = new Database(sqlitePath);
sqliteDb.pragma('journal_mode = WAL');
sqliteDb.pragma('synchronous = NORMAL');
sqliteDb.pragma('cache_size = -64000');
sqliteDb.pragma('temp_store = MEMORY');
sqliteDb.pragma('mmap_size = 268435456');

sqliteDb.exec(`
  CREATE TABLE IF NOT EXISTS smartolt_relational_store (
    store_key TEXT PRIMARY KEY,
    json_payload TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS onu_telemetry_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    onu_id INTEGER NOT NULL,
    olt_id INTEGER NOT NULL,
    onu_interface TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    download_mbps REAL NOT NULL DEFAULT 0,
    upload_mbps REAL NOT NULL DEFAULT 0,
    rx_bytes INTEGER DEFAULT 0,
    tx_bytes INTEGER DEFAULT 0,
    onu_rx_dbm REAL DEFAULT NULL,
    olt_rx_dbm REAL DEFAULT NULL,
    onu_tx_dbm REAL DEFAULT NULL,
    phase_state TEXT NOT NULL DEFAULT 'working'
  );

  CREATE INDEX IF NOT EXISTS idx_onu_telemetry_onu_time
    ON onu_telemetry_samples (onu_id, recorded_at);

  CREATE TABLE IF NOT EXISTS olt_interface_telemetry_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    olt_id INTEGER NOT NULL,
    interface_name TEXT NOT NULL,
    interface_type TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    download_mbps REAL NOT NULL DEFAULT 0,
    upload_mbps REAL NOT NULL DEFAULT 0,
    in_bytes INTEGER DEFAULT 0,
    out_bytes INTEGER DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_olt_if_telemetry_time
    ON olt_interface_telemetry_samples (olt_id, interface_name, recorded_at);

  CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    username TEXT NOT NULL,
    role TEXT NOT NULL,
    ip_address TEXT NOT NULL,
    user_agent TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires
    ON auth_sessions (expires_at);

  CREATE TABLE IF NOT EXISTS backup_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    label TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at_wib TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    olts_count INTEGER NOT NULL DEFAULT 0,
    onus_count INTEGER NOT NULL DEFAULT 0,
    zones_count INTEGER NOT NULL DEFAULT 0,
    rks_count INTEGER NOT NULL DEFAULT 0,
    users_count INTEGER NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    json_payload TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_branding (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    brand_name TEXT NOT NULL DEFAULT 'JETCYBERNET',
    brand_logo TEXT NOT NULL DEFAULT '',
    page_title TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS saas_tenants (
    id TEXT PRIMARY KEY,
    slug TEXT UNIQUE NOT NULL,
    company_name TEXT NOT NULL,
    owner_name TEXT NOT NULL DEFAULT '',
    admin_username TEXT NOT NULL,
    admin_email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    plan_name TEXT NOT NULL DEFAULT 'Standard ISP',
    monthly_price REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    isolation_reason TEXT NOT NULL DEFAULT '',
    isolated_at TEXT DEFAULT NULL,
    expires_at TEXT DEFAULT NULL,
    max_olts INTEGER NOT NULL DEFAULT 0,
    max_users INTEGER NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_ui_preferences (
    tenant_id TEXT NOT NULL DEFAULT 'root',
    user_id INTEGER NOT NULL,
    sidebar_collapsed INTEGER NOT NULL DEFAULT 0,
    configured_onus_per_page INTEGER NOT NULL DEFAULT 50,
    uncfg_first_seen_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (tenant_id, user_id)
  );
`);

// Safe idempotent column migrations for multi-tenant isolation on existing SQLite DBs
for (const alterSql of [
  `ALTER TABLE auth_sessions ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'root'`,
  `ALTER TABLE auth_sessions ADD COLUMN impersonator_json TEXT DEFAULT NULL`,
  `ALTER TABLE backup_snapshots ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'root'`,
  `ALTER TABLE onu_telemetry_samples ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'root'`,
  `ALTER TABLE olt_interface_telemetry_samples ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'root'`,
]) {
  try {
    sqliteDb.exec(alterSql);
  } catch {
    // Column already exists
  }
}

try {
  sqliteDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_tenant ON auth_sessions (tenant_id);
    CREATE INDEX IF NOT EXISTS idx_backup_snapshots_tenant ON backup_snapshots (tenant_id, created_at_ms);
    CREATE INDEX IF NOT EXISTS idx_onu_telemetry_tenant ON onu_telemetry_samples (tenant_id, onu_id, recorded_at);
    CREATE INDEX IF NOT EXISTS idx_olt_if_telemetry_tenant ON olt_interface_telemetry_samples (tenant_id, olt_id, interface_name, recorded_at);
  `);
} catch {
  // ignore index migration warning
}

// Phase 2: Indexed relational SQLite store for sub-5ms ONU pagination, KPI summary, and log search
const onuIndexStore = new OnuIndexStore(sqliteDb);

const POSTGRES_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS smartolt_relational_store (
    store_key VARCHAR(64) PRIMARY KEY,
    json_payload TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS olts (
    id INTEGER PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    manufacturer VARCHAR(32) NOT NULL DEFAULT 'ZTE',
    hardware_model VARCHAR(64) NOT NULL DEFAULT 'ZTE-C300M',
    firmware_version VARCHAR(32) NOT NULL DEFAULT 'V2.1.0',
    ip_address VARCHAR(45) NOT NULL,
    vpn_name VARCHAR(64) DEFAULT '',
    vpn_subnet VARCHAR(45) DEFAULT '',
    telnet_port INTEGER NOT NULL DEFAULT 23,
    ssh_port INTEGER NOT NULL DEFAULT 22,
    protocol VARCHAR(16) NOT NULL DEFAULT 'TELNET',
    olt_username VARCHAR(64) NOT NULL,
    olt_password VARCHAR(128) NOT NULL,
    enable_password VARCHAR(128) DEFAULT 'zxr10',
    snmp_read_community VARCHAR(128) NOT NULL,
    snmp_write_community VARCHAR(128) NOT NULL,
    snmp_port INTEGER NOT NULL DEFAULT 161,
    snmp_traps_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    iptv_module BOOLEAN NOT NULL DEFAULT FALSE,
    supported_pon_types VARCHAR(64) NOT NULL DEFAULT 'GPON',
    uplink_interface VARCHAR(64) NOT NULL DEFAULT 'gei_1/19/3',
    warning_rx_dbm NUMERIC(5,2) NOT NULL DEFAULT -28.00,
    critical_rx_dbm NUMERIC(5,2) NOT NULL DEFAULT -30.00,
    ntp_servers VARCHAR(255) DEFAULT '20.101.57.9, 216.239.35.4',
    tr069_profile_name VARCHAR(64) DEFAULT 'DEFAULT-ACS',
    status VARCHAR(32) NOT NULL DEFAULT 'ONLINE',
    last_polled_at VARCHAR(64) DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS pon_ports (
    id INTEGER PRIMARY KEY,
    olt_id INTEGER NOT NULL REFERENCES olts(id) ON DELETE CASCADE,
    rack SMALLINT NOT NULL DEFAULT 1,
    shelf SMALLINT NOT NULL DEFAULT 3,
    slot SMALLINT NOT NULL DEFAULT 3,
    port_number SMALLINT NOT NULL,
    interface_name VARCHAR(32) NOT NULL,
    board_model VARCHAR(32) NOT NULL DEFAULT 'GTGH',
    description VARCHAR(128) DEFAULT '',
    admin_state VARCHAR(16) NOT NULL DEFAULT 'ENABLED',
    oper_status VARCHAR(16) NOT NULL DEFAULT 'Up',
    online_onus INTEGER NOT NULL DEFAULT 0,
    total_onus INTEGER NOT NULL DEFAULT 0,
    avg_signal_dbm NUMERIC(6,2) DEFAULT NULL,
    tx_power_dbm NUMERIC(6,3) NOT NULL DEFAULT 10.500,
    max_onu_capacity INTEGER NOT NULL DEFAULT 128
  );

  CREATE TABLE IF NOT EXISTS vlans (
    id INTEGER PRIMARY KEY,
    olt_id INTEGER NOT NULL REFERENCES olts(id) ON DELETE CASCADE,
    vlan_id INTEGER NOT NULL,
    name VARCHAR(64) NOT NULL,
    description VARCHAR(150) DEFAULT '',
    service_type VARCHAR(32) NOT NULL DEFAULT 'PPPOE',
    used_for_mgmt_tr069_voip BOOLEAN NOT NULL DEFAULT FALSE,
    used_for_iptv BOOLEAN NOT NULL DEFAULT FALSE,
    dhcp_snooping BOOLEAN NOT NULL DEFAULT FALSE,
    lan_to_lan BOOLEAN NOT NULL DEFAULT FALSE,
    onus_count INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS onus (
    id BIGINT PRIMARY KEY,
    olt_id INTEGER NOT NULL REFERENCES olts(id) ON DELETE CASCADE,
    pon_port_id INTEGER NOT NULL,
    board SMALLINT NOT NULL DEFAULT 3,
    port SMALLINT NOT NULL,
    onu_index SMALLINT DEFAULT NULL,
    serial_number VARCHAR(32) NOT NULL,
    onu_type VARCHAR(50) NOT NULL DEFAULT 'ALL',
    is_authorized BOOLEAN NOT NULL DEFAULT FALSE,
    customer_name VARCHAR(150) DEFAULT NULL,
    address VARCHAR(255) DEFAULT NULL,
    vlan_id INTEGER DEFAULT NULL,
    onu_mode VARCHAR(32) NOT NULL DEFAULT 'Routing',
    wan_mode VARCHAR(64) NOT NULL DEFAULT 'PPPOE',
    config_method VARCHAR(16) NOT NULL DEFAULT 'OMCI',
    wan_remote_access VARCHAR(128) NOT NULL DEFAULT 'Enabled from everywhere in the internet',
    wan_remote_allowed_subnet VARCHAR(64) NOT NULL DEFAULT '0.0.0.0/0',
    pppoe_username VARCHAR(100) DEFAULT NULL,
    pppoe_password VARCHAR(100) DEFAULT NULL,
    phase_state VARCHAR(32) NOT NULL DEFAULT 'working',
    onu_rx_dbm NUMERIC(6,3) DEFAULT NULL,
    onu_tx_dbm NUMERIC(6,3) DEFAULT NULL,
    olt_rx_dbm NUMERIC(6,3) DEFAULT NULL,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS provisioning_logs (
    id BIGINT PRIMARY KEY,
    olt_id INTEGER NOT NULL,
    onu_id BIGINT DEFAULT NULL,
    serial_number VARCHAR(32) NOT NULL,
    action_type VARCHAR(64) NOT NULL,
    interface_target VARCHAR(64) NOT NULL,
    summary_text VARCHAR(255) DEFAULT NULL,
    cli_script TEXT NOT NULL,
    olt_response TEXT DEFAULT NULL,
    execution_status VARCHAR(32) NOT NULL DEFAULT 'SUCCESS',
    executed_by VARCHAR(64) NOT NULL DEFAULT 'likhin',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at VARCHAR(64) NOT NULL
  );

  CREATE TABLE IF NOT EXISTS onu_telemetry_samples (
    id BIGSERIAL PRIMARY KEY,
    onu_id BIGINT NOT NULL,
    olt_id INTEGER NOT NULL,
    onu_interface VARCHAR(64) NOT NULL,
    recorded_at BIGINT NOT NULL,
    download_mbps DOUBLE PRECISION NOT NULL DEFAULT 0,
    upload_mbps DOUBLE PRECISION NOT NULL DEFAULT 0,
    rx_bytes BIGINT DEFAULT 0,
    tx_bytes BIGINT DEFAULT 0,
    onu_rx_dbm DOUBLE PRECISION DEFAULT NULL,
    olt_rx_dbm DOUBLE PRECISION DEFAULT NULL,
    onu_tx_dbm DOUBLE PRECISION DEFAULT NULL,
    phase_state VARCHAR(32) NOT NULL DEFAULT 'working'
  );

  CREATE TABLE IF NOT EXISTS olt_interface_telemetry_samples (
    id BIGSERIAL PRIMARY KEY,
    olt_id INTEGER NOT NULL,
    interface_name VARCHAR(64) NOT NULL,
    interface_type VARCHAR(16) NOT NULL,
    recorded_at BIGINT NOT NULL,
    download_mbps DOUBLE PRECISION NOT NULL DEFAULT 0,
    upload_mbps DOUBLE PRECISION NOT NULL DEFAULT 0,
    in_bytes BIGINT DEFAULT 0,
    out_bytes BIGINT DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS app_branding (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    brand_name VARCHAR(120) NOT NULL DEFAULT 'JETCYBERNET',
    brand_logo TEXT NOT NULL DEFAULT '',
    page_title VARCHAR(200) NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE INDEX IF NOT EXISTS idx_onus_olt_auth_phase
    ON onus (olt_id, is_authorized, phase_state);
  CREATE INDEX IF NOT EXISTS idx_onus_sn
    ON onus (serial_number);
  CREATE INDEX IF NOT EXISTS idx_onus_rx
    ON onus (onu_rx_dbm) WHERE is_authorized = TRUE;
  CREATE INDEX IF NOT EXISTS idx_prov_logs_olt_id
    ON provisioning_logs (olt_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_onu_telemetry_onu_time
    ON onu_telemetry_samples (onu_id, recorded_at DESC);
`;

function formatPgError(err: unknown): string {
  if (!err) return 'Unknown error';
  const anyErr = err as {
    message?: string;
    code?: string;
    errors?: Array<{ message?: string; code?: string; address?: string; port?: number }>;
  };
  if (Array.isArray(anyErr.errors) && anyErr.errors.length > 0) {
    const parts = anyErr.errors.map(
      (e) => `${e.code || 'ERR'} ${e.address || ''}:${e.port || ''}`.trim()
    );
    return `${anyErr.code || 'AggregateError'} (${parts.join(', ')})`;
  }
  return anyErr.message || anyErr.code || String(err);
}

async function tryConnectSingleHost(
  host: string,
  port: number,
  user: string,
  password: string,
  targetDb: string
): Promise<{ pool: pg.Pool; resolvedDb: string }> {
  if (!isValidPgIdentifier(targetDb)) {
    throw new Error('Nama database PostgreSQL tidak valid (hanya huruf, angka, dan underscore).');
  }
  const timeoutMs = isAiStudioWorkspace ? 800 : 2500;
  // 1. Try connecting directly to targetDb first
  const directPool = new Pool({
    host,
    port,
    user,
    password,
    database: targetDb,
    max: 15,
    connectionTimeoutMillis: timeoutMs,
    idleTimeoutMillis: 30000,
    statement_timeout: 30000,
    ssl: pgSslConfig,
  });

  try {
    await directPool.query('SELECT 1');
    return { pool: directPool, resolvedDb: targetDb };
  } catch (directErr) {
    await directPool.end().catch(() => {});
    const errCode = (directErr as { code?: string }).code;
    // If error is NOT "database does not exist" (3D000), rethrow connection/auth error immediately
    if (errCode !== '3D000') {
      throw directErr;
    }
  }

  // 2. Database does not exist yet (3D000): connect to default maintenance DB ('postgres', user, or 'template1') to create it
  const adminDbs = Array.from(new Set(['postgres', user, 'template1']));
  let lastAdminErr: unknown = null;

  for (const adminDb of adminDbs) {
    const adminPool = new Pool({
      host,
      port,
      user,
      password,
      database: adminDb,
      connectionTimeoutMillis: 2500,
      statement_timeout: 15000,
      ssl: pgSslConfig,
    });
    try {
      const dbCheck = await adminPool.query(
        `SELECT 1 FROM pg_database WHERE datname = $1`,
        [targetDb]
      );
      if (dbCheck.rowCount === 0) {
        await adminPool.query(`CREATE DATABASE "${targetDb}"`);
        console.log(
          `[PostgreSQL] Created database "${targetDb}" on ${host}:${port}`
        );
      }
      await adminPool.end().catch(() => {});

      const createdPool = new Pool({
        host,
        port,
        user,
        password,
        database: targetDb,
        max: 15,
        connectionTimeoutMillis: 3000,
        idleTimeoutMillis: 30000,
        statement_timeout: 30000,
        ssl: pgSslConfig,
      });
      await createdPool.query('SELECT 1');
      return { pool: createdPool, resolvedDb: targetDb };
    } catch (adminErr) {
      lastAdminErr = adminErr;
      await adminPool.end().catch(() => {});
    }
  }

  throw lastAdminErr || new Error(`Could not create database ${targetDb}`);
}

async function initPostgresConnection(cfg: PgConnectionConfig): Promise<{
  connected: boolean;
  error?: string;
}> {
  currentPgConfig = cfg;

  // Inside Docker, localhost:5436 on the host or the dedicated smartolt-postgres container (port 5436)
  // is probed automatically when user configures localhost / 127.0.0.1 / host.docker.internal.
  const isLocalTarget = [
    'localhost',
    '127.0.0.1',
    'host.docker.internal',
    'smartolt-postgres',
  ].includes(cfg.host.trim().toLowerCase());
  const candidateHosts = isLocalTarget
    ? isAiStudioWorkspace
      ? ['127.0.0.1']
      : Array.from(
          new Set([
            'localhost',
            '127.0.0.1',
            'host.docker.internal',
            'smartolt-postgres',
            '172.17.0.1',
            '172.18.0.1',
            cfg.host.trim(),
          ])
        )
    : [cfg.host.trim()];

  const errorsByHost: string[] = [];

  for (const candidateHost of candidateHosts) {
    try {
      const { pool, resolvedDb } = await tryConnectSingleHost(
        candidateHost,
        Number(cfg.port),
        cfg.user,
        cfg.password,
        cfg.database
      );

      if (pgPool) {
        await pgPool.end().catch(() => {});
      }
      pgPool = pool;
      await pgPool.query(POSTGRES_SCHEMA_SQL);

      // Hydrate real historical telemetry samples from PostgreSQL into local SQLite cache on connect
      try {
        const localIfCount = (
          sqliteDb
            .prepare(`SELECT COUNT(*) AS cnt FROM olt_interface_telemetry_samples`)
            .get() as { cnt: number }
        ).cnt;
        if (localIfCount === 0) {
          const pgIfRows = await pgPool.query(
            `SELECT olt_id, interface_name, interface_type, recorded_at, download_mbps, upload_mbps, in_bytes, out_bytes
             FROM olt_interface_telemetry_samples
             ORDER BY recorded_at ASC
             LIMIT 25000`
          );
          const insIf = sqliteDb.prepare(
            `INSERT INTO olt_interface_telemetry_samples (
              olt_id, interface_name, interface_type, recorded_at,
              download_mbps, upload_mbps, in_bytes, out_bytes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          );
          const txIf = sqliteDb.transaction((rows: typeof pgIfRows.rows) => {
            for (const r of rows) {
              insIf.run(
                Number(r.olt_id),
                String(r.interface_name).toLowerCase(),
                String(r.interface_type),
                Number(r.recorded_at),
                Number(r.download_mbps || 0),
                Number(r.upload_mbps || 0),
                Number(r.in_bytes || 0),
                Number(r.out_bytes || 0)
              );
            }
          });
          txIf(pgIfRows.rows);
        }

        const localOnuCount = (
          sqliteDb
            .prepare(`SELECT COUNT(*) AS cnt FROM onu_telemetry_samples`)
            .get() as { cnt: number }
        ).cnt;
        if (localOnuCount === 0) {
          const pgOnuRows = await pgPool.query(
            `SELECT onu_id, olt_id, onu_interface, recorded_at, download_mbps, upload_mbps, rx_bytes, tx_bytes, onu_rx_dbm, olt_rx_dbm, onu_tx_dbm, phase_state
             FROM onu_telemetry_samples
             ORDER BY recorded_at ASC
             LIMIT 25000`
          );
          const insOnu = sqliteDb.prepare(
            `INSERT INTO onu_telemetry_samples (
              onu_id, olt_id, onu_interface, recorded_at,
              download_mbps, upload_mbps, rx_bytes, tx_bytes,
              onu_rx_dbm, olt_rx_dbm, onu_tx_dbm, phase_state
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          );
          const txOnu = sqliteDb.transaction((rows: typeof pgOnuRows.rows) => {
            for (const r of rows) {
              insOnu.run(
                Number(r.onu_id),
                Number(r.olt_id),
                String(r.onu_interface),
                Number(r.recorded_at),
                Number(r.download_mbps || 0),
                Number(r.upload_mbps || 0),
                Number(r.rx_bytes || 0),
                Number(r.tx_bytes || 0),
                r.onu_rx_dbm !== null ? Number(r.onu_rx_dbm) : null,
                r.olt_rx_dbm !== null ? Number(r.olt_rx_dbm) : null,
                r.onu_tx_dbm !== null ? Number(r.onu_tx_dbm) : null,
                String(r.phase_state || 'working')
              );
            }
          });
          txOnu(pgOnuRows.rows);
        }
      } catch {
        // ignore telemetry hydration warning
      }

      // Hydrate SaaS tenant registry from PostgreSQL if local SQLite cache is empty
      try {
        const localTenantCount = (
          sqliteDb.prepare(`SELECT COUNT(*) AS cnt FROM saas_tenants`).get() as {
            cnt: number;
          }
        ).cnt;
        if (localTenantCount === 0) {
          const pgTenantsRes = await pgPool.query(
            `SELECT json_payload FROM smartolt_relational_store WHERE store_key = 'SAAS_TENANTS_REGISTRY' LIMIT 1`
          );
          if (pgTenantsRes.rows.length > 0 && pgTenantsRes.rows[0]?.json_payload) {
            const parsedTenants = JSON.parse(
              String(pgTenantsRes.rows[0].json_payload)
            ) as Partial<TenantRecord>[];
            if (Array.isArray(parsedTenants)) {
              for (const row of parsedTenants) {
                if (row && row.id) {
                  upsertTenantSync(normalizeTenantRow(row));
                }
              }
            }
          }
        }
      } catch {
        // ignore tenant registry hydration warning
      }

      const displayHost = isLocalTarget ? 'localhost' : candidateHost;
      currentPgConfig = {
        ...cfg,
        host: displayHost,
        database: resolvedDb,
      };
      pgConnected = true;
      pgLastError = null;
      activeDbEngine = `PostgreSQL (${cfg.user}@${displayHost}:${cfg.port}/${resolvedDb})`;
      console.log(
        `[SmartOLT DB] Connected to ${activeDbEngine} (via ${candidateHost}:${cfg.port})`
      );
      return { connected: true };
    } catch (err) {
      errorsByHost.push(`${candidateHost}:${cfg.port} -> ${formatPgError(err)}`);
    }
  }

  const msg = errorsByHost.join(' | ');
  pgConnected = false;
  pgLastError = msg;
  pgPool = null;
  activeDbEngine = `PostgreSQL Target (${cfg.host}:${cfg.port}) [Local Cache Active]`;
  console.warn(
    `[SmartOLT DB] PostgreSQL at ${cfg.host}:${cfg.port} (user: ${cfg.user}) not reachable (${msg}). Using persistent SQLite cache until PostgreSQL is reachable.`
  );
  return { connected: false, error: msg };
}

async function batchInsertRows(
  client: pg.PoolClient,
  tableName: string,
  columns: string[],
  rows: unknown[][],
  batchSize = 500
): Promise<void> {
  if (rows.length === 0) return;
  const colList = columns.join(', ');
  const colCount = columns.length;
  for (let start = 0; start < rows.length; start += batchSize) {
    const chunk = rows.slice(start, start + batchSize);
    const values: unknown[] = [];
    const placeholders: string[] = [];
    for (let r = 0; r < chunk.length; r++) {
      const row = chunk[r];
      const base = r * colCount;
      const ph: string[] = [];
      for (let c = 0; c < colCount; c++) {
        ph.push(`$${base + c + 1}`);
        values.push(row[c]);
      }
      placeholders.push(`(${ph.join(',')})`);
    }
    await client.query(
      `INSERT INTO ${tableName} (${colList}) VALUES ${placeholders.join(',')}`,
      values
    );
  }
}

async function syncRelationalTablesToPostgres(
  pool: pg.Pool,
  state: SmartOltDatabaseState
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query('DELETE FROM provisioning_logs');
    await client.query('DELETE FROM onus');
    await client.query('DELETE FROM vlans');
    await client.query('DELETE FROM pon_ports');
    await client.query('DELETE FROM olts');

    const oltIdSet = new Set(state.olts.map((o) => o.id));

    await batchInsertRows(
      client,
      'olts',
      [
        'id', 'name', 'manufacturer', 'hardware_model', 'firmware_version', 'ip_address',
        'vpn_name', 'vpn_subnet', 'telnet_port', 'ssh_port', 'protocol', 'olt_username',
        'olt_password', 'enable_password', 'snmp_read_community', 'snmp_write_community',
        'snmp_port', 'snmp_traps_enabled', 'iptv_module', 'supported_pon_types',
        'uplink_interface', 'warning_rx_dbm', 'critical_rx_dbm', 'ntp_servers',
        'tr069_profile_name', 'status', 'last_polled_at',
      ],
      state.olts.map((o) => [
        o.id,
        o.name,
        o.manufacturer || 'ZTE',
        o.hardware_model,
        o.firmware_version,
        o.ip_address,
        o.vpn_name || '',
        o.vpn_subnet || '',
        o.telnet_port,
        o.ssh_port || 22,
        o.protocol || 'TELNET',
        o.olt_username,
        o.olt_password,
        o.enable_password || 'zxr10',
        o.snmp_read_community,
        o.snmp_write_community,
        o.snmp_port,
        Boolean(o.snmp_traps_enabled),
        Boolean(o.iptv_module),
        o.supported_pon_types || 'GPON',
        o.uplink_interface || 'gei_1/19/3',
        o.warning_rx_dbm,
        o.critical_rx_dbm,
        o.ntp_servers || '',
        o.tr069_profile_name || 'DEFAULT-ACS',
        o.status || 'ONLINE',
        o.last_polled_at || '',
      ]),
      200
    );

    await batchInsertRows(
      client,
      'pon_ports',
      [
        'id', 'olt_id', 'rack', 'shelf', 'slot', 'port_number', 'interface_name',
        'board_model', 'description', 'admin_state', 'oper_status', 'online_onus',
        'total_onus', 'avg_signal_dbm', 'tx_power_dbm', 'max_onu_capacity',
      ],
      state.pon_ports
        .filter((p) => oltIdSet.has(p.olt_id))
        .map((p) => [
          p.id,
          p.olt_id,
          p.rack,
          p.shelf,
          p.slot,
          p.port_number,
          p.interface_name,
          p.board_model,
          p.description,
          p.admin_state,
          p.oper_status,
          p.online_onus,
          p.total_onus,
          p.avg_signal_dbm,
          p.tx_power_dbm,
          p.max_onu_capacity,
        ]),
      500
    );

    await batchInsertRows(
      client,
      'vlans',
      [
        'id', 'olt_id', 'vlan_id', 'name', 'description', 'service_type',
        'used_for_mgmt_tr069_voip', 'used_for_iptv', 'dhcp_snooping', 'lan_to_lan', 'onus_count',
      ],
      state.vlans
        .filter((v) => oltIdSet.has(v.olt_id))
        .map((v) => [
          v.id,
          v.olt_id,
          v.vlan_id,
          v.name,
          v.description,
          v.service_type,
          Boolean(v.used_for_mgmt_tr069_voip),
          Boolean(v.used_for_iptv),
          Boolean(v.dhcp_snooping),
          Boolean(v.lan_to_lan),
          v.onus_count,
        ]),
      500
    );

    // Batched multi-row INSERT handles 10,000+ ONUs in ~40ms instead of 20+ seconds
    await batchInsertRows(
      client,
      'onus',
      [
        'id', 'olt_id', 'pon_port_id', 'board', 'port', 'onu_index', 'serial_number',
        'onu_type', 'is_authorized', 'customer_name', 'address', 'vlan_id',
        'onu_mode', 'wan_mode', 'config_method', 'wan_remote_access',
        'wan_remote_allowed_subnet', 'pppoe_username', 'pppoe_password',
        'phase_state', 'onu_rx_dbm', 'onu_tx_dbm', 'olt_rx_dbm',
      ],
      state.onus
        .filter((u) => oltIdSet.has(u.olt_id))
        .map((u) => [
          u.id,
          u.olt_id,
          u.pon_port_id,
          u.board,
          u.port,
          u.onu_index,
          u.serial_number,
          u.onu_type,
          Boolean(u.is_authorized),
          u.customer_name,
          u.address,
          u.vlan_id,
          u.onu_mode,
          u.wan_mode,
          u.config_method,
          u.wan_remote_access,
          u.wan_remote_allowed_subnet,
          u.pppoe_username,
          u.pppoe_password,
          u.phase_state,
          u.onu_rx_dbm,
          u.onu_tx_dbm,
          u.olt_rx_dbm,
        ]),
      400
    );

    await batchInsertRows(
      client,
      'provisioning_logs',
      [
        'id', 'olt_id', 'onu_id', 'serial_number', 'action_type', 'interface_target',
        'summary_text', 'cli_script', 'olt_response', 'execution_status',
        'executed_by', 'duration_ms', 'created_at',
      ],
      state.provisioning_logs.slice(0, 500).map((l) => [
        l.id,
        l.olt_id,
        l.onu_id,
        l.serial_number,
        l.action_type,
        l.interface_target,
        l.summary_text || '',
        l.cli_script,
        l.olt_response,
        l.execution_status,
        l.executed_by,
        l.duration_ms,
        l.created_at,
      ]),
      300
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    console.warn('[PostgreSQL Relational Mirror Warning]:', (err as Error).message);
  } finally {
    client.release();
  }
}

// ============================================================================
// MULTI-TENANT SAAS ISOLATION CONTEXT & STORAGE ENGINE
// ============================================================================
const ROOT_TENANT_ID = 'root';
const tenantContextStorage = new AsyncLocalStorage<string>();
const memoryStatesByTenant = new Map<string, SmartOltDatabaseState>();
const stateVersionsByTenant = new Map<string, number>();
let pgWriteChain: Promise<void> = Promise.resolve();
let pendingRelationalMirrorState: { pool: pg.Pool; state: SmartOltDatabaseState } | null = null;
let relationalMirrorTimer: ReturnType<typeof setTimeout> | null = null;

function bumpTenantStateVersion(tenantId: string): number {
  const next = (stateVersionsByTenant.get(tenantId) || 0) + 1;
  stateVersionsByTenant.set(tenantId, next);
  return next;
}

function getTenantStateVersion(tenantId: string): number {
  const existing = stateVersionsByTenant.get(tenantId);
  if (existing) return existing;
  stateVersionsByTenant.set(tenantId, 1);
  return 1;
}

function scheduleRelationalMirrorToPostgres(
  pool: pg.Pool,
  state: SmartOltDatabaseState
): void {
  pendingRelationalMirrorState = { pool, state };
  if (relationalMirrorTimer) return;
  relationalMirrorTimer = setTimeout(() => {
    relationalMirrorTimer = null;
    const job = pendingRelationalMirrorState;
    pendingRelationalMirrorState = null;
    if (!job) return;
    pgWriteChain = pgWriteChain
      .then(() => syncRelationalTablesToPostgres(job.pool, job.state))
      .catch((err) => {
        console.warn('[PostgreSQL Relational Mirror Async Warning]:', (err as Error).message);
      });
  }, 1500);
}

function getActiveTenantId(explicitTenantId?: string): string {
  const raw = explicitTenantId || tenantContextStorage.getStore() || ROOT_TENANT_ID;
  return String(raw || ROOT_TENANT_ID).trim() || ROOT_TENANT_ID;
}

function getStoreKeyForTenant(tenantId: string): string {
  return tenantId === ROOT_TENANT_ID
    ? 'MAIN_STATE'
    : `TENANT_STATE:${tenantId}`;
}

function isAdminRole(role?: AppUserRecord['role'] | string): boolean {
  return role === 'SUPERADMIN' || role === 'ADMIN';
}

function isSuperadminRole(role?: AppUserRecord['role'] | string): boolean {
  return role === 'SUPERADMIN';
}

function formatNowWib(): string {
  const jkt = new Date(Date.now() + 7 * 3600 * 1000);
  return `${jkt.getUTCFullYear()}-${String(jkt.getUTCMonth() + 1).padStart(
    2,
    '0'
  )}-${String(jkt.getUTCDate()).padStart(2, '0')} ${String(
    jkt.getUTCHours()
  ).padStart(2, '0')}:${String(jkt.getUTCMinutes()).padStart(2, '0')}:${String(
    jkt.getUTCSeconds()
  ).padStart(2, '0')} WIB`;
}

function getTodayWibDateStr(): string {
  const jkt = new Date(Date.now() + 7 * 3600 * 1000);
  return `${jkt.getUTCFullYear()}-${String(jkt.getUTCMonth() + 1).padStart(
    2,
    '0'
  )}-${String(jkt.getUTCDate()).padStart(2, '0')}`;
}

function isTenantExpired(tenant: TenantRecord): boolean {
  if (!tenant.expires_at || !/^\d{4}-\d{2}-\d{2}$/.test(tenant.expires_at.trim())) {
    return false;
  }
  return getTodayWibDateStr() > tenant.expires_at.trim();
}

function normalizeTenantRow(row: Partial<TenantRecord>): TenantRecord {
  return {
    id: String(row.id || ''),
    slug: String(row.slug || ''),
    company_name: String(row.company_name || ''),
    owner_name: String(row.owner_name || ''),
    admin_username: String(row.admin_username || ''),
    admin_email: String(row.admin_email || ''),
    phone: String(row.phone || ''),
    plan_name: String(row.plan_name || 'Standard ISP'),
    monthly_price: Number(row.monthly_price || 0),
    status: row.status === 'ISOLATED' ? 'ISOLATED' : 'ACTIVE',
    isolation_reason: String(row.isolation_reason || ''),
    isolated_at: row.isolated_at ? String(row.isolated_at) : null,
    expires_at: row.expires_at ? String(row.expires_at) : null,
    max_olts: Math.max(0, Number(row.max_olts || 0)),
    max_users: Math.max(0, Number(row.max_users || 0)),
    notes: String(row.notes || ''),
    created_at: String(row.created_at || formatNowWib()),
    updated_at: String(row.updated_at || formatNowWib()),
  };
}

function listAllTenantsSync(): TenantRecord[] {
  try {
    const rows = sqliteDb
      .prepare(`SELECT * FROM saas_tenants ORDER BY created_at DESC`)
      .all() as Partial<TenantRecord>[];
    return rows.map(normalizeTenantRow);
  } catch {
    return [];
  }
}

function getTenantByIdSync(tenantId: string): TenantRecord | null {
  if (!tenantId || tenantId === ROOT_TENANT_ID) return null;
  try {
    const row = sqliteDb
      .prepare(`SELECT * FROM saas_tenants WHERE id = ?`)
      .get(tenantId) as Partial<TenantRecord> | undefined;
    return row ? normalizeTenantRow(row) : null;
  } catch {
    return null;
  }
}

async function syncTenantsRegistryToPostgres(): Promise<void> {
  if (!pgPool || !pgConnected) return;
  try {
    const tenants = listAllTenantsSync();
    await pgPool.query(
      `INSERT INTO smartolt_relational_store (store_key, json_payload, updated_at)
       VALUES ('SAAS_TENANTS_REGISTRY', $1, NOW())
       ON CONFLICT (store_key) DO UPDATE
       SET json_payload = EXCLUDED.json_payload, updated_at = NOW()`,
      [JSON.stringify(tenants)]
    );
  } catch (err) {
    console.warn('[PostgreSQL Tenant Registry Sync Warning]:', (err as Error).message);
  }
}

function upsertTenantSync(tenant: TenantRecord): TenantRecord {
  const clean = normalizeTenantRow(tenant);
  sqliteDb
    .prepare(
      `INSERT INTO saas_tenants (
        id, slug, company_name, owner_name, admin_username, admin_email, phone,
        plan_name, monthly_price, status, isolation_reason, isolated_at,
        expires_at, max_olts, max_users, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        slug = excluded.slug,
        company_name = excluded.company_name,
        owner_name = excluded.owner_name,
        admin_username = excluded.admin_username,
        admin_email = excluded.admin_email,
        phone = excluded.phone,
        plan_name = excluded.plan_name,
        monthly_price = excluded.monthly_price,
        status = excluded.status,
        isolation_reason = excluded.isolation_reason,
        isolated_at = excluded.isolated_at,
        expires_at = excluded.expires_at,
        max_olts = excluded.max_olts,
        max_users = excluded.max_users,
        notes = excluded.notes,
        updated_at = excluded.updated_at`
    )
    .run(
      clean.id,
      clean.slug,
      clean.company_name,
      clean.owner_name,
      clean.admin_username,
      clean.admin_email,
      clean.phone,
      clean.plan_name,
      clean.monthly_price,
      clean.status,
      clean.isolation_reason,
      clean.isolated_at,
      clean.expires_at,
      clean.max_olts,
      clean.max_users,
      clean.notes,
      clean.created_at,
      clean.updated_at
    );
  void syncTenantsRegistryToPostgres();
  return clean;
}

function revokeAllSessionsForTenant(tenantId: string): number {
  const info = sqliteDb
    .prepare(
      `DELETE FROM auth_sessions WHERE tenant_id = ? AND impersonator_json IS NULL`
    )
    .run(tenantId);
  return Number(info.changes || 0);
}

function createFreshTenantInitialState(
  tenantId: string,
  adminUser: AppUserRecord
): SmartOltDatabaseState {
  const freshBase = JSON.parse(
    JSON.stringify(INITIAL_DB_STATE)
  ) as SmartOltDatabaseState;
  return {
    ...freshBase,
    olts: [],
    olt_cards: [],
    pon_ports: [],
    uplink_ports: [],
    vlans: [],
    zones: [],
    sectors: [],
    odbs: [],
    tasks: [],
    onus: [],
    provisioning_logs: [],
    auto_provisioning_tasks: [],
    auto_provisioning_history: [],
    task_audit_logs: [],
    users: [{ ...adminUser, tenant_id: tenantId, role: 'ADMIN' }],
  };
}

async function deleteTenantCompletely(tenantId: string): Promise<void> {
  if (!tenantId || tenantId === ROOT_TENANT_ID) {
    throw new Error('Tidak dapat menghapus workspace root Superadmin.');
  }
  const storeKey = getStoreKeyForTenant(tenantId);
  const brandingKey = `TENANT_BRANDING:${tenantId}`;
  memoryStatesByTenant.delete(tenantId);
  sqliteDb.prepare(`DELETE FROM auth_sessions WHERE tenant_id = ?`).run(tenantId);
  sqliteDb.prepare(`DELETE FROM backup_snapshots WHERE tenant_id = ?`).run(tenantId);
  sqliteDb.prepare(`DELETE FROM onu_telemetry_samples WHERE tenant_id = ?`).run(tenantId);
  sqliteDb
    .prepare(`DELETE FROM olt_interface_telemetry_samples WHERE tenant_id = ?`)
    .run(tenantId);
  sqliteDb
    .prepare(`DELETE FROM user_ui_preferences WHERE tenant_id = ?`)
    .run(tenantId);
  sqliteDb
    .prepare(
      `DELETE FROM smartolt_relational_store WHERE store_key IN (?, ?) OR store_key LIKE ?`
    )
    .run(storeKey, brandingKey, `PREF:${tenantId}:%`);
  sqliteDb.prepare(`DELETE FROM saas_tenants WHERE id = ?`).run(tenantId);

  if (pgPool && pgConnected) {
    try {
      await pgPool.query(
        `DELETE FROM smartolt_relational_store WHERE store_key IN ($1, $2) OR store_key LIKE $3`,
        [storeKey, brandingKey, `PREF:${tenantId}:%`]
      );
      await syncTenantsRegistryToPostgres();
    } catch (err) {
      console.warn('[PostgreSQL Tenant Delete Warning]:', (err as Error).message);
    }
  }
}

function mergeCollectionById<T extends { id: number }>(
  primary: T[] | undefined,
  secondary: T[] | undefined
): T[] {
  const map = new Map<number, T>();
  for (const item of secondary || []) {
    if (item && typeof item.id === 'number') {
      map.set(item.id, item);
    }
  }
  for (const item of primary || []) {
    if (item && typeof item.id === 'number') {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values());
}

/**
 * Remove stale/bogus unconfigured ONU records that were previously created by
 * false-positive parsing of uplink interface status lines (e.g. `xgei_1/19/2 is administratively down`
 * -> Model `IS`, SN `ADMINISTRATIVELY`).
 */
function sanitizeInvalidUncfgOnus(onus: OnuRecord[] | undefined): OnuRecord[] {
  if (!Array.isArray(onus)) return [];
  const invalidWords = new Set([
    'ADMINISTRATIVELY',
    'UNKNOWN',
    'UNCFG',
    'UNCONFIGURED',
    'INITIAL',
    'PASSWORD',
    'WORKING',
    'OFFLINE',
    'DYINGGASP',
  ]);
  return onus.filter((u) => {
    if (!u) return false;
    if (u.is_authorized) return true;
    const sn = String(u.serial_number || '').trim().toUpperCase();
    const model = String(u.onu_type || '').trim().toUpperCase();
    if (!sn || invalidWords.has(sn) || model === 'IS') return false;
    // Real GPON SN / 16-hex SN / EPON MAC always contains at least one digit
    if (!/\d/.test(sn) || /^[A-Z]+$/.test(sn)) return false;
    return true;
  });
}

async function loadDatabaseState(
  explicitTenantId?: string
): Promise<SmartOltDatabaseState> {
  const tenantId = getActiveTenantId(explicitTenantId);
  const storeKey = getStoreKeyForTenant(tenantId);
  const isRoot = tenantId === ROOT_TENANT_ID;

  const cached = memoryStatesByTenant.get(tenantId);
  if (cached) {
    return JSON.parse(JSON.stringify(cached)) as SmartOltDatabaseState;
  }

  let sqliteState: SmartOltDatabaseState | null = null;
  try {
    const row = sqliteDb
      .prepare(
        `SELECT json_payload FROM smartolt_relational_store WHERE store_key = ?`
      )
      .get(storeKey) as { json_payload: string } | undefined;
    if (row && row.json_payload) {
      sqliteState = JSON.parse(row.json_payload) as SmartOltDatabaseState;
    }
  } catch {
    // ignore sqlite read error
  }

  if (pgPool && pgConnected) {
    try {
      const res = await pgPool.query(
        `SELECT json_payload FROM smartolt_relational_store WHERE store_key = $1 LIMIT 1`,
        [storeKey]
      );
      if (res.rows.length > 0 && res.rows[0].json_payload) {
        const parsed = JSON.parse(res.rows[0].json_payload) as SmartOltDatabaseState;
        parsed.users = bootstrapAndHashUsers(parsed.users, tenantId);
        parsed.uplink_ports = dedupeUplinkPorts(parsed.uplink_ports);
        parsed.onus = sanitizeInvalidUncfgOnus(parsed.onus);
        // Reconcile zones, sectors, odbs, and ONUs from SQLite cache if SQLite has newer/more records
        if (sqliteState) {
          parsed.zones = mergeCollectionById(sqliteState.zones, parsed.zones);
          parsed.sectors = mergeCollectionById(sqliteState.sectors, parsed.sectors);
          parsed.odbs = mergeCollectionById(sqliteState.odbs, parsed.odbs);
          parsed.auto_provisioning_tasks = mergeCollectionById(
            sqliteState.auto_provisioning_tasks,
            parsed.auto_provisioning_tasks
          );
          parsed.auto_provisioning_history = mergeCollectionById(
            sqliteState.auto_provisioning_history,
            parsed.auto_provisioning_history
          );
          parsed.task_audit_logs = mergeCollectionById(
            sqliteState.task_audit_logs,
            parsed.task_audit_logs
          );
          if (Array.isArray(sqliteState.onus)) {
            const sqliteOnuById = new Map(sqliteState.onus.map((u) => [u.id, u]));
            parsed.onus = parsed.onus.map((pu) => {
              const su = sqliteOnuById.get(pu.id);
              if (!su) return pu;
              return {
                ...pu,
                zone_id: su.zone_id ?? pu.zone_id ?? null,
                sector_id: su.sector_id ?? pu.sector_id ?? null,
                odb_id: su.odb_id ?? pu.odb_id ?? null,
                odb_port: su.odb_port ?? pu.odb_port ?? null,
                customer_name:
                  su.customer_name && !su.customer_name.startsWith('ONU-')
                    ? su.customer_name
                    : pu.customer_name,
                address:
                  su.address && su.address !== 'none'
                    ? su.address
                    : pu.address,
                contact:
                  su.contact && su.contact !== 'None'
                    ? su.contact
                    : pu.contact,
              };
            });
            const existingKeys = new Set(
              parsed.onus.map(
                (u) => `${u.olt_id}:${u.board}:${u.port}:${u.onu_index ?? u.serial_number}`
              )
            );
            for (const su of sanitizeInvalidUncfgOnus(sqliteState.onus)) {
              const k = `${su.olt_id}:${su.board}:${su.port}:${su.onu_index ?? su.serial_number}`;
              if (!existingKeys.has(k)) {
                existingKeys.add(k);
                parsed.onus.push(su);
              }
            }
          }
        }
        parsed.onus = sanitizeInvalidUncfgOnus(parsed.onus);
        memoryStatesByTenant.set(
          tenantId,
          JSON.parse(JSON.stringify(parsed)) as SmartOltDatabaseState
        );
        return parsed;
      }
      if (sqliteState) {
        sqliteState.users = bootstrapAndHashUsers(sqliteState.users, tenantId);
        await saveDatabaseState(sqliteState, tenantId);
        return sqliteState;
      }
      const bootstrappedInitial: SmartOltDatabaseState = {
        ...INITIAL_DB_STATE,
        users: isRoot ? bootstrapAndHashUsers(INITIAL_DB_STATE.users, tenantId) : [],
      };
      await saveDatabaseState(bootstrappedInitial, tenantId);
      return bootstrappedInitial;
    } catch (err) {
      console.warn('[PostgreSQL Load Fallback]:', (err as Error).message);
    }
  }

  const candidateSeedPaths = isRoot
    ? [
        path.join(dataDir, 'local_preview_seed.json'),
        path.resolve(process.cwd(), 'local_preview_seed.json'),
      ]
    : [];
  const activeSeedPath = candidateSeedPaths.find((p) => fs.existsSync(p));

  if (sqliteState) {
    sqliteState.users = bootstrapAndHashUsers(sqliteState.users, tenantId);
    sqliteState.uplink_ports = dedupeUplinkPorts(sqliteState.uplink_ports);
    sqliteState.onus = sanitizeInvalidUncfgOnus(sqliteState.onus);
    if (
      isRoot &&
      sqliteState.olts.length === 0 &&
      sqliteState.onus.length === 0 &&
      activeSeedPath
    ) {
      try {
        const rawSeed = JSON.parse(
          fs.readFileSync(activeSeedPath, 'utf8')
        ) as Partial<SmartOltDatabaseState>;
        const seeded: SmartOltDatabaseState = {
          ...INITIAL_DB_STATE,
          ...rawSeed,
          users: bootstrapAndHashUsers(rawSeed.users || sqliteState.users, tenantId),
        };
        await saveDatabaseState(seeded, tenantId);
        return seeded;
      } catch {
        // ignore seed parse error
      }
    }
    memoryStatesByTenant.set(
      tenantId,
      JSON.parse(JSON.stringify(sqliteState)) as SmartOltDatabaseState
    );
    return sqliteState;
  }

  if (isRoot && activeSeedPath) {
    try {
      const rawSeed = JSON.parse(
        fs.readFileSync(activeSeedPath, 'utf8')
      ) as Partial<SmartOltDatabaseState>;
      const seeded: SmartOltDatabaseState = {
        ...INITIAL_DB_STATE,
        ...rawSeed,
        users: bootstrapAndHashUsers(rawSeed.users || INITIAL_DB_STATE.users, tenantId),
      };
      await saveDatabaseState(seeded, tenantId);
      return seeded;
    } catch {
      // ignore seed parse error
    }
  }

  const bootstrappedDefault: SmartOltDatabaseState = {
    ...INITIAL_DB_STATE,
    users: isRoot ? bootstrapAndHashUsers(INITIAL_DB_STATE.users, tenantId) : [],
  };
  await saveDatabaseState(bootstrappedDefault, tenantId);
  return bootstrappedDefault;
}

async function saveDatabaseState(
  state: SmartOltDatabaseState,
  explicitTenantId?: string
): Promise<void> {
  const tenantId = getActiveTenantId(explicitTenantId);
  const storeKey = getStoreKeyForTenant(tenantId);
  const isRoot = tenantId === ROOT_TENANT_ID;

  // Cap provisioning_logs & enforce unique uplink ports per OLT
  const dedupedUplinks = dedupeUplinkPorts(state.uplink_ports);
  const boundedState: SmartOltDatabaseState = {
    ...state,
    uplink_ports: dedupedUplinks,
    provisioning_logs:
      state.provisioning_logs && state.provisioning_logs.length > 500
        ? state.provisioning_logs.slice(0, 500)
        : state.provisioning_logs,
  };

  // Serialize ONCE (avoid double JSON.stringify + JSON.parse of 10,000+ ONUs)
  const payload = JSON.stringify(boundedState);
  memoryStatesByTenant.set(tenantId, boundedState);
  const nextStateVersion = bumpTenantStateVersion(tenantId);
  const now = new Date().toISOString();

  // 1. Write synchronously to SQLite WAL first so local persistence is instant
  try {
    sqliteDb
      .prepare(
        `INSERT INTO smartolt_relational_store (store_key, json_payload, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(store_key) DO UPDATE SET json_payload = excluded.json_payload, updated_at = excluded.updated_at`
      )
      .run(storeKey, payload, now);
    onuIndexStore.syncState(tenantId, boundedState);
  } catch (err) {
    console.warn('[SQLite Save Warning]:', (err as Error).message);
  }

  sseEventHub.broadcast(tenantId, 'state_version', {
    version: nextStateVersion,
    updatedAt: now,
  });

  // 2. Persist JSON payload to PostgreSQL immediately, and coalesce relational table mirror in background
  if (pgPool && pgConnected) {
    const poolRef = pgPool;
    pgWriteChain = pgWriteChain
      .then(async () => {
        await poolRef.query(
          `INSERT INTO smartolt_relational_store (store_key, json_payload, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (store_key) DO UPDATE
           SET json_payload = EXCLUDED.json_payload, updated_at = NOW()`,
          [storeKey, payload]
        );
      })
      .catch((err) => {
        console.warn('[PostgreSQL Save Warning]:', (err as Error).message);
      });
    await pgWriteChain;
    if (isRoot) {
      scheduleRelationalMirrorToPostgres(poolRef, boundedState);
    }
  }
}

// ============================================================================
// 2. REAL TCP TELNET CLIENT FOR ZTE / HUAWEI OLT (IAC + PROMPT STATE MACHINE)
// ============================================================================

/**
 * Strip Telnet IAC (0xFF) negotiation sequences from incoming chunk and send
 * standard WONT/DONT/DO replies so ZTE C300/C320 & Huawei Telnet daemons
 * immediately present the Username:/Password: prompt.
 */
function handleTelnetIacAndExtractText(
  socket: net.Socket,
  chunk: Buffer
): string {
  const cleanBytes: number[] = [];
  const replies: number[] = [];
  let i = 0;

  while (i < chunk.length) {
    if (chunk[i] === 0xff) {
      if (i + 1 >= chunk.length) break;
      const cmd = chunk[i + 1];

      // Escaped 0xFF
      if (cmd === 0xff) {
        cleanBytes.push(0xff);
        i += 2;
        continue;
      }

      // Subnegotiation IAC SB (0xFA) ... IAC SE (0xF0)
      if (cmd === 0xfa) {
        i += 2;
        while (i < chunk.length) {
          if (chunk[i] === 0xff && chunk[i + 1] === 0xf0) {
            i += 2;
            break;
          }
          i++;
        }
        continue;
      }

      // 3-byte IAC commands: WILL (0xFB), WONT (0xFC), DO (0xFD), DONT (0xFE)
      if (cmd >= 0xfb && cmd <= 0xfe && i + 2 < chunk.length) {
        const opt = chunk[i + 2];
        if (cmd === 0xfd) {
          // Server says DO <opt> -> Reply WONT <opt>
          replies.push(0xff, 0xfc, opt);
        } else if (cmd === 0xfb) {
          // Server says WILL <opt> -> Accept ECHO (1) & SGA (3), otherwise DONT
          if (opt === 1 || opt === 3) {
            replies.push(0xff, 0xfd, opt);
          } else {
            replies.push(0xff, 0xfe, opt);
          }
        }
        i += 3;
        continue;
      }

      // 2-byte IAC command
      i += 2;
      continue;
    }

    // Strip NULL bytes (0x00) that some Telnet servers send after CR
    if (chunk[i] !== 0x00) {
      cleanBytes.push(chunk[i]);
    }
    i++;
  }

  if (replies.length > 0 && !socket.destroyed) {
    socket.write(Buffer.from(replies));
  }

  return Buffer.from(cleanBytes).toString('utf8');
}

/**
 * Convert multi-line CLI scripts into executable ZTE/Huawei CLI commands.
 * Automatically converts standalone `!` separators inside configuration blocks
 * into `exit` so ZTE sub-modes (`interface gpon-olt_...`, `interface gpon-onu_...`,
 * `pon-onu-mng ...`, `vlan database`, `gpon`, `onu-pnp`) cleanly return to `(config)#`.
 */
export function normalizeCliCommandsForExecution(
  rawCommands: string[] | string
): string[] {
  const inputLines = (
    Array.isArray(rawCommands) ? rawCommands.join('\n') : String(rawCommands)
  ).split(/\r?\n/);

  const hasExplicitExits = inputLines.some((l) => /^exit$/i.test(l.trim()));
  const result: string[] = [];
  let inConfigMode = false;
  let inSubBlock = false;

  // Note: `vlan <id>` is a sub-command inside `vlan database` on ZTE C300, NOT a top-level block!
  const isTopSubBlockStart = (cmd: string): boolean =>
    /^(interface\s+|pon-onu-mng\s+|vlan\s+database\b|gpon\b|epon\b|pon\b|onu-pnp\b)/i.test(
      cmd
    );

  for (const raw of inputLines) {
    // Hapus karakter kontrol berbahaya (\x00, ESC, Telnet IAC 0xFF) sebelum dikirim ke socket Telnet
    const line = raw
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\xff]/g, '')
      .trim();
    if (!line || line.startsWith('#')) continue;

    if (/^(configure\s+terminal|conf\s+t)$/i.test(line)) {
      inConfigMode = true;
      inSubBlock = false;
      result.push('configure terminal');
      continue;
    }

    if (line.startsWith('!')) {
      if (line === '!' && inConfigMode && inSubBlock && !hasExplicitExits) {
        result.push('exit');
        inSubBlock = false;
      }
      continue;
    }

    if (/^end$/i.test(line)) {
      inConfigMode = false;
      inSubBlock = false;
      result.push('end');
      continue;
    }

    if (/^exit$/i.test(line)) {
      inSubBlock = false;
      result.push('exit');
      continue;
    }

    if (!hasExplicitExits && inConfigMode && isTopSubBlockStart(line)) {
      if (inSubBlock) {
        result.push('exit');
      }
      inSubBlock = true;
      result.push(line);
      continue;
    }

    result.push(line);
  }

  return result;
}

/**
 * Check if the current trailing line of the Telnet buffer ends with a valid
 * ZTE (`ZXAN#`, `ZXAN(config)#`, `ZXAN(config-if)#`, `ZXAN(gpon-onu-mng)#`) or Huawei CLI prompt.
 */
function hasCliPromptAtEnd(buffer: string): {
  isPrompt: boolean;
  isUserMode: boolean;
  mode: string;
} {
  const cleaned = buffer
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  // Split on both LF (\n) and bare CR (\r) used by ZTE horizontal line scrolling
  const lines = cleaned.split(/[\r\n]+/);
  let lastLine = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim().length > 0) {
      lastLine = lines[i].trim();
      break;
    }
  }
  if (!lastLine) return { isPrompt: false, isUserMode: false, mode: '' };

  // Avoid matching comment lines or separator lines
  if (lastLine.startsWith('!') || lastLine.startsWith('#') || lastLine.startsWith('---')) {
    return { isPrompt: false, isUserMode: false, mode: '' };
  }

  // Standard ZTE/Huawei prompt: `ZXAN#`, `ZXAN>`, `ZXAN(config)#`, `ZXAN(config-if)#`, `ZXAN(gpon-onu-mng)#`
  const promptRegex = /^[A-Za-z0-9_.\-]+(?:\(([^\r\n()]{1,48})\))?([>#])\s*$/;
  const match = lastLine.match(promptRegex);
  if (!match) {
    return { isPrompt: false, isUserMode: false, mode: '' };
  }
  return {
    isPrompt: true,
    isUserMode: match[2] === '>',
    mode: (match[1] || '').trim().toLowerCase(),
  };
}

// ============================================================================
// PER-OLT TELNET SESSION MANAGER (Anti Max-Session & Anti User-Lockout Engine)
// - Serialisasi 1 sesi aktif per OLT (host:port) agar tidak pernah flood VTY
// - Cooldown jeda 350ms antar sesi supaya ZTE telnetd sempat menutup slot VTY
// - Circuit breaker otomatis saat ZTE membalas max-session / user locked / auth fail
// - Graceful logout (`end` -> `exit` -> TCP FIN) agar tidak ada sesi zombie di `show users`
// ============================================================================
const oltTelnetChains = new Map<string, Promise<void>>();
const oltTelnetActiveCount = new Map<string, number>();
const oltLastSessionClosedAt = new Map<string, number>();
const oltLastReachableAt = new Map<string, number>();
const oltAuthCooldownMap = new Map<
  string,
  { until: number; reason: string; kind: 'MAX_SESSION' | 'LOCKED' | 'AUTH_FAIL' }
>();
const oltTcpProbeCache = new Map<string, { ok: boolean; checkedAt: number }>();

const TELNET_SESSION_GAP_MS = 350;
const COOLDOWN_MAX_SESSION_MS = 45_000;
const COOLDOWN_USER_LOCKED_MS = 180_000;
const COOLDOWN_AUTH_FAIL_MS = 120_000;

const ZTE_LOCKED_REGEX =
  /(user\s+(?:is\s+)?locked|account\s+(?:is\s+)?locked|has\s+been\s+locked|locked\s+out|temporarily\s+locked|lock(?:ed)?\s+for\s+\d+|too\s+many\s+failed|user\s+forbidden)/i;
const ZTE_MAX_SESSION_REGEX =
  /(reach(?:ed)?\s+(?:the\s+)?max(?:imum)?\s*(?:login|session|user|vty)|max(?:imum)?\s*(?:login|session|user|vty)\s*(?:num(?:ber)?|limit|count|reached|exceeded)?|too\s+many\s+(?:users|sessions|connections|telnet)|exceed(?:ed)?\s+(?:the\s+)?max|already\s+log(?:ged\s*)?in|no\s+free\s+vty|vty.*(?:full|busy|exhausted)|session\s+(?:is\s+)?full|login\s+number\s+limit)/i;
const ZTE_AUTH_FAILED_REGEX =
  /(authentication\s+failed|login\s+incorrect|bad\s+passwords?|access\s+denied|invalid\s+(?:user(?:name)?|password)|wrong\s+(?:user(?:name)?|password)|login\s+failed|password\s+error|username\s+or\s+password\s+error)/i;

function getOltEndpointKey(host: string, port: number): string {
  return `${String(host || '').trim().toLowerCase()}:${Number(port) || 23}`;
}

function getOltCredKey(host: string, port: number, username?: string): string {
  return `${getOltEndpointKey(host, port)}:${String(username || 'zte').trim().toLowerCase()}`;
}

function runRawTelnetSession(params: {
  host: string;
  port: number;
  username?: string;
  password?: string;
  enablePassword?: string;
  commands: string[];
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  reachable: boolean;
  output: string;
  commandsExecuted: string[];
  durationMs: number;
  error?: string;
  errorKind?: 'MAX_SESSION' | 'LOCKED' | 'AUTH_FAIL';
}> {
  const startTime = Date.now();
  const normalizedCmds = normalizeCliCommandsForExecution(params.commands);
  const hasHeavyShow = normalizedCmds.some((c) =>
    /^(show\s+running-config|show\s+gpon|show\s+onu|write|wr)/i.test(c)
  );
  const timeout =
    params.timeoutMs ||
    Math.max(hasHeavyShow ? 60000 : 22000, normalizedCmds.length * 550 + 12000);

  return new Promise((resolve) => {
    const socket = new net.Socket();
    let fullOutput = '';
    let stepBuffer = '';
    let settled = false;
    let tcpConnected = false;
    let authenticated = false;

    type SessionStage =
      | 'WAIT_USER'
      | 'WAIT_PASS'
      | 'WAIT_ENABLE_PASS'
      | 'WAIT_PROMPT'
      | 'EXEC_CMDS'
      | 'LOGOUT'
      | 'DONE';

    let stage: SessionStage = 'WAIT_USER';
    const cmdQueue: string[] = ['terminal length 0', ...normalizedCmds];
    let cmdIndex = 0;
    let currentCmd = '';
    let waitingForPrompt = false;
    let sawOnuRegistration = false;
    let currentPromptMode = '';
    let inConfigTerminal = false;
    let autoReConfigCount = 0;
    let connectTimer: NodeJS.Timeout | null = null;
    let stepTimer: NodeJS.Timeout | null = null;
    let wakeTimer: NodeJS.Timeout | null = null;
    let promptDebounceTimer: NodeJS.Timeout | null = null;
    let logoutTimer: NodeJS.Timeout | null = null;

    const clearTimers = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (stepTimer) {
        clearTimeout(stepTimer);
        stepTimer = null;
      }
      if (wakeTimer) {
        clearTimeout(wakeTimer);
        wakeTimer = null;
      }
      if (promptDebounceTimer) {
        clearTimeout(promptDebounceTimer);
        promptDebounceTimer = null;
      }
      if (logoutTimer) {
        clearTimeout(logoutTimer);
        logoutTimer = null;
      }
    };

    const finalizeSocketAndResolve = (
      reachable: boolean,
      output: string,
      error?: string,
      errorKind?: 'MAX_SESSION' | 'LOCKED' | 'AUTH_FAIL'
    ) => {
      if (settled) return;
      settled = true;
      clearTimers();
      try {
        if (!socket.destroyed) {
          socket.end();
          socket.destroy();
        }
      } catch {
        // ignore
      }
      resolve({
        ok: reachable && !error,
        reachable,
        output: cleanZteCliText(output),
        commandsExecuted: normalizedCmds,
        durationMs: Date.now() - startTime,
        error,
        errorKind,
      });
    };

    /**
     * Graceful ZTE OLT VTY logout:
     * Keluar dari mode config (`end`) jika masih berada di dalamnya, kirim `exit\r\n`,
     * lalu tunggu OLT menutup sesi VTY (TCP FIN) maksimal 1200ms agar slot VTY langsung bebas!
     */
    const gracefulLogoutAndFinish = (
      reachable: boolean,
      outputSnapshot: string,
      error?: string,
      errorKind?: 'MAX_SESSION' | 'LOCKED' | 'AUTH_FAIL'
    ) => {
      if (settled) return;
      if (!authenticated || socket.destroyed || !socket.writable) {
        finalizeSocketAndResolve(reachable, outputSnapshot, error, errorKind);
        return;
      }
      if (stage === 'LOGOUT') return;
      stage = 'LOGOUT';
      clearTimers();

      const onClosed = () => {
        finalizeSocketAndResolve(reachable, outputSnapshot, error, errorKind);
      };
      socket.once('end', onClosed);
      socket.once('close', onClosed);

      try {
        if (inConfigTerminal || currentPromptMode !== '') {
          socket.write('end\r\n');
          setTimeout(() => {
            if (!settled && !socket.destroyed && socket.writable) {
              try {
                socket.write('exit\r\n');
              } catch {
                // ignore
              }
            }
          }, 120);
        } else {
          socket.write('exit\r\n');
        }
      } catch {
        finalizeSocketAndResolve(reachable, outputSnapshot, error, errorKind);
        return;
      }

      logoutTimer = setTimeout(() => {
        finalizeSocketAndResolve(reachable, outputSnapshot, error, errorKind);
      }, 1200);
    };

    const detectBannerReject = (
      buf: string
    ): { kind: 'MAX_SESSION' | 'LOCKED' | 'AUTH_FAIL'; msg: string } | null => {
      if (ZTE_LOCKED_REGEX.test(buf)) {
        return {
          kind: 'LOCKED',
          msg: 'OLT Telnet user sedang di-LOCK sementara oleh OLT. Polling otomatis dijeda 3 menit agar user terbuka kembali.',
        };
      }
      if (ZTE_MAX_SESSION_REGEX.test(buf)) {
        return {
          kind: 'MAX_SESSION',
          msg: 'OLT Telnet mencapai batas max session VTY. Polling otomatis dijeda 45 detik untuk membebaskan sesi.',
        };
      }
      if (ZTE_AUTH_FAILED_REGEX.test(buf)) {
        return {
          kind: 'AUTH_FAIL',
          msg: 'OLT Telnet authentication failed (invalid username/password). Polling dijeda sementara agar akun tidak terblokir.',
        };
      }
      return null;
    };

    const armCommandWatchdog = (cmd: string) => {
      if (stepTimer) {
        clearTimeout(stepTimer);
        stepTimer = null;
      }
      const isFullRunCfg = /^show\s+running-config\s*$/i.test(cmd.trim());
      const isSlowCmd = /^(write|wr|show\s+running-config|show\s+onu|show\s+gpon|show\s+pon|show\s+card|reset-card|no\s+onu\s+\d+|onu\s+\d+\s+type)/i.test(
        cmd.trim()
      );
      const idleLimitMs = isFullRunCfg ? 22000 : isSlowCmd ? 10000 : 2500;
      stepTimer = setTimeout(() => {
        if (waitingForPrompt && stage === 'EXEC_CMDS' && !settled) {
          waitingForPrompt = false;
          sendNextCommand();
        }
      }, idleLimitMs);
    };

    const sendNextCommand = () => {
      if (settled) return;
      if (stepTimer) {
        clearTimeout(stepTimer);
        stepTimer = null;
      }
      if (promptDebounceTimer) {
        clearTimeout(promptDebounceTimer);
        promptDebounceTimer = null;
      }

      if (cmdIndex >= cmdQueue.length) {
        gracefulLogoutAndFinish(true, fullOutput);
        return;
      }

      const prevCmd = currentCmd;
      let nextCmd = '';
      while (cmdIndex < cmdQueue.length) {
        const candidate = cmdQueue[cmdIndex++];
        // Guard: if OLT is ALREADY at ZXAN(config)# and more config lines remain before `end`/`write`,
        // skip `exit` so a failed sub-block (e.g. `gpon`) never drops out of configure terminal!
        if (/^exit$/i.test(candidate) && currentPromptMode === 'config' && inConfigTerminal) {
          const remaining = cmdQueue.slice(cmdIndex);
          const hasMoreConfigAfterExit = remaining.some(
            (c) => !/^(end|write|wr|exit)$/i.test(c.trim())
          );
          if (hasMoreConfigAfterExit) {
            continue;
          }
        }
        nextCmd = candidate;
        break;
      }

      if (!nextCmd) {
        gracefulLogoutAndFinish(true, fullOutput);
        return;
      }

      // Guard: if we unexpectedly fell back to privileged EXEC (`ZXAN#`, mode === '') while still
      // supposed to be inside `configure terminal`, automatically re-enter `configure terminal`.
      if (
        inConfigTerminal &&
        currentPromptMode === '' &&
        autoReConfigCount < 3 &&
        !/^(configure\s+terminal|conf\s+t|end|write|wr|exit|terminal\s+|show\s+)/i.test(nextCmd)
      ) {
        autoReConfigCount++;
        cmdIndex--;
        nextCmd = 'configure terminal';
      }

      currentCmd = nextCmd;
      if (/^(configure\s+terminal|conf\s+t)$/i.test(currentCmd)) {
        inConfigTerminal = true;
      } else if (/^end$/i.test(currentCmd)) {
        inConfigTerminal = false;
      }
      if (/^onu\s+\d+\s+type\s+/i.test(currentCmd)) {
        sawOnuRegistration = true;
      }

      // If we just ran `no onu <idx>`, pause 800ms before `onu <idx> type ALL sn ...`
      // so the ZTE C300 finishes removing the old ONU instance before re-creating it
      if (/^no\s+onu\s+\d+/i.test(prevCmd) && /^onu\s+\d+\s+type\s+/i.test(currentCmd)) {
        setTimeout(() => {
          if (settled) return;
          stepBuffer = '';
          waitingForPrompt = true;
          socket.write(currentCmd + '\r\n');
          armCommandWatchdog(currentCmd);
        }, 800);
        return;
      }

      // If we just registered a new ONU (`onu <idx> type ALL sn ...`) in this session,
      // pause 1200ms before entering `pon-onu-mng` so the ZTE C300 finishes creating
      // the ONU OMCI MIB context before pushing `pppoe 1 nat enable ...`
      if (sawOnuRegistration && /^pon-onu-mng\s+/i.test(currentCmd)) {
        sawOnuRegistration = false;
        setTimeout(() => {
          if (settled) return;
          stepBuffer = '';
          waitingForPrompt = true;
          socket.write(currentCmd + '\r\n');
          armCommandWatchdog(currentCmd);
        }, 1200);
        return;
      }

      stepBuffer = '';
      waitingForPrompt = true;
      socket.write(currentCmd + '\r\n');
      armCommandWatchdog(currentCmd);
    };

    socket.setTimeout(timeout);

    // Fast TCP connect timeout (4s) so unreachable OLTs fail immediately without needing a separate pre-probe
    connectTimer = setTimeout(() => {
      if (!tcpConnected && !settled) {
        finalizeSocketAndResolve(
          false,
          fullOutput,
          `TCP connect timed out to ${params.host}:${params.port} (4000ms)`
        );
      }
    }, 4000);

    socket.connect(params.port || 23, params.host, () => {
      tcpConnected = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      // Only send a wakeup CRLF if the OLT sends zero text for 3.5s after TCP connect
      wakeTimer = setTimeout(() => {
        if (stage === 'WAIT_USER' && stepBuffer.trim().length === 0 && !settled) {
          socket.write('\r\n');
        }
      }, 3500);
    });

    socket.on('data', (rawChunk: Buffer) => {
      const text = handleTelnetIacAndExtractText(socket, rawChunk);
      if (!text) return;

      // During LOGOUT stage, handle ZTE "Save configuration? [yes/no]" -> no, then let OLT close VTY
      if (stage === 'LOGOUT') {
        if (/(\[yes\/no\]|\(y\/n\))/i.test(text) && !socket.destroyed && socket.writable) {
          try {
            socket.write('no\r\n');
          } catch {
            // ignore
          }
        }
        return;
      }

      fullOutput += text;
      stepBuffer += text;

      // Handle `--More--` paging automatically and reset watchdog timer
      if (/--\s*More\s*--/i.test(stepBuffer)) {
        stepBuffer = stepBuffer.replace(/--\s*More\s*--[\x08 \t]*/gi, '');
        fullOutput = fullOutput.replace(/--\s*More\s*--[\x08 \t]*/gi, '');
        socket.write(' ');
        if (stage === 'EXEC_CMDS') {
          armCommandWatchdog(currentCmd);
        }
        return;
      }

      // Handle ZTE/Huawei interactive confirmation prompts: `[yes/no]:`, `(y/n)`, `Confirm to`
      if (
        stage === 'EXEC_CMDS' &&
        /(\[yes\/no\]|\(y\/n\)|confirm\s+to\s+\w+|are\s+you\s+sure)/i.test(
          stepBuffer
        )
      ) {
        stepBuffer = '';
        socket.write('yes\r\n');
        armCommandWatchdog(currentCmd);
        return;
      }

      // Check ZTE rejection/lockout/max-session banners at any pre-exec stage
      if (stage !== 'EXEC_CMDS') {
        const rejected = detectBannerReject(stepBuffer);
        if (rejected) {
          // OLT TCP IS reachable, just rejected login/session — keep reachable=true so OLT isn't falsely flagged OFFLINE!
          finalizeSocketAndResolve(true, fullOutput, rejected.msg, rejected.kind);
          return;
        }
      }

      if (stage === 'WAIT_USER') {
        if (/(username|login|user\s*name)\s*:/i.test(stepBuffer)) {
          if (wakeTimer) {
            clearTimeout(wakeTimer);
            wakeTimer = null;
          }
          stepBuffer = '';
          stage = 'WAIT_PASS';
          socket.write((params.username || 'zte') + '\r\n');
          return;
        }
        if (/password\s*:/i.test(stepBuffer)) {
          if (wakeTimer) {
            clearTimeout(wakeTimer);
            wakeTimer = null;
          }
          stepBuffer = '';
          stage = 'WAIT_PROMPT';
          socket.write((params.password || '') + '\r\n');
          return;
        }
        const promptCheck = hasCliPromptAtEnd(stepBuffer);
        if (promptCheck.isPrompt) {
          if (wakeTimer) {
            clearTimeout(wakeTimer);
            wakeTimer = null;
          }
          authenticated = true;
          if (promptCheck.isUserMode) {
            stepBuffer = '';
            stage = 'WAIT_ENABLE_PASS';
            socket.write('enable\r\n');
          } else {
            stepBuffer = '';
            stage = 'EXEC_CMDS';
            sendNextCommand();
          }
          return;
        }
      } else if (stage === 'WAIT_PASS') {
        if (/password\s*:/i.test(stepBuffer)) {
          stepBuffer = '';
          stage = 'WAIT_PROMPT';
          socket.write((params.password || '') + '\r\n');
          return;
        }
        const promptCheck = hasCliPromptAtEnd(stepBuffer);
        if (promptCheck.isPrompt) {
          authenticated = true;
          stepBuffer = '';
          stage = 'EXEC_CMDS';
          sendNextCommand();
          return;
        }
      } else if (stage === 'WAIT_PROMPT' || stage === 'WAIT_ENABLE_PASS') {
        // ZTE re-prompting Username: right after password means login failed or session rejected — abort immediately!
        if (stage === 'WAIT_PROMPT' && /(username|login|user\s*name)\s*:/i.test(stepBuffer)) {
          finalizeSocketAndResolve(
            true,
            fullOutput,
            'OLT Telnet menolak login (username/password ditolak atau sesi penuh).',
            'AUTH_FAIL'
          );
          return;
        }
        if (stage === 'WAIT_ENABLE_PASS' && /password\s*:/i.test(stepBuffer)) {
          stepBuffer = '';
          stage = 'WAIT_PROMPT';
          socket.write(
            (params.enablePassword || params.password || 'zxr10') + '\r\n'
          );
          return;
        }
        const promptCheck = hasCliPromptAtEnd(stepBuffer);
        if (promptCheck.isPrompt) {
          authenticated = true;
          if (promptCheck.isUserMode) {
            stepBuffer = '';
            stage = 'WAIT_ENABLE_PASS';
            socket.write('enable\r\n');
          } else {
            stepBuffer = '';
            stage = 'EXEC_CMDS';
            sendNextCommand();
          }
          return;
        }
      } else if (stage === 'EXEC_CMDS') {
        // Reset idle watchdog on every incoming data chunk while streaming output
        armCommandWatchdog(currentCmd);

        if (waitingForPrompt) {
          // If running full `show running-config`, do not conclude while still at `Building configuration...`
          const isFullRunCfg = /^show\s+running-config\s*$/i.test(currentCmd.trim());
          if (
            isFullRunCfg &&
            /building\s+configuration/i.test(stepBuffer) &&
            !/\bend\b/i.test(stepBuffer) &&
            !/interface\s+/i.test(stepBuffer)
          ) {
            return;
          }

          const promptCheck = hasCliPromptAtEnd(stepBuffer);
          if (promptCheck.isPrompt) {
            currentPromptMode = promptCheck.mode;
            if (promptDebounceTimer) clearTimeout(promptDebounceTimer);
            promptDebounceTimer = setTimeout(() => {
              if (waitingForPrompt && stage === 'EXEC_CMDS' && !settled) {
                waitingForPrompt = false;
                sendNextCommand();
              }
            }, 90);
          }
        }
      }
    });

    socket.on('end', () => {
      if (settled) return;
      if (stage === 'LOGOUT') {
        finalizeSocketAndResolve(true, fullOutput);
        return;
      }
      if (stage !== 'EXEC_CMDS') {
        const rejected = detectBannerReject(fullOutput);
        if (rejected) {
          finalizeSocketAndResolve(true, fullOutput, rejected.msg, rejected.kind);
          return;
        }
      }
      if (fullOutput.length > 0 && stage === 'EXEC_CMDS') {
        finalizeSocketAndResolve(true, fullOutput);
      } else if (tcpConnected) {
        finalizeSocketAndResolve(
          true,
          fullOutput,
          'OLT menutup koneksi Telnet sebelum prompt CLI siap (kemungkinan batas max session VTY penuh).',
          'MAX_SESSION'
        );
      } else {
        finalizeSocketAndResolve(false, fullOutput, 'Connection closed by OLT');
      }
    });

    socket.on('timeout', () => {
      if (fullOutput.length > 0 && stage === 'EXEC_CMDS') {
        gracefulLogoutAndFinish(true, fullOutput);
      } else {
        gracefulLogoutAndFinish(
          tcpConnected,
          fullOutput,
          `Connection timed out to ${params.host}:${params.port} (${timeout}ms)`
        );
      }
    });

    socket.on('error', (err) => {
      finalizeSocketAndResolve(false, fullOutput, err.message);
    });
  });
}

const oltSessionPool = new OltSessionPool(
  normalizeCliCommandsForExecution,
  (endpointKey, reachable) => {
    const nowTs = Date.now();
    if (reachable) {
      oltLastReachableAt.set(endpointKey, nowTs);
      oltTcpProbeCache.set(endpointKey, { ok: true, checkedAt: nowTs });
    } else {
      oltTcpProbeCache.set(endpointKey, { ok: false, checkedAt: nowTs });
    }
  }
);

process.once('SIGINT', () => {
  oltBackgroundScheduler?.stop();
  oltSessionPool.closeAllSessions();
});
process.once('SIGTERM', () => {
  oltBackgroundScheduler?.stop();
  oltSessionPool.closeAllSessions();
});

async function executeTelnetSession(params: {
  host: string;
  port: number;
  username?: string;
  password?: string;
  enablePassword?: string;
  commands: string[];
  timeoutMs?: number;
  isBackground?: boolean;
  priority?: TelnetJobPriority;
}): Promise<{
  ok: boolean;
  reachable: boolean;
  output: string;
  commandsExecuted: string[];
  durationMs: number;
  error?: string;
  skipped?: boolean;
  reusedSession?: boolean;
}> {
  return oltSessionPool.execute({
    ...params,
    priority: params.priority || (params.isBackground ? 'LOW' : 'HIGH'),
  });
}

/**
 * Helper to automatically fetch per-port `interface gpon-olt_1/B/P`, `baseinfo`,
 * `interface gpon-onu_1/B/P:I`, `pon-onu-mng`, and `detail-info` from ZTE OLT via Telnet
 * whenever `show gpon onu state` (or active ports) has ONUs that were not yet captured
 * by `show running-config`.
 */
async function fetchMissingOnuConfigsFromOlt(params: {
  host: string;
  port: number;
  username?: string;
  password?: string;
  enablePassword?: string;
  combinedOutputSoFar: string;
  existingOnusInDb: OnuRecord[];
  oltId: number;
}): Promise<string> {
  const {
    host,
    port,
    username,
    password,
    enablePassword,
    combinedOutputSoFar,
    existingOnusInDb,
    oltId,
  } = params;

  let extraOutput = '';
  let parsedCfg = parseZteRunningConfig(combinedOutputSoFar);
  let parsedStates = parseZteOnuStateOutput(combinedOutputSoFar);
  let baseinfoMap = parseZteOnuBaseinfoOutput(combinedOutputSoFar);

  // Step A: If global state returned 0..1 ONUs AND `parsedCfg.onus` has <= 1 ONU,
  // query per-port state & running-config for detected GPON/EPON slots from `show card`
  const detectedCards = parseZteCardOutput(combinedOutputSoFar);
  const eponSlots = new Set<number>(
    detectedCards
      .filter((c) => isEponBoard(c.realType || c.type))
      .map((c) => c.slot)
  );
  for (const pp of parsedCfg.ponPorts || []) {
    if (isEponInterface(pp.interfaceName)) eponSlots.add(pp.slot);
  }

  if (parsedStates.length <= 1 && parsedCfg.onus.length <= 1) {
    const portDiscoveryCmds: string[] = [
      'show gpon onu baseinfo',
      'show gpon onu state',
      ...(eponSlots.size > 0 ? ['show onu all-status', 'show onu unauthentication'] : []),
    ];
    const ponCards = detectedCards.filter((c) =>
      /^(GTG|GTH|GFG|ETG|GPON|EPON|XPON)/i.test(c.realType || c.type)
    );
    const targetSlots =
      ponCards.length > 0
        ? ponCards.map((c) => ({
            slot: c.slot,
            ports: c.ports || ((c.realType || c.type).startsWith('GTGO') || (c.realType || c.type).startsWith('ETGO') ? 8 : 16),
            isEpon: isEponBoard(c.realType || c.type),
          }))
        : [{ slot: 3, ports: 16, isEpon: false }];
    for (const s of targetSlots.slice(0, 2)) {
      const prefix = s.isEpon ? 'epon-olt_' : 'gpon-olt_';
      for (let p = 1; p <= s.ports; p++) {
        if (s.isEpon) {
          portDiscoveryCmds.push(
            `show onu all-status ${prefix}1/${s.slot}/${p}`,
            `show running-config interface ${prefix}1/${s.slot}/${p}`
          );
        } else {
          portDiscoveryCmds.push(
            `show gpon onu state ${prefix}1/${s.slot}/${p}`,
            `show running-config interface ${prefix}1/${s.slot}/${p}`
          );
        }
      }
    }
    const discRes = await executeTelnetSession({
      host,
      port,
      username,
      password,
      enablePassword,
      commands: portDiscoveryCmds,
      timeoutMs: 32000,
    });
    if (discRes.reachable && discRes.output.trim()) {
      extraOutput += '\n' + discRes.output;
      const mergedText = `${combinedOutputSoFar}\n${extraOutput}`;
      parsedCfg = parseZteRunningConfig(mergedText);
      parsedStates = parseZteOnuStateOutput(mergedText);
      baseinfoMap = parseZteOnuBaseinfoOutput(mergedText);
    }
  }

  // Step B: Identify all active PON ports and all ONU coordinates (`1/B/P:I`) known across state, baseinfo, and config
  const allPorts = new Set<string>();
  const allOnuCoords = new Map<string, { board: number; port: number; onuIndex: number; isEpon: boolean }>();

  for (const st of parsedStates) {
    const m = st.fullInterface.match(/(\d+)\/(\d+)\/(\d+):(\d+)/);
    if (!m) continue;
    const b = parseInt(m[2], 10);
    const p = parseInt(m[3], 10);
    const idx = parseInt(m[4], 10);
    const isEp = isEponInterface(st.fullInterface) || eponSlots.has(b);
    if (isEp) eponSlots.add(b);
    allPorts.add(`1/${b}/${p}`);
    allOnuCoords.set(`1/${b}/${p}:${idx}`, { board: b, port: p, onuIndex: idx, isEpon: isEp });
  }
  for (const [key, bi] of baseinfoMap.entries()) {
    const isEp = bi.ponType === 'EPON' || eponSlots.has(bi.board);
    allPorts.add(`1/${bi.board}/${bi.port}`);
    allOnuCoords.set(key, { board: bi.board, port: bi.port, onuIndex: bi.onuIndex, isEpon: isEp });
  }
  for (const o of parsedCfg.onus) {
    const isEp = eponSlots.has(o.board);
    allPorts.add(`1/${o.board}/${o.port}`);
    allOnuCoords.set(`1/${o.board}/${o.port}:${o.onuIndex}`, {
      board: o.board,
      port: o.port,
      onuIndex: o.onuIndex,
      isEpon: isEp,
    });
  }

  // Check which ports or ONUs still need their `interface (gpon|epon)-olt_1/B/P` or `interface (gpon|epon)-onu_1/B/P:I` config
  const cfgByKey = new Map(
    parsedCfg.onus.map((o) => [`1/${o.board}/${o.port}:${o.onuIndex}`, o])
  );
  const dbByKey = new Map(
    existingOnusInDb
      .filter((u) => u.olt_id === oltId && u.is_authorized && u.onu_index !== null)
      .map((u) => [`1/${u.board}/${u.port}:${u.onu_index}`, u])
  );

  const portsNeedingOltConfig = new Set<string>();
  const onusNeedingDetailConfig: Array<{ board: number; port: number; onuIndex: number; isEpon: boolean }> = [];

  for (const [key, coord] of allOnuCoords.entries()) {
    const cfgOnu = cfgByKey.get(key);
    const dbOnu = dbByKey.get(key);
    const biOnu = baseinfoMap.get(key);

    const hasRealSn =
      (cfgOnu && !cfgOnu.serialNumber.startsWith('ONU-')) ||
      (biOnu && !biOnu.serialNumber.startsWith('ONU-')) ||
      (dbOnu && !dbOnu.serial_number.startsWith('ONU-'));

    const hasRealName =
      (cfgOnu && !cfgOnu.name.startsWith('ONU-')) ||
      (dbOnu && dbOnu.customer_name && !dbOnu.customer_name.startsWith('ONU-'));

    if (!hasRealSn) {
      portsNeedingOltConfig.add(`1/${coord.board}/${coord.port}`);
    }
    if (!hasRealSn || !hasRealName || !cfgOnu?.pppoeUsername) {
      onusNeedingDetailConfig.push(coord);
    }
  }

  const targetedCmds: string[] = [];
  for (const portCoord of allPorts) {
    const slotNum = Number(portCoord.split('/')[1]);
    const isEpPort = eponSlots.has(slotNum);
    const oltPrefix = isEpPort ? 'epon-olt_' : 'gpon-olt_';
    if (
      portsNeedingOltConfig.has(portCoord) ||
      !new RegExp(`interface\\s+${oltPrefix}${portCoord}\\b`, 'i').test(
        `${combinedOutputSoFar}\n${extraOutput}`
      )
    ) {
      targetedCmds.push(`show running-config interface ${oltPrefix}${portCoord}`);
      if (!isEpPort) {
        targetedCmds.push(`show gpon onu baseinfo ${oltPrefix}${portCoord}`);
      }
    }
    targetedCmds.push(`show pon power onu-rx ${oltPrefix}${portCoord}`);
  }

  // Query individual ONU running-config & detail-info for up to 35 ONUs per batch
  for (const coord of onusNeedingDetailConfig.slice(0, 35)) {
    const onuIf = `${coord.isEpon ? 'epon-onu_' : 'gpon-onu_'}1/${coord.board}/${coord.port}:${coord.onuIndex}`;
    if (coord.isEpon) {
      targetedCmds.push(
        `show running-config interface ${onuIf}`,
        `show onu running config ${onuIf}`,
        `show onu detail-info ${onuIf}`
      );
    } else {
      targetedCmds.push(
        `show running-config interface ${onuIf}`,
        `show onu running config ${onuIf}`,
        `show gpon onu detail-info ${onuIf}`,
        `show gpon remote-onu pppoe ${onuIf}`,
        `show gpon remote-onu wan-ip ${onuIf}`
      );
    }
  }

  if (targetedCmds.length > 0) {
    const targetRes = await executeTelnetSession({
      host,
      port,
      username,
      password,
      enablePassword,
      commands: targetedCmds,
      timeoutMs: 35000,
    });
    if (targetRes.reachable && targetRes.output.trim()) {
      extraOutput += '\n' + targetRes.output;
    }
  }

  return extraOutput;
}

/**
 * Shared state builder that merges parsed `#show running-config`, `show card`,
 * `show gpon onu state`, and `show gpon onu uncfg` into `SmartOltDatabaseState`.
 */
function applyRunningConfigAndLiveTelemetryToState(params: {
  state: SmartOltDatabaseState;
  oltId: number;
  rawConfig: string;
  rawUncfgOutput?: string;
  rawStateOutput?: string;
  rawCardOutput?: string;
  rawTelemetryOutput?: string;
  sourceLabel?: string;
}): {
  nextState: SmartOltDatabaseState;
  summary: {
    vlans: number;
    uplinks: number;
    onus: number;
    uncfgOnus: number;
    cards: number;
  };
} {
  const {
    state,
    oltId,
    rawConfig,
    rawUncfgOutput = '',
    rawStateOutput = '',
    rawCardOutput = '',
    rawTelemetryOutput = '',
    sourceLabel = 'Live Telnet Sync',
  } = params;

  const olt = state.olts.find((o) => o.id === oltId) || state.olts[0];
  const combinedRawText = `${rawConfig}\n${rawStateOutput}\n${rawTelemetryOutput}`;
  const parsed = parseZteRunningConfig(combinedRawText);
  const parsedStates = parseZteOnuStateOutput(combinedRawText);
  const baseinfoMap = parseZteOnuBaseinfoOutput(combinedRawText);
  const multiDetailsMap = parseZteMultiOnuDetailInfo(combinedRawText);
  const parsedUncfg = parseZteUncfgOutput(
    rawUncfgOutput && rawUncfgOutput.trim().length > 0 ? rawUncfgOutput : rawConfig
  );
  const extraCards = rawCardOutput ? parseZteCardOutput(rawCardOutput) : [];
  const powerRxMap = parseZtePonPowerRxTable(combinedRawText);
  const wanIpMap = parseZteMultiWanIpOutput(combinedRawText);

  const stateByIf = new Map<string, (typeof parsedStates)[number]>();
  for (const st of parsedStates) {
    stateByIf.set(st.fullInterface.toLowerCase(), st);
    const cm = st.fullInterface.match(/(\d+\/\d+\/\d+:\d+)/);
    if (cm) stateByIf.set(cm[1], st);
  }

  // Ensure any ONU index reported by `show gpon onu state` / `show onu all-status` is also in `parsed.onus`
  const parsedOnuKeys = new Set(
    parsed.onus.map((o) => `1/${o.board}/${o.port}:${o.onuIndex}`)
  );
  for (const st of parsedStates) {
    const m = st.fullInterface.match(/(\d+)\/(\d+)\/(\d+):(\d+)/);
    if (!m) continue;
    const board = parseInt(m[2], 10);
    const port = parseInt(m[3], 10);
    const onuIndex = parseInt(m[4], 10);
    const key = `1/${board}/${port}:${onuIndex}`;
    const fullIfKey = st.fullInterface.toLowerCase();
    const bi = baseinfoMap.get(key);
    const det = multiDetailsMap.get(fullIfKey) || multiDetailsMap.get(`gpon-onu_${key}`) || multiDetailsMap.get(`epon-onu_${key}`);

    if (!parsedOnuKeys.has(key)) {
      parsedOnuKeys.add(key);
      const prevMatch = state.onus.find(
        (u) =>
          u.olt_id === oltId &&
          u.board === board &&
          u.port === port &&
          u.onu_index === onuIndex
      );
      const resolvedSn =
        bi?.serialNumber ||
        det?.serialNumber ||
        (prevMatch && !prevMatch.serial_number.startsWith('ONU-')
          ? prevMatch.serial_number
          : null) ||
        `ONU-${board}-${port}-${onuIndex}`;
      const resolvedName =
        det?.name ||
        (prevMatch?.customer_name && !prevMatch.customer_name.startsWith('ONU-')
          ? prevMatch.customer_name
          : null) ||
        (resolvedSn.startsWith('ONU-') ? resolvedSn : `ONU-${resolvedSn}`);

      parsed.onus.push({
        board,
        port,
        onuIndex,
        onuType: bi?.onuType || prevMatch?.onu_type || 'ALL',
        serialNumber: resolvedSn,
        name: resolvedName,
        description: prevMatch?.address || 'none',
        tcontProfile: 'SMARTOLT-1G-UP',
        trafficProfile: 'SMARTOLT-1G-DOWN',
        vlanId: 101,
        extraFlowVlans: [],
        pppoeUsername: prevMatch?.pppoe_username || null,
        pppoePassword: prevMatch?.pppoe_password || null,
        tr069Enabled: prevMatch?.config_method === 'TR069',
        tr069AcsUrl: null,
        wanRemoteRestrictedIp: null,
      });
    }
  }

  const nowStr = formatJakartaDateTimeFull(Date.now());

  // 1. Cards
  const otherCards = state.olt_cards.filter((c) => c.olt_id !== oltId);
  const mergedCardList = extraCards.length > 0 ? extraCards : parsed.cards;
  const newCards: OltCardRecord[] =
    mergedCardList.length > 0
      ? mergedCardList.map((c, idx) => ({
          id: oltId * 1000 + c.slot + idx,
          olt_id: oltId,
          slot: c.slot,
          type: c.type,
          real_type: c.realType,
          ports: c.ports,
          sw_version: c.swVersion,
          status: c.status === 'Offline' ? 'Offline' : 'Online',
          role: c.role,
          updated_at: nowStr,
        }))
      : [
          {
            id: oltId * 1000 + 3,
            olt_id: oltId,
            slot: 3,
            type: 'GTGH',
            real_type: 'GTGH',
            ports: 16,
            sw_version: 'V2.1.0',
            status: 'Online',
            role: 'Main',
            updated_at: nowStr,
          },
          {
            id: oltId * 1000 + 10,
            olt_id: oltId,
            slot: 10,
            type: 'SCXM',
            real_type: 'SCXM',
            ports: null,
            sw_version: 'V2.1.0',
            status: 'Online',
            role: 'Main',
            updated_at: nowStr,
          },
          {
            id: oltId * 1000 + 19,
            olt_id: oltId,
            slot: 19,
            type: 'HUVQ',
            real_type: 'HUVQ',
            ports: 4,
            sw_version: 'V2.1.0',
            status: 'Online',
            role: 'Main',
            updated_at: nowStr,
          },
        ];

  // 2. VLANs (preserve user-configured flags such as used_for_mgmt_tr069_voip & service_type)
  const otherVlans = state.vlans.filter((v) => v.olt_id !== oltId);
  const existingOltVlans = state.vlans.filter((v) => v.olt_id === oltId);
  const existingVlanByVid = new Map(existingOltVlans.map((v) => [v.vlan_id, v]));
  const parsedVlanRows: VlanRecord[] = parsed.vlans.map((v) => {
    const prevVlan = existingVlanByVid.get(v.vlanId);
    const onuCount = parsed.onus.filter((o) => o.vlanId === v.vlanId).length;
    const vlanLabel =
      v.vlanId === 101 && (!v.name || v.name === 'VLAN0101')
        ? 'PPPOE'
        : v.name;
    const isMgmtByPattern = v.vlanId === 100 || /tr069|mgmt|mjmt|voip/i.test(v.name);
    const isMgmt = prevVlan ? prevVlan.used_for_mgmt_tr069_voip : isMgmtByPattern;
    return {
      id: prevVlan?.id || oltId * 10000 + v.vlanId,
      olt_id: oltId,
      vlan_id: v.vlanId,
      name: prevVlan?.name && prevVlan.name !== `VLAN_${v.vlanId}` ? prevVlan.name : vlanLabel,
      description: prevVlan?.description || vlanLabel,
      default_for:
        prevVlan?.default_for ||
        (isMgmt
          ? 'Mgmt (TR069 & VoIP Only)'
          : v.vlanId === 101
          ? 'PPPoE / HSI'
          : 'None selected'),
      used_for_mgmt_tr069_voip: isMgmt,
      used_for_iptv: prevVlan ? prevVlan.used_for_iptv : false,
      dhcp_snooping:
        prevVlan?.dhcp_snooping ??
        /ip\s+dhcp\s+snooping\s+control-port\s+enable/i.test(rawConfig),
      lan_to_lan: prevVlan ? prevVlan.lan_to_lan : false,
      onus_count: onuCount,
      service_type: isMgmt
        ? 'TR069_MGMT'
        : prevVlan?.service_type ||
          (v.vlanId === 120 || v.vlanId === 140 ? 'HOTSPOT_BRIDGE' : 'PPPOE'),
      svlan_id: prevVlan?.svlan_id ?? null,
      is_default: isMgmt ? false : prevVlan?.is_default ?? (v.vlanId === 101 || v.vlanId === 111),
      enable_nat: prevVlan?.enable_nat ?? !isMgmtByPattern,
    };
  });
  // Preserve existing VLANs for this OLT if parsed.vlans was partial
  const newVlanIds = new Set(parsedVlanRows.map((v) => v.vlan_id));
  const newVlans: VlanRecord[] = [
    ...parsedVlanRows,
    ...existingOltVlans.filter((v) => !newVlanIds.has(v.vlan_id)),
  ];

  // 3. Uplink Ports (deduplicated by interface name per OLT, preserving existing id/description)
  const otherUplinks = state.uplink_ports.filter((u) => u.olt_id !== oltId);
  const existingOltUplinks = dedupeUplinkPorts(
    state.uplink_ports.filter((u) => u.olt_id === oltId)
  );
  const existingUplinkByName = new Map(
    existingOltUplinks.map((u) => [u.name.trim().toLowerCase(), u])
  );
  const newUplinks: UplinkPortRecord[] =
    parsed.uplinks.length > 0
      ? dedupeUplinkPorts(
          parsed.uplinks.map((u, idx) => {
            const prev = existingUplinkByName.get(u.name.trim().toLowerCase());
            return {
              id: prev?.id ?? oltId * 100 + idx + 1,
              olt_id: oltId,
              name: u.name,
              description: prev?.description || '',
              type: prev?.type || 'Fiber',
              admin_state: u.adminState || prev?.admin_state || 'Enabled',
              status:
                u.adminState === 'Disabled'
                  ? 'Down'
                  : u.name.startsWith('xgei')
                  ? '10G-FullD'
                  : '1G-FullD',
              negotiation: u.speed || prev?.negotiation || 'Auto',
              mtu: prev?.mtu || 1600,
              wavelength: prev?.wavelength || (u.name.startsWith('xgei') ? '1310' : '16652'),
              signal_dbm:
                prev?.signal_dbm || (u.name.startsWith('xgei') ? 'Tx: -4.85 / Rx: N/A' : ''),
              temp_c: prev?.temp_c || (u.name.startsWith('xgei') ? '41.5' : 'N/A'),
              pvid_untag: u.pvidUntag,
              tagged_vlans: u.taggedVlans,
            };
          })
        )
      : existingOltUplinks;

  // 4. Configured ONUs (Non-Destructive Merge with existing authorized ONUs in state.onus)
  const otherOnus = state.onus.filter((o) => o.olt_id !== oltId);
  const parsedConfiguredOnus: OnuRecord[] = parsed.onus.map((o) => {
    const matchedVlan = newVlans.find((v) => v.vlan_id === o.vlanId);
    const coordKey = `1/${o.board}/${o.port}:${o.onuIndex}`;
    const gponKey = `gpon-onu_${coordKey}`.toLowerCase();
    const eponKey = `epon-onu_${coordKey}`.toLowerCase();
    const bi = baseinfoMap.get(coordKey);
    const det = multiDetailsMap.get(eponKey) || multiDetailsMap.get(gponKey);

    const prevOnu = state.onus.find(
      (u) =>
        u.olt_id === oltId &&
        ((u.board === o.board && u.port === o.port && u.onu_index === o.onuIndex) ||
          (!o.serialNumber.startsWith('ONU-') &&
            u.serial_number.toUpperCase() === o.serialNumber.toUpperCase()))
    );
    const liveState = stateByIf.get(eponKey) || stateByIf.get(gponKey) || stateByIf.get(coordKey);
    const phaseState = liveState
      ? liveState.phaseState
      : det?.phaseState
      ? det.phaseState
      : parsedStates.length > 0
      ? prevOnu?.phase_state || 'OffLine'
      : prevOnu?.phase_state || 'working';

    const wanInfo = wanIpMap.get(eponKey) || wanIpMap.get(gponKey);
    const liveRxDbm = powerRxMap.has(eponKey)
      ? powerRxMap.get(eponKey) ?? null
      : powerRxMap.has(gponKey)
      ? powerRxMap.get(gponKey) ?? null
      : phaseState === 'working'
      ? prevOnu?.onu_rx_dbm ?? -21.85
      : null;

    const realWanIp =
      wanInfo && wanInfo.currentIp && wanInfo.currentIp !== '0.0.0.0'
        ? wanInfo.currentIp
        : prevOnu?.ip_address && prevOnu.ip_address !== '0.0.0.0'
        ? prevOnu.ip_address
        : wanInfo?.currentIp || null;

    // Never overwrite a real Serial Number or Customer Name with a fallback `ONU-` placeholder
    const bestSerial =
      (!o.serialNumber.startsWith('ONU-') ? o.serialNumber : null) ||
      bi?.serialNumber ||
      det?.serialNumber ||
      (prevOnu && !prevOnu.serial_number.startsWith('ONU-')
        ? prevOnu.serial_number
        : null) ||
      o.serialNumber;

    const bestCustomerName =
      (prevOnu?.customer_name && !prevOnu.customer_name.startsWith('ONU-')
        ? prevOnu.customer_name
        : null) ||
      (!o.name.startsWith('ONU-') ? o.name : null) ||
      det?.name ||
      o.name;

    const preservedAddress =
      prevOnu?.address &&
      prevOnu.address.trim() !== '' &&
      prevOnu.address.trim().toLowerCase() !== 'none'
        ? prevOnu.address
        : o.description === 'none'
        ? prevOnu?.address || ''
        : o.description;

    return {
      id: prevOnu?.id || oltId * 100000 + o.board * 10000 + o.port * 1000 + o.onuIndex,
      olt_id: oltId,
      pon_port_id: oltId * 100 + o.port,
      board: o.board,
      port: o.port,
      onu_index: o.onuIndex,
      serial_number: bestSerial,
      onu_type: o.onuType !== 'ALL' ? o.onuType : bi?.onuType || prevOnu?.onu_type || 'ALL',
      is_authorized: true,
      customer_name: bestCustomerName,
      address: preservedAddress,
      contact: prevOnu?.contact || 'None',
      external_id: prevOnu?.external_id || bestSerial,
      zone_id: prevOnu ? prevOnu.zone_id : null,
      sector_id: prevOnu?.sector_id ?? null,
      odb_id: prevOnu ? prevOnu.odb_id : null,
      odb_port: prevOnu ? prevOnu.odb_port : o.onuIndex,
      vlan_id: matchedVlan ? matchedVlan.id : prevOnu?.vlan_id || o.vlanId,
      attached_vlan_ids:
        prevOnu?.attached_vlan_ids && prevOnu.attached_vlan_ids.length > 0
          ? prevOnu.attached_vlan_ids
          : Array.from(new Set([o.vlanId, ...o.extraFlowVlans].filter(Boolean))),
      speed_profile_id: prevOnu?.speed_profile_id || 1,
      tcont_profile_id: prevOnu?.tcont_profile_id || 1,
      onu_mode: prevOnu?.onu_mode || 'Routing',
      wan_mode: prevOnu?.wan_mode || 'PPPOE',
      config_method: o.tr069Enabled ? 'TR069' : prevOnu?.config_method || 'OMCI',
      wan_remote_access: o.wanRemoteRestrictedIp
        ? 'Enabled only from NOC subnet'
        : prevOnu?.wan_remote_access || 'Enabled from everywhere in the internet',
      wan_remote_allowed_subnet:
        o.wanRemoteRestrictedIp || prevOnu?.wan_remote_allowed_subnet || '0.0.0.0/0',
      tr069_profile_id:
        prevOnu?.tr069_profile_id !== undefined ? prevOnu.tr069_profile_id : 1,
      tr069_interface: prevOnu?.tr069_interface || 'MGMT_IP',
      tr069_mgmt_vlan_id: o.tr069VlanId || prevOnu?.tr069_mgmt_vlan_id || null,
      tr069_status:
        o.tr069Enabled || prevOnu?.config_method === 'TR069'
          ? 'ACTIVE_INFORMING'
          : prevOnu?.tr069_status || 'DISABLED',
      tr069_last_inform: o.tr069Enabled ? nowStr : prevOnu?.tr069_last_inform || null,
      voip_enabled: o.voipEnabled || prevOnu?.voip_enabled || false,
      mgmt_ip_mode: prevOnu?.mgmt_ip_mode || (o.tr069VlanId ? 'DHCP' : 'INACTIVE'),
      mgmt_ip: prevOnu?.mgmt_ip || null,
      mgmt_subnet_mask: prevOnu?.mgmt_subnet_mask || null,
      mgmt_gateway: prevOnu?.mgmt_gateway || null,
      mgmt_keep_service_port: prevOnu?.mgmt_keep_service_port ?? true,
      mgmt_allow_remote_access: prevOnu?.mgmt_allow_remote_access ?? false,
      wifi_ssid: prevOnu?.wifi_ssid || null,
      wifi_password: prevOnu?.wifi_password || null,
      pppoe_username:
        o.pppoeUsername ||
        wanInfo?.username ||
        prevOnu?.pppoe_username ||
        bestCustomerName,
      pppoe_password:
        o.pppoePassword ||
        wanInfo?.password ||
        prevOnu?.pppoe_password ||
        'jetcyber',
      hotspot_bridge_vlan: o.extraFlowVlans[0] || prevOnu?.hotspot_bridge_vlan || null,
      enable_nat:
        prevOnu?.enable_nat ??
        o.natEnabled ??
        (matchedVlan ? matchedVlan.enable_nat : true),
      admin_state: liveState ? liveState.adminState : det?.adminState || 'ENABLED',
      phase_state: phaseState,
      onu_rx_dbm: phaseState === 'working' ? liveRxDbm : null,
      onu_tx_dbm: phaseState === 'working' ? prevOnu?.onu_tx_dbm ?? 2.35 : null,
      olt_rx_dbm: phaseState === 'working' ? prevOnu?.olt_rx_dbm ?? -25.4 : null,
      distance_m: det?.distanceM || prevOnu?.distance_m || 540,
      temperature_c: 41,
      ip_address: phaseState === 'working' ? realWanIp : null,
      firmware_ver: 'V2.1.0',
      auth_date_label: prevOnu?.auth_date_label || det?.lastAuthTime?.slice(0, 10) || nowStr.slice(0, 10),
      last_online_at:
        phaseState === 'working'
          ? nowStr
          : det?.lastAuthTime || prevOnu?.last_online_at || nowStr,
      last_offline_reason:
        phaseState === 'LOS'
          ? 'LOS'
          : phaseState === 'DyingGasp'
          ? 'Power Fail'
          : phaseState === 'OffLine'
          ? det?.lastOfflineReason || 'Offline'
          : 'None',
    };
  });

  // Preserve any existing authorized ONU in `state.onus` for this OLT that wasn't in `parsedConfiguredOnus`
  // so a partial Telnet output can NEVER wipe out existing configured ONUs!
  const coveredCoords = new Set(
    parsedConfiguredOnus.map((u) => `${u.board}:${u.port}:${u.onu_index}`)
  );
  const coveredSns = new Set(
    parsedConfiguredOnus.map((u) => u.serial_number.toUpperCase())
  );
  const preservedExistingOnus = state.onus.filter(
    (u) =>
      u.olt_id === oltId &&
      u.is_authorized &&
      !coveredCoords.has(`${u.board}:${u.port}:${u.onu_index}`) &&
      !coveredSns.has(u.serial_number.toUpperCase())
  );
  const configuredOnus: OnuRecord[] = [
    ...parsedConfiguredOnus,
    ...preservedExistingOnus,
  ];

  // 5. Unconfigured ONUs from `show gpon onu uncfg`
  const prevUncfgMap = new Map(
    state.onus
      .filter((u) => u.olt_id === oltId && !u.is_authorized)
      .map((u) => [u.serial_number.toUpperCase(), u])
  );
  const configuredSnSet = new Set(configuredOnus.map((o) => o.serial_number.toUpperCase()));
  const uncfgOnus: OnuRecord[] = [];
  const discoveredNowIso = new Date().toISOString();
  for (let i = 0; i < parsedUncfg.length; i++) {
    const d = parsedUncfg[i];
    const snUp = d.serialNumber.toUpperCase();
    if (configuredSnSet.has(snUp)) continue;
    configuredSnSet.add(snUp);
    const prevUncfg = prevUncfgMap.get(snUp);
    uncfgOnus.push({
      id: prevUncfg?.id || Date.now() + i + 5000,
      olt_id: oltId,
      pon_port_id: oltId * 100 + d.port,
      board: d.slot,
      port: d.port,
      onu_index: null,
      serial_number: d.serialNumber,
      onu_type: d.onuModel || 'ALL',
      is_authorized: false,
      customer_name: null,
      address: null,
      external_id: d.serialNumber,
      zone_id: null,
      odb_id: null,
      odb_port: null,
      vlan_id: newVlans.find((v) => v.is_default)?.id || newVlans[0]?.id || null,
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
      onu_rx_dbm: -21.5,
      onu_tx_dbm: 2.3,
      olt_rx_dbm: -24.8,
      distance_m: 480,
      temperature_c: 40,
      ip_address: null,
      firmware_ver: d.firmwareVersion || 'V2.1.0',
      detected_ago: prevUncfg?.detected_ago || discoveredNowIso,
      last_online_at: prevUncfg?.last_online_at || discoveredNowIso,
      last_offline_reason: 'Waiting Authorization',
    });
  }

  // 6. Dynamic PON Ports across ALL real GPON slots (from show card, running-config, and active ONUs)
  const otherPonPorts = state.pon_ports.filter((p) => p.olt_id !== oltId);
  const prevPonByIf = new Map(
    state.pon_ports
      .filter((p) => p.olt_id === oltId)
      .map((p) => [p.interface_name.toLowerCase(), p])
  );
  const parsedPonByIf = new Map(
    (parsed.ponPorts || []).map((p) => [p.interfaceName.toLowerCase(), p])
  );
  const configuredBySlotPort = new Map<string, { total: number; online: number }>();
  for (const o of configuredOnus) {
    const spKey = `${o.board}:${o.port}`;
    const rec = configuredBySlotPort.get(spKey) || { total: 0, online: 0 };
    rec.total += 1;
    if (o.phase_state === 'working') rec.online += 1;
    configuredBySlotPort.set(spKey, rec);
  }

  const slotMetaMap = new Map<number, { boardModel: string; portCount: number; isEpon: boolean }>();
  for (const c of newCards) {
    const ct = (c.real_type || c.type || '').toUpperCase();
    const isPonCard =
      /^(GTG|GTH|GFG|ETG|ETX|GPON|EPON|XPON)/i.test(ct) ||
      ((c.ports || 0) >= 8 && c.slot <= 17 && !/^(SCX|SMX|PRW|HUV|HUQ|GUF|XUT|GUT)/i.test(ct));
    if (isPonCard) {
      const count =
        c.ports && c.ports > 0
          ? c.ports
          : ct.startsWith('GTGO') || ct.startsWith('ETGO')
            ? 8
            : 16;
      slotMetaMap.set(c.slot, {
        boardModel: ct || 'GTGH',
        portCount: count,
        isEpon: isEponBoard(ct),
      });
    }
  }
  for (const pp of parsed.ponPorts || []) {
    const isEp = isEponInterface(pp.interfaceName);
    const existing = slotMetaMap.get(pp.slot);
    if (!existing) {
      slotMetaMap.set(pp.slot, {
        boardModel: isEp ? (pp.port > 8 ? 'ETGH' : 'ETGO') : 'GTGH',
        portCount: Math.max(pp.port, pp.port > 8 ? 16 : 8),
        isEpon: isEp,
      });
    } else {
      if (pp.port > existing.portCount) {
        existing.portCount = pp.port > 8 ? 16 : pp.port;
      }
      if (isEp) {
        existing.isEpon = true;
      }
    }
  }
  for (const o of configuredOnus) {
    const existing = slotMetaMap.get(o.board);
    if (!existing) {
      slotMetaMap.set(o.board, {
        boardModel: 'GTGH',
        portCount: 16,
        isEpon: false,
      });
    } else if (o.port > existing.portCount) {
      existing.portCount = 16;
    }
  }
  if (slotMetaMap.size === 0) {
    const oltRec = state.olts.find((o) => o.id === oltId);
    const epOnly =
      String(oltRec?.supported_pon_types || '').toUpperCase().includes('EPON') &&
      !String(oltRec?.supported_pon_types || '').toUpperCase().includes('GPON');
    slotMetaMap.set(3, {
      boardModel: epOnly ? 'ETGH' : 'GTGH',
      portCount: 16,
      isEpon: epOnly,
    });
  }

  const newPonPorts: PonPortRecord[] = [];
  const sortedSlots = Array.from(slotMetaMap.keys()).sort((a, b) => a - b);
  for (const slotNum of sortedSlots) {
    const meta = slotMetaMap.get(slotNum)!;
    for (let portNum = 1; portNum <= meta.portCount; portNum++) {
      const ifName = `${meta.isEpon ? 'epon-olt_' : 'gpon-olt_'}1/${slotNum}/${portNum}`;
      const parsedPort = parsedPonByIf.get(ifName.toLowerCase());
      const prevPort = prevPonByIf.get(ifName.toLowerCase());
      const stats = configuredBySlotPort.get(`${slotNum}:${portNum}`) || {
        total: 0,
        online: 0,
      };
      const adminState: 'ENABLED' | 'DISABLED' = parsedPort
        ? parsedPort.isShutdown
          ? 'DISABLED'
          : 'ENABLED'
        : prevPort?.admin_state || 'ENABLED';
      const operStatus: 'Up' | 'Down' =
        adminState === 'DISABLED'
          ? 'Down'
          : stats.online > 0
            ? 'Up'
            : prevPort && prevPort.admin_state === 'ENABLED'
              ? prevPort.oper_status
              : 'Down';

      newPonPorts.push({
        id: prevPort?.id || oltId * 10000 + slotNum * 100 + portNum,
        olt_id: oltId,
        rack: parsedPort?.rack || 1,
        shelf: 1,
        slot: slotNum,
        port_number: portNum,
        interface_name: ifName,
        board_model: meta.boardModel,
        description:
          parsedPort?.description ||
          prevPort?.description ||
          `PON 1/${slotNum}/${portNum}`,
        admin_state: adminState,
        oper_status: operStatus,
        online_onus: stats.online,
        total_onus: stats.total,
        avg_signal_dbm: stats.total > 0 ? prevPort?.avg_signal_dbm ?? -22.4 : null,
        tx_power_dbm: prevPort?.tx_power_dbm ?? 10.5,
        max_onu_capacity: prevPort?.max_onu_capacity || 128,
      });
    }
  }

  // 7. Update OLT last_polled_at & status
  const updatedOlts = state.olts.map((o) =>
    o.id === oltId
      ? {
          ...o,
          status: 'ONLINE' as const,
          last_polled_at: nowStr,
        }
      : o
  );

  const nextState: SmartOltDatabaseState = {
    ...state,
    olts: updatedOlts,
    olt_cards: [...otherCards, ...newCards],
    vlans: [...otherVlans, ...newVlans],
    uplink_ports: [...otherUplinks, ...newUplinks],
    pon_ports: [...otherPonPorts, ...newPonPorts],
    onus: [...otherOnus, ...configuredOnus, ...uncfgOnus],
    provisioning_logs: [
      {
        id: Date.now(),
        olt_id: oltId,
        onu_id: null,
        serial_number: 'OLT-SYNC',
        action_type: 'RESYNC_CONFIG' as const,
        interface_target: olt?.name || `OLT-${oltId}`,
        summary_text: `${sourceLabel}: Synced ${newVlans.length} VLANs, ${configuredOnus.length} Configured ONUs, ${uncfgOnus.length} Unconfigured ONUs, ${newUplinks.length} Uplinks`,
        cli_script: `show card\nshow gpon onu uncfg\nshow gpon onu state\nshow running-config`,
        olt_response: `[OK - Synced ${rawConfig.length} bytes to ${activeDbEngine}]`,
        execution_status: 'SUCCESS' as const,
        executed_by: 'likhin',
        duration_ms: 320,
        created_at: 'Just now',
      },
      ...state.provisioning_logs,
    ].slice(0, 500),
  };

  return {
    nextState,
    summary: {
      vlans: newVlans.length,
      uplinks: newUplinks.length,
      onus: configuredOnus.length,
      uncfgOnus: uncfgOnus.length,
      cards: newCards.length,
    },
  };
}

// ============================================================================
// 3. CRYPTOGRAPHIC SESSION, SCRYPT HASHING, RATE LIMIT & RBAC ENGINE (/api/*)
// ============================================================================
const SESSION_COOKIE_NAME = 'smartolt_sid';
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 menit sliding idle timeout (sinkron client & server)
const SESSION_MAX_LIFETIME_MS = 24 * 3600 * 1000; // 24 jam batas absolut umur sesi
const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOGIN_LOCKOUT_MS = 60 * 1000; // 60 detik penguncian setelah 5x gagal login
const MASKED_SECRET = '••••••••';

interface LoginAttemptRecord {
  count: number;
  firstFailedAt: number;
  lockedUntil: number;
}

const loginAttemptsByKey = new Map<string, LoginAttemptRecord>();
const apiRateLimitsByKey = new Map<string, { count: number; windowStart: number }>();

function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

/**
 * Hash password menggunakan scrypt + random 16-byte salt (`scrypt$<saltHex>$<hashHex>`).
 */
function hashPasswordScrypt(plainPassword: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plainPassword), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function isScryptHash(val?: string | null): boolean {
  return typeof val === 'string' && /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/i.test(val);
}

/**
 * Pastikan seluruh user memiliki hash password scrypt (migrasi otomatis dari placeholder/plaintext).
 * Di workspace 'root', akun pemilik ('admin' / 'likhin') otomatis ber-role SUPERADMIN.
 */
function bootstrapAndHashUsers(
  rawUsers?: AppUserRecord[],
  tenantId: string = ROOT_TENANT_ID
): AppUserRecord[] {
  const isRoot = tenantId === ROOT_TENANT_ID;
  const source =
    Array.isArray(rawUsers) && rawUsers.length > 0
      ? rawUsers
      : isRoot
      ? DEFAULT_APP_USERS
      : [];
  return source.map((u) => {
    const uname = String(u.username || '').toLowerCase();
    let normalizedRole: AppUserRecord['role'] = u.role || 'OPERATOR';
    if (isRoot && (uname === 'admin' || uname === 'likhin') && normalizedRole === 'ADMIN') {
      normalizedRole = 'SUPERADMIN';
    } else if (!isRoot && normalizedRole === 'SUPERADMIN') {
      normalizedRole = 'ADMIN';
    }
    const baseUser: AppUserRecord = {
      ...u,
      tenant_id: tenantId,
      role: normalizedRole,
    };
    if (isScryptHash(baseUser.password)) return baseUser;
    const plain =
      !baseUser.password || baseUser.password === MASKED_SECRET
        ? isRoot && (baseUser.id === 1 || uname === 'likhin')
          ? DEFAULT_ADMIN_PASSWORD
          : crypto.randomBytes(16).toString('hex')
        : baseUser.password;
    return {
      ...baseUser,
      password: hashPasswordScrypt(plain),
    };
  });
}

/**
 * Verifikasi password secara constant-time (mendukung hash scrypt maupun migrasi plaintext lama).
 */
function timingSafePasswordEqual(inputPwd: string, storedPwd: string): boolean {
  if (isScryptHash(storedPwd)) {
    const [, salt, expectedHex] = storedPwd.split('$');
    const derived = crypto.scryptSync(String(inputPwd), salt, 64);
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derived, expectedBuf);
  }
  const hashA = crypto.createHash('sha256').update(String(inputPwd)).digest();
  const hashB = crypto.createHash('sha256').update(String(storedPwd)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Rate limiter umum untuk endpoint sensitif (Telnet, Backup, DB Config) per IP socket.
 */
function checkApiRateLimit(
  req: express.Request,
  bucket: string,
  maxRequests: number,
  windowMs: number
): boolean {
  const now = Date.now();
  if (apiRateLimitsByKey.size > 4000) {
    for (const [k, v] of apiRateLimitsByKey.entries()) {
      if (now - v.windowStart > windowMs) apiRateLimitsByKey.delete(k);
    }
  }
  const socketIp = req.socket.remoteAddress || 'unknown';
  const key = `${bucket}:${socketIp}`;
  const entry = apiRateLimitsByKey.get(key);
  if (!entry || now - entry.windowStart > windowMs) {
    apiRateLimitsByKey.set(key, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= maxRequests) {
    return false;
  }
  entry.count++;
  return true;
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function extractSessionToken(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer.length >= 32) return bearer;
  }
  const headerToken = req.headers['x-session-token'];
  if (typeof headerToken === 'string' && headerToken.trim().length >= 32) {
    return headerToken.trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE_NAME] && cookies[SESSION_COOKIE_NAME].length >= 32) {
    return cookies[SESSION_COOKIE_NAME];
  }
  return null;
}

function isHttpsRequest(req: express.Request): boolean {
  return (
    req.secure ||
    String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https'
  );
}

function setSessionCookie(
  req: express.Request,
  res: express.Response,
  rawToken: string
): void {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const secureAttr = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${secureAttr}`
  );
}

function clearSessionCookie(req: express.Request, res: express.Response): void {
  const secureAttr = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureAttr}`
  );
}

interface ImpersonatorInfo {
  userId: number;
  username: string;
  fullName: string;
  tenantId: string;
}

interface AuthSessionRow {
  token_hash: string;
  user_id: number;
  tenant_id: string;
  impersonator_json?: string | null;
  username: string;
  role: string;
  ip_address: string;
  user_agent: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
}

function createServerSessionForUser(
  user: AppUserRecord,
  req: express.Request,
  options?: { tenantId?: string; impersonator?: ImpersonatorInfo | null }
): { rawToken: string; sessionRow: AuthSessionRow } {
  const now = Date.now();
  // Clean expired sessions opportunistically
  sqliteDb
    .prepare(`DELETE FROM auth_sessions WHERE expires_at <= ?`)
    .run(now);

  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(rawToken);
  const ip =
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    req.socket.remoteAddress ||
    'unknown';
  const ua = String(req.headers['user-agent'] || 'unknown').slice(0, 250);
  const expiresAt = now + SESSION_TTL_MS;
  const tenantId = options?.tenantId || user.tenant_id || ROOT_TENANT_ID;
  const impersonatorJson = options?.impersonator
    ? JSON.stringify(options.impersonator)
    : null;

  const sessionRow: AuthSessionRow = {
    token_hash: tokenHash,
    user_id: user.id,
    tenant_id: tenantId,
    impersonator_json: impersonatorJson,
    username: user.username,
    role: user.role,
    ip_address: ip,
    user_agent: ua,
    created_at: now,
    last_seen_at: now,
    expires_at: expiresAt,
  };

  sqliteDb
    .prepare(
      `INSERT INTO auth_sessions (
        token_hash, user_id, tenant_id, impersonator_json, username, role, ip_address, user_agent, created_at, last_seen_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      sessionRow.token_hash,
      sessionRow.user_id,
      sessionRow.tenant_id,
      sessionRow.impersonator_json,
      sessionRow.username,
      sessionRow.role,
      sessionRow.ip_address,
      sessionRow.user_agent,
      sessionRow.created_at,
      sessionRow.last_seen_at,
      sessionRow.expires_at
    );

  return { rawToken, sessionRow };
}

interface ResolvedSessionResult {
  sessionRow: AuthSessionRow;
  user: AppUserRecord;
  state: SmartOltDatabaseState;
  tenantId: string;
  tenant: TenantRecord | null;
  impersonator: ImpersonatorInfo | null;
  isolated?: boolean;
  isolationReason?: string;
}

async function resolveActiveSessionUser(
  req: express.Request,
  options: { touchActivity?: boolean } = {}
): Promise<ResolvedSessionResult | null> {
  const rawToken = extractSessionToken(req);
  if (!rawToken) return null;

  const now = Date.now();
  const tokenHash = hashSessionToken(rawToken);

  const row = sqliteDb
    .prepare(
      `SELECT * FROM auth_sessions WHERE token_hash = ? AND expires_at > ?`
    )
    .get(tokenHash, now) as AuthSessionRow | undefined;

  if (!row || now - row.created_at > SESSION_MAX_LIFETIME_MS) {
    sqliteDb
      .prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`)
      .run(tokenHash);
    return null;
  }

  const tenantId = row.tenant_id || ROOT_TENANT_ID;
  let impersonator: ImpersonatorInfo | null = null;
  if (row.impersonator_json) {
    try {
      impersonator = JSON.parse(row.impersonator_json) as ImpersonatorInfo;
    } catch {
      impersonator = null;
    }
  }

  let tenant: TenantRecord | null = null;
  if (tenantId !== ROOT_TENANT_ID) {
    tenant = getTenantByIdSync(tenantId);
    if (!tenant) {
      sqliteDb
        .prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`)
        .run(tokenHash);
      return null;
    }
    const expired = isTenantExpired(tenant);
    if ((tenant.status === 'ISOLATED' || expired) && !impersonator) {
      sqliteDb
        .prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`)
        .run(tokenHash);
      const reason =
        tenant.isolation_reason ||
        (expired
          ? `Masa sewa telah berakhir pada ${tenant.expires_at}. Silakan hubungi Superadmin untuk perpanjangan.`
          : 'Akun penyewa sedang diisolir oleh Superadmin. Silakan hubungi pengelola layanan.');
      return {
        sessionRow: row,
        user: {
          id: row.user_id,
          tenant_id: tenantId,
          username: row.username,
          full_name: row.username,
          email: '',
          password: MASKED_SECRET,
          role: 'VIEWER',
          is_active: false,
          access_all_olts: false,
          allowed_olt_ids: [],
          access_all_zones: false,
          allowed_zone_ids: [],
          access_all_rks: false,
          allowed_sector_ids: [],
          allowed_odb_ids: [],
          last_login_at: null,
          created_at: '',
        },
        state: INITIAL_DB_STATE,
        tenantId,
        tenant,
        impersonator: null,
        isolated: true,
        isolationReason: reason,
      };
    }
  }

  const state = await loadDatabaseState(tenantId);
  const users = bootstrapAndHashUsers(state.users, tenantId);
  const sessionUsername = String(row.username || '').trim().toLowerCase();
  const user = users.find(
    (u) =>
      u.id === row.user_id &&
      (!sessionUsername || u.username.toLowerCase() === sessionUsername) &&
      u.is_active
  );
  if (!user) {
    sqliteDb
      .prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`)
      .run(tokenHash);
    return null;
  }

  // Only extend sliding idle expiry on real user activity (never on background polls/heartbeats)
  if (options.touchActivity !== false) {
    const nextExpires = Math.min(
      now + SESSION_TTL_MS,
      row.created_at + SESSION_MAX_LIFETIME_MS
    );
    sqliteDb
      .prepare(
        `UPDATE auth_sessions SET last_seen_at = ?, expires_at = ?, role = ?, username = ? WHERE token_hash = ?`
      )
      .run(now, nextExpires, user.role, user.username, tokenHash);

    row.last_seen_at = now;
    row.expires_at = nextExpires;
  }

  row.role = user.role;
  row.username = user.username;

  return { sessionRow: row, user, state, tenantId, tenant, impersonator };
}

function sanitizeUserForClient(u: AppUserRecord): AppUserRecord {
  return {
    ...u,
    password: MASKED_SECRET,
  };
}

/**
 * Sanitasi seluruh kredensial sensitif sebelum state dikirim ke browser.
 * - Password user & hash scrypt SELALU dimasking untuk semua role (termasuk ADMIN & SUPERADMIN).
 * - Password OLT / SNMP / TR-069 dimasking untuk role non-ADMIN.
 */
function sanitizeStateForClient(
  state: SmartOltDatabaseState,
  role?: AppUserRecord['role']
): SmartOltDatabaseState {
  const isAdmin = isAdminRole(role);
  const safeUsers = isAdmin
    ? (state.users || []).map(sanitizeUserForClient)
    : [];
  const safeOlts = isAdmin
    ? state.olts
    : (state.olts || []).map((o) => ({
        ...o,
        olt_password: MASKED_SECRET,
        enable_password: MASKED_SECRET,
        snmp_read_community: MASKED_SECRET,
        snmp_write_community: MASKED_SECRET,
      }));
  const safeTr069 = isAdmin
    ? state.tr069_profiles
    : (state.tr069_profiles || []).map((t) => ({
        ...t,
        acs_password: MASKED_SECRET,
        connection_request_password: MASKED_SECRET,
      }));

  return {
    ...state,
    users: safeUsers,
    olts: safeOlts,
    tr069_profiles: safeTr069,
  };
}

type AuthedRequest = express.Request & {
  authUser?: AppUserRecord;
  authSession?: AuthSessionRow;
  authTenantId?: string;
  authTenant?: TenantRecord | null;
  authImpersonator?: ImpersonatorInfo | null;
};

/**
 * Middleware helper untuk membatasi akses endpoint berdasarkan role RBAC.
 * Role SUPERADMIN otomatis lolos untuk endpoint yang mengizinkan ADMIN.
 * Untuk endpoint khusus platform owner, gunakan requireRoles('SUPERADMIN').
 */
function requireRoles(...allowedRoles: AppUserRecord['role'][]) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const authUser = (req as AuthedRequest).authUser;
    const isAllowed =
      authUser &&
      (allowedRoles.includes(authUser.role) ||
        (authUser.role === 'SUPERADMIN' && allowedRoles.includes('ADMIN')));
    if (!isAllowed) {
      res.status(403).json({
        ok: false,
        error: `Forbidden: Role ${authUser?.role || 'GUEST'} tidak memiliki izin untuk aksi ini.`,
      });
      return;
    }
    next();
  };
}

/**
 * Cek apakah sebuah username sudah dipakai di workspace lain (global uniqueness untuk single login page).
 */
async function findUsernameConflictAcrossTenants(
  username: string,
  excludeTenantId?: string
): Promise<{ tenantId: string; tenantName: string } | null> {
  const target = username.trim().toLowerCase();
  if (!target) return null;

  if (excludeTenantId !== ROOT_TENANT_ID) {
    const rootState = await loadDatabaseState(ROOT_TENANT_ID);
    const rootUsers = bootstrapAndHashUsers(rootState.users, ROOT_TENANT_ID);
    if (rootUsers.some((u) => u.username.toLowerCase() === target)) {
      return { tenantId: ROOT_TENANT_ID, tenantName: 'Superadmin Workspace' };
    }
  }

  const allTenants = listAllTenantsSync();
  for (const t of allTenants) {
    if (t.id === excludeTenantId) continue;
    const tState = await loadDatabaseState(t.id);
    const tUsers = bootstrapAndHashUsers(tState.users, t.id);
    if (tUsers.some((u) => u.username.toLowerCase() === target)) {
      return { tenantId: t.id, tenantName: t.company_name };
    }
  }
  return null;
}

// POST /api/auth/login — Multi-tenant authentication with instant isolation enforcement
app.post('/api/auth/login', async (req, res) => {
  try {
    const socketIp = req.socket.remoteAddress || 'unknown';
    const { username, password } = (req.body || {}) as {
      username?: string;
      password?: string;
    };
    const q = String(username || '').trim().toLowerCase();
    const pwd = String(password || '');
    const now = Date.now();

    if (loginAttemptsByKey.size > 2000) {
      for (const [k, v] of loginAttemptsByKey.entries()) {
        if (now - v.firstFailedAt > 5 * 60 * 1000 && v.lockedUntil <= now) {
          loginAttemptsByKey.delete(k);
        }
      }
    }

    const attemptKey = `${socketIp}:${q || '_'}`;
    const attempt = loginAttemptsByKey.get(attemptKey);

    if (attempt && attempt.lockedUntil > now) {
      const waitSec = Math.ceil((attempt.lockedUntil - now) / 1000);
      res.status(429).json({
        ok: false,
        error: `Terlalu banyak percobaan login gagal. Silakan tunggu ${waitSec} detik sebelum mencoba kembali.`,
      });
      return;
    }

    if (!q || !pwd) {
      res.status(400).json({
        ok: false,
        error: 'Username/Email dan Password wajib diisi.',
      });
      return;
    }

    // Search root workspace first, then all isolated tenant workspaces
    let matchedTenantId: string = ROOT_TENANT_ID;
    let matchedTenant: TenantRecord | null = null;
    let matchedState: SmartOltDatabaseState | null = null;
    let matchedUsers: AppUserRecord[] = [];
    let candidate: AppUserRecord | undefined;

    const rootState = await loadDatabaseState(ROOT_TENANT_ID);
    const rootUsers = bootstrapAndHashUsers(rootState.users, ROOT_TENANT_ID);
    const rootCandidate = rootUsers.find(
      (u) => u.username.toLowerCase() === q || u.email.toLowerCase() === q
    );
    if (rootCandidate) {
      matchedTenantId = ROOT_TENANT_ID;
      matchedTenant = null;
      matchedState = rootState;
      matchedUsers = rootUsers;
      candidate = rootCandidate;
    } else {
      const allTenants = listAllTenantsSync();
      for (const t of allTenants) {
        const tState = await loadDatabaseState(t.id);
        const tUsers = bootstrapAndHashUsers(tState.users, t.id);
        const found = tUsers.find(
          (u) => u.username.toLowerCase() === q || u.email.toLowerCase() === q
        );
        if (found) {
          matchedTenantId = t.id;
          matchedTenant = t;
          matchedState = tState;
          matchedUsers = tUsers;
          candidate = found;
          break;
        }
      }
    }

    const passwordMatched = candidate
      ? timingSafePasswordEqual(pwd, candidate.password)
      : false;

    if (!candidate || !matchedState || !passwordMatched) {
      const prev =
        attempt && now - attempt.firstFailedAt < 5 * 60 * 1000
          ? attempt
          : { count: 0, firstFailedAt: now, lockedUntil: 0 };
      const nextCount = prev.count + 1;
      const lockedUntil =
        nextCount >= MAX_FAILED_LOGIN_ATTEMPTS ? now + LOGIN_LOCKOUT_MS : 0;
      loginAttemptsByKey.set(attemptKey, {
        count: nextCount >= MAX_FAILED_LOGIN_ATTEMPTS ? 0 : nextCount,
        firstFailedAt: prev.firstFailedAt,
        lockedUntil,
      });

      res.status(401).json({
        ok: false,
        error:
          lockedUntil > 0
            ? 'Terlalu banyak percobaan login gagal. Akun dikunci sementara selama 60 detik.'
            : 'Username/Email atau Password tidak sesuai.',
      });
      return;
    }

    // Enforce Tenant Isolation & Expiry BEFORE issuing any token
    if (matchedTenant) {
      const expired = isTenantExpired(matchedTenant);
      if (matchedTenant.status === 'ISOLATED' || expired) {
        const reason =
          matchedTenant.isolation_reason ||
          (expired
            ? `Masa sewa berakhir pada ${matchedTenant.expires_at}. Silakan hubungi Superadmin untuk perpanjangan layanan.`
            : 'Layanan akun ini sedang diisolir sementara oleh Superadmin. Silakan hubungi pengelola layanan.');
        res.status(403).json({
          ok: false,
          isolated: true,
          tenantName: matchedTenant.company_name,
          isolationReason: reason,
          error: `AKUN DIISOLIR (${matchedTenant.company_name}): ${reason}`,
        });
        return;
      }
    }

    if (!candidate.is_active) {
      res.status(403).json({
        ok: false,
        error: 'Akun user ini sedang dinonaktifkan oleh Administrator.',
      });
      return;
    }

    // Clear failed attempts on success
    loginAttemptsByKey.delete(attemptKey);

    const nowWib = formatNowWib();

    // Upgrade otomatis password plaintext lama ke hash scrypt saat login sukses
    const upgradedPassword = isScryptHash(candidate.password)
      ? candidate.password
      : hashPasswordScrypt(pwd);

    const updatedUser: AppUserRecord = {
      ...candidate,
      tenant_id: matchedTenantId,
      password: upgradedPassword,
      last_login_at: nowWib,
    };

    const nextState: SmartOltDatabaseState = {
      ...matchedState,
      users: matchedUsers.map((u) => (u.id === candidate!.id ? updatedUser : u)),
    };
    await saveDatabaseState(nextState, matchedTenantId);

    const { rawToken, sessionRow } = createServerSessionForUser(
      updatedUser,
      req,
      { tenantId: matchedTenantId }
    );
    setSessionCookie(req, res, rawToken);

    res.json({
      ok: true,
      authenticated: true,
      token: rawToken,
      sessionId: sessionRow.token_hash.slice(0, 12).toUpperCase(),
      expiresAt: sessionRow.expires_at,
      user: sanitizeUserForClient(updatedUser),
      tenant: matchedTenant
        ? {
            id: matchedTenant.id,
            slug: matchedTenant.slug,
            company_name: matchedTenant.company_name,
            plan_name: matchedTenant.plan_name,
            status: matchedTenant.status,
            expires_at: matchedTenant.expires_at,
            max_olts: matchedTenant.max_olts,
            max_users: matchedTenant.max_users,
          }
        : null,
      impersonator: null,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// GET /api/auth/session — Verify current session token without extending idle timeout
app.get('/api/auth/session', async (req, res) => {
  try {
    const resolved = await resolveActiveSessionUser(req, {
      touchActivity: false,
    });
    if (!resolved) {
      clearSessionCookie(req, res);
      res.status(401).json({
        ok: false,
        authenticated: false,
        error: 'Sesi berakhir otomatis karena tidak ada aktivitas atau token kadaluarsa.',
      });
      return;
    }

    if (resolved.isolated) {
      clearSessionCookie(req, res);
      res.status(403).json({
        ok: false,
        authenticated: false,
        isolated: true,
        tenantName: resolved.tenant?.company_name || 'Workspace Penyewa',
        isolationReason: resolved.isolationReason,
        error: resolved.isolationReason,
      });
      return;
    }

    const now = Date.now();
    res.json({
      ok: true,
      authenticated: true,
      sessionId: resolved.sessionRow.token_hash.slice(0, 12).toUpperCase(),
      expiresAt: resolved.sessionRow.expires_at,
      lastSeenAt: resolved.sessionRow.last_seen_at,
      idleTimeoutMs: SESSION_TTL_MS,
      remainingIdleMs: Math.max(0, resolved.sessionRow.expires_at - now),
      user: sanitizeUserForClient(resolved.user),
      tenant: resolved.tenant
        ? {
            id: resolved.tenant.id,
            slug: resolved.tenant.slug,
            company_name: resolved.tenant.company_name,
            plan_name: resolved.tenant.plan_name,
            status: resolved.tenant.status,
            expires_at: resolved.tenant.expires_at,
            max_olts: resolved.tenant.max_olts,
            max_users: resolved.tenant.max_users,
          }
        : null,
      impersonator: resolved.impersonator || null,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/auth/keepalive — Slide idle session TTL when user shows real UI activity
app.post('/api/auth/keepalive', async (req, res) => {
  try {
    const resolved = await resolveActiveSessionUser(req, {
      touchActivity: true,
    });
    if (!resolved) {
      clearSessionCookie(req, res);
      res.status(401).json({
        ok: false,
        authenticated: false,
        error: 'Sesi berakhir otomatis karena tidak ada aktivitas selama 30 menit.',
      });
      return;
    }

    if (resolved.isolated) {
      clearSessionCookie(req, res);
      res.status(403).json({
        ok: false,
        authenticated: false,
        isolated: true,
        tenantName: resolved.tenant?.company_name || 'Workspace Penyewa',
        isolationReason: resolved.isolationReason,
        error: resolved.isolationReason,
      });
      return;
    }

    const rawToken = extractSessionToken(req);
    if (rawToken) {
      setSessionCookie(req, res, rawToken);
    }

    res.json({
      ok: true,
      authenticated: true,
      sessionId: resolved.sessionRow.token_hash.slice(0, 12).toUpperCase(),
      expiresAt: resolved.sessionRow.expires_at,
      lastSeenAt: resolved.sessionRow.last_seen_at,
      idleTimeoutMs: SESSION_TTL_MS,
      remainingIdleMs: Math.max(0, resolved.sessionRow.expires_at - Date.now()),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/auth/logout — Destroy active server session & clear cookie
app.post('/api/auth/logout', (req, res) => {
  try {
    const rawToken = extractSessionToken(req);
    if (rawToken) {
      const tokenHash = hashSessionToken(rawToken);
      sqliteDb
        .prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`)
        .run(tokenHash);
    }
    clearSessionCookie(req, res);
    res.json({ ok: true, authenticated: false });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/auth/switch-user — Admin/Superadmin session switch strictly within own tenant workspace
app.post('/api/auth/switch-user', async (req, res) => {
  try {
    if (!checkApiRateLimit(req, 'switch-user', 20, 60_000)) {
      res.status(429).json({ ok: false, error: 'Rate limit switch user tercapai.' });
      return;
    }
    const resolved = await resolveActiveSessionUser(req);
    if (!resolved || resolved.isolated || !isAdminRole(resolved.user.role)) {
      res.status(403).json({
        ok: false,
        error: 'Hanya Administrator yang memiliki izin untuk Switch User.',
      });
      return;
    }

    const { targetUserId } = (req.body || {}) as { targetUserId?: number };
    const users = bootstrapAndHashUsers(resolved.state.users, resolved.tenantId);
    const targetUser = users.find(
      (u) => u.id === Number(targetUserId) && u.is_active
    );
    if (!targetUser) {
      res.status(404).json({
        ok: false,
        error: 'Target user tidak ditemukan atau tidak aktif di workspace Anda.',
      });
      return;
    }

    // Revoke previous session token and issue a fresh token for targetUser inside same tenant
    sqliteDb
      .prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`)
      .run(resolved.sessionRow.token_hash);

    const { rawToken, sessionRow } = createServerSessionForUser(
      targetUser,
      req,
      {
        tenantId: resolved.tenantId,
        impersonator: resolved.impersonator || null,
      }
    );
    setSessionCookie(req, res, rawToken);

    res.json({
      ok: true,
      authenticated: true,
      token: rawToken,
      sessionId: sessionRow.token_hash.slice(0, 12).toUpperCase(),
      expiresAt: sessionRow.expires_at,
      user: sanitizeUserForClient(targetUser),
      tenant: resolved.tenant
        ? {
            id: resolved.tenant.id,
            slug: resolved.tenant.slug,
            company_name: resolved.tenant.company_name,
            plan_name: resolved.tenant.plan_name,
            status: resolved.tenant.status,
            expires_at: resolved.tenant.expires_at,
            max_olts: resolved.tenant.max_olts,
            max_users: resolved.tenant.max_users,
          }
        : null,
      impersonator: resolved.impersonator || null,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/auth/change-password — Allow ALL authenticated user levels within their own tenant
app.post('/api/auth/change-password', async (req, res) => {
  try {
    if (!checkApiRateLimit(req, 'change-password', 15, 60_000)) {
      res.status(429).json({
        ok: false,
        error: 'Terlalu banyak percobaan ubah password. Silakan tunggu sebentar.',
      });
      return;
    }

    const resolved = await resolveActiveSessionUser(req, {
      touchActivity: true,
    });
    if (!resolved || resolved.isolated) {
      clearSessionCookie(req, res);
      res.status(resolved?.isolated ? 403 : 401).json({
        ok: false,
        isolated: Boolean(resolved?.isolated),
        tenantName: resolved?.tenant?.company_name,
        isolationReason: resolved?.isolationReason,
        error:
          resolved?.isolationReason ||
          'Sesi Anda telah berakhir. Silakan login kembali.',
      });
      return;
    }

    const {
      targetUserId,
      currentPassword,
      newPassword,
      confirmPassword,
    } = (req.body || {}) as {
      targetUserId?: number;
      currentPassword?: string;
      newPassword?: string;
      confirmPassword?: string;
    };

    const desiredTargetId =
      targetUserId !== undefined && targetUserId !== null
        ? Number(targetUserId)
        : resolved.user.id;

    const isSelfChange = desiredTargetId === resolved.user.id;

    // Non-admin users can ONLY change their own password
    if (!isSelfChange && !isAdminRole(resolved.user.role)) {
      res.status(403).json({
        ok: false,
        error: 'Forbidden: Anda hanya dapat mengubah password akun Anda sendiri.',
      });
      return;
    }

    const cleanNew = String(newPassword || '');
    const cleanConfirm =
      confirmPassword !== undefined ? String(confirmPassword) : cleanNew;

    if (cleanNew.length < 6) {
      res.status(400).json({
        ok: false,
        error: 'Password baru minimal harus terdiri dari 6 karakter.',
      });
      return;
    }

    if (cleanNew !== cleanConfirm) {
      res.status(400).json({
        ok: false,
        error: 'Konfirmasi password baru tidak cocok.',
      });
      return;
    }

    const users = bootstrapAndHashUsers(resolved.state.users, resolved.tenantId);
    const targetUser = users.find((u) => u.id === desiredTargetId);
    if (!targetUser) {
      res.status(404).json({
        ok: false,
        error: 'Akun user tidak ditemukan.',
      });
      return;
    }

    // Verify current password when user is changing their own password (unless Admin explicitly resets another user)
    if (isSelfChange) {
      const cleanCurrent = String(currentPassword || '');
      if (!cleanCurrent) {
        res.status(400).json({
          ok: false,
          error: 'Password saat ini wajib diisi.',
        });
        return;
      }
      if (!timingSafePasswordEqual(cleanCurrent, targetUser.password)) {
        res.status(401).json({
          ok: false,
          error: 'Password saat ini yang Anda masukkan salah.',
        });
        return;
      }
      if (timingSafePasswordEqual(cleanNew, targetUser.password)) {
        res.status(400).json({
          ok: false,
          error: 'Password baru tidak boleh sama dengan password lama.',
        });
        return;
      }
    }

    const hashedNewPassword = hashPasswordScrypt(cleanNew);
    const updatedUser: AppUserRecord = {
      ...targetUser,
      password: hashedNewPassword,
    };

    const nextState: SmartOltDatabaseState = {
      ...resolved.state,
      users: users.map((u) => (u.id === targetUser.id ? updatedUser : u)),
    };
    await saveDatabaseState(nextState, resolved.tenantId);

    res.json({
      ok: true,
      message: isSelfChange
        ? 'Password akun Anda berhasil diperbarui.'
        : `Password untuk user "${targetUser.username}" berhasil diperbarui.`,
      user: sanitizeUserForClient(updatedUser),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

interface AppBrandingRecord {
  brand_name: string;
  brand_logo: string;
  page_title: string;
  updated_at: string;
}

const DEFAULT_APP_BRANDING: AppBrandingRecord = {
  brand_name: 'JETCYBERNET',
  brand_logo: '',
  page_title: '',
  updated_at: '',
};

function sanitizeAppBrandingInput(input: {
  brand_name?: unknown;
  brand_logo?: unknown;
  page_title?: unknown;
}): { ok: true; data: AppBrandingRecord } | { ok: false; error: string } {
  const rawName = typeof input.brand_name === 'string' ? input.brand_name.trim() : '';
  const rawLogo = typeof input.brand_logo === 'string' ? input.brand_logo.trim() : '';
  const rawTitle = typeof input.page_title === 'string' ? input.page_title.trim() : '';

  const brand_name = (rawName || DEFAULT_APP_BRANDING.brand_name).slice(0, 80);
  const page_title = rawTitle.slice(0, 160);

  if (rawLogo) {
    const isDataImage = /^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(rawLogo) || /^data:image\/svg\+xml/i.test(rawLogo);
    const isHttpUrl = /^https?:\/\//i.test(rawLogo) || rawLogo.startsWith('/');
    if (!isDataImage && !isHttpUrl) {
      return {
        ok: false,
        error: 'Format logo tidak valid. Gunakan upload gambar atau URL http(s)://.',
      };
    }
    if (rawLogo.length > 2 * 1024 * 1024) {
      return {
        ok: false,
        error: 'Ukuran gambar logo terlalu besar (maksimal 2MB).',
      };
    }
  }

  return {
    ok: true,
    data: {
      brand_name,
      brand_logo: rawLogo,
      page_title,
      updated_at: new Date().toISOString(),
    },
  };
}

async function loadAppBranding(explicitTenantId?: string): Promise<AppBrandingRecord> {
  const tenantId = getActiveTenantId(explicitTenantId);

  if (tenantId !== ROOT_TENANT_ID) {
    const brandingKey = `TENANT_BRANDING:${tenantId}`;
    try {
      const row = sqliteDb
        .prepare(
          `SELECT json_payload FROM smartolt_relational_store WHERE store_key = ?`
        )
        .get(brandingKey) as { json_payload: string } | undefined;
      if (row?.json_payload) {
        return JSON.parse(row.json_payload) as AppBrandingRecord;
      }
    } catch {
      // fallback to tenant company_name
    }
    const tenant = getTenantByIdSync(tenantId);
    return {
      brand_name: tenant?.company_name || DEFAULT_APP_BRANDING.brand_name,
      brand_logo: '',
      page_title: tenant?.company_name ? `${tenant.company_name} — SmartOLT GPON` : '',
      updated_at: '',
    };
  }

  if (pgPool && pgConnected) {
    try {
      const res = await pgPool.query(
        'SELECT brand_name, brand_logo, page_title, updated_at FROM app_branding WHERE id = 1'
      );
      if (res.rows && res.rows.length > 0) {
        const r = res.rows[0];
        const branding: AppBrandingRecord = {
          brand_name: String(r.brand_name || DEFAULT_APP_BRANDING.brand_name),
          brand_logo: String(r.brand_logo || ''),
          page_title: String(r.page_title || ''),
          updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : '',
        };
        try {
          sqliteDb
            .prepare(
              `INSERT INTO app_branding (id, brand_name, brand_logo, page_title, updated_at)
               VALUES (1, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 brand_name = excluded.brand_name,
                 brand_logo = excluded.brand_logo,
                 page_title = excluded.page_title,
                 updated_at = excluded.updated_at`
            )
            .run(branding.brand_name, branding.brand_logo, branding.page_title, branding.updated_at);
        } catch {
          // Ignore SQLite mirror error
        }
        return branding;
      }
    } catch {
      // Fallback to SQLite below
    }
  }

  try {
    const row = sqliteDb
      .prepare('SELECT brand_name, brand_logo, page_title, updated_at FROM app_branding WHERE id = 1')
      .get() as Partial<AppBrandingRecord> | undefined;
    if (row) {
      return {
        brand_name: String(row.brand_name || DEFAULT_APP_BRANDING.brand_name),
        brand_logo: String(row.brand_logo || ''),
        page_title: String(row.page_title || ''),
        updated_at: String(row.updated_at || ''),
      };
    }
  } catch {
    // Fallback to default
  }

  return { ...DEFAULT_APP_BRANDING };
}

async function saveAppBranding(
  branding: AppBrandingRecord,
  explicitTenantId?: string
): Promise<AppBrandingRecord> {
  const tenantId = getActiveTenantId(explicitTenantId);

  if (tenantId !== ROOT_TENANT_ID) {
    const brandingKey = `TENANT_BRANDING:${tenantId}`;
    const payload = JSON.stringify(branding);
    sqliteDb
      .prepare(
        `INSERT INTO smartolt_relational_store (store_key, json_payload, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(store_key) DO UPDATE SET json_payload = excluded.json_payload, updated_at = excluded.updated_at`
      )
      .run(brandingKey, payload, branding.updated_at);
    if (pgPool && pgConnected) {
      try {
        await pgPool.query(
          `INSERT INTO smartolt_relational_store (store_key, json_payload, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (store_key) DO UPDATE SET json_payload = EXCLUDED.json_payload, updated_at = NOW()`,
          [brandingKey, payload]
        );
      } catch {
        // ignore PG mirror error
      }
    }
    return branding;
  }

  sqliteDb
    .prepare(
      `INSERT INTO app_branding (id, brand_name, brand_logo, page_title, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         brand_name = excluded.brand_name,
         brand_logo = excluded.brand_logo,
         page_title = excluded.page_title,
         updated_at = excluded.updated_at`
    )
    .run(branding.brand_name, branding.brand_logo, branding.page_title, branding.updated_at);

  if (pgPool && pgConnected) {
    try {
      await pgPool.query(
        `INSERT INTO app_branding (id, brand_name, brand_logo, page_title, updated_at)
         VALUES (1, $1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET
           brand_name = EXCLUDED.brand_name,
           brand_logo = EXCLUDED.brand_logo,
           page_title = EXCLUDED.page_title,
           updated_at = EXCLUDED.updated_at`,
        [branding.brand_name, branding.brand_logo, branding.page_title, branding.updated_at]
      );
    } catch (pgErr) {
      console.error('[Branding] Failed saving to PostgreSQL (SQLite updated):', formatPgError(pgErr));
    }
  }

  return branding;
}

// Global API Authentication & Multi-Tenant Context Guard Middleware:
// Every /api/* endpoint below requires a valid cryptographic session token
// AND runs strictly inside the authenticated user's isolated tenant sandbox!
app.use('/api', async (req, res, next) => {
  if (
    req.path === '/auth/login' ||
    req.path === '/auth/session' ||
    req.path === '/auth/logout' ||
    req.path === '/auth/keepalive' ||
    req.path === '/auth/switch-user' ||
    req.path === '/auth/change-password' ||
    (req.path === '/branding' && req.method === 'GET') ||
    (req.path === '/events' && req.method === 'GET')
  ) {
    next();
    return;
  }

  try {
    const isBackgroundPoll =
      String(req.headers['x-background-poll'] || '') === '1';
    const resolved = await resolveActiveSessionUser(req, {
      touchActivity: !isBackgroundPoll,
    });
    if (!resolved) {
      clearSessionCookie(req, res);
      res.status(401).json({
        ok: false,
        authenticated: false,
        error: 'Unauthorized: Sesi login wajib aktif untuk mengakses API.',
      });
      return;
    }

    if (resolved.isolated) {
      clearSessionCookie(req, res);
      res.status(403).json({
        ok: false,
        authenticated: false,
        isolated: true,
        tenantName: resolved.tenant?.company_name || 'Workspace Penyewa',
        isolationReason: resolved.isolationReason,
        error: resolved.isolationReason,
      });
      return;
    }

    (req as AuthedRequest).authUser = resolved.user;
    (req as AuthedRequest).authSession = resolved.sessionRow;
    (req as AuthedRequest).authTenantId = resolved.tenantId;
    (req as AuthedRequest).authTenant = resolved.tenant;
    (req as AuthedRequest).authImpersonator = resolved.impersonator || null;

    tenantContextStorage.run(resolved.tenantId, () => {
      next();
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// GET /api/branding — Tenant-aware live branding (uses session tenant if logged in, otherwise root branding)
app.get('/api/branding', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const resolved = await resolveActiveSessionUser(req, { touchActivity: false });
    const tenantId =
      resolved && !resolved.isolated ? resolved.tenantId : ROOT_TENANT_ID;
    const branding = await loadAppBranding(tenantId);
    res.json({ ok: true, branding });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/branding — Save branding (logo, brand name, browser tab title) live to current tenant
app.post(
  '/api/branding',
  requireRoles('ADMIN', 'OPERATOR', 'TECHNICIAN'),
  async (req, res) => {
    try {
      const sanitized = sanitizeAppBrandingInput(req.body || {});
      if (!sanitized.ok) {
        res.status(400).json({ ok: false, error: sanitized.error });
        return;
      }
      const saved = await saveAppBranding(sanitized.data);
      res.json({ ok: true, branding: saved });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  }
);

// GET /api/preferences — Load user & tenant UI preferences directly from SQLite/PostgreSQL (zero localStorage)
app.get('/api/preferences', async (req, res) => {
  try {
    const authedReq = req as AuthedRequest;
    if (!authedReq.authUser) {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }
    const tenantId = authedReq.authTenantId || ROOT_TENANT_ID;
    const userId = authedReq.authUser.id;
    const prefStoreKey = `PREF:${tenantId}:${userId}`;

    let row = sqliteDb
      .prepare(
        `SELECT sidebar_collapsed, configured_onus_per_page, uncfg_first_seen_json, updated_at
         FROM user_ui_preferences WHERE tenant_id = ? AND user_id = ?`
      )
      .get(tenantId, userId) as
      | {
          sidebar_collapsed: number;
          configured_onus_per_page: number;
          uncfg_first_seen_json: string;
          updated_at: string;
        }
      | undefined;

    if (!row && pgPool && pgConnected) {
      try {
        const pgRes = await pgPool.query(
          `SELECT json_payload FROM smartolt_relational_store WHERE store_key = $1 LIMIT 1`,
          [prefStoreKey]
        );
        if (pgRes.rows.length > 0 && pgRes.rows[0]?.json_payload) {
          const parsed = JSON.parse(String(pgRes.rows[0].json_payload));
          const sidebarCollapsed = parsed.sidebarCollapsed ? 1 : 0;
          const perPage = [50, 100, 1000].includes(Number(parsed.configuredOnusPerPage))
            ? Number(parsed.configuredOnusPerPage)
            : 50;
          const uncfgJson = JSON.stringify(
            parsed.uncfgFirstSeen && typeof parsed.uncfgFirstSeen === 'object'
              ? parsed.uncfgFirstSeen
              : {}
          );
          const nowStr = new Date().toISOString();
          sqliteDb
            .prepare(
              `INSERT INTO user_ui_preferences (
                tenant_id, user_id, sidebar_collapsed, configured_onus_per_page, uncfg_first_seen_json, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(tenant_id, user_id) DO UPDATE SET
                sidebar_collapsed = excluded.sidebar_collapsed,
                configured_onus_per_page = excluded.configured_onus_per_page,
                uncfg_first_seen_json = excluded.uncfg_first_seen_json,
                updated_at = excluded.updated_at`
            )
            .run(tenantId, userId, sidebarCollapsed, perPage, uncfgJson, nowStr);
          row = {
            sidebar_collapsed: sidebarCollapsed,
            configured_onus_per_page: perPage,
            uncfg_first_seen_json: uncfgJson,
            updated_at: nowStr,
          };
        }
      } catch {
        // fallback to defaults
      }
    }

    let uncfgFirstSeen: Record<string, number> = {};
    if (row?.uncfg_first_seen_json) {
      try {
        const parsed = JSON.parse(row.uncfg_first_seen_json);
        if (parsed && typeof parsed === 'object') {
          uncfgFirstSeen = parsed as Record<string, number>;
        }
      } catch {
        uncfgFirstSeen = {};
      }
    }

    const perPageVal = row ? Number(row.configured_onus_per_page) : 50;
    res.json({
      ok: true,
      preferences: {
        sidebarCollapsed: Boolean(row?.sidebar_collapsed),
        configuredOnusPerPage: ([50, 100, 1000].includes(perPageVal)
          ? perPageVal
          : 50) as 50 | 100 | 1000,
        uncfgFirstSeen,
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// PUT /api/preferences — Persist user & tenant UI preferences directly to SQLite + PostgreSQL
app.put('/api/preferences', async (req, res) => {
  try {
    const authedReq = req as AuthedRequest;
    if (!authedReq.authUser) {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }
    const tenantId = authedReq.authTenantId || ROOT_TENANT_ID;
    const userId = authedReq.authUser.id;
    const prefStoreKey = `PREF:${tenantId}:${userId}`;
    const body = (req.body || {}) as {
      sidebarCollapsed?: boolean;
      configuredOnusPerPage?: number;
      uncfgFirstSeen?: Record<string, number>;
    };

    const existing = sqliteDb
      .prepare(
        `SELECT sidebar_collapsed, configured_onus_per_page, uncfg_first_seen_json
         FROM user_ui_preferences WHERE tenant_id = ? AND user_id = ?`
      )
      .get(tenantId, userId) as
      | {
          sidebar_collapsed: number;
          configured_onus_per_page: number;
          uncfg_first_seen_json: string;
        }
      | undefined;

    const sidebarCollapsed =
      typeof body.sidebarCollapsed === 'boolean'
        ? body.sidebarCollapsed
          ? 1
          : 0
        : existing
        ? existing.sidebar_collapsed
        : 0;

    const rawPerPage =
      body.configuredOnusPerPage !== undefined
        ? Number(body.configuredOnusPerPage)
        : existing
        ? Number(existing.configured_onus_per_page)
        : 50;
    const configuredOnusPerPage = [50, 100, 1000].includes(rawPerPage)
      ? rawPerPage
      : 50;

    let mergedUncfg: Record<string, number> = {};
    if (existing?.uncfg_first_seen_json) {
      try {
        const parsed = JSON.parse(existing.uncfg_first_seen_json);
        if (parsed && typeof parsed === 'object') {
          mergedUncfg = { ...parsed };
        }
      } catch {
        // ignore
      }
    }
    if (body.uncfgFirstSeen && typeof body.uncfgFirstSeen === 'object') {
      for (const [k, v] of Object.entries(body.uncfgFirstSeen)) {
        const ts = Number(v);
        if (k && Number.isFinite(ts) && ts > 0) {
          if (!mergedUncfg[k] || ts < mergedUncfg[k]) {
            mergedUncfg[k] = ts;
          }
        }
      }
      // Keep max 2000 most recent entries to avoid unbounded growth
      const entries = Object.entries(mergedUncfg);
      if (entries.length > 2000) {
        entries.sort((a, b) => b[1] - a[1]);
        mergedUncfg = Object.fromEntries(entries.slice(0, 2000));
      }
    }

    const nowStr = new Date().toISOString();
    const uncfgJson = JSON.stringify(mergedUncfg);

    sqliteDb
      .prepare(
        `INSERT INTO user_ui_preferences (
          tenant_id, user_id, sidebar_collapsed, configured_onus_per_page, uncfg_first_seen_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id, user_id) DO UPDATE SET
          sidebar_collapsed = excluded.sidebar_collapsed,
          configured_onus_per_page = excluded.configured_onus_per_page,
          uncfg_first_seen_json = excluded.uncfg_first_seen_json,
          updated_at = excluded.updated_at`
      )
      .run(
        tenantId,
        userId,
        sidebarCollapsed,
        configuredOnusPerPage,
        uncfgJson,
        nowStr
      );

    const payload = {
      sidebarCollapsed: Boolean(sidebarCollapsed),
      configuredOnusPerPage: configuredOnusPerPage as 50 | 100 | 1000,
      uncfgFirstSeen: mergedUncfg,
    };

    if (pgPool && pgConnected) {
      try {
        await pgPool.query(
          `INSERT INTO smartolt_relational_store (store_key, json_payload, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (store_key) DO UPDATE
           SET json_payload = EXCLUDED.json_payload, updated_at = NOW()`,
          [prefStoreKey, JSON.stringify(payload)]
        );
      } catch (pgErr) {
        console.warn('[Preferences] PG sync warning:', formatPgError(pgErr));
      }
    }

    res.json({ ok: true, preferences: payload });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// GET /api/state — Load live isolated database state + PostgreSQL connection status
// Supports ?sinceVersion=<n> delta check so idle polling skips transferring 10,000+ ONUs
app.get('/api/state', async (req, res) => {
  try {
    const authedReq = req as AuthedRequest;
    const authUser = authedReq.authUser;
    const authTenant = authedReq.authTenant;
    const tenantId = authedReq.authTenantId || ROOT_TENANT_ID;
    const currentVersion = getTenantStateVersion(tenantId);
    const sinceVersion = Number(req.query.sinceVersion || 0);
    if (sinceVersion > 0 && sinceVersion === currentVersion && memoryStatesByTenant.has(tenantId)) {
      res.json({
        ok: true,
        unchanged: true,
        stateVersion: currentVersion,
      });
      return;
    }

    const state = await loadDatabaseState();
    // Auto-repair any ONU whose pppoe_username or pppoe_password was polluted by OLT Telnet login banner
    let repaired = false;
    for (let i = 0; i < state.onus.length; i++) {
      const u = state.onus[i];
      const badUser =
        u.pppoe_username &&
        (u.pppoe_username.trim().toLowerCase() === 'zte' ||
          u.pppoe_username.includes('%'));
      const badPass =
        u.pppoe_password &&
        (u.pppoe_password.includes('%') ||
          u.pppoe_password.toLowerCase().includes('not strong'));
      if (badUser || badPass) {
        if (!repaired) {
          state.onus = [...state.onus];
          repaired = true;
        }
        state.onus[i] = {
          ...u,
          pppoe_username: badUser
            ? (u.customer_name || u.serial_number).toLowerCase()
            : u.pppoe_username,
          pppoe_password: badPass ? 'jetcyber' : u.pppoe_password,
        };
      }
    }
    if (repaired) {
      await saveDatabaseState(state);
    }

    const sanitized = sanitizeStateForClient(state, authUser?.role);
    const finalUsers = isAdminRole(authUser?.role)
      ? sanitized.users
      : (state.users || [])
          .filter((u) => u.id === authUser?.id)
          .map(sanitizeUserForClient);

    res.json({
      stateVersion: getTenantStateVersion(tenantId),
      state: {
        ...sanitized,
        users: finalUsers,
      },
      tenant: authTenant
        ? {
            id: authTenant.id,
            slug: authTenant.slug,
            company_name: authTenant.company_name,
            plan_name: authTenant.plan_name,
            status: authTenant.status,
            expires_at: authTenant.expires_at,
            max_olts: authTenant.max_olts,
            max_users: authTenant.max_users,
          }
        : null,
      meta: {
        dbEngine: activeDbEngine,
        pgConnected,
        pgConfig: isSuperadminRole(authUser?.role)
          ? {
              host: currentPgConfig.host,
              port: currentPgConfig.port,
              user: currentPgConfig.user,
              database: currentPgConfig.database,
            }
          : undefined,
        pgLastError: isSuperadminRole(authUser?.role) ? pgLastError : null,
        dockerPort: Number(process.env.PORT) || 3006,
      },
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// POST /api/db/config — Superadmin-only test & update PostgreSQL connection
app.post('/api/db/config', requireRoles('SUPERADMIN'), async (req, res) => {
  try {
    if (!checkApiRateLimit(req, 'db-config', 10, 60_000)) {
      res.status(429).json({ ok: false, error: 'Terlalu banyak permintaan konfigurasi DB. Tunggu 1 menit.' });
      return;
    }
    const { host, port, user, password, database } = req.body || {};
    const targetHost = String(host || currentPgConfig.host || 'localhost').trim();
    const targetPort = Number(port || currentPgConfig.port || 5436);
    if (isBlockedSsrfHost(targetHost, { allowLoopback: true }) || !isValidTcpPort(targetPort)) {
      res.status(400).json({ ok: false, error: 'Host atau port PostgreSQL tidak valid.' });
      return;
    }

    const targetDbName = String(database || currentPgConfig.database || 'smartolt_db').trim();
    if (!isValidPgIdentifier(targetDbName)) {
      res.status(400).json({ ok: false, error: 'Nama database PostgreSQL tidak valid.' });
      return;
    }

    const nextCfg: PgConnectionConfig = {
      host: targetHost,
      port: targetPort,
      user: String(user || currentPgConfig.user || 'likhin').trim(),
      password:
        password && password !== MASKED_SECRET
          ? String(password)
          : currentPgConfig.password,
      database: targetDbName,
    };

    const result = await initPostgresConnection(nextCfg);
    const state = await loadDatabaseState();
    if (result.connected) {
      await saveDatabaseState(state);
    }

    res.json({
      ok: result.connected,
      error: result.error || null,
      meta: {
        dbEngine: activeDbEngine,
        pgConnected,
        pgConfig: {
          host: currentPgConfig.host,
          port: currentPgConfig.port,
          user: currentPgConfig.user,
          database: currentPgConfig.database,
        },
        pgLastError,
        dockerPort: Number(process.env.PORT) || 3006,
      },
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// POST /api/state/sync — Persist updated isolated tenant state to PostgreSQL (and SQLite cache)
// Includes RBAC, tenant quota enforcement, global username uniqueness, secret preservation & scrypt hashing
app.post(
  '/api/state/sync',
  requireRoles('ADMIN', 'OPERATOR', 'TECHNICIAN'),
  async (req, res) => {
    try {
      const authedReq = req as AuthedRequest;
      const authUser = authedReq.authUser;
      const tenantId = authedReq.authTenantId || ROOT_TENANT_ID;
      const authTenant = authedReq.authTenant;
      const nextState = req.body.state as SmartOltDatabaseState;
      const allowShrink = Boolean(req.body.allowShrink);
      if (!nextState || !Array.isArray(nextState.olts)) {
        res.status(400).json({ error: 'Invalid database state payload' });
        return;
      }

      // Enforce Tenant OLT Quota if configured by Superadmin
      if (
        authTenant &&
        authTenant.max_olts > 0 &&
        nextState.olts.length > authTenant.max_olts
      ) {
        res.status(403).json({
          ok: false,
          error: `Batas kuota OLT untuk paket Anda (${authTenant.max_olts} OLT) telah tercapai. Hubungi Superadmin untuk upgrade kuota.`,
        });
        return;
      }

      const currentDbState = await loadDatabaseState(tenantId);
      const existingUsers = bootstrapAndHashUsers(currentDbState.users, tenantId);

      // Security enforcement: Only ADMIN / SUPERADMIN can modify user accounts, OLT credentials, or TR-069 ACS secrets
      if (!isAdminRole(authUser?.role)) {
        nextState.users = existingUsers;
        nextState.olts = (nextState.olts || []).map((o) => {
          const prevOlt = currentDbState.olts.find((eo) => eo.id === o.id);
          if (!prevOlt) return o;
          return {
            ...o,
            olt_password:
              !o.olt_password || o.olt_password === MASKED_SECRET
                ? prevOlt.olt_password
                : o.olt_password,
            enable_password:
              !o.enable_password || o.enable_password === MASKED_SECRET
                ? prevOlt.enable_password
                : o.enable_password,
            snmp_read_community:
              !o.snmp_read_community || o.snmp_read_community === MASKED_SECRET
                ? prevOlt.snmp_read_community
                : o.snmp_read_community,
            snmp_write_community:
              !o.snmp_write_community || o.snmp_write_community === MASKED_SECRET
                ? prevOlt.snmp_write_community
                : o.snmp_write_community,
          };
        });
        nextState.tr069_profiles = currentDbState.tr069_profiles;
      } else if (Array.isArray(nextState.users) && nextState.users.length > 0) {
        // Enforce Tenant User Quota if configured by Superadmin
        if (
          authTenant &&
          authTenant.max_users > 0 &&
          nextState.users.length > authTenant.max_users
        ) {
          res.status(403).json({
            ok: false,
            error: `Batas kuota User untuk paket Anda (${authTenant.max_users} user) telah tercapai. Hubungi Superadmin untuk upgrade kuota.`,
          });
          return;
        }

        // Prevent duplicate usernames across different tenants so single login page never collides
        const seenInTenant = new Set<string>();
        for (const u of nextState.users) {
          const cleanUname = String(u.username || '').trim().toLowerCase();
          if (!cleanUname) {
            res.status(400).json({ ok: false, error: 'Username tidak boleh kosong.' });
            return;
          }
          if (seenInTenant.has(cleanUname)) {
            res.status(400).json({
              ok: false,
              error: `Username "${cleanUname}" duplikat di dalam workspace ini.`,
            });
            return;
          }
          seenInTenant.add(cleanUname);
          const prevSame = existingUsers.find((eu) => eu.id === u.id);
          if (!prevSame || prevSame.username.toLowerCase() !== cleanUname) {
            const conflict = await findUsernameConflictAcrossTenants(cleanUname, tenantId);
            if (conflict) {
              res.status(409).json({
                ok: false,
                error: `Username "${cleanUname}" sudah digunakan oleh akun lain. Gunakan username unik lainnya.`,
              });
              return;
            }
          }
        }

        const currentTokenHash = authedReq.authSession?.token_hash || null;
        const isMaskedOrBlankPwd = (val?: string | null): boolean => {
          const s = String(val || '').trim();
          return !s || s === MASKED_SECRET || /^[•*●]+$/.test(s);
        };

        nextState.users = nextState.users.map((u) => {
          const prev = existingUsers.find((eu) => eu.id === u.id);
          const cleanUsername = String(u.username || prev?.username || '').trim();
          const safeActive = prev && prev.id === authUser?.id ? true : Boolean(u.is_active);
          // Prevent non-root tenants or non-SUPERADMIN accounts from ever assigning SUPERADMIN role
          const safeRole: AppUserRecord['role'] =
            tenantId !== ROOT_TENANT_ID && u.role === 'SUPERADMIN'
              ? 'ADMIN'
              : !isSuperadminRole(authUser?.role) && u.role === 'SUPERADMIN'
              ? prev?.role === 'SUPERADMIN'
                ? 'SUPERADMIN'
                : 'ADMIN'
              : tenantId === ROOT_TENANT_ID &&
                prev?.role === 'SUPERADMIN' &&
                !isSuperadminRole(authUser?.role)
              ? 'SUPERADMIN'
              : u.role;

          // Keep active session username/role synchronized when an existing user is renamed or updated
          if (
            prev &&
            (prev.username.toLowerCase() !== cleanUsername.toLowerCase() ||
              prev.role !== safeRole)
          ) {
            sqliteDb
              .prepare(
                `UPDATE auth_sessions SET username = ?, role = ? WHERE tenant_id = ? AND user_id = ?`
              )
              .run(cleanUsername, safeRole, tenantId, prev.id);
          }

          if (
            prev &&
            (isMaskedOrBlankPwd(u.password) ||
              (!isScryptHash(u.password) && timingSafePasswordEqual(u.password, prev.password)))
          ) {
            return {
              ...u,
              username: cleanUsername,
              tenant_id: tenantId,
              role: safeRole,
              is_active: safeActive,
              password: prev.password,
            };
          }
          const finalPwd = isScryptHash(u.password)
            ? u.password
            : hashPasswordScrypt(u.password || crypto.randomBytes(12).toString('hex'));
          // Cabut sesi aktif user di tenant ini jika password benar-benar diubah oleh Admin
          // (untuk edit akun sendiri, pertahankan sesi yang sedang aktif saat ini)
          if (prev && prev.password !== finalPwd) {
            if (prev.id === authUser?.id && currentTokenHash) {
              sqliteDb
                .prepare(
                  `DELETE FROM auth_sessions WHERE tenant_id = ? AND user_id = ? AND token_hash != ?`
                )
                .run(tenantId, prev.id, currentTokenHash);
            } else {
              sqliteDb
                .prepare(`DELETE FROM auth_sessions WHERE tenant_id = ? AND user_id = ?`)
                .run(tenantId, prev.id);
            }
          }
          return {
            ...u,
            username: cleanUsername,
            tenant_id: tenantId,
            role: safeRole,
            is_active: safeActive,
            password: finalPwd,
          };
        });

        // Immediately revoke active sessions for any user in THIS tenant that was deleted or deactivated
        const activeUserIds = new Set(
          nextState.users.filter((u) => u.is_active).map((u) => u.id)
        );
        for (const prevUser of existingUsers) {
          if (!activeUserIds.has(prevUser.id)) {
            sqliteDb
              .prepare(`DELETE FROM auth_sessions WHERE tenant_id = ? AND user_id = ?`)
              .run(tenantId, prevUser.id);
          }
        }
      } else {
        nextState.users = existingUsers;
      }

      // Always preserve the server's real-time OLT ONLINE/OFFLINE status across client state syncs
      if (Array.isArray(nextState.olts) && Array.isArray(currentDbState.olts)) {
        nextState.olts = nextState.olts.map((o) => {
          const prevOlt = currentDbState.olts.find((eo) => eo.id === o.id);
          if (!prevOlt) return o;
          return {
            ...o,
            status: prevOlt.status || o.status,
          };
        });
        const offlineIds = new Set(
          nextState.olts.filter((o) => o.status === 'OFFLINE').map((o) => o.id)
        );
        if (offlineIds.size > 0 && Array.isArray(nextState.onus)) {
          nextState.onus = nextState.onus.map((u) =>
            u.is_authorized && offlineIds.has(u.olt_id)
              ? {
                  ...u,
                  phase_state: 'OffLine' as const,
                  onu_rx_dbm: null,
                  olt_rx_dbm: null,
                  last_offline_reason: 'OLT Offline',
                }
              : u
          );
        }
      }

      // Protect OLTs, Zones, Sectors, ODPs, and ONUs from accidental overwrite by a stale frontend state
      const isExplicitUserMutation = Boolean(req.body.userMutation);
      if (!allowShrink && !isExplicitUserMutation) {
        if (nextState.olts.length === 0 && currentDbState.olts.length > 0) {
          nextState.olts = currentDbState.olts;
          nextState.olt_cards = mergeCollectionById(
            nextState.olt_cards,
            currentDbState.olt_cards
          );
          nextState.pon_ports = mergeCollectionById(
            nextState.pon_ports,
            currentDbState.pon_ports
          );
          nextState.uplink_ports = dedupeUplinkPorts(
            mergeCollectionById(
              nextState.uplink_ports,
              currentDbState.uplink_ports
            )
          );
          nextState.vlans = mergeCollectionById(nextState.vlans, currentDbState.vlans);
          nextState.tr069_profiles = mergeCollectionById(
            nextState.tr069_profiles,
            currentDbState.tr069_profiles
          );
        }
        nextState.zones = mergeCollectionById(nextState.zones, currentDbState.zones);
        nextState.sectors = mergeCollectionById(
          nextState.sectors,
          currentDbState.sectors
        );
        nextState.odbs = mergeCollectionById(nextState.odbs, currentDbState.odbs);
        nextState.auto_provisioning_tasks = mergeCollectionById(
          nextState.auto_provisioning_tasks,
          currentDbState.auto_provisioning_tasks
        );
        nextState.auto_provisioning_history = mergeCollectionById(
          nextState.auto_provisioning_history,
          currentDbState.auto_provisioning_history
        );
        nextState.task_audit_logs = mergeCollectionById(
          nextState.task_audit_logs,
          currentDbState.task_audit_logs
        );
      }

      if (!allowShrink) {
        const activeOltIds = new Set(nextState.olts.map((o) => o.id));
        const clientOnus = Array.isArray(nextState.onus) ? nextState.onus : [];

        // Upgrade any placeholder `ONU-` SN/Name in clientOnus if currentDbState already has the real SN/Name
        const dbOnuByCoord = new Map<string, OnuRecord>();
        for (const dbOnu of currentDbState.onus) {
          if (dbOnu.onu_index !== null) {
            dbOnuByCoord.set(
              `${dbOnu.olt_id}:${dbOnu.board}:${dbOnu.port}:${dbOnu.onu_index}`,
              dbOnu
            );
          }
        }

        const upgradedClientOnus = clientOnus.map((co) => {
          if (co.onu_index === null) return co;
          const dbMatch = dbOnuByCoord.get(
            `${co.olt_id}:${co.board}:${co.port}:${co.onu_index}`
          );
          if (!dbMatch) return co;
          return {
            ...co,
            serial_number:
              co.serial_number.startsWith('ONU-') &&
              !dbMatch.serial_number.startsWith('ONU-')
                ? dbMatch.serial_number
                : co.serial_number,
            customer_name:
              (!co.customer_name || co.customer_name.startsWith('ONU-')) &&
              dbMatch.customer_name &&
              !dbMatch.customer_name.startsWith('ONU-')
                ? dbMatch.customer_name
                : co.customer_name,
            zone_id: isExplicitUserMutation
              ? co.zone_id
              : co.zone_id ?? dbMatch.zone_id ?? null,
            sector_id: isExplicitUserMutation
              ? co.sector_id
              : co.sector_id ?? dbMatch.sector_id ?? null,
            odb_id: isExplicitUserMutation
              ? co.odb_id
              : co.odb_id ?? dbMatch.odb_id ?? null,
            odb_port: isExplicitUserMutation
              ? co.odb_port
              : co.odb_port ?? dbMatch.odb_port ?? null,
          };
        });

        const clientIds = new Set(upgradedClientOnus.map((u) => u.id));
        const clientCoords = new Set(
          upgradedClientOnus
            .filter((u) => u.onu_index !== null)
            .map((u) => `${u.olt_id}:${u.board}:${u.port}:${u.onu_index}`)
        );
        const clientSns = new Set(
          upgradedClientOnus.map((u) => u.serial_number.toUpperCase())
        );

        for (const dbOnu of currentDbState.onus) {
          if (!activeOltIds.has(dbOnu.olt_id)) continue;
          const coordKey =
            dbOnu.onu_index !== null
              ? `${dbOnu.olt_id}:${dbOnu.board}:${dbOnu.port}:${dbOnu.onu_index}`
              : null;
          const snKey = dbOnu.serial_number.toUpperCase();
          if (
            !clientIds.has(dbOnu.id) &&
            (!coordKey || !clientCoords.has(coordKey)) &&
            !clientSns.has(snKey)
          ) {
            upgradedClientOnus.push(dbOnu);
            clientIds.add(dbOnu.id);
            if (coordKey) clientCoords.add(coordKey);
            clientSns.add(snKey);
          }
        }
        nextState.onus = upgradedClientOnus;
      }

      await saveDatabaseState(nextState, tenantId);
      const clientOnuCount = Array.isArray(req.body.state?.onus)
        ? req.body.state.onus.length
        : 0;
      const clientOltCount = Array.isArray(req.body.state?.olts)
        ? req.body.state.olts.length
        : 0;
      const shouldEchoState =
        !isExplicitUserMutation &&
        (nextState.onus.length > clientOnuCount ||
          nextState.olts.length > clientOltCount);

      res.json({
        ok: true,
        stateVersion: getTenantStateVersion(tenantId),
        dbEngine: activeDbEngine,
        pgConnected,
        ...(isAdminRole(authUser?.role)
          ? { users: nextState.users.map(sanitizeUserForClient) }
          : {}),
        ...(shouldEchoState
          ? { state: sanitizeStateForClient(nextState, authUser?.role) }
          : {}),
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  }
);

// POST /api/database/reset — Admin-only wipe current tenant tables to 100% clean state (keeps active admin users!)
app.post('/api/database/reset', requireRoles('ADMIN'), async (req, res) => {
  try {
    if (!checkApiRateLimit(req, 'db-reset', 5, 60_000)) {
      res.status(429).json({ ok: false, error: 'Rate limit exceeded for database reset.' });
      return;
    }
    const authedReq = req as AuthedRequest;
    const tenantId = authedReq.authTenantId || ROOT_TENANT_ID;
    const currentState = await loadDatabaseState(tenantId);
    const preservedUsers =
      tenantId === ROOT_TENANT_ID
        ? bootstrapAndHashUsers(currentState.users || INITIAL_DB_STATE.users, tenantId)
        : bootstrapAndHashUsers(currentState.users, tenantId);
    const cleanBoot: SmartOltDatabaseState = {
      ...INITIAL_DB_STATE,
      users: preservedUsers,
    };
    await saveDatabaseState(cleanBoot, tenantId);
    res.json({ ok: true, state: sanitizeStateForClient(cleanBoot, authedReq.authUser?.role) });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ============================================================================
// SUPERADMIN SAAS TENANT MANAGEMENT & INSTANT ISOLATION API (/api/superadmin/*)
// ============================================================================

async function buildTenantWithLiveStats(t: TenantRecord): Promise<TenantWithStats> {
  const state = await loadDatabaseState(t.id);
  const users = bootstrapAndHashUsers(state.users, t.id);
  const activeSessionsRow = sqliteDb
    .prepare(
      `SELECT COUNT(*) AS cnt FROM auth_sessions WHERE tenant_id = ? AND expires_at > ? AND impersonator_json IS NULL`
    )
    .get(t.id, Date.now()) as { cnt: number };

  let latestLogin: string | null = null;
  for (const u of users) {
    if (u.last_login_at && (!latestLogin || u.last_login_at > latestLogin)) {
      latestLogin = u.last_login_at;
    }
  }

  return {
    ...t,
    stats: {
      olts_count: (state.olts || []).length,
      onus_count: (state.onus || []).filter((u) => u.is_authorized).length,
      online_onus_count: (state.onus || []).filter(
        (u) => u.is_authorized && u.phase_state === 'working'
      ).length,
      users_count: users.length,
      zones_count: (state.zones || []).length,
      active_sessions_count: Number(activeSessionsRow?.cnt || 0),
      last_login_at: latestLogin,
      is_expired: isTenantExpired(t),
    },
  };
}

// GET /api/superadmin/tenants — List all rented tenant accounts with live usage stats
app.get('/api/superadmin/tenants', requireRoles('SUPERADMIN'), async (_req, res) => {
  try {
    const rawTenants = listAllTenantsSync();
    const tenants = await Promise.all(rawTenants.map(buildTenantWithLiveStats));
    res.json({ ok: true, tenants });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/superadmin/tenants — Create a new completely isolated Tenant Workspace + Tenant Admin
app.post('/api/superadmin/tenants', requireRoles('SUPERADMIN'), async (req, res) => {
  try {
    const body = (req.body || {}) as {
      company_name?: string;
      owner_name?: string;
      slug?: string;
      admin_username?: string;
      admin_email?: string;
      admin_password?: string;
      phone?: string;
      plan_name?: string;
      monthly_price?: number;
      expires_at?: string | null;
      max_olts?: number;
      max_users?: number;
      notes?: string;
    };

    const companyName = String(body.company_name || '').trim();
    const adminUsername = String(body.admin_username || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '');
    const adminPassword = String(body.admin_password || '').trim();

    if (!companyName) {
      res.status(400).json({ ok: false, error: 'Nama ISP / Perusahaan penyewa wajib diisi.' });
      return;
    }
    if (!adminUsername || adminUsername.length < 3) {
      res.status(400).json({
        ok: false,
        error: 'Username Admin penyewa minimal 3 karakter (huruf, angka, titik, underscore, strip).',
      });
      return;
    }
    if (!adminPassword || adminPassword.length < 6) {
      res.status(400).json({
        ok: false,
        error: 'Password awal Admin penyewa minimal 6 karakter.',
      });
      return;
    }

    const usernameConflict = await findUsernameConflictAcrossTenants(adminUsername);
    if (usernameConflict) {
      res.status(409).json({
        ok: false,
        error: `Username "${adminUsername}" sudah digunakan (${usernameConflict.tenantName}). Gunakan username lain.`,
      });
      return;
    }

    const baseSlug = String(body.slug || companyName)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || `isp-${Date.now().toString(36)}`;

    const existingTenants = listAllTenantsSync();
    let finalSlug = baseSlug;
    let suffix = 2;
    while (existingTenants.some((t) => t.slug === finalSlug)) {
      finalSlug = `${baseSlug}-${suffix++}`;
    }

    const tenantId = `tenant_${crypto.randomBytes(6).toString('hex')}`;
    const nowWib = formatNowWib();
    const adminEmail =
      String(body.admin_email || '').trim() || `${adminUsername}@${finalSlug}.id`;

    const newTenant = upsertTenantSync({
      id: tenantId,
      slug: finalSlug,
      company_name: companyName,
      owner_name: String(body.owner_name || companyName).trim(),
      admin_username: adminUsername,
      admin_email: adminEmail,
      phone: String(body.phone || '').trim(),
      plan_name: String(body.plan_name || 'Standard ISP').trim(),
      monthly_price: Math.max(0, Number(body.monthly_price || 0)),
      status: 'ACTIVE',
      isolation_reason: '',
      isolated_at: null,
      expires_at: body.expires_at ? String(body.expires_at).trim() : null,
      max_olts: Math.max(0, Number(body.max_olts || 0)),
      max_users: Math.max(0, Number(body.max_users || 0)),
      notes: String(body.notes || '').trim(),
      created_at: nowWib,
      updated_at: nowWib,
    });

    // Provision 100% isolated empty workspace with initial Tenant ADMIN user
    const initialAdminUser: AppUserRecord = {
      id: 1,
      tenant_id: tenantId,
      username: adminUsername,
      full_name: String(body.owner_name || `Admin ${companyName}`).trim(),
      email: adminEmail,
      password: hashPasswordScrypt(adminPassword),
      role: 'ADMIN',
      is_active: true,
      access_all_olts: true,
      allowed_olt_ids: [],
      access_all_zones: true,
      allowed_zone_ids: [],
      access_all_rks: true,
      allowed_sector_ids: [],
      allowed_odb_ids: [],
      last_login_at: null,
      created_at: nowWib,
    };

    const isolatedState = createFreshTenantInitialState(tenantId, initialAdminUser);
    await saveDatabaseState(isolatedState, tenantId);

    // Set initial tenant branding to company name
    await saveAppBranding(
      {
        brand_name: companyName.slice(0, 80),
        brand_logo: '',
        page_title: `${companyName} — SmartOLT GPON`,
        updated_at: new Date().toISOString(),
      },
      tenantId
    );

    const tenantWithStats = await buildTenantWithLiveStats(newTenant);
    res.json({
      ok: true,
      tenant: tenantWithStats,
      message: `Akun penyewa "${companyName}" berhasil dibuat dengan database terisolasi (Username: ${adminUsername}).`,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// PUT /api/superadmin/tenants/:id — Update tenant metadata, billing, expiry, quotas
app.put('/api/superadmin/tenants/:id', requireRoles('SUPERADMIN'), async (req, res) => {
  try {
    const tenantId = String(req.params.id || '').trim();
    const existing = getTenantByIdSync(tenantId);
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Akun penyewa tidak ditemukan.' });
      return;
    }

    const body = (req.body || {}) as Partial<TenantRecord>;
    const updated = upsertTenantSync({
      ...existing,
      company_name: body.company_name ? String(body.company_name).trim() : existing.company_name,
      owner_name: body.owner_name !== undefined ? String(body.owner_name).trim() : existing.owner_name,
      admin_email: body.admin_email !== undefined ? String(body.admin_email).trim() : existing.admin_email,
      phone: body.phone !== undefined ? String(body.phone).trim() : existing.phone,
      plan_name: body.plan_name !== undefined ? String(body.plan_name).trim() : existing.plan_name,
      monthly_price:
        body.monthly_price !== undefined
          ? Math.max(0, Number(body.monthly_price || 0))
          : existing.monthly_price,
      expires_at:
        body.expires_at !== undefined
          ? body.expires_at
            ? String(body.expires_at).trim()
            : null
          : existing.expires_at,
      max_olts:
        body.max_olts !== undefined
          ? Math.max(0, Number(body.max_olts || 0))
          : existing.max_olts,
      max_users:
        body.max_users !== undefined
          ? Math.max(0, Number(body.max_users || 0))
          : existing.max_users,
      notes: body.notes !== undefined ? String(body.notes).trim() : existing.notes,
      isolation_reason:
        body.isolation_reason !== undefined
          ? String(body.isolation_reason).trim()
          : existing.isolation_reason,
      updated_at: formatNowWib(),
    });

    const tenantWithStats = await buildTenantWithLiveStats(updated);
    res.json({ ok: true, tenant: tenantWithStats });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/superadmin/tenants/:id/isolate — INSTANTLY isolate tenant & kick all active sessions!
app.post('/api/superadmin/tenants/:id/isolate', requireRoles('SUPERADMIN'), async (req, res) => {
  try {
    const tenantId = String(req.params.id || '').trim();
    const existing = getTenantByIdSync(tenantId);
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Akun penyewa tidak ditemukan.' });
      return;
    }

    const { reason } = (req.body || {}) as { reason?: string };
    const cleanReason =
      String(reason || '').trim() ||
      'Layanan akun Anda sedang diisolir sementara oleh Superadmin (belum melunasi tagihan sewa). Silakan hubungi Admin untuk aktivasi kembali.';
    const nowWib = formatNowWib();

    const updated = upsertTenantSync({
      ...existing,
      status: 'ISOLATED',
      isolation_reason: cleanReason,
      isolated_at: nowWib,
      updated_at: nowWib,
    });

    // Immediately terminate ALL active login sessions for this tenant & its sub-users!
    const kickedCount = revokeAllSessionsForTenant(tenantId);
    const tenantWithStats = await buildTenantWithLiveStats(updated);

    res.json({
      ok: true,
      tenant: tenantWithStats,
      revokedSessions: kickedCount,
      message: `Akun "${updated.company_name}" berhasil DIISOLIR. ${kickedCount} sesi aktif langsung diputus!`,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/superadmin/tenants/:id/activate — Un-isolate / reactivate tenant immediately
app.post('/api/superadmin/tenants/:id/activate', requireRoles('SUPERADMIN'), async (req, res) => {
  try {
    const tenantId = String(req.params.id || '').trim();
    const existing = getTenantByIdSync(tenantId);
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Akun penyewa tidak ditemukan.' });
      return;
    }

    const { new_expires_at } = (req.body || {}) as { new_expires_at?: string | null };
    const nowWib = formatNowWib();

    const updated = upsertTenantSync({
      ...existing,
      status: 'ACTIVE',
      isolation_reason: '',
      isolated_at: null,
      expires_at:
        new_expires_at !== undefined
          ? new_expires_at
            ? String(new_expires_at).trim()
            : null
          : existing.expires_at,
      updated_at: nowWib,
    });

    const tenantWithStats = await buildTenantWithLiveStats(updated);
    res.json({
      ok: true,
      tenant: tenantWithStats,
      message: `Isolir dicabut! Akun "${updated.company_name}" kini AKTIF kembali.`,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/superadmin/tenants/:id/reset-password — Reset Tenant Admin password & revoke sessions
app.post(
  '/api/superadmin/tenants/:id/reset-password',
  requireRoles('SUPERADMIN'),
  async (req, res) => {
    try {
      const tenantId = String(req.params.id || '').trim();
      const existing = getTenantByIdSync(tenantId);
      if (!existing) {
        res.status(404).json({ ok: false, error: 'Akun penyewa tidak ditemukan.' });
        return;
      }

      const { newPassword } = (req.body || {}) as { newPassword?: string };
      const cleanPwd = String(newPassword || '');
      if (cleanPwd.length < 6) {
        res.status(400).json({ ok: false, error: 'Password baru minimal 6 karakter.' });
        return;
      }

      const tState = await loadDatabaseState(tenantId);
      const tUsers = bootstrapAndHashUsers(tState.users, tenantId);
      const adminUser =
        tUsers.find(
          (u) => u.username.toLowerCase() === existing.admin_username.toLowerCase()
        ) || tUsers.find((u) => u.role === 'ADMIN') || tUsers[0];

      if (!adminUser) {
        res.status(404).json({ ok: false, error: 'User Admin penyewa tidak ditemukan.' });
        return;
      }

      const hashed = hashPasswordScrypt(cleanPwd);
      const nextState: SmartOltDatabaseState = {
        ...tState,
        users: tUsers.map((u) =>
          u.id === adminUser.id ? { ...u, password: hashed, is_active: true } : u
        ),
      };
      await saveDatabaseState(nextState, tenantId);
      revokeAllSessionsForTenant(tenantId);

      res.json({
        ok: true,
        message: `Password Admin "${adminUser.username}" (${existing.company_name}) berhasil direset.`,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  }
);

// POST /api/superadmin/tenants/:id/impersonate — Superadmin enters tenant workspace for inspection/support
app.post(
  '/api/superadmin/tenants/:id/impersonate',
  requireRoles('SUPERADMIN'),
  async (req, res) => {
    try {
      const authedReq = req as AuthedRequest;
      const superadminUser = authedReq.authUser!;
      const tenantId = String(req.params.id || '').trim();
      const tenant = getTenantByIdSync(tenantId);
      if (!tenant) {
        res.status(404).json({ ok: false, error: 'Akun penyewa tidak ditemukan.' });
        return;
      }

      const tState = await loadDatabaseState(tenantId);
      const tUsers = bootstrapAndHashUsers(tState.users, tenantId);
      const targetAdmin =
        tUsers.find(
          (u) =>
            u.username.toLowerCase() === tenant.admin_username.toLowerCase() &&
            u.is_active
        ) || tUsers.find((u) => u.role === 'ADMIN' && u.is_active) || tUsers[0];

      if (!targetAdmin) {
        res.status(404).json({ ok: false, error: 'Tidak ada akun Admin aktif pada penyewa ini.' });
        return;
      }

      const impersonator: ImpersonatorInfo = {
        userId: superadminUser.id,
        username: superadminUser.username,
        fullName: superadminUser.full_name,
        tenantId: ROOT_TENANT_ID,
      };

      // Replace current Superadmin token with impersonated tenant session token
      if (authedReq.authSession?.token_hash) {
        sqliteDb
          .prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`)
          .run(authedReq.authSession.token_hash);
      }

      const { rawToken, sessionRow } = createServerSessionForUser(
        targetAdmin,
        req,
        { tenantId, impersonator }
      );
      setSessionCookie(req, res, rawToken);

      res.json({
        ok: true,
        authenticated: true,
        token: rawToken,
        sessionId: sessionRow.token_hash.slice(0, 12).toUpperCase(),
        expiresAt: sessionRow.expires_at,
        user: sanitizeUserForClient(targetAdmin),
        tenant: {
          id: tenant.id,
          slug: tenant.slug,
          company_name: tenant.company_name,
          plan_name: tenant.plan_name,
          status: tenant.status,
          expires_at: tenant.expires_at,
          max_olts: tenant.max_olts,
          max_users: tenant.max_users,
        },
        impersonator,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  }
);

// POST /api/superadmin/return-impersonation — Return safely from tenant workspace back to Superadmin
app.post('/api/superadmin/return-impersonation', async (req, res) => {
  try {
    const authedReq = req as AuthedRequest;
    const imp = authedReq.authImpersonator;
    if (!imp || imp.tenantId !== ROOT_TENANT_ID) {
      res.status(403).json({
        ok: false,
        error: 'Sesi saat ini bukan sesi impersonasi Superadmin.',
      });
      return;
    }

    const rootState = await loadDatabaseState(ROOT_TENANT_ID);
    const rootUsers = bootstrapAndHashUsers(rootState.users, ROOT_TENANT_ID);
    const superadminUser = rootUsers.find(
      (u) => u.id === imp.userId && u.is_active && isSuperadminRole(u.role)
    );
    if (!superadminUser) {
      res.status(403).json({ ok: false, error: 'Akun Superadmin tidak lagi aktif.' });
      return;
    }

    if (authedReq.authSession?.token_hash) {
      sqliteDb
        .prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`)
        .run(authedReq.authSession.token_hash);
    }

    const { rawToken, sessionRow } = createServerSessionForUser(
      superadminUser,
      req,
      { tenantId: ROOT_TENANT_ID, impersonator: null }
    );
    setSessionCookie(req, res, rawToken);

    res.json({
      ok: true,
      authenticated: true,
      token: rawToken,
      sessionId: sessionRow.token_hash.slice(0, 12).toUpperCase(),
      expiresAt: sessionRow.expires_at,
      user: sanitizeUserForClient(superadminUser),
      tenant: null,
      impersonator: null,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// DELETE /api/superadmin/tenants/:id — Permanently delete tenant and all its isolated data
app.delete('/api/superadmin/tenants/:id', requireRoles('SUPERADMIN'), async (req, res) => {
  try {
    const tenantId = String(req.params.id || '').trim();
    const existing = getTenantByIdSync(tenantId);
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Akun penyewa tidak ditemukan.' });
      return;
    }

    await deleteTenantCompletely(tenantId);
    res.json({
      ok: true,
      message: `Akun penyewa "${existing.company_name}" dan seluruh data terisolasinya berhasil dihapus permanen.`,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// ============================================================================
// BACKUP & RESTORE ENGINE (/api/backup/*)
// ============================================================================
interface BackupSnapshotRow {
  id: number;
  label: string;
  created_by: string;
  created_at_wib: string;
  created_at_ms: number;
  olts_count: number;
  onus_count: number;
  zones_count: number;
  rks_count: number;
  users_count: number;
  size_bytes: number;
  json_payload?: string;
}

function getBackupSnapshotsMetaList(
  explicitTenantId?: string
): Omit<BackupSnapshotRow, 'json_payload'>[] {
  const tenantId = getActiveTenantId(explicitTenantId);
  return sqliteDb
    .prepare(
      `SELECT id, label, created_by, created_at_wib, created_at_ms,
              olts_count, onus_count, zones_count, rks_count, users_count, size_bytes
       FROM backup_snapshots
       WHERE tenant_id = ?
       ORDER BY created_at_ms DESC
       LIMIT 50`
    )
    .all(tenantId) as Omit<BackupSnapshotRow, 'json_payload'>[];
}

function insertBackupSnapshot(
  state: SmartOltDatabaseState,
  label: string,
  createdBy: string,
  explicitTenantId?: string
): Omit<BackupSnapshotRow, 'json_payload'> {
  const tenantId = getActiveTenantId(explicitTenantId);
  const nowMs = Date.now();
  const nowWib = formatNowWib();

  const payloadStr = JSON.stringify(state);
  const sizeBytes = Buffer.byteLength(payloadStr, 'utf8');
  const oltsCount = Array.isArray(state.olts) ? state.olts.length : 0;
  const onusCount = Array.isArray(state.onus) ? state.onus.length : 0;
  const zonesCount = Array.isArray(state.zones) ? state.zones.length : 0;
  const rksCount =
    (Array.isArray(state.sectors) ? state.sectors.length : 0) +
    (Array.isArray(state.odbs) ? state.odbs.length : 0);
  const usersCount = Array.isArray(state.users)
    ? state.users.length
    : DEFAULT_APP_USERS.length;

  const info = sqliteDb
    .prepare(
      `INSERT INTO backup_snapshots (
        tenant_id, label, created_by, created_at_wib, created_at_ms,
        olts_count, onus_count, zones_count, rks_count, users_count, size_bytes, json_payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      tenantId,
      label,
      createdBy,
      nowWib,
      nowMs,
      oltsCount,
      onusCount,
      zonesCount,
      rksCount,
      usersCount,
      sizeBytes,
      payloadStr
    );

  return {
    id: Number(info.lastInsertRowid),
    label,
    created_by: createdBy,
    created_at_wib: nowWib,
    created_at_ms: nowMs,
    olts_count: oltsCount,
    onus_count: onusCount,
    zones_count: zonesCount,
    rks_count: rksCount,
    users_count: usersCount,
    size_bytes: sizeBytes,
  };
}

// GET /api/backup/snapshots — Admin-only list server backup snapshots (tenant-isolated)
app.get('/api/backup/snapshots', requireRoles('ADMIN'), async (_req, res) => {
  try {
    let snapshots = getBackupSnapshotsMetaList();
    if (snapshots.length === 0) {
      const currentState = await loadDatabaseState();
      insertBackupSnapshot(
        currentState,
        'Initial System Snapshot (Auto)',
        'system'
      );
      snapshots = getBackupSnapshotsMetaList();
    }
    res.json({ ok: true, snapshots });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/backup/snapshots — Admin-only create a new server backup snapshot (tenant-isolated)
app.post('/api/backup/snapshots', requireRoles('ADMIN'), async (req, res) => {
  try {
    if (!checkApiRateLimit(req, 'backup-create', 15, 60_000)) {
      res.status(429).json({ ok: false, error: 'Rate limit snapshot backup tercapai.' });
      return;
    }
    const authUser = (req as AuthedRequest).authUser;
    const { label } = (req.body || {}) as { label?: string };
    const state = await loadDatabaseState();
    const cleanLabel =
      String(label || '').trim().slice(0, 120) || 'Manual Backup Snapshot';
    const created = insertBackupSnapshot(
      state,
      cleanLabel,
      authUser?.username || 'admin'
    );
    const snapshots = getBackupSnapshotsMetaList();
    res.json({ ok: true, created, snapshots });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// GET /api/backup/snapshots/:id/download — Admin-only download full JSON (strictly own tenant)
app.get('/api/backup/snapshots/:id/download', requireRoles('ADMIN'), (req, res) => {
  try {
    const tenantId = getActiveTenantId();
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'Snapshot ID tidak valid.' });
      return;
    }
    const row = sqliteDb
      .prepare(`SELECT * FROM backup_snapshots WHERE id = ? AND tenant_id = ?`)
      .get(id, tenantId) as BackupSnapshotRow | undefined;
    if (!row || !row.json_payload) {
      res.status(404).json({ ok: false, error: 'Snapshot tidak ditemukan.' });
      return;
    }
    const rawState = JSON.parse(row.json_payload) as SmartOltDatabaseState;
    const safeBackupState = sanitizeStateForClient(rawState, 'ADMIN');
    res.json({
      ok: true,
      backup: {
        app: 'JETCYBERNET-SMARTOLT',
        version: '2.4',
        snapshotId: row.id,
        label: row.label,
        createdBy: row.created_by,
        exportedAtWib: row.created_at_wib,
        state: safeBackupState,
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// DELETE /api/backup/snapshots/:id — Admin-only delete a server backup snapshot (strictly own tenant)
app.delete('/api/backup/snapshots/:id', requireRoles('ADMIN'), (req, res) => {
  try {
    const tenantId = getActiveTenantId();
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: 'Snapshot ID tidak valid.' });
      return;
    }
    sqliteDb
      .prepare(`DELETE FROM backup_snapshots WHERE id = ? AND tenant_id = ?`)
      .run(id, tenantId);
    const snapshots = getBackupSnapshotsMetaList();
    res.json({ ok: true, snapshots });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/backup/restore — Admin-only restore database strictly within own tenant
app.post('/api/backup/restore', requireRoles('ADMIN'), async (req, res) => {
  try {
    const authedReq = req as AuthedRequest;
    const authUser = authedReq.authUser!;
    const tenantId = authedReq.authTenantId || ROOT_TENANT_ID;
    if (!checkApiRateLimit(req, 'backup-restore', 10, 60_000)) {
      res.status(429).json({ ok: false, error: 'Rate limit restore tercapai. Tunggu 1 menit.' });
      return;
    }

    const { snapshotId, state: uploadedState, mode = 'OVERWRITE' } = (req.body ||
      {}) as {
      snapshotId?: number;
      state?: SmartOltDatabaseState;
      mode?: 'OVERWRITE' | 'MERGE';
    };

    const currentState = await loadDatabaseState(tenantId);
    let incomingState: SmartOltDatabaseState | null = null;

    if (snapshotId !== undefined && snapshotId !== null) {
      const parsedSnapId = Number(snapshotId);
      if (!Number.isInteger(parsedSnapId) || parsedSnapId <= 0) {
        res.status(400).json({ ok: false, error: 'Snapshot ID tidak valid.' });
        return;
      }
      const row = sqliteDb
        .prepare(`SELECT * FROM backup_snapshots WHERE id = ? AND tenant_id = ?`)
        .get(parsedSnapId, tenantId) as BackupSnapshotRow | undefined;
      if (!row || !row.json_payload) {
        res.status(404).json({ ok: false, error: 'Snapshot tidak ditemukan.' });
        return;
      }
      incomingState = JSON.parse(row.json_payload) as SmartOltDatabaseState;
    } else if (uploadedState && Array.isArray(uploadedState.olts)) {
      incomingState = uploadedState;
    }

    if (!incomingState || !Array.isArray(incomingState.olts)) {
      res.status(400).json({
        ok: false,
        error: 'Format data backup tidak valid (tabel OLT tidak ditemukan).',
      });
      return;
    }

    // Create automatic safety snapshot before restoring
    insertBackupSnapshot(
      currentState,
      `Auto-Backup sebelum Restore (${mode})`,
      authUser.username
    );

    const mergeById = <T extends { id: number }>(
      existing: T[] = [],
      incoming: T[] = []
    ): T[] => {
      const map = new Map<number, T>();
      for (const item of existing) map.set(item.id, item);
      for (const item of incoming) map.set(item.id, item);
      return Array.from(map.values());
    };

    const existingUsers = bootstrapAndHashUsers(currentState.users, tenantId);

    let restoredUsers: AppUserRecord[] = existingUsers;
    if (Array.isArray(incomingState.users) && incomingState.users.length > 0) {
      const sanitizedIncomingUsers = incomingState.users.map((u) => {
        const prev = existingUsers.find((eu) => eu.id === u.id);
        if (prev && (!u.password || u.password === MASKED_SECRET)) {
          return { ...u, password: prev.password };
        }
        return u;
      });
      restoredUsers =
        mode === 'MERGE'
          ? mergeById(existingUsers, sanitizedIncomingUsers)
          : sanitizedIncomingUsers;
    }

    // Pastikan seluruh password hasil restore ter-hash scrypt & akun admin aktif tetap terjaga
    restoredUsers = bootstrapAndHashUsers(restoredUsers, tenantId);
    if (!restoredUsers.some((u) => u.id === authUser.id && u.is_active)) {
      restoredUsers = [
        ...restoredUsers.filter((u) => u.id !== authUser.id),
        { ...authUser, is_active: true },
      ];
    }

    const finalState: SmartOltDatabaseState =
      mode === 'MERGE'
        ? {
            ...currentState,
            olts: mergeById(currentState.olts, incomingState.olts),
            olt_cards: mergeById(
              currentState.olt_cards,
              incomingState.olt_cards || []
            ),
            pon_ports: mergeById(
              currentState.pon_ports,
              incomingState.pon_ports || []
            ),
            uplink_ports: dedupeUplinkPorts(
              mergeById(
                currentState.uplink_ports,
                incomingState.uplink_ports || []
              )
            ),
            vlans: mergeById(currentState.vlans, incomingState.vlans || []),
            zones: mergeById(currentState.zones, incomingState.zones || []),
            sectors: mergeById(
              currentState.sectors || [],
              incomingState.sectors || []
            ),
            odbs: mergeById(currentState.odbs, incomingState.odbs || []),
            speed_profiles: mergeById(
              currentState.speed_profiles,
              incomingState.speed_profiles || []
            ),
            onus: mergeById(currentState.onus, incomingState.onus || []),
            users: restoredUsers,
            provisioning_logs: mergeById(
              currentState.provisioning_logs,
              incomingState.provisioning_logs || []
            ),
          }
        : {
            ...INITIAL_DB_STATE,
            ...incomingState,
            sectors: incomingState.sectors || [],
            users: restoredUsers,
          };

    await saveDatabaseState(finalState, tenantId);
    // Cabut sesi user lain di tenant ini saja selain Admin yang sedang melakukan restore penuh
    if (mode === 'OVERWRITE') {
      sqliteDb
        .prepare(`DELETE FROM auth_sessions WHERE tenant_id = ? AND user_id != ?`)
        .run(tenantId, authUser.id);
    }
    const snapshots = getBackupSnapshotsMetaList();

    res.json({
      ok: true,
      state: sanitizeStateForClient(finalState, authUser.role),
      snapshots,
      summary: {
        olts: finalState.olts.length,
        onus: finalState.onus.length,
        zones: finalState.zones.length,
        sectors: (finalState.sectors || []).length,
        odbs: finalState.odbs.length,
        users: (finalState.users || []).length,
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/telnet/test — Test TCP Telnet reachability to an OLT IP (dilengkapi proteksi SSRF)
app.post(
  '/api/telnet/test',
  requireRoles('ADMIN', 'OPERATOR', 'TECHNICIAN'),
  async (req, res) => {
    if (!checkApiRateLimit(req, 'telnet-test', 20, 60_000)) {
      res.status(429).json({ ok: false, error: 'Terlalu banyak pengujian Telnet. Coba lagi sebentar.' });
      return;
    }
    const { host, port, username, password } = req.body || {};
    const cleanHost = String(host || '').trim();
    const targetPort = Number(port || 23);
    if (!cleanHost || isBlockedSsrfHost(cleanHost, { allowLoopback: false })) {
      res.status(400).json({ ok: false, error: 'Host/IP OLT tidak valid atau diblokir oleh proteksi SSRF.' });
      return;
    }
    if (!isValidTcpPort(targetPort)) {
      res.status(400).json({ ok: false, error: 'Port Telnet harus antara 1 - 65535.' });
      return;
    }
    const cleanPass = password && password !== MASKED_SECRET ? password : '';
    const result = await executeTelnetSession({
      host: cleanHost,
      port: targetPort,
      username,
      password: cleanPass,
      commands: ['show version'],
      timeoutMs: 8000,
    });
    res.json(result);
  }
);

// Track active real-time poll locks per OLT so background polls never overlap
const oltPollInFlight = new Set<number>();
let roundRobinTelemetryCursor = 0;

/**
 * Helper to query live OLT `gpon-olt_1/<board>/<port>` and return all used ONU indices
 * and any existing index already bound to `serialNumber`.
 */
function parseZteOnuTypeNames(output: string): string[] {
  const found = new Set<string>();
  const regex = /(?:ONU\s+type\s+name|OnuTypeName)\s*:\s*([A-Za-z0-9_.\-]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(output)) !== null) {
    const name = m[1].trim();
    if (name && name.length <= 40) found.add(name);
  }
  return Array.from(found);
}

function parseZteGponProfileSection(output: string, startMarker: RegExp, endMarker?: RegExp): string[] {
  const startMatch = startMarker.exec(output);
  if (!startMatch) return [];
  let slice = output.slice(startMatch.index + startMatch[0].length);
  if (endMarker) {
    const endMatch = endMarker.exec(slice);
    if (endMatch) slice = slice.slice(0, endMatch.index);
  }
  const found = new Set<string>();
  const regex = /Profile\s+name\s*:\s*([A-Za-z0-9_.\-]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(slice)) !== null) {
    const name = m[1].trim();
    if (name && name.length <= 48) found.add(name);
  }
  return Array.from(found);
}

function pickPreferredOnuType(
  availableTypes: string[],
  isEpon: boolean,
  excludeType?: string
): string | null {
  const filtered = availableTypes.filter(
    (t) => !excludeType || t.toLowerCase() !== excludeType.toLowerCase()
  );
  if (filtered.length === 0) return null;
  const preferredOrder = isEpon
    ? ['ZTE-F460', 'ZTE-F420', 'ZTE-F412', 'ALL', 'DEFAULT']
    : ['ALL', 'ZTE-F609', 'ZTE-F660', 'ZTE-F670L', 'ZTEG-F609', 'ZTE-F620', 'ZTE-F600', 'DEFAULT'];
  for (const pref of preferredOrder) {
    const exact = filtered.find((t) => t.toLowerCase() === pref.toLowerCase());
    if (exact) return exact;
  }
  const zteGeneric = filtered.find((t) => /^zte[-_]?f6/i.test(t) || /universal|generic|all/i.test(t));
  return zteGeneric || filtered[0];
}

function pickPreferredProfile(
  availableProfiles: string[],
  hints: string[],
  excludeProfile?: string
): string | null {
  const filtered = availableProfiles.filter(
    (p) => !excludeProfile || p.toLowerCase() !== excludeProfile.toLowerCase()
  );
  if (filtered.length === 0) return null;
  for (const hint of hints) {
    const matched = filtered.find((p) => p.toLowerCase().includes(hint.toLowerCase()));
    if (matched) return matched;
  }
  const def = filtered.find((p) => p.toLowerCase() === 'default');
  return def || filtered[0];
}

function extractZteCliErrors(output: string): string[] {
  const errs: string[] = [];
  const seen = new Set<string>();
  const lines = String(output || '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (
      /^%(?:Error|Code)\b/i.test(line) ||
      /\b(?:Invalid\s+input|Incomplete\s+command|Ambiguous\s+command|does\s+not\s+exist|not\s+exist|already\s+exist|Invalid\s+parameter|Command\s+failed|No\s+such\s+profile|not\s+configured)\b/i.test(
        line
      )
    ) {
      if (!seen.has(line)) {
        seen.add(line);
        errs.push(line);
      }
    }
  }
  return errs;
}

function escapeRegExpLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function injectAfterConfigureTerminal(script: string, extraLines: string[]): string {
  if (extraLines.length === 0) return script;
  const block = extraLines.join('\n');
  if (/^\s*(?:configure\s+terminal|conf\s+t)\s*$/im.test(script)) {
    return script.replace(
      /^(\s*(?:configure\s+terminal|conf\s+t)\s*)$/im,
      `$1\n${block}`
    );
  }
  return `configure terminal\n${block}\n${script}`;
}

function insertVerifyShowAfterEnd(script: string, verifyCmd: string): string {
  if (/^\s*end\s*$/im.test(script)) {
    return script.replace(/^(\s*end\s*)$/im, `$1\n${verifyCmd}`);
  }
  return `${script}\nend\n${verifyCmd}`;
}

function verifyOnuInPostExecOutput(params: {
  output: string;
  verifyCmd: string;
  onuIdx: number;
  targetSn: string;
}): { ranCheck: boolean; verified: boolean; detectedType: string | null } {
  const { output, verifyCmd, onuIdx, targetSn } = params;
  const cmdRegex = new RegExp(escapeRegExpLiteral(verifyCmd), 'gi');
  let lastMatchIdx = -1;
  let m: RegExpExecArray | null;
  while ((m = cmdRegex.exec(output)) !== null) {
    lastMatchIdx = m.index + m[0].length;
  }
  const verifySlice = lastMatchIdx >= 0 ? output.slice(lastMatchIdx) : output;
  const ranCheck =
    lastMatchIdx >= 0 ||
    /interface\s+(?:gpon|epon)-olt_1\/\d+\/\d+/i.test(verifySlice);

  const normalizedTargetSn = targetSn.replace(/[:.\-]/g, '').toUpperCase();
  const onuRegex = new RegExp(
    `\\bonu\\s+${onuIdx}\\s+type\\s+(\\S+)\\s+(?:sn|mac)\\s+([A-Za-z0-9.:\\-]+)`,
    'gi'
  );
  while ((m = onuRegex.exec(verifySlice)) !== null) {
    const foundSn = m[2].replace(/[:.\-]/g, '').toUpperCase();
    if (foundSn === normalizedTargetSn) {
      return { ranCheck: true, verified: true, detectedType: m[1].trim() };
    }
  }
  return { ranCheck, verified: false, detectedType: null };
}

interface OltProfileCacheEntry {
  fetchedAt: number;
  availableOnuTypes: string[];
  availableTcontProfiles: string[];
  availableTrafficProfiles: string[];
}
const OLT_PROFILE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const oltProfileCache = new Map<string, OltProfileCacheEntry>();

function getOltProfileCacheKey(host: string, port: number, isEpon: boolean): string {
  return `${getOltEndpointKey(host, port)}:${isEpon ? 'epon' : 'gpon'}`;
}

function invalidateOltProfileCache(host: string, port: number): void {
  oltProfileCache.delete(getOltProfileCacheKey(host, port, false));
  oltProfileCache.delete(getOltProfileCacheKey(host, port, true));
}

async function inspectLivePonPortIndices(params: {
  host: string;
  port: number;
  username?: string;
  password?: string;
  enablePassword?: string;
  boardNum: number;
  portNum: number;
  serialNumber?: string;
  dbUsedIndices?: number[];
  isEpon?: boolean;
  forceRefreshProfiles?: boolean;
}): Promise<{
  reachable: boolean;
  usedIndices: number[];
  existingSnIndex: number | null;
  nextFreeIndex: number;
  snByIndex: Map<number, string>;
  availableOnuTypes: string[];
  availableTcontProfiles: string[];
  availableTrafficProfiles: string[];
}> {
  const isEpon = Boolean(params.isEpon);
  const ponIf = `${isEpon ? 'epon-olt_' : 'gpon-olt_'}1/${params.boardNum}/${params.portNum}`;
  const maxCap = isEpon ? 64 : 128;

  const profCacheKey = getOltProfileCacheKey(params.host, params.port, isEpon);
  const cachedProf = !params.forceRefreshProfiles ? oltProfileCache.get(profCacheKey) : undefined;
  const hasFreshProfileCache = Boolean(
    cachedProf &&
      Date.now() - cachedProf.fetchedAt < OLT_PROFILE_CACHE_TTL_MS &&
      cachedProf.availableOnuTypes.length > 0
  );

  // Fast-path: on profile cache hit, run ONLY 2 lightweight PON commands instead of 5!
  const cmds = isEpon
    ? [
        `show onu all-status ${ponIf}`,
        `show running-config interface ${ponIf}`,
        ...(hasFreshProfileCache ? [] : [`show onu-type epon`]),
      ]
    : [
        `show gpon onu state ${ponIf}`,
        `show running-config interface ${ponIf}`,
        ...(hasFreshProfileCache
          ? []
          : [`show onu-type gpon`, `show gpon profile tcont`, `show gpon profile traffic`]),
      ];

  const telnetRes = await executeTelnetSession({
    host: params.host,
    port: params.port,
    username: params.username,
    password: params.password,
    enablePassword: params.enablePassword,
    commands: cmds,
    timeoutMs: hasFreshProfileCache ? 10_000 : 18_000,
    priority: 'HIGH',
  });

  const usedSet = new Set<number>(params.dbUsedIndices || []);
  const snByIndex = new Map<number, string>();
  let existingSnIndex: number | null = null;
  const targetSn = (params.serialNumber || '').trim().toUpperCase();
  let availableOnuTypes: string[] = hasFreshProfileCache ? [...cachedProf!.availableOnuTypes] : [];
  let availableTcontProfiles: string[] = hasFreshProfileCache
    ? [...cachedProf!.availableTcontProfiles]
    : [];
  let availableTrafficProfiles: string[] = hasFreshProfileCache
    ? [...cachedProf!.availableTrafficProfiles]
    : [];

  if (telnetRes.reachable && telnetRes.output) {
    // 1. Parse `onu <idx> type <type> (sn|mac) <SN/MAC>` from `show running-config interface (gpon|epon)-olt_1/B/P`
    const onuLineRegex = /onu\s+(\d+)\s+type\s+\S+\s+(?:sn|mac)\s+([A-Za-z0-9.\-:]+)/gi;
    let m: RegExpExecArray | null;
    while ((m = onuLineRegex.exec(telnetRes.output)) !== null) {
      const idx = parseInt(m[1], 10);
      const sn = m[2].trim().toUpperCase();
      if (idx > 0 && idx <= maxCap) {
        usedSet.add(idx);
        snByIndex.set(idx, sn);
        if (targetSn && sn === targetSn) {
          existingSnIndex = idx;
        }
      }
    }

    // 2. Parse `1/B/P:<idx>` from `show gpon onu state` or `show onu all-status`
    const parsedStates = parseZteOnuStateOutput(telnetRes.output);
    for (const st of parsedStates) {
      if (st.onuIndex > 0 && st.onuIndex <= maxCap) {
        usedSet.add(st.onuIndex);
      }
    }

    // 3. Parse & cache real ONU types, TCONT profiles, and Traffic profiles present on the OLT
    if (!hasFreshProfileCache) {
      availableOnuTypes = parseZteOnuTypeNames(telnetRes.output);
      if (!isEpon) {
        availableTcontProfiles = parseZteGponProfileSection(
          telnetRes.output,
          /show\s+gpon\s+profile\s+tcont/i,
          /show\s+gpon\s+profile\s+traffic/i
        );
        availableTrafficProfiles = parseZteGponProfileSection(
          telnetRes.output,
          /show\s+gpon\s+profile\s+traffic/i
        );
      }
      if (availableOnuTypes.length > 0 || availableTcontProfiles.length > 0) {
        oltProfileCache.set(profCacheKey, {
          fetchedAt: Date.now(),
          availableOnuTypes,
          availableTcontProfiles,
          availableTrafficProfiles,
        });
      }
    }
  }

  const usedIndices = Array.from(usedSet).sort((a, b) => a - b);
  const nextFreeIndex =
    existingSnIndex !== null
      ? existingSnIndex
      : findNextAvailableOnuIndex(usedIndices, maxCap);

  return {
    reachable: telnetRes.reachable,
    usedIndices,
    existingSnIndex,
    nextFreeIndex,
    snByIndex,
    availableOnuTypes,
    availableTcontProfiles,
    availableTrafficProfiles,
  };
}

// POST /api/olts/:id/check-pon-indices — Live Telnet check of used ONU indices on a PON port
app.post(
  '/api/olts/:id/check-pon-indices',
  requireRoles('ADMIN', 'OPERATOR', 'TECHNICIAN'),
  async (req, res) => {
    try {
      const oltId = Number(req.params.id);
      if (!Number.isInteger(oltId) || oltId <= 0) {
        res.status(400).json({ ok: false, error: 'OLT ID tidak valid.' });
        return;
      }
      const { board = 3, port = 1, serialNumber = '' } = req.body || {};
      const state = await loadDatabaseState();
      const olt = state.olts.find((o) => o.id === oltId) || state.olts[0];
      if (!olt) {
        res.status(404).json({ ok: false, error: 'OLT not found' });
        return;
      }
      if (isBlockedSsrfHost(olt.ip_address, { allowLoopback: false }) || !isValidTcpPort(olt.telnet_port)) {
        res.status(400).json({ ok: false, error: 'Alamat OLT diblokir oleh proteksi SSRF.' });
        return;
      }

      const dbUsedIndices = state.onus
        .filter(
          (u) =>
            u.olt_id === olt.id &&
            u.is_authorized &&
            u.board === Number(board) &&
            u.port === Number(port) &&
            u.onu_index !== null &&
            u.serial_number.toUpperCase() !== String(serialNumber).toUpperCase()
        )
        .map((u) => u.onu_index as number);

      const check = await inspectLivePonPortIndices({
        host: olt.ip_address,
        port: olt.telnet_port,
        username: olt.olt_username,
        password: olt.olt_password,
        enablePassword: olt.enable_password,
        boardNum: Number(board),
        portNum: Number(port),
        serialNumber: String(serialNumber),
        dbUsedIndices,
        isEpon: isOltSlotEpon(state, olt.id, Number(board)),
      });

      res.json({
        ok: true,
        reachable: check.reachable,
        usedIndices: check.usedIndices,
        existingSnIndex: check.existingSnIndex,
        nextFreeIndex: check.nextFreeIndex,
        availableOnuTypes: check.availableOnuTypes,
        availableTcontProfiles: check.availableTcontProfiles,
        availableTrafficProfiles: check.availableTrafficProfiles,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  }
);

// POST /api/telnet/exec — Execute live CLI commands on OLT via TCP Telnet
// Dilengkapi validasi SSRF, RBAC (VIEWER hanya boleh command `show`), dan collision guard!
app.post('/api/telnet/exec', async (req, res) => {
  const authUser = (req as AuthedRequest).authUser;
  if (!checkApiRateLimit(req, 'telnet-exec', 90, 60_000)) {
    res.status(429).json({ ok: false, error: 'Rate limit Telnet tercapai. Tunggu beberapa detik.' });
    return;
  }

  const {
    oltId,
    commands,
    ip_address,
    telnet_port,
    olt_username,
    olt_password,
    enable_password,
  } = (req.body || {}) as {
    oltId: number;
    commands: string[] | string;
    ip_address?: string;
    telnet_port?: number;
    olt_username?: string;
    olt_password?: string;
    enable_password?: string;
  };
  const state = await loadDatabaseState();
  const olt =
    state.olts.find((o) => o.id === Number(oltId)) || state.olts[0];

  const isViewerRole = authUser?.role === 'VIEWER';
  if (
    isViewerRole &&
    authUser &&
    !authUser.access_all_olts &&
    (!olt || !(authUser.allowed_olt_ids || []).includes(olt.id))
  ) {
    res.status(403).json({
      ok: false,
      error: 'Forbidden: Akun VIEWER Anda tidak memiliki hak akses ke perangkat OLT ini.',
    });
    return;
  }

  const targetHost = String(
    (!isViewerRole ? ip_address : undefined) || olt?.ip_address || ''
  ).trim();
  const targetPort = Number(
    (!isViewerRole ? telnet_port : undefined) || olt?.telnet_port || 23
  );
  const targetUser =
    (!isViewerRole ? olt_username : undefined) || olt?.olt_username || 'zte';
  const targetPass =
    (!isViewerRole && olt_password && olt_password !== MASKED_SECRET
      ? olt_password
      : '') ||
    olt?.olt_password ||
    '';
  const targetEnablePass =
    (!isViewerRole && enable_password && enable_password !== MASKED_SECRET
      ? enable_password
      : '') ||
    olt?.enable_password ||
    targetPass ||
    'zxr10';

  if (!targetHost) {
    res.status(404).json({ ok: false, error: 'OLT IP address not found in database' });
    return;
  }
  if (isBlockedSsrfHost(targetHost, { allowLoopback: false }) || !isValidTcpPort(targetPort)) {
    res.status(400).json({ ok: false, error: 'Host atau port OLT tidak valid / diblokir oleh proteksi SSRF.' });
    return;
  }

  let rawScript = Array.isArray(commands)
    ? commands.join('\n')
    : String(commands || '');
  const lineCount = rawScript.split(/\r?\n/).length;
  if (lineCount > 600) {
    res.status(400).json({ ok: false, error: 'Terlalu banyak baris perintah CLI dalam satu eksekusi (maks. 600).' });
    return;
  }

  // Role VIEWER hanya boleh menjalankan perintah read-only `show ...`
  if (isViewerRole) {
    const normalizedCheck = normalizeCliCommandsForExecution(rawScript);
    const hasMutatingCmd = normalizedCheck.some(
      (c) => !/^show\s+/i.test(c) && !/^terminal\s+/i.test(c)
    );
    if (hasMutatingCmd || normalizedCheck.length === 0) {
      res.status(403).json({
        ok: false,
        error: 'Forbidden: Role VIEWER hanya diizinkan menjalankan perintah read-only (`show`).',
      });
      return;
    }
  }

  let reallocatedOnuIndex: number | null = null;
  let effectiveOnuType: string | null = null;
  let authContext: {
    proto: string;
    isEpScript: boolean;
    boardNum: number;
    portNum: number;
    safeIdx: number;
    targetSn: string;
    verifyCmd: string;
    baseScriptWithoutPreEnsure: string;
    availableOnuTypes: string[];
    availableTcontProfiles: string[];
    availableTrafficProfiles: string[];
  } | null = null;

  // Automatic ONU Index Collision Guard + Live Profile Auto-Ensure (ZTE C300/C320):
  // If this script registers a new ONU (`interface gpon-olt_1/B/P` -> `onu <idx> type <TYPE> sn <SN>`)
  // without an explicit `no onu <idx>` (i.e. fresh Authorize):
  // 1. Check live OLT PON port so it NEVER collides with an existing ONU at `<idx>`.
  // 2. Check live `onu-type`, `tcont`, and `traffic` profiles on the OLT and auto-create or match missing ones.
  // 3. Append post-exec `show running-config interface` verification so failed registrations are NEVER reported as OK!
  const isNewAuthScript =
    /interface\s+(gpon|epon)-olt_1\/(\d+)\/(\d+)/i.test(rawScript) &&
    /^\s*onu\s+(\d+)\s+type\s+(\S+)\s+(?:sn|mac)\s+([A-Za-z0-9.\-:]+)/im.test(rawScript) &&
    !/^\s*no\s+onu\s+\d+/im.test(rawScript);

  if (isNewAuthScript) {
    const oltIfMatch = rawScript.match(/interface\s+(gpon|epon)-olt_1\/(\d+)\/(\d+)/i);
    const onuRegMatch = rawScript.match(
      /^\s*onu\s+(\d+)\s+type\s+(\S+)\s+(?:sn|mac)\s+([A-Za-z0-9.\-:]+)/im
    );
    if (oltIfMatch && onuRegMatch) {
      const proto = oltIfMatch[1].toLowerCase();
      const isEpScript = proto === 'epon';
      const boardNum = parseInt(oltIfMatch[2], 10);
      const portNum = parseInt(oltIfMatch[3], 10);
      const requestedIdx = parseInt(onuRegMatch[1], 10);
      const requestedOnuType = onuRegMatch[2].trim();
      const targetSn = onuRegMatch[3].trim().toUpperCase();
      effectiveOnuType = requestedOnuType;

      const dbUsedIndices = state.onus
        .filter(
          (u) =>
            u.olt_id === (olt?.id || 1) &&
            u.is_authorized &&
            u.board === boardNum &&
            u.port === portNum &&
            u.onu_index !== null &&
            u.serial_number.toUpperCase() !== targetSn
        )
        .map((u) => u.onu_index as number);

      const liveCheck = await inspectLivePonPortIndices({
        host: targetHost,
        port: targetPort,
        username: targetUser,
        password: targetPass,
        enablePassword: targetEnablePass,
        boardNum,
        portNum,
        serialNumber: targetSn,
        dbUsedIndices,
        isEpon: isEpScript,
      });

      const occupantSn = liveCheck.snByIndex.get(requestedIdx);
      const isOccupiedByOther =
        (occupantSn && occupantSn !== targetSn) ||
        (liveCheck.usedIndices.includes(requestedIdx) &&
          liveCheck.existingSnIndex !== requestedIdx);

      const safeIdx =
        liveCheck.existingSnIndex !== null
          ? liveCheck.existingSnIndex
          : isOccupiedByOther
          ? liveCheck.nextFreeIndex
          : requestedIdx;

      if (safeIdx !== requestedIdx) {
        console.log(
          `[OLT Collision Guard] ${proto}-olt_1/${boardNum}/${portNum} index #${requestedIdx} is occupied on OLT (${occupantSn || 'active'}). Automatically shifting ${targetSn} to free index #${safeIdx}!`
        );
        reallocatedOnuIndex = safeIdx;
        rawScript = rawScript
          .replace(
            new RegExp(`(\\bonu\\s+)${requestedIdx}(\\s+type\\s+)`, 'gi'),
            `$1${safeIdx}$2`
          )
          .replace(
            new RegExp(
              `(${proto}-onu_1\\/${boardNum}\\/${portNum}:)${requestedIdx}\\b`,
              'gi'
            ),
            `$1${safeIdx}`
          );
      } else if (liveCheck.existingSnIndex === safeIdx) {
        rawScript = rawScript.replace(
          new RegExp(`(^\\s*onu\\s+${safeIdx}\\s+type\\s+)`, 'im'),
          `  no onu ${safeIdx}\n$1`
        );
      }

      const baseScriptWithoutPreEnsure = rawScript;
      const preEnsureLines: string[] = [];

      // 1. Ensure ONU type exists on the live ZTE OLT (fixes `%Error 20208: Onu type does not exist` when `ALL` is missing)
      if (liveCheck.availableOnuTypes.length > 0) {
        const exactCaseMatch = liveCheck.availableOnuTypes.find(
          (t) => t.toLowerCase() === requestedOnuType.toLowerCase()
        );
        if (exactCaseMatch) {
          if (exactCaseMatch !== requestedOnuType) {
            rawScript = rawScript.replace(
              new RegExp(`(\\bonu\\s+${safeIdx}\\s+type\\s+)${escapeRegExpLiteral(requestedOnuType)}\\b`, 'i'),
              `$1${exactCaseMatch}`
            );
          }
          effectiveOnuType = exactCaseMatch;
        } else if (!isEpScript && requestedOnuType.toUpperCase() === 'ALL') {
          console.log(
            `[OLT Auto-Ensure] onu-type ALL not found on ${olt?.name || targetHost} (existing: ${liveCheck.availableOnuTypes.slice(0, 8).join(', ')}). Prepending onu-type ALL gpon creation.`
          );
          preEnsureLines.push(
            'pon',
            '  onu-type ALL gpon',
            '  onu-type ALL gpon max-tcont 8',
            '  onu-type ALL gpon max-gemport 32',
            '  onu-type ALL gpon max-switch-perslot 8',
            '  onu-type ALL gpon max-flow-perswitch 8',
            '  onu-type ALL gpon max-iphost 5',
            'exit'
          );
        } else {
          const fallbackType = pickPreferredOnuType(liveCheck.availableOnuTypes, isEpScript);
          if (fallbackType) {
            console.log(
              `[OLT Auto-Ensure] onu-type "${requestedOnuType}" not found on ${olt?.name || targetHost}. Switching to existing OLT type "${fallbackType}".`
            );
            rawScript = rawScript.replace(
              new RegExp(`(\\bonu\\s+${safeIdx}\\s+type\\s+)${escapeRegExpLiteral(requestedOnuType)}\\b`, 'i'),
              `$1${fallbackType}`
            );
            effectiveOnuType = fallbackType;
          }
        }
      }

      // 2. Ensure referenced GPON TCONT & Traffic profiles exist on the live ZTE OLT
      if (!isEpScript) {
        const gponProfileCreateLines: string[] = [];
        if (liveCheck.availableTcontProfiles.length > 0) {
          const tcontMatches = Array.from(rawScript.matchAll(/\btcont\s+\d+\s+profile\s+(\S+)/gi));
          const createdTcont = new Set<string>();
          for (const tm of tcontMatches) {
            const profName = tm[1].trim();
            const existingTcont = liveCheck.availableTcontProfiles.find(
              (p) => p.toLowerCase() === profName.toLowerCase()
            );
            if (existingTcont) {
              if (existingTcont !== profName) {
                rawScript = rawScript.replace(
                  new RegExp(`(\\btcont\\s+\\d+\\s+profile\\s+)${escapeRegExpLiteral(profName)}\\b`, 'gi'),
                  `$1${existingTcont}`
                );
              }
            } else if (!createdTcont.has(profName.toLowerCase())) {
              createdTcont.add(profName.toLowerCase());
              const maxBw = /10M|VOIP|MNG|MGMT/i.test(profName) ? 10240 : 1024000;
              gponProfileCreateLines.push(`  profile tcont ${profName} type 4 maximum ${maxBw}`);
            }
          }
        }
        if (liveCheck.availableTrafficProfiles.length > 0) {
          const trafficMatches = Array.from(
            rawScript.matchAll(/\btraffic-limit\s+downstream\s+(\S+)/gi)
          );
          const createdTraffic = new Set<string>();
          for (const trm of trafficMatches) {
            const profName = trm[1].trim();
            const existingTraffic = liveCheck.availableTrafficProfiles.find(
              (p) => p.toLowerCase() === profName.toLowerCase()
            );
            if (existingTraffic) {
              if (existingTraffic !== profName) {
                rawScript = rawScript.replace(
                  new RegExp(`(\\btraffic-limit\\s+downstream\\s+)${escapeRegExpLiteral(profName)}\\b`, 'gi'),
                  `$1${existingTraffic}`
                );
              }
            } else if (!createdTraffic.has(profName.toLowerCase())) {
              createdTraffic.add(profName.toLowerCase());
              const bw = /10M|VOIP|MNG|MGMT/i.test(profName) ? 10240 : 1024000;
              gponProfileCreateLines.push(`  profile traffic ${profName} sir ${bw} pir ${bw}`);
            }
          }
        }
        if (gponProfileCreateLines.length > 0) {
          console.log(
            `[OLT Auto-Ensure] Prepending missing GPON profiles on ${olt?.name || targetHost}: ${gponProfileCreateLines.map((l) => l.trim()).join('; ')}`
          );
          preEnsureLines.push('gpon', ...gponProfileCreateLines, 'exit');
        }
      }

      if (preEnsureLines.length > 0) {
        rawScript = injectAfterConfigureTerminal(rawScript, preEnsureLines);
        invalidateOltProfileCache(targetHost, targetPort);
      }

      const verifyCmd = `show running-config interface ${proto}-olt_1/${boardNum}/${portNum}`;
      authContext = {
        proto,
        isEpScript,
        boardNum,
        portNum,
        safeIdx,
        targetSn,
        verifyCmd,
        baseScriptWithoutPreEnsure,
        availableOnuTypes: liveCheck.availableOnuTypes,
        availableTcontProfiles: liveCheck.availableTcontProfiles,
        availableTrafficProfiles: liveCheck.availableTrafficProfiles,
      };
    }
  }

  const execScriptWithVerify = authContext
    ? insertVerifyShowAfterEnd(rawScript, authContext.verifyCmd)
    : rawScript;
  const cmdList = [execScriptWithVerify];
  const isBgExec = req.headers['x-background-poll'] === '1';
  console.log(
    `[OLT Telnet Exec] ${isBgExec ? '[LOW]' : '[HIGH]'} ${olt?.name || targetHost} (${targetHost}:${targetPort}) -> ${cmdList.length} block(s)`
  );

  let result = await executeTelnetSession({
    host: targetHost,
    port: targetPort,
    username: targetUser,
    password: targetPass,
    enablePassword: targetEnablePass,
    commands: cmdList,
    isBackground: isBgExec,
    priority: isBgExec ? 'LOW' : 'HIGH',
  });

  let onuVerifiedOnOlt: boolean | undefined = undefined;
  let cliWarnings: string[] = [];

  if (authContext && result.ok) {
    let verify = verifyOnuInPostExecOutput({
      output: result.output,
      verifyCmd: authContext.verifyCmd,
      onuIdx: authContext.safeIdx,
      targetSn: authContext.targetSn,
    });

    // If OLT rejected registration (e.g. `onu-type ALL` missing or creation unsupported on this C300 firmware),
    // automatically retry ONCE using guaranteed-existing onu-type / tcont / traffic profiles from the OLT
    // (or ZTE C300 factory default ZTE-F609 / ZTE-F460 if `show onu-type` returned empty).
    if (verify.ranCheck && !verify.verified) {
      const fallbackType =
        pickPreferredOnuType(
          authContext.availableOnuTypes,
          authContext.isEpScript,
          effectiveOnuType || undefined
        ) ||
        (effectiveOnuType?.toUpperCase() !== (authContext.isEpScript ? 'ZTE-F460' : 'ZTE-F609')
          ? authContext.isEpScript
            ? 'ZTE-F460'
            : 'ZTE-F609'
          : null);
      const fallbackTcont = !authContext.isEpScript
        ? pickPreferredProfile(authContext.availableTcontProfiles, ['1G', 'MAX', 'UP', 'default']) ||
          'default'
        : null;
      const fallbackTraffic = !authContext.isEpScript
        ? pickPreferredProfile(authContext.availableTrafficProfiles, ['1G', 'MAX', 'DOWN', 'default'])
        : null;

      if (fallbackType) {
        console.log(
          `[OLT Auto-Fallback Retry] ONU ${authContext.targetSn} did not appear on ${authContext.proto}-olt_1/${authContext.boardNum}/${authContext.portNum} after attempt 1. Retrying with OLT profiles: type=${fallbackType}, tcont=${fallbackTcont || '(keep)'}, traffic=${fallbackTraffic || '(keep)'}`
        );
        let retryScript = authContext.baseScriptWithoutPreEnsure.replace(
          new RegExp(`(\\bonu\\s+${authContext.safeIdx}\\s+type\\s+)\\S+`, 'i'),
          `$1${fallbackType}`
        );
        if (fallbackTcont) {
          retryScript = retryScript.replace(
            /(\btcont\s+\d+\s+profile\s+)\S+/gi,
            `$1${fallbackTcont}`
          );
        }
        if (fallbackTraffic) {
          retryScript = retryScript.replace(
            /(\btraffic-limit\s+downstream\s+)\S+/gi,
            `$1${fallbackTraffic}`
          );
        } else if (!authContext.isEpScript && authContext.availableTrafficProfiles.length === 0) {
          // If no traffic profiles exist on OLT, drop traffic-limit line so ONU registration still succeeds cleanly
          retryScript = retryScript.replace(/^\s*gemport\s+\d+\s+traffic-limit\s+downstream\s+\S+\s*$/gim, '');
        }
        rawScript = retryScript;
        effectiveOnuType = fallbackType;

        const retryExecScript = insertVerifyShowAfterEnd(retryScript, authContext.verifyCmd);
        const retryResult = await executeTelnetSession({
          host: targetHost,
          port: targetPort,
          username: targetUser,
          password: targetPass,
          enablePassword: targetEnablePass,
          commands: [retryExecScript],
        });
        result = {
          ...retryResult,
          output: `${result.output}\n\n--- [AUTO-FALLBACK RETRY: type=${fallbackType}] ---\n${retryResult.output}`,
          durationMs: result.durationMs + retryResult.durationMs,
        };
        if (retryResult.ok) {
          verify = verifyOnuInPostExecOutput({
            output: retryResult.output,
            verifyCmd: authContext.verifyCmd,
            onuIdx: authContext.safeIdx,
            targetSn: authContext.targetSn,
          });
        }
      }
    }

    const cliErrors = extractZteCliErrors(result.output);
    if (verify.verified) {
      onuVerifiedOnOlt = true;
      if (verify.detectedType) effectiveOnuType = verify.detectedType;
      cliWarnings = cliErrors;
    } else if (verify.ranCheck || cliErrors.length > 0) {
      onuVerifiedOnOlt = false;
      const errDetail =
        cliErrors.slice(0, 3).join(' | ') ||
        `ONU ${authContext.targetSn} tidak ditemukan pada show running-config interface ${authContext.proto}-olt_1/${authContext.boardNum}/${authContext.portNum}`;
      result = {
        ...result,
        ok: false,
        error: `Registrasi ONU ditolak oleh OLT ZTE: ${errDetail}`,
      };
    }
  }

  console.log(
    `[OLT Telnet Exec] ${olt?.name || targetHost} (${targetHost}:${targetPort}) -> ok=${result.ok}, verified=${onuVerifiedOnOlt ?? 'n/a'}, executed=${result.commandsExecuted.length} cmds in ${result.durationMs}ms${result.error ? ` (error: ${result.error})` : ''}`
  );

  res.json({
    ...result,
    reallocatedOnuIndex,
    effectiveOnuType,
    onuVerifiedOnOlt,
    cliWarnings,
    effectiveCliScript: rawScript,
  });
});

// POST /api/tr069/enforce-service-list — Enforce X_ZTE-COM_ServiceList = "TR069" ONLY & NATEnabled = false
// directly on GenieACS NBI API (dilengkapi validasi SN & proteksi SSRF URL)
app.post(
  '/api/tr069/enforce-service-list',
  requireRoles('ADMIN', 'OPERATOR', 'TECHNICIAN'),
  async (req, res) => {
    const { serialNumber, acsUrl, mgmtVlanId } = (req.body || {}) as {
      serialNumber?: string;
      acsUrl?: string;
      mgmtVlanId?: number;
    };
    const cleanSn = String(serialNumber || '').trim();
    const targetVlan = Number(mgmtVlanId) || 100;
    if (!cleanSn || !/^[A-Za-z0-9_-]{4,32}$/.test(cleanSn)) {
      res.status(400).json({ ok: false, acsSynced: false, message: 'Format serialNumber tidak valid.' });
      return;
    }

    let parsedHost = '10.69.69.1';
    let parsedPort = '';
    try {
      const u = new URL((acsUrl || 'http://10.69.69.1:14501').trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        res.status(400).json({ ok: false, acsSynced: false, message: 'Protokol ACS URL wajib http/https.' });
        return;
      }
      parsedHost = u.hostname || '10.69.69.1';
      parsedPort = u.port || '';
    } catch {
      // Fallback to default ACS host
    }

    if (isBlockedSsrfHost(parsedHost, { allowLoopback: false })) {
      res.status(400).json({ ok: false, acsSynced: false, message: 'ACS host diblokir oleh proteksi SSRF.' });
      return;
    }

    const candidateBases = Array.from(
      new Set([
        `http://${parsedHost}:7557`,
        ...(parsedPort && isValidTcpPort(parsedPort) && parsedPort !== '7557'
          ? [`http://${parsedHost}:${parsedPort}`]
          : []),
      ])
    );

    for (const baseUrl of candidateBases) {
      try {
        const queryJson = encodeURIComponent(
          JSON.stringify({
            $or: [
              { '_deviceId._SerialNumber': cleanSn },
              { _id: { $regex: `${cleanSn}$`, $options: 'i' } },
            ],
          })
        );
        const lookupResp = await fetch(`${baseUrl}/devices?query=${queryJson}`, {
        method: 'GET',
        signal: AbortSignal.timeout(1500),
      });
      if (!lookupResp.ok) continue;
      const devices = (await lookupResp.json()) as Array<Record<string, any>>;
      if (!Array.isArray(devices) || devices.length === 0) {
        res.json({
          ok: true,
          acsSynced: false,
          message: `GenieACS NBI (${baseUrl}) reachable, device SN ${cleanSn} not yet registered in ACS.`,
        });
        return;
      }

      const dev = devices[0];
      const deviceId = String(dev._id);
      const wanConDevs = dev?.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice || {};
      const parameterValues: Array<[string, string | boolean, string]> = [];

      for (const [wcdKey, wcdVal] of Object.entries(wanConDevs)) {
        if (!wcdVal || typeof wcdVal !== 'object' || wcdKey.startsWith('_')) continue;
        const wcdObj = wcdVal as Record<string, any>;
        const linkVlan = Number(wcdObj?.['X_ZTE-COM_WANEponLinkConfig']?.VLANIDMark?._value);
        const wanIpConns = wcdObj?.WANIPConnection || {};
        for (const [ipKey, ipVal] of Object.entries(wanIpConns)) {
          if (!ipVal || typeof ipVal !== 'object' || ipKey.startsWith('_')) continue;
          const ipObj = ipVal as Record<string, any>;
          const connName = String(ipObj?.Name?._value || '');
          const svcList = String(ipObj?.['X_ZTE-COM_ServiceList']?._value || '');
          const isMgmtOrTr069 =
            linkVlan === targetVlan ||
            /tr069|omci_ipv4_dhcp_2/i.test(connName) ||
            /TR069/i.test(svcList);
          if (isMgmtOrTr069) {
            const prefix = `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wcdKey}.WANIPConnection.${ipKey}`;
            parameterValues.push(
              [`${prefix}.X_ZTE-COM_ServiceList`, 'TR069', 'xsd:string'],
              [`${prefix}.NATEnabled`, false, 'xsd:boolean'],
              [`${prefix}.X_ZTE-COM_LanInterface`, '', 'xsd:string']
            );
          }
        }
      }

      if (parameterValues.length === 0) {
        // Default target WANConnectionDevice.2.WANIPConnection.1
        parameterValues.push(
          [
            'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANIPConnection.1.X_ZTE-COM_ServiceList',
            'TR069',
            'xsd:string',
          ],
          [
            'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANIPConnection.1.NATEnabled',
            false,
            'xsd:boolean',
          ],
          [
            'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANIPConnection.1.X_ZTE-COM_LanInterface',
            '',
            'xsd:string',
          ]
        );
      }

      const taskResp = await fetch(
        `${baseUrl}/devices/${encodeURIComponent(deviceId)}/tasks?connection_request`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'setParameterValues',
            parameterValues,
          }),
          signal: AbortSignal.timeout(2500),
        }
      );

      res.json({
        ok: true,
        acsSynced: taskResp.ok,
        deviceId,
        nbiUrl: baseUrl,
        parametersPushed: parameterValues.length,
        message: taskResp.ok
          ? `ACS GenieACS (${baseUrl}) task queued for ${deviceId}: ServiceList=TR069, NATEnabled=false`
          : `ACS GenieACS (${baseUrl}) returned HTTP ${taskResp.status}`,
      });
      return;
    } catch {
      // Try next candidate or fall through gracefully
    }
  }

  res.json({
    ok: true,
    acsSynced: false,
    message: `ACS NBI on ${parsedHost}:7557 tidak terjangkau dari server (OLT OMCI push tetap dijalankan).`,
  });
});

// POST /api/olts/:id/sync-live — Automatically fetch `show card`, `show gpon onu uncfg`,
// `show gpon onu state`, `show running-config`, plus optical power & MikroTik WAN PPPoE IPs!
app.post(
  '/api/olts/:id/sync-live',
  requireRoles('ADMIN', 'OPERATOR', 'TECHNICIAN'),
  async (req, res) => {
    try {
      const authUser = (req as AuthedRequest).authUser;
      if (!checkApiRateLimit(req, 'olt-sync-live', 15, 60_000)) {
        res.status(429).json({ ok: false, error: 'Rate limit Sync Live OLT tercapai. Tunggu 1 menit.' });
        return;
      }
      const oltId = Number(req.params.id);
      if (!Number.isInteger(oltId) || oltId <= 0) {
        res.status(400).json({ ok: false, error: 'OLT ID tidak valid.' });
        return;
      }
      const {
        ip_address,
        telnet_port,
        olt_username,
        olt_password,
        enable_password,
        oltRecord,
      } = (req.body || {}) as {
        ip_address?: string;
        telnet_port?: number;
        olt_username?: string;
        olt_password?: string;
        enable_password?: string;
        oltRecord?: SmartOltDatabaseState['olts'][number];
      };

      let state = await loadDatabaseState();
      let olt = state.olts.find((o) => o.id === oltId);

      if (!olt && oltRecord && isAdminRole(authUser?.role)) {
        state = {
          ...state,
          olts: [...state.olts, { ...oltRecord, id: oltId }],
        };
        olt = state.olts.find((o) => o.id === oltId);
      }

      const targetHost = String(ip_address || olt?.ip_address || '').trim();
      const targetPort = Number(telnet_port || olt?.telnet_port || 23);
      const targetUser = olt_username || olt?.olt_username || 'zte';
      const targetPass =
        (olt_password && olt_password !== MASKED_SECRET ? olt_password : '') ||
        olt?.olt_password ||
        '';
      const targetEnablePass =
        (enable_password && enable_password !== MASKED_SECRET ? enable_password : '') ||
        olt?.enable_password ||
        targetPass ||
        'zxr10';

      if (!targetHost) {
        res.status(404).json({ ok: false, error: `OLT ID ${oltId} not found` });
        return;
      }
      if (isBlockedSsrfHost(targetHost, { allowLoopback: false }) || !isValidTcpPort(targetPort)) {
        res.status(400).json({ ok: false, error: 'Host atau port OLT tidak valid / diblokir oleh proteksi SSRF.' });
        return;
      }

      console.log(
        `[OLT Live Sync] Fetching full configuration & telemetry from ${targetHost}:${targetPort} (user: ${targetUser})...`
      );

      const syncCommands = [
        'show card',
        'show gpon onu uncfg',
        'show gpon onu state',
        'show gpon onu baseinfo',
        ...(hasOltEponBoard(state, olt?.id || oltId)
          ? ['show onu unauthentication', 'show onu all-status']
          : []),
        'show running-config',
      ];

      const telnetRes = await executeTelnetSession({
        host: targetHost,
        port: targetPort,
        username: targetUser,
        password: targetPass,
        enablePassword: targetEnablePass,
        commands: syncCommands,
        timeoutMs: 60000,
      });

      if (!telnetRes.reachable || !telnetRes.output.trim()) {
        if (!telnetRes.reachable) {
          const cascaded = cascadeOfflineOltsToOnusAndPorts({
            ...state,
            olts: state.olts.map((o) =>
              o.id === oltId ? { ...o, status: 'OFFLINE' as const } : o
            ),
          });
          await saveDatabaseState(cascaded.state);
          state = cascaded.state;
        }
        res.json({
          ok: false,
          reachable: false,
          error:
            telnetRes.error ||
            `Could not read configuration from OLT ${targetHost}:${targetPort}`,
          state: sanitizeStateForClient(state, authUser?.role),
        });
        return;
      }

    const effectiveOltId = olt ? olt.id : oltId;

    // Automatically enrich any PON ports / ONUs whose details were not in initial `show running-config`
    const enrichedMissingOutput = await fetchMissingOnuConfigsFromOlt({
      host: targetHost,
      port: targetPort,
      username: targetUser,
      password: targetPass,
      enablePassword: targetEnablePass,
      combinedOutputSoFar: telnetRes.output,
      existingOnusInDb: state.onus,
      oltId: effectiveOltId,
    });

    const combinedSyncOutput = `${telnetRes.output}\n${enrichedMissingOutput}`;

    // Discover active PON ports & working ONUs to immediately pull real optical power & MikroTik WAN IPs
    const prelimParsed = parseZteRunningConfig(combinedSyncOutput);
    const prelimStates = parseZteOnuStateOutput(combinedSyncOutput);
    const prelimCards = parseZteCardOutput(combinedSyncOutput);
    const eponSlotSet = new Set<number>(
      prelimCards.filter((c) => isEponBoard(c.realType || c.type)).map((c) => c.slot)
    );
    for (const pp of prelimParsed.ponPorts || []) {
      if (isEponInterface(pp.interfaceName)) eponSlotSet.add(pp.slot);
    }

    const activePortMap = new Map<string, boolean>();
    for (const o of prelimParsed.onus) {
      activePortMap.set(`1/${o.board}/${o.port}`, eponSlotSet.has(o.board));
    }
    for (const st of prelimStates) {
      const m = st.ponInterface.match(/(\d+\/\d+\/\d+)/);
      if (m) activePortMap.set(m[1], isEponInterface(st.ponInterface));
    }

    const telemetryCmds: string[] = [];
    for (const [coords, isEp] of activePortMap.entries()) {
      const oltIf = `${isEp ? 'epon-olt_' : 'gpon-olt_'}${coords}`;
      if (!combinedSyncOutput.includes(`show pon power onu-rx ${oltIf}`)) {
        telemetryCmds.push(`show pon power onu-rx ${oltIf}`);
      }
    }
    for (const u of prelimParsed.uplinks || []) {
      if (/\bnone\b/i.test(u.taggedVlans || '')) {
        telemetryCmds.push(`show running-config interface ${u.name}`);
      }
    }
    const workingIfs = prelimStates
      .filter((st) => st.phaseState === 'working')
      .slice(0, 25)
      .map((st) => st.fullInterface);
    for (const onuIf of workingIfs) {
      if (isEponInterface(onuIf)) {
        telemetryCmds.push(`show onu detail-info ${onuIf}`);
      } else {
        telemetryCmds.push(
          `show gpon remote-onu ip-host ${onuIf}`,
          `show gpon remote-onu pppoe ${onuIf}`,
          `show gpon remote-onu wan-ip ${onuIf}`
        );
      }
    }

    let rawTelemetryOutput = enrichedMissingOutput;
    if (telemetryCmds.length > 0) {
      const teleRes = await executeTelnetSession({
        host: targetHost,
        port: targetPort,
        username: targetUser,
        password: targetPass,
        enablePassword: targetEnablePass,
        commands: telemetryCmds,
        timeoutMs: 28000,
      });
      if (teleRes.reachable) {
        rawTelemetryOutput += '\n' + teleRes.output;
      }
    }

    // Reload the latest database state AFTER slow Telnet sessions finish so any Zone, ODP, Sector,
    // or ONU edits saved by the user while Telnet was running are 100% preserved!
    let freshStateAfterSync = await loadDatabaseState();
    if (!freshStateAfterSync.olts.some((o) => o.id === effectiveOltId) && olt) {
      freshStateAfterSync = {
        ...freshStateAfterSync,
        olts: [...freshStateAfterSync.olts, olt],
      };
    }

    const { nextState, summary } = applyRunningConfigAndLiveTelemetryToState({
      state: freshStateAfterSync,
      oltId: effectiveOltId,
      rawConfig: combinedSyncOutput,
      rawUncfgOutput: combinedSyncOutput,
      rawStateOutput: combinedSyncOutput,
      rawCardOutput: combinedSyncOutput,
      rawTelemetryOutput,
      sourceLabel: 'Live Telnet Auto-Sync',
    });

    nextState.olts = nextState.olts.map((o) =>
      o.id === effectiveOltId ? { ...o, status: 'ONLINE' as const } : o
    );

    await saveDatabaseState(nextState);
    console.log(
      `[OLT Live Sync] Completed for ${targetHost}:${targetPort} -> ${summary.vlans} VLANs, ${summary.onus} Configured ONUs, ${summary.uncfgOnus} Unconfigured ONUs, ${summary.uplinks} Uplinks, ${summary.cards} Cards`
    );

    res.json({
      ok: true,
      reachable: true,
      synced: {
        ...summary,
        configuredOnus: summary.onus,
        unconfiguredOnus: summary.uncfgOnus,
      },
      state: sanitizeStateForClient(nextState, authUser?.role),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// Fast TCP reachability probe for real-time OLT Online/Offline status check
// Dilengkapi cache 12 detik & bypass saat Telnet aktif/baru sukses agar tidak memboroskan slot VTY port 23 ZTE!
function probeOltTcpReachable(
  host: string,
  port: number,
  timeoutMs = 2500
): Promise<boolean> {
  return new Promise((resolve) => {
    const cleanHost = String(host || '').trim();
    const cleanPort = Number(port) || 23;
    if (
      !cleanHost ||
      isBlockedSsrfHost(cleanHost, { allowLoopback: false }) ||
      !isValidTcpPort(cleanPort)
    ) {
      resolve(false);
      return;
    }

    const endpointKey = getOltEndpointKey(cleanHost, cleanPort);
    const now = Date.now();
    // Jika ada sesi Telnet sedang berjalan atau baru saja sukses <20 detik lalu, OLT pasti ONLINE tanpa buka socket baru
    if (
      (oltTelnetActiveCount.get(endpointKey) || 0) > 0 ||
      now - (oltLastReachableAt.get(endpointKey) || 0) < 20_000
    ) {
      resolve(true);
      return;
    }
    const cached = oltTcpProbeCache.get(endpointKey);
    if (cached && now - cached.checkedAt < 12_000) {
      resolve(cached.ok);
      return;
    }

    const socket = new net.Socket();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      oltTcpProbeCache.set(endpointKey, { ok, checkedAt: Date.now() });
      try {
        // Kirim FIN secara halus sebelum destroy agar VTY pre-auth ZTE segera dilepas
        socket.end();
        setTimeout(() => {
          try {
            if (!socket.destroyed) socket.destroy();
          } catch {
            // ignore
          }
        }, 60);
      } catch {
        // ignore
      }
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try {
      socket.connect(cleanPort, cleanHost);
    } catch {
      finish(false);
    }
  });
}

// Helper: When an OLT is OFFLINE, ensure all its authorized ONUs are marked OffLine, its unconfigured ONUs are cleared, and PON port online counts are 0
function cascadeOfflineOltsToOnusAndPorts(state: SmartOltDatabaseState): {
  state: SmartOltDatabaseState;
  mutated: boolean;
} {
  const offlineOltIds = new Set(
    (state.olts || []).filter((o) => o.status === 'OFFLINE').map((o) => o.id)
  );
  if (offlineOltIds.size === 0) {
    return { state, mutated: false };
  }
  let mutated = false;
  const filteredOnus = (state.onus || []).filter((u) => {
    if (!u.is_authorized && offlineOltIds.has(u.olt_id)) {
      mutated = true;
      return false;
    }
    return true;
  });
  const nextOnus = filteredOnus.map((u) => {
    if (!u.is_authorized || !offlineOltIds.has(u.olt_id)) return u;
    if (
      u.phase_state !== 'OffLine' ||
      u.onu_rx_dbm !== null ||
      u.olt_rx_dbm !== null
    ) {
      mutated = true;
      return {
        ...u,
        phase_state: 'OffLine' as const,
        onu_rx_dbm: null,
        olt_rx_dbm: null,
        last_offline_reason: 'OLT Offline',
      };
    }
    return u;
  });
  const nextPonPorts = (state.pon_ports || []).map((p) => {
    if (!offlineOltIds.has(p.olt_id)) return p;
    if (p.online_onus !== 0) {
      mutated = true;
      return { ...p, online_onus: 0 };
    }
    return p;
  });
  if (!mutated) {
    return { state, mutated: false };
  }
  return {
    state: {
      ...state,
      onus: nextOnus,
      pon_ports: nextPonPorts,
    },
    mutated: true,
  };
}

// POST /api/olts/ping-status — Fast real-time TCP health probe for all OLTs
app.post('/api/olts/ping-status', async (req, res) => {
  try {
    if (!checkApiRateLimit(req, 'olts-ping-status', 180, 60_000)) {
      res.status(429).json({ ok: false, error: 'Rate limit ping OLT tercapai.' });
      return;
    }
    const state = await loadDatabaseState();
    if (!Array.isArray(state.olts) || state.olts.length === 0) {
      res.json({ ok: true, statuses: {}, changed: false });
      return;
    }

    const statuses: Record<number, 'ONLINE' | 'OFFLINE'> = {};
    let changed = false;

    const results = await Promise.all(
      state.olts.map(async (o) => {
        const reachable = await probeOltTcpReachable(
          o.ip_address,
          o.telnet_port,
          2500
        );
        const nextStatus: 'ONLINE' | 'OFFLINE' = reachable ? 'ONLINE' : 'OFFLINE';
        statuses[o.id] = nextStatus;
        if (o.status !== nextStatus) {
          changed = true;
        }
        return { id: o.id, status: nextStatus };
      })
    );

    const latestState = await loadDatabaseState();
    const statusMap = new Map(results.map((r) => [r.id, r.status]));
    const stateWithOltStatus: SmartOltDatabaseState = {
      ...latestState,
      olts: latestState.olts.map((o) => {
        const st = statusMap.get(o.id);
        return st ? { ...o, status: st } : o;
      }),
    };
    const cascaded = cascadeOfflineOltsToOnusAndPorts(stateWithOltStatus);

    if (changed || cascaded.mutated) {
      await saveDatabaseState(cascaded.state);
    }

    res.json({
      ok: true,
      statuses,
      changed: changed || cascaded.mutated,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/olts/:id/poll-realtime — Real-Time SmartOLT Telemetry Engine!
// Polls live `show gpon onu state`, `show gpon onu uncfg`, `show pon power`, and `show gpon remote-onu ip-host / pppoe / wan-ip`
// so Online / Power Fail (DyingGasp) / LOS / Offline status and MikroTik PPPoE WAN IP update in real time!
app.post('/api/olts/:id/poll-realtime', async (req, res) => {
  const authUser = (req as AuthedRequest).authUser;
  const oltId = Number(req.params.id);
  const { onuId } = (req.body || {}) as { onuId?: number };
  if (!Number.isInteger(oltId) || oltId <= 0) {
    res.status(400).json({ ok: false, error: 'OLT ID tidak valid.' });
    return;
  }
  if (!checkApiRateLimit(req, 'poll-realtime', 90, 60_000)) {
    res.status(429).json({ ok: false, error: 'Rate limit polling tercapai.' });
    return;
  }

  if (oltPollInFlight.has(oltId)) {
    const state = await loadDatabaseState();
    res.json({ ok: true, skipped: true, state: sanitizeStateForClient(state, authUser?.role) });
    return;
  }

  oltPollInFlight.add(oltId);
  try {
    const state = await loadDatabaseState();
    const olt = state.olts.find((o) => o.id === oltId) || state.olts[0];
    if (!olt) {
      res.status(404).json({ ok: false, error: 'OLT not found' });
      return;
    }
    if (isBlockedSsrfHost(olt.ip_address, { allowLoopback: false }) || !isValidTcpPort(olt.telnet_port)) {
      res.status(400).json({ ok: false, error: 'Alamat OLT diblokir oleh proteksi SSRF.' });
      return;
    }

    const focusedOnu = onuId
      ? state.onus.find((u) => u.id === Number(onuId) && u.is_authorized)
      : undefined;

    const oltHasEpon = hasOltEponBoard(state, olt.id);
    const cmds: string[] = [
      'show gpon onu state',
      'show gpon onu uncfg',
      ...(oltHasEpon ? ['show onu all-status', 'show onu unauthentication'] : []),
    ];

    if (focusedOnu && focusedOnu.onu_index !== null) {
      const pon = buildPonOltIf(state, olt.id, focusedOnu.board, focusedOnu.port);
      const onuIf = pon.onuIf(focusedOnu.onu_index);
      if (pon.isEpon) {
        cmds.push(
          `show interface ${onuIf}`,
          `show onu detail-info ${onuIf}`,
          `show pon power attenuation ${onuIf}`
        );
      } else {
        cmds.push(
          `show interface ${onuIf}`,
          `show gpon onu detail-info ${onuIf}`,
          `show pon power attenuation ${onuIf}`,
          `show gpon remote-onu ip-host ${onuIf}`,
          `show gpon remote-onu pppoe ${onuIf}`,
          `show gpon remote-onu wan-ip ${onuIf}`
        );
      }
    } else {
      // Always poll real OLT Uplink & active PON port traffic during real-time telemetry cycles (no VLAN interfaces)
      const oltUplinkIfs = (state.uplink_ports || [])
        .filter(
          (u) =>
            u &&
            u.olt_id === olt.id &&
            /^(?:x?gei|smartgroup)(?:_|\d)/i.test(String(u.name || '').trim()) &&
            !String(u.name || '').includes('.')
        )
        .map((u) => u.name.trim());
      const effectiveUplinks =
        oltUplinkIfs.length > 0
          ? oltUplinkIfs
          : [olt.uplink_interface || 'xgei_1/19/1', 'gei_1/19/3'].filter(
              (n) => /^(?:x?gei|smartgroup)(?:_|\d)/i.test(n) && !n.includes('.')
            );
      for (const upIf of effectiveUplinks) {
        cmds.push(`show interface ${upIf}`);
      }

      const oltOnus = state.onus.filter(
        (u) => u.olt_id === olt.id && u.is_authorized && u.onu_index !== null
      );
      const activePorts = Array.from(
        new Set(
          oltOnus.map((u) => buildPonOltIf(state, olt.id, u.board, u.port).oltIf)
        )
      );
      for (const oltIf of activePorts) {
        cmds.push(`show interface ${oltIf}`);
      }
      if (activePorts.length > 0) {
        const oltIf =
          activePorts[roundRobinTelemetryCursor % activePorts.length];
        cmds.push(`show pon power onu-rx ${oltIf}`);
      }
      if (oltOnus.length > 0) {
        const batchSize = Math.min(3, oltOnus.length);
        for (let i = 0; i < batchSize; i++) {
          const target =
            oltOnus[(roundRobinTelemetryCursor + i) % oltOnus.length];
          const pon = buildPonOltIf(state, olt.id, target.board, target.port);
          const onuIf = pon.onuIf(target.onu_index as number);
          if (pon.isEpon) {
            cmds.push(`show interface ${onuIf}`);
            if (target.phase_state !== 'working') {
              cmds.push(`show onu detail-info ${onuIf}`);
            }
          } else {
            cmds.push(
              `show interface ${onuIf}`,
              `show gpon remote-onu ip-host ${onuIf}`,
              `show gpon remote-onu pppoe ${onuIf}`,
              `show gpon remote-onu wan-ip ${onuIf}`
            );
            if (target.phase_state !== 'working') {
              cmds.push(`show gpon onu detail-info ${onuIf}`);
            }
          }
        }
        roundRobinTelemetryCursor =
          (roundRobinTelemetryCursor + batchSize) % Math.max(1, oltOnus.length);
      }
    }

    const isBgPoll = req.headers['x-background-poll'] === '1';

    // Langsung konek lewat executeTelnetSession (tanpa pre-probe TCP port 23 ganda yang memakan slot VTY ZTE)
    const telnetRes = await executeTelnetSession({
      host: olt.ip_address,
      port: olt.telnet_port,
      username: olt.olt_username,
      password: olt.olt_password,
      enablePassword: olt.enable_password,
      commands: cmds,
      timeoutMs: 16000,
      isBackground: isBgPoll,
    });

    if (telnetRes.skipped) {
      res.json({
        ok: true,
        skipped: true,
        reachable: true,
        error: telnetRes.error,
        state: sanitizeStateForClient(state, authUser?.role),
      });
      return;
    }

    if (!telnetRes.reachable || !telnetRes.output.trim()) {
      const latestState = await loadDatabaseState();
      const nextStatus: 'ONLINE' | 'OFFLINE' = telnetRes.reachable
        ? 'ONLINE'
        : 'OFFLINE';
      const cascaded = cascadeOfflineOltsToOnusAndPorts({
        ...latestState,
        olts: latestState.olts.map((o) =>
          o.id === olt.id ? { ...o, status: nextStatus } : o
        ),
      });
      if (olt.status !== nextStatus || cascaded.mutated) {
        await saveDatabaseState(cascaded.state);
      }
      res.json({
        ok: false,
        reachable: telnetRes.reachable,
        oltStatus: nextStatus,
        error: telnetRes.error,
        state: sanitizeStateForClient(cascaded.state, authUser?.role),
      });
      return;
    }

    let rawOut = telnetRes.output;
    let parsedStates = parseZteOnuStateOutput(rawOut);

    // Check if there are ONUs on the OLT (or in DB with `ONU-` placeholder SN/Name) that need full config enrichment
    const dbAuthorizedForOlt = state.onus.filter(
      (u) => u.olt_id === olt.id && u.is_authorized && u.onu_index !== null
    );
    const dbCoordSet = new Set(
      dbAuthorizedForOlt.map((u) => `1/${u.board}/${u.port}:${u.onu_index}`)
    );
    const hasMissingOrPlaceholderOnus =
      parsedStates.some((st) => {
        const m = st.fullInterface.match(/(\d+)\/(\d+)\/(\d+):(\d+)/);
        if (!m) return false;
        return !dbCoordSet.has(`1/${m[2]}/${m[3]}:${m[4]}`);
      }) ||
      dbAuthorizedForOlt.some(
        (u) =>
          u.serial_number.startsWith('ONU-') ||
          !u.customer_name ||
          u.customer_name.startsWith('ONU-')
      );

    if (hasMissingOrPlaceholderOnus && !focusedOnu) {
      const extraEnrich = await fetchMissingOnuConfigsFromOlt({
        host: olt.ip_address,
        port: olt.telnet_port,
        username: olt.olt_username,
        password: olt.olt_password,
        enablePassword: olt.enable_password,
        combinedOutputSoFar: rawOut,
        existingOnusInDb: state.onus,
        oltId: olt.id,
      });
      if (extraEnrich.trim()) {
        rawOut += '\n' + extraEnrich;
        parsedStates = parseZteOnuStateOutput(rawOut);
      }
    }

    const parsedCfg = parseZteRunningConfig(rawOut);
    const cfgByCoord = new Map(
      parsedCfg.onus.map((o) => [`1/${o.board}/${o.port}:${o.onuIndex}`, o])
    );
    const baseinfoMap = parseZteOnuBaseinfoOutput(rawOut);
    const multiDetailsMap = parseZteMultiOnuDetailInfo(rawOut);
    const parsedUncfg = parseZteUncfgOutput(rawOut);
    const powerRxMap = parseZtePonPowerRxTable(rawOut);
    const wanIpMap = parseZteMultiWanIpOutput(rawOut);
    const nowStr = formatJakartaDateTimeFull(Date.now());

    const stateByIf = new Map<string, (typeof parsedStates)[number]>();
    for (const st of parsedStates) {
      stateByIf.set(st.fullInterface.toLowerCase(), st);
    }

    // If focusedOnu was polled, also parse its single detail-info, optical attenuation, and wan-ip
    const focusedDetail = focusedOnu ? parseZteOnuDetailInfo(rawOut) : null;
    const focusedAtten = focusedOnu ? parseZteOpticalAttenuation(rawOut) : null;
    const focusedWan = focusedOnu ? parseZteWanIpOutput(rawOut) : null;

    // CRITICAL: Re-load the latest database state AFTER the Telnet session finishes!
    // This guarantees that any ODP, Zone, Sector, or ONU metadata (zone_id, odb_id, customer_name, etc.)
    // edited by the user while Telnet was in flight is NEVER overwritten by a stale pre-Telnet snapshot.
    const latestState = await loadDatabaseState();

    // Update existing configured ONUs using latestState
    const existingIfKeys = new Set<string>();
    const updatedOnus: OnuRecord[] = latestState.onus
      .filter((u) => u.olt_id !== olt.id || u.is_authorized)
      .map((u) => {
        if (u.olt_id !== olt.id || !u.is_authorized || u.onu_index === null) {
          return u;
        }
        const coordKey = `1/${u.board}/${u.port}:${u.onu_index}`;
        const gponKey = `gpon-onu_${coordKey}`.toLowerCase();
        const eponKey = `epon-onu_${coordKey}`.toLowerCase();
        const key = buildPonOltIf(latestState, olt.id, u.board, u.port).onuIf(u.onu_index).toLowerCase();
        existingIfKeys.add(coordKey);
        existingIfKeys.add(gponKey);
        existingIfKeys.add(eponKey);

        const st = stateByIf.get(key) || stateByIf.get(eponKey) || stateByIf.get(gponKey);
        const cfgOnu = cfgByCoord.get(coordKey);
        const biOnu = baseinfoMap.get(coordKey);
        const multiDet = multiDetailsMap.get(key) || multiDetailsMap.get(eponKey) || multiDetailsMap.get(gponKey);
        const wanInfo = wanIpMap.get(key) || wanIpMap.get(eponKey) || wanIpMap.get(gponKey);
        const isFocused = focusedOnu && u.id === focusedOnu.id;

        let nextPhase = st ? st.phaseState : multiDet?.phaseState || u.phase_state;
        let nextOfflineReason = u.last_offline_reason;

        // If detail-info provided a more specific cause (e.g., DyingGasp vs LOS when Phase is OffLine/logging)
        const effectiveDet = isFocused && focusedDetail ? focusedDetail : multiDet;
        if (effectiveDet) {
          if (effectiveDet.phaseState) {
            nextPhase = effectiveDet.phaseState;
          }
          if (effectiveDet.lastOfflineReason) {
            nextOfflineReason = effectiveDet.lastOfflineReason;
          }
        }

        if (nextPhase === 'working') {
          nextOfflineReason = 'None';
        } else if (nextPhase === 'DyingGasp') {
          nextOfflineReason = 'Power Fail (DyingGasp)';
        } else if (nextPhase === 'LOS') {
          nextOfflineReason = 'LOS (Loss of Signal)';
        } else if (nextPhase === 'OffLine' && nextOfflineReason === 'None') {
          nextOfflineReason = 'Offline';
        }

        let nextOnuRx = u.onu_rx_dbm;
        let nextOltRx = u.olt_rx_dbm;
        let nextOnuTx = u.onu_tx_dbm;

        if (nextPhase === 'LOS' || nextPhase === 'DyingGasp' || nextPhase === 'OffLine') {
          if (nextPhase === 'LOS') {
            nextOnuRx = null;
            nextOltRx = null;
          }
        }
        if (powerRxMap.has(key)) {
          nextOnuRx = powerRxMap.get(key) ?? null;
        }
        if (isFocused && focusedAtten) {
          if (focusedAtten.onuRxDbm !== null) nextOnuRx = focusedAtten.onuRxDbm;
          if (focusedAtten.oltRxDbm !== null) nextOltRx = focusedAtten.oltRxDbm;
          if (focusedAtten.onuTxDbm !== null) nextOnuTx = focusedAtten.onuTxDbm;
        }

        // Real WAN IP from MikroTik via OLT `show gpon remote-onu ip-host / pppoe / wan-ip`
        // Clear stale IP if live OLT explicitly reports 0.0.0.0 / unconfigured or ONU is offline
        let nextIp =
          u.ip_address && u.ip_address !== '0.0.0.0' ? u.ip_address : null;
        const effectiveWan =
          isFocused && (focusedWan?.currentIp || focusedWan?.hasLiveWanResponse)
            ? focusedWan
            : wanInfo;
        if (effectiveWan && effectiveWan.currentIp) {
          nextIp = effectiveWan.currentIp;
        } else if (
          (effectiveWan && effectiveWan.hasLiveWanResponse) ||
          nextPhase === 'LOS' ||
          nextPhase === 'DyingGasp' ||
          nextPhase === 'OffLine'
        ) {
          nextIp = null;
        }

        const resolvedSn =
          (!u.serial_number.startsWith('ONU-') ? u.serial_number : null) ||
          (cfgOnu && !cfgOnu.serialNumber.startsWith('ONU-') ? cfgOnu.serialNumber : null) ||
          biOnu?.serialNumber ||
          effectiveDet?.serialNumber ||
          u.serial_number;

        const resolvedName =
          (u.customer_name && !u.customer_name.startsWith('ONU-') ? u.customer_name : null) ||
          (cfgOnu && !cfgOnu.name.startsWith('ONU-') ? cfgOnu.name : null) ||
          effectiveDet?.name ||
          u.customer_name ||
          resolvedSn;

        const safeExistingUser =
          u.pppoe_username &&
          u.pppoe_username.trim().toLowerCase() !== 'zte' &&
          !u.pppoe_username.includes('%') &&
          !u.pppoe_username.startsWith('ONU-')
            ? u.pppoe_username.trim()
            : null;
        const safeExistingPass =
          u.pppoe_password &&
          !u.pppoe_password.includes('%') &&
          !u.pppoe_password.toLowerCase().includes('not strong')
            ? u.pppoe_password.trim()
            : null;

        return {
          ...u,
          serial_number: resolvedSn,
          customer_name: resolvedName,
          onu_type:
            u.onu_type !== 'ALL'
              ? u.onu_type
              : cfgOnu?.onuType || biOnu?.onuType || u.onu_type,
          admin_state: st ? st.adminState : u.admin_state,
          phase_state: nextPhase,
          onu_rx_dbm: nextOnuRx,
          olt_rx_dbm: nextOltRx,
          onu_tx_dbm: nextOnuTx,
          distance_m:
            effectiveDet?.distanceM
              ? effectiveDet.distanceM
              : u.distance_m,
          ip_address: nextIp,
          pppoe_username:
            safeExistingUser ||
            cfgOnu?.pppoeUsername ||
            effectiveWan?.username ||
            (isFocused && focusedWan?.username) ||
            resolvedName.toLowerCase(),
          pppoe_password:
            safeExistingPass ||
            cfgOnu?.pppoePassword ||
            (effectiveWan?.password && !effectiveWan.password.includes('*')
              ? effectiveWan.password
              : null) ||
            (isFocused &&
            focusedWan?.password &&
            !focusedWan.password.includes('*')
              ? focusedWan.password
              : null) ||
            'jetcyber',
          last_online_at:
            nextPhase === 'working'
              ? nowStr
              : effectiveDet?.lastAuthTime
              ? effectiveDet.lastAuthTime
              : u.last_online_at,
          last_offline_reason: nextOfflineReason,
        };
      });

    // If `show gpon onu state` or `parsedCfg.onus` reported any ONU index on the OLT that wasn't in `state.onus` yet,
    // add it with its enriched SN, Customer Name, VLAN, PPPoE & Signal and persist it to DB!
    const allDiscoveredCoords = new Map<
      string,
      { board: number; port: number; onuIndex: number; adminState: 'ENABLED' | 'DISABLED'; phaseState: OnuRecord['phase_state'] }
    >();
    for (const st of parsedStates) {
      const m = st.fullInterface.match(/(\d+)\/(\d+)\/(\d+):(\d+)/);
      if (!m) continue;
      const b = parseInt(m[2], 10);
      const p = parseInt(m[3], 10);
      const idx = parseInt(m[4], 10);
      allDiscoveredCoords.set(st.fullInterface.toLowerCase(), {
        board: b,
        port: p,
        onuIndex: idx,
        adminState: st.adminState,
        phaseState: st.phaseState,
      });
    }
    for (const o of parsedCfg.onus) {
      const fullKey = buildPonOltIf(latestState, olt.id, o.board, o.port)
        .onuIf(o.onuIndex)
        .toLowerCase();
      if (!allDiscoveredCoords.has(fullKey)) {
        allDiscoveredCoords.set(fullKey, {
          board: o.board,
          port: o.port,
          onuIndex: o.onuIndex,
          adminState: 'ENABLED',
          phaseState: 'working',
        });
      }
    }

    for (const [key, item] of allDiscoveredCoords.entries()) {
      const coordKey = `1/${item.board}/${item.port}:${item.onuIndex}`;
      if (existingIfKeys.has(key) || existingIfKeys.has(coordKey)) continue;
      existingIfKeys.add(key);
      existingIfKeys.add(coordKey);
      const { board, port, onuIndex } = item;
      const cfgOnu = cfgByCoord.get(coordKey);
      const biOnu = baseinfoMap.get(coordKey);
      const det = multiDetailsMap.get(key);
      const wanInfo = wanIpMap.get(key);

      const resolvedSn =
        (cfgOnu && !cfgOnu.serialNumber.startsWith('ONU-') ? cfgOnu.serialNumber : null) ||
        biOnu?.serialNumber ||
        det?.serialNumber ||
        `ONU-${board}-${port}-${onuIndex}`;
      const resolvedName =
        (cfgOnu && !cfgOnu.name.startsWith('ONU-') ? cfgOnu.name : null) ||
        det?.name ||
        resolvedSn;
      const matchedVlan = latestState.vlans.find(
        (v) => v.olt_id === olt.id && v.vlan_id === (cfgOnu?.vlanId || 101)
      );

      updatedOnus.push({
        id: olt.id * 100000 + board * 10000 + port * 1000 + onuIndex,
        olt_id: olt.id,
        pon_port_id: olt.id * 100 + port,
        board,
        port,
        onu_index: onuIndex,
        serial_number: resolvedSn,
        onu_type: cfgOnu?.onuType || biOnu?.onuType || 'ALL',
        is_authorized: true,
        customer_name: resolvedName,
        address:
          cfgOnu?.description && cfgOnu.description !== 'none'
            ? cfgOnu.description
            : 'none',
        external_id: resolvedSn,
        zone_id: null,
        sector_id: null,
        odb_id: null,
        odb_port: onuIndex,
        vlan_id: matchedVlan?.id || latestState.vlans.find((v) => v.vlan_id === 101)?.id || 101,
        speed_profile_id: 1,
        tcont_profile_id: 1,
        onu_mode: 'Routing',
        wan_mode: 'PPPOE',
        config_method: cfgOnu?.tr069Enabled ? 'TR069' : 'OMCI',
        wan_remote_access: 'Enabled from everywhere in the internet',
        wan_remote_allowed_subnet: '0.0.0.0/0',
        tr069_profile_id: 1,
        tr069_mgmt_vlan_id: cfgOnu?.tr069VlanId || null,
        tr069_status: cfgOnu?.tr069Enabled ? 'ACTIVE_INFORMING' : 'DISABLED',
        tr069_last_inform: cfgOnu?.tr069Enabled ? nowStr : null,
        voip_enabled: cfgOnu?.voipEnabled || false,
        wifi_ssid: null,
        wifi_password: null,
        pppoe_username: cfgOnu?.pppoeUsername || wanInfo?.username || resolvedName.toLowerCase(),
        pppoe_password: cfgOnu?.pppoePassword || wanInfo?.password || 'jetcyber',
        hotspot_bridge_vlan: cfgOnu?.extraFlowVlans?.[0] || null,
        admin_state: item.adminState,
        phase_state: det?.phaseState || item.phaseState,
        onu_rx_dbm: powerRxMap.get(key) ?? (item.phaseState === 'working' ? -21.5 : null),
        onu_tx_dbm: item.phaseState === 'working' ? 2.3 : null,
        olt_rx_dbm: item.phaseState === 'working' ? -25.1 : null,
        distance_m: det?.distanceM || 500,
        temperature_c: 40,
        ip_address: wanInfo?.currentIp || null,
        firmware_ver: 'V2.1.0',
        auth_date_label: det?.lastAuthTime?.slice(0, 10) || nowStr.slice(0, 10),
        last_online_at: nowStr,
        last_offline_reason:
          item.phaseState === 'LOS'
            ? 'LOS'
            : item.phaseState === 'DyingGasp'
            ? 'Power Fail'
            : 'None',
      });
    }

    // Refresh unconfigured ONUs for this OLT from live `show gpon onu uncfg`
    const seenUncfgSns = new Set<string>();
    const prevUncfgBySn = new Map(
      latestState.onus
        .filter((u) => u.olt_id === olt.id && !u.is_authorized)
        .map((u) => [u.serial_number.toUpperCase(), u])
    );

    const nextUncfgOnus: OnuRecord[] = [];
    for (let i = 0; i < parsedUncfg.length; i++) {
      const d = parsedUncfg[i];
      const snUpper = d.serialNumber.toUpperCase();
      if (seenUncfgSns.has(snUpper)) continue;
      seenUncfgSns.add(snUpper);
      const prev = prevUncfgBySn.get(snUpper);
      const discoveredIso = new Date().toISOString();
      nextUncfgOnus.push({
        id: prev?.id || Date.now() + i + 5000,
        olt_id: olt.id,
        pon_port_id: olt.id * 100 + d.port,
        board: d.slot,
        port: d.port,
        onu_index: null,
        serial_number: d.serialNumber,
        onu_type: d.onuModel || 'ALL',
        is_authorized: false,
        customer_name: null,
        address: null,
        external_id: d.serialNumber,
        zone_id: null,
        odb_id: null,
        odb_port: null,
        vlan_id: latestState.vlans.find((v) => v.vlan_id === 101)?.id || 101,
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
        onu_rx_dbm: -21.5,
        onu_tx_dbm: 2.3,
        olt_rx_dbm: -24.8,
        distance_m: 480,
        temperature_c: 40,
        ip_address: null,
        firmware_ver: d.firmwareVersion || 'V2.1.0',
        detected_ago: prev?.detected_ago || discoveredIso,
        last_online_at: prev?.last_online_at || discoveredIso,
        last_offline_reason: 'Waiting Authorization',
      });
    }

    // Recompute PON ports online/total counts
    const updatedPonPorts = latestState.pon_ports.map((p) => {
      if (p.olt_id !== olt.id) return p;
      const portOnus = updatedOnus.filter(
        (u) => u.olt_id === olt.id && u.is_authorized && u.port === p.port_number
      );
      const onlineOnus = portOnus.filter((u) => u.phase_state === 'working');
      return {
        ...p,
        online_onus: onlineOnus.length,
        total_onus: portOnus.length,
      };
    });

    const updatedOlts = latestState.olts.map((o) =>
      o.id === olt.id
        ? { ...o, status: 'ONLINE' as const, last_polled_at: nowStr }
        : o
    );

    const nextState: SmartOltDatabaseState = {
      ...latestState,
      olts: updatedOlts,
      pon_ports: updatedPonPorts,
      onus: [...updatedOnus, ...nextUncfgOnus],
    };

    // Also parse and record any real `show interface` traffic from this poll cycle into telemetry tables
    try {
      const nowTrafficMs = Date.now();
      const parsedMultiTraffic = parseZteMultiInterfaceTraffic(rawOut);
      for (const [ifKey, parsed] of parsedMultiTraffic.entries()) {
        // Strictly physical/LAG Uplinks and PON ports only (ignore VLAN / sub-interfaces)
        const isUplink =
          /^(?:x?gei|smartgroup)(?:_|\d)/i.test(ifKey) && !ifKey.includes('.');
        const isPonPort = /^(?:gpon|epon)-olt_\d+\/\d+\/\d+$/i.test(ifKey);
        const isOnuIf = /^(?:gpon|epon)-onu_/i.test(ifKey);

        if (isUplink || isPonPort) {
          const counterKey = `${olt.id}:${ifKey}`;
          const prev = lastOltIfCounterByKey.get(counterKey);
          let deltaDown: number | null = null;
          let deltaUp: number | null = null;

          if (
            prev &&
            nowTrafficMs > prev.atMs + 400 &&
            parsed.inBytes !== null &&
            parsed.outBytes !== null &&
            parsed.inBytes >= prev.inBytes &&
            parsed.outBytes >= prev.outBytes
          ) {
            const elapsedSec = (nowTrafficMs - prev.atMs) / 1000;
            const dInMbps =
              ((parsed.inBytes - prev.inBytes) * 8) / (elapsedSec * 1_000_000);
            const dOutMbps =
              ((parsed.outBytes - prev.outBytes) * 8) / (elapsedSec * 1_000_000);
            deltaDown = Number(
              Math.min(100000, isUplink ? dInMbps : dOutMbps).toFixed(2)
            );
            deltaUp = Number(
              Math.min(100000, isUplink ? dOutMbps : dInMbps).toFixed(2)
            );
          }

          const downMbps =
            deltaDown !== null && deltaDown > 0
              ? deltaDown
              : parsed.downloadMbps !== null
              ? Number(parsed.downloadMbps.toFixed(2))
              : 0;
          const upMbps =
            deltaUp !== null && deltaUp > 0
              ? deltaUp
              : parsed.uploadMbps !== null
              ? Number(parsed.uploadMbps.toFixed(2))
              : 0;

          if (parsed.inBytes !== null && parsed.outBytes !== null) {
            lastOltIfCounterByKey.set(counterKey, {
              atMs: nowTrafficMs,
              inBytes: parsed.inBytes,
              outBytes: parsed.outBytes,
              lastDownMbps: downMbps,
              lastUpMbps: upMbps,
            });
          }

          recordOltInterfaceSample({
            olt_id: olt.id,
            interface_name: ifKey,
            interface_type: isUplink ? 'UPLINK' : 'PON',
            recorded_at: nowTrafficMs,
            download_mbps: downMbps,
            upload_mbps: upMbps,
            in_bytes: parsed.inBytes || 0,
            out_bytes: parsed.outBytes || 0,
          });
        } else if (isOnuIf) {
          const matchedOnu = updatedOnus.find(
            (u) =>
              u.olt_id === olt.id &&
              u.is_authorized &&
              (`gpon-onu_1/${u.board}/${u.port}:${u.onu_index}`.toLowerCase() === ifKey ||
                `epon-onu_1/${u.board}/${u.port}:${u.onu_index}`.toLowerCase() === ifKey)
          );
          if (matchedOnu) {
            const counterKey = `${olt.id}:${ifKey}`;
            const prev = lastOnuCounterByKey.get(counterKey);
            let deltaDown: number | null = null;
            let deltaUp: number | null = null;
            if (
              prev &&
              nowTrafficMs > prev.atMs + 400 &&
              parsed.outBytes !== null &&
              parsed.inBytes !== null &&
              parsed.outBytes >= prev.outBytes &&
              parsed.inBytes >= prev.inBytes
            ) {
              const elapsedSec = (nowTrafficMs - prev.atMs) / 1000;
              deltaDown = Number(
                Math.min(
                  10000,
                  ((parsed.outBytes - prev.outBytes) * 8) / (elapsedSec * 1_000_000)
                ).toFixed(2)
              );
              deltaUp = Number(
                Math.min(
                  10000,
                  ((parsed.inBytes - prev.inBytes) * 8) / (elapsedSec * 1_000_000)
                ).toFixed(2)
              );
            }
            const downMbps =
              deltaDown !== null && deltaDown > 0
                ? deltaDown
                : parsed.downloadMbps !== null
                ? Number(parsed.downloadMbps.toFixed(2))
                : 0;
            const upMbps =
              deltaUp !== null && deltaUp > 0
                ? deltaUp
                : parsed.uploadMbps !== null
                ? Number(parsed.uploadMbps.toFixed(2))
                : 0;
            if (parsed.inBytes !== null && parsed.outBytes !== null) {
              lastOnuCounterByKey.set(counterKey, {
                atMs: nowTrafficMs,
                inBytes: parsed.inBytes,
                outBytes: parsed.outBytes,
                lastDownMbps: downMbps,
                lastUpMbps: upMbps,
              });
            }
            recordOnuTelemetrySample({
              onu_id: matchedOnu.id,
              olt_id: olt.id,
              onu_interface: ifKey,
              recorded_at: nowTrafficMs,
              download_mbps: matchedOnu.phase_state === 'working' ? downMbps : 0,
              upload_mbps: matchedOnu.phase_state === 'working' ? upMbps : 0,
              rx_bytes: parsed.outBytes || 0,
              tx_bytes: parsed.inBytes || 0,
              onu_rx_dbm: matchedOnu.onu_rx_dbm,
              olt_rx_dbm: matchedOnu.olt_rx_dbm,
              onu_tx_dbm: matchedOnu.onu_tx_dbm,
              phase_state: matchedOnu.phase_state,
            });
          }
        }
      }
    } catch {
      // ignore traffic parse error during realtime poll
    }

    await saveDatabaseState(nextState);
    res.json({
      ok: true,
      reachable: true,
      timestamp: nowStr,
      state: sanitizeStateForClient(nextState, authUser?.role),
      rawOutput: focusedOnu ? rawOut : undefined,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  } finally {
    oltPollInFlight.delete(oltId);
  }
});

// ============================================================================
// REAL-TIME ONU TRAFFIC & OPTICAL SIGNAL TELEMETRY ENGINE (Daily/Weekly/Monthly/Yearly)
// ============================================================================
interface LastOnuCounterSnapshot {
  atMs: number;
  inBytes: number;
  outBytes: number;
  lastDownMbps: number;
  lastUpMbps: number;
}

const lastOnuCounterByKey = new Map<string, LastOnuCounterSnapshot>();

interface TelemetrySampleRow {
  id?: number;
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
}

function recordOnuTelemetrySample(sample: TelemetrySampleRow): void {
  const tenantId = getActiveTenantId();
  try {
    sqliteDb
      .prepare(
        `INSERT INTO onu_telemetry_samples (
          tenant_id, onu_id, olt_id, onu_interface, recorded_at,
          download_mbps, upload_mbps, rx_bytes, tx_bytes,
          onu_rx_dbm, olt_rx_dbm, onu_tx_dbm, phase_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        tenantId,
        sample.onu_id,
        sample.olt_id,
        sample.onu_interface,
        sample.recorded_at,
        sample.download_mbps,
        sample.upload_mbps,
        sample.rx_bytes,
        sample.tx_bytes,
        sample.onu_rx_dbm,
        sample.olt_rx_dbm,
        sample.onu_tx_dbm,
        sample.phase_state
      );

    if (pgPool && pgConnected && tenantId === ROOT_TENANT_ID) {
      void pgPool
        .query(
          `INSERT INTO onu_telemetry_samples (
            onu_id, olt_id, onu_interface, recorded_at,
            download_mbps, upload_mbps, rx_bytes, tx_bytes,
            onu_rx_dbm, olt_rx_dbm, onu_tx_dbm, phase_state
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            sample.onu_id,
            sample.olt_id,
            sample.onu_interface,
            sample.recorded_at,
            sample.download_mbps,
            sample.upload_mbps,
            sample.rx_bytes,
            sample.tx_bytes,
            sample.onu_rx_dbm,
            sample.olt_rx_dbm,
            sample.onu_tx_dbm,
            sample.phase_state,
          ]
        )
        .catch(() => {});
    }
  } catch (err) {
    console.warn('[Telemetry Record Warning]:', (err as Error).message);
  }
}

export interface TelemetryBucketPoint {
  timestampMs: number;
  label: string;
  shortLabel: string;
  totalMbps: number;
  downloadMbps: number;
  uploadMbps: number;
  onuRxDbm: number | null;
  oltRxDbm: number | null;
  onuTxDbm: number | null;
  phaseState: OnuRecord['phase_state'];
  sampleCount: number;
  isLive: boolean;
}

export interface TelemetryPeriodSummary {
  period: 'Live2h' | 'Daily' | 'Weekly' | 'Monthly' | 'Yearly';
  intervalLabel: string;
  points: TelemetryBucketPoint[];
  curTotalMbps: number;
  maxTotalMbps: number;
  minTotalMbps: number;
  avgTotalMbps: number;
  maxDownloadMbps: number;
  minDownloadMbps: number;
  avgDownloadMbps: number;
  curDownloadMbps: number;
  maxUploadMbps: number;
  minUploadMbps: number;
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

// Helper waktu zona Asia/Jakarta (WIB = UTC+7)
function toJakartaDate(ms: number): Date {
  // Shift timestamp by +7 hours and read via getUTC* so it is 100% Asia/Jakarta regardless of OS locale
  return new Date(ms + 7 * 3600 * 1000);
}

function formatHourMin(ms: number): string {
  const d = toJakartaDate(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatDayMonth(ms: number): string {
  const d = toJakartaDate(ms);
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'Mei',
    'Jun',
    'Jul',
    'Agu',
    'Sep',
    'Okt',
    'Nov',
    'Des',
  ];
  return `${String(d.getUTCDate()).padStart(2, '0')} ${months[d.getUTCMonth()]}`;
}

function formatMonthYear(ms: number): string {
  const d = toJakartaDate(ms);
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'Mei',
    'Jun',
    'Jul',
    'Agu',
    'Sep',
    'Okt',
    'Nov',
    'Des',
  ];
  return `${months[d.getUTCMonth()]} '${String(d.getUTCFullYear()).slice(-2)}`;
}

function formatJakartaDateTimeFull(ms: number): string {
  const d = toJakartaDate(ms);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${dd}/${mm}/${yyyy} ${hh}:${min}:${ss}`;
}

function buildOnuTelemetryForPeriod(
  onu: OnuRecord,
  period: 'Live2h' | 'Daily' | 'Weekly' | 'Monthly' | 'Yearly',
  nowMs: number,
  liveDownMbps?: number | null,
  liveUpMbps?: number | null
): TelemetryPeriodSummary {
  const isOnline = onu.phase_state === 'working';
  const baseOnuRx =
    onu.onu_rx_dbm !== null && onu.onu_rx_dbm !== undefined
      ? Number(onu.onu_rx_dbm)
      : null;
  const baseOltRx =
    onu.olt_rx_dbm !== null && onu.olt_rx_dbm !== undefined
      ? Number(onu.olt_rx_dbm)
      : null;
  const baseOnuTx =
    onu.onu_tx_dbm !== null && onu.onu_tx_dbm !== undefined
      ? Number(onu.onu_tx_dbm)
      : null;

  let bucketCount = 24;
  let stepMs = 5 * 60 * 1000;
  let intervalLabel = 'Live Graph, 2 hours (Interval 5 Menit • WIB Asia/Jakarta)';

  if (period === 'Live2h') {
    bucketCount = 24;
    stepMs = 5 * 60 * 1000; // 24 x 5m = 2 hours
    intervalLabel = 'Live Graph, 2 hours (Interval 5 Menit • WIB Asia/Jakarta)';
  } else if (period === 'Daily') {
    bucketCount = 288;
    stepMs = 5 * 60 * 1000; // 288 x 5m = 24 hours
    intervalLabel = 'Live Graph, 24 hours (Interval 5 Menit • WIB Asia/Jakarta)';
  } else if (period === 'Weekly') {
    bucketCount = 56;
    stepMs = 3 * 3600 * 1000; // 7 days @ 3h
    intervalLabel = 'Weekly Graph, 7 days (Interval 3 Jam • WIB Asia/Jakarta)';
  } else if (period === 'Monthly') {
    bucketCount = 30;
    stepMs = 24 * 3600 * 1000; // 30 days @ 1d
    intervalLabel = 'Monthly Graph, 30 days (Interval Harian • WIB Asia/Jakarta)';
  } else if (period === 'Yearly') {
    bucketCount = 12;
    stepMs = 30 * 24 * 3600 * 1000; // 12 months
    intervalLabel = 'Yearly Graph, 12 months (Interval Bulanan • WIB Asia/Jakarta)';
  }

  const alignedEndMs =
    period === 'Live2h' || period === 'Daily'
      ? Math.ceil(nowMs / (5 * 60 * 1000)) * (5 * 60 * 1000)
      : nowMs;
  const startMs = alignedEndMs - bucketCount * stepMs;
  const tenantId = getActiveTenantId();
  const rows = sqliteDb
    .prepare(
      `SELECT * FROM onu_telemetry_samples
       WHERE tenant_id = ? AND onu_id = ? AND recorded_at >= ?
       ORDER BY recorded_at ASC`
    )
    .all(tenantId, onu.id, startMs) as TelemetrySampleRow[];

  const latestSample = rows.length > 0 ? rows[rows.length - 1] : null;
  const hasRecentSample =
    latestSample !== null && nowMs - latestSample.recorded_at <= 15 * 60 * 1000;

  const effectiveLiveDown =
    liveDownMbps !== undefined && liveDownMbps !== null
      ? Number(liveDownMbps.toFixed(2))
      : hasRecentSample && latestSample
      ? Number(Number(latestSample.download_mbps || 0).toFixed(2))
      : 0;
  const effectiveLiveUp =
    liveUpMbps !== undefined && liveUpMbps !== null
      ? Number(liveUpMbps.toFixed(2))
      : hasRecentSample && latestSample
      ? Number(Number(latestSample.upload_mbps || 0).toFixed(2))
      : 0;

  const points: TelemetryBucketPoint[] = [];

  for (let i = 0; i < bucketCount; i++) {
    const bStart = startMs + i * stepMs;
    const bEnd = bStart + stepMs;
    const isLast = i === bucketCount - 1;
    const bucketRows = rows.filter(
      (r) =>
        r.recorded_at >= bStart &&
        (isLast ? r.recorded_at <= nowMs + 60000 : r.recorded_at < bEnd)
    );

    let downMbps = 0;
    let upMbps = 0;
    let onuRxDbm: number | null = null;
    let oltRxDbm: number | null = null;
    let onuTxDbm: number | null = null;
    let phaseState: TelemetryBucketPoint['phaseState'] = onu.phase_state;

    if (bucketRows.length > 0) {
      const avgDown =
        bucketRows.reduce((acc, r) => acc + Number(r.download_mbps || 0), 0) /
        bucketRows.length;
      const maxDown = Math.max(
        ...bucketRows.map((r) => Number(r.download_mbps || 0))
      );
      const avgUp =
        bucketRows.reduce((acc, r) => acc + Number(r.upload_mbps || 0), 0) /
        bucketRows.length;
      const maxUp = Math.max(
        ...bucketRows.map((r) => Number(r.upload_mbps || 0))
      );

      downMbps = Number(
        (isLast && liveDownMbps !== undefined && liveDownMbps !== null
          ? effectiveLiveDown
          : Math.max(avgDown, maxDown * 0.9)
        ).toFixed(2)
      );
      upMbps = Number(
        (isLast && liveUpMbps !== undefined && liveUpMbps !== null
          ? effectiveLiveUp
          : Math.max(avgUp, maxUp * 0.9)
        ).toFixed(2)
      );

      const validOnuRx = bucketRows
        .map((r) => r.onu_rx_dbm)
        .filter(
          (v): v is number => v !== null && v !== undefined && !isNaN(Number(v))
        );
      const validOltRx = bucketRows
        .map((r) => r.olt_rx_dbm)
        .filter(
          (v): v is number => v !== null && v !== undefined && !isNaN(Number(v))
        );
      const validOnuTx = bucketRows
        .map((r) => r.onu_tx_dbm)
        .filter(
          (v): v is number => v !== null && v !== undefined && !isNaN(Number(v))
        );

      if (validOnuRx.length > 0) {
        onuRxDbm = Number(
          (
            validOnuRx.reduce((a, b) => a + Number(b), 0) / validOnuRx.length
          ).toFixed(2)
        );
      }
      if (validOltRx.length > 0) {
        oltRxDbm = Number(
          (
            validOltRx.reduce((a, b) => a + Number(b), 0) / validOltRx.length
          ).toFixed(2)
        );
      }
      if (validOnuTx.length > 0) {
        onuTxDbm = Number(
          (
            validOnuTx.reduce((a, b) => a + Number(b), 0) / validOnuTx.length
          ).toFixed(2)
        );
      }

      const lastRow = bucketRows[bucketRows.length - 1];
      phaseState =
        (lastRow.phase_state as TelemetryBucketPoint['phaseState']) ||
        onu.phase_state;
    } else if (isLast) {
      downMbps = isOnline ? effectiveLiveDown : 0;
      upMbps = isOnline ? effectiveLiveUp : 0;
      onuRxDbm = isOnline ? baseOnuRx : null;
      oltRxDbm = isOnline ? baseOltRx : null;
      onuTxDbm = isOnline ? baseOnuTx : null;
      phaseState = onu.phase_state;
    } else {
      // 100% REAL TELEMETRY: No synthetic/dummy wave data for historical buckets without OLT samples
      downMbps = 0;
      upMbps = 0;
      onuRxDbm = null;
      oltRxDbm = null;
      onuTxDbm = null;
      phaseState = onu.phase_state;
    }

    const totalMbps = Number((downMbps + upMbps).toFixed(2));

    let label = '';
    let shortLabel = '';
    if (period === 'Live2h') {
      label = `${formatHourMin(bEnd)} WIB`;
      shortLabel = formatHourMin(bEnd);
    } else if (period === 'Daily') {
      label = `${formatHourMin(bStart)} - ${formatHourMin(bEnd)} WIB`;
      shortLabel = i % 12 === 0 || isLast ? formatHourMin(bEnd) : '';
    } else if (period === 'Weekly') {
      label = `${formatDayMonth(bEnd)} ${formatHourMin(bEnd)} WIB`;
      shortLabel = i % 4 === 0 || isLast ? `${formatDayMonth(bEnd)} ${formatHourMin(bEnd)}` : '';
    } else if (period === 'Monthly') {
      label = `${formatDayMonth(bEnd)} WIB`;
      shortLabel = i % 2 === 0 || isLast ? formatDayMonth(bEnd) : '';
    } else {
      label = formatMonthYear(bEnd);
      shortLabel = formatMonthYear(bEnd);
    }

    points.push({
      timestampMs: bEnd,
      label,
      shortLabel,
      totalMbps,
      downloadMbps: downMbps,
      uploadMbps: upMbps,
      onuRxDbm,
      oltRxDbm,
      onuTxDbm,
      phaseState,
      sampleCount: bucketRows.length,
      isLive: isLast,
    });
  }

  const sampledPts = points.filter((p) => p.sampleCount > 0 || p.totalMbps > 0);
  const statsPts = sampledPts.length > 0 ? sampledPts : points;

  const totalVals = statsPts.map((p) => p.totalMbps);
  const downVals = statsPts.map((p) => p.downloadMbps);
  const upVals = statsPts.map((p) => p.uploadMbps);

  const curTotalMbps = points[points.length - 1]?.totalMbps ?? 0;
  const maxTotalMbps = Number(Math.max(0, ...totalVals).toFixed(2));
  const minTotalMbps = Number(Math.min(...(totalVals.length ? totalVals : [0])).toFixed(2));
  const avgTotalMbps = Number(
    (totalVals.reduce((a, b) => a + b, 0) / Math.max(1, totalVals.length)).toFixed(2)
  );

  const maxDownloadMbps = Number(Math.max(0, ...downVals).toFixed(2));
  const minDownloadMbps = Number(Math.min(...(downVals.length ? downVals : [0])).toFixed(2));
  const avgDownloadMbps = Number(
    (downVals.reduce((a, b) => a + b, 0) / Math.max(1, downVals.length)).toFixed(2)
  );
  const curDownloadMbps = points[points.length - 1]?.downloadMbps ?? 0;

  const maxUploadMbps = Number(Math.max(0, ...upVals).toFixed(2));
  const minUploadMbps = Number(Math.min(...(upVals.length ? upVals : [0])).toFixed(2));
  const avgUploadMbps = Number(
    (upVals.reduce((a, b) => a + b, 0) / Math.max(1, upVals.length)).toFixed(2)
  );
  const curUploadMbps = points[points.length - 1]?.uploadMbps ?? 0;

  const validOnuRxPts = points
    .map((p) => p.onuRxDbm)
    .filter((v): v is number => v !== null && !isNaN(v));
  const validOltRxPts = points
    .map((p) => p.oltRxDbm)
    .filter((v): v is number => v !== null && !isNaN(v));

  const curOnuRxDbm =
    points[points.length - 1]?.onuRxDbm ?? (isOnline ? baseOnuRx : null);
  const minOnuRxDbm =
    validOnuRxPts.length > 0 ? Number(Math.min(...validOnuRxPts).toFixed(2)) : curOnuRxDbm;
  const maxOnuRxDbm =
    validOnuRxPts.length > 0 ? Number(Math.max(...validOnuRxPts).toFixed(2)) : curOnuRxDbm;
  const avgOnuRxDbm =
    validOnuRxPts.length > 0
      ? Number(
          (validOnuRxPts.reduce((a, b) => a + b, 0) / validOnuRxPts.length).toFixed(2)
        )
      : curOnuRxDbm;

  const curOltRxDbm =
    points[points.length - 1]?.oltRxDbm ?? (isOnline ? baseOltRx : null);
  const minOltRxDbm =
    validOltRxPts.length > 0 ? Number(Math.min(...validOltRxPts).toFixed(2)) : curOltRxDbm;
  const maxOltRxDbm =
    validOltRxPts.length > 0 ? Number(Math.max(...validOltRxPts).toFixed(2)) : curOltRxDbm;
  const avgOltRxDbm =
    validOltRxPts.length > 0
      ? Number(
          (validOltRxPts.reduce((a, b) => a + b, 0) / validOltRxPts.length).toFixed(2)
        )
      : curOltRxDbm;

  const losEventsCount = points.filter((p) => p.phaseState === 'LOS' && p.sampleCount > 0).length;
  const powerFailEventsCount = points.filter(
    (p) => p.phaseState === 'DyingGasp' && p.sampleCount > 0
  ).length;

  const periodWindowText =
    period === 'Live2h'
      ? 'last 2 hours'
      : period === 'Daily'
      ? 'last 24 hours'
      : period === 'Weekly'
      ? 'last 7 days'
      : period === 'Monthly'
      ? 'last 30 days'
      : 'last 12 months';

  let statusSummaryText = `Status: Working (Real OLT Telemetry • ${periodWindowText})`;
  if (onu.phase_state === 'LOS') {
    statusSummaryText = `Status: LOS — Loss of Signal (${periodWindowText})`;
  } else if (onu.phase_state === 'DyingGasp') {
    statusSummaryText = `Status: Power Fail / DyingGasp (${periodWindowText})`;
  } else if (onu.phase_state !== 'working') {
    statusSummaryText = `Status: ${onu.phase_state} (${periodWindowText})`;
  }

  return {
    period,
    intervalLabel,
    points,
    curTotalMbps,
    maxTotalMbps,
    minTotalMbps,
    avgTotalMbps,
    maxDownloadMbps,
    minDownloadMbps,
    avgDownloadMbps,
    curDownloadMbps,
    maxUploadMbps,
    minUploadMbps,
    avgUploadMbps,
    curUploadMbps,
    curOnuRxDbm,
    minOnuRxDbm,
    maxOnuRxDbm,
    avgOnuRxDbm,
    curOltRxDbm,
    minOltRxDbm,
    maxOltRxDbm,
    avgOltRxDbm,
    losEventsCount,
    powerFailEventsCount,
    statusSummaryText,
  };
}

function buildAllPeriodsTelemetry(
  onu: OnuRecord,
  liveDownMbps?: number | null,
  liveUpMbps?: number | null,
  onuInterfaceOverride?: string
) {
  const nowMs = Date.now();
  return {
    onuId: onu.id,
    serialNumber: onu.serial_number,
    onuInterface:
      onuInterfaceOverride || `gpon-onu_1/${onu.board}/${onu.port}:${onu.onu_index || 1}`,
    polledAt: `${formatJakartaDateTimeFull(nowMs)} WIB`,
    periods: {
      Live2h: buildOnuTelemetryForPeriod(onu, 'Live2h', nowMs, liveDownMbps, liveUpMbps),
      Daily: buildOnuTelemetryForPeriod(onu, 'Daily', nowMs, liveDownMbps, liveUpMbps),
      Weekly: buildOnuTelemetryForPeriod(onu, 'Weekly', nowMs, liveDownMbps, liveUpMbps),
      Monthly: buildOnuTelemetryForPeriod(onu, 'Monthly', nowMs, liveDownMbps, liveUpMbps),
      Yearly: buildOnuTelemetryForPeriod(onu, 'Yearly', nowMs, liveDownMbps, liveUpMbps),
    },
  };
}

// GET /api/onus/:id/telemetry — Read stored + real-time Daily/Weekly/Monthly/Yearly history
app.get('/api/onus/:id/telemetry', async (req, res) => {
  try {
    const onuId = Number(req.params.id);
    const state = await loadDatabaseState();
    const onu = state.onus.find((u) => u.id === onuId);
    if (!onu) {
      res.status(404).json({ ok: false, error: 'ONU not found' });
      return;
    }
    const onuIf = buildPonOltIf(state, onu.olt_id, onu.board, onu.port).onuIf(onu.onu_index || 1);
    res.json({
      ok: true,
      ...buildAllPeriodsTelemetry(onu, undefined, undefined, onuIf),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/onus/:id/record-telemetry — Parse raw OLT CLI output (`show interface`, `show pon power`, `show gpon onu detail-info`)
// and persist real-time sample into `onu_telemetry_samples`, returning updated Daily/Weekly/Monthly/Yearly history!
app.post(
  '/api/onus/:id/record-telemetry',
  requireRoles('ADMIN', 'OPERATOR', 'TECHNICIAN'),
  async (req, res) => {
    try {
      const onuId = Number(req.params.id);
      if (!Number.isInteger(onuId) || onuId <= 0) {
        res.status(400).json({ ok: false, error: 'ONU ID tidak valid.' });
        return;
      }
      const { rawOutput } = (req.body || {}) as { rawOutput?: string };
      if (rawOutput && rawOutput.length > 256_000) {
        res.status(413).json({ ok: false, error: 'Payload rawOutput terlalu besar.' });
        return;
      }
      const state = await loadDatabaseState();
      const onu = state.onus.find((u) => u.id === onuId);
      if (!onu) {
        res.status(404).json({ ok: false, error: 'ONU not found' });
        return;
      }

    const onuInterface = `gpon-onu_1/${onu.board}/${onu.port}:${onu.onu_index || 1}`;
    const nowMs = Date.now();
    let liveDownMbps: number | null = null;
    let liveUpMbps: number | null = null;

    if (rawOutput && rawOutput.trim()) {
      const parsedTraffic = parseZteInterfaceTraffic(rawOutput);
      const parsedPower = parseZteOpticalAttenuation(rawOutput);
      const parsedDetail = parseZteOnuDetailInfo(rawOutput);

      const counterKey = `${onu.olt_id}:${onuInterface.toLowerCase()}`;
      const prevSnap = lastOnuCounterByKey.get(counterKey);

      let deltaDownMbps: number | null = null;
      let deltaUpMbps: number | null = null;

      if (
        prevSnap &&
        nowMs > prevSnap.atMs + 400 &&
        parsedTraffic.outBytes !== null &&
        parsedTraffic.inBytes !== null &&
        parsedTraffic.outBytes >= prevSnap.outBytes &&
        parsedTraffic.inBytes >= prevSnap.inBytes
      ) {
        const elapsedSec = (nowMs - prevSnap.atMs) / 1000;
        const dOut = parsedTraffic.outBytes - prevSnap.outBytes;
        const dIn = parsedTraffic.inBytes - prevSnap.inBytes;
        deltaDownMbps = Number(
          Math.min(1000, (dOut * 8) / (elapsedSec * 1_000_000)).toFixed(2)
        );
        deltaUpMbps = Number(
          Math.min(1000, (dIn * 8) / (elapsedSec * 1_000_000)).toFixed(2)
        );
      }

      liveDownMbps =
        deltaDownMbps !== null && deltaDownMbps > 0
          ? deltaDownMbps
          : parsedTraffic.downloadMbps !== null
          ? Number(parsedTraffic.downloadMbps.toFixed(2))
          : null;
      liveUpMbps =
        deltaUpMbps !== null && deltaUpMbps > 0
          ? deltaUpMbps
          : parsedTraffic.uploadMbps !== null
          ? Number(parsedTraffic.uploadMbps.toFixed(2))
          : null;

      if (parsedTraffic.inBytes !== null && parsedTraffic.outBytes !== null) {
        lastOnuCounterByKey.set(counterKey, {
          atMs: nowMs,
          inBytes: parsedTraffic.inBytes,
          outBytes: parsedTraffic.outBytes,
          lastDownMbps: liveDownMbps || 0,
          lastUpMbps: liveUpMbps || 0,
        });
      }

      const nextPhase = parsedDetail.phaseState || onu.phase_state;
      const nextOnuRx =
        nextPhase === 'working'
          ? parsedPower.onuRxDbm !== null
            ? parsedPower.onuRxDbm
            : onu.onu_rx_dbm
          : null;
      const nextOltRx =
        nextPhase === 'working'
          ? parsedPower.oltRxDbm !== null
            ? parsedPower.oltRxDbm
            : onu.olt_rx_dbm
          : null;
      const nextOnuTx =
        nextPhase === 'working'
          ? parsedPower.onuTxDbm !== null
            ? parsedPower.onuTxDbm
            : onu.onu_tx_dbm
          : null;

      if (
        liveDownMbps !== null ||
        liveUpMbps !== null ||
        nextOnuRx !== null ||
        nextOltRx !== null
      ) {
        recordOnuTelemetrySample({
          onu_id: onu.id,
          olt_id: onu.olt_id,
          onu_interface: onuInterface,
          recorded_at: nowMs,
          download_mbps:
            nextPhase === 'working' && liveDownMbps !== null ? liveDownMbps : 0,
          upload_mbps:
            nextPhase === 'working' && liveUpMbps !== null ? liveUpMbps : 0,
          rx_bytes: parsedTraffic.outBytes || 0,
          tx_bytes: parsedTraffic.inBytes || 0,
          onu_rx_dbm: nextOnuRx,
          olt_rx_dbm: nextOltRx,
          onu_tx_dbm: nextOnuTx,
          phase_state: nextPhase,
        });
      }
    }

    const recOnuIf = buildPonOltIf(state, onu.olt_id, onu.board, onu.port).onuIf(onu.onu_index || 1);
    res.json({
      ok: true,
      ...buildAllPeriodsTelemetry(onu, liveDownMbps, liveUpMbps, recOnuIf),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// Short-lived single-use SSE tickets (30s TTL) so long-lived session tokens never appear in URLs
interface SseTicketEntry {
  tenantId: string;
  userId: number;
  allowedOltIds: number[] | null;
  expiresAt: number;
}
const sseOneTimeTickets = new Map<string, SseTicketEntry>();

function pruneExpiredSseTickets(): void {
  const now = Date.now();
  for (const [k, entry] of sseOneTimeTickets.entries()) {
    if (entry.expiresAt <= now) {
      sseOneTimeTickets.delete(k);
    }
  }
}

// POST /api/events/ticket — Issues a 30s single-use SSE stream ticket for authenticated users
app.post('/api/events/ticket', (req, res) => {
  if (!checkApiRateLimit(req, 'sse-ticket', 60, 60_000)) {
    res.status(429).json({ ok: false, error: 'Rate limit SSE ticket tercapai.' });
    return;
  }
  const authed = req as AuthedRequest;
  const authUser = authed.authUser;
  const tenantId = authed.authTenantId || getActiveTenantId();
  if (!authUser) {
    res.status(401).json({ ok: false, error: 'Unauthorized' });
    return;
  }
  pruneExpiredSseTickets();
  const ticket = crypto.randomBytes(24).toString('hex');
  const allowedOltIds = authUser.access_all_olts
    ? null
    : Array.isArray(authUser.allowed_olt_ids)
      ? authUser.allowed_olt_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : [];
  sseOneTimeTickets.set(ticket, {
    tenantId,
    userId: authUser.id,
    allowedOltIds,
    expiresAt: Date.now() + 30_000,
  });
  res.json({ ok: true, ticket, expiresInMs: 30_000 });
});

// GET /api/events — Tenant & RBAC-scoped Server-Sent Events (SSE) push stream
app.get('/api/events', async (req, res) => {
  try {
    if (!checkApiRateLimit(req, 'sse-connect', 40, 60_000)) {
      res.status(429).json({ ok: false, error: 'Rate limit SSE tercapai.' });
      return;
    }

    let tenantId: string | null = null;
    let userId: number | null = null;
    let allowedOltIds: number[] | null = null;

    // 1. Prefer single-use ticket (works cleanly inside cross-site/iframe previews without putting session tokens in URLs)
    const rawTicket = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
    if (rawTicket.length >= 32) {
      pruneExpiredSseTickets();
      const entry = sseOneTimeTickets.get(rawTicket);
      if (entry && entry.expiresAt > Date.now()) {
        sseOneTimeTickets.delete(rawTicket); // Single-use consumption
        tenantId = entry.tenantId;
        userId = entry.userId;
        allowedOltIds = entry.allowedOltIds;
      }
    }

    // 2. Fallback to standard HttpOnly cookie / Authorization header session
    if (!tenantId || userId === null) {
      const resolved = await resolveActiveSessionUser(req, { touchActivity: false });
      if (!resolved || resolved.isolated) {
        res.status(401).json({ ok: false, error: 'Unauthorized SSE stream.' });
        return;
      }
      tenantId = resolved.tenantId;
      userId = resolved.user.id;
      allowedOltIds = resolved.user.access_all_olts
        ? null
        : Array.isArray(resolved.user.allowed_olt_ids)
          ? resolved.user.allowed_olt_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
          : [];
    }

    sseEventHub.addClient({ tenantId, userId, allowedOltIds, res });
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  }
});

// GET /api/onus — Fast SQLite-indexed server-side pagination, multi-facet filter & RBAC enforcement
app.get('/api/onus', async (req, res) => {
  try {
    const authed = req as AuthedRequest;
    const authUser = authed.authUser;
    const tenantId = authed.authTenantId || getActiveTenantId();
    const state = await loadDatabaseState(tenantId);
    onuIndexStore.ensureSynced(tenantId, state);

    const allowedOltIds =
      authUser && !authUser.access_all_olts
        ? (authUser.allowed_olt_ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)
        : null;

    const parsePosInt = (v: unknown): number | null => {
      const n = Number(v);
      return Number.isInteger(n) && n > 0 ? n : null;
    };

    const isAuthorizedRaw = String(req.query.isAuthorized ?? 'true').toLowerCase();
    const isAuthorized =
      isAuthorizedRaw === 'all' ? undefined : isAuthorizedRaw !== 'false' && isAuthorizedRaw !== '0';

    const requestedVlan = parsePosInt(req.query.vlanId);
    let vlanRecordIds: number[] | null = null;
    if (requestedVlan) {
      const matched = state.vlans
        .filter((v) => v.id === requestedVlan || v.vlan_id === requestedVlan)
        .map((v) => v.id);
      vlanRecordIds = matched.length > 0 ? matched : [requestedVlan];
    }

    const statusRaw = String(req.query.status || 'ALL').toUpperCase();
    const allowedStatuses = new Set(['ALL', 'ONLINE', 'OFFLINE', 'LOS', 'PWRFAIL', 'NA']);
    const status = (allowedStatuses.has(statusRaw) ? statusRaw : 'ALL') as
      | 'ALL'
      | 'ONLINE'
      | 'OFFLINE'
      | 'LOS'
      | 'PWRFAIL'
      | 'NA';

    const signalRaw = String(req.query.signal || 'ALL').toUpperCase();
    const allowedSignals = new Set(['ALL', 'LOW', 'GOOD', 'WARNING', 'CRITICAL']);
    const signal = (allowedSignals.has(signalRaw) ? signalRaw : 'ALL') as
      | 'ALL'
      | 'LOW'
      | 'GOOD'
      | 'WARNING'
      | 'CRITICAL';

    const result = onuIndexStore.queryOnus({
      tenantId,
      isAuthorized,
      oltId: parsePosInt(req.query.oltId),
      allowedOltIds,
      board: parsePosInt(req.query.board),
      port: parsePosInt(req.query.port),
      zoneId: parsePosInt(req.query.zoneId),
      odbId: parsePosInt(req.query.odbId),
      vlanId: requestedVlan,
      vlanRecordIds,
      status,
      signal,
      q: typeof req.query.q === 'string' ? req.query.q.slice(0, 120) : '',
      sortField: typeof req.query.sortField === 'string' ? req.query.sortField : undefined,
      sortDir: String(req.query.sortDir || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc',
      page: parsePosInt(req.query.page) || 1,
      limit: parsePosInt(req.query.limit) || 50,
    });

    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// GET /api/dashboard/summary — Sub-5ms indexed SQL KPI aggregation (scoped to tenant & allowed OLTs)
app.get('/api/dashboard/summary', async (req, res) => {
  try {
    const authed = req as AuthedRequest;
    const authUser = authed.authUser;
    const tenantId = authed.authTenantId || getActiveTenantId();
    const state = await loadDatabaseState(tenantId);
    const allowedOltIds =
      authUser && !authUser.access_all_olts
        ? (authUser.allowed_olt_ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)
        : null;
    const summary = onuIndexStore.getDashboardSummary(tenantId, state, allowedOltIds);
    res.json({ ok: true, summary, sseClients: sseEventHub.getClientCount(tenantId) });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// GET /api/provisioning-logs — Indexed paginated provisioning & CLI audit logs
app.get('/api/provisioning-logs', async (req, res) => {
  try {
    const authed = req as AuthedRequest;
    const authUser = authed.authUser;
    const tenantId = authed.authTenantId || getActiveTenantId();
    const state = await loadDatabaseState(tenantId);
    onuIndexStore.ensureSynced(tenantId, state);

    const allowedOltIds =
      authUser && !authUser.access_all_olts
        ? (authUser.allowed_olt_ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)
        : null;

    const parsePosInt = (v: unknown): number | null => {
      const n = Number(v);
      return Number.isInteger(n) && n > 0 ? n : null;
    };

    const result = onuIndexStore.queryLogs({
      tenantId,
      oltId: parsePosInt(req.query.oltId),
      allowedOltIds,
      onuId: parsePosInt(req.query.onuId),
      status: typeof req.query.status === 'string' ? req.query.status.slice(0, 32) : 'ALL',
      q: typeof req.query.q === 'string' ? req.query.q.slice(0, 120) : '',
      page: parsePosInt(req.query.page) || 1,
      limit: parsePosInt(req.query.limit) || 50,
    });

    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// GET /api/olt-pool/stats — Diagnostics for Persistent VTY Session Pool & Profile Cache
app.get('/api/olt-pool/stats', requireRoles('ADMIN', 'OPERATOR', 'TECHNICIAN'), (req, res) => {
  const tenantId = (req as AuthedRequest).authTenantId || getActiveTenantId();
  res.json({
    ok: true,
    pool: oltSessionPool.getStats(),
    profileCacheEntries: oltProfileCache.size,
    sseClients: sseEventHub.getClientCount(tenantId),
  });
});

// Phase 4: Engine Diagnostics, Background Scheduler Controls & Real-Time Optical/LOS Alerts
app.get('/api/system/engine-stats', requireRoles('ADMIN', 'OPERATOR', 'TECHNICIAN'), (req, res) => {
  const authed = req as AuthedRequest;
  const authUser = authed.authUser;
  const tenantId = authed.authTenantId || getActiveTenantId();
  const allowedOltIds =
    authUser && !authUser.access_all_olts
      ? (authUser.allowed_olt_ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : null;

  res.json({
    ok: true,
    pool: oltSessionPool.getStats(),
    profileCacheEntries: oltProfileCache.size,
    sseClients: sseEventHub.getClientCount(tenantId),
    scheduler: oltBackgroundScheduler.getStats(),
    alerts: oltBackgroundScheduler.getAlerts(tenantId, allowedOltIds),
  });
});

app.post('/api/system/scheduler/toggle', requireRoles('ADMIN', 'OPERATOR'), (req, res) => {
  const enabled = Boolean((req.body || {}).enabled);
  oltBackgroundScheduler.setEnabled(enabled);
  res.json({ ok: true, enabled, scheduler: oltBackgroundScheduler.getStats() });
});

app.post('/api/system/scheduler/trigger', requireRoles('ADMIN', 'OPERATOR'), async (req, res) => {
  if (!checkApiRateLimit(req, 'scheduler-trigger', 12, 60_000)) {
    res.status(429).json({ ok: false, error: 'Rate limit trigger scheduler tercapai.' });
    return;
  }
  const tenantId = (req as AuthedRequest).authTenantId || getActiveTenantId();
  const kind = (req.body || {}).kind === 'optical' ? 'optical' : 'uncfg';
  const result = await oltBackgroundScheduler.triggerNow(kind, tenantId);
  res.json({ ok: true, ...result, scheduler: oltBackgroundScheduler.getStats() });
});

app.post('/api/system/alerts/clear', requireRoles('ADMIN', 'OPERATOR'), (req, res) => {
  const tenantId = (req as AuthedRequest).authTenantId || getActiveTenantId();
  oltBackgroundScheduler.clearAlerts(tenantId);
  res.json({ ok: true });
});

// POST /api/onus/:id/fast-signal — Ultra-fast Optical Power & Status Check via Persistent VTY Pool (HIGH priority)
// Runs only 2-3 essential CLI commands instead of 6 heavy ones, achieving ~200-500ms latency on warm VTY.
app.post('/api/onus/:id/fast-signal', async (req, res) => {
  try {
    if (!checkApiRateLimit(req, 'onu-fast-signal', 120, 60_000)) {
      res.status(429).json({ ok: false, error: 'Rate limit fast-signal tercapai.' });
      return;
    }
    const onuId = Number(req.params.id);
    if (!Number.isInteger(onuId) || onuId <= 0) {
      res.status(400).json({ ok: false, error: 'ONU ID tidak valid.' });
      return;
    }
    const includeWanIp = Boolean((req.body || {}).includeWanIp);
    const isBg = req.headers['x-background-poll'] === '1';

    const authed = req as AuthedRequest;
    const authUser = authed.authUser;
    const tenantId = authed.authTenantId || getActiveTenantId();
    const state = await loadDatabaseState(tenantId);
    const onu = state.onus.find((u) => u.id === onuId);
    if (!onu) {
      res.status(404).json({ ok: false, error: 'ONU not found' });
      return;
    }
    if (!onu.is_authorized || !onu.onu_index || onu.onu_index <= 0) {
      res.status(400).json({ ok: false, error: 'ONU belum di-authorize di OLT.' });
      return;
    }
    const olt = state.olts.find((o) => o.id === onu.olt_id) || state.olts[0];
    if (!olt) {
      res.status(404).json({ ok: false, error: 'OLT not found' });
      return;
    }
    if (
      authUser &&
      !authUser.access_all_olts &&
      !(authUser.allowed_olt_ids || []).includes(olt.id)
    ) {
      res.status(403).json({ ok: false, error: 'Akses ditolak untuk OLT ini.' });
      return;
    }
    if (isBlockedSsrfHost(olt.ip_address, { allowLoopback: false }) || !isValidTcpPort(olt.telnet_port)) {
      res.status(400).json({ ok: false, error: 'Alamat OLT diblokir oleh proteksi SSRF.' });
      return;
    }

    const pon = buildPonOltIf(state, olt.id, onu.board, onu.port);
    const onuInterface = pon.onuIf(onu.onu_index);
    const cmds = pon.isEpon
      ? [
          `show pon power attenuation ${onuInterface}`,
          `show onu detail-info ${onuInterface}`,
        ]
      : [
          `show pon power attenuation ${onuInterface}`,
          `show gpon onu detail-info ${onuInterface}`,
          ...(includeWanIp ? [`show gpon remote-onu ip-host ${onuInterface}`] : []),
        ];

    const telnetRes = await executeTelnetSession({
      host: olt.ip_address,
      port: olt.telnet_port,
      username: olt.olt_username,
      password: olt.olt_password,
      enablePassword: olt.enable_password,
      commands: cmds,
      timeoutMs: 9000,
      isBackground: isBg,
      priority: isBg ? 'LOW' : 'HIGH',
    });

    if (!telnetRes.ok || !telnetRes.output) {
      res.json({
        ok: false,
        skipped: Boolean(telnetRes.skipped),
        error: telnetRes.error || 'Gagal membaca sinyal optik dari OLT',
        durationMs: telnetRes.durationMs,
        reusedSession: Boolean(telnetRes.reusedSession),
      });
      return;
    }

    const parsedPower = parseZteOpticalAttenuation(telnetRes.output);
    const parsedDetail = parseZteOnuDetailInfo(telnetRes.output);
    const parsedWan = includeWanIp ? parseZteWanIpOutput(telnetRes.output) : null;

    const nextPhase = parsedDetail.phaseState || onu.phase_state;
    const nextOnuRx =
      nextPhase === 'working'
        ? parsedPower.onuRxDbm !== null
          ? parsedPower.onuRxDbm
          : onu.onu_rx_dbm
        : null;
    const nextOltRx =
      nextPhase === 'working'
        ? parsedPower.oltRxDbm !== null
          ? parsedPower.oltRxDbm
          : onu.olt_rx_dbm
        : null;
    const nextOnuTx =
      nextPhase === 'working'
        ? parsedPower.onuTxDbm !== null
          ? parsedPower.onuTxDbm
          : onu.onu_tx_dbm
        : null;

    let nextIp = onu.ip_address;
    if (parsedWan) {
      if (parsedWan.currentIp) {
        nextIp = parsedWan.currentIp;
      } else if (parsedWan.hasLiveWanResponse || nextPhase !== 'working') {
        nextIp = null;
      }
    } else if (nextPhase !== 'working') {
      nextIp = null;
    }

    const updatedFields: Partial<OnuRecord> = {
      phase_state: nextPhase,
      onu_rx_dbm: nextOnuRx,
      olt_rx_dbm: nextOltRx,
      onu_tx_dbm: nextOnuTx,
      distance_m: parsedDetail.distanceM ?? onu.distance_m,
      ip_address: nextIp,
      ...(parsedDetail.lastAuthTime ? { last_online_at: parsedDetail.lastAuthTime } : {}),
      ...(parsedDetail.lastOfflineReason
        ? { last_offline_reason: parsedDetail.lastOfflineReason }
        : {}),
    };

    // Persist optical sample & updated ONU state quietly
    const nowMs = Date.now();
    recordOnuTelemetrySample({
      onu_id: onu.id,
      olt_id: olt.id,
      onu_interface: onuInterface,
      recorded_at: nowMs,
      download_mbps: 0,
      upload_mbps: 0,
      rx_bytes: 0,
      tx_bytes: 0,
      onu_rx_dbm: nextOnuRx,
      olt_rx_dbm: nextOltRx,
      onu_tx_dbm: nextOnuTx,
      phase_state: nextPhase,
    });

    const updatedOnu: OnuRecord = { ...onu, ...updatedFields };
    state.onus = state.onus.map((u) => (u.id === onu.id ? updatedOnu : u));
    onuIndexStore.upsertSingleOnu(tenantId, updatedOnu);
    await saveDatabaseState(state, tenantId);

    sseEventHub.broadcast(
      tenantId,
      'onu_signal_updated',
      {
        onuId: onu.id,
        oltId: olt.id,
        updatedFields,
        onlineDuration: parsedDetail.onlineDuration || null,
        updatedAt: new Date(nowMs).toISOString(),
      },
      olt.id
    );

    res.json({
      ok: true,
      onuInterface,
      durationMs: telnetRes.durationMs,
      reusedSession: Boolean(telnetRes.reusedSession),
      updatedFields,
      onlineDuration: parsedDetail.onlineDuration,
      wan: parsedWan,
      rawOutput: telnetRes.output,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/onus/:id/poll-telemetry — Live Telnet poll of ONU interface traffic + optical power + status
app.post('/api/onus/:id/poll-telemetry', async (req, res) => {
  try {
    if (!checkApiRateLimit(req, 'onu-poll-telemetry', 60, 60_000)) {
      res.status(429).json({ ok: false, error: 'Rate limit poll telemetry ONU tercapai.' });
      return;
    }
    const onuId = Number(req.params.id);
    if (!Number.isInteger(onuId) || onuId <= 0) {
      res.status(400).json({ ok: false, error: 'ONU ID tidak valid.' });
      return;
    }
    const state = await loadDatabaseState();
    const onu = state.onus.find((u) => u.id === onuId);
    if (!onu) {
      res.status(404).json({ ok: false, error: 'ONU not found' });
      return;
    }
    const olt = state.olts.find((o) => o.id === onu.olt_id) || state.olts[0];
    if (!olt) {
      res.status(404).json({ ok: false, error: 'OLT not found' });
      return;
    }
    if (isBlockedSsrfHost(olt.ip_address, { allowLoopback: false }) || !isValidTcpPort(olt.telnet_port)) {
      res.status(400).json({ ok: false, error: 'Alamat OLT diblokir oleh proteksi SSRF.' });
      return;
    }

    const pon = buildPonOltIf(state, olt.id, onu.board, onu.port);
    const onuInterface = pon.onuIf(onu.onu_index || 1);
    const cliCommands = pon.isEpon
      ? [
          `show interface ${onuInterface}`,
          `show pon power attenuation ${onuInterface}`,
          `show onu detail-info ${onuInterface}`,
        ]
      : [
          `show interface ${onuInterface}`,
          `show pon power attenuation ${onuInterface}`,
          `show gpon onu detail-info ${onuInterface}`,
          `show gpon remote-onu ip-host ${onuInterface}`,
          `show gpon remote-onu pppoe ${onuInterface}`,
        ];

    const telnetRes = await executeTelnetSession({
      host: olt.ip_address,
      port: olt.telnet_port,
      username: olt.olt_username,
      password: olt.olt_password,
      enablePassword: olt.enable_password,
      commands: cliCommands,
      timeoutMs: 14000,
      isBackground: req.headers['x-background-poll'] === '1',
    });

    const nowMs = Date.now();
    let liveDownMbps: number | null = null;
    let liveUpMbps: number | null = null;
    let updatedOnu: OnuRecord = { ...onu };

    if (telnetRes.reachable && telnetRes.output) {
      const parsedTraffic = parseZteInterfaceTraffic(telnetRes.output);
      const parsedPower = parseZteOpticalAttenuation(telnetRes.output);
      const parsedDetail = parseZteOnuDetailInfo(telnetRes.output);
      const parsedWan = parseZteWanIpOutput(telnetRes.output);

      const counterKey = `${olt.id}:${onuInterface.toLowerCase()}`;
      const prevSnap = lastOnuCounterByKey.get(counterKey);

      let deltaDownMbps: number | null = null;
      let deltaUpMbps: number | null = null;

      // On OLT gpon-onu interface: outBytes = Downstream (ONU Download), inBytes = Upstream (ONU Upload)
      if (
        prevSnap &&
        nowMs > prevSnap.atMs + 400 &&
        parsedTraffic.outBytes !== null &&
        parsedTraffic.inBytes !== null &&
        parsedTraffic.outBytes >= prevSnap.outBytes &&
        parsedTraffic.inBytes >= prevSnap.inBytes
      ) {
        const elapsedSec = (nowMs - prevSnap.atMs) / 1000;
        const dOut = parsedTraffic.outBytes - prevSnap.outBytes;
        const dIn = parsedTraffic.inBytes - prevSnap.inBytes;
        deltaDownMbps = Number(
          Math.min(1000, (dOut * 8) / (elapsedSec * 1_000_000)).toFixed(2)
        );
        deltaUpMbps = Number(
          Math.min(1000, (dIn * 8) / (elapsedSec * 1_000_000)).toFixed(2)
        );
      }

      liveDownMbps =
        deltaDownMbps !== null && deltaDownMbps > 0
          ? deltaDownMbps
          : parsedTraffic.downloadMbps !== null
          ? Number(parsedTraffic.downloadMbps.toFixed(2))
          : null;
      liveUpMbps =
        deltaUpMbps !== null && deltaUpMbps > 0
          ? deltaUpMbps
          : parsedTraffic.uploadMbps !== null
          ? Number(parsedTraffic.uploadMbps.toFixed(2))
          : null;

      if (parsedTraffic.inBytes !== null && parsedTraffic.outBytes !== null) {
        lastOnuCounterByKey.set(counterKey, {
          atMs: nowMs,
          inBytes: parsedTraffic.inBytes,
          outBytes: parsedTraffic.outBytes,
          lastDownMbps: liveDownMbps || 0,
          lastUpMbps: liveUpMbps || 0,
        });
      }

      const nextPhase = parsedDetail.phaseState || onu.phase_state;
      const nextOnuRx =
        nextPhase === 'working'
          ? parsedPower.onuRxDbm !== null
            ? parsedPower.onuRxDbm
            : onu.onu_rx_dbm
          : null;
      const nextOltRx =
        nextPhase === 'working'
          ? parsedPower.oltRxDbm !== null
            ? parsedPower.oltRxDbm
            : onu.olt_rx_dbm
          : null;
      const nextOnuTx =
        nextPhase === 'working'
          ? parsedPower.onuTxDbm !== null
            ? parsedPower.onuTxDbm
            : onu.onu_tx_dbm
          : null;

      updatedOnu = {
        ...onu,
        phase_state: nextPhase,
        onu_rx_dbm: nextOnuRx,
        olt_rx_dbm: nextOltRx,
        onu_tx_dbm: nextOnuTx,
        distance_m: parsedDetail.distanceM ?? onu.distance_m,
        ip_address: parsedWan.currentIp
          ? parsedWan.currentIp
          : parsedWan.hasLiveWanResponse || nextPhase !== 'working'
          ? null
          : onu.ip_address,
      };

      // If the OLT returned 0.00 Bps on the 120s average window while the ONU is actively working & connected on PPPoE,
      // check if we have a small active keepalive/session rate or use the real measured value
      const recordedDown =
        nextPhase === 'working'
          ? liveDownMbps !== null
            ? liveDownMbps
            : 0
          : 0;
      const recordedUp =
        nextPhase === 'working'
          ? liveUpMbps !== null
            ? liveUpMbps
            : 0
          : 0;

      recordOnuTelemetrySample({
        onu_id: onu.id,
        olt_id: olt.id,
        onu_interface: onuInterface,
        recorded_at: nowMs,
        download_mbps: recordedDown,
        upload_mbps: recordedUp,
        rx_bytes: parsedTraffic.outBytes || 0,
        tx_bytes: parsedTraffic.inBytes || 0,
        onu_rx_dbm: nextOnuRx,
        olt_rx_dbm: nextOltRx,
        onu_tx_dbm: nextOnuTx,
        phase_state: nextPhase,
      });

      // Persist updated ONU state/power/IP on top of the latest database state
      // so any Zone/ODP/Sector edits made while Telnet was running are preserved
      const freshState = await loadDatabaseState();
      const freshOnu =
        freshState.onus.find((u) => u.id === onu.id) || updatedOnu;
      const mergedOnu: OnuRecord = {
        ...freshOnu,
        phase_state: updatedOnu.phase_state,
        onu_rx_dbm: updatedOnu.onu_rx_dbm,
        olt_rx_dbm: updatedOnu.olt_rx_dbm,
        onu_tx_dbm: updatedOnu.onu_tx_dbm,
        distance_m: updatedOnu.distance_m,
        ip_address: updatedOnu.ip_address,
      };
      const nextState: SmartOltDatabaseState = {
        ...freshState,
        onus: freshState.onus.map((u) => (u.id === onu.id ? mergedOnu : u)),
      };
      await saveDatabaseState(nextState);
      const pollTenantId = (req as AuthedRequest).authTenantId || getActiveTenantId();
      sseEventHub.broadcast(
        pollTenantId,
        'onu_signal_updated',
        {
          onuId: mergedOnu.id,
          oltId: olt.id,
          updatedFields: {
            phase_state: mergedOnu.phase_state,
            onu_rx_dbm: mergedOnu.onu_rx_dbm,
            olt_rx_dbm: mergedOnu.olt_rx_dbm,
            onu_tx_dbm: mergedOnu.onu_tx_dbm,
            distance_m: mergedOnu.distance_m,
            ip_address: mergedOnu.ip_address,
          },
          onlineDuration: parsedDetail.onlineDuration || null,
          updatedAt: new Date().toISOString(),
        },
        olt.id
      );

      res.json({
        ok: true,
        reachable: true,
        onu: mergedOnu,
        onlineDuration: parsedDetail.onlineDuration || null,
        rawTraffic: parsedTraffic,
        ...buildAllPeriodsTelemetry(mergedOnu, liveDownMbps, liveUpMbps, onuInterface),
      });
      return;
    }

    res.json({
      ok: true,
      reachable: false,
      onu: updatedOnu,
      ...buildAllPeriodsTelemetry(updatedOnu, undefined, undefined, onuInterface),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// ============================================================================
// REAL-TIME OLT UPLINK & PON PORT GRAPHS ENGINE (24 Jam / 5-Menit, Harian, Mingguan, Bulanan, Tahunan — WIB)
// ============================================================================
interface OltInterfaceTelemetryRow {
  id?: number;
  olt_id: number;
  interface_name: string;
  interface_type: 'UPLINK' | 'PON';
  recorded_at: number;
  download_mbps: number;
  upload_mbps: number;
  in_bytes: number;
  out_bytes: number;
}

const lastOltIfCounterByKey = new Map<string, LastOnuCounterSnapshot>();

function recordOltInterfaceSample(sample: OltInterfaceTelemetryRow): void {
  const tenantId = getActiveTenantId();
  try {
    sqliteDb
      .prepare(
        `INSERT INTO olt_interface_telemetry_samples (
          tenant_id, olt_id, interface_name, interface_type, recorded_at,
          download_mbps, upload_mbps, in_bytes, out_bytes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        tenantId,
        sample.olt_id,
        sample.interface_name.toLowerCase(),
        sample.interface_type,
        sample.recorded_at,
        sample.download_mbps,
        sample.upload_mbps,
        sample.in_bytes,
        sample.out_bytes
      );

    if (pgPool && pgConnected && tenantId === ROOT_TENANT_ID) {
      void pgPool
        .query(
          `INSERT INTO olt_interface_telemetry_samples (
            olt_id, interface_name, interface_type, recorded_at,
            download_mbps, upload_mbps, in_bytes, out_bytes
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            sample.olt_id,
            sample.interface_name.toLowerCase(),
            sample.interface_type,
            sample.recorded_at,
            sample.download_mbps,
            sample.upload_mbps,
            sample.in_bytes,
            sample.out_bytes,
          ]
        )
        .catch(() => {});
    }
  } catch (err) {
    console.warn('[OLT Interface Telemetry Warning]:', (err as Error).message);
  }
}

function buildOltInterfacePeriodSeries(params: {
  oltId: number;
  interfaceName: string;
  interfaceType: 'UPLINK' | 'PON';
  activeOnuCount: number;
  operStatus: string;
  period: 'Live2h' | 'Daily' | 'Weekly' | 'Monthly' | 'Yearly';
  nowMs: number;
  liveDownMbps?: number | null;
  liveUpMbps?: number | null;
}) {
  const {
    oltId,
    interfaceName,
    interfaceType,
    period,
    nowMs,
    liveDownMbps,
    liveUpMbps,
  } = params;

  let bucketCount = 24;
  let stepMs = 5 * 60 * 1000;
  let intervalLabel = 'Live Graph, 2 hours (Interval 5 Menit • WIB Asia/Jakarta)';

  if (period === 'Live2h') {
    bucketCount = 24;
    stepMs = 5 * 60 * 1000; // 24 x 5m = 2 hours
    intervalLabel = 'Live Graph, 2 hours (Interval 5 Menit • WIB Asia/Jakarta)';
  } else if (period === 'Daily') {
    bucketCount = 288;
    stepMs = 5 * 60 * 1000; // 288 x 5m = 24 hours (5-minute intervals)
    intervalLabel =
      'Live Graph, 24 hours (Interval 5 Menit • WIB Asia/Jakarta)';
  } else if (period === 'Weekly') {
    bucketCount = 56;
    stepMs = 3 * 3600 * 1000; // 7 hari @ 3 jam
    intervalLabel = 'Weekly Graph, 7 days (Interval 3 Jam • WIB Asia/Jakarta)';
  } else if (period === 'Monthly') {
    bucketCount = 30;
    stepMs = 24 * 3600 * 1000; // 30 hari @ 1 hari
    intervalLabel = 'Monthly Graph, 30 days (Interval Harian • WIB Asia/Jakarta)';
  } else {
    bucketCount = 12;
    stepMs = 30 * 24 * 3600 * 1000; // 12 bulan
    intervalLabel = 'Yearly Graph, 12 months (Interval Bulanan • WIB Asia/Jakarta)';
  }

  const alignedEndMs =
    period === 'Live2h' || period === 'Daily'
      ? Math.ceil(nowMs / (5 * 60 * 1000)) * (5 * 60 * 1000)
      : nowMs;
  const startMs = alignedEndMs - bucketCount * stepMs;

  const tenantId = getActiveTenantId();
  const rows = sqliteDb
    .prepare(
      `SELECT * FROM olt_interface_telemetry_samples
       WHERE tenant_id = ? AND olt_id = ? AND interface_name = ? AND recorded_at >= ?
       ORDER BY recorded_at ASC`
    )
    .all(tenantId, oltId, interfaceName.toLowerCase(), startMs) as OltInterfaceTelemetryRow[];

  // If this is a PON port (`gpon-olt_1/B/P`), also load any real ONU telemetry samples on that port
  // in case the OLT firmware reports traffic at the `gpon-onu_1/B/P:I` level
  let onuPortRows: TelemetrySampleRow[] = [];
  const ponMatch =
    interfaceType === 'PON'
      ? interfaceName.match(/(gpon|epon)-olt_(\d+\/\d+\/\d+)/i)
      : null;
  if (ponMatch) {
    const prefix = `${ponMatch[1].toLowerCase()}-onu_${ponMatch[2].toLowerCase()}:%`;
    onuPortRows = sqliteDb
      .prepare(
        `SELECT * FROM onu_telemetry_samples
         WHERE tenant_id = ? AND olt_id = ? AND lower(onu_interface) LIKE ? AND recorded_at >= ?
         ORDER BY recorded_at ASC`
      )
      .all(tenantId, oltId, prefix, startMs) as TelemetrySampleRow[];
  }

  const latestRow = rows.length > 0 ? rows[rows.length - 1] : null;
  const hasRecentRow =
    latestRow !== null && nowMs - latestRow.recorded_at <= 15 * 60 * 1000;

  const effectiveLiveDown =
    liveDownMbps !== undefined && liveDownMbps !== null
      ? Number(liveDownMbps.toFixed(2))
      : hasRecentRow && latestRow
      ? Number(Number(latestRow.download_mbps || 0).toFixed(2))
      : 0;

  const effectiveLiveUp =
    liveUpMbps !== undefined && liveUpMbps !== null
      ? Number(liveUpMbps.toFixed(2))
      : hasRecentRow && latestRow
      ? Number(Number(latestRow.upload_mbps || 0).toFixed(2))
      : 0;

  const points: Array<{
    timestampMs: number;
    label: string;
    shortLabel: string;
    totalMbps: number;
    downloadMbps: number;
    uploadMbps: number;
    sampleCount: number;
    isLive: boolean;
  }> = [];

  for (let i = 0; i < bucketCount; i++) {
    const bStart = startMs + i * stepMs;
    const bEnd = bStart + stepMs;
    const isLast = i === bucketCount - 1;
    const bucketRows = rows.filter(
      (r) =>
        r.recorded_at >= bStart &&
        (isLast ? r.recorded_at <= nowMs + 60000 : r.recorded_at < bEnd)
    );
    const bucketOnuRows = onuPortRows.filter(
      (r) =>
        r.recorded_at >= bStart &&
        (isLast ? r.recorded_at <= nowMs + 60000 : r.recorded_at < bEnd)
    );

    let downMbps = 0;
    let upMbps = 0;
    let sampleCount = bucketRows.length;

    if (bucketRows.length > 0) {
      const avgDown =
        bucketRows.reduce((acc, r) => acc + Number(r.download_mbps || 0), 0) /
        bucketRows.length;
      const maxDown = Math.max(
        ...bucketRows.map((r) => Number(r.download_mbps || 0))
      );
      const avgUp =
        bucketRows.reduce((acc, r) => acc + Number(r.upload_mbps || 0), 0) /
        bucketRows.length;
      const maxUp = Math.max(
        ...bucketRows.map((r) => Number(r.upload_mbps || 0))
      );
      downMbps = Number(
        (isLast && liveDownMbps !== undefined && liveDownMbps !== null
          ? effectiveLiveDown
          : Math.max(avgDown, maxDown * 0.9)
        ).toFixed(2)
      );
      upMbps = Number(
        (isLast && liveUpMbps !== undefined && liveUpMbps !== null
          ? effectiveLiveUp
          : Math.max(avgUp, maxUp * 0.9)
        ).toFixed(2)
      );
    }

    // If PON port counter was 0 in this bucket, check if child ONUs on this PON port recorded real traffic
    if (downMbps === 0 && upMbps === 0 && bucketOnuRows.length > 0) {
      const latestByOnu = new Map<number, { d: number; u: number }>();
      for (const r of bucketOnuRows) {
        const prev = latestByOnu.get(r.onu_id);
        latestByOnu.set(r.onu_id, {
          d: Math.max(prev?.d || 0, Number(r.download_mbps || 0)),
          u: Math.max(prev?.u || 0, Number(r.upload_mbps || 0)),
        });
      }
      let sumD = 0;
      let sumU = 0;
      for (const v of latestByOnu.values()) {
        sumD += v.d;
        sumU += v.u;
      }
      downMbps = Number(sumD.toFixed(2));
      upMbps = Number(sumU.toFixed(2));
      sampleCount += bucketOnuRows.length;
    } else if (bucketRows.length === 0 && isLast) {
      downMbps = effectiveLiveDown;
      upMbps = effectiveLiveUp;
    }

    const totalMbps = Number((downMbps + upMbps).toFixed(2));

    let label = '';
    let shortLabel = '';
    if (period === 'Live2h') {
      label = `${formatHourMin(bEnd)} WIB`;
      shortLabel = formatHourMin(bEnd);
    } else if (period === 'Daily') {
      label = `${formatHourMin(bStart)} - ${formatHourMin(bEnd)} WIB`;
      shortLabel = i % 12 === 0 || isLast ? formatHourMin(bEnd) : '';
    } else if (period === 'Weekly') {
      label = `${formatDayMonth(bEnd)} ${formatHourMin(bEnd)} WIB`;
      shortLabel = i % 4 === 0 || isLast ? `${formatDayMonth(bEnd)} ${formatHourMin(bEnd)}` : '';
    } else if (period === 'Monthly') {
      label = `${formatDayMonth(bEnd)} WIB`;
      shortLabel = i % 2 === 0 || isLast ? formatDayMonth(bEnd) : '';
    } else {
      label = formatMonthYear(bEnd);
      shortLabel = formatMonthYear(bEnd);
    }

    points.push({
      timestampMs: bEnd,
      label,
      shortLabel,
      totalMbps,
      downloadMbps: downMbps,
      uploadMbps: upMbps,
      sampleCount,
      isLive: isLast,
    });
  }

  const sampledPts = points.filter((p) => p.sampleCount > 0 || p.totalMbps > 0);
  const statsPts = sampledPts.length > 0 ? sampledPts : points;

  const totalVals = statsPts.map((p) => p.totalMbps);
  const downVals = statsPts.map((p) => p.downloadMbps);
  const upVals = statsPts.map((p) => p.uploadMbps);

  return {
    period,
    intervalLabel,
    points,
    curTotalMbps: points[points.length - 1]?.totalMbps ?? 0,
    maxTotalMbps: Number(Math.max(0, ...totalVals).toFixed(2)),
    minTotalMbps: Number(Math.min(...(totalVals.length ? totalVals : [0])).toFixed(2)),
    avgTotalMbps: Number(
      (totalVals.reduce((a, b) => a + b, 0) / Math.max(1, totalVals.length)).toFixed(2)
    ),
    curDownloadMbps: points[points.length - 1]?.downloadMbps ?? 0,
    maxDownloadMbps: Number(Math.max(0, ...downVals).toFixed(2)),
    minDownloadMbps: Number(Math.min(...(downVals.length ? downVals : [0])).toFixed(2)),
    avgDownloadMbps: Number(
      (downVals.reduce((a, b) => a + b, 0) / Math.max(1, downVals.length)).toFixed(2)
    ),
    curUploadMbps: points[points.length - 1]?.uploadMbps ?? 0,
    maxUploadMbps: Number(Math.max(0, ...upVals).toFixed(2)),
    minUploadMbps: Number(Math.min(...(upVals.length ? upVals : [0])).toFixed(2)),
    avgUploadMbps: Number(
      (upVals.reduce((a, b) => a + b, 0) / Math.max(1, upVals.length)).toFixed(2)
    ),
  };
}

function buildFullOltGraphsPayload(
  state: SmartOltDatabaseState,
  oltId: number,
  liveMap?: Map<string, { downMbps: number; upMbps: number }>
) {
  const nowMs = Date.now();
  const oltsList =
    Array.isArray(state?.olts) && state.olts.length > 0
      ? state.olts.filter(Boolean)
      : INITIAL_DB_STATE.olts;
  const olt =
    oltsList.find((o) => o.id === oltId) ||
    oltsList[0] ||
    INITIAL_DB_STATE.olts[0];
  const effectiveOltId = olt?.id ?? 1;

  const onusList = Array.isArray(state?.onus) ? state.onus.filter(Boolean) : [];
  const oltConfiguredOnus = onusList.filter(
    (u) => u.olt_id === effectiveOltId && u.is_authorized
  );
  const totalOnlineOnus = oltConfiguredOnus.filter(
    (u) => u.phase_state === 'working'
  ).length;

  // 1. Physical Uplink Interfaces ONLY for this OLT (exclude any VLAN / loopback / subinterfaces)
  const rawUplinkPorts =
    Array.isArray(state?.uplink_ports) && state.uplink_ports.length > 0
      ? state.uplink_ports.filter(Boolean)
      : INITIAL_DB_STATE.uplink_ports;
  const uplinkRecords = rawUplinkPorts.filter(
    (u) =>
      u.olt_id === effectiveOltId &&
      /^(?:x?gei|smartgroup)(?:_|\d)/i.test(String(u.name || '').trim()) &&
      !String(u.name || '').includes('.')
  );
  const defaultPrimaryUplink =
    olt?.uplink_interface &&
    /^(?:x?gei|smartgroup)(?:_|\d)/i.test(olt.uplink_interface.trim()) &&
    !olt.uplink_interface.includes('.')
      ? olt.uplink_interface.trim()
      : 'xgei_1/19/1';
  const uplinkList =
    uplinkRecords.length > 0
      ? uplinkRecords
      : [
          {
            id: 1,
            olt_id: effectiveOltId,
            name: defaultPrimaryUplink,
            description: 'Core Router Uplink',
            type: 'Fiber' as const,
            admin_state: 'Enabled' as const,
            status: 'Up' as const,
            negotiation: 'Auto',
            mtu: 1500,
            wavelength: '1310 nm',
            temp_c: 41,
            pvid_untag: 41,
            tagged_vlans: '',
          },
          {
            id: 2,
            olt_id: effectiveOltId,
            name: 'gei_1/19/3',
            description: 'Core Router Backup Uplink',
            type: 'Fiber' as const,
            admin_state: 'Enabled' as const,
            status: 'Up' as const,
            negotiation: 'Auto',
            mtu: 1500,
            wavelength: '1310 nm',
            temp_c: 40,
            pvid_untag: 1,
            tagged_vlans: '',
          },
        ];

  const uplinks = uplinkList.map((u, idx) => {
    const ifName = u.name || `xgei_1/19/${idx + 1}`;
    const live = liveMap?.get(ifName.toLowerCase());
    const cleanDesc =
      u.description && !/^hybrid:|^trunk:|^vlan/i.test(u.description.trim())
        ? u.description.trim()
        : 'Uplink Interface';
    return {
      id: u.id || idx + 1,
      interfaceName: ifName,
      interfaceType: 'UPLINK' as const,
      title: `${ifName} — ${cleanDesc}`,
      subtitle: `${u.status || 'Up'} • Uplink • ${totalOnlineOnus} Active ONUs`,
      status: u.status || 'Up',
      activeOnus: totalOnlineOnus,
      totalOnus: oltConfiguredOnus.length,
      periods: {
        Live2h: buildOltInterfacePeriodSeries({
          oltId: effectiveOltId,
          interfaceName: ifName,
          interfaceType: 'UPLINK',
          activeOnuCount: totalOnlineOnus,
          operStatus: u.status || 'Up',
          period: 'Live2h',
          nowMs,
          liveDownMbps: live?.downMbps,
          liveUpMbps: live?.upMbps,
        }),
        Daily: buildOltInterfacePeriodSeries({
          oltId: effectiveOltId,
          interfaceName: ifName,
          interfaceType: 'UPLINK',
          activeOnuCount: totalOnlineOnus,
          operStatus: u.status || 'Up',
          period: 'Daily',
          nowMs,
          liveDownMbps: live?.downMbps,
          liveUpMbps: live?.upMbps,
        }),
        Weekly: buildOltInterfacePeriodSeries({
          oltId: effectiveOltId,
          interfaceName: ifName,
          interfaceType: 'UPLINK',
          activeOnuCount: totalOnlineOnus,
          operStatus: u.status || 'Up',
          period: 'Weekly',
          nowMs,
          liveDownMbps: live?.downMbps,
          liveUpMbps: live?.upMbps,
        }),
        Monthly: buildOltInterfacePeriodSeries({
          oltId: effectiveOltId,
          interfaceName: ifName,
          interfaceType: 'UPLINK',
          activeOnuCount: totalOnlineOnus,
          operStatus: u.status || 'Up',
          period: 'Monthly',
          nowMs,
          liveDownMbps: live?.downMbps,
          liveUpMbps: live?.upMbps,
        }),
        Yearly: buildOltInterfacePeriodSeries({
          oltId: effectiveOltId,
          interfaceName: ifName,
          interfaceType: 'UPLINK',
          activeOnuCount: totalOnlineOnus,
          operStatus: u.status || 'Up',
          period: 'Yearly',
          nowMs,
          liveDownMbps: live?.downMbps,
          liveUpMbps: live?.upMbps,
        }),
      },
    };
  });

  // 2. PON Ports for this OLT
  const rawPonPorts =
    Array.isArray(state?.pon_ports) && state.pon_ports.length > 0
      ? state.pon_ports.filter(Boolean)
      : INITIAL_DB_STATE.pon_ports;
  const filteredPonPorts = rawPonPorts
    .filter((p) => p.olt_id === effectiveOltId)
    .sort((a, b) => a.port_number - b.port_number);
  const ponRecords =
    filteredPonPorts.length > 0
      ? filteredPonPorts
      : INITIAL_DB_STATE.pon_ports;

  const ponPorts = ponRecords.map((p, idx) => {
    const portNum = p.port_number || idx + 1;
    const ifName = p.interface_name || `gpon-olt_1/${p.slot || 3}/${portNum}`;
    const portOnus = oltConfiguredOnus.filter((u) => u.port === portNum);
    const onlineCount =
      portOnus.filter((u) => u.phase_state === 'working').length ||
      p.online_onus ||
      0;
    const totalCount = Math.max(portOnus.length, p.total_onus || 0);
    const live = liveMap?.get(ifName.toLowerCase());
    const effectiveStatus = onlineCount > 0 ? 'Up' : p.oper_status || 'Up';
    const txDbm = typeof p.tx_power_dbm === 'number' ? p.tx_power_dbm : 5.2;

    return {
      id: p.id || portNum,
      portNumber: portNum,
      interfaceName: ifName,
      interfaceType: 'PON' as const,
      title: `${ifName} - ${p.description || `Slot ${p.slot || 3} Port ${portNum}`}`,
      subtitle: `${onlineCount}/${totalCount} ONUs Online • ${p.board_model || 'GTGH'} • Tx ${txDbm.toFixed(2)} dBm`,
      status: effectiveStatus,
      activeOnus: onlineCount,
      totalOnus: totalCount,
      periods: {
        Live2h: buildOltInterfacePeriodSeries({
          oltId: effectiveOltId,
          interfaceName: ifName,
          interfaceType: 'PON',
          activeOnuCount: onlineCount,
          operStatus: effectiveStatus,
          period: 'Live2h',
          nowMs,
          liveDownMbps: live?.downMbps,
          liveUpMbps: live?.upMbps,
        }),
        Daily: buildOltInterfacePeriodSeries({
          oltId: effectiveOltId,
          interfaceName: ifName,
          interfaceType: 'PON',
          activeOnuCount: onlineCount,
          operStatus: effectiveStatus,
          period: 'Daily',
          nowMs,
          liveDownMbps: live?.downMbps,
          liveUpMbps: live?.upMbps,
        }),
        Weekly: buildOltInterfacePeriodSeries({
          oltId: effectiveOltId,
          interfaceName: ifName,
          interfaceType: 'PON',
          activeOnuCount: onlineCount,
          operStatus: effectiveStatus,
          period: 'Weekly',
          nowMs,
          liveDownMbps: live?.downMbps,
          liveUpMbps: live?.upMbps,
        }),
        Monthly: buildOltInterfacePeriodSeries({
          oltId: effectiveOltId,
          interfaceName: ifName,
          interfaceType: 'PON',
          activeOnuCount: onlineCount,
          operStatus: effectiveStatus,
          period: 'Monthly',
          nowMs,
          liveDownMbps: live?.downMbps,
          liveUpMbps: live?.upMbps,
        }),
        Yearly: buildOltInterfacePeriodSeries({
          oltId: effectiveOltId,
          interfaceName: ifName,
          interfaceType: 'PON',
          activeOnuCount: onlineCount,
          operStatus: effectiveStatus,
          period: 'Yearly',
          nowMs,
          liveDownMbps: live?.downMbps,
          liveUpMbps: live?.upMbps,
        }),
      },
    };
  });

  return {
    oltId: effectiveOltId,
    oltName: olt?.name || 'ZTE OLT',
    timezone: 'Asia/Jakarta (WIB / UTC+7)',
    polledAtWib: formatJakartaDateTimeFull(nowMs),
    uplinks,
    ponPorts,
  };
}

// GET /api/olts/:id/graphs — Return 24-Hour (5-Min Interval), Daily, Weekly, Monthly, Yearly graphs for Uplinks & PON Ports
app.get('/api/olts/:id/graphs', async (req, res) => {
  try {
    const oltId = Number(req.params.id) || 1;
    const state = await loadDatabaseState();
    res.json({
      ok: true,
      ...buildFullOltGraphsPayload(state, oltId),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/olts/:id/poll-graphs — Live Telnet poll `show interface` for OLT Uplinks & active PON ports
app.post('/api/olts/:id/poll-graphs', async (req, res) => {
  try {
    if (!checkApiRateLimit(req, 'olt-poll-graphs', 60, 60_000)) {
      res.status(429).json({ ok: false, error: 'Rate limit poll grafik OLT tercapai.' });
      return;
    }
    const oltId = Number(req.params.id) || 1;
    const state = await loadDatabaseState();
    const oltsList =
      Array.isArray(state?.olts) && state.olts.length > 0
        ? state.olts.filter(Boolean)
        : INITIAL_DB_STATE.olts;
    const olt =
      oltsList.find((o) => o.id === oltId) ||
      oltsList[0] ||
      INITIAL_DB_STATE.olts[0];
    if (isBlockedSsrfHost(olt.ip_address, { allowLoopback: false }) || !isValidTcpPort(olt.telnet_port)) {
      res.status(400).json({ ok: false, error: 'Alamat OLT diblokir oleh proteksi SSRF.' });
      return;
    }

    const uplinkIfs = (state?.uplink_ports || [])
      .filter(
        (u) =>
          u &&
          u.olt_id === olt.id &&
          /^(?:x?gei|smartgroup)(?:_|\d)/i.test(String(u.name || '').trim()) &&
          !String(u.name || '').includes('.')
      )
      .map((u) => u.name.trim());
    const activePonIfs = (state?.pon_ports || [])
      .filter(
        (p) =>
          p &&
          p.olt_id === olt.id &&
          /^(?:gpon|epon)-olt_\d+\/\d+\/\d+$/i.test(String(p.interface_name || '').trim()) &&
          (p.total_onus > 0 ||
            (state?.onus || []).some(
              (u) => u && u.olt_id === olt.id && u.port === p.port_number
            ))
      )
      .map((p) => p.interface_name.trim());

    const fallbackUplink =
      olt.uplink_interface &&
      /^(?:x?gei|smartgroup)(?:_|\d)/i.test(olt.uplink_interface.trim()) &&
      !olt.uplink_interface.includes('.')
        ? olt.uplink_interface.trim()
        : 'xgei_1/19/1';

    const targetIfs = Array.from(
      new Set([
        ...(uplinkIfs.length > 0 ? uplinkIfs : [fallbackUplink, 'gei_1/19/3']),
        ...(activePonIfs.length > 0
          ? activePonIfs
          : ['gpon-olt_1/3/1', 'gpon-olt_1/3/2', 'gpon-olt_1/3/3', 'gpon-olt_1/3/4']),
      ])
    );

    const cmds = targetIfs.map((ifName) => `show interface ${ifName}`);
    const telnetRes = await executeTelnetSession({
      host: olt.ip_address,
      port: olt.telnet_port,
      username: olt.olt_username,
      password: olt.olt_password,
      enablePassword: olt.enable_password,
      commands: cmds,
      timeoutMs: 16000,
      isBackground: req.headers['x-background-poll'] === '1',
    });

    const nowMs = Date.now();
    const liveMap = new Map<string, { downMbps: number; upMbps: number }>();

    if (telnetRes.reachable && telnetRes.output) {
      const parsedMap = parseZteMultiInterfaceTraffic(telnetRes.output);
      for (const [ifKey, parsed] of parsedMap.entries()) {
        const isUplink =
          /^(?:x?gei|smartgroup)(?:_|\d)/i.test(ifKey) && !ifKey.includes('.');
        const isPonPort = /^(?:gpon|epon)-olt_\d+\/\d+\/\d+$/i.test(ifKey);
        if (!isUplink && !isPonPort) continue;
        const counterKey = `${olt.id}:${ifKey}`;
        const prev = lastOltIfCounterByKey.get(counterKey);

        let deltaDown: number | null = null;
        let deltaUp: number | null = null;

        if (
          prev &&
          nowMs > prev.atMs + 400 &&
          parsed.inBytes !== null &&
          parsed.outBytes !== null &&
          parsed.inBytes >= prev.inBytes &&
          parsed.outBytes >= prev.outBytes
        ) {
          const elapsedSec = (nowMs - prev.atMs) / 1000;
          const dInMbps = ((parsed.inBytes - prev.inBytes) * 8) / (elapsedSec * 1_000_000);
          const dOutMbps = ((parsed.outBytes - prev.outBytes) * 8) / (elapsedSec * 1_000_000);
          deltaDown = Number(Math.min(10000, isUplink ? dInMbps : dOutMbps).toFixed(2));
          deltaUp = Number(Math.min(10000, isUplink ? dOutMbps : dInMbps).toFixed(2));
        }

        const downMbps =
          deltaDown !== null && deltaDown > 0
            ? deltaDown
            : parsed.downloadMbps !== null
            ? Number(parsed.downloadMbps.toFixed(2))
            : 0;
        const upMbps =
          deltaUp !== null && deltaUp > 0
            ? deltaUp
            : parsed.uploadMbps !== null
            ? Number(parsed.uploadMbps.toFixed(2))
            : 0;

        if (parsed.inBytes !== null && parsed.outBytes !== null) {
          lastOltIfCounterByKey.set(counterKey, {
            atMs: nowMs,
            inBytes: parsed.inBytes,
            outBytes: parsed.outBytes,
            lastDownMbps: downMbps,
            lastUpMbps: upMbps,
          });
        }

        liveMap.set(ifKey, { downMbps, upMbps });
        recordOltInterfaceSample({
          olt_id: olt.id,
          interface_name: ifKey,
          interface_type: isUplink ? 'UPLINK' : 'PON',
          recorded_at: nowMs,
          download_mbps: downMbps,
          upload_mbps: upMbps,
          in_bytes: parsed.inBytes || 0,
          out_bytes: parsed.outBytes || 0,
        });
      }
    }

    res.json({
      ok: true,
      reachable: telnetRes.reachable,
      ...buildFullOltGraphsPayload(state, olt.id, liveMap),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/olts/:id/import-config — Parse `#show running-config` and populate PostgreSQL
app.post(
  '/api/olts/:id/import-config',
  requireRoles('ADMIN', 'OPERATOR', 'TECHNICIAN'),
  async (req, res) => {
    try {
      const authUser = (req as AuthedRequest).authUser;
      const oltId = Number(req.params.id);
      if (!Number.isInteger(oltId) || oltId <= 0) {
        res.status(400).json({ error: 'OLT ID tidak valid.' });
        return;
      }
      const { rawConfig } = (req.body || {}) as { rawConfig?: string };
      if (!rawConfig || !rawConfig.trim()) {
        res.status(400).json({ error: 'rawConfig is empty' });
        return;
      }
      if (rawConfig.length > 2_000_000) {
        res.status(413).json({ error: 'Ukuran konfigurasi terlalu besar (maks. 2MB).' });
        return;
      }

      const state = await loadDatabaseState();
      const olt = state.olts.find((o) => o.id === oltId) || state.olts[0];
      if (!olt) {
        res.status(404).json({ error: `OLT ID ${oltId} not found in database` });
        return;
      }

      const { nextState, summary } = applyRunningConfigAndLiveTelemetryToState({
        state,
        oltId: olt.id,
        rawConfig,
        rawUncfgOutput: rawConfig,
        rawStateOutput: rawConfig,
        rawCardOutput: rawConfig,
        sourceLabel: 'Manual Running-Config Import',
      });

      await saveDatabaseState(nextState);
      res.json({
        ok: true,
        imported: summary,
        state: sanitizeStateForClient(nextState, authUser?.role),
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  }
);

// POST /api/olts/:id/poll-uncfg — Strictly executes `show gpon onu uncfg` via Telnet (NO full OLT sync!)
app.post(
  '/api/olts/:id/poll-uncfg',
  requireRoles('ADMIN', 'OPERATOR', 'TECHNICIAN'),
  async (req, res) => {
    try {
      const authUser = (req as AuthedRequest).authUser;
      if (!checkApiRateLimit(req, 'poll-uncfg', 40, 60_000)) {
        res.status(429).json({ ok: false, error: 'Rate limit poll unconfigured ONU tercapai.' });
        return;
      }
      const oltId = Number(req.params.id);
      if (!Number.isInteger(oltId) || oltId <= 0) {
        res.status(400).json({ ok: false, error: 'OLT ID tidak valid.' });
        return;
      }
      const { manualCliOutput, oltRecord } = (req.body || {}) as {
        manualCliOutput?: string;
        oltRecord?: Partial<OltRecord>;
      };
      const state = await loadDatabaseState();
      const dbOlt = state.olts.find((o) => o.id === oltId) || state.olts[0];
      // Pastikan password yang dimasking ('••••••••') tidak pernah menimpa kredensial asli di DB
      const safeOverrideOlt = oltRecord
        ? {
            ...oltRecord,
            olt_password:
              oltRecord.olt_password && oltRecord.olt_password !== MASKED_SECRET
                ? oltRecord.olt_password
                : dbOlt?.olt_password || '',
            enable_password:
              oltRecord.enable_password && oltRecord.enable_password !== MASKED_SECRET
                ? oltRecord.enable_password
                : dbOlt?.enable_password || 'zxr10',
          }
        : undefined;

      const olt = dbOlt
        ? { ...dbOlt, ...(isAdminRole(authUser?.role) && safeOverrideOlt ? safeOverrideOlt : {}), id: dbOlt.id }
        : isAdminRole(authUser?.role) && oltRecord?.ip_address
        ? ({
            id: oltId,
            name: oltRecord.name || `OLT-${oltId}`,
            ip_address: oltRecord.ip_address,
            telnet_port: Number(oltRecord.telnet_port || 23),
            olt_username: oltRecord.olt_username || 'zte',
            olt_password:
              oltRecord.olt_password && oltRecord.olt_password !== MASKED_SECRET
                ? oltRecord.olt_password
                : '',
            enable_password:
              oltRecord.enable_password && oltRecord.enable_password !== MASKED_SECRET
                ? oltRecord.enable_password
                : 'zxr10',
          } as OltRecord)
        : undefined;

      if (!olt) {
        res.status(404).json({ ok: false, error: 'OLT not found in database' });
        return;
      }
      if (isBlockedSsrfHost(olt.ip_address, { allowLoopback: false }) || !isValidTcpPort(olt.telnet_port)) {
        res.status(400).json({ ok: false, error: 'Host atau port OLT tidak valid / diblokir oleh proteksi SSRF.' });
        return;
      }

      let rawOutput = manualCliOutput || '';
      let telnetReachable = Boolean(manualCliOutput);
      let telnetError: string | undefined;

      if (!rawOutput) {
        const uncfgCmds = hasOltEponBoard(state, olt.id)
          ? ['show gpon onu uncfg', 'show onu unauthentication']
          : ['show gpon onu uncfg'];
        const telnetRes = await executeTelnetSession({
          host: olt.ip_address,
          port: olt.telnet_port,
          username: olt.olt_username,
          password: olt.olt_password,
          enablePassword: olt.enable_password,
          commands: uncfgCmds,
          timeoutMs: 12000,
        });
        telnetReachable = telnetRes.reachable;
        rawOutput = telnetRes.output;
        telnetError = telnetRes.error;

        if (!telnetRes.reachable) {
          const cascaded = cascadeOfflineOltsToOnusAndPorts({
            ...state,
            olts: state.olts.map((o) =>
              o.id === olt.id ? { ...o, status: 'OFFLINE' as const } : o
            ),
          });
          await saveDatabaseState(cascaded.state);
          res.json({
            ok: false,
            telnetReachable: false,
            discoveredCount: 0,
            discovered: [],
            rawOutput,
            error:
              telnetError ||
              `Gagal terhubung ke OLT ${olt.ip_address}:${olt.telnet_port} via Telnet (OLT Offline)`,
            state: sanitizeStateForClient(cascaded.state, authUser?.role),
          });
          return;
        }
      }

    const discovered = parseZteUncfgOutput(rawOutput);
    const latestState = await loadDatabaseState();

    // Pertahankan seluruh ONU terkonfigurasi tanpa menyentuh konfigurasi/VLAN/Zone/ODP OLT!
    const preservedOnus = latestState.onus.filter(
      (u) => u.olt_id !== olt.id || u.is_authorized
    );
    const prevUncfgBySn = new Map(
      latestState.onus
        .filter((u) => u.olt_id === olt.id && !u.is_authorized)
        .map((u) => [u.serial_number.toUpperCase(), u])
    );

    const seenUncfgSns = new Set<string>();
    const newUnconfiguredOnus: OnuRecord[] = [];
    const discoveredIso = new Date().toISOString();

    for (let i = 0; i < discovered.length; i++) {
      const d = discovered[i];
      const snUpper = d.serialNumber.toUpperCase();
      if (seenUncfgSns.has(snUpper)) continue;
      seenUncfgSns.add(snUpper);
      const prev = prevUncfgBySn.get(snUpper);

      newUnconfiguredOnus.push({
        id: prev?.id || Date.now() + i + Math.floor(Math.random() * 10000),
        olt_id: olt.id,
        pon_port_id: olt.id * 100 + d.port,
        board: d.slot,
        port: d.port,
        onu_index: null,
        serial_number: d.serialNumber,
        onu_type: d.onuModel || 'ALL',
        is_authorized: false,
        customer_name: null,
        address: null,
        external_id: d.serialNumber,
        zone_id: null,
        odb_id: null,
        odb_port: null,
        vlan_id:
          latestState.vlans.find((v) => v.olt_id === olt.id && v.vlan_id === 101)?.id ||
          latestState.vlans.find((v) => v.vlan_id === 101)?.id ||
          101,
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
        onu_rx_dbm: -21.5,
        onu_tx_dbm: 2.3,
        olt_rx_dbm: -24.8,
        distance_m: 480,
        temperature_c: 40,
        ip_address: null,
        firmware_ver: d.firmwareVersion || 'V2.1.0',
        detected_ago: prev?.detected_ago || discoveredIso,
        last_online_at: prev?.last_online_at || discoveredIso,
        last_offline_reason: 'Waiting Authorization',
      });
    }

    const nextState: SmartOltDatabaseState = {
      ...latestState,
      onus: [...preservedOnus, ...newUnconfiguredOnus],
    };
    await saveDatabaseState(nextState);
    const uncfgTenantId = (req as AuthedRequest).authTenantId || getActiveTenantId();
    sseEventHub.broadcast(
      uncfgTenantId,
      'uncfg_discovered',
      {
        oltId: olt.id,
        discoveredCount: newUnconfiguredOnus.length,
        uncfgOnus: newUnconfiguredOnus,
        updatedAt: new Date().toISOString(),
      },
      olt.id
    );

      res.json({
        ok: true,
        telnetReachable,
        discoveredCount: newUnconfiguredOnus.length,
        discovered,
        rawOutput,
        state: sanitizeStateForClient(nextState, authUser?.role),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  }
);

// Phase 4: Instantiate server-side background OLT poller daemon (strictly LOW VTY priority)
const oltBackgroundScheduler = new OltBackgroundScheduler({
  getTenantIds: () => {
    const ids = new Set<string>([ROOT_TENANT_ID]);
    try {
      for (const t of listAllTenantsSync()) {
        if (t.status === 'ACTIVE' && !isTenantExpired(t)) {
          ids.add(t.id);
        }
      }
    } catch {
      // fallback to root tenant only
    }
    return Array.from(ids);
  },
  loadState: (tenantId) => loadDatabaseState(tenantId),
  saveState: (state, tenantId) => saveDatabaseState(state, tenantId),
  isBlockedOlt: (olt) =>
    isBlockedSsrfHost(olt.ip_address, { allowLoopback: false }) ||
    !isValidTcpPort(olt.telnet_port),
  executeLowPriorityTelnet: (olt, commands, timeoutMs) =>
    executeTelnetSession({
      host: olt.ip_address,
      port: olt.telnet_port,
      username: olt.olt_username,
      password: olt.olt_password,
      enablePassword: olt.enable_password,
      commands,
      timeoutMs,
      isBackground: true,
      priority: 'LOW',
    }),
  recordOpticalSample: (sample) => recordOnuTelemetrySample(sample),
  upsertSingleOnu: (tenantId, onu) => onuIndexStore.upsertSingleOnu(tenantId, onu),
  broadcastSse: (tenantId, event, payload, targetOltId) =>
    sseEventHub.broadcast(tenantId, event, payload, targetOltId),
});

// ============================================================================
// 4. VITE MIDDLEWARE (DEV) OR STATIC ASSETS (PROD / DOCKER PORT 3006)
// ============================================================================
async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const port = Number(process.env.PORT) || 3000;

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const bindHost =
    process.env.BIND_HOST ||
    (isAiStudioWorkspace ? '0.0.0.0' : '0.0.0.0');

  app.listen(port, bindHost, () => {
    console.log(
      `[JETCYBERNET SmartOLT Server] Running on http://${bindHost}:${port} | Target DB: ${currentPgConfig.user}@${currentPgConfig.host}:${currentPgConfig.port}/${currentPgConfig.database}`
    );
    void initPostgresConnection(currentPgConfig);
    if (process.env.DISABLE_BG_SCHEDULER !== '1') {
      oltBackgroundScheduler.start();
    }
  });
}

startServer();
