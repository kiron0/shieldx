import { insideRoot } from './file-utils';
import * as fs from 'fs';
import * as path from 'path';

import { ExtensionSecurityReport } from '../types';

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

const cache = new Map<string, string>();
const MAX_ICON_BYTES = 512 * 1024;

function localFile(
  root: string,
  file: string,
  maxBytes: number,
): Buffer | undefined {
  if (
    !root ||
    !file ||
    path.isAbsolute(file) ||
    !insideRoot(root, path.resolve(root, file))
  )
    return;
  const base = fs.realpathSync(root);
  const target = fs.realpathSync(path.resolve(base, file));
  if (!insideRoot(base, target)) return;
  const fd = fs.openSync(
    target,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > maxBytes) return;
    const data = Buffer.alloc(stat.size);
    return fs.readSync(fd, data, 0, data.length, 0) === data.length
      ? data
      : undefined;
  } finally {
    fs.closeSync(fd);
  }
}

function readIconPathFromManifest(root: string): string | undefined {
  try {
    const manifest = localFile(root, 'package.json', 2 * 1024 * 1024);
    const icon = manifest && JSON.parse(manifest.toString('utf8'))?.icon;
    return typeof icon === 'string' ? icon : undefined;
  } catch {
    return;
  }
}

function readIconFile(
  installPath: string,
  iconPath: string,
): string | undefined {
  try {
    const key = JSON.stringify([installPath, iconPath]);
    const hit = cache.get(key);
    if (hit) return hit;
    const mime = MIME_BY_EXTENSION[path.extname(iconPath).toLowerCase()];
    if (!mime) return;
    const data = localFile(installPath, iconPath, MAX_ICON_BYTES);
    if (!data) return;
    const url = 'data:' + mime + ';base64,' + data.toString('base64');
    if (cache.size >= 64) cache.delete(cache.keys().next().value!);
    cache.set(key, url);
    return url;
  } catch {
    return;
  }
}

/**
 * Resolves the icon of an extension report.
 *
 * Reports that were persisted (scan cache, scan history) no longer carry the
 * base64 payload, but they keep the icon path. The file is read from disk on
 * demand and cached, so icons are shown everywhere without bloating the
 * stored state. Reports stored by an older version have no icon path at all,
 * so the manifest is used as a fallback.
 */
export function resolveIconDataUrl(
  report: Pick<
    ExtensionSecurityReport,
    'id' | 'iconDataUrl' | 'iconPath' | 'installPath'
  >,
): string | undefined {
  if (report.iconDataUrl) return report.iconDataUrl;
  if (!report.installPath) return undefined;

  const iconPath =
    report.iconPath ?? readIconPathFromManifest(report.installPath);
  if (!iconPath) return undefined;

  return readIconFile(report.installPath, iconPath);
}

/**
 * Returns a copy of the report with the icon payload filled in. Used before
 * generating an export so HTML and JSON reports contain the icons.
 */
export function withResolvedIcons<T extends ExtensionSecurityReport>(
  report: T,
): T {
  if (report.iconDataUrl) return report;
  const iconDataUrl = resolveIconDataUrl(report);
  if (!iconDataUrl) return report;
  return { ...report, iconDataUrl };
}

export function clearIconCache(): void {
  cache.clear();
}
