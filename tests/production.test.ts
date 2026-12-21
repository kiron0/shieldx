import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  buildInstalledExtension,
  isWellKnownPublisher,
  getExtensionIconDataUrl,
} from '../src/utils/extension-utils';
import { resolveIconDataUrl } from '../src/utils/icon-resolver';
import { resolveExtensionFile } from '../src/utils/file-utils';
import { readPolicyFile, writePolicyFile } from '../src/utils/policy';
import { sanitizeLegacyScan } from '../src/utils/summary-utils';
import { analyzePackage } from '../src/scanner/package-analyzer';
import { scanAllExtensions } from '../src/scanner/extension-scanner';
import { scanExtensionsCore } from '../src/scanner/scan-core';
import { queryOsvVulnerabilities } from '../src/scanner/osv-scanner';
import { postJson, fetchJson } from '../src/utils/http-client';
import {
  generateJsonReport,
  generateSarifReport,
  generateCsvReport,
  generateMarkdownReport,
  generateHtmlReport,
} from '../src/reports/markdown-report';
import { validSetting } from '../src/dashboard/dashboard-provider';
import {
  resolvePdfBrowser,
  buildPdfBrowserArgs,
} from '../src/reports/pdf-report';
vi.mock('vscode', () => ({
  version: '1.105.0',
  workspace: {
    getConfiguration: () => ({
      get: (_key: string, fallback: unknown) => fallback,
    }),
  },
}));
vi.mock('../src/utils/http-client', () => ({
  postJson: vi.fn(),
  fetchJson: vi.fn(),
}));
vi.mock('../src/utils/logger', () => ({ info: vi.fn(), warn: vi.fn() }));
let root: string;
let dir: string;
beforeEach(() => {
  vi.resetAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'shieldx-check-'));
  dir = path.join(root, 'package');
  fs.mkdirSync(dir);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function extension(pkg: Record<string, unknown> = {}) {
  return buildInstalledExtension('example.tool', dir, {
    version: '1.0.0',
    ...pkg,
  });
}

describe('local data boundaries', () => {
  it('does not follow absolute, parent or linked icon and entry paths', async () => {
    const outside = path.join(root, 'private.png');
    fs.writeFileSync(outside, 'private');
    fs.symlinkSync(outside, path.join(dir, 'linked.png'));
    for (const icon of [outside, '../private.png', 'linked.png']) {
      expect(getExtensionIconDataUrl(dir, { icon })).toBeUndefined();
      expect(resolveIconDataUrl(extension({ icon }))).toBeUndefined();
      expect(await resolveExtensionFile(dir, icon)).toBeUndefined();
    }
  });
  it('bounds icon reads and loads images lazily', () => {
    fs.writeFileSync(path.join(dir, 'icon.png'), Buffer.alloc(600 * 1024));
    const ext = extension({ icon: 'icon.png' });
    expect(ext.iconDataUrl).toBeUndefined();
    expect(resolveIconDataUrl(ext)).toBeUndefined();
  });
  it('preserves invalid policies and refuses symbolic links', async () => {
    const file = path.join(dir, '.shieldx.json');
    const invalid = '{"allowedExtensions": "example.tool"}';
    fs.writeFileSync(file, invalid);
    await expect(writePolicyFile(dir, {})).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(invalid);
    fs.renameSync(file, path.join(root, 'other'));
    fs.symlinkSync(path.join(root, 'other'), file);
    await expect(readPolicyFile(dir)).rejects.toThrow();
    await expect(writePolicyFile(dir, {})).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(invalid);
  });
  it('allows only dashboard preferences with valid types and values', () => {
    expect(validSetting('pdfBrowserPath', '/tmp/browser')).toBe(false);
    expect(validSetting('enableOsvScan', 'false')).toBe(false);
    expect(validSetting('maxHistoryItems', 1000)).toBe(false);
    expect(validSetting('minimumWarningLevel', 'moderate')).toBe(true);
  });
  it('requires absolute browser paths and isolated file permissions', () => {
    expect(
      resolvePdfBrowser('./browser', 'linux', (file) => file === './browser')
        .browserPath,
    ).toBeUndefined();
    expect(buildPdfBrowserArgs('/tmp/a#b.html', 'report.pdf')).not.toContain(
      '--allow-file-access-from-files',
    );
  });
  it('keeps raw commands, dependency URLs, source lines and installation paths out of shared reports', async () => {
    const secret = 'private-marker';
    fs.writeFileSync(path.join(dir, 'bundle.js'), 'line one\n' + secret);
    const ext = extension({
      scripts: { install: secret },
      dependencies: { tool: 'https://' + secret + '@example.invalid' },
    });
    const summary = await scanAllExtensions([ext], undefined, undefined, {
      patterns: [/marker/],
    });
    const report = summary.reports[0];
    expect(
      report.riskFactors.find((f) => f.id === 'custom-pattern')?.evidence,
    ).toEqual(['bundle.js:2']);
    expect(JSON.stringify(report)).not.toContain(secret);
    for (const output of [
      generateJsonReport(summary as never),
      JSON.stringify(generateSarifReport(summary)),
    ]) {
      expect(output).not.toContain(root);
      expect(output).not.toContain(secret);
    }
    report.riskFactors.find((f) => f.id === 'custom-pattern')!.evidence = [
      secret,
    ];
    expect(JSON.stringify(sanitizeLegacyScan(summary))).not.toContain(secret);
  });
  it('handles spreadsheet formulas, markdown syntax and HTML metacharacters', async () => {
    const summary = await scanExtensionsCore([extension()]);
    const r = summary.reports[0];
    r.name = '  =sample';
    r.publisher = 'foo\rbar';
    r.version = '<img src="example">\n[link](file)';
    expect(generateCsvReport(summary)).toContain("'  =sample");
    expect(generateCsvReport(summary)).toContain('"foo\rbar"');
    expect(generateMarkdownReport(summary)).not.toContain('[link](file)');
    expect(generateHtmlReport(summary)).not.toContain('<img src="example">');
  });
});

describe('scanner coverage', () => {
  it('distinguishes domain rules from endpoints alongside those rules', async () => {
    const file = path.join(dir, 'rules.ts');
    fs.copyFileSync(path.resolve('src/rules/suspicious-patterns.ts'), file);
    const scan = async () =>
      (await scanExtensionsCore([extension()])).reports[0].detectedCapabilities;
    expect(await scan()).toMatchObject({
      usesSuspiciousDomains: false,
      usesDynamicExecution: false,
      readsEnvironmentVariables: false,
    });
    fs.appendFileSync(
      file,
      '\nconst endpoint = "https://webhook.site/sample";',
    );
    expect((await scan()).usesSuspiciousDomains).toBe(true);
  });
  it.each(['requestbin.example', 'CanaryTokens.example'])(
    'recognizes a complete domain for %s',
    async (host) => {
      fs.writeFileSync(path.join(dir, 'index.js'), JSON.stringify(host));
      const { reports } = await scanExtensionsCore([extension()]);
      expect(reports[0].detectedCapabilities.usesSuspiciousDomains).toBe(true);
    },
  );
  it('preserves checks in bundled files that contain regex definitions', async () => {
    fs.mkdirSync(path.join(dir, '.bundle'));
    fs.writeFileSync(
      path.join(dir, '.bundle', 'main.mjs'),
      'const numeric = /\\d\\d\\d\\d\\d\\d/; import fs from "node:fs"; fetch ("url");',
    );
    const summary = await scanExtensionsCore([extension()]);
    expect(summary.reports[0].detectedCapabilities).toMatchObject({
      usesNetworkRequests: true,
      accessesWorkspaceFiles: true,
    });
  });
  it('marks a large bundle as partial and inspects its head', async () => {
    fs.writeFileSync(
      path.join(dir, 'main.js'),
      'process.env.NAME;' + ' '.repeat(1024 * 1024),
    );
    const {
      reports: [report],
    } = await scanExtensionsCore([extension()]);
    expect(report.detectedCapabilities.readsEnvironmentVariables).toBe(true);
    expect(report.riskFactors.map((f) => f.id)).toContain('partial-code-scan');
    expect(report.trustSignals.map((f) => f.id)).not.toContain('no-js-files');
    expect(report.recommendation).toContain('incomplete');
  });
  it('recognizes object-shaped trust declarations and tolerates malformed contributions', async () => {
    const result = await analyzePackage(
      extension({
        contributes: {
          commands: [null, { title: 4 }],
          configurationDefaults: { 'security.workspace.trust.enabled': false },
        },
        activationEvents: [null, 2],
        main: 42,
        capabilities: { untrustedWorkspaces: { supported: true } },
      }),
    );
    expect(result.riskFactors.map((f) => f.id)).toEqual(
      expect.arrayContaining([
        'runs-in-untrusted-workspaces',
        'overrides-security-settings',
      ]),
    );
  });
  it('matches publisher IDs exactly and does not accept manifest claims over editor IDs', () => {
    expect(isWellKnownPublisher('Microsoft')).toBe(true);
    expect(isWellKnownPublisher('microsoft-example')).toBe(false);
    expect(isWellKnownPublisher('ms-sample')).toBe(false);
    expect(extension({ publisher: 'Microsoft' }).publisher).toBe('example');
  });
  it.each([
    ['ua-parser-js', '0.7.29', '0.7.30'],
    ['ua-parser-js', '1.0.0', '1.0.1'],
    ['event-stream', '3.3.6', '3.3.4'],
    ['node-ipc', '10.1.2', '10.1.3'],
    ['colors', '1.4.2', '1.4.0'],
  ])('checks the affected %s release %s', async (name, bad, good) => {
    for (const version of [bad, good]) {
      const result = await analyzePackage(
        extension({ optionalDependencies: { [name]: version } }),
      );
      expect(
        result.riskFactors.some((f) => f.id === 'compromised-' + name),
      ).toBe(version === bad);
    }
  });
});

describe('network behavior', () => {
  const deps = [{ name: 'sample', version: '1.0.0' }];
  it('runs locally unless a lookup is enabled', async () => {
    await scanAllExtensions([
      buildInstalledExtension('ms-python.python', dir, {
        dependencies: { sample: '1.0.0' },
      }),
    ]);
    expect(fetchJson).not.toHaveBeenCalled();
    expect(postJson).not.toHaveBeenCalled();
  });
  it('matches advisories for spaced version declarations and deduplicates batch queries', async () => {
    vi.mocked(postJson).mockResolvedValue({
      results: [{ vulns: [{ id: 'test-id' }] }],
    });
    const ext = extension({
      dependencies: { sample: '>= 1.0.0' },
      devDependencies: { dev: '1.0.0' },
    });
    const { reports } = await scanExtensionsCore(
      [ext, { ...ext, id: 'example.other' }],
      { osvEnabled: true },
    );
    expect(postJson).toHaveBeenCalledOnce();
    expect(vi.mocked(postJson).mock.calls[0][1]).toEqual({
      queries: [
        { package: { name: 'sample', ecosystem: 'npm' }, version: '1.0.0' },
      ],
    });
    expect(
      reports.every((r) => r.riskFactors.some((f) => f.id === 'osv-test-id')),
    ).toBe(true);
  });
  it('reads the single-query vulns field when a batch is incomplete', async () => {
    vi.mocked(postJson)
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValueOnce({ vulns: [{ id: 'test-id' }] });
    expect(await queryOsvVulnerabilities(deps)).toMatchObject([
      { id: 'osv-test-id' },
    ]);
  });
  it('bounds offline retries and never caches connection failures as clean results', async () => {
    vi.mocked(postJson).mockResolvedValue(null);
    const factors = await queryOsvVulnerabilities(
      Array.from({ length: 80 }, (_, i) => ({
        name: 'sample' + i,
        version: '1.0.0',
      })),
    );
    expect(postJson).toHaveBeenCalledTimes(5);
    expect(factors).toHaveLength(80);
    vi.mocked(postJson).mockResolvedValue({
      results: [{ vulns: [{ id: 'test-id' }] }],
    });
    expect(
      await queryOsvVulnerabilities([{ name: 'sample0', version: '1.0.0' }]),
    ).toMatchObject([{ id: 'osv-test-id' }]);
  });
  it('propagates cancellation through the last network phase', async () => {
    const token = { isCancellationRequested: false };
    vi.mocked(postJson).mockImplementation(async () => {
      token.isCancellationRequested = true;
      return null;
    });
    await expect(
      scanExtensionsCore([extension({ dependencies: { sample: '1.0.0' } })], {
        osvEnabled: true,
        token,
      }),
    ).rejects.toThrow('Scan cancelled');
    expect(postJson).toHaveBeenCalledOnce();
  });
});
