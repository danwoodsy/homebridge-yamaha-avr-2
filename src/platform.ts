import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import { YamahaAVRAccessory } from './accessory.js';
import { YamahaPureDirectAccessory } from './pureDirectAccessory.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import type { AccessoryContext, Features, NameText, YamahaPlatformConfig, ZoneId } from './types.js';
import { YamahaVolumeAccessory } from './volumeAccessory.js';
import { YamahaClient } from './yamahaClient.js';

const DISCOVERY_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 60_000];

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

function parseOptionalPort(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1024 || value > 65535) {
    return undefined;
  }
  return value;
}

export class YamahaAVRPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly config: YamahaPlatformConfig;
  public readonly cachedAccessories = new Map<string, PlatformAccessory<AccessoryContext>>();
  public readonly duplicateCachedAccessories: PlatformAccessory<AccessoryContext>[] = [];

  private client: YamahaClient | null = null;
  private discoveryRetryTimer: NodeJS.Timeout | null = null;
  private discoveryAttempt = 0;
  private discoveryErrorLogged = false;
  private isShutDown = false;

  constructor(
    public readonly log: Logger,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = this.api.hap.Service;
    this.Characteristic = this.api.hap.Characteristic;
    this.config = config as YamahaPlatformConfig;

    this.log.debug('Finished initializing platform:', this.config.name);

    this.api.on('didFinishLaunching', () => {
      if (!this.config.ip || typeof this.config.ip !== 'string' || this.config.ip.trim() === '') {
        this.log.error('IP address has not been set.');
        return;
      }

      void this.discoverAVRWithRetry();
    });

    this.api.on('shutdown', () => {
      this.shutdown();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    const typedAccessory = accessory as PlatformAccessory<AccessoryContext>;
    if (this.cachedAccessories.has(typedAccessory.UUID)) {
      this.log.warn(`Found duplicate cached accessory "${typedAccessory.displayName}" (${typedAccessory.UUID}); scheduling removal.`);
      this.duplicateCachedAccessories.push(typedAccessory);
      return;
    }

    this.log.info('Loading accessory from cache:', typedAccessory.displayName);
    this.cachedAccessories.set(typedAccessory.UUID, typedAccessory);
  }

  public shutdown(): void {
    this.isShutDown = true;
    if (this.discoveryRetryTimer) {
      clearTimeout(this.discoveryRetryTimer);
      this.discoveryRetryTimer = null;
    }
    if (this.client) {
      this.client.shutdown();
      this.client = null;
    }
  }

  private async discoverAVRWithRetry(): Promise<void> {
    if (this.isShutDown) {
      return;
    }

    try {
      await this.discoverAVR();
      this.discoveryAttempt = 0;
      this.discoveryErrorLogged = false;
    } catch (err) {
      if (this.isShutDown) {
        return;
      }

      const delayMs =
        DISCOVERY_RETRY_DELAYS_MS[Math.min(this.discoveryAttempt, DISCOVERY_RETRY_DELAYS_MS.length - 1)];
      this.discoveryAttempt += 1;

      const message = `Failed to get system config from ${this.config.name ?? 'Yamaha AVR'} at ${this.config.ip}: ${(err as Error).message}. Retrying in ${Math.round(delayMs / 1000)}s.`;
      if (!this.discoveryErrorLogged) {
        this.discoveryErrorLogged = true;
        this.log.error(message);
      } else {
        this.log.debug(message);
      }

      this.discoveryRetryTimer = setTimeout(() => {
        this.discoveryRetryTimer = null;
        void this.discoverAVRWithRetry();
      }, delayMs);
      this.discoveryRetryTimer.unref?.();
    }
  }

  public async discoverAVR(): Promise<void> {
    const ip = this.config.ip!.trim();
    const pollingIntervalSec = clampNumber(this.config.pollingInterval, 10, 3, 300);
    const requestTimeoutMs = clampNumber(this.config.requestTimeout, 4000, 1000, 15_000);
    const volumeStep = clampNumber(this.config.volumeStep, 5, 1, 20);
    const enableUdpEvents = this.config.enableUdpEvents ?? true;
    const udpPort = parseOptionalPort(this.config.udpPort);
    const powerOnOnVolumeChange = this.config.powerOnOnVolumeChange ?? false;

    const client = new YamahaClient({
      host: ip,
      logger: this.log,
      pollingIntervalMs: pollingIntervalSec * 1000,
      requestTimeoutMs,
      enableUdpEvents,
      udpPort,
      powerOnOnVolumeChange,
    });

    this.client = client;

    try {
      await client.startUdpListener();
      if (this.isShutDown) {
        client.shutdown();
        return;
      }

      const deviceInfo = await client.getDeviceInfo();
      const features = await client.getFeatures();
      const nameText = await client.getNameText();

      if (this.isShutDown) {
        client.shutdown();
        return;
      }

      const device: AccessoryContext['device'] = {
        displayName: this.config.name ?? `Yamaha ${deviceInfo.model_name}`,
        modelName: deviceInfo.model_name,
        systemId: deviceInfo.system_id,
        serialNumber: deviceInfo.serial_number || deviceInfo.system_id,
        firmwareVersion: deviceInfo.system_version,
        ip,
        baseApiUrl: client.baseApiUrl,
      };

      const availableZoneIds = new Set<ZoneId>(features.zone.map((z) => z.id));
      const enabledZones: ZoneId[] = ['main'];
      const candidateZones: ZoneId[] = ['zone2', 'zone3', 'zone4'];
      for (const zone of candidateZones) {
        if (availableZoneIds.has(zone) && Boolean(this.config[`${zone}Enabled`])) {
          enabledZones.push(zone);
        }
      }

      for (const zone of enabledZones) {
        client.registerZone(zone);
        await client.refreshZoneStatus(zone, 'high');
      }

      if (this.isShutDown) {
        client.shutdown();
        return;
      }

      const activePlatformUUIDs = new Set<string>();
      const accessoriesToUpdate: PlatformAccessory<AccessoryContext>[] = [];
      const accessoriesToRegister: PlatformAccessory<AccessoryContext>[] = [];

      if (this.config.enablePureDirectSwitch) {
        const result = this.setupPureDirectAccessory(device, client);
        activePlatformUUIDs.add(result.accessory.UUID);
        if (result.isNew) {
          accessoriesToRegister.push(result.accessory);
        } else {
          accessoriesToUpdate.push(result.accessory);
        }
      }

      if (this.config.volumeAccessoryEnabled) {
        for (const zone of enabledZones) {
          const result = this.setupVolumeAccessory(device, zone, client);
          activePlatformUUIDs.add(result.accessory.UUID);
          if (result.isNew) {
            accessoriesToRegister.push(result.accessory);
          } else {
            accessoriesToUpdate.push(result.accessory);
          }
        }
      }

      if (accessoriesToUpdate.length > 0) {
        this.api.updatePlatformAccessories(accessoriesToUpdate);
      }
      if (accessoriesToRegister.length > 0) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessoriesToRegister);
        for (const acc of accessoriesToRegister) {
          this.cachedAccessories.set(acc.UUID, acc);
        }
      }

      const staleAccessories: PlatformAccessory<AccessoryContext>[] = [...this.duplicateCachedAccessories];
      this.duplicateCachedAccessories.length = 0;

      for (const [uuid, accessory] of this.cachedAccessories) {
        if (!activePlatformUUIDs.has(uuid)) {
          staleAccessories.push(accessory);
          this.cachedAccessories.delete(uuid);
        }
      }

      if (staleAccessories.length > 0) {
        this.log.info(`Removing ${staleAccessories.length} stale/duplicate cached accessory(ies).`);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, staleAccessories);
      }

      const externalAccessories: PlatformAccessory<AccessoryContext>[] = [];
      for (const zone of enabledZones) {
        const avrAccessory = await this.createAVRAccessory(device, zone, client, features, nameText, volumeStep);
        externalAccessories.push(avrAccessory);
      }

      if (this.isShutDown) {
        client.shutdown();
        return;
      }

      if (externalAccessories.length > 0) {
        this.api.publishExternalAccessories(PLUGIN_NAME, externalAccessories);
      }

      client.startPolling();
    } catch (err) {
      if (this.client === client) {
        this.client = null;
      }
      client.shutdown();
      throw err;
    }
  }

  private async createAVRAccessory(
    device: AccessoryContext['device'],
    zone: ZoneId,
    client: YamahaClient,
    features: Features,
    nameText: NameText,
    volumeStep: number,
  ): Promise<PlatformAccessory<AccessoryContext>> {
    const baseKey = zone === 'main' ? device.systemId : `${device.systemId}_${zone}`;
    const uuid = this.api.hap.uuid.generate(baseKey);
    const displayName = `${device.displayName} ${zone}`;

    const accessory = new this.api.platformAccessory<AccessoryContext>(
      displayName,
      uuid,
      this.api.hap.Categories.AUDIO_RECEIVER,
    );
    accessory.context = { device };

    const handler = new YamahaAVRAccessory(this, accessory, zone, client, features, nameText, volumeStep);
    await handler.init();

    return accessory;
  }

  private findCachedAccessory(
    uuid: string,
    device: AccessoryContext['device'],
    buildLegacyKey: (ip: string) => string,
  ): { existing?: PlatformAccessory<AccessoryContext>; legacyIp?: string } {
    const directMatch = this.cachedAccessories.get(uuid);
    if (directMatch) {
      return { existing: directMatch };
    }

    for (const cached of this.cachedAccessories.values()) {
      const candidateIp = cached.context?.device?.legacyIp || cached.context?.device?.ip || device.ip;
      if (!candidateIp) {
        continue;
      }
      if (cached.UUID === this.api.hap.uuid.generate(buildLegacyKey(candidateIp))) {
        return { existing: cached, legacyIp: candidateIp };
      }
    }

    return {};
  }

  private setupVolumeAccessory(
    device: AccessoryContext['device'],
    zone: ZoneId,
    client: YamahaClient,
  ): { accessory: PlatformAccessory<AccessoryContext>; isNew: boolean } {
    const baseKey = zone === 'main' ? `${device.systemId}_volume` : `${device.systemId}_volume_${zone}`;
    const uuid = this.api.hap.uuid.generate(baseKey);
    const { existing, legacyIp } = this.findCachedAccessory(uuid, device, (ip) =>
      zone === 'main' ? `${device.systemId}_${ip}_volume` : `${device.systemId}_${ip}_volume_${zone}`,
    );

    const accessory =
      existing ??
      new this.api.platformAccessory<AccessoryContext>(`AVR Vol. ${zone}`, uuid, this.api.hap.Categories.FAN);

    accessory.context = { device: legacyIp ? { ...device, legacyIp } : device };
    new YamahaVolumeAccessory(this, accessory, zone, client);

    return { accessory, isNew: !existing };
  }

  private setupPureDirectAccessory(
    device: AccessoryContext['device'],
    client: YamahaClient,
  ): { accessory: PlatformAccessory<AccessoryContext>; isNew: boolean } {
    const uuid = this.api.hap.uuid.generate(`${device.systemId}_pureDirect`);
    const { existing, legacyIp } = this.findCachedAccessory(
      uuid,
      device,
      (ip) => `${device.systemId}_${ip}_pureDirect`,
    );

    const accessory =
      existing ??
      new this.api.platformAccessory<AccessoryContext>('AVR Pure Direct', uuid, this.api.hap.Categories.SWITCH);

    accessory.context = { device: legacyIp ? { ...device, legacyIp } : device };
    new YamahaPureDirectAccessory(this, accessory, client);

    return { accessory, isNew: !existing };
  }
}
