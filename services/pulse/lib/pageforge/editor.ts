/**
 * Separate-origin draw.io static editor configuration & postMessage validation (N4/N5).
 *
 * The embedded draw.io editor MUST run on a separate, cookie-free origin from Pulse.
 * If PULSE_DRAWIO_EDITOR_URL is unset, invalid, or shares Pulse's origin, the editor
 * reports `{ configured: false }` and refuses to render an iframe.
 */

export interface EditorConfig {
  configured: boolean;
  editorOrigin?: string;
  iframeUrl?: string;
  reason?: string;
}

export function resolveEditorConfig(
  editorUrlRaw: string | undefined,
  pulsePublicUrlRaw: string | undefined,
): EditorConfig {
  const editorRaw = (editorUrlRaw ?? '').trim();
  if (!editorRaw) {
    return {
      configured: false,
      reason: 'Draw.io editor is not configured (PULSE_DRAWIO_EDITOR_URL).',
    };
  }
  let editorUrl: URL;
  try {
    editorUrl = new URL(editorRaw);
  } catch {
    return { configured: false, reason: 'PULSE_DRAWIO_EDITOR_URL is not a valid URL.' };
  }
  const isLocal = editorUrl.hostname === 'localhost' || editorUrl.hostname === '127.0.0.1';
  if (editorUrl.protocol !== 'https:' && !(isLocal && editorUrl.protocol === 'http:')) {
    return { configured: false, reason: 'PULSE_DRAWIO_EDITOR_URL must use https.' };
  }
  const pulseRaw = (pulsePublicUrlRaw ?? '').trim();
  if (pulseRaw) {
    try {
      const pulseUrl = new URL(pulseRaw);
      if (pulseUrl.origin === editorUrl.origin) {
        return {
          configured: false,
          reason: 'Draw.io editor must run on a separate origin from Pulse.',
        };
      }
    } catch {
      return { configured: false, reason: 'PULSE_PUBLIC_URL is invalid.' };
    }
  }
  const base = editorUrl.toString().replace(/\/+$/, '');
  const iframeUrl = `${base}/?embed=1&proto=json&spin=1&libraries=1&noExitBtn=1&saveAndExit=0&offline=1&stealth=1`;
  return {
    configured: true,
    editorOrigin: editorUrl.origin,
    iframeUrl,
  };
}

export interface DrawioBridgeMessage {
  event: string;
  xml?: string;
  data?: string;
  format?: string;
  diagramId?: string;
}

/**
 * Strictly validate an incoming window `message` event from the embedded draw.io iframe:
 *   - `event.origin` MUST equal `expectedOrigin`
 *   - `event.source` MUST strictly equal `expectedSource`
 *   - If payload carries a `diagramId`, it MUST equal `expectedDiagramId`
 */
export function parseBridgeMessage(
  event: { origin: string; source: unknown; data: unknown },
  expectedOrigin: string,
  expectedSource: unknown,
  expectedDiagramId: string,
): DrawioBridgeMessage | null {
  if (!expectedOrigin || !expectedSource) return null;
  if (event.origin !== expectedOrigin) return null;
  if (event.source !== expectedSource) return null;
  if (typeof event.data !== 'string' || !event.data.trim()) return null;
  try {
    const msg = JSON.parse(event.data) as Record<string, unknown>;
    if (!msg || typeof msg.event !== 'string') return null;
    if (msg.diagramId !== undefined && msg.diagramId !== expectedDiagramId) return null;
    return {
      event: msg.event,
      ...(typeof msg.xml === 'string' ? { xml: msg.xml } : {}),
      ...(typeof msg.data === 'string' ? { data: msg.data } : {}),
      ...(typeof msg.format === 'string' ? { format: msg.format } : {}),
      ...(typeof msg.diagramId === 'string' ? { diagramId: msg.diagramId } : {}),
    };
  } catch {
    return null;
  }
}

/** Extract XML from a draw.io `save` or `export` bridge message (`xml` or `data`). */
export function extractExportedXml(msg: DrawioBridgeMessage): string | null {
  if (typeof msg.xml === 'string' && msg.xml.trim()) return msg.xml;
  if (typeof msg.data === 'string' && msg.data.trim()) return msg.data;
  return null;
}
