import type Database from 'better-sqlite3';
import type {
  OnuRecord,
  ProvisioningLogRecord,
  SmartOltDatabaseState,
} from '../../src/services/mockDatabase.js';

export interface OnuQueryFilters {
  tenantId: string;
  isAuthorized?: boolean;
  oltId?: number | null;
  allowedOltIds?: number[] | null; // null = unrestricted
  board?: number | null;
  port?: number | null;
  zoneId?: number | null;
  odbId?: number | null;
  vlanId?: number | null; // matches either vlan record id or numeric vlan_id via map
  vlanRecordIds?: number[] | null;
  status?: 'ALL' | 'ONLINE' | 'OFFLINE' | 'LOS' | 'PWRFAIL' | 'NA';
  signal?: 'ALL' | 'LOW' | 'GOOD' | 'WARNING' | 'CRITICAL';
  q?: string;
  sortField?: string;
  sortDir?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}

export interface OnuPaginatedResult {
  items: OnuRecord[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  counts: {
    all: number;
    online: number;
    offline: number;
    los: number;
    pwrfail: number;
    na: number;
    lowSignal: number;
    goodSignal: number;
    warningSignal: number;
    criticalSignal: number;
  };
  queryMs: number;
}

export interface DashboardSummaryResult {
  waitingAuth: number;
  totalAuthorized: number;
  online: number;
  offline: number;
  los: number;
  powerFail: number;
  lowSignal: number;
  criticalSignal: number;
  oltsTotal: number;
  oltsOnline: number;
  queryMs: number;
}

export class OnuIndexStore {
  private readonly upsertOnuStmt: Database.Statement;
  private readonly deleteTenantOnusStmt: Database.Statement;
  private readonly upsertLogStmt: Database.Statement;
  private readonly deleteTenantLogsStmt: Database.Statement;
  private readonly syncTenantTxn: Database.Transaction<
    (tenantId: string, onus: OnuRecord[], logs: ProvisioningLogRecord[]) => void
  >;

  constructor(private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS onus_indexed (
        tenant_id TEXT NOT NULL,
        id INTEGER NOT NULL,
        olt_id INTEGER NOT NULL,
        board INTEGER NOT NULL DEFAULT 1,
        port INTEGER NOT NULL DEFAULT 1,
        onu_index INTEGER DEFAULT NULL,
        is_authorized INTEGER NOT NULL DEFAULT 0,
        serial_number TEXT NOT NULL,
        onu_type TEXT NOT NULL DEFAULT 'ALL',
        customer_name TEXT DEFAULT '',
        address TEXT DEFAULT '',
        external_id TEXT DEFAULT '',
        zone_id INTEGER DEFAULT NULL,
        odb_id INTEGER DEFAULT NULL,
        vlan_id INTEGER DEFAULT NULL,
        pppoe_username TEXT DEFAULT '',
        ip_address TEXT DEFAULT '',
        phase_state TEXT NOT NULL DEFAULT 'working',
        onu_rx_dbm REAL DEFAULT NULL,
        olt_rx_dbm REAL DEFAULT NULL,
        onu_tx_dbm REAL DEFAULT NULL,
        auth_date_label TEXT DEFAULT '',
        search_text TEXT NOT NULL DEFAULT '',
        json_data TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, id)
      );

      CREATE INDEX IF NOT EXISTS idx_onus_idx_tenant_auth_olt
        ON onus_indexed(tenant_id, is_authorized, olt_id, phase_state);
      CREATE INDEX IF NOT EXISTS idx_onus_idx_tenant_board_port
        ON onus_indexed(tenant_id, is_authorized, board, port, onu_index);
      CREATE INDEX IF NOT EXISTS idx_onus_idx_tenant_sn
        ON onus_indexed(tenant_id, serial_number);
      CREATE INDEX IF NOT EXISTS idx_onus_idx_tenant_rx
        ON onus_indexed(tenant_id, is_authorized, onu_rx_dbm);

      CREATE TABLE IF NOT EXISTS provisioning_logs_indexed (
        tenant_id TEXT NOT NULL,
        id INTEGER NOT NULL,
        olt_id INTEGER NOT NULL,
        onu_id INTEGER DEFAULT NULL,
        serial_number TEXT NOT NULL DEFAULT '',
        action_type TEXT NOT NULL DEFAULT '',
        execution_status TEXT NOT NULL DEFAULT 'SUCCESS',
        search_text TEXT NOT NULL DEFAULT '',
        json_data TEXT NOT NULL,
        PRIMARY KEY (tenant_id, id)
      );

      CREATE INDEX IF NOT EXISTS idx_prov_logs_idx_tenant_id
        ON provisioning_logs_indexed(tenant_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_prov_logs_idx_tenant_olt
        ON provisioning_logs_indexed(tenant_id, olt_id, id DESC);
    `);

    this.upsertOnuStmt = this.db.prepare(`
      INSERT INTO onus_indexed (
        tenant_id, id, olt_id, board, port, onu_index, is_authorized,
        serial_number, onu_type, customer_name, address, external_id,
        zone_id, odb_id, vlan_id, pppoe_username, ip_address, phase_state,
        onu_rx_dbm, olt_rx_dbm, onu_tx_dbm, auth_date_label, search_text,
        json_data, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?
      )
      ON CONFLICT(tenant_id, id) DO UPDATE SET
        olt_id = excluded.olt_id,
        board = excluded.board,
        port = excluded.port,
        onu_index = excluded.onu_index,
        is_authorized = excluded.is_authorized,
        serial_number = excluded.serial_number,
        onu_type = excluded.onu_type,
        customer_name = excluded.customer_name,
        address = excluded.address,
        external_id = excluded.external_id,
        zone_id = excluded.zone_id,
        odb_id = excluded.odb_id,
        vlan_id = excluded.vlan_id,
        pppoe_username = excluded.pppoe_username,
        ip_address = excluded.ip_address,
        phase_state = excluded.phase_state,
        onu_rx_dbm = excluded.onu_rx_dbm,
        olt_rx_dbm = excluded.olt_rx_dbm,
        onu_tx_dbm = excluded.onu_tx_dbm,
        auth_date_label = excluded.auth_date_label,
        search_text = excluded.search_text,
        json_data = excluded.json_data,
        updated_at = excluded.updated_at
    `);

    this.deleteTenantOnusStmt = this.db.prepare(
      `DELETE FROM onus_indexed WHERE tenant_id = ?`
    );

    this.upsertLogStmt = this.db.prepare(`
      INSERT INTO provisioning_logs_indexed (
        tenant_id, id, olt_id, onu_id, serial_number, action_type,
        execution_status, search_text, json_data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, id) DO UPDATE SET
        olt_id = excluded.olt_id,
        onu_id = excluded.onu_id,
        serial_number = excluded.serial_number,
        action_type = excluded.action_type,
        execution_status = excluded.execution_status,
        search_text = excluded.search_text,
        json_data = excluded.json_data
    `);

    this.deleteTenantLogsStmt = this.db.prepare(
      `DELETE FROM provisioning_logs_indexed WHERE tenant_id = ?`
    );

    this.syncTenantTxn = this.db.transaction(
      (tenantId: string, onus: OnuRecord[], logs: ProvisioningLogRecord[]) => {
        const now = Date.now();
        this.deleteTenantOnusStmt.run(tenantId);
        for (const u of onus) {
          this.runUpsertOnu(tenantId, u, now);
        }
        this.deleteTenantLogsStmt.run(tenantId);
        const boundedLogs = logs.slice(0, 500);
        for (const l of boundedLogs) {
          const searchText = [
            l.serial_number,
            l.action_type,
            l.interface_target,
            l.summary_text || '',
            l.executed_by || '',
          ]
            .join(' ')
            .toLowerCase();
          this.upsertLogStmt.run(
            tenantId,
            Number(l.id) || 0,
            Number(l.olt_id) || 1,
            l.onu_id ?? null,
            String(l.serial_number || ''),
            String(l.action_type || ''),
            String(l.execution_status || 'SUCCESS'),
            searchText,
            JSON.stringify(l)
          );
        }
      }
    );
  }

  private runUpsertOnu(tenantId: string, u: OnuRecord, now: number): void {
    const coord = `1/${u.board || 1}/${u.port || 1}${u.onu_index != null ? `:${u.onu_index}` : ''}`;
    const searchText = [
      u.serial_number || '',
      u.customer_name || '',
      u.pppoe_username || '',
      u.ip_address || '',
      u.external_id || '',
      u.address || '',
      u.onu_type || '',
      coord,
    ]
      .join(' ')
      .toLowerCase();

    this.upsertOnuStmt.run(
      tenantId,
      Number(u.id),
      Number(u.olt_id) || 1,
      Number(u.board) || 1,
      Number(u.port) || 1,
      u.onu_index ?? null,
      u.is_authorized ? 1 : 0,
      String(u.serial_number || '').toUpperCase(),
      String(u.onu_type || 'ALL'),
      String(u.customer_name || ''),
      String(u.address || ''),
      String(u.external_id || ''),
      u.zone_id ?? null,
      u.odb_id ?? null,
      u.vlan_id ?? null,
      String(u.pppoe_username || ''),
      String(u.ip_address || ''),
      String(u.phase_state || 'working'),
      typeof u.onu_rx_dbm === 'number' && Number.isFinite(u.onu_rx_dbm) ? u.onu_rx_dbm : null,
      typeof u.olt_rx_dbm === 'number' && Number.isFinite(u.olt_rx_dbm) ? u.olt_rx_dbm : null,
      typeof u.onu_tx_dbm === 'number' && Number.isFinite(u.onu_tx_dbm) ? u.onu_tx_dbm : null,
      String(u.auth_date_label || ''),
      searchText,
      JSON.stringify(u),
      now
    );
  }

  syncState(tenantId: string, state: SmartOltDatabaseState): void {
    try {
      this.syncTenantTxn(
        tenantId,
        Array.isArray(state.onus) ? state.onus : [],
        Array.isArray(state.provisioning_logs) ? state.provisioning_logs : []
      );
    } catch (err) {
      console.warn('[OnuIndexStore sync warning]:', (err as Error).message);
    }
  }

  upsertSingleOnu(tenantId: string, onu: OnuRecord): void {
    try {
      this.runUpsertOnu(tenantId, onu, Date.now());
    } catch (err) {
      console.warn('[OnuIndexStore single upsert warning]:', (err as Error).message);
    }
  }

  ensureSynced(tenantId: string, state: SmartOltDatabaseState): void {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM onus_indexed WHERE tenant_id = ?`)
      .get(tenantId) as { cnt: number } | undefined;
    if (!row || (row.cnt === 0 && state.onus.length > 0)) {
      this.syncState(tenantId, state);
    }
  }

  queryOnus(filters: OnuQueryFilters): OnuPaginatedResult {
    const startMs = Date.now();
    const baseWhere: string[] = ['tenant_id = ?'];
    const baseParams: unknown[] = [filters.tenantId];

    if (typeof filters.isAuthorized === 'boolean') {
      baseWhere.push('is_authorized = ?');
      baseParams.push(filters.isAuthorized ? 1 : 0);
    }
    if (filters.allowedOltIds !== undefined && filters.allowedOltIds !== null) {
      if (filters.allowedOltIds.length === 0) {
        return {
          items: [],
          total: 0,
          page: 1,
          limit: filters.limit || 50,
          totalPages: 1,
          counts: {
            all: 0,
            online: 0,
            offline: 0,
            los: 0,
            pwrfail: 0,
            na: 0,
            lowSignal: 0,
            goodSignal: 0,
            warningSignal: 0,
            criticalSignal: 0,
          },
          queryMs: Date.now() - startMs,
        };
      }
      baseWhere.push(`olt_id IN (${filters.allowedOltIds.map(() => '?').join(',')})`);
      baseParams.push(...filters.allowedOltIds);
    }
    if (filters.oltId && filters.oltId > 0) {
      baseWhere.push('olt_id = ?');
      baseParams.push(filters.oltId);
    }
    if (filters.board && filters.board > 0) {
      baseWhere.push('board = ?');
      baseParams.push(filters.board);
    }
    if (filters.port && filters.port > 0) {
      baseWhere.push('port = ?');
      baseParams.push(filters.port);
    }
    if (filters.zoneId && filters.zoneId > 0) {
      baseWhere.push('zone_id = ?');
      baseParams.push(filters.zoneId);
    }
    if (filters.odbId && filters.odbId > 0) {
      baseWhere.push('odb_id = ?');
      baseParams.push(filters.odbId);
    }
    if (filters.vlanRecordIds && filters.vlanRecordIds.length > 0) {
      baseWhere.push(`vlan_id IN (${filters.vlanRecordIds.map(() => '?').join(',')})`);
      baseParams.push(...filters.vlanRecordIds);
    } else if (filters.vlanId && filters.vlanId > 0) {
      baseWhere.push('vlan_id = ?');
      baseParams.push(filters.vlanId);
    }
    if (filters.q && filters.q.trim()) {
      const terms = filters.q.trim().toLowerCase().split(/\s+/).slice(0, 5);
      for (const term of terms) {
        baseWhere.push('search_text LIKE ?');
        baseParams.push(`%${term}%`);
      }
    }

    const baseClause = baseWhere.join(' AND ');

    // 1. Fast single-pass facet counts on base criteria
    const countRow = this.db
      .prepare(
        `SELECT
          COUNT(*) AS all_cnt,
          SUM(CASE WHEN phase_state = 'working' THEN 1 ELSE 0 END) AS online_cnt,
          SUM(CASE WHEN phase_state = 'OffLine' THEN 1 ELSE 0 END) AS offline_cnt,
          SUM(CASE WHEN phase_state = 'LOS' THEN 1 ELSE 0 END) AS los_cnt,
          SUM(CASE WHEN phase_state = 'DyingGasp' THEN 1 ELSE 0 END) AS pwrfail_cnt,
          SUM(CASE WHEN phase_state NOT IN ('working','OffLine','LOS','DyingGasp') THEN 1 ELSE 0 END) AS na_cnt,
          SUM(CASE WHEN onu_rx_dbm IS NOT NULL AND onu_rx_dbm <= -27.0 THEN 1 ELSE 0 END) AS low_sig_cnt,
          SUM(CASE WHEN onu_rx_dbm IS NOT NULL AND onu_rx_dbm > -25.0 AND onu_rx_dbm < -8.0 THEN 1 ELSE 0 END) AS good_sig_cnt,
          SUM(CASE WHEN onu_rx_dbm IS NOT NULL AND onu_rx_dbm <= -25.0 AND onu_rx_dbm > -28.0 THEN 1 ELSE 0 END) AS warn_sig_cnt,
          SUM(CASE WHEN onu_rx_dbm IS NOT NULL AND (onu_rx_dbm <= -28.0 OR onu_rx_dbm >= -8.0) THEN 1 ELSE 0 END) AS crit_sig_cnt
         FROM onus_indexed WHERE ${baseClause}`
      )
      .get(...baseParams) as Record<string, number> | undefined;

    // 2. Apply status + signal filters for the paginated slice
    const fullWhere = [...baseWhere];
    const fullParams = [...baseParams];

    if (filters.status && filters.status !== 'ALL') {
      if (filters.status === 'ONLINE') fullWhere.push(`phase_state = 'working'`);
      else if (filters.status === 'OFFLINE') fullWhere.push(`phase_state = 'OffLine'`);
      else if (filters.status === 'LOS') fullWhere.push(`phase_state = 'LOS'`);
      else if (filters.status === 'PWRFAIL') fullWhere.push(`phase_state = 'DyingGasp'`);
      else if (filters.status === 'NA')
        fullWhere.push(`phase_state NOT IN ('working','OffLine','LOS','DyingGasp')`);
    }

    if (filters.signal && filters.signal !== 'ALL') {
      if (filters.signal === 'LOW')
        fullWhere.push(`onu_rx_dbm IS NOT NULL AND onu_rx_dbm <= -27.0`);
      else if (filters.signal === 'GOOD')
        fullWhere.push(`onu_rx_dbm IS NOT NULL AND onu_rx_dbm > -25.0 AND onu_rx_dbm < -8.0`);
      else if (filters.signal === 'WARNING')
        fullWhere.push(`onu_rx_dbm IS NOT NULL AND onu_rx_dbm <= -25.0 AND onu_rx_dbm > -28.0`);
      else if (filters.signal === 'CRITICAL')
        fullWhere.push(`onu_rx_dbm IS NOT NULL AND (onu_rx_dbm <= -28.0 OR onu_rx_dbm >= -8.0)`);
    }

    const fullClause = fullWhere.join(' AND ');
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM onus_indexed WHERE ${fullClause}`)
      .get(...fullParams) as { cnt: number } | undefined;
    const total = Number(totalRow?.cnt || 0);

    const limit = Math.min(1000, Math.max(10, Number(filters.limit) || 50));
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, Number(filters.page) || 1));
    const offset = (page - 1) * limit;

    const dir = filters.sortDir === 'desc' ? 'DESC' : 'ASC';
    const orderMap: Record<string, string> = {
      status: `phase_state ${dir}, board ASC, port ASC, onu_index ASC`,
      name: `customer_name ${dir}, serial_number ASC`,
      sn: `serial_number ${dir}`,
      olt: `olt_id ${dir}, board ASC, port ASC, onu_index ASC`,
      board: `board ${dir}, port ASC, onu_index ASC`,
      port: `port ${dir}, onu_index ASC`,
      signal: `COALESCE(onu_rx_dbm, -999) ${dir}`,
      vlan: `COALESCE(vlan_id, 0) ${dir}`,
      type: `onu_type ${dir}`,
      auth_date: `auth_date_label ${dir}`,
    };
    const orderSql =
      (filters.sortField && orderMap[filters.sortField.toLowerCase()]) ||
      `olt_id ASC, board ASC, port ASC, COALESCE(onu_index, 9999) ASC`;

    const rows = this.db
      .prepare(
        `SELECT json_data FROM onus_indexed WHERE ${fullClause} ORDER BY ${orderSql} LIMIT ? OFFSET ?`
      )
      .all(...fullParams, limit, offset) as Array<{ json_data: string }>;

    const items: OnuRecord[] = [];
    for (const r of rows) {
      try {
        items.push(JSON.parse(r.json_data) as OnuRecord);
      } catch {
        // ignore corrupted row
      }
    }

    return {
      items,
      total,
      page,
      limit,
      totalPages,
      counts: {
        all: Number(countRow?.all_cnt || 0),
        online: Number(countRow?.online_cnt || 0),
        offline: Number(countRow?.offline_cnt || 0),
        los: Number(countRow?.los_cnt || 0),
        pwrfail: Number(countRow?.pwrfail_cnt || 0),
        na: Number(countRow?.na_cnt || 0),
        lowSignal: Number(countRow?.low_sig_cnt || 0),
        goodSignal: Number(countRow?.good_sig_cnt || 0),
        warningSignal: Number(countRow?.warn_sig_cnt || 0),
        criticalSignal: Number(countRow?.crit_sig_cnt || 0),
      },
      queryMs: Date.now() - startMs,
    };
  }

  getDashboardSummary(
    tenantId: string,
    state: SmartOltDatabaseState,
    allowedOltIds?: number[] | null
  ): DashboardSummaryResult {
    const startMs = Date.now();
    this.ensureSynced(tenantId, state);

    const where: string[] = ['tenant_id = ?'];
    const params: unknown[] = [tenantId];

    if (allowedOltIds !== undefined && allowedOltIds !== null) {
      if (allowedOltIds.length === 0) {
        return {
          waitingAuth: 0,
          totalAuthorized: 0,
          online: 0,
          offline: 0,
          los: 0,
          powerFail: 0,
          lowSignal: 0,
          criticalSignal: 0,
          oltsTotal: 0,
          oltsOnline: 0,
          queryMs: Date.now() - startMs,
        };
      }
      where.push(`olt_id IN (${allowedOltIds.map(() => '?').join(',')})`);
      params.push(...allowedOltIds);
    }

    const row = this.db
      .prepare(
        `SELECT
          SUM(CASE WHEN is_authorized = 0 THEN 1 ELSE 0 END) AS waiting_auth,
          SUM(CASE WHEN is_authorized = 1 THEN 1 ELSE 0 END) AS total_auth,
          SUM(CASE WHEN is_authorized = 1 AND phase_state = 'working' THEN 1 ELSE 0 END) AS online_cnt,
          SUM(CASE WHEN is_authorized = 1 AND phase_state != 'working' THEN 1 ELSE 0 END) AS offline_cnt,
          SUM(CASE WHEN is_authorized = 1 AND phase_state = 'LOS' THEN 1 ELSE 0 END) AS los_cnt,
          SUM(CASE WHEN is_authorized = 1 AND phase_state = 'DyingGasp' THEN 1 ELSE 0 END) AS pwrfail_cnt,
          SUM(CASE WHEN is_authorized = 1 AND onu_rx_dbm IS NOT NULL AND onu_rx_dbm <= -27.0 THEN 1 ELSE 0 END) AS low_sig,
          SUM(CASE WHEN is_authorized = 1 AND onu_rx_dbm IS NOT NULL AND (onu_rx_dbm <= -28.0 OR onu_rx_dbm >= -8.0) THEN 1 ELSE 0 END) AS crit_sig
         FROM onus_indexed WHERE ${where.join(' AND ')}`
      )
      .get(...params) as Record<string, number> | undefined;

    const visibleOlts =
      allowedOltIds !== undefined && allowedOltIds !== null
        ? state.olts.filter((o) => allowedOltIds.includes(o.id))
        : state.olts;

    return {
      waitingAuth: Number(row?.waiting_auth || 0),
      totalAuthorized: Number(row?.total_auth || 0),
      online: Number(row?.online_cnt || 0),
      offline: Number(row?.offline_cnt || 0),
      los: Number(row?.los_cnt || 0),
      powerFail: Number(row?.pwrfail_cnt || 0),
      lowSignal: Number(row?.low_sig || 0),
      criticalSignal: Number(row?.crit_sig || 0),
      oltsTotal: visibleOlts.length,
      oltsOnline: visibleOlts.filter((o) => o.status === 'ONLINE').length,
      queryMs: Date.now() - startMs,
    };
  }

  queryLogs(params: {
    tenantId: string;
    oltId?: number | null;
    allowedOltIds?: number[] | null;
    onuId?: number | null;
    status?: string;
    q?: string;
    page?: number;
    limit?: number;
  }): {
    items: ProvisioningLogRecord[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    queryMs: number;
  } {
    const startMs = Date.now();
    const where: string[] = ['tenant_id = ?'];
    const args: unknown[] = [params.tenantId];

    if (params.allowedOltIds !== undefined && params.allowedOltIds !== null) {
      if (params.allowedOltIds.length === 0) {
        return { items: [], total: 0, page: 1, limit: 50, totalPages: 1, queryMs: 0 };
      }
      where.push(`olt_id IN (${params.allowedOltIds.map(() => '?').join(',')})`);
      args.push(...params.allowedOltIds);
    }
    if (params.oltId && params.oltId > 0) {
      where.push('olt_id = ?');
      args.push(params.oltId);
    }
    if (params.onuId && params.onuId > 0) {
      where.push('onu_id = ?');
      args.push(params.onuId);
    }
    if (params.status && params.status !== 'ALL') {
      where.push('execution_status = ?');
      args.push(params.status.toUpperCase());
    }
    if (params.q && params.q.trim()) {
      where.push('search_text LIKE ?');
      args.push(`%${params.q.trim().toLowerCase()}%`);
    }

    const clause = where.join(' AND ');
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM provisioning_logs_indexed WHERE ${clause}`)
      .get(...args) as { cnt: number } | undefined;
    const total = Number(totalRow?.cnt || 0);
    const limit = Math.min(200, Math.max(10, Number(params.limit) || 50));
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, Number(params.page) || 1));
    const offset = (page - 1) * limit;

    const rows = this.db
      .prepare(
        `SELECT json_data FROM provisioning_logs_indexed WHERE ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`
      )
      .all(...args, limit, offset) as Array<{ json_data: string }>;

    const items: ProvisioningLogRecord[] = [];
    for (const r of rows) {
      try {
        items.push(JSON.parse(r.json_data) as ProvisioningLogRecord);
      } catch {
        // ignore
      }
    }

    return { items, total, page, limit, totalPages, queryMs: Date.now() - startMs };
  }
}
