import path from 'node:path';
import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { YamahaAVRPlatform } from './platform.js';
import { StorageService } from './storageService.js';
import {
  type AccessoryContext,
  type CachedInputMetadata,
  type Features,
  type Input,
  MainZoneRemoteCode,
  type NameText,
  Zone2RemoteCode,
  type ZoneId,
  type ZoneStatus,
} from './types.js';
import { toVolumePercent } from './utils/volume.js';
import type { YamahaClient } from './yamahaClient.js';

function formatFallbackInputName(id: string): string {
  return id.replaceAll('_', ' ').toUpperCase();
}

export class YamahaAVRAccessory {
  private readonly cacheDirectory: string;
  private readonly storageService: StorageService;
  private readonly service: Service;
  private speakerService: Service | null = null;
  private readonly inputServices: Service[] = [];
  private readonly inputMetadata = new Map<string, CachedInputMetadata>();
  private inputs: Input[] = [];
  private isPlaying = true;

  constructor(
    private readonly platform: YamahaAVRPlatform,
    private readonly accessory: PlatformAccessory<AccessoryContext>,
    private readonly zone: ZoneId,
    private readonly client: YamahaClient,
    private readonly features: Features,
    private readonly nameText: NameText,
    private readonly volumeStep: number = 5,
  ) {
    this.cacheDirectory = this.platform.config.cacheDirectory
      ? path.join(this.platform.config.cacheDirectory, this.zone)
      : path.join(this.platform.api.user.storagePath(), '.yamahaAVR2', this.zone);
    this.storageService = new StorageService(this.cacheDirectory, this.platform.log);

    this.platform.log.debug('cache directory', this.cacheDirectory);

    const device = this.accessory.context.device;
    this.accessory
      .getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Yamaha')
      .setCharacteristic(this.platform.Characteristic.Model, device.modelName)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, device.serialNumber || device.systemId)
      .setCharacteristic(this.platform.Characteristic.FirmwareRevision, `${device.firmwareVersion}`);

    this.service =
      this.accessory.getService(this.platform.Service.Television) ??
      this.accessory.addService(this.platform.Service.Television);
  }

  public async init(): Promise<void> {
    try {
      await this.storageService.init();
    } catch (err) {
      this.platform.log.warn(
        `Could not initialize cache directory "${this.cacheDirectory}": ${(err as Error).message}`,
      );
    }

    this.buildInputList();
    this.createTVService();
    this.createTVSpeakerService();
    await this.createInputSourceServices();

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

  private buildInputList(): void {
    const zoneFeature = this.features.zone.find((z) => z.id === this.zone);
    const zoneInputIds = zoneFeature?.input_list ?? [];
    const nameMap = new Map<string, string>(this.nameText.input_list.map((input) => [input.id, input.text]));

    this.inputs = zoneInputIds.map((id) => ({
      id,
      text: nameMap.get(id) || formatFallbackInputName(id),
    }));
  }

  private createTVService(): void {
    const displayName =
      this.zone === 'main'
        ? this.accessory.context.device.displayName
        : `${this.accessory.context.device.displayName} ${this.zone}`;

    this.service
      .setCharacteristic(this.platform.Characteristic.Name, displayName)
      .setCharacteristic(this.platform.Characteristic.ConfiguredName, displayName)
      .setCharacteristic(
        this.platform.Characteristic.SleepDiscoveryMode,
        this.platform.Characteristic.SleepDiscoveryMode.ALWAYS_DISCOVERABLE,
      );

    this.service
      .getCharacteristic(this.platform.Characteristic.Active)
      .onGet(this.getPowerState.bind(this))
      .onSet(this.setPowerState.bind(this));

    this.service
      .getCharacteristic(this.platform.Characteristic.ActiveIdentifier)
      .onGet(this.getInputState.bind(this))
      .onSet(this.setInputState.bind(this));

    this.service.getCharacteristic(this.platform.Characteristic.RemoteKey).onSet(this.setRemoteKey.bind(this));
  }

  private createTVSpeakerService(): void {
    const speakerService =
      this.accessory.getService(this.platform.Service.TelevisionSpeaker) ??
      this.accessory.addService(this.platform.Service.TelevisionSpeaker);

    speakerService
      .setCharacteristic(this.platform.Characteristic.Active, this.platform.Characteristic.Active.ACTIVE)
      .setCharacteristic(
        this.platform.Characteristic.VolumeControlType,
        this.platform.Characteristic.VolumeControlType.ABSOLUTE,
      );

    speakerService
      .getCharacteristic(this.platform.Characteristic.Mute)
      .onGet(this.getMuteState.bind(this))
      .onSet(this.setMuteState.bind(this));

    speakerService
      .getCharacteristic(this.platform.Characteristic.Volume)
      .onGet(this.getVolumeState.bind(this))
      .onSet(this.setVolumeLevel.bind(this));

    speakerService
      .getCharacteristic(this.platform.Characteristic.VolumeSelector)
      .onSet(this.setVolumeSelector.bind(this));

    this.service.addLinkedService(speakerService);
    this.speakerService = speakerService;
  }

  private async createInputSourceServices(): Promise<void> {
    const { Characteristic, Service } = this.platform;

    for (let i = 0; i < this.inputs.length; i++) {
      const input = this.inputs[i];
      const cached = await this.storageService.getItem<CachedInputMetadata>(input.id);

      const configuredName = cached?.ConfiguredName || input.text;
      const visibility =
        cached?.CurrentVisibilityState === Characteristic.CurrentVisibilityState.HIDDEN
          ? Characteristic.CurrentVisibilityState.HIDDEN
          : Characteristic.CurrentVisibilityState.SHOWN;

      this.inputMetadata.set(input.id, {
        ConfiguredName: configuredName,
        CurrentVisibilityState: visibility,
      });

      const { inputSourceType, inputDeviceType } = this.getInputTypes(input.id);

      try {
        const inputService =
          this.accessory.getServiceById(Service.InputSource, input.id) ??
          this.accessory.addService(Service.InputSource, input.text, input.id);

        inputService
          .setCharacteristic(Characteristic.Identifier, i)
          .setCharacteristic(Characteristic.Name, input.text)
          .setCharacteristic(Characteristic.ConfiguredName, configuredName)
          .setCharacteristic(Characteristic.IsConfigured, Characteristic.IsConfigured.CONFIGURED)
          .setCharacteristic(Characteristic.CurrentVisibilityState, visibility)
          .setCharacteristic(Characteristic.TargetVisibilityState, visibility)
          .setCharacteristic(Characteristic.InputSourceType, inputSourceType)
          .setCharacteristic(Characteristic.InputDeviceType, inputDeviceType);

        inputService
          .getCharacteristic(Characteristic.ConfiguredName)
          .onGet((): CharacteristicValue => {
            return this.inputMetadata.get(input.id)?.ConfiguredName || input.text;
          })
          .onSet((name: CharacteristicValue) => {
            const nextName = String(name || input.text);
            const current = this.inputMetadata.get(input.id);
            if (current?.ConfiguredName === nextName) {
              return;
            }

            this.platform.log.debug(`Set input (${input.id}) name to ${nextName}`);
            const updated: CachedInputMetadata = {
              ConfiguredName: nextName,
              CurrentVisibilityState: current?.CurrentVisibilityState ?? Characteristic.CurrentVisibilityState.SHOWN,
            };
            this.inputMetadata.set(input.id, updated);
            inputService.updateCharacteristic(Characteristic.ConfiguredName, nextName);
            void this.persistInputMetadata(input.id, updated);
          });

        inputService
          .getCharacteristic(Characteristic.TargetVisibilityState)
          .onGet((): CharacteristicValue => {
            return (
              this.inputMetadata.get(input.id)?.CurrentVisibilityState ?? Characteristic.CurrentVisibilityState.SHOWN
            );
          })
          .onSet((targetVisibilityState: CharacteristicValue) => {
            const nextVisibility =
              targetVisibilityState === Characteristic.TargetVisibilityState.HIDDEN
                ? Characteristic.CurrentVisibilityState.HIDDEN
                : Characteristic.CurrentVisibilityState.SHOWN;
            const current = this.inputMetadata.get(input.id);
            if (current?.CurrentVisibilityState === nextVisibility) {
              return;
            }

            this.platform.log.debug(
              `Set input (${input.id}) visibility state to ${nextVisibility === Characteristic.CurrentVisibilityState.HIDDEN ? 'HIDDEN' : 'SHOWN'}`,
            );
            const updated: CachedInputMetadata = {
              ConfiguredName: current?.ConfiguredName || input.text,
              CurrentVisibilityState: nextVisibility,
            };
            this.inputMetadata.set(input.id, updated);
            inputService.updateCharacteristic(Characteristic.CurrentVisibilityState, nextVisibility);
            void this.persistInputMetadata(input.id, updated);
          });

        inputService.getCharacteristic(Characteristic.Name).onGet((): CharacteristicValue => input.text);

        this.service.addLinkedService(inputService);
        this.inputServices.push(inputService);

        if (!cached || cached.ConfiguredName !== configuredName || cached.CurrentVisibilityState !== visibility) {
          await this.persistInputMetadata(input.id, {
            ConfiguredName: configuredName,
            CurrentVisibilityState: visibility,
          });
        }
      } catch (err) {
        this.platform.log.error(`Failed to add input service ${input.id}: ${(err as Error).message}`);
      }
    }
  }

  private getInputTypes(inputId: string): { inputSourceType: number; inputDeviceType: number } {
    const { InputSourceType, InputDeviceType } = this.platform.Characteristic;
    if (inputId.startsWith('hdmi')) {
      return { inputSourceType: InputSourceType.HDMI, inputDeviceType: InputDeviceType.PLAYBACK };
    }
    if (inputId === 'tuner') {
      return { inputSourceType: InputSourceType.TUNER, inputDeviceType: InputDeviceType.TUNER };
    }
    if (inputId === 'airplay') {
      return { inputSourceType: InputSourceType.AIRPLAY, inputDeviceType: InputDeviceType.AUDIO_SYSTEM };
    }
    if (inputId.startsWith('usb')) {
      return { inputSourceType: InputSourceType.USB, inputDeviceType: InputDeviceType.PLAYBACK };
    }
    if (inputId.startsWith('optical') || inputId.startsWith('coaxial') || inputId.startsWith('digital')) {
      return { inputSourceType: InputSourceType.OTHER, inputDeviceType: InputDeviceType.AUDIO_SYSTEM };
    }
    if (inputId === 'tv') {
      return { inputSourceType: InputSourceType.HDMI, inputDeviceType: InputDeviceType.TV };
    }
    return { inputSourceType: InputSourceType.APPLICATION, inputDeviceType: InputDeviceType.AUDIO_SYSTEM };
  }

  private async persistInputMetadata(inputId: string, metadata: CachedInputMetadata): Promise<void> {
    try {
      await this.storageService.setItem(inputId, {
        ConfiguredName: metadata.ConfiguredName,
        CurrentVisibilityState: metadata.CurrentVisibilityState,
      });
    } catch (err) {
      this.platform.log.error(
        `Could not write input cache for "${inputId}" in "${this.cacheDirectory}": ${(err as Error).message}`,
      );
    }
  }

  private applyZoneStatus(status: ZoneStatus): void {
    const { Characteristic } = this.platform;
    const activeValue = status.power === 'on' ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE;
    this.service.updateCharacteristic(Characteristic.Active, activeValue);

    const inputIndex = this.inputs.findIndex((input) => input.id === status.input);
    if (inputIndex >= 0) {
      this.service.updateCharacteristic(Characteristic.ActiveIdentifier, inputIndex);
    }

    if (this.speakerService) {
      this.speakerService.updateCharacteristic(Characteristic.Mute, Boolean(status.mute));
      this.speakerService.updateCharacteristic(
        Characteristic.Volume,
        toVolumePercent(status.volume, status.max_volume),
      );
    }
  }

  private communicationFailure(): Error {
    return new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  public getPowerState(): CharacteristicValue {
    const status = this.client.getCachedZoneStatus(this.zone);
    return status?.power === 'on'
      ? this.platform.Characteristic.Active.ACTIVE
      : this.platform.Characteristic.Active.INACTIVE;
  }

  public async setPowerState(state: CharacteristicValue): Promise<void> {
    try {
      const powerOn = state === this.platform.Characteristic.Active.ACTIVE || state === true;
      await this.client.setPower(this.zone, powerOn);
    } catch (err) {
      this.platform.log.error(`Failed to set ${this.zone} power: ${(err as Error).message}`);
      throw this.communicationFailure();
    }
  }

  public getInputState(): CharacteristicValue {
    const status = this.client.getCachedZoneStatus(this.zone);
    if (!status) {
      return 0;
    }

    this.platform.log.debug(`Current ${this.zone} input: ${status.input}`);
    const idx = this.inputs.findIndex((input) => input.id === status.input);
    return idx >= 0 ? idx : 0;
  }

  public async setInputState(inputIndex: CharacteristicValue): Promise<void> {
    if (
      typeof inputIndex !== 'number' ||
      !Number.isInteger(inputIndex) ||
      inputIndex < 0 ||
      inputIndex >= this.inputs.length
    ) {
      this.platform.log.warn(`Ignoring invalid input index for ${this.zone}: ${String(inputIndex)}`);
      return;
    }

    const input = this.inputs[inputIndex];
    try {
      await this.client.setInput(this.zone, input.id);
      this.platform.log.debug(`Set ${this.zone} input: ${input.id}`);
    } catch (err) {
      this.platform.log.error(`Failed to set ${this.zone} input to ${input.id}: ${(err as Error).message}`);
      throw this.communicationFailure();
    }
  }

  public getMuteState(): CharacteristicValue {
    const status = this.client.getCachedZoneStatus(this.zone);
    return Boolean(status?.mute);
  }

  public async setMuteState(state: CharacteristicValue): Promise<void> {
    try {
      await this.client.setMute(this.zone, Boolean(state));
    } catch (err) {
      this.platform.log.error(`Failed to set ${this.zone} mute: ${(err as Error).message}`);
      throw this.communicationFailure();
    }
  }

  public getVolumeState(): CharacteristicValue {
    const status = this.client.getCachedZoneStatus(this.zone);
    return toVolumePercent(status?.volume, status?.max_volume);
  }

  public async setVolumeLevel(state: CharacteristicValue): Promise<void> {
    try {
      await this.client.setVolumePercent(this.zone, Number(state));
    } catch (err) {
      this.platform.log.error(`Failed to set ${this.zone} volume: ${(err as Error).message}`);
      throw this.communicationFailure();
    }
  }

  public async setVolumeSelector(direction: CharacteristicValue): Promise<void> {
    const stepDir = direction === this.platform.Characteristic.VolumeSelector.INCREMENT ? 'up' : 'down';
    try {
      await this.client.stepVolume(this.zone, stepDir, this.volumeStep);
    } catch (err) {
      this.platform.log.error(`Failed to step ${this.zone} volume ${stepDir}: ${(err as Error).message}`);
      throw this.communicationFailure();
    }
  }

  public async setRemoteKey(remoteKey: CharacteristicValue): Promise<void> {
    const { RemoteKey } = this.platform.Characteristic;
    const isZone2 = this.zone === 'zone2';
    const remoteCodes = isZone2 ? Zone2RemoteCode : MainZoneRemoteCode;

    try {
      switch (remoteKey) {
        case RemoteKey.REWIND:
          this.platform.log.debug('Remote Key Pressed: REWIND');
          await this.client.sendIrCode(remoteCodes.SEARCH_BACK);
          break;

        case RemoteKey.FAST_FORWARD:
          this.platform.log.debug('Remote Key Pressed: FAST_FORWARD');
          await this.client.sendIrCode(remoteCodes.SEARCH_FWD);
          break;

        case RemoteKey.NEXT_TRACK:
          this.platform.log.debug('Remote Key Pressed: NEXT_TRACK');
          await this.client.sendIrCode(remoteCodes.SKIP_FWD);
          break;

        case RemoteKey.PREVIOUS_TRACK:
          this.platform.log.debug('Remote Key Pressed: PREVIOUS_TRACK');
          await this.client.sendIrCode(remoteCodes.SKIP_BACK);
          break;

        case RemoteKey.ARROW_UP:
          this.platform.log.debug('Remote Key Pressed: ARROW_UP');
          await this.client.controlCursor(this.zone, 'up');
          break;

        case RemoteKey.ARROW_DOWN:
          this.platform.log.debug('Remote Key Pressed: ARROW_DOWN');
          await this.client.controlCursor(this.zone, 'down');
          break;

        case RemoteKey.ARROW_LEFT:
          this.platform.log.debug('Remote Key Pressed: ARROW_LEFT');
          await this.client.controlCursor(this.zone, 'left');
          break;

        case RemoteKey.ARROW_RIGHT:
          this.platform.log.debug('Remote Key Pressed: ARROW_RIGHT');
          await this.client.controlCursor(this.zone, 'right');
          break;

        case RemoteKey.SELECT:
          this.platform.log.debug('Remote Key Pressed: SELECT');
          await this.client.controlCursor(this.zone, 'select');
          break;

        case RemoteKey.BACK:
          this.platform.log.debug('Remote Key Pressed: BACK');
          await this.client.controlCursor(this.zone, 'return');
          break;

        case RemoteKey.EXIT:
          this.platform.log.debug('Remote Key Pressed: EXIT');
          await this.client.sendIrCode(remoteCodes.TOP_MENU);
          break;

        case RemoteKey.PLAY_PAUSE:
          this.platform.log.debug('Remote Key Pressed: PLAY_PAUSE');
          if (this.isPlaying) {
            await this.client.sendIrCode(remoteCodes.PAUSE);
          } else {
            await this.client.sendIrCode(remoteCodes.PLAY);
          }
          this.isPlaying = !this.isPlaying;
          break;

        case RemoteKey.INFORMATION:
          this.platform.log.debug('Remote Key Pressed: INFORMATION');
          if (this.zone === 'main') {
            await this.client.sendIrCode(MainZoneRemoteCode.INPUT_FWD);
          } else {
            await this.cycleInput();
          }
          break;

        default:
          this.platform.log.debug(`Unhandled Remote Key Pressed: ${String(remoteKey)}`);
          break;
      }
    } catch (err) {
      this.platform.log.error(`Failed to send remote key on ${this.zone}: ${(err as Error).message}`);
      throw this.communicationFailure();
    }
  }

  private async cycleInput(): Promise<void> {
    if (this.inputs.length === 0) {
      return;
    }

    const currentInput = this.client.getCachedZoneStatus(this.zone)?.input;
    const currentIdx = this.inputs.findIndex((input) => input.id === currentInput);
    const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % this.inputs.length : 0;
    const nextInput = this.inputs[nextIdx];

    await this.client.setInput(this.zone, nextInput.id);
    this.platform.log.debug(`Cycled ${this.zone} input to: ${nextInput.id}`);
  }
}
