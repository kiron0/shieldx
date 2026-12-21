import { SecuritySummary } from '../types';

export function stripIcons(summary: SecuritySummary): SecuritySummary {
  return {
    ...summary,
    reports: summary.reports.map((report) => ({
      ...report,
      iconDataUrl: undefined,
    })),
  };
}

export function sanitizeLegacyScan(summary: SecuritySummary): SecuritySummary {
  return {
    ...summary,
    reports: summary.reports.map((report) => ({
      ...report,
      iconDataUrl: undefined,
      extensionDependencies: (report.extensionDependencies ?? []).map(
        (dep) => ({
          ...dep,
          version:
            typeof dep.version === 'string' &&
            /^[\w.*~^<>=| +\-]{1,128}$/.test(dep.version)
              ? dep.version
              : '[non-registry]',
        }),
      ),
      riskFactors: (report.riskFactors ?? []).map((factor) => {
        if (
          [
            'custom-pattern',
            'install-script',
            'single-line-file',
            'minified-file',
          ].includes(factor.id)
        ) {
          return { ...factor, evidence: undefined };
        }
        return factor;
      }),
    })),
  };
}
