import type { CancellableToken } from '../utils/cancellation';
import { info } from '../utils/logger';
import { RiskFactor } from '../types';
import { throwIfCancelled } from '../utils/cancellation';
import { postJson } from '../utils/http-client';

interface OsvVulnerability {
  id: string;
  summary?: string;
  details?: string;
  severity?: Array<{ type: string; score: string }>;
}

interface OsvBatchResponse {
  results?: OsvQueryResponse[];
}

interface OsvQueryResponse {
  vulns?: OsvVulnerability[];
  next_page_token?: string;
}

const OSV_API_URL = 'https://api.osv.dev/v1';
const MAX_BATCH_SIZE = 100;

export async function queryOsvVulnerabilities(
  deps: Array<{ name: string; version: string }>,
  token?: CancellableToken,
): Promise<RiskFactor[]> {
  const allFactors: RiskFactor[] = [];
  if (!deps || deps.length === 0) return allFactors;

  const pending: Array<{
    name: string;
    version: string;
    resolved: string;
  }> = [];
  for (const dep of deps) {
    throwIfCancelled(token);
    if (
      typeof dep.name !== 'string' ||
      dep.name.length > 214 ||
      !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(dep.name)
    )
      continue;
    const resolved = normalizeVersion(dep.version);
    if (!resolved) continue;
    pending.push({ name: dep.name, version: dep.version, resolved });
  }

  if (pending.length === 0) {
    return allFactors;
  }

  for (let i = 0; i < pending.length; i += MAX_BATCH_SIZE) {
    throwIfCancelled(token);
    const batch = pending.slice(i, i + MAX_BATCH_SIZE);
    const batchFactors = await queryBatch(batch, token);
    if (batchFactors) {
      for (const { factors } of batchFactors) {
        allFactors.push(...factors);
      }
      continue;
    }

    for (let index = 0; index < batch.length; index += 4) {
      throwIfCancelled(token);
      const results = await Promise.all(
        batch.slice(index, index + 4).map((dep) => querySingleDep(dep, token)),
      );
      allFactors.push(...results.flat());
      if (
        results.every((items) =>
          items.some((item) => item.id === 'osv-incomplete'),
        )
      ) {
        allFactors.push(...pending.slice(i + index + 4).map(unavailable));
        return allFactors;
      }
    }
  }

  const count = allFactors.filter((f) => f.id !== 'osv-incomplete').length;
  if (count > 0) {
    info(`OSV: Found ${count} known vulnerabilities`);
  }

  return allFactors;
}

/**
 * Normalizes a declared dependency range into the concrete version used for
 * lookups. Package manifests usually declare ranges (`^4.17.21`), which would
 * otherwise be skipped by the version check.
 */
export function normalizeVersion(version: string): string | null {
  if (typeof version !== 'string' || !version || version.length > 128)
    return null;
  const cleaned = version
    .trim()
    .replace(/^[\^~>=<\s]+/, '')
    .trim();
  if (!cleaned) return null;
  // Wildcards and multi-range expressions do not identify a concrete version.
  if (/(?:^|\.)[xX*](?:\.|$)/.test(cleaned)) return null;
  if (!/^\d+(?:\.\d+){0,2}(?:[-+][\w.-]+)?$/.test(cleaned)) return null;
  return cleaned;
}

async function queryBatch(
  deps: Array<{ name: string; version: string; resolved: string }>,
  token?: CancellableToken,
): Promise<Array<{
  dep: { name: string; version: string };
  factors: RiskFactor[];
}> | null> {
  throwIfCancelled(token);

  const queries = deps.map((dep) => ({
    package: { name: dep.name, ecosystem: 'npm' },
    version: dep.resolved,
  }));

  const resp = await postJson<OsvBatchResponse>(
    `${OSV_API_URL}/querybatch`,
    { queries },
    { timeout: 5000, token },
  ).catch(() => null);

  throwIfCancelled(token);
  if (
    !resp ||
    !Array.isArray(resp.results) ||
    resp.results.length !== deps.length ||
    !resp.results.every(validResult)
  )
    return null;

  return deps.map((dep, index) => {
    return {
      dep: { name: dep.name, version: dep.version },
      factors: extractFactors(resp.results![index], dep),
    };
  });
}

async function querySingleDep(
  dep: { name: string; version: string; resolved: string },
  token?: CancellableToken,
): Promise<RiskFactor[]> {
  try {
    throwIfCancelled(token);
    const resp = await postJson<OsvQueryResponse>(
      `${OSV_API_URL}/query`,
      {
        package: { name: dep.name, ecosystem: 'npm' },
        version: dep.resolved,
      },
      { timeout: 3000, token },
    );
    throwIfCancelled(token);
    return validResult(resp) ? extractFactors(resp, dep) : [unavailable(dep)];
  } catch {
    throwIfCancelled(token);
    return [unavailable(dep)];
  }
}

function validResult(
  value: OsvQueryResponse | null,
): value is OsvQueryResponse {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value.vulns === undefined ||
      (Array.isArray(value.vulns) &&
        value.vulns.every(
          (v) =>
            typeof v?.id === 'string' &&
            (v.summary === undefined || typeof v.summary === 'string') &&
            (v.details === undefined || typeof v.details === 'string') &&
            (v.severity === undefined ||
              (Array.isArray(v.severity) &&
                v.severity.every((s) => typeof s?.score === 'string'))),
        )))
  );
}

function unavailable(dep: { name: string; version: string }): RiskFactor {
  return {
    id: 'osv-incomplete',
    title: 'Incomplete OSV check',
    description:
      'Some dependency advisories could not be retrieved. Retry the scan later.',
    severity: 'low',
    points: 0,
    evidence: [dep.name + '@' + dep.version],
  };
}

function extractFactors(
  result: OsvQueryResponse,
  dep: { name: string; version: string },
): RiskFactor[] {
  const factors = (result.vulns ?? []).map((v) => toRiskFactor(v, dep));
  if (result.next_page_token) factors.push(unavailable(dep));
  return factors;
}

function toRiskFactor(
  vuln: OsvVulnerability,
  dep: { name: string; version: string },
): RiskFactor {
  const sev = getSeverity(vuln);
  const points =
    sev === 'critical' ? 25 : sev === 'high' ? 15 : sev === 'medium' ? 8 : 3;
  return {
    id: `osv-${vuln.id}`,
    title: `Known vulnerability: ${vuln.id}`,
    description: (vuln.summary || vuln.details || 'No description').slice(
      0,
      200,
    ),
    severity: sev as 'low' | 'medium' | 'high' | 'critical',
    points,
    evidence: [`${dep.name}@${dep.version}`, `OSV: ${vuln.id}`],
  };
}

function getSeverity(vuln: OsvVulnerability): string {
  if (vuln.severity && vuln.severity.length > 0) {
    for (const s of vuln.severity) {
      if (s.type === 'CVSS_V3' || s.type === 'CVSS') {
        const score = parseFloat(s.score);
        if (!Number.isFinite(score)) continue;
        if (score >= 9) return 'critical';
        if (score >= 7) return 'high';
        if (score >= 4) return 'medium';
        return 'low';
      }
    }
  }
  return 'medium';
}
