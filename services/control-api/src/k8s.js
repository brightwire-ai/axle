// In-cluster Kubernetes client limited to what the Control API is allowed to
// do (PRD 9.4): read/patch the directives ConfigMap in tenant namespaces, list
// tenant namespaces, create/read/delete batch Jobs in the runners namespace,
// and (diagnostics lane, PRD 9.2 Kubernetes row; hub-agent capabilities plan
// 4.2) read pods, pod logs, events and Argo CD Applications. HC10 adds one
// namespaced Argo Application patch for the hard-refresh annotation. No Secrets,
// no Deployments, and no Application spec or sync writes.

import { readFileSync } from 'node:fs';
import { HttpError } from './http.js';

export class KubeClient {
  constructor({ apiServer, tokenPath, caPath, fetchImpl = fetch }) {
    this.apiServer = apiServer;
    this.tokenPath = tokenPath;
    this.caPath = caPath;
    this.fetch = fetchImpl;
    // Node's fetch does not take an https.Agent; the cluster CA is trusted via
    // NODE_EXTRA_CA_CERTS=<caPath> set on the container (chart), so caPath is
    // informational here.
  }

  token() {
    // Projected tokens rotate; re-read per call.
    return readFileSync(this.tokenPath, 'utf8').trim();
  }

  async request(method, path, body, contentType = 'application/json') {
    const headers = { authorization: `Bearer ${this.token()}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = contentType;
    const res = await this.fetch(`${this.apiServer}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 200) };
    }
    if (!res.ok) {
      const err = new Error(
        `kubernetes ${method} ${path} -> ${res.status}: ${json.message || json.reason || 'error'}`,
      );
      err.status = res.status;
      throw err;
    }
    return json;
  }

  /**
   * Same request, text body (pod logs are `text/plain`, not JSON). Non-2xx throws the same
   * shaped error as request() so callers translate both alike.
   */
  async requestText(method, path) {
    const res = await this.fetch(`${this.apiServer}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token()}`, accept: 'text/plain, application/json' },
    });
    const text = await res.text();
    if (!res.ok) {
      let message = 'error';
      try {
        const json = JSON.parse(text);
        message = json.message || json.reason || message;
      } catch {
        message = text.slice(0, 200) || message;
      }
      const err = new Error(`kubernetes ${method} ${path} -> ${res.status}: ${message}`);
      err.status = res.status;
      throw err;
    }
    return text;
  }

  getConfigMap(namespace, name) {
    return this.request('GET', `/api/v1/namespaces/${namespace}/configmaps/${name}`);
  }

  /** Strategic/merge patch of annotations (and optionally data) on a ConfigMap. */
  patchConfigMap(namespace, name, patch) {
    return this.request(
      'PATCH',
      `/api/v1/namespaces/${namespace}/configmaps/${name}`,
      patch,
      'application/merge-patch+json',
    );
  }

  listTenantNamespaces(labelKey = 'axle.dev/tenant') {
    return this.request('GET', `/api/v1/namespaces?labelSelector=${encodeURIComponent(labelKey)}`);
  }

  // ---- batch/v1 Jobs (coding runners, PRD 9.3) ----
  createJob(namespace, manifest) {
    return this.request('POST', `/apis/batch/v1/namespaces/${namespace}/jobs`, manifest);
  }

  getJob(namespace, name) {
    return this.request('GET', `/apis/batch/v1/namespaces/${namespace}/jobs/${name}`);
  }

  /** Background propagation: the Job object goes now, its pods are garbage-collected. */
  deleteJob(namespace, name) {
    return this.request('DELETE', `/apis/batch/v1/namespaces/${namespace}/jobs/${name}`, {
      apiVersion: 'v1',
      kind: 'DeleteOptions',
      propagationPolicy: 'Background',
    });
  }

  listJobs(namespace, labelSelector = '') {
    const q = labelSelector ? `?labelSelector=${encodeURIComponent(labelSelector)}` : '';
    return this.request('GET', `/apis/batch/v1/namespaces/${namespace}/jobs${q}`);
  }

  // ---- diagnostics lane (read-only; PRD 9.2; hub-agent capabilities plan 4.2) ----
  listPods(namespace) {
    return this.request('GET', `/api/v1/namespaces/${namespace}/pods`);
  }

  /** Pod log text. `params` is a plain object of query parameters (container, tailLines, sinceSeconds, previous, limitBytes). */
  podLogs(namespace, pod, params = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params))
      if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
    const qs = q.toString();
    return this.requestText(
      'GET',
      `/api/v1/namespaces/${namespace}/pods/${pod}/log${qs ? `?${qs}` : ''}`,
    );
  }

  listEvents(namespace, limit) {
    const q = limit ? `?limit=${encodeURIComponent(String(limit))}` : '';
    return this.request('GET', `/api/v1/namespaces/${namespace}/events${q}`);
  }

  /**
   * ExternalSecrets in one namespace (hub Pulse Secrets page, PULSE-SECRETS.1): the caller reads remoteRef keys
   * (secret names) only. Needs `list` on externalsecrets.external-secrets.io, which the chart's ClusterRoles do not
   * grant today; the caller reports the 403 as unavailable rather than failing.
   */
  listExternalSecrets(namespace, limit = 500) {
    return this.request(
      'GET',
      `/apis/external-secrets.io/v1/namespaces/${namespace}/externalsecrets?limit=${encodeURIComponent(String(limit))}`,
    );
  }

  listArgoApplications(namespace) {
    return this.request('GET', `/apis/argoproj.io/v1alpha1/namespaces/${namespace}/applications`);
  }

  getArgoApplication(namespace, name) {
    return this.request(
      'GET',
      `/apis/argoproj.io/v1alpha1/namespaces/${namespace}/applications/${name}`,
    );
  }

  /** One bounded Argo write: the hard-refresh annotation on a named Application. */
  patchArgoApplicationRefresh(namespace, name) {
    return this.request(
      'PATCH',
      `/apis/argoproj.io/v1alpha1/namespaces/${namespace}/applications/${name}`,
      { metadata: { annotations: { 'argocd.argoproj.io/refresh': 'hard' } } },
      'application/merge-patch+json',
    );
  }

  /** AX6 server executor (PRD 7.1, 9.9): read a named Deployment to verify UID and availableReplicas. */
  getDeployment(namespace, name) {
    return this.request('GET', `/apis/apps/v1/namespaces/${namespace}/deployments/${name}`);
  }

  /** AX6 server executor (PRD 7.1, 9.9): rollout restart via spec.template.metadata.annotations only. */
  patchDeploymentRestart(namespace, name, restartedAt) {
    return this.request(
      'PATCH',
      `/apis/apps/v1/namespaces/${namespace}/deployments/${name}`,
      {
        spec: {
          template: {
            metadata: {
              annotations: {
                'kubectl.kubernetes.io/restartedAt': restartedAt,
              },
            },
          },
        },
      },
      'application/merge-patch+json',
    );
  }

  /** AX6 server executor (PRD 9.9 ST-D9): trigger a sync operation on an Argo CD Application. */
  patchArgoApplicationSync(namespace, name, { prune = false, refresh = false } = {}) {
    const patch = {
      operation: {
        sync: {
          prune: Boolean(prune),
        },
      },
    };
    if (refresh) {
      patch.metadata = { annotations: { 'argocd.argoproj.io/refresh': 'hard' } };
    }
    return this.request(
      'PATCH',
      `/apis/argoproj.io/v1alpha1/namespaces/${namespace}/applications/${name}`,
      patch,
      'application/merge-patch+json',
    );
  }
}

/** Translate Kubernetes API failures into API responses without leaking internals. */
export function k8sErrorToHttp(err) {
  if (err.status === 404)
    return new HttpError(409, 'directive channel not found in tenant namespace');
  if (err.status === 403)
    return new HttpError(502, 'control api is not permitted to write the directive channel');
  return new HttpError(502, 'directive channel unavailable');
}
