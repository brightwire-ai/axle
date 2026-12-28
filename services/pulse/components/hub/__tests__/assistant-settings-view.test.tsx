import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AUTO_MODE_OFF_EXPLANATION,
  AUTO_MODE_ON_EXPLANATION,
  AUTO_MODE_PERMISSIONS_NOTE,
  type HubAssistantSettings,
} from '@/lib/hub/assistant-settings';
import { AssistantSettingsView } from '../assistant-settings-view';

function sampleSettings(over: Partial<HubAssistantSettings> = {}): HubAssistantSettings {
  return {
    deploymentId: 'hub-dep-alpha',
    needsAdminAutoMode: false,
    effectiveMode: 'off',
    configured: false,
    source: 'default',
    defaultMode: 'off',
    updatedBy: null,
    updatedAt: null,
    behavior: {
      off: AUTO_MODE_OFF_EXPLANATION,
      on: AUTO_MODE_ON_EXPLANATION,
      permissionsNote: AUTO_MODE_PERMISSIONS_NOTE,
    },
    ...over,
  };
}

describe('AssistantSettingsView', () => {
  it('renders default Off badge, both behavior explanations before saving, and permissions guardrail', () => {
    const html = renderToStaticMarkup(
      <AssistantSettingsView initialResult={{ ok: true, data: sampleSettings() }} />,
    );
    expect(html).toContain('Auto mode: Off (default)');
    expect(html).toContain('hub-dep-alpha');
    expect(html).toContain('Default (not yet customized)');
    expect(html).toContain(AUTO_MODE_OFF_EXPLANATION);
    expect(html).toContain(AUTO_MODE_ON_EXPLANATION);
    expect(html).toContain(AUTO_MODE_PERMISSIONS_NOTE);
    expect(html).toContain('Save setting');
  });

  it('renders persisted On state and audit metadata', () => {
    const html = renderToStaticMarkup(
      <AssistantSettingsView
        initialResult={{
          ok: true,
          data: sampleSettings({
            needsAdminAutoMode: true,
            effectiveMode: 'on',
            configured: true,
            source: 'stored',
            updatedBy: 'human:admin@example.test via pulse',
            updatedAt: '2026-12-20T00:10:00.000Z',
          }),
        }}
      />,
    );
    expect(html).toContain('Auto mode: On');
    expect(html).toContain('human:admin@example.test via pulse');
    expect(html).toContain('2026-12-20T00:10:00.000Z');
  });

  it('renders legacy fleet config badge cleanly when source is legacy-config', () => {
    const html = renderToStaticMarkup(
      <AssistantSettingsView
        initialResult={{
          ok: true,
          data: sampleSettings({
            needsAdminAutoMode: true,
            effectiveMode: 'on',
            configured: true,
            source: 'legacy-config',
            updatedBy: null,
            updatedAt: null,
          }),
        }}
      />,
    );
    expect(html).toContain('Auto mode: On (fleet config)');
    expect(html).toContain('Legacy fleet config (TICKET_ESCALATION=assistant)');
  });

  it('shows reauth banner and disables controls when human sign-in expired', () => {
    const html = renderToStaticMarkup(
      <AssistantSettingsView initialResult={{ ok: true, data: sampleSettings() }} reauth />,
    );
    expect(html).toContain('Your hub sign-in has expired');
    expect(html).toContain('disabled=""');
  });

  it('renders Control API error notice when settings fail to load', () => {
    const html = renderToStaticMarkup(
      <AssistantSettingsView
        initialResult={{ ok: false, status: 403, notice: 'Hub admin access required.' }}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Hub admin access required.');
  });
});
