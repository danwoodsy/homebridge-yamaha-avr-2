import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

export interface StorageLogger {
  warn(message: string, ...parameters: unknown[]): void;
}

export class StorageService {
  constructor(
    public readonly baseDirectory: string,
    private readonly logger?: StorageLogger,
  ) {}

  private resolveItemPath(itemName: string): string {
    const safeName = path.basename(itemName);
    if (!safeName || safeName === '.' || safeName === '..') {
      throw new Error(`Invalid cache item name: "${itemName}"`);
    }
    return path.resolve(this.baseDirectory, safeName);
  }

  public initSync(): void {
    fs.mkdirSync(this.baseDirectory, { recursive: true });
  }

  public async init(): Promise<void> {
    await fsPromises.mkdir(this.baseDirectory, { recursive: true });
  }

  public getItemSync<T>(itemName: string): T | null {
    let filePath: string;
    try {
      filePath = this.resolveItemPath(itemName);
    } catch (err) {
      this.logger?.warn((err as Error).message);
      return null;
    }

    try {
      const content = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(content) as T;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return null;
      }
      this.logger?.warn(`Failed to read cached item "${itemName}": ${(err as Error).message}`);
      return null;
    }
  }

  public async getItem<T>(itemName: string): Promise<T | null> {
    let filePath: string;
    try {
      filePath = this.resolveItemPath(itemName);
    } catch (err) {
      this.logger?.warn((err as Error).message);
      return null;
    }

    try {
      const content = await fsPromises.readFile(filePath, 'utf8');
      return JSON.parse(content) as T;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return null;
      }
      this.logger?.warn(`Failed to read cached item "${itemName}": ${(err as Error).message}`);
      return null;
    }
  }

  public setItemSync(itemName: string, data: Record<string, unknown> | unknown[]): void {
    const filePath = this.resolveItemPath(itemName);
    fs.mkdirSync(this.baseDirectory, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data), 'utf8');
  }

  public async setItem(itemName: string, data: Record<string, unknown> | unknown[]): Promise<void> {
    const filePath = this.resolveItemPath(itemName);
    await fsPromises.mkdir(this.baseDirectory, { recursive: true });
    await fsPromises.writeFile(filePath, JSON.stringify(data), 'utf8');
  }

  public removeItemSync(itemName: string): void {
    let filePath: string;
    try {
      filePath = this.resolveItemPath(itemName);
    } catch (err) {
      this.logger?.warn((err as Error).message);
      return;
    }

    fs.rmSync(filePath, { force: true });
  }
}
