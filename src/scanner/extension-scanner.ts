import * as vscode from 'vscode';
import { SecuritySummary } from '../types';
import { InstalledExtension } from '../utils/extension-utils';
import { EXT_CONFIG } from '../config';
import {
  DEFAULT_SCAN_CONCURRENCY,
  scanExtensionCore,
  scanExtensionsCore,
  type ScanCoreOptions,
} from './scan-core';

export type { ScanCoreOptions };

export type ScanOptions = Pick<
  ScanCoreOptions,
  | 'osvEnabled'
  | 'includeNodeModules'
  | 'patterns'
  | 'excludePatterns'
  | 'useBuiltInPatterns'
>;

/**
 * Editor aware entry point. Reads the editor configuration once and delegates
 * to the editor agnostic scan core.
 */
export async function scanExtension(
  ext: InstalledExtension,
  token?: vscode.CancellationToken,
  options: ScanOptions = {},
): Promise<import('../types').ExtensionSecurityReport> {
  const config = vscode.workspace.getConfiguration(
    EXT_CONFIG.name.toLowerCase(),
  );

  return scanExtensionCore(ext, {
    token,
    ...options,
    githubEnabled: config.get<boolean>('enableGithubLookup', false) === true,
    osvEnabled:
      options.osvEnabled ??
      config.get<boolean>('enableOsvScan', false) === true,
    includeNodeModules:
      options.includeNodeModules ??
      config.get<boolean>('scanNodeModules', false),
    vscodeVersion: vscode.version,
  });
}

export async function scanAllExtensions(
  extensions: InstalledExtension[],
  onProgress?: (current: number, total: number, name: string) => void,
  token?: vscode.CancellationToken,
  options: ScanOptions = {},
): Promise<SecuritySummary> {
  const config = vscode.workspace.getConfiguration(
    EXT_CONFIG.name.toLowerCase(),
  );

  return scanExtensionsCore(extensions, {
    onProgress,
    token,
    concurrency: DEFAULT_SCAN_CONCURRENCY,
    ...options,
    githubEnabled: config.get<boolean>('enableGithubLookup', false) === true,
    osvEnabled:
      options.osvEnabled ??
      config.get<boolean>('enableOsvScan', false) === true,
    includeNodeModules:
      options.includeNodeModules ??
      config.get<boolean>('scanNodeModules', false),
    vscodeVersion: vscode.version,
  });
}
