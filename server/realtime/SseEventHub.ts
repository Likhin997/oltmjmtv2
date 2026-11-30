import type { Response } from 'express';

export type SseEventType =
  | 'connected'
  | 'onu_signal_updated'
  | 'uncfg_discovered'
  | 'onu_authorized'
  | 'onu_deleted'
  | 'onu_alert'
  | 'state_version';

interface SseClient {
  id: string;
  tenantId: string;
  userId: number;
  allowedOltIds: number[] | null; // null = access all OLTs
  res: Response;
  heartbeat: NodeJS.Timeout;
}

class SseEventHub {
  private clients = new Map<string, SseClient>();
  private seq = 0;

  addClient(params: {
    tenantId: string;
    userId: number;
    allowedOltIds: number[] | null;
    res: Response;
  }): string {
    const id = `sse_${Date.now()}_${++this.seq}`;
    const { tenantId, userId, allowedOltIds, res } = params;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        this.removeClient(id);
        return;
      }
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        this.removeClient(id);
      }
    }, 25_000);

    const client: SseClient = { id, tenantId, userId, allowedOltIds, res, heartbeat };

    // Cap concurrent SSE streams per user to prevent stale tab accumulation
    const userClients: SseClient[] = [];
    for (const existing of this.clients.values()) {
      if (existing.tenantId === tenantId && existing.userId === userId) {
        userClients.push(existing);
      }
    }
    while (userClients.length >= 8) {
      const oldest = userClients.shift();
      if (oldest) {
        try {
          oldest.res.end();
        } catch {
          // ignore
        }
        this.removeClient(oldest.id);
      }
    }

    this.clients.set(id, client);

    this.writeToClient(client, 'connected', {
      clientId: id,
      tenantId,
      connectedAt: new Date().toISOString(),
    });

    res.on('close', () => this.removeClient(id));
    res.on('error', () => this.removeClient(id));

    return id;
  }

  removeClient(id: string): void {
    const client = this.clients.get(id);
    if (!client) return;
    clearInterval(client.heartbeat);
    this.clients.delete(id);
  }

  broadcast(
    tenantId: string,
    event: SseEventType,
    payload: Record<string, unknown>,
    targetOltId?: number
  ): void {
    for (const client of this.clients.values()) {
      if (client.tenantId !== tenantId) continue;
      if (
        typeof targetOltId === 'number' &&
        client.allowedOltIds !== null &&
        !client.allowedOltIds.includes(targetOltId)
      ) {
        continue;
      }
      this.writeToClient(client, event, payload);
    }
  }

  getClientCount(tenantId?: string): number {
    if (!tenantId) return this.clients.size;
    let count = 0;
    for (const c of this.clients.values()) {
      if (c.tenantId === tenantId) count++;
    }
    return count;
  }

  private writeToClient(
    client: SseClient,
    event: SseEventType,
    payload: Record<string, unknown>
  ): void {
    if (client.res.writableEnded || client.res.destroyed) {
      this.removeClient(client.id);
      return;
    }
    try {
      client.res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      this.removeClient(client.id);
    }
  }
}

export const sseEventHub = new SseEventHub();
