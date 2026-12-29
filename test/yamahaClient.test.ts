import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import { describe, it } from 'node:test';

import type { ZoneId, ZoneStatus } from '../src/types.js';
import { fromVolumePercent, toVolumePercent } from '../src/utils/volume.js';
import { YamahaClient, type YamahaClientLogger } from '../src/yamahaClient.js';

interface RecordedLog {
  level: 'info' | 'warn' | 'error' | 'debug';
  message: string;
}

function createLogger(): { logger: YamahaClientLogger; logs: RecordedLog[] } {
  const logs: RecordedLog[] = [];
  const logger: YamahaClientLogger = {
    info: (message) => logs.push({ level: 'info', message }),
    warn: (message) => logs.push({ level: 'warn', message }),
    error: (message) => logs.push({ level: 'error', message }),
    debug: (message) => logs.push({ level: 'debug', message }),
  };
  return { logger, logs };
}

function makeZoneStatus(overrides: Partial<ZoneStatus> = {}): ZoneStatus {
  return {
    response_code: 0,
    power: 'on',
    sleep: 0,
    volume: 80,
    mute: false,
    max_volume: 161,
    input: 'airplay',
    input_text: 'AirPlay',
    distribution_enable: false,
    sound_program: 'straight',
    surr_decoder_type: 'toggle',
    pure_direct: false,
    enhancer: false,
    tone_control: { mode: 'auto', bass: 0, treble: 0 },
    dialogue_level: 0,
    dialogue_lift: 0,
    subwoofer_volume: 0,
    link_control: 'standard',
    link_audio_delay: 'audio_sync',
    disable_flags: 0,
    contents_display: false,
    actual_volume: { mode: 'db', value: -40.5, unit: 'dB' },
    party_enable: false,
    extra_bass: false,
    adaptive_drc: false,
    dts_dialogue_control: 0,
    adaptive_dsp_level: false,
    ...overrides,
  };
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind mock HTTP server');
  }
  return {
    server,
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function sendJson(res: http.ServerResponse, payload: unknown, statusCode = 200): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

describe('volume helpers', () => {
  it('converts and clamps volume percentages safely', () => {
    assert.equal(toVolumePercent(undefined, 161), 0);
    assert.equal(toVolumePercent(50, undefined), 0);
    assert.equal(toVolumePercent(50, 0), 0);
    assert.equal(toVolumePercent(50, -10), 0);
    assert.equal(toVolumePercent(Number.NaN, 100), 0);
    assert.equal(toVolumePercent(80, 160), 50);
    assert.equal(toVolumePercent(250, 160), 100);
    assert.equal(toVolumePercent(-20, 160), 0);

    assert.equal(fromVolumePercent(50, 160), 80);
    assert.equal(fromVolumePercent(150, 160), 160);
    assert.equal(fromVolumePercent(-10, 160), 0);
    assert.equal(fromVolumePercent(50, 0), 0);
    assert.equal(fromVolumePercent(Number.NaN, 160), 0);
  });
});

describe('YamahaClient', () => {
  it('serializes concurrent requests (maxConcurrency === 1) and prioritizes high over low', async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    const order: string[] = [];

    const mock = await startMockServer((req, res) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      const url = req.url ?? '';
      order.push(url);
      setTimeout(() => {
        inFlight -= 1;
        sendJson(res, makeZoneStatus());
      }, 20);
    });

    const { logger } = createLogger();
    const client = new YamahaClient({
      host: '127.0.0.1',
      port: mock.port,
      logger,
      interRequestDelayMs: 0,
      enableUdpEvents: false,
    });

    try {
      const p1 = client.refreshZoneStatus('main', 'low');
      const p2 = client.refreshZoneStatus('zone2', 'low');
      const p3 = client.setPower('main', true);
      await Promise.all([p1, p2, p3]);

      assert.equal(maxConcurrent, 1);
      // First request starts immediately (main/getStatus), then high-priority setPower runs ahead of queued zone2/getStatus.
      assert.equal(order[0], '/YamahaExtendedControl/v1/main/getStatus');
      assert.equal(order[1], '/YamahaExtendedControl/v1/main/setPower?power=on');
      assert.equal(order[2], '/YamahaExtendedControl/v1/zone2/getStatus');
    } finally {
      client.shutdown();
      await mock.close();
    }
  });

  it('deduplicates concurrent refreshZoneStatus calls for the same zone', async () => {
    let hits = 0;
    const mock = await startMockServer((_req, res) => {
      hits += 1;
      setTimeout(() => sendJson(res, makeZoneStatus({ volume: 42 })), 20);
    });

    const { logger } = createLogger();
    const client = new YamahaClient({
      host: '127.0.0.1',
      port: mock.port,
      logger,
      interRequestDelayMs: 0,
      enableUdpEvents: false,
    });

    try {
      const results = await Promise.all([
        client.refreshZoneStatus('main'),
        client.refreshZoneStatus('main'),
        client.refreshZoneStatus('main'),
      ]);

      assert.equal(hits, 1);
      assert.equal(results[0]?.volume, 42);
      assert.equal(results[1]?.volume, 42);
      assert.equal(results[2]?.volume, 42);
    } finally {
      client.shutdown();
      await mock.close();
    }
  });

  it('retries once on transient ECONNRESET and recovers cleanly', async () => {
    let attempt = 0;
    const mock = await startMockServer((_req, res) => {
      attempt += 1;
      if (attempt === 1) {
        reqSocketDestroy(res);
        return;
      }
      sendJson(res, makeZoneStatus({ input: 'hdmi1' }));
    });

    const { logger } = createLogger();
    const client = new YamahaClient({
      host: '127.0.0.1',
      port: mock.port,
      logger,
      interRequestDelayMs: 0,
      retryDelayMs: 10,
      enableUdpEvents: false,
    });

    try {
      const status = await client.refreshZoneStatus('main');
      assert.equal(attempt, 2);
      assert.equal(status?.input, 'hdmi1');
    } finally {
      client.shutdown();
      await mock.close();
    }
  });

  it('logs disconnect once during persistent drops, backs off, and logs restore when server recovers', async () => {
    let online = false;
    const mock = await startMockServer((_req, res) => {
      if (!online) {
        reqSocketDestroy(res);
        return;
      }
      sendJson(res, makeZoneStatus({ power: 'on' }));
    });

    const { logger, logs } = createLogger();
    const client = new YamahaClient({
      host: '127.0.0.1',
      port: mock.port,
      logger,
      pollingIntervalMs: 30,
      interRequestDelayMs: 0,
      retryDelayMs: 5,
      enableUdpEvents: false,
    });

    try {
      client.registerZone('main');
      assert.equal(await client.refreshZoneStatus('main'), null);
      assert.equal(await client.refreshZoneStatus('main'), null);
      assert.equal(logs.filter((l) => l.level === 'error').length, 1);

      online = true;
      const recovered = await client.refreshZoneStatus('main');
      assert.equal(recovered?.power, 'on');
      assert.equal(
        logs.filter((l) => l.level === 'info' && l.message.includes('restored')).length,
        1,
      );
    } finally {
      client.shutdown();
      await mock.close();
    }
  });

  it('times out hung requests without wedging subsequent requests', async () => {
    let callCount = 0;
    const mock = await startMockServer((_req, res) => {
      callCount += 1;
      if (callCount === 1) {
        // Intentionally never respond.
        return;
      }
      sendJson(res, makeZoneStatus({ volume: 77 }));
    });

    const { logger } = createLogger();
    const client = new YamahaClient({
      host: '127.0.0.1',
      port: mock.port,
      logger,
      requestTimeoutMs: 80,
      interRequestDelayMs: 0,
      retryDelayMs: 0,
      enableUdpEvents: false,
    });

    try {
      const start = Date.now();
      const first = await client.refreshZoneStatus('main');
      const elapsed = Date.now() - start;
      assert.equal(first, null);
      assert.ok(elapsed < 1000, `Expected timeout quickly, took ${elapsed}ms`);

      const second = await client.refreshZoneStatus('main');
      assert.equal(second?.volume, 77);
    } finally {
      client.shutdown();
      await mock.close();
    }
  });

  it('handles YXC Guarded (code 5) in standby with and without powerOnOnVolumeChange', async () => {
    let powerState: 'on' | 'standby' = 'standby';
    const requests: string[] = [];

    const mock = await startMockServer((req, res) => {
      const url = req.url ?? '';
      requests.push(url);
      if (url.includes('/getStatus')) {
        sendJson(res, makeZoneStatus({ power: powerState, mute: false, volume: 60 }));
        return;
      }
      if (url.includes('/setPower?power=on')) {
        powerState = 'on';
        sendJson(res, { response_code: 0 });
        return;
      }
      if (url.includes('/setMute') || url.includes('/setVolume')) {
        sendJson(res, { response_code: powerState === 'standby' ? 5 : 0 });
        return;
      }
      sendJson(res, { response_code: 0 });
    });

    const { logger } = createLogger();
    const clientNoAutoPower = new YamahaClient({
      host: '127.0.0.1',
      port: mock.port,
      logger,
      interRequestDelayMs: 0,
      enableUdpEvents: false,
      powerOnOnVolumeChange: false,
    });

    const clientAutoPower = new YamahaClient({
      host: '127.0.0.1',
      port: mock.port,
      logger,
      interRequestDelayMs: 0,
      enableUdpEvents: false,
      powerOnOnVolumeChange: true,
    });

    try {
      await clientNoAutoPower.refreshZoneStatus('main');
      const reemitted: ZoneStatus[] = [];
      clientNoAutoPower.on('zoneStatus', (_z: ZoneId, s: ZoneStatus) => reemitted.push(s));

      const appliedMute = await clientNoAutoPower.setMute('main', true);
      assert.equal(appliedMute, false);
      assert.equal(reemitted.length, 1);
      assert.equal(powerState, 'standby');

      await clientAutoPower.refreshZoneStatus('main');
      const appliedWithPower = await clientAutoPower.setMute('main', true);
      assert.equal(appliedWithPower, true);
      assert.equal(powerState, 'on');
      assert.ok(requests.some((r) => r.includes('/setPower?power=on')));
    } finally {
      clientNoAutoPower.shutdown();
      clientAutoPower.shutdown();
      await mock.close();
    }
  });

  it('sends relative ?volume=up&step=5 in stepVolume and falls back to absolute volume on code 4', async () => {
    const requests: string[] = [];
    let rejectRelative = false;

    const mock = await startMockServer((req, res) => {
      const url = req.url ?? '';
      requests.push(url);
      if (url.includes('/getStatus')) {
        sendJson(res, makeZoneStatus({ volume: 80, max_volume: 100 }));
        return;
      }
      if ((url.includes('volume=up') || url.includes('volume=down')) && rejectRelative) {
        sendJson(res, { response_code: 4 });
        return;
      }
      sendJson(res, { response_code: 0 });
    });

    const { logger } = createLogger();
    const client = new YamahaClient({
      host: '127.0.0.1',
      port: mock.port,
      logger,
      interRequestDelayMs: 0,
      enableUdpEvents: false,
    });

    try {
      await client.refreshZoneStatus('main');
      await client.stepVolume('main', 'up', 5);
      assert.ok(requests.includes('/YamahaExtendedControl/v1/main/setVolume?volume=up&step=5'));
      assert.equal(requests.some((r) => r.includes('power=')), false);
      assert.equal(client.getCachedZoneStatus('main')?.volume, 85);

      rejectRelative = true;
      await client.stepVolume('main', 'down', 10);
      assert.ok(requests.includes('/YamahaExtendedControl/v1/main/setVolume?volume=down&step=10'));
      assert.ok(requests.includes('/YamahaExtendedControl/v1/main/setVolume?volume=75'));
      assert.equal(client.getCachedZoneStatus('main')?.volume, 75);
    } finally {
      client.shutdown();
      await mock.close();
    }
  });

  it('sends X-AppName/X-AppPort headers and updates cache immediately on UDP push events', async () => {
    let seenAppName: string | undefined;
    let seenAppPort: string | undefined;

    const mock = await startMockServer((req, res) => {
      seenAppName = req.headers['x-appname'] as string | undefined;
      seenAppPort = req.headers['x-appport'] as string | undefined;
      sendJson(res, makeZoneStatus({ power: 'standby', volume: 20, input: 'cd' }));
    });

    const { logger } = createLogger();
    const client = new YamahaClient({
      host: '127.0.0.1',
      port: mock.port,
      logger,
      interRequestDelayMs: 0,
      enableUdpEvents: true,
    });

    const sender = dgram.createSocket('udp4');

    try {
      await client.startUdpListener();
      const udpPort = client.getUdpPort();
      assert.ok(udpPort && udpPort > 0);

      client.registerZone('main');
      await client.refreshZoneStatus('main');

      assert.equal(seenAppName, 'MusicCast/1.0');
      assert.equal(seenAppPort, String(udpPort));

      const eventPromise = new Promise<ZoneStatus>((resolve) => {
        client.on('zoneStatus', (zone: ZoneId, status: ZoneStatus) => {
          if (zone === 'main' && status.input === 'hdmi2') {
            resolve(status);
          }
        });
      });

      // Malformed JSON should be ignored safely without throwing.
      await new Promise<void>((resolve, reject) => {
        sender.send(Buffer.from('{bad-json'), udpPort, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
      });

      const payload = JSON.stringify({
        main: { power: 'on', input: 'hdmi2', volume: 55, mute: true },
      });
      await new Promise<void>((resolve, reject) => {
        sender.send(Buffer.from(payload), udpPort, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
      });

      const updated = await eventPromise;
      assert.equal(updated.power, 'on');
      assert.equal(updated.input, 'hdmi2');
      assert.equal(updated.volume, 55);
      assert.equal(updated.mute, true);
      assert.equal(client.getCachedZoneStatus('main')?.volume, 55);
    } finally {
      sender.close();
      client.shutdown();
      await mock.close();
    }
  });
});

function reqSocketDestroy(res: http.ServerResponse): void {
  res.socket?.destroy();
}
