import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { StorageService } from '../src/storageService.js';

describe('StorageService', () => {
  let tempDir: string;

  before(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yamaha-avr-storage-'));
  });

  after(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('writes, reads, and removes cached JSON items asynchronously and synchronously', async () => {
    const warnings: string[] = [];
    const storage = new StorageService(path.join(tempDir, 'main'), {
      warn: (msg) => warnings.push(msg),
    });

    await storage.init();
    await storage.setItem('hdmi1', { ConfiguredName: 'Apple TV', CurrentVisibilityState: 0 });
    assert.deepEqual(await storage.getItem('hdmi1'), { ConfiguredName: 'Apple TV', CurrentVisibilityState: 0 });
    assert.deepEqual(storage.getItemSync('hdmi1'), { ConfiguredName: 'Apple TV', CurrentVisibilityState: 0 });

    storage.setItemSync('hdmi2', { ConfiguredName: 'Console', CurrentVisibilityState: 1 });
    assert.deepEqual(storage.getItemSync('hdmi2'), { ConfiguredName: 'Console', CurrentVisibilityState: 1 });

    storage.removeItemSync('hdmi2');
    assert.equal(storage.getItemSync('hdmi2'), null);
    assert.equal(warnings.length, 0);
  });

  it('returns null for missing files without throwing or warning', async () => {
    const warnings: string[] = [];
    const storage = new StorageService(path.join(tempDir, 'missing-dir'), {
      warn: (msg) => warnings.push(msg),
    });

    assert.equal(await storage.getItem('nonexistent'), null);
    assert.equal(storage.getItemSync('nonexistent'), null);
    assert.equal(warnings.length, 0);
  });

  it('returns null and warns for corrupt JSON without throwing', async () => {
    const warnings: string[] = [];
    const dir = path.join(tempDir, 'corrupt');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'hdmi3'), '{not valid json', 'utf8');

    const storage = new StorageService(dir, {
      warn: (msg) => warnings.push(msg),
    });

    assert.equal(await storage.getItem('hdmi3'), null);
    assert.equal(storage.getItemSync('hdmi3'), null);
    assert.equal(warnings.length, 2);
  });

  it('sanitizes item names to prevent path traversal outside baseDirectory', async () => {
    const dir = path.join(tempDir, 'sandbox');
    const storage = new StorageService(dir);
    await storage.init();

    await storage.setItem('../escape.json', { ok: true });
    assert.deepEqual(await storage.getItem('escape.json'), { ok: true });

    const outsideExists = await fs
      .access(path.join(tempDir, 'escape.json'))
      .then(() => true)
      .catch(() => false);
    assert.equal(outsideExists, false);
  });
});
