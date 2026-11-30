import net from 'node:net';
import { cleanZteCliText } from '../../src/services/oltEngine.js';

export type TelnetJobPriority = 'HIGH' | 'LOW';
export type TelnetErrorKind = 'MAX_SESSION' | 'LOCKED' | 'AUTH_FAIL';

export interface TelnetExecParams {
  host: string;
  port: number;
  username?: string;
  password?: string;
  enablePassword?: string;
  commands: string[];
  timeoutMs?: number;
  isBackground?: boolean;
  priority?: TelnetJobPriority;
}

export interface TelnetExecResult {
  ok: boolean;
  reachable: boolean;
  output: string;
  commandsExecuted: string[];
  durationMs: number;
  error?: string;
  errorKind?: TelnetErrorKind;
  skipped?: boolean;
  reusedSession?: boolean;
}

export interface OltPoolStats {
  activeConnections: number;
  queuedJobs: number;
  totalExecuted: number;
  reusedSessionHits: number;
  freshLogins: number;
  endpoints: Array<{
    endpoint: string;
    connected: boolean;
    busy: boolean;
    queued: number;
    lastUsedAgoMs: number;
    reusedCount: number;
  }>;
}

const ZTE_LOCKED_REGEX =
  /(user\s+(?:is\s+)?locked|account\s+(?:is\s+)?locked|has\s+been\s+locked|locked\s+out|temporarily\s+locked|lock(?:ed)?\s+for\s+\d+|too\s+many\s+failed|user\s+forbidden)/i;
const ZTE_MAX_SESSION_REGEX =
  /(reach(?:ed)?\s+(?:the\s+)?max(?:imum)?\s*(?:login|session|user|vty)|max(?:imum)?\s*(?:login|session|user|vty)\s*(?:num(?:ber)?|limit|count|reached|exceeded)?|too\s+many\s+(?:users|sessions|connections|telnet)|exceed(?:ed)?\s+(?:the\s+)?max|already\s+log(?:ged\s*)?in|no\s+free\s+vty|vty.*(?:full|busy|exhausted)|session\s+(?:is\s+)?full|login\s+number\s+limit)/i;
const ZTE_AUTH_FAILED_REGEX =
  /(authentication\s+failed|login\s+incorrect|bad\s+passwords?|access\s+denied|invalid\s+(?:user(?:name)?|password)|wrong\s+(?:user(?:name)?|password)|login\s+failed|password\s+error|username\s+or\s+password\s+error)/i;

const PROMPT_REGEX = /^[A-Za-z0-9_.\-]+(?:\(([^\r\n()]{1,48})\))?([>#])\s*$/;

const TELNET_RECONNECT_GAP_MS = 350;
const IDLE_VTY_CLOSE_MS = 75_000;
const COOLDOWN_MAX_SESSION_MS = 45_000;
const COOLDOWN_USER_LOCKED_MS = 180_000;
const COOLDOWN_AUTH_FAIL_MS = 120_000;

function getEndpointKey(host: string, port: number): string {
  return `${String(host || '').trim().toLowerCase()}:${Number(port) || 23}`;
}

function getCredKey(host: string, port: number, username?: string): string {
  return `${getEndpointKey(host, port)}:${String(username || 'zte').trim().toLowerCase()}`;
}

function handleTelnetIac(socket: net.Socket, chunk: Buffer): string {
  const cleanBytes: number[] = [];
  const replies: number[] = [];
  let i = 0;

  while (i < chunk.length) {
    if (chunk[i] === 0xff) {
      if (i + 1 >= chunk.length) break;
      const cmd = chunk[i + 1];
      if (cmd === 0xff) {
        cleanBytes.push(0xff);
        i += 2;
        continue;
      }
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
      if (cmd >= 0xfb && cmd <= 0xfe && i + 2 < chunk.length) {
        const opt = chunk[i + 2];
        if (cmd === 0xfd) {
          replies.push(0xff, 0xfc, opt); // DO -> WONT
        } else if (cmd === 0xfb) {
          if (opt === 1 || opt === 3) {
            replies.push(0xff, 0xfd, opt); // WILL ECHO/SGA -> DO
          } else {
            replies.push(0xff, 0xfe, opt); // WILL other -> DONT
          }
        }
        i += 3;
        continue;
      }
      i += 2;
      continue;
    }
    cleanBytes.push(chunk[i]);
    i++;
  }

  if (replies.length > 0 && !socket.destroyed && socket.writable) {
    try {
      socket.write(Buffer.from(replies));
    } catch {
      // ignore write error during close
    }
  }
  return Buffer.from(cleanBytes).toString('utf8');
}

function hasCliPromptAtEnd(buffer: string): {
  isPrompt: boolean;
  isUserMode: boolean;
  mode: string;
} {
  const cleaned = buffer
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  const lines = cleaned.split(/[\r\n]+/);
  let lastLine = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim().length > 0) {
      lastLine = lines[i].trim();
      break;
    }
  }
  if (!lastLine) return { isPrompt: false, isUserMode: false, mode: '' };
  if (lastLine.startsWith('!') || lastLine.startsWith('#') || lastLine.startsWith('---')) {
    return { isPrompt: false, isUserMode: false, mode: '' };
  }
  const match = lastLine.match(PROMPT_REGEX);
  if (!match) return { isPrompt: false, isUserMode: false, mode: '' };
  return {
    isPrompt: true,
    isUserMode: match[2] === '>',
    mode: (match[1] || '').trim().toLowerCase(),
  };
}

function detectBannerReject(
  buf: string
): { kind: TelnetErrorKind; msg: string } | null {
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
}

interface QueuedTask {
  params: TelnetExecParams;
  normalizedCmds: string[];
  priority: TelnetJobPriority;
  resolve: (res: TelnetExecResult) => void;
}

class PersistentVtyWorker {
  private socket: net.Socket | null = null;
  private activeCredSig = '';
  private authenticated = false;
  private busy = false;
  private lastUsedAt = 0;
  private lastClosedAt = 0;
  private reusedCount = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private queue: QueuedTask[] = [];

  constructor(
    public readonly endpointKey: string,
    private readonly onResultMeta: (
      params: TelnetExecParams,
      res: TelnetExecResult
    ) => void,
    private readonly onCounters: (reused: boolean) => void
  ) {}

  get isConnected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && this.authenticated);
  }

  get isBusy(): boolean {
    return this.busy;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  getSnapshot() {
    return {
      endpoint: this.endpointKey,
      connected: this.isConnected,
      busy: this.busy,
      queued: this.queue.length,
      lastUsedAgoMs: this.lastUsedAt > 0 ? Date.now() - this.lastUsedAt : -1,
      reusedCount: this.reusedCount,
    };
  }

  enqueue(
    params: TelnetExecParams,
    normalizedCmds: string[],
    priority: TelnetJobPriority
  ): Promise<TelnetExecResult> {
    return new Promise((resolve) => {
      const task: QueuedTask = { params, normalizedCmds, priority, resolve };
      if (priority === 'HIGH') {
        const firstLow = this.queue.findIndex((q) => q.priority === 'LOW');
        if (firstLow === -1) this.queue.push(task);
        else this.queue.splice(firstLow, 0, task);
      } else {
        this.queue.push(task);
      }
      void this.drain();
    });
  }

  private clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer() {
    this.clearIdleTimer();
    if (!this.isConnected) return;
    this.idleTimer = setTimeout(() => {
      if (!this.busy && this.queue.length === 0) {
        this.gracefulClose();
      }
    }, IDLE_VTY_CLOSE_MS);
  }

  private destroySocket() {
    this.clearIdleTimer();
    this.authenticated = false;
    this.activeCredSig = '';
    if (this.socket) {
      try {
        this.socket.removeAllListeners();
        if (!this.socket.destroyed) {
          this.socket.destroy();
        }
      } catch {
        // ignore
      }
      this.socket = null;
      this.lastClosedAt = Date.now();
    }
  }

  gracefulClose() {
    this.clearIdleTimer();
    const sock = this.socket;
    if (!sock || sock.destroyed) {
      this.destroySocket();
      return;
    }
    this.authenticated = false;
    this.activeCredSig = '';
    this.socket = null;
    this.lastClosedAt = Date.now();

    try {
      sock.removeAllListeners();
      if (sock.writable) {
        sock.write('end\r\nexit\r\n');
      }
      sock.on('data', (raw: Buffer) => {
        const text = handleTelnetIac(sock, raw);
        if (/(\[yes\/no\]|\(y\/n\))/i.test(text) && !sock.destroyed && sock.writable) {
          try {
            sock.write('no\r\n');
          } catch {
            // ignore
          }
        }
      });
    } catch {
      // ignore
    }

    const forceTimer = setTimeout(() => {
      try {
        if (!sock.destroyed) {
          sock.end();
          sock.destroy();
        }
      } catch {
        // ignore
      }
    }, 500);
    sock.once('close', () => clearTimeout(forceTimer));
  }

  private async drain(): Promise<void> {
    if (this.busy || this.queue.length === 0) return;
    this.busy = true;
    this.clearIdleTimer();

    const task = this.queue.shift()!;
    try {
      const res = await this.executeTask(task);
      this.onResultMeta(task.params, res);
      task.resolve(res);
    } catch (err) {
      this.destroySocket();
      const failRes: TelnetExecResult = {
        ok: false,
        reachable: false,
        output: '',
        commandsExecuted: task.normalizedCmds,
        durationMs: 0,
        error: (err as Error).message,
      };
      this.onResultMeta(task.params, failRes);
      task.resolve(failRes);
    } finally {
      this.busy = false;
      if (this.queue.length > 0) {
        void this.drain();
      } else {
        this.armIdleTimer();
      }
    }
  }

  private buildCredSig(params: TelnetExecParams): string {
    return `${params.username || 'zte'}::${params.password || ''}::${params.enablePassword || ''}`;
  }

  private async executeTask(task: QueuedTask): Promise<TelnetExecResult> {
    const startTime = Date.now();
    const { params, normalizedCmds } = task;
    const credSig = this.buildCredSig(params);

    // If credentials changed on the same OLT IP:port, recycle the VTY cleanly
    if (this.isConnected && this.activeCredSig !== credSig) {
      this.gracefulClose();
    }

    // Attempt 1: reuse persistent VTY if connected
    if (this.isConnected && this.socket) {
      const reusedRes = await this.runCommandsOnSocket(
        this.socket,
        normalizedCmds,
        params.timeoutMs,
        startTime,
        true
      );
      if (reusedRes.ok) {
        this.lastUsedAt = Date.now();
        this.reusedCount++;
        this.onCounters(true);
        return reusedRes;
      }
      // If cached socket died/timed out before producing real output, tear down and reconnect once cleanly!
      this.destroySocket();
      if (reusedRes.errorKind) {
        return reusedRes;
      }
    }

    // Respect ZTE VTY release gap before opening a brand-new login
    const sinceClose = Date.now() - this.lastClosedAt;
    if (sinceClose < TELNET_RECONNECT_GAP_MS) {
      await new Promise((r) => setTimeout(r, TELNET_RECONNECT_GAP_MS - sinceClose));
    }

    // Attempt fresh login & initialize `terminal length 0`
    const loginRes = await this.connectAndAuthenticate(params, startTime);
    if (!loginRes.ok || !this.socket) {
      this.destroySocket();
      return {
        ok: false,
        reachable: loginRes.reachable,
        output: cleanZteCliText(loginRes.output),
        commandsExecuted: normalizedCmds,
        durationMs: Date.now() - startTime,
        error: loginRes.error || 'Telnet login failed',
        errorKind: loginRes.errorKind,
        reusedSession: false,
      };
    }

    this.activeCredSig = credSig;
    this.authenticated = true;
    this.lastUsedAt = Date.now();
    this.onCounters(false);

    const execRes = await this.runCommandsOnSocket(
      this.socket,
      normalizedCmds,
      params.timeoutMs,
      startTime,
      false
    );
    if (!execRes.ok) {
      this.destroySocket();
    } else {
      this.lastUsedAt = Date.now();
    }
    return execRes;
  }

  private connectAndAuthenticate(
    params: TelnetExecParams,
    startTime: number
  ): Promise<{
    ok: boolean;
    reachable: boolean;
    output: string;
    error?: string;
    errorKind?: TelnetErrorKind;
  }> {
    this.destroySocket();

    return new Promise((resolve) => {
      const socket = new net.Socket();
      let fullOutput = '';
      let stepBuffer = '';
      let settled = false;
      let tcpConnected = false;
      let stage: 'WAIT_USER' | 'WAIT_PASS' | 'WAIT_ENABLE_PASS' | 'WAIT_PROMPT' | 'WAIT_TERM_LEN' =
        'WAIT_USER';

      let connectTimer: NodeJS.Timeout | null = null;
      let wakeTimer: NodeJS.Timeout | null = null;
      let authTimer: NodeJS.Timeout | null = null;

      const clearAll = () => {
        if (connectTimer) clearTimeout(connectTimer);
        if (wakeTimer) clearTimeout(wakeTimer);
        if (authTimer) clearTimeout(authTimer);
      };

      const finish = (
        ok: boolean,
        reachable: boolean,
        error?: string,
        errorKind?: TelnetErrorKind
      ) => {
        if (settled) return;
        settled = true;
        clearAll();
        socket.removeAllListeners();
        if (ok) {
          this.socket = socket;
          socket.setTimeout(0);
          socket.on('error', () => {
            if (this.socket === socket) this.destroySocket();
          });
          socket.on('close', () => {
            if (this.socket === socket) {
              this.authenticated = false;
              this.socket = null;
              this.lastClosedAt = Date.now();
            }
          });
        } else {
          try {
            if (!socket.destroyed) socket.destroy();
          } catch {
            // ignore
          }
          this.lastClosedAt = Date.now();
        }
        resolve({ ok, reachable, output: fullOutput, error, errorKind });
      };

      connectTimer = setTimeout(() => {
        if (!tcpConnected) {
          finish(false, false, `TCP connect timed out to ${params.host}:${params.port} (4500ms)`);
        }
      }, 4500);

      authTimer = setTimeout(() => {
        finish(
          false,
          tcpConnected,
          `Telnet authentication timed out to ${params.host}:${params.port} (${Date.now() - startTime}ms)`
        );
      }, 15_000);

      const enterPrivilegedReady = () => {
        stepBuffer = '';
        stage = 'WAIT_TERM_LEN';
        socket.write('terminal length 0\r\n');
      };

      socket.connect(params.port || 23, params.host, () => {
        tcpConnected = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        wakeTimer = setTimeout(() => {
          if (stage === 'WAIT_USER' && stepBuffer.trim().length === 0 && !settled) {
            socket.write('\r\n');
          }
        }, 3000);
      });

      socket.on('data', (rawChunk: Buffer) => {
        const text = handleTelnetIac(socket, rawChunk);
        if (!text) return;
        fullOutput += text;
        stepBuffer += text;

        if (stage !== 'WAIT_TERM_LEN') {
          const rejected = detectBannerReject(stepBuffer);
          if (rejected) {
            finish(false, true, rejected.msg, rejected.kind);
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
            socket.write(`${params.username || 'zte'}\r\n`);
            return;
          }
          if (/password\s*:/i.test(stepBuffer)) {
            if (wakeTimer) {
              clearTimeout(wakeTimer);
              wakeTimer = null;
            }
            stepBuffer = '';
            stage = 'WAIT_PROMPT';
            socket.write(`${params.password || ''}\r\n`);
            return;
          }
          const promptCheck = hasCliPromptAtEnd(stepBuffer);
          if (promptCheck.isPrompt) {
            if (wakeTimer) {
              clearTimeout(wakeTimer);
              wakeTimer = null;
            }
            if (promptCheck.isUserMode) {
              stepBuffer = '';
              stage = 'WAIT_ENABLE_PASS';
              socket.write('enable\r\n');
            } else {
              enterPrivilegedReady();
            }
          }
        } else if (stage === 'WAIT_PASS') {
          if (/password\s*:/i.test(stepBuffer)) {
            stepBuffer = '';
            stage = 'WAIT_PROMPT';
            socket.write(`${params.password || ''}\r\n`);
            return;
          }
          const promptCheck = hasCliPromptAtEnd(stepBuffer);
          if (promptCheck.isPrompt) {
            if (promptCheck.isUserMode) {
              stepBuffer = '';
              stage = 'WAIT_ENABLE_PASS';
              socket.write('enable\r\n');
            } else {
              enterPrivilegedReady();
            }
          }
        } else if (stage === 'WAIT_PROMPT' || stage === 'WAIT_ENABLE_PASS') {
          if (stage === 'WAIT_PROMPT' && /(username|login|user\s*name)\s*:/i.test(stepBuffer)) {
            finish(
              false,
              true,
              'OLT Telnet menolak login (username/password ditolak atau sesi penuh).',
              'AUTH_FAIL'
            );
            return;
          }
          if (stage === 'WAIT_ENABLE_PASS' && /password\s*:/i.test(stepBuffer)) {
            stepBuffer = '';
            stage = 'WAIT_PROMPT';
            socket.write(`${params.enablePassword || params.password || 'zxr10'}\r\n`);
            return;
          }
          const promptCheck = hasCliPromptAtEnd(stepBuffer);
          if (promptCheck.isPrompt) {
            if (promptCheck.isUserMode) {
              stepBuffer = '';
              stage = 'WAIT_ENABLE_PASS';
              socket.write('enable\r\n');
            } else {
              enterPrivilegedReady();
            }
          }
        } else if (stage === 'WAIT_TERM_LEN') {
          const promptCheck = hasCliPromptAtEnd(stepBuffer);
          if (promptCheck.isPrompt) {
            finish(true, true);
          }
        }
      });

      socket.on('end', () => {
        const rejected = detectBannerReject(fullOutput);
        if (rejected) {
          finish(false, true, rejected.msg, rejected.kind);
        } else if (tcpConnected) {
          finish(
            false,
            true,
            'OLT menutup koneksi Telnet sebelum prompt CLI siap (kemungkinan batas max session VTY penuh).',
            'MAX_SESSION'
          );
        } else {
          finish(false, false, 'Connection closed by OLT');
        }
      });

      socket.on('error', (err) => {
        finish(false, tcpConnected, err.message);
      });
    });
  }

  private runCommandsOnSocket(
    socket: net.Socket,
    normalizedCmds: string[],
    explicitTimeoutMs: number | undefined,
    startTime: number,
    reusedSession: boolean
  ): Promise<TelnetExecResult> {
    if (socket.destroyed || !socket.writable) {
      return Promise.resolve({
        ok: false,
        reachable: true,
        output: '',
        commandsExecuted: normalizedCmds,
        durationMs: Date.now() - startTime,
        error: 'Cached VTY socket closed',
        reusedSession,
      });
    }

    const hasHeavyShow = normalizedCmds.some((c) =>
      /^(show\s+running-config|show\s+gpon|show\s+onu|write|wr)/i.test(c)
    );
    const totalTimeoutMs =
      explicitTimeoutMs ||
      Math.max(hasHeavyShow ? 60_000 : 20_000, normalizedCmds.length * 550 + 10_000);

    return new Promise((resolve) => {
      let fullOutput = '';
      let stepBuffer = '';
      let settled = false;
      let cmdIndex = 0;
      let currentCmd = '';
      let waitingForPrompt = false;
      let sawOnuRegistration = false;
      let currentPromptMode = '';
      let inConfigTerminal = false;
      let autoReConfigCount = 0;
      let cleaningUpMode = false;

      let stepTimer: NodeJS.Timeout | null = null;
      let promptDebounceTimer: NodeJS.Timeout | null = null;
      let totalTimer: NodeJS.Timeout | null = null;

      const clearTimers = () => {
        if (stepTimer) clearTimeout(stepTimer);
        if (promptDebounceTimer) clearTimeout(promptDebounceTimer);
        if (totalTimer) clearTimeout(totalTimer);
      };

      const finish = (
        ok: boolean,
        reachable: boolean,
        error?: string,
        errorKind?: TelnetErrorKind
      ) => {
        if (settled) return;
        settled = true;
        clearTimers();
        socket.removeListener('data', onData);
        socket.removeListener('end', onEnd);
        socket.removeListener('close', onClose);
        socket.removeListener('error', onError);
        resolve({
          ok,
          reachable,
          output: cleanZteCliText(fullOutput),
          commandsExecuted: normalizedCmds,
          durationMs: Date.now() - startTime,
          error,
          errorKind,
          reusedSession,
        });
      };

      const armWatchdog = (cmd: string) => {
        if (stepTimer) clearTimeout(stepTimer);
        const isFullRunCfg = /^show\s+running-config\s*$/i.test(cmd.trim());
        const isSlowCmd =
          /^(write|wr|show\s+running-config|show\s+onu|show\s+gpon|show\s+pon|show\s+card|reset-card|no\s+onu\s+\d+|onu\s+\d+\s+type)/i.test(
            cmd.trim()
          );
        const idleLimitMs = isFullRunCfg ? 22_000 : isSlowCmd ? 10_000 : 2500;
        stepTimer = setTimeout(() => {
          if (waitingForPrompt && !settled) {
            waitingForPrompt = false;
            if (cleaningUpMode) {
              finish(true, true);
            } else if (reusedSession && cmdIndex <= 1 && fullOutput.trim().length === 0) {
              // Stale cached socket gave zero response -> fail fast so caller reconnects seamlessly
              finish(false, true, 'Stale VTY socket produced no response');
            } else {
              sendNext();
            }
          }
        }, idleLimitMs);
      };

      const sendNext = () => {
        if (settled) return;
        if (stepTimer) clearTimeout(stepTimer);
        if (promptDebounceTimer) clearTimeout(promptDebounceTimer);

        if (cmdIndex >= normalizedCmds.length) {
          // Ensure persistent VTY returns to privileged EXEC (`ZXAN#`) for the next job
          if (!cleaningUpMode && (inConfigTerminal || currentPromptMode !== '')) {
            cleaningUpMode = true;
            stepBuffer = '';
            waitingForPrompt = true;
            socket.write('end\r\n');
            armWatchdog('end');
            return;
          }
          finish(true, true);
          return;
        }

        const prevCmd = currentCmd;
        let nextCmd = '';
        while (cmdIndex < normalizedCmds.length) {
          const candidate = normalizedCmds[cmdIndex++];
          if (/^exit$/i.test(candidate) && currentPromptMode === 'config' && inConfigTerminal) {
            const remaining = normalizedCmds.slice(cmdIndex);
            const hasMoreConfigAfterExit = remaining.some(
              (c) => !/^(end|write|wr|exit)$/i.test(c.trim())
            );
            if (hasMoreConfigAfterExit) continue;
          }
          nextCmd = candidate;
          break;
        }

        if (!nextCmd) {
          finish(true, true);
          return;
        }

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

        const writeNow = () => {
          if (settled || socket.destroyed || !socket.writable) return;
          stepBuffer = '';
          waitingForPrompt = true;
          socket.write(`${currentCmd}\r\n`);
          armWatchdog(currentCmd);
        };

        if (/^no\s+onu\s+\d+/i.test(prevCmd) && /^onu\s+\d+\s+type\s+/i.test(currentCmd)) {
          setTimeout(writeNow, 800);
          return;
        }
        if (sawOnuRegistration && /^pon-onu-mng\s+/i.test(currentCmd)) {
          sawOnuRegistration = false;
          setTimeout(writeNow, 1200);
          return;
        }
        writeNow();
      };

      const onData = (rawChunk: Buffer) => {
        const text = handleTelnetIac(socket, rawChunk);
        if (!text) return;

        if (!cleaningUpMode) {
          fullOutput += text;
        }
        stepBuffer += text;

        if (/--\s*More\s*--/i.test(stepBuffer)) {
          stepBuffer = stepBuffer.replace(/--\s*More\s*--[\x08 \t]*/gi, '');
          fullOutput = fullOutput.replace(/--\s*More\s*--[\x08 \t]*/gi, '');
          socket.write(' ');
          armWatchdog(currentCmd);
          return;
        }

        if (/(\[yes\/no\]|\(y\/n\)|confirm\s+to\s+\w+|are\s+you\s+sure)/i.test(stepBuffer)) {
          stepBuffer = '';
          socket.write('yes\r\n');
          armWatchdog(currentCmd);
          return;
        }

        armWatchdog(currentCmd);

        if (waitingForPrompt) {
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
            const debounceMs = cleaningUpMode ? 30 : 55;
            promptDebounceTimer = setTimeout(() => {
              if (waitingForPrompt && !settled) {
                waitingForPrompt = false;
                if (cleaningUpMode) {
                  finish(true, true);
                } else {
                  sendNext();
                }
              }
            }, debounceMs);
          }
        }
      };

      const onEnd = () => {
        if (settled) return;
        if (fullOutput.trim().length > 0 && cmdIndex >= normalizedCmds.length) {
          finish(true, true);
        } else {
          finish(false, true, 'OLT closed persistent VTY connection');
        }
      };

      const onClose = () => {
        if (!settled) {
          finish(false, true, 'VTY socket closed unexpectedly');
        }
      };

      const onError = (err: Error) => {
        finish(false, false, err.message);
      };

      totalTimer = setTimeout(() => {
        if (fullOutput.trim().length > 0 && cmdIndex >= normalizedCmds.length) {
          finish(true, true);
        } else {
          finish(false, true, `CLI execution timed out (${totalTimeoutMs}ms)`);
        }
      }, totalTimeoutMs);

      socket.on('data', onData);
      socket.on('end', onEnd);
      socket.on('close', onClose);
      socket.on('error', onError);

      sendNext();
    });
  }
}

export class OltSessionPool {
  private workers = new Map<string, PersistentVtyWorker>();
  private cooldownMap = new Map<
    string,
    { until: number; reason: string; kind: TelnetErrorKind }
  >();
  private lastReachableMap = new Map<string, number>();
  private totalExecuted = 0;
  private reusedSessionHits = 0;
  private freshLogins = 0;

  constructor(
    private readonly normalizeCommands: (raw: string[] | string) => string[],
    private readonly onReachableChange?: (endpointKey: string, reachable: boolean) => void
  ) {}

  getLastReachableAt(host: string, port: number): number {
    return this.lastReachableMap.get(getEndpointKey(host, port)) || 0;
  }

  async execute(params: TelnetExecParams): Promise<TelnetExecResult> {
    const endpointKey = getEndpointKey(params.host, params.port);
    const credKey = getCredKey(params.host, params.port, params.username);
    const priority: TelnetJobPriority =
      params.priority || (params.isBackground ? 'LOW' : 'HIGH');
    const now = Date.now();

    // 1. Circuit breaker for LOCKED / MAX_SESSION / AUTH_FAIL
    const cooldown = this.cooldownMap.get(credKey);
    if (cooldown) {
      if (cooldown.until > now) {
        if (params.isBackground) {
          const remainingSec = Math.ceil((cooldown.until - now) / 1000);
          return {
            ok: false,
            reachable: true,
            skipped: true,
            output: '',
            commandsExecuted: [],
            durationMs: 0,
            error: `${cooldown.reason} (jeda ${remainingSec} detik)`,
          };
        }
      } else {
        this.cooldownMap.delete(credKey);
      }
    }

    let worker = this.workers.get(endpointKey);
    if (!worker) {
      worker = new PersistentVtyWorker(
        endpointKey,
        (p, res) => this.recordOutcome(p, res),
        (reused) => {
          this.totalExecuted++;
          if (reused) this.reusedSessionHits++;
          else this.freshLogins++;
        }
      );
      this.workers.set(endpointKey, worker);
    }

    // 2. Skip LOW background polls if OLT VTY is already busy or has queued work
    if (params.isBackground && (worker.isBusy || worker.queuedCount > 0)) {
      return {
        ok: false,
        reachable: true,
        skipped: true,
        output: '',
        commandsExecuted: [],
        durationMs: 0,
        error: 'Sesi VTY sedang melayani aksi prioritas — background poll dilewati.',
      };
    }

    const normalizedCmds = this.normalizeCommands(params.commands);
    if (normalizedCmds.length === 0) {
      return {
        ok: true,
        reachable: true,
        output: '',
        commandsExecuted: [],
        durationMs: 0,
        reusedSession: worker.isConnected,
      };
    }

    return worker.enqueue(params, normalizedCmds, priority);
  }

  private recordOutcome(params: TelnetExecParams, res: TelnetExecResult) {
    const endpointKey = getEndpointKey(params.host, params.port);
    const credKey = getCredKey(params.host, params.port, params.username);

    if (res.ok) {
      this.lastReachableMap.set(endpointKey, Date.now());
      this.cooldownMap.delete(credKey);
      this.onReachableChange?.(endpointKey, true);
    } else if (res.errorKind) {
      const durationMs =
        res.errorKind === 'LOCKED'
          ? COOLDOWN_USER_LOCKED_MS
          : res.errorKind === 'MAX_SESSION'
          ? COOLDOWN_MAX_SESSION_MS
          : COOLDOWN_AUTH_FAIL_MS;
      this.cooldownMap.set(credKey, {
        until: Date.now() + durationMs,
        reason: res.error || 'OLT menolak sesi Telnet.',
        kind: res.errorKind,
      });
      console.warn(
        `[ZTE VTY Pool Guard] ${endpointKey} (${params.username || 'zte'}) -> ${res.errorKind}, jeda polling ${Math.round(durationMs / 1000)}s`
      );
    } else if (!res.reachable) {
      this.onReachableChange?.(endpointKey, false);
    }
  }

  getStats(): OltPoolStats {
    const endpoints: OltPoolStats['endpoints'] = [];
    let activeConnections = 0;
    let queuedJobs = 0;
    for (const worker of this.workers.values()) {
      const snap = worker.getSnapshot();
      if (snap.connected) activeConnections++;
      queuedJobs += snap.queued;
      endpoints.push(snap);
    }
    return {
      activeConnections,
      queuedJobs,
      totalExecuted: this.totalExecuted,
      reusedSessionHits: this.reusedSessionHits,
      freshLogins: this.freshLogins,
      endpoints,
    };
  }

  closeAllSessions() {
    for (const worker of this.workers.values()) {
      worker.gracefulClose();
    }
  }
}
