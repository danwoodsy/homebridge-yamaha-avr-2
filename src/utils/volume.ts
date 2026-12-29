export function toVolumePercent(volume: number | undefined, maxVolume: number | undefined): number {
  if (
    typeof volume !== 'number' ||
    typeof maxVolume !== 'number' ||
    !Number.isFinite(volume) ||
    !Number.isFinite(maxVolume) ||
    maxVolume <= 0
  ) {
    return 0;
  }

  const percent = Math.round((volume / maxVolume) * 100);
  return Math.max(0, Math.min(100, percent));
}

export function fromVolumePercent(percent: number, maxVolume: number): number {
  if (!Number.isFinite(maxVolume) || maxVolume <= 0 || !Number.isFinite(percent)) {
    return 0;
  }

  const clampedPercent = Math.max(0, Math.min(100, percent));
  const scaled = Math.round((clampedPercent * maxVolume) / 100);
  return Math.max(0, Math.min(Math.round(maxVolume), scaled));
}
