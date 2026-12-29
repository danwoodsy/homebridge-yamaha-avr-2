import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { YamahaAVRPlatform } from './platform.js';
import type { AccessoryContext, ZoneId, ZoneStatus } from './types.js';
import type { YamahaClient } from './yamahaClient.js';

export class YamahaPureDirectAccessory {
  private readonly service: Service;

  constructor(
    private readonly platform: YamahaAVRPlatform,
    private readonly accessory: PlatformAccessory<AccessoryContext>,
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
      this.accessory.getService(this.platform.Service.Switch) ??
      this.accessory.addService(this.platform.Service.Switch, this.accessory.displayName);

    this.service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(this.getState.bind(this))
      .onSet(this.setState.bind(this));

    this.client.on('zoneStatus', (zone: ZoneId, status: ZoneStatus) => {
      if (zone === 'main') {
        this.applyZoneStatus(status);
      }
    });

    const cached = this.client.getCachedZoneStatus('main');
    if (cached) {
      this.applyZoneStatus(cached);
    }
  }

  private applyZoneStatus(status: ZoneStatus): void {
    this.service.updateCharacteristic(this.platform.Characteristic.On, Boolean(status.pure_direct));
  }

  private communicationFailure(): Error {
    return new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  public getState(): CharacteristicValue {
    const status = this.client.getCachedZoneStatus('main');
    return Boolean(status?.pure_direct);
  }

  public async setState(state: CharacteristicValue): Promise<void> {
    try {
      await this.client.setPureDirect(Boolean(state));
    } catch (err) {
      this.platform.log.error(`Failed to set pure direct: ${(err as Error).message}`);
      throw this.communicationFailure();
    }
  }
}
