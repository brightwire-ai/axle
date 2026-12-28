import { type Env, isDashboardsV2Enabled } from '@/lib/modules';
import { ContentValidationError, validateAgainstSchema } from '@/lib/schema';
import type { DashboardSpec } from './types';
import type { DashboardDocV2 } from './v2/types';
import { isDashboardV2 } from './v2/types';
import { validateDashboardV2 } from './v2/validate';
import { validateDashboard } from './validate';

/** Either dashboard format as stored in the bucket or bundled defaults. */
export type AnyDashboard = DashboardSpec | DashboardDocV2;

/**
 * Content validation at load (PRD 22.1): every document read from the bucket
 * or built-in defaults is checked against schemas/pulse-dashboard.v1.json or
 * schemas/pulse-dashboard.v2.json plus the authoring rules in validate.ts /
 * v2/validate.ts. Invalid content never reaches the renderer.
 */
export function assertValidDashboardDocument(
  doc: unknown,
  objectName?: string,
  env: Env = process.env,
): AnyDashboard {
  if (isDashboardV2(doc)) {
    // Documents (v2) are feature-flagged: without FEATURE_DASHBOARDS_V2 they are
    // invalid content for this image and are skipped in lists with a warning.
    if (!isDashboardsV2Enabled(env)) {
      throw new ContentValidationError(
        'pulse-dashboard.v2',
        ['pulse.dashboard.v2 documents need featureFlags.dashboardsV2'],
        objectName,
      );
    }
    const schemaErrors = validateAgainstSchema('pulse-dashboard.v2', doc);
    const ruleErrors = schemaErrors.length ? [] : validateDashboardV2(doc);
    const errors = [...schemaErrors, ...ruleErrors];
    if (errors.length) throw new ContentValidationError('pulse-dashboard.v2', errors, objectName);
    return doc as DashboardDocV2;
  }
  const schemaErrors = validateAgainstSchema('pulse-dashboard.v1', doc);
  const ruleErrors = schemaErrors.length ? [] : validateDashboard(doc);
  const errors = [...schemaErrors, ...ruleErrors];
  if (errors.length) throw new ContentValidationError('pulse-dashboard.v1', errors, objectName);
  return doc as DashboardSpec;
}
