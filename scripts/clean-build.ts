import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { syncPackageConfig } from './sync-package-config';

const root = process.cwd();
const outDir = join(root, 'out');

await syncPackageConfig(root);

if (existsSync(outDir)) {
  rmSync(outDir, { recursive: true, force: true });
}
