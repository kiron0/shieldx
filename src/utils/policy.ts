import { promises as fs, constants } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { ShieldXPolicy } from '../types';

export async function readPolicyFile(
  folder: string,
): Promise<ShieldXPolicy | null> {
  const file = path.join(folder, '.shieldx.json');
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 1024 * 1024)
    throw new Error('Expected .shieldx.json to be a regular file under 1 MiB.');
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const policy = JSON.parse(await handle.readFile('utf8'));
    if (
      !policy ||
      typeof policy !== 'object' ||
      Array.isArray(policy) ||
      [policy.allowedExtensions, policy.blockedExtensions].some(
        (ids) =>
          ids !== undefined &&
          (!Array.isArray(ids) ||
            ids.some((id) => typeof id !== 'string' || !id.trim())),
      ) ||
      (policy.maxRiskLevel !== undefined &&
        !['low', 'moderate', 'high', 'critical'].includes(policy.maxRiskLevel))
    )
      throw new Error();
    return policy;
  } catch {
    throw new Error(
      'Invalid .shieldx.json. Check the JSON, extension lists and maxRiskLevel.',
    );
  } finally {
    await handle.close();
  }
}

export async function writePolicyFile(
  folder: string,
  policy: ShieldXPolicy,
): Promise<void> {
  await readPolicyFile(folder);
  const temp = path.join(folder, '.shieldx-' + randomUUID() + '.tmp');
  await fs.writeFile(temp, JSON.stringify(policy, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  try {
    await fs.rename(temp, path.join(folder, '.shieldx.json'));
  } finally {
    await fs.unlink(temp).catch(() => undefined);
  }
}
