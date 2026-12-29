import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';

import type {
  BaseResponse,
  Cursor,
  DeviceInfo,
  Features,
  NameText,
  YamahaUdpEvent,
  YamahaUdpZoneEvent,
  ZoneId,
  ZoneStatus,
} from './types.js';
import { fromVolumePercent } from './utils/volume.js';

export const YXC_RESPONSE_CODES: Readonly<Record<number, string>> = {
  0: 'Success',
  1: 'Initializing',
  2: 'Internal Error',
  3: 'Invalid Request',
  4: 'Invalid Parameter',
  5: 'Guarded',
  6: 'Time Out',
  99: 'Firmware Updating',
  100: 'Access Error',
  101: 'Other Errors',
  102: 'Wrong User Name',
  103: 'Wrong Password',
  104: 'Account Expired',
  105: 'Account Disconnected',
  106: 'Account Number Reached Limit',
  107: 'Server Maintenance',
  108: 'Invalid Account',
  109: 'License Error',
  110: 'Read Only Mode',
  111: 'Max Stations',
  112: 'Access Denied',
  113: 'There is a need to specify the additional destination Playlist',
  114: 'There is a need to create a new Playlist',
  115: 'Simultaneous logins has reached the upper limit',
  200: 'Linking in progress',
  201: 'Unlinking in progress',
};

const TRANSIENT_ERROR_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);
const UDP_VERIFIED_WINDOW_MS = 8 * 60 * 1000;
const MAX_BACKOFF_MS = 60_000;
const UDP_HEARTBEAT_MIN_POLL_MS = 60_000;
const STANDBY_POWER_ON_WAIT_MS = 300;
const APP_NAME_HEADER = 'MusicCast/1.0';

export class YamahaApiError extends Error {
  public readonly responseCode: number;
  public readonly path: string;

  constructor(responseCode: number, path: string, message?: string) {
    const codeText = YXC_RESPONSE_CODES[responseCode] ?? 'Unknown Error';
    super(message ?? `Yamaha API error (${responseCode}: ${codeText}) on ${path}`);
    this.name = 'YamahaApiError';
    this.responseCode = responseCode;
    this.path = path;
  }
}

export class YamahaNetworkError extends Error {
  public readonly code?: string;
  public readonly path?: string;

  constructor(message: string, options?: { code?: string; path?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'YamahaNetworkError';
    this.code = options?.code;
    this.path = options?.path;
  }
}

export interface YamahaClientLogger {
  info(message: string, ...parameters: unknown[]): void;
  warn(message: string, ...parameters: unknown[]): void;
  error(message: string, ...parameters: unknown[]): void;
  debug(message: string, ...parameters: unknown[]): void;
}

export interface YamahaClientOptions {
  host: string;
  port?: number;
  logger: YamahaClientLogger;
  requestTimeoutMs?: number;
  pollingIntervalMs?: number;
  interRequestDelayMs?: number;
  retryDelayMs?: number;
  enableUdpEvents?: boolean;
  udpPort?: number;
  powerOnOnVolumeChange?: boolean;
}

type RequestPriority = 'high' | 'low';

interface QueuedRequest {
  path: string;
  priority: RequestPriority;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

interface ParsedHost {
  hostname: string;
  port: number;
}

function parseHost(host: string, explicitPort?: number): ParsedHost {
  const trimmed = host.trim();
  let hostname = trimmed;
  let port = explicitPort ?? 80;

  if (trimmed.startsWith('[')) {
    const closingIdx = trimmed.indexOf(']');
    if (closingIdx !== -1) {
      hostname = trimmed.slice(1, closingIdx);
      const rest = trimmed.slice(closingIdx + 1);
      if (explicitPort === undefined && rest.startsWith(':')) {
        const parsed = Number.parseInt(rest.slice(1), 10);
        if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
          port = parsed;
        }
      }
    }
  } else {
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx !== -1 && trimmed.indexOf(':') === colonIdx) {
      hostname = trimmed.slice(0, colonIdx);
      if (explicitPort === undefined) {
        const parsed = Number.parseInt(trimmed.slice(colonIdx + 1), 10);
        if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
          port = parsed;
        }
      }
    }
  }

  return { hostname, port };
}

function normalizeIp(ip: string): string {
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && TRANSIENT_ERROR_CODES.has(code)) {
    return true;
  }
  return err.message.toLowerCase().includes('socket hang up');
}

export class YamahaClient extends EventEmitter {
  public readonly host: string;
  public readonly hostname: string;
  public readonly port: number;
  public readonly baseApiUrl: string;

  private readonly logger: YamahaClientLogger;
  private readonly requestTimeoutMs: number;
  private readonly pollingIntervalMs: number;
  private readonly interRequestDelayMs: number;
  private readonly retryDelayMs: number;
  private readonly enableUdpEvents: boolean;
  private readonly configuredUdpPort?: number;
  private readonly powerOnOnVolumeChange: boolean;
  private readonly isIpv4Target: boolean;

  private readonly highQueue: QueuedRequest[] = [];
  private readonly lowQueue: QueuedRequest[] = [];
  private isDraining = false;
  private activeRequest: http.ClientRequest | null = null;
  private isShutDown = false;

  private readonly sleepTimers = new Map<NodeJS.Timeout, () => void>();
  private pollTimer: NodeJS.Timeout | null = null;
  private isPolling = false;
  private readonly trackedZones: ZoneId[] = [];
  private readonly zoneStatusCache = new Map<ZoneId, ZoneStatus>();
  private readonly inflightRefresh = new Map<ZoneId, Promise<ZoneStatus | null>>();

  private connectionDown = false;
  private consecutiveFailures = 0;

  private udpSocket: dgram.Socket | null = null;
  private boundUdpPort: number | null = null;
  private udpVerified = false;
  private lastUdpEventAt = 0;

  constructor(options: YamahaClientOptions) {
    super();
    const parsed = parseHost(options.host, options.port);
    this.host = options.host;
    this.hostname = parsed.hostname;
    this.port = parsed.port;
    this.baseApiUrl =
      this.port === 80
        ? `http://${this.formatHostForUrl()}/YamahaExtendedControl/v1`
        : `http://${this.formatHostForUrl()}:${this.port}/YamahaExtendedControl/v1`;

    this.logger = options.logger;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 4000;
    this.pollingIntervalMs = options.pollingIntervalMs ?? 10_000;
    this.interRequestDelayMs = options.interRequestDelayMs ?? 25;
    this.retryDelayMs = options.retryDelayMs ?? 200;
    this.enableUdpEvents = options.enableUdpEvents ?? true;
    this.configuredUdpPort = options.udpPort;
    this.powerOnOnVolumeChange = options.powerOnOnVolumeChange ?? false;
    this.isIpv4Target = net.isIPv4(this.hostname);
  }

  private formatHostForUrl(): string {
    return net.isIPv6(this.hostname) ? `[${this.hostname}]` : this.hostname;
  }

  public getUdpPort(): number | null {
    return this.boundUdpPort;
  }

  public getCachedZoneStatus(zone: ZoneId): ZoneStatus | undefined {
    return this.zoneStatusCache.get(zone);
  }

  public registerZone(zone: ZoneId): void {
    if (!this.trackedZones.includes(zone)) {
      this.trackedZones.push(zone);
    }
  }

  public async startUdpListener(): Promise<void> {
    if (!this.enableUdpEvents || this.isShutDown || this.udpSocket) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const socket = dgram.createSocket('udp4');

      const handleError = (err: Error) => {
        this.logger.warn(`UDP event listener error (continuing with HTTP polling): ${err.message}`);
        if (this.udpSocket === socket) {
          this.udpSocket = null;
          this.boundUdpPort = null;
        }
        try {
          socket.close();
        } catch {
          // Ignore close errors after failure.
        }
        finish();
      };

      socket.on('error', handleError);
      socket.on('message', (msg, rinfo) => {
        this.handleUdpMessage(msg, rinfo);
      });

      socket.once('listening', () => {
        try {
          const address = socket.address();
          this.udpSocket = socket;
          this.boundUdpPort = address.port;
          this.logger.debug(`Listening for Yamaha UDP events on port ${address.port}`);
        } catch (err) {
          handleError(err as Error);
          return;
        }
        finish();
      });

      try {
        socket.bind(this.configuredUdpPort ?? 0);
      } catch (err) {
        handleError(err as Error);
      }
    });
  }

  private handleUdpMessage(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    if (this.isShutDown) {
      return;
    }

    if (this.isIpv4Target && normalizeIp(rinfo.address) !== this.hostname) {
      this.logger.debug(`Ignoring UDP packet from unexpected sender ${rinfo.address}`);
      return;
    }

    let payload: YamahaUdpEvent;
    try {
      payload = JSON.parse(msg.toString('utf8')) as YamahaUdpEvent;
    } catch {
      this.logger.debug('Ignoring malformed UDP event payload');
      return;
    }

    if (!payload || typeof payload !== 'object') {
      return;
    }

    this.udpVerified = true;
    this.lastUdpEventAt = Date.now();
    this.markConnected();

    const zones: ZoneId[] = ['main', 'zone2', 'zone3', 'zone4'];
    for (const zone of zones) {
      const zoneEvent = payload[zone];
      if (!zoneEvent || typeof zoneEvent !== 'object') {
        continue;
      }

      this.applyUdpZoneEvent(zone, zoneEvent);
    }
  }

  private applyUdpZoneEvent(zone: ZoneId, event: YamahaUdpZoneEvent): void {
    const existing = this.zoneStatusCache.get(zone);
    if (existing) {
      const patch: Partial<ZoneStatus> = {};
      if (event.power === 'on' || event.power === 'standby') {
        patch.power = event.power;
      }
      if (typeof event.input === 'string') {
        patch.input = event.input;
      }
      if (typeof event.volume === 'number' && Number.isFinite(event.volume)) {
        patch.volume = event.volume;
      }
      if (typeof event.mute === 'boolean') {
        patch.mute = event.mute;
      }
      if (typeof event.max_volume === 'number' && Number.isFinite(event.max_volume)) {
        patch.max_volume = event.max_volume;
      }
      if (typeof event.pure_direct === 'boolean') {
        patch.pure_direct = event.pure_direct;
      }

      if (Object.keys(patch).length > 0) {
        this.updateZoneCache(zone, { ...existing, ...patch });
      }
    }

    if ((event.status_updated === true || !existing) && this.trackedZones.includes(zone)) {
      void this.refreshZoneStatus(zone, 'low');
    }
  }

  public startPolling(): void {
    if (this.isShutDown || this.isPolling) {
      return;
    }
    this.isPolling = true;
    this.scheduleNextPoll(this.getNextPollDelayMs());
  }

  private getNextPollDelayMs(): number {
    if (this.consecutiveFailures > 0) {
      const exponent = Math.min(this.consecutiveFailures, 10);
      return Math.min(this.pollingIntervalMs * 2 ** exponent, MAX_BACKOFF_MS);
    }

    if (this.udpVerified && Date.now() - this.lastUdpEventAt < UDP_VERIFIED_WINDOW_MS) {
      return Math.max(this.pollingIntervalMs, UDP_HEARTBEAT_MIN_POLL_MS);
    }

    return this.pollingIntervalMs;
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.isShutDown || !this.isPolling) {
      return;
    }

    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollLoopStep();
    }, delayMs);
    this.pollTimer.unref?.();
  }

  private async pollLoopStep(): Promise<void> {
    if (this.isShutDown || !this.isPolling) {
      return;
    }

    try {
      const zones = [...this.trackedZones];
      for (const zone of zones) {
        if (this.isShutDown || !this.isPolling) {
          return;
        }
        await this.refreshZoneStatus(zone, 'low');
      }
    } catch (err) {
      if (!this.isShutDown) {
        this.logger.debug(`Unexpected error during poll cycle: ${(err as Error).message}`);
      }
    } finally {
      this.scheduleNextPoll(this.getNextPollDelayMs());
    }
  }

  public async getDeviceInfo(): Promise<DeviceInfo> {
    return await this.enqueue<DeviceInfo>('/system/getDeviceInfo', 'high');
  }

  public async getFeatures(): Promise<Features> {
    return await this.enqueue<Features>('/system/getFeatures', 'high');
  }

  public async getNameText(): Promise<NameText> {
    return await this.enqueue<NameText>('/system/getNameText', 'high');
  }

  public async refreshZoneStatus(zone: ZoneId, priority: RequestPriority = 'low'): Promise<ZoneStatus | null> {
    if (this.isShutDown) {
      return null;
    }

    const existing = this.inflightRefresh.get(zone);
    if (existing) {
      return await existing;
    }

    const promise = (async (): Promise<ZoneStatus | null> => {
      try {
        const status = await this.enqueue<ZoneStatus>(`/${zone}/getStatus`, priority);
        this.markConnected();
        this.updateZoneCache(zone, status);
        return status;
      } catch (err) {
        if (this.isShutDown) {
          return null;
        }
        if (err instanceof YamahaApiError) {
          this.logger.warn(`Failed to fetch ${zone} status: ${err.message}`);
        } else {
          this.markDisconnected(err as Error);
        }
        return null;
      } finally {
        this.inflightRefresh.delete(zone);
      }
    })();

    this.inflightRefresh.set(zone, promise);
    return await promise;
  }

  public async setPower(zone: ZoneId, on: boolean): Promise<void> {
    const powerValue = on ? 'on' : 'standby';
    await this.enqueue<BaseResponse>(`/${zone}/setPower?power=${powerValue}`, 'high');
    this.markConnected();
    this.patchZoneCache(zone, { power: powerValue });
  }

  public async setInput(zone: ZoneId, inputId: string): Promise<void> {
    await this.enqueue<BaseResponse>(`/${zone}/setInput?input=${encodeURIComponent(inputId)}`, 'high');
    this.markConnected();
    this.patchZoneCache(zone, { input: inputId });
  }

  public async setMute(zone: ZoneId, mute: boolean): Promise<boolean> {
    const path = `/${zone}/setMute?enable=${mute}`;
    try {
      await this.enqueue<BaseResponse>(path, 'high');
      this.markConnected();
      this.patchZoneCache(zone, { mute });
      return true;
    } catch (err) {
      const handled = await this.handleGuardedVolumeCommand(zone, err, async () => {
        await this.enqueue<BaseResponse>(path, 'high');
        this.markConnected();
        this.patchZoneCache(zone, { mute });
      });
      if (handled !== null) {
        return handled;
      }
      throw err;
    }
  }

  public async setVolumePercent(zone: ZoneId, percent: number): Promise<boolean> {
    let status = this.zoneStatusCache.get(zone);
    if (!status || !Number.isFinite(status.max_volume) || status.max_volume <= 0) {
      const refreshed = await this.refreshZoneStatus(zone, 'high');
      if (!refreshed) {
        throw new YamahaNetworkError(`Cannot set ${zone} volume: zone status unavailable`);
      }
      status = refreshed;
    }

    const targetVolume = fromVolumePercent(percent, status.max_volume);
    const path = `/${zone}/setVolume?volume=${targetVolume}`;

    try {
      await this.enqueue<BaseResponse>(path, 'high');
      this.markConnected();
      this.patchZoneCache(zone, { volume: targetVolume });
      return true;
    } catch (err) {
      const handled = await this.handleGuardedVolumeCommand(zone, err, async () => {
        await this.enqueue<BaseResponse>(path, 'high');
        this.markConnected();
        this.patchZoneCache(zone, { volume: targetVolume });
      });
      if (handled !== null) {
        return handled;
      }
      throw err;
    }
  }

  public async stepVolume(zone: ZoneId, direction: 'up' | 'down', step: number): Promise<boolean> {
    const safeStep = Math.max(1, Math.round(step));
    const relativePath = `/${zone}/setVolume?volume=${direction}&step=${safeStep}`;

    try {
      await this.enqueue<BaseResponse>(relativePath, 'high');
      this.markConnected();
      this.applyRelativeVolumePatch(zone, direction, safeStep);
      return true;
    } catch (err) {
      if (err instanceof YamahaApiError && (err.responseCode === 3 || err.responseCode === 4)) {
        return await this.stepVolumeAbsoluteFallback(zone, direction, safeStep);
      }

      const handled = await this.handleGuardedVolumeCommand(zone, err, async () => {
        await this.enqueue<BaseResponse>(relativePath, 'high');
        this.markConnected();
        this.applyRelativeVolumePatch(zone, direction, safeStep);
      });
      if (handled !== null) {
        return handled;
      }
      throw err;
    }
  }

  private applyRelativeVolumePatch(zone: ZoneId, direction: 'up' | 'down', step: number): void {
    const existing = this.zoneStatusCache.get(zone);
    if (!existing || !Number.isFinite(existing.volume) || !Number.isFinite(existing.max_volume)) {
      return;
    }
    const delta = direction === 'up' ? step : -step;
    const nextVolume = Math.max(0, Math.min(existing.max_volume, existing.volume + delta));
    this.patchZoneCache(zone, { volume: nextVolume });
  }

  private async stepVolumeAbsoluteFallback(
    zone: ZoneId,
    direction: 'up' | 'down',
    step: number,
  ): Promise<boolean> {
    let status = this.zoneStatusCache.get(zone);
    if (!status) {
      const refreshed = await this.refreshZoneStatus(zone, 'high');
      if (!refreshed) {
        throw new YamahaNetworkError(`Cannot step ${zone} volume: zone status unavailable`);
      }
      status = refreshed;
    }

    const delta = direction === 'up' ? step : -step;
    const clamped = Math.max(0, Math.min(status.max_volume, status.volume + delta));
    const path = `/${zone}/setVolume?volume=${clamped}`;

    try {
      await this.enqueue<BaseResponse>(path, 'high');
      this.markConnected();
      this.patchZoneCache(zone, { volume: clamped });
      return true;
    } catch (err) {
      const handled = await this.handleGuardedVolumeCommand(zone, err, async () => {
        await this.enqueue<BaseResponse>(path, 'high');
        this.markConnected();
        this.patchZoneCache(zone, { volume: clamped });
      });
      if (handled !== null) {
        return handled;
      }
      throw err;
    }
  }

  private async handleGuardedVolumeCommand(
    zone: ZoneId,
    err: unknown,
    retryAction: () => Promise<void>,
  ): Promise<boolean | null> {
    if (!(err instanceof YamahaApiError)) {
      return null;
    }

    const cached = this.zoneStatusCache.get(zone);
    const isStandbyGuarded = err.responseCode === 5 || (err.responseCode === 4 && cached?.power === 'standby');
    if (!isStandbyGuarded) {
      return null;
    }

    if (this.powerOnOnVolumeChange && cached?.power === 'standby') {
      this.logger.debug(`Zone ${zone} is in standby; powering on and retrying command`);
      await this.setPower(zone, true);
      await this.sleep(STANDBY_POWER_ON_WAIT_MS);
      if (this.isShutDown) {
        return false;
      }
      try {
        await retryAction();
        return true;
      } catch (retryErr) {
        if (retryErr instanceof YamahaApiError && (retryErr.responseCode === 5 || retryErr.responseCode === 4)) {
          this.logger.warn(`Ignoring guarded command on ${zone} after power-on retry: ${retryErr.message}`);
          this.reemitCachedStatus(zone);
          return false;
        }
        throw retryErr;
      }
    }

    this.logger.debug(`Ignoring guarded command on ${zone}: ${err.message}`);
    this.reemitCachedStatus(zone);
    return false;
  }

  public async setPureDirect(enable: boolean): Promise<void> {
    await this.enqueue<BaseResponse>(`/main/setPureDirect?enable=${enable}`, 'high');
    this.markConnected();
    this.patchZoneCache('main', { pure_direct: enable });
  }

  public async sendIrCode(code: string): Promise<void> {
    await this.enqueue<BaseResponse>(`/system/sendIrCode?code=${encodeURIComponent(code)}`, 'high');
    this.markConnected();
  }

  public async controlCursor(zone: ZoneId, cursor: Cursor): Promise<void> {
    await this.enqueue<BaseResponse>(`/${zone}/controlCursor?cursor=${cursor}`, 'high');
    this.markConnected();
  }

  private updateZoneCache(zone: ZoneId, status: ZoneStatus): void {
    this.zoneStatusCache.set(zone, status);
    this.emit('zoneStatus', zone, status);
  }

  private patchZoneCache(zone: ZoneId, patch: Partial<ZoneStatus>): void {
    const existing = this.zoneStatusCache.get(zone);
    if (!existing) {
      return;
    }
    this.updateZoneCache(zone, { ...existing, ...patch });
  }

  private reemitCachedStatus(zone: ZoneId): void {
    const existing = this.zoneStatusCache.get(zone);
    if (existing) {
      this.emit('zoneStatus', zone, existing);
    }
  }

  private markConnected(): void {
    const wasDown = this.connectionDown;
    this.connectionDown = false;
    this.consecutiveFailures = 0;
    if (wasDown) {
      this.logger.info(`Communication with Yamaha AVR at ${this.host} restored`);
    }
  }

  private markDisconnected(err: Error): void {
    this.consecutiveFailures += 1;
    if (!this.connectionDown) {
      this.connectionDown = true;
      this.logger.error(
        `Cannot communicate with Yamaha AVR at ${this.host} (${err.message}). Connection will be restored automatically when the AVR begins responding.`,
      );
    } else {
      this.logger.debug(`Yamaha AVR at ${this.host} still unreachable: ${err.message}`);
    }
  }

  private enqueue<T>(path: string, priority: RequestPriority): Promise<T> {
    if (this.isShutDown) {
      return Promise.reject(new YamahaNetworkError('Yamaha client is shut down', { path }));
    }

    return new Promise<T>((resolve, reject) => {
      const item: QueuedRequest = {
        path,
        priority,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      if (priority === 'high') {
        this.highQueue.push(item);
      } else {
        this.lowQueue.push(item);
      }
      void this.drainQueue();
    });
  }

  private async drainQueue(): Promise<void> {
    if (this.isDraining) {
      return;
    }
    this.isDraining = true;

    try {
      while (!this.isShutDown && (this.highQueue.length > 0 || this.lowQueue.length > 0)) {
        const next = this.highQueue.shift() ?? this.lowQueue.shift();
        if (!next) {
          break;
        }

        try {
          const result = await this.performRequestWithRetry(next.path);
          next.resolve(result);
        } catch (err) {
          next.reject(err);
        }

        if (
          !this.isShutDown &&
          this.interRequestDelayMs > 0 &&
          (this.highQueue.length > 0 || this.lowQueue.length > 0)
        ) {
          await this.sleep(this.interRequestDelayMs);
        }
      }
    } finally {
      this.isDraining = false;
    }
  }

  private async performRequestWithRetry(path: string): Promise<unknown> {
    try {
      return await this.performHttpRequest(path);
    } catch (err) {
      if (this.isShutDown || !isTransientNetworkError(err)) {
        throw err;
      }

      this.logger.debug(`Retrying request to ${path} after transient error: ${(err as Error).message}`);
      if (this.retryDelayMs > 0) {
        await this.sleep(this.retryDelayMs);
      }
      if (this.isShutDown) {
        throw new YamahaNetworkError('Yamaha client is shut down', { path });
      }
      return await this.performHttpRequest(path);
    }
  }

  private performHttpRequest(requestPath: string): Promise<unknown> {
    if (this.isShutDown) {
      return Promise.reject(new YamahaNetworkError('Yamaha client is shut down', { path: requestPath }));
    }

    const headers: Record<string, string> = {
      Connection: 'close',
    };
    if (this.boundUdpPort !== null) {
      headers['X-AppName'] = APP_NAME_HEADER;
      headers['X-AppPort'] = String(this.boundUdpPort);
    }

    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const done = (callback: () => void) => {
        if (!settled) {
          settled = true;
          if (this.activeRequest === req) {
            this.activeRequest = null;
          }
          callback();
        }
      };

      const req = http.request(
        {
          hostname: this.hostname,
          port: this.port,
          path: `/YamahaExtendedControl/v1${requestPath}`,
          method: 'GET',
          agent: false,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
          });

          res.on('error', (err) => {
            done(() => {
              const code = (err as NodeJS.ErrnoException).code;
              reject(new YamahaNetworkError(err.message, { code, path: requestPath, cause: err }));
            });
          });

          res.on('end', () => {
            done(() => {
              const statusCode = res.statusCode ?? 0;
              if (statusCode < 200 || statusCode >= 300) {
                reject(
                  new YamahaNetworkError(`HTTP ${statusCode} from Yamaha AVR on ${requestPath}`, {
                    path: requestPath,
                  }),
                );
                return;
              }

              const rawBody = Buffer.concat(chunks).toString('utf8');
              let parsed: unknown;
              try {
                parsed = JSON.parse(rawBody);
              } catch (parseErr) {
                reject(
                  new YamahaNetworkError(`Invalid JSON response from Yamaha AVR on ${requestPath}`, {
                    path: requestPath,
                    cause: parseErr,
                  }),
                );
                return;
              }

              if (!parsed || typeof parsed !== 'object') {
                reject(
                  new YamahaNetworkError(`Unexpected JSON payload from Yamaha AVR on ${requestPath}`, {
                    path: requestPath,
                  }),
                );
                return;
              }

              const responseCode = (parsed as BaseResponse).response_code;
              if (typeof responseCode === 'number' && responseCode !== 0) {
                reject(new YamahaApiError(responseCode, requestPath));
                return;
              }

              resolve(parsed);
            });
          });
        },
      );

      this.activeRequest = req;

      req.setTimeout(this.requestTimeoutMs, () => {
        req.destroy(
          new YamahaNetworkError(`Request timed out after ${this.requestTimeoutMs}ms on ${requestPath}`, {
            code: 'ETIMEDOUT',
            path: requestPath,
          }),
        );
      });

      req.on('error', (err) => {
        done(() => {
          if (err instanceof YamahaNetworkError) {
            reject(err);
            return;
          }
          const code = (err as NodeJS.ErrnoException).code;
          reject(new YamahaNetworkError(err.message, { code, path: requestPath, cause: err }));
        });
      });

      req.end();
    });
  }

  private sleep(ms: number): Promise<void> {
    if (this.isShutDown || ms <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.sleepTimers.delete(timer);
        resolve();
      }, ms);
      timer.unref?.();
      this.sleepTimers.set(timer, resolve);
    });
  }

  public shutdown(): void {
    if (this.isShutDown) {
      return;
    }
    this.isShutDown = true;
    this.isPolling = false;

    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }

    for (const [timer, resolve] of this.sleepTimers) {
      clearTimeout(timer);
      resolve();
    }
    this.sleepTimers.clear();

    if (this.activeRequest) {
      this.activeRequest.destroy(new YamahaNetworkError('Yamaha client is shut down'));
      this.activeRequest = null;
    }

    const cancelError = new YamahaNetworkError('Yamaha client is shut down');
    while (this.highQueue.length > 0) {
      this.highQueue.shift()?.reject(cancelError);
    }
    while (this.lowQueue.length > 0) {
      this.lowQueue.shift()?.reject(cancelError);
    }

    if (this.udpSocket) {
      try {
        this.udpSocket.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      this.udpSocket = null;
      this.boundUdpPort = null;
    }

    this.removeAllListeners();
  }
}
