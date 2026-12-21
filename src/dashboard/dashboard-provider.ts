import { commands, workspace } from 'vscode';
import type {
  WebviewViewProvider,
  ExtensionContext,
  WebviewView,
  WebviewViewResolveContext,
  CancellationToken,
  Disposable,
} from 'vscode';
import {
  ExtensionSecurityReport,
  ScanHistoryEntry,
  SecuritySummary,
} from '../types';
import { generateDashboardHtml } from './webview-html';
import { getShortScanId } from '../utils/scan-id';
import { resolveIconDataUrl } from '../utils/icon-resolver';
import { readScanState, writeScanState } from '../utils/scan-state';
import { stripIcons } from '../utils/summary-utils';
import { EXT_CONFIG } from '../config';

const formats = new Set(['markdown', 'json', 'csv', 'sarif', 'html', 'pdf']);

export function validSetting(key: unknown, value: unknown): boolean {
  switch (key) {
    case 'autoScanOnStartup':
    case 'scanNodeModules':
    case 'warnOnHighRisk':
    case 'enableOsvScan':
    case 'enableGithubLookup':
      return typeof value === 'boolean';
    case 'minimumWarningLevel':
      return (
        typeof value === 'string' &&
        ['moderate', 'high', 'critical'].includes(value)
      );
    case 'reportFormat':
      return typeof value === 'string' && formats.has(value);
    case 'maxHistoryItems':
      return (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= 5 &&
        value <= 100
      );
    default:
      return false;
  }
}

function historyLimit(): number {
  const limit = workspace
    .getConfiguration('shieldx')
    .get<number>('maxHistoryItems', 10);
  return validSetting('maxHistoryItems', limit) ? limit : 10;
}

const HISTORY_KEY = `${EXT_CONFIG.name.toLowerCase()}.scanHistory`;

function dashboardData(summary: SecuritySummary) {
  return {
    ...summary,
    reports: summary.reports.map(
      ({
        installPath,
        iconPath,
        iconDataUrl,
        extensionDependencies,
        description,
        ...report
      }) => report,
    ),
  };
}

function dashboardHistory(history: ScanHistoryEntry[]) {
  return history.map((entry) => ({
    ...entry,
    summary: entry.summary ? dashboardData(entry.summary) : undefined,
  }));
}

export class DashboardProvider implements WebviewViewProvider {
  public static readonly viewType = `${EXT_CONFIG.name.toLowerCase()}.dashboard`;

  private _view?: WebviewView;
  private _lastSummary?: SecuritySummary;
  private _messageDisposable?: Disposable;

  constructor(
    private readonly _context: ExtensionContext,
    private readonly _clearPersistedScanState?: () => Thenable<void> | void,
    private readonly _onCacheStateChanged?: (
      summary: SecuritySummary | undefined,
    ) => void,
  ) {}

  resolveWebviewView(
    webviewView: WebviewView,
    _context: WebviewViewResolveContext,
    _token: CancellationToken,
  ): void {
    this._view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [],
    };

    this._messageDisposable?.dispose();
    this._messageDisposable = webviewView.webview.onDidReceiveMessage(
      (message) => {
        if (!message || typeof message.type !== 'string') return;
        switch (message.type) {
          case 'ready': {
            this.syncAllWebviewState();
            break;
          }
          case 'scan':
            commands.executeCommand(
              `${EXT_CONFIG.name.toLowerCase()}.scanExtensions`,
            );
            break;
          case 'cancelScan':
            commands.executeCommand(
              `${EXT_CONFIG.name.toLowerCase()}.cancelScan`,
            );
            break;
          case 'export':
            commands.executeCommand(
              `${EXT_CONFIG.name.toLowerCase()}.pickHistoryExport`,
            );
            break;
          case 'navigate': {
            const extId = message.extensionId;
            if (typeof extId === 'string' && this.findReport(extId)) {
              commands.executeCommand('extension.open', extId);
            }
            break;
          }
          case 'requestIcon': {
            const extId = message.extensionId;
            if (typeof extId === 'string' && this.findReport(extId)) {
              this.sendIcon(extId);
            }
            break;
          }
          case 'requestIcons': {
            const ids = Array.isArray(message.extensionIds)
              ? message.extensionIds.filter(
                  (id: unknown): id is string => typeof id === 'string',
                )
              : [];
            this.sendIcons(ids);
            break;
          }
          case 'requestClearHistory':
            void this.executeClearHistory();
            break;
          case 'forceClearHistory':
            void this.executeClearHistory();
            break;
          case 'requestClearHistoryEntry':
            if (message.id) {
              this.executeClearHistoryEntry(message.id);
            }
            break;
          case 'forceClearHistoryEntry':
            if (message.id) {
              this.executeClearHistoryEntry(message.id);
            }
            break;
          case 'directExport':
            if (
              formats.has(message.format) &&
              typeof message.historyId === 'string'
            ) {
              void commands.executeCommand(
                `${EXT_CONFIG.name.toLowerCase()}.exportSpecificReport`,
                message.historyId,
                message.format,
              );
            }
            break;
          case 'requestSettings':
            this.sendSettings();
            break;
          case 'updateSetting':
            if (validSetting(message.key, message.value)) {
              void workspace
                .getConfiguration(EXT_CONFIG.name.toLowerCase())
                .update(message.key, message.value, true)
                .then(
                  () => {
                    if (message.key === 'maxHistoryItems')
                      this.setHistory(this.getHistory());
                    this.sendSettings();
                  },
                  () => this.sendSettings(),
                );
            }
            break;
          case 'error':
            console.error('ShieldX dashboard error');
            break;
        }
      },
    );

    webviewView.webview.html = generateDashboardHtml(
      webviewView.webview.cspSource,
    );
  }

  dispose(): void {
    this._messageDisposable?.dispose();
    this._messageDisposable = undefined;
  }

  /**
   * Sends the icon of an extension to the webview. Persisted reports keep the
   * icon path instead of the base64 payload, so the file is read on demand.
   */
  private sendIcon(extensionId: string): void {
    const report = this.findReport(extensionId);
    if (!report) return;
    const dataUrl = resolveIconDataUrl(report);
    if (!dataUrl) return;
    void this._view?.webview.postMessage({
      type: 'icon',
      extensionId,
      dataUrl,
    });
  }

  /**
   * Sends the icons of several extensions in one message.
   */
  private sendIcons(extensionIds: string[]): void {
    if (extensionIds.length === 0) return;
    const icons: Record<string, string> = Object.create(null);
    const reports = new Map<string, ExtensionSecurityReport>();
    const requested = new Set(extensionIds);
    for (const summary of [
      this._lastSummary,
      ...this.getHistory().map((entry) => entry.summary),
    ]) {
      for (const report of summary?.reports ?? []) {
        if (requested.has(report.id) && !reports.has(report.id))
          reports.set(report.id, report);
      }
      if (reports.size === requested.size) break;
    }
    for (const [extensionId, report] of reports) {
      if (!report) continue;
      const dataUrl = resolveIconDataUrl(report);
      if (dataUrl) icons[extensionId] = dataUrl;
    }
    if (Object.keys(icons).length === 0) return;
    void this._view?.webview.postMessage({ type: 'icons', icons });
  }

  private findReport(extensionId: string): ExtensionSecurityReport | undefined {
    const fromSummary = this._lastSummary?.reports.find(
      (report) => report.id === extensionId,
    );
    if (fromSummary) return fromSummary;

    for (const entry of this.getHistory()) {
      const found = entry.summary?.reports?.find(
        (report) => report.id === extensionId,
      );
      if (found) return found;
    }
    return undefined;
  }

  private syncAllWebviewState(): void {
    if (!this._view) return;
    const history = this.getHistory();
    this._view.webview.postMessage({
      type: 'history',
      history: dashboardHistory(history),
    });

    this.sendSettings();

    const cached = this._lastSummary || readScanState(this._context);
    if (cached) {
      // Remember the restored summary so icon lookups can find the report.
      this._lastSummary = cached;
      this._view.webview.postMessage({
        type: 'scanResult',
        data: dashboardData(cached),
      });
    } else if (history.length > 0 && history[0].summary) {
      this.syncCurrentScanStateFromHistory(history);
    } else {
      this.clearCurrentScanState();
    }
  }

  updateResult(summary: SecuritySummary): void {
    this._lastSummary = summary;
    if (this._view) {
      this._view.webview.postMessage({
        type: 'scanResult',
        data: dashboardData(summary),
      });
    }
  }

  sendProgress(percent: number, text: string): void {
    if (this._view) {
      this._view.webview.postMessage({
        type: 'scanProgress',
        percent,
        text,
      });
    }
  }

  sendScanStart(): void {
    if (this._view) {
      this._view.webview.postMessage({ type: 'scanStart' });
    }
  }

  sendScanEnd(): void {
    if (this._view) {
      this._view.webview.postMessage({ type: 'scanEnd' });
    }
  }

  sendScanCancelled(): void {
    if (this._view) {
      this._view.webview.postMessage({ type: 'scanCancelled' });
    }
  }

  private sendSettings(): void {
    if (!this._view) return;
    const config = workspace.getConfiguration(EXT_CONFIG.name.toLowerCase());
    this._view.webview.postMessage({
      type: 'settingsData',
      settings: {
        autoScanOnStartup: config.get<boolean>('autoScanOnStartup', false),
        warnOnHighRisk: config.get<boolean>('warnOnHighRisk', true),
        minimumWarningLevel: config.get<string>('minimumWarningLevel', 'high'),
        scanNodeModules: config.get<boolean>('scanNodeModules', false),
        reportFormat: config.get<string>('reportFormat', 'markdown'),
        enableOsvScan: config.get<boolean>('enableOsvScan', false),
        enableGithubLookup: config.get<boolean>('enableGithubLookup', false),
        maxHistoryItems: historyLimit(),
      },
    });
  }

  addHistoryEntry(summary: SecuritySummary): void {
    const history = this.getHistory().map((entry) => ({ ...entry }));

    for (const entry of history) {
      if (entry.id && !entry.id.startsWith('ShieldX-')) {
        entry.id = getShortScanId(entry.id);
      }
    }

    const scannedAt = summary.scannedAt || new Date().toISOString();
    const baseId = getShortScanId(scannedAt);
    let newId = baseId;
    let suffix = 1;
    while (history.some((entry) => entry.id === newId))
      newId = baseId + '-' + ++suffix;
    history.unshift({
      id: newId,
      time: scannedAt,
      total: summary.totalExtensions,
      high: summary.highRisk,
      critical: summary.criticalRisk,
      moderate: summary.moderateRisk,
      low: summary.lowRisk,
      // Icons are base64 blobs; persisting them multiplies storage by the
      // number of retained scans.
      summary: stripIcons(summary),
    });

    const maxHistoryItems = historyLimit();
    this.setHistory(history.slice(0, maxHistoryItems));
  }

  private getHistory(): ScanHistoryEntry[] {
    return this._context.globalState.get<ScanHistoryEntry[]>(HISTORY_KEY, []);
  }

  private setHistory(history: ScanHistoryEntry[]): void {
    const sanitized = this.sanitizeHistory(history);
    void this._context.globalState.update(HISTORY_KEY, sanitized);
    if (this._view) {
      this._view.webview.postMessage({
        type: 'history',
        history: dashboardHistory(sanitized),
      });
    }
  }

  private sanitizeHistory(history: unknown): ScanHistoryEntry[] {
    if (!Array.isArray(history)) return [];

    const maxHistoryItems = historyLimit();

    return history
      .filter(
        (entry): entry is ScanHistoryEntry =>
          !!entry &&
          typeof entry === 'object' &&
          !!(entry as ScanHistoryEntry).time,
      )
      .slice(0, maxHistoryItems);
  }

  private syncCurrentScanStateFromHistory(history: ScanHistoryEntry[]): void {
    const nextSummary = history[0]?.summary;
    if (!nextSummary) {
      this.clearCurrentScanState();
      return;
    }
    this._lastSummary = nextSummary;
    void writeScanState(this._context, nextSummary);
    this._onCacheStateChanged?.(nextSummary);
    if (this._view) {
      this._view.webview.postMessage({
        type: 'scanResult',
        data: dashboardData(nextSummary),
      });
    }
  }

  private clearCurrentScanState(): void {
    this._lastSummary = undefined;
    void writeScanState(this._context, undefined);
    this._onCacheStateChanged?.(undefined);
    if (this._view) {
      this._view.webview.postMessage({ type: 'scanCleared' });
    }
  }

  private async executeClearHistory(): Promise<void> {
    if (this._clearPersistedScanState) {
      await this._clearPersistedScanState();
    }
    this.clearCurrentScanState();
    this.setHistory([]);
  }

  private executeClearHistoryEntry(id: string): void {
    const existing = this.getHistory();
    const index = existing.findIndex(
      (entry) => (entry.id || entry.time) === id,
    );
    if (index < 0) return;
    const history = existing.filter((_, i) => i !== index);
    this.setHistory(history);
    if (index === 0) this.syncCurrentScanStateFromHistory(history);
    if (this._view) {
      this._view.webview.postMessage({ type: 'historyEntryCleared', id });
    }
  }
}
