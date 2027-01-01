// Gateway container image identity for telemetry and the run-diagnostic payload.
// specDigest is the digest on the pod spec image (the configured pin). runtimeDigest
// is parsed from status.containerStatuses[].imageID, matching tools/conformance.

const DIGEST_RE = /(sha256:[0-9a-f]{64})/i;

export function parseSha256Digest(value) {
  const m = String(value || '').match(DIGEST_RE);
  return m ? m[1].toLowerCase() : null;
}

export function emptyGatewayImage(configuredRef = null, error = null) {
  const body = {
    configuredRef: configuredRef || null,
    specDigest: null,
    runtimeDigest: null,
    matches: null,
  };
  if (error) body.error = error;
  return body;
}

function errorClass(err) {
  if (err?.status === 404) return 'not-found';
  if (err?.status === 403) return 'forbidden';
  if (typeof err?.code === 'string' && err.code) return String(err.code).slice(0, 40);
  return 'read-failed';
}

export async function observeGatewayImage({ kube, podName, configuredRef } = {}) {
  const ref = configuredRef || null;
  if (!kube || typeof kube.getPod !== 'function' || !podName) {
    return emptyGatewayImage(ref, 'unavailable');
  }
  try {
    const pod = await kube.getPod(podName);
    const containers = Array.isArray(pod?.spec?.containers) ? pod.spec.containers : [];
    const gateway = containers.find((c) => c && c.name === 'gateway');
    const specDigest = parseSha256Digest(gateway?.image || '');
    const statuses = Array.isArray(pod?.status?.containerStatuses)
      ? pod.status.containerStatuses
      : [];
    const runtime = statuses.find((s) => s && s.name === 'gateway');
    const runtimeDigest = parseSha256Digest(runtime?.imageID || '');
    const matches = specDigest && runtimeDigest ? specDigest === runtimeDigest : null;
    return {
      configuredRef: ref,
      specDigest,
      runtimeDigest,
      matches,
    };
  } catch (err) {
    return emptyGatewayImage(ref, errorClass(err));
  }
}
