import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import type { API, CharacteristicValue, Logger, PlatformAccessory, PlatformConfig } from 'homebridge';

import { YamahaAVRAccessory } from '../src/accessory.js';
import { YamahaAVRPlatform } from '../src/platform.js';
import { YamahaPureDirectAccessory } from '../src/pureDirectAccessory.js';
import {
  type AccessoryContext,
  type DeviceInfo,
  type Features,
  MainZoneRemoteCode,
  type NameText,
  Zone2RemoteCode,
  type ZoneStatus,
} from '../src/types.js';
import { YamahaVolumeAccessory } from '../src/volumeAccessory.js';
import { YamahaClient } from '../src/yamahaClient.js';

class MockCharacteristic {
  public value: CharacteristicValue = 0;
  public onGetHandler?: () => CharacteristicValue | Promise<CharacteristicValue>;
  public onSetHandler?: (value: CharacteristicValue) => void | Promise<void>;

  constructor(public readonly name: string) {}

  onGet(handler: () => CharacteristicValue | Promise<CharacteristicValue>): this {
    this.onGetHandler = handler;
    return this;
  }

  onSet(handler: (value: CharacteristicValue) => void | Promise<void>): this {
    this.onSetHandler = handler;
    return this;
  }

  updateValue(value: CharacteristicValue): this {
    this.value = value;
    return this;
  }
}

class MockService {
  public readonly characteristics = new Map<string, MockCharacteristic>();
  public readonly linkedServices: MockService[] = [];

  constructor(
    public readonly type: string,
    public readonly displayName?: string,
    public readonly subtype?: string,
  ) {}

  getCharacteristic(type: string): MockCharacteristic {
    let char = this.characteristics.get(type);
    if (!char) {
      char = new MockCharacteristic(type);
      this.characteristics.set(type, char);
    }
    return char;
  }

  setCharacteristic(type: string, value: CharacteristicValue): this {
    this.getCharacteristic(type).value = value;
    return this;
  }

  updateCharacteristic(type: string, value: CharacteristicValue): this {
    this.getCharacteristic(type).updateValue(value);
    return this;
  }

  addLinkedService(service: MockService): this {
    this.linkedServices.push(service);
    return this;
  }
}

class MockPlatformAccessory {
  public readonly services: MockService[] = [];
  public context: AccessoryContext = {
    device: {
      displayName: '',
      modelName: '',
      systemId: '',
      serialNumber: '',
      firmwareVersion: 0,
      ip: '',
      baseApiUrl: '',
    },
  };

  constructor(
    public readonly displayName: string,
    public readonly UUID: string,
    public readonly category?: number,
  ) {
    this.services.push(new MockService('AccessoryInformation', displayName));
  }

  getService(type: string): MockService | undefined {
    return this.services.find((s) => s.type === type);
  }

  getServiceById(type: string, subtype: string): MockService | undefined {
    return this.services.find((s) => s.type === type && s.subtype === subtype);
  }

  addService(type: string, displayName?: string, subtype?: string): MockService {
    const svc = new MockService(type, displayName, subtype);
    this.services.push(svc);
    return svc;
  }
}

class MockHapStatusError extends Error {
  constructor(public readonly hapStatus: number) {
    super(`HAPStatusError(${hapStatus})`);
  }
}

function createMockLogger(): Logger {
  const noop = () => undefined;
  return {
    prefix: 'Yamaha AVR 2',
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    log: noop,
    success: noop,
  } as unknown as Logger;
}

function createMockApi(storagePath: string) {
  const emitter = new EventEmitter();
  const registered: MockPlatformAccessory[] = [];
  const updated: MockPlatformAccessory[] = [];
  const unregistered: MockPlatformAccessory[] = [];
  const external: MockPlatformAccessory[] = [];

  const Characteristic = {
    Manufacturer: 'Manufacturer',
    Model: 'Model',
    SerialNumber: 'SerialNumber',
    FirmwareRevision: 'FirmwareRevision',
    Name: 'Name',
    ConfiguredName: 'ConfiguredName',
    SleepDiscoveryMode: { ALWAYS_DISCOVERABLE: 1 },
    Active: { INACTIVE: 0, ACTIVE: 1 },
    ActiveIdentifier: 'ActiveIdentifier',
    RemoteKey: {
      REWIND: 0,
      FAST_FORWARD: 1,
      NEXT_TRACK: 2,
      PREVIOUS_TRACK: 3,
      ARROW_UP: 4,
      ARROW_DOWN: 5,
      ARROW_LEFT: 6,
      ARROW_RIGHT: 7,
      SELECT: 8,
      BACK: 9,
      EXIT: 10,
      PLAY_PAUSE: 11,
      INFORMATION: 15,
    },
    VolumeControlType: { ABSOLUTE: 3 },
    VolumeSelector: { INCREMENT: 0, DECREMENT: 1 },
    Mute: 'Mute',
    Volume: 'Volume',
    Identifier: 'Identifier',
    IsConfigured: { CONFIGURED: 1 },
    CurrentVisibilityState: { SHOWN: 0, HIDDEN: 1 },
    TargetVisibilityState: { SHOWN: 0, HIDDEN: 1 },
    InputSourceType: { OTHER: 0, TUNER: 2, HDMI: 3, AIRPLAY: 8, USB: 9, APPLICATION: 10 },
    InputDeviceType: { OTHER: 0, TV: 1, RECORDING: 2, TUNER: 3, PLAYBACK: 4, AUDIO_SYSTEM: 5 },
    On: 'On',
    RotationSpeed: 'RotationSpeed',
  };

  const Service = {
    AccessoryInformation: 'AccessoryInformation',
    Television: 'Television',
    TelevisionSpeaker: 'TelevisionSpeaker',
    InputSource: 'InputSource',
    Fan: 'Fan',
    Switch: 'Switch',
  };

  const api = {
    hap: {
      Service,
      Characteristic,
      Categories: { AUDIO_RECEIVER: 34, FAN: 3, SWITCH: 8 },
      HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
      HapStatusError: MockHapStatusError,
      uuid: {
        generate: (input: string) => `uuid:${input}`,
      },
    },
    platformAccessory: MockPlatformAccessory,
    user: {
      storagePath: () => storagePath,
    },
    on: emitter.on.bind(emitter),
    emit: emitter.emit.bind(emitter),
    registerPlatformAccessories: (_plugin: string, _platform: string, accs: MockPlatformAccessory[]) => {
      registered.push(...accs);
    },
    updatePlatformAccessories: (accs: MockPlatformAccessory[]) => {
      updated.push(...accs);
    },
    unregisterPlatformAccessories: (_plugin: string, _platform: string, accs: MockPlatformAccessory[]) => {
      unregistered.push(...accs);
    },
    publishExternalAccessories: (_plugin: string, accs: MockPlatformAccessory[]) => {
      external.push(...accs);
    },
  };

  return {
    api: api as unknown as API,
    registered,
    updated,
    unregistered,
    external,
    Characteristic,
    Service,
  };
}

const SAMPLE_DEVICE_INFO: DeviceInfo = {
  response_code: 0,
  model_name: 'RX-V685',
  destination: 'AU',
  device_id: 'ABC123',
  system_id: 'SYS001',
  system_version: 1.85,
  api_version: 2.08,
  netmodule_generation: 2,
  netmodule_version: '1.0',
  netmodule_checksum: '0000',
  serial_number: 'SER999',
  category_code: 1,
  operation_mode: 'normal',
  update_error_code: '00000000',
  net_module_num: 1,
  update_data_type: 0,
};

const SAMPLE_FEATURES: Features = {
  response_code: 0,
  system: { zone_num: 2 },
  zone: [
    { id: 'main', input_list: ['hdmi1', 'airplay', 'net_radio'] },
    { id: 'zone2', input_list: ['main_sync', 'airplay'] },
  ],
};

const SAMPLE_NAME_TEXT: NameText = {
  response_code: 0,
  zone_list: [
    { id: 'main', text: 'Main' },
    { id: 'zone2', text: 'Zone 2' },
  ],
  input_list: [
    { id: 'hdmi1', text: 'HDMI1' },
    { id: 'airplay', text: 'AirPlay' },
    { id: 'net_radio', text: 'NET RADIO' },
    { id: 'main_sync', text: 'Main Zone Sync' },
  ],
  sound_program_list: [],
};

function makeStatus(overrides: Partial<ZoneStatus> = {}): ZoneStatus {
  return {
    response_code: 0,
    power: 'on',
    sleep: 0,
    volume: 80,
    mute: false,
    max_volume: 160,
    input: 'airplay',
    input_text: 'AirPlay',
    distribution_enable: false,
    sound_program: 'straight',
    surr_decoder_type: 'toggle',
    pure_direct: true,
    enhancer: false,
    tone_control: { mode: 'auto', bass: 0, treble: 0 },
    dialogue_level: 0,
    dialogue_lift: 0,
    subwoofer_volume: 0,
    link_control: 'standard',
    link_audio_delay: 'audio_sync',
    disable_flags: 0,
    contents_display: false,
    actual_volume: { mode: 'db', value: -40, unit: 'dB' },
    party_enable: false,
    extra_bass: false,
    adaptive_drc: false,
    dts_dialogue_control: 0,
    adaptive_dsp_level: false,
    ...overrides,
  };
}

describe('Accessories and Platform', () => {
  let tempDir: string;

  before(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yamaha-avr-acc-'));
  });

  after(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('serves instant cached onGet reads, links speaker & inputs before init resolves, and awaits zone2 remote keys', async () => {
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      const url = req.url ?? '';
      requests.push(url);
      let payload: unknown = { response_code: 0 };
      if (url.includes('/main/getStatus')) {
        payload = makeStatus({ power: 'on', input: 'airplay', volume: 80, max_volume: 160, mute: false, pure_direct: true });
      } else if (url.includes('/zone2/getStatus')) {
        payload = makeStatus({ power: 'standby', input: 'unknown_input', volume: 40, max_volume: 160, mute: true });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Server failed to bind');
    }

    const mock = createMockApi(tempDir);
    const log = createMockLogger();
    const config: PlatformConfig = {
      platform: 'yamaha-avr-2',
      name: 'Living Room AVR',
      ip: `127.0.0.1:${address.port}`,
      enableUdpEvents: false,
    };
    const platform = new YamahaAVRPlatform(log, config, mock.api);
    const client = new YamahaClient({
      host: `127.0.0.1:${address.port}`,
      logger: log,
      interRequestDelayMs: 0,
      enableUdpEvents: false,
    });

    try {
      await client.refreshZoneStatus('main');
      await client.refreshZoneStatus('zone2');
      const requestsAfterPrime = requests.length;

      const device = {
        displayName: 'Living Room AVR',
        modelName: 'RX-V685',
        systemId: 'SYS001',
        serialNumber: 'SER999',
        firmwareVersion: 1.85,
        ip: `127.0.0.1:${address.port}`,
        baseApiUrl: client.baseApiUrl,
      };

      const mainAcc = new MockPlatformAccessory('Living Room AVR main', 'uuid:main');
      mainAcc.context = { device };
      const avrMain = new YamahaAVRAccessory(
        platform,
        mainAcc as unknown as PlatformAccessory<AccessoryContext>,
        'main',
        client,
        SAMPLE_FEATURES,
        SAMPLE_NAME_TEXT,
        5,
      );
      await avrMain.init();

      const tvService = mainAcc.getService(mock.Service.Television)!;
      const speakerService = mainAcc.getService(mock.Service.TelevisionSpeaker)!;
      assert.ok(tvService.linkedServices.includes(speakerService));
      assert.equal(tvService.linkedServices.length, 4); // 1 speaker + 3 inputs

      assert.equal(avrMain.getPowerState(), 1);
      assert.equal(avrMain.getInputState(), 1);
      assert.equal(avrMain.getMuteState(), false);
      assert.equal(avrMain.getVolumeState(), 50);

      const zone2Acc = new MockPlatformAccessory('Living Room AVR zone2', 'uuid:zone2');
      zone2Acc.context = { device };
      const avrZone2 = new YamahaAVRAccessory(
        platform,
        zone2Acc as unknown as PlatformAccessory<AccessoryContext>,
        'zone2',
        client,
        SAMPLE_FEATURES,
        SAMPLE_NAME_TEXT,
        5,
      );
      await avrZone2.init();

      assert.equal(avrZone2.getPowerState(), 0);
      assert.equal(avrZone2.getInputState(), 0); // Never returns -1

      const volAcc = new MockPlatformAccessory('AVR Vol. main', 'uuid:vol-main');
      volAcc.context = { device };
      const volume = new YamahaVolumeAccessory(
        platform,
        volAcc as unknown as PlatformAccessory<AccessoryContext>,
        'main',
        client,
      );
      assert.equal(volume.getMute(), true); // Fan On === !mute
      assert.equal(volume.getVolume(), 50);

      const pdAcc = new MockPlatformAccessory('AVR Pure Direct', 'uuid:pd');
      pdAcc.context = { device };
      const pureDirect = new YamahaPureDirectAccessory(
        platform,
        pdAcc as unknown as PlatformAccessory<AccessoryContext>,
        client,
      );
      assert.equal(pureDirect.getState(), true);

      // Zero HTTP requests triggered by any onGet handler.
      assert.equal(requests.length, requestsAfterPrime);

      // RemoteKey awaits async calls and selects zone2 IR codes on zone2.
      await avrMain.setRemoteKey(mock.Characteristic.RemoteKey.NEXT_TRACK);
      await avrZone2.setRemoteKey(mock.Characteristic.RemoteKey.NEXT_TRACK);
      assert.ok(requests.includes(`/YamahaExtendedControl/v1/system/sendIrCode?code=${MainZoneRemoteCode.SKIP_FWD}`));
      assert.ok(requests.includes(`/YamahaExtendedControl/v1/system/sendIrCode?code=${Zone2RemoteCode.SKIP_FWD}`));

      // Main INFORMATION sends main zone IR INPUT_FWD; zone2 INFORMATION cycles zone2's own input via setInput.
      await avrMain.setRemoteKey(mock.Characteristic.RemoteKey.INFORMATION);
      assert.ok(requests.includes(`/YamahaExtendedControl/v1/system/sendIrCode?code=${MainZoneRemoteCode.INPUT_FWD}`));

      await avrZone2.setRemoteKey(mock.Characteristic.RemoteKey.INFORMATION);
      assert.ok(requests.includes('/YamahaExtendedControl/v1/zone2/setInput?input=main_sync'));
    } finally {
      client.shutdown();
      platform.shutdown();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reuses cached accessories and removes duplicates and stale cached accessories during discovery', async () => {
    const server = http.createServer((req, res) => {
      const url = req.url ?? '';
      let payload: unknown = { response_code: 0 };
      if (url.includes('/system/getDeviceInfo')) {
        payload = SAMPLE_DEVICE_INFO;
      } else if (url.includes('/system/getFeatures')) {
        payload = SAMPLE_FEATURES;
      } else if (url.includes('/system/getNameText')) {
        payload = SAMPLE_NAME_TEXT;
      } else if (url.includes('/main/getStatus')) {
        payload = makeStatus();
      } else if (url.includes('/zone2/getStatus')) {
        payload = makeStatus({ power: 'standby', input: 'main_sync' });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Server failed to bind');
    }

    const ip = `127.0.0.1:${address.port}`;
    const mock = createMockApi(tempDir);
    const config: PlatformConfig = {
      platform: 'yamaha-avr-2',
      name: 'Yamaha AVR',
      ip,
      volumeAccessoryEnabled: true,
      zone2Enabled: true,
      enablePureDirectSwitch: false,
      enableUdpEvents: false,
    };

    const platform = new YamahaAVRPlatform(createMockLogger(), config, mock.api);

    // Seed two duplicate legacy cached accessories for AVR Vol. main (with IP in UUID), plus a stale Pure Direct accessory.
    const volMainUuid = `uuid:${SAMPLE_DEVICE_INFO.system_id}_${ip}_volume`;
    const cachedVolMain1 = new MockPlatformAccessory('AVR Vol. main', volMainUuid);
    const cachedVolMain2 = new MockPlatformAccessory('AVR Vol. main', volMainUuid);
    const stalePd = new MockPlatformAccessory('AVR Pure Direct', `uuid:${SAMPLE_DEVICE_INFO.system_id}_${ip}_pureDirect`);

    platform.configureAccessory(cachedVolMain1 as unknown as PlatformAccessory);
    platform.configureAccessory(cachedVolMain2 as unknown as PlatformAccessory);
    platform.configureAccessory(stalePd as unknown as PlatformAccessory);

    try {
      await platform.discoverAVR();

      // Reused legacy AVR Vol. main; registered only new AVR Vol. zone2 with IP-free systemId UUID.
      assert.deepEqual(
        mock.updated.map((a) => a.displayName),
        ['AVR Vol. main'],
      );
      assert.deepEqual(
        mock.registered.map((a) => a.displayName),
        ['AVR Vol. zone2'],
      );
      assert.equal(mock.registered[0].UUID, `uuid:${SAMPLE_DEVICE_INFO.system_id}_volume_zone2`);

      // Unregistered duplicate AVR Vol. main + stale AVR Pure Direct.
      assert.equal(mock.unregistered.length, 2);
      assert.ok(mock.unregistered.includes(cachedVolMain2));
      assert.ok(mock.unregistered.includes(stalePd));

      // Published external accessories for main and zone2 with IP-free systemId UUIDs.
      assert.equal(mock.external.length, 2);
      assert.deepEqual(
        mock.external.map((a) => a.UUID),
        [`uuid:${SAMPLE_DEVICE_INFO.system_id}`, `uuid:${SAMPLE_DEVICE_INFO.system_id}_zone2`],
      );
    } finally {
      platform.shutdown();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps legacy IP-based cached volume and Pure Direct accessories even after the receiver IP changes repeatedly', async () => {
    const server = http.createServer((req, res) => {
      const url = req.url ?? '';
      let payload: unknown = { response_code: 0 };
      if (url.includes('/system/getDeviceInfo')) {
        payload = SAMPLE_DEVICE_INFO;
      } else if (url.includes('/system/getFeatures')) {
        payload = SAMPLE_FEATURES;
      } else if (url.includes('/system/getNameText')) {
        payload = SAMPLE_NAME_TEXT;
      } else if (url.includes('/main/getStatus')) {
        payload = makeStatus();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Server failed to bind');
    }

    const oldIp = '10.0.0.13';
    const newIp = `127.0.0.1:${address.port}`;
    const mock = createMockApi(tempDir);
    const config: PlatformConfig = {
      platform: 'yamaha-avr-2',
      name: 'Yamaha AVR',
      ip: newIp,
      volumeAccessoryEnabled: true,
      enablePureDirectSwitch: true,
      enableUdpEvents: false,
    };

    const platform = new YamahaAVRPlatform(createMockLogger(), config, mock.api);

    // Seed legacy cached accessories created under oldIp before DHCP changed the IP to newIp.
    const legacyVol = new MockPlatformAccessory('AVR Vol. main', `uuid:${SAMPLE_DEVICE_INFO.system_id}_${oldIp}_volume`);
    legacyVol.context = {
      device: {
        displayName: 'Yamaha AVR',
        modelName: SAMPLE_DEVICE_INFO.model_name,
        systemId: SAMPLE_DEVICE_INFO.system_id,
        serialNumber: SAMPLE_DEVICE_INFO.serial_number,
        firmwareVersion: SAMPLE_DEVICE_INFO.system_version,
        ip: oldIp,
        baseApiUrl: `http://${oldIp}/YamahaExtendedControl/v1`,
      },
    };
    const legacyPd = new MockPlatformAccessory(
      'AVR Pure Direct',
      `uuid:${SAMPLE_DEVICE_INFO.system_id}_${oldIp}_pureDirect`,
    );
    legacyPd.context = { device: { ...legacyVol.context.device } };

    platform.configureAccessory(legacyVol as unknown as PlatformAccessory);
    platform.configureAccessory(legacyPd as unknown as PlatformAccessory);

    try {
      await platform.discoverAVR();

      // Both legacy accessories are reused (updated, not re-registered or unregistered).
      assert.equal(mock.registered.length, 0);
      assert.equal(mock.unregistered.length, 0);
      assert.deepEqual(
        mock.updated.map((a) => a.UUID).sort(),
        [legacyPd.UUID, legacyVol.UUID].sort(),
      );
      // legacyIp is preserved so a subsequent IP change still finds the same cached accessories.
      assert.equal(legacyVol.context.device.ip, newIp);
      assert.equal(legacyVol.context.device.legacyIp, oldIp);
      assert.equal(legacyPd.context.device.ip, newIp);
      assert.equal(legacyPd.context.device.legacyIp, oldIp);

      // Simulate a second restart after another IP change using the updated context (now containing legacyIp).
      const mock2 = createMockApi(tempDir);
      const platform2 = new YamahaAVRPlatform(createMockLogger(), config, mock2.api);
      platform2.configureAccessory(legacyVol as unknown as PlatformAccessory);
      platform2.configureAccessory(legacyPd as unknown as PlatformAccessory);
      try {
        await platform2.discoverAVR();
        assert.equal(mock2.registered.length, 0);
        assert.equal(mock2.unregistered.length, 0);
        assert.equal(mock2.updated.length, 2);
      } finally {
        platform2.shutdown();
      }
    } finally {
      platform.shutdown();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
