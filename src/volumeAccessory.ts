import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { YamahaAVRPlatform } from './platform.js';
import type { AccessoryContext, ZoneId, ZoneStatus } from './types.js';
import { toVolumePercent } from './utils/volume.js';
import type { YamahaClient } from './yamahaClient.js';

export class YamahaVolumeAccessory {
  private readonly service: Service;

  constructor(
    private readonly platform: YamahaAVRPlatform,
    private readonly accessory: PlatformAccessory<AccessoryContext>,
    private readonly zone: ZoneId,
    private readonly client: YamahaClient,
  ) {
    const device = this.accessory.context.device;
    this.accessory
      .getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Yamaha')
      .setCharacteristic(this.platform.Characteristic.Model, device.modelName)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, device.serialNumber || device.systemId)
      .setCharacteristic(this.platform.Characteristic.FirmwareRevision, `${device.firmwareVersion}`);

    this.service =
      this.accessory.getService(this.platform.Service.Fan) ??
      this.accessory.addService(this.platform.Service.Fan, this.accessory.displayName);

    this.service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(this.getMute.bind(this))
      .onSet(this.setMute.bind(this));

    this.service
      .getCharacteristic(this.platform.Characteristic.RotationSpeed)
      .onGet(this.getVolume.bind(this))
      .onSet(this.setVolume.bind(this));

    this.client.on('zoneStatus', (zone: ZoneId, status: ZoneStatus) => {
      if (zone === this.zone) {
        this.applyZoneStatus(status);
      }
    });

    const cached = this.client.getCachedZoneStatus(this.zone);
    if (cached) {
      this.applyZoneStatus(cached);
    }
  }

  private applyZoneStatus(status: ZoneStatus): void {
    this.service.updateCharacteristic(this.platform.Characteristic.On, !status.mute);
    this.service.updateCharacteristic(
      this.platform.Characteristic.RotationSpeed,
      toVolumePercent(status.volume, status.max_volume),
    );
  }

  private communicationFailure(): Error {
    return new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  public getMute(): CharacteristicValue {
    const status = this.client.getCachedZoneStatus(this.zone);
    if (!status) {
      return false;
    }
    return !status.mute;
  }

  public async setMute(state: CharacteristicValue): Promise<void> {
    try {
      await this.client.setMute(this.zone, !state);
    } catch (err) {
      this.platform.log.error(`Failed to set ${this.zone} mute: ${(err as Error).message}`);
      throw this.communicationFailure();
    }
  }

  public getVolume(): CharacteristicValue {
    const status = this.client.getCachedZoneStatus(this.zone);
    return toVolumePercent(status?.volume, status?.max_volume);
  }

  public async setVolume(state: CharacteristicValue): Promise<void> {
    try {
      await this.client.setVolumePercent(this.zone, Number(state));
    } catch (err) {
      this.platform.log.error(`Failed to set ${this.zone} volume: ${(err as Error).message}`);
      throw this.communicationFailure();
    }
  }
}
