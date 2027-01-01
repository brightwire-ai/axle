// In-cluster client scoped to the sidecar Role: get/watch/patch the directives
// ConfigMap, get pods, create events. Optional pod delete for restart mode
// "pod-delete" (only when the Role grants it).

import { readFileSync } from 'node:fs';

export class KubeClient {
  constructor({ apiServer, tokenPath, namespace, fetchImpl = fetch }) {
    this.apiServer = apiServer;
    this.tokenPath = tokenPath;
    this.namespace = namespace;
    this.fetch = fetchImpl;
  }

  token() {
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
    let json = {};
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

  getConfigMap(name) {
    return this.request('GET', `/api/v1/namespaces/${this.namespace}/configmaps/${name}`);
  }

  getPod(name) {
    return this.request('GET', `/api/v1/namespaces/${this.namespace}/pods/${name}`);
  }

  patchConfigMap(name, patch) {
    return this.request(
      'PATCH',
      `/api/v1/namespaces/${this.namespace}/configmaps/${name}`,
      patch,
      'application/merge-patch+json',
    );
  }

  deletePod(name, gracePeriodSeconds) {
    return this.request('DELETE', `/api/v1/namespaces/${this.namespace}/pods/${name}`, {
      gracePeriodSeconds,
      propagationPolicy: 'Background',
    });
  }

  createEvent({ podName, reason, message, type = 'Normal' }) {
    const now = new Date().toISOString();
    return this.request('POST', `/api/v1/namespaces/${this.namespace}/events`, {
      metadata: { generateName: 'axle-sidecar-', namespace: this.namespace },
      involvedObject: { kind: 'Pod', name: podName, namespace: this.namespace },
      reason,
      message: String(message).slice(0, 1024),
      type,
      source: { component: 'axle-sidecar' },
      firstTimestamp: now,
      lastTimestamp: now,
      count: 1,
    });
  }
}
