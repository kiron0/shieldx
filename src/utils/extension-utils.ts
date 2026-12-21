import { resolveIconDataUrl } from './icon-resolver';
import { ExtensionDependency } from '../types';

export interface InstalledExtension {
  id: string;
  name: string;
  publisher: string;
  version: string;
  displayName?: string;
  description?: string;
  marketplaceId?: string;
  category?: string;
  installPath: string;
  iconDataUrl?: string;
  /** Path of the icon inside the extension folder (relative). */
  iconPath?: string;
  packageJSON: any;
}

const WELL_KNOWN_CATEGORIES: Record<string, string[]> = {
  linter: [
    'eslint',
    'tslint',
    'stylelint',
    'lint',
    'prettier',
    'format',
    'checker',
    'analyzer',
  ],
  formatter: ['prettier', 'format', 'beautify', 'indent'],
  'language-support': [
    'language',
    'syntax',
    'grammar',
    'highlight',
    'snippets',
    'autocomplete',
    'intellisense',
  ],
  theme: [
    'theme',
    'icon',
    'color',
    'material',
    'dracula',
    'monokai',
    'one-dark',
    'night-owl',
  ],
  debugger: ['debug', 'debugger', 'launch', 'attach'],
  'source-control': [
    'git',
    'github',
    'gitlab',
    'bitbucket',
    'merge',
    'diff',
    'commit',
  ],
  testing: ['test', 'jest', 'mocha', 'spec', 'runner', 'coverage'],
  container: ['docker', 'kubernetes', 'container', 'pod'],
  cloud: ['aws', 'azure', 'gcp', 'cloud', 'terraform', 'serverless'],
  database: ['sql', 'mongo', 'redis', 'postgres', 'mysql', 'database', 'query'],
};

const WELL_KNOWN_PUBLISHERS = new Set([
  'vscode',
  'github',
  'microsoft',
  'redhat',
  'google',
  'amazon',
  'mongodb',
  'dbaeumer',
  'esbenp',
  'eamodio',
  'formulahendry',
  'ms-vscode',
  'ms-vsliveshare',
  'ms-python',
  'ms-toolsai',
  'ms-azuretools',
  'ms-kubernetes-tools',
]);
const CATEGORY_CACHE = new WeakMap<object, string>();

export function detectCategory(pkg: any): string {
  if (pkg && typeof pkg === 'object') {
    const cached = CATEGORY_CACHE.get(pkg);
    if (cached) return cached;
  }
  const keywordSource: unknown[] = Array.isArray(pkg?.keywords)
    ? pkg.keywords
    : [];
  const categorySource: unknown[] = Array.isArray(pkg?.categories)
    ? pkg.categories
    : [];
  const allWords = [
    ...keywordSource,
    ...categorySource,
    pkg?.displayName,
    pkg?.description,
    pkg?.name,
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase();

  for (const [category, patterns] of Object.entries(WELL_KNOWN_CATEGORIES)) {
    for (const pattern of patterns) {
      if (allWords.includes(pattern)) {
        if (pkg && typeof pkg === 'object') CATEGORY_CACHE.set(pkg, category);
        return category;
      }
    }
  }

  if (pkg && typeof pkg === 'object') CATEGORY_CACHE.set(pkg, 'other');
  return 'other';
}

export function getExtensionDependencies(pkg: any): ExtensionDependency[] {
  const deps = new Map<string, ExtensionDependency>();
  for (const field of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
    'devDependencies',
  ]) {
    const entries = pkg?.[field];
    if (!entries || typeof entries !== 'object' || Array.isArray(entries))
      continue;
    for (const [name, version] of Object.entries(entries)) {
      if (
        deps.has(name) ||
        typeof version !== 'string' ||
        name.length > 214 ||
        !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name)
      )
        continue;
      const safeVersion =
        version.length <= 128 && /^[\w.*~^<>=| +\-]+$/.test(version)
          ? version
          : '[non-registry]';
      deps.set(name, {
        name,
        version: safeVersion,
        isDev: field === 'devDependencies',
      });
    }
  }

  return [...deps.values()];
}

export function isWellKnownPublisher(publisher: string): boolean {
  return (
    typeof publisher === 'string' &&
    WELL_KNOWN_PUBLISHERS.has(publisher.toLowerCase())
  );
}

export function isWellKnownCategory(category: string): boolean {
  return category !== 'other';
}

/**
 * Reads an extension icon into a data URL. Results are cached per path so
 * repeated scans do not re-read and re-encode the same file.
 */
export function getExtensionIconDataUrl(
  extensionPath: string,
  pkg: any,
): string | undefined {
  const icon = pkg?.icon;
  if (typeof icon !== 'string' || !icon.trim()) return undefined;

  return resolveIconDataUrl({
    id: '',
    installPath: extensionPath,
    iconPath: icon,
  });
}

export function getExtensionIconPath(pkg: any): string | undefined {
  const icon = pkg?.icon;
  if (typeof icon !== 'string' || !icon.trim()) return undefined;
  return icon;
}

export function buildInstalledExtension(
  id: string,
  installPath: string,
  pkg: any,
): InstalledExtension {
  const [publisherFromId = '', nameFromId = ''] = id.split('.');
  const publisher =
    publisherFromId ||
    (typeof pkg?.publisher === 'string' ? pkg.publisher : '');
  const name = nameFromId || (typeof pkg?.name === 'string' ? pkg.name : id);
  return {
    id,
    name,
    publisher,
    version: typeof pkg?.version === 'string' ? pkg.version : 'unknown',
    displayName:
      typeof pkg?.displayName === 'string' ? pkg.displayName : undefined,
    description:
      typeof pkg?.description === 'string' ? pkg.description : undefined,
    marketplaceId: `${publisher}.${name}`,
    category: detectCategory(pkg),
    installPath,
    iconPath: getExtensionIconPath(pkg),
    packageJSON: pkg || {},
  };
}
