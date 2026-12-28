/** C90.1: the Integrations default-model picker markup for one signed-in subscription. */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  type ModelAuthTenant,
  PICKER_NOT_ON_GATEWAY,
  PICKER_UNREADABLE,
  type SubscriptionModelPicker as Picker,
  spokeTile,
} from '@/lib/model-auth';
import { ModelSubscriptionsTile } from '../model-subscriptions-tile';
import { optionLabel, SubscriptionModelPicker } from '../subscription-model-picker';

const JARGON = /directive|gateway|sidecar|control api|oauth|lane|fleet|pull request/i;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ');
const PICKER: Picker = {
  kind: 'openai',
  enabled: true,
  reason: null,
  current: 'openai/gpt-5.6-sol',
  options: [
    { id: 'openai/gpt-5.6-sol', current: true, submittable: true, reason: null },
    { id: 'openai/gpt-6.1-sol', current: false, submittable: false, reason: PICKER_NOT_ON_GATEWAY },
    { id: 'openai/gpt-5.5', current: false, submittable: true, reason: null },
  ],
};

describe('SubscriptionModelPicker', () => {
  it("lists the subscription's models with the current default selected and marked", () => {
    const html = renderToStaticMarkup(createElement(SubscriptionModelPicker, { picker: PICKER }));
    expect(html).toContain('Default ChatGPT model');
    expect(html).toContain(
      '<option value="openai/gpt-5.6-sol" selected="">gpt-5.6-sol (current default)</option>',
    );
    expect(html).toContain('<option value="openai/gpt-5.5">gpt-5.5</option>');
    expect(html).toContain('Models come from your ChatGPT subscription.');
    // The current default is selected, so there is nothing to propose yet.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Propose change<\/button>/);
    expect(text(html)).not.toMatch(JARGON);
  });
  it('shows an id this workspace cannot run yet as a disabled option with the reason', () => {
    const html = renderToStaticMarkup(createElement(SubscriptionModelPicker, { picker: PICKER }));
    expect(html).toContain(
      `<option value="openai/gpt-6.1-sol" disabled="">gpt-6.1-sol (${PICKER_NOT_ON_GATEWAY})</option>`,
    );
    expect(optionLabel(PICKER.options[1])).toBe(`gpt-6.1-sol (${PICKER_NOT_ON_GATEWAY})`);
  });
  it('is disabled with the reason when the list could not be read, and never invents options', () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionModelPicker, {
        picker: {
          kind: 'xai',
          enabled: false,
          reason: PICKER_UNREADABLE,
          current: 'xai/grok-4.7',
          options: [],
        },
      }),
    );
    expect(html).toMatch(/<select[^>]*disabled=""/);
    expect(html).toContain(PICKER_UNREADABLE);
    expect(html).toContain('grok-4.7 (current default)');
    expect(html).not.toContain('Propose change');
    expect(html.match(/<option/g)).toHaveLength(1);
  });
  it('renders inside the subscriptions tile on the Integrations tab, for pulse-admins only', () => {
    const report: ModelAuthTenant = {
      slug: 'sample',
      reportedAt: '2026-11-06T11:55:00Z',
      stale: false,
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'openai-codex',
              status: 'ok',
              accountEmail: 'owner@sample.example',
              models: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5'] },
              gatewayModels: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5'] },
              defaultModel: 'openai/gpt-5.6-sol',
            },
          ],
        },
      ],
    };
    const admin = renderToStaticMarkup(
      createElement(ModelSubscriptionsTile, {
        tile: spokeTile(report, Date.now(), { admin: true }),
        pickers: true,
      }),
    );
    expect(admin).toContain('data-picker="openai"');
    expect(admin).not.toContain('data-picker="xai"');
    const viewer = renderToStaticMarkup(
      createElement(ModelSubscriptionsTile, { tile: spokeTile(report, Date.now()), pickers: true }),
    );
    expect(viewer).not.toContain('data-picker');
    // The Status tab renders the same tile without `pickers`: no picker there (Integrations tab only).
    const status = renderToStaticMarkup(
      createElement(ModelSubscriptionsTile, {
        tile: spokeTile(report, Date.now(), { admin: true }),
      }),
    );
    expect(status).not.toContain('data-picker');
  });
});
