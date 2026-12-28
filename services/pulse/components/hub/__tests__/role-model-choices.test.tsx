import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { roleModelsView } from '@/lib/model-auth';
import { RoleModelChoices } from '../role-model-choices';

const OPTIONS = [
  { id: 'openai/gpt-5.6-sol', family: 'openai' },
  { id: 'xai/grok-4.7', family: 'xai' },
];

describe('role model choices', () => {
  it('offers Inherit and only the models the gateway reported', () => {
    const html = renderToStaticMarkup(
      createElement(RoleModelChoices, {
        slug: 'spoke-a',
        canSave: true,
        roleModels: { engineering: 'xai/grok-4.7' },
        options: OPTIONS,
      }),
    );
    expect(html).toContain('data-role-models="spoke-a"');
    expect(html).toContain('data-role-model="main"');
    expect(html).toContain('data-role-model="reviewer"');
    expect(html).toContain('data-role-model="engineering"');
    expect(html).toContain('data-role-model="coding"');
    expect(html).toContain('Inherit');
    expect(html).toContain('openai/gpt-5.6-sol');
    expect(html).toContain('xai/grok-4.7');
    expect(html).not.toContain('litellm/');
    expect(html).not.toContain('GPT-Astra');
    expect(html).not.toContain('GPT-Sol');
  });

  it('shows Inherit for a role with no pin, and drops a non-subscription ref', () => {
    const html = renderToStaticMarkup(
      createElement(RoleModelChoices, {
        slug: 'spoke-a',
        canSave: false,
        roleModels: roleModelsView({
          main: 'openai/gpt-5.6-sol',
          reviewer: 'litellm/default',
          coding: 'anthropic/claude-sonnet',
        }),
        options: OPTIONS,
      }),
    );
    expect(html).toContain('openai/gpt-5.6-sol');
    expect(html).toContain('Inherit');
    expect(html).not.toContain('litellm/default');
    expect(html).not.toContain('anthropic/claude-sonnet');
  });

  it('keeps a saved pin visible when that model is no longer offered', () => {
    const html = renderToStaticMarkup(
      createElement(RoleModelChoices, {
        slug: 'spoke-a',
        canSave: true,
        roleModels: { engineering: 'xai/grok-4.7' },
        options: [{ id: 'openai/gpt-5.6-sol', family: 'openai' }],
      }),
    );
    expect(html).toContain('xai/grok-4.7 (unavailable)');
    expect(html).toContain('value="xai/grok-4.7"');
    expect(html).toMatch(
      /data-role-model="engineering"[\s\S]*<button type="button" disabled="">Save<\/button>/,
    );
  });

  it('shows a viewer that a saved pin is unavailable', () => {
    const html = renderToStaticMarkup(
      createElement(RoleModelChoices, {
        slug: 'spoke-a',
        canSave: false,
        roleModels: { engineering: 'xai/grok-4.7' },
        unavailableRoleModels: ['engineering'],
      }),
    );
    expect(html).toContain('xai/grok-4.7 (unavailable)');
    expect(html).not.toContain('<select');
  });
});
