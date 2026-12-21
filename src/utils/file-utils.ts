import * as fs from 'fs';
import * as path from 'path';
import { CancellationState, throwIfCancelled } from './cancellation';

export function insideRoot(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    !!relative &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  );
}

export async function resolveExtensionFile(
  root: string,
  file: string,
): Promise<string | undefined> {
  if (
    !root ||
    !file ||
    path.isAbsolute(file) ||
    !insideRoot(root, path.resolve(root, file))
  )
    return;
  try {
    const base = await fs.promises.realpath(root);
    const target = await fs.promises.realpath(path.resolve(base, file));
    if (insideRoot(base, target)) return target;
  } catch {
    return;
  }
}

export function readJsonFile<T>(filePath: string): T | null {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(content) as T;
  } catch {
    return null;
  }
}

export async function readJsonFileAsync<T>(
  filePath: string,
): Promise<T | null> {
  try {
    const content = await fs.promises.readFile(filePath, 'utf-8');
    return JSON.parse(content) as T;
  } catch {
    return null;
  }
}

export function writeJsonFile(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

export async function writeJsonFileAsync(
  filePath: string,
  data: unknown,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

export function fileExists(filePath: string): boolean {
  return fs.existsSync(filePath);
}

export async function fileExistsAsync(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export function isDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function readFileContent(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

export async function readFileContentAsync(
  filePath: string,
): Promise<string | null> {
  try {
    return await fs.promises.readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

export interface FindFilesOptions {
  includeNodeModules?: boolean;
  maxDepth?: number;
  token?: CancellationState;
  onSkipped?: () => void;
  maxEntries?: number;
}

export function findFiles(
  dir: string,
  extensions: string[],
  maxSizeBytes?: number,
  options: FindFilesOptions = {},
): string[] {
  const results: string[] = [];
  const extensionSet = new Set(extensions.map((ext) => ext.toLowerCase()));
  const maxDepth = options.maxDepth ?? 15;

  function walk(currentDir: string, depth: number = 0): void {
    if (depth > maxDepth) return;
    try {
      const entries = fs.readdirSync(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (entry.name === 'node_modules' && !options.includeNodeModules)
          continue;

        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath, depth + 1);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (extensionSet.has(ext)) {
            if (maxSizeBytes) {
              const stat = fs.statSync(fullPath);
              if (stat.size > maxSizeBytes) continue;
            }
            results.push(fullPath);
          }
        }
      }
    } catch {
      void 0;
    }
  }

  walk(dir);
  return results;
}

export async function findFilesAsync(
  dir: string,
  extensions: string[],
  maxSizeBytes?: number,
  options: FindFilesOptions = {},
): Promise<string[]> {
  const results: string[] = [];
  const extensionSet = new Set(extensions.map((ext) => ext.toLowerCase()));
  const maxDepth = options.maxDepth ?? 15;

  let remaining = options.maxEntries ?? Infinity;
  async function walk(currentDir: string, depth: number = 0): Promise<void> {
    throwIfCancelled(options.token);
    if (depth > maxDepth) return options.onSkipped?.();
    try {
      const entries = await fs.promises.readdir(currentDir, {
        withFileTypes: true,
      });
      for (const entry of entries) {
        throwIfCancelled(options.token);
        if (--remaining < 0) return options.onSkipped?.();
        if (
          entry.name === '.git' ||
          (entry.name === 'node_modules' && !options.includeNodeModules)
        )
          continue;
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (!extensionSet.has(ext)) continue;
          if (maxSizeBytes) {
            const stat = await fs.promises.lstat(fullPath).catch(() => null);
            if (!stat?.isFile() || stat.size > maxSizeBytes) {
              options.onSkipped?.();
              continue;
            }
          }
          results.push(fullPath);
        }
      }
    } catch {
      throwIfCancelled(options.token);
      options.onSkipped?.();
    }
  }

  await walk(dir);
  return results;
}

/**
 * Reads at most `maxBytes` from the start of a file. Used to inspect large
 * bundles without loading them fully into memory.
 */
export async function readFileHeadAsync(
  filePath: string,
  maxBytes: number,
): Promise<string | null> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const buffer = Buffer.alloc(Math.min(maxBytes, stat.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf-8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
