# homebridge-yamaha-avr-2

A modernized **Homebridge v2+** plugin for Yamaha AV Receivers (MusicCast / Yamaha Extended Control API), forked from [`ACDR/homebridge-yamaha-avr`](https://github.com/ACDR/homebridge-yamaha-avr) with upstream attribution under Apache-2.0.

## Why This Fork Exists

The original `homebridge-yamaha-avr` plugin has not been updated in years and suffers from daily crashes, `ECONNRESET` storms, and slow characteristic warnings on Homebridge v2+ / Node.js 22+:

- **No more daily child-bridge crashes**: All HTTP/UDP/timer paths catch errors cleanly and recover automatically with exponential backoff instead of leaking unhandled promise rejections.
- **Zero `ECONNRESET` request storms**: Replaces per-accessory overlapping `setInterval` timers with a single serialized priority queue (`concurrency = 1`), explicit request timeouts, `Connection: close`, and one automatic retry on transient socket resets.
- **No more `JtMGR` slow-handler warnings**: All HAP `onGet` handlers read instantaneously from an in-memory state cache, kept fresh via optional **Yamaha YXC UDP push events** (`X-AppName` / `X-AppPort`) and a gentle non-overlapping background poller.
- **Proper Homebridge v2+ lifecycle**: Uses `DynamicPlatformPlugin`, reuses cached accessories, cleans up duplicate/stale cached entries (such as duplicate `AVR Vol. main`), links `TelevisionSpeaker` to `Television`, exposes `Mute` and `Volume`, fixes the `setVolume?power=` typo, and removes all runtime dependencies (`node-fetch`, `fs-extra`).

## Requirements

- Node.js `>=22.0.0` (compatible with Node 22, 24, and 26)
- Homebridge `^1.8.0 || ^2.0.0`

## Installation (Local / Development)

```sh
npm install
npm run build
npm link
```

Or pack a tarball to install on another Homebridge host:

```sh
npm run build
npm pack
```

## Configuration

Platform alias: **`yamaha-avr-2`** (can run cleanly alongside the legacy `yamaha-avr` plugin during migration).

```json
{
  "platforms": [
    {
      "platform": "yamaha-avr-2",
      "name": "Yamaha AVR",
      "ip": "10.0.0.13",
      "enablePureDirectSwitch": false,
      "volumeAccessoryEnabled": true,
      "zone2Enabled": true,
      "zone3Enabled": false,
      "zone4Enabled": false,
      "pollingInterval": 10,
      "requestTimeout": 4000,
      "volumeStep": 5,
      "enableUdpEvents": true,
      "powerOnOnVolumeChange": false
    }
  ]
}
```

### Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `ip` | string | *(required)* | IP address or hostname of the Yamaha AVR. |
| `name` | string | `"Yamaha AVR"` | Display name prefix for the receiver accessories. |
| `cacheDirectory` | string | `~/.homebridge/.yamahaAVR2` | Directory used to persist custom input names and visibility states. |
| `enablePureDirectSwitch` | boolean | `false` | Expose a Switch accessory for Main Zone Pure Direct mode. |
| `volumeAccessoryEnabled` | boolean | `false` | Expose Fan accessories (`AVR Vol. <zone>`) for volume/mute control. |
| `zone2Enabled` | boolean | `false` | Enable Zone 2 if supported by the AVR. |
| `zone3Enabled` | boolean | `false` | Enable Zone 3 if supported by the AVR. |
| `zone4Enabled` | boolean | `false` | Enable Zone 4 if supported by the AVR. |
| `pollingInterval` | integer | `10` | Seconds between background polls (`3`–`300`). Stretches to at least `60`s while UDP push events are active. |
| `requestTimeout` | integer | `4000` | Per-request HTTP timeout in ms (`1000`–`15000`). |
| `volumeStep` | integer | `5` | Step size for remote control volume up/down presses (`1`–`20`). |
| `enableUdpEvents` | boolean | `true` | Subscribe to real-time MusicCast/YXC UDP push notifications. |
| `udpPort` | integer | *(auto)* | Optional fixed local UDP port (`1024`–`65535`) for push notifications. |
| `powerOnOnVolumeChange` | boolean | `false` | Automatically power on a standby zone and retry when a volume/mute command returns Guarded (`response_code: 5`). |

## Pairing External Receiver Accessories

The AVR zone accessories are published as external HomeKit accessories (`AUDIO_RECEIVER`). In the Apple Home app, tap **Add Accessory → More options...** (or **I Don't Have a Code or Cannot Scan**), pick each Yamaha AVR zone, and enter your Homebridge setup code.

## Scripts

```sh
npm run lint   # ESLint check (0 warnings allowed)
npm run build  # Compile TypeScript to dist/
npm test       # Compile and run Node test suite
```

## Attribution

Based on [`ACDR/homebridge-yamaha-avr`](https://github.com/ACDR/homebridge-yamaha-avr) by Aaron Rose (`ACDR`). See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
