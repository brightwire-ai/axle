import type { CloudCostReport } from '../cloud-cost';

export const GCP_REPORT: CloudCostReport = {
  schema: 'cloud-cost-report.v1',
  provider: 'gcp',
  window: {
    since: '2026-10-02T00:00:00.000Z',
    until: '2026-11-01T00:00:00.000Z',
    window: '30d',
    data_complete_through: '2026-10-31',
    run_rate_basis: 'trailing-30d',
  },
  summary: {
    total_30d_usd: 1420.5,
    prev_30d_usd: 1200.0,
    delta_30d_pct: 18.38,
    total_7d_usd: 360.0,
    prev_7d_usd: 300.0,
    delta_7d_pct: 20.0,
    window_total_usd: 1420.5,
    prev_window_usd: 1200.0,
    delta_window_pct: 18.38,
    daily_burn_usd: 47.35,
    projected_30d_usd: 1420.5,
    projected_month_end_usd: 1467.85,
    data_complete_through: '2026-10-31',
  },
  spend: [
    {
      day: '2026-10-29',
      service: 'Kubernetes Engine',
      sku_group: 'Autopilot CPU',
      namespace: 'spoke-acme',
      cost_usd: 22.0,
    },
    {
      day: '2026-10-29',
      service: 'Cloud SQL',
      sku_group: 'PostgreSQL HA',
      namespace: 'unattributed',
      cost_usd: 15.0,
    },
    {
      day: '2026-10-30',
      service: 'Kubernetes Engine',
      sku_group: 'Autopilot CPU',
      namespace: 'spoke-acme',
      cost_usd: 95.0,
    },
    {
      day: '2026-10-30',
      service: 'Cloud Logging',
      sku_group: 'Log Storage',
      namespace: 'unattributed',
      cost_usd: 12.0,
    },
    {
      day: '2026-11-01',
      service: 'Kubernetes Engine',
      sku_group: 'Autopilot CPU',
      namespace: 'hub',
      cost_usd: 4.5,
    },
  ],
  unit_prices: {
    cpu_vcpu_month_usd: 32.1,
    mem_gib_month_usd: 3.5,
    basis: 'derived',
    window: 'trailing-30d',
  },
  other_lines: [
    {
      service: 'Secret Manager',
      spend_30d_usd: 12.4,
      prev_30d_usd: 10.0,
      trend_pct: 24.0,
      note: 'minted token and provisioned secret versions',
    },
  ],
  alerts: [
    {
      kind: 'daily_spike',
      day: '2026-10-30',
      value: 107.0,
      threshold: 74.0,
      ratio: 2.89,
      service: 'Kubernetes Engine',
      namespace: 'spoke-acme',
    },
  ],
  not_verified: [],
  unavailable: {},
  source: {
    export_table_ref_setting: 'GCP_BILLING_EXPORT_TABLE_REFS',
    generated_at: '2026-11-01T00:00:00.000Z',
    previous_run_at: null,
  },
};

export const AZURE_REPORT: CloudCostReport = {
  ...GCP_REPORT,
  provider: 'azure',
  spend: [
    {
      day: '2026-10-29',
      service: 'Azure Kubernetes Service',
      sku_group: 'D-series VMs',
      namespace: 'acme',
      cost_usd: 40.0,
    },
    {
      day: '2026-10-30',
      service: 'Azure Database for PostgreSQL',
      sku_group: 'Flexible Server',
      namespace: 'unattributed',
      cost_usd: 18.0,
    },
  ],
  other_lines: [
    {
      service: 'Key Vault',
      spend_30d_usd: 5.5,
      prev_30d_usd: 5.0,
      trend_pct: 10.0,
      note: 'platform and tenant secret vaults',
    },
  ],
  alerts: [],
  not_verified: [
    {
      what: 'namespace attribution',
      reason: 'some resources lacked the axle-tenant tag',
    },
  ],
  source: {
    export_table_ref_setting: 'AZURE_COST_SCOPE',
    generated_at: '2026-11-01T00:00:00.000Z',
    previous_run_at: null,
  },
};
