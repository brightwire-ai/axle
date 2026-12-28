// Deterministic post-layout checks on a rendered diagram (fleet-rendering PRD F3, Q6). The browser only measures
// (svgmeasure.js); every judgement is here, in plain functions over rectangles and polylines, so the rules are
// unit-tested without a browser. A check is {id, severity: 'error'|'warn', message, elements?}. An `error` is a
// defect a reader would see (overlap, clipped text); a `warn` is a revision signal (crossings, density).

const AREA_EPSILON = 4; // px²: touching borders and anti-aliasing are not overlaps
const OVERFLOW_TOLERANCE = 1.5; // px

export function intersectArea(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** How far `inner` sticks out of `outer` on its worst side (0 when contained). */
export function overflow(inner, outer) {
  return Math.max(
    0,
    outer.x - inner.x,
    outer.y - inner.y,
    inner.x + inner.w - (outer.x + outer.w),
    inner.y + inner.h - (outer.y + outer.h),
  );
}

/** Proper intersection point of segments p1-p2 and p3-p4, or null (parallel and collinear segments are not crossings). */
export function segmentIntersection(p1, p2, p3, p4) {
  const d = (p2[0] - p1[0]) * (p4[1] - p3[1]) - (p2[1] - p1[1]) * (p4[0] - p3[0]);
  if (Math.abs(d) < 1e-9) return null;
  const t = ((p3[0] - p1[0]) * (p4[1] - p3[1]) - (p3[1] - p1[1]) * (p4[0] - p3[0])) / d;
  const u = ((p3[0] - p1[0]) * (p2[1] - p1[1]) - (p3[1] - p1[1]) * (p2[0] - p1[0])) / d;
  if (t <= 0 || t >= 1 || u <= 0 || u >= 1) return null;
  return [p1[0] + t * (p2[0] - p1[0]), p1[1] + t * (p2[1] - p1[1])];
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/**
 * Crossing points between distinct edges. Points within `endpointRadius` of either edge's ends are ignored (edges
 * that leave or enter the same node meet there by construction); points closer than `dedupe` are merged.
 * @param {{ id: string, points: [number, number][] }[]} edges
 */
export function edgeCrossings(edges, { endpointRadius = 10, dedupe = 4 } = {}) {
  const out = [];
  for (let i = 0; i < edges.length; i += 1) {
    for (let j = i + 1; j < edges.length; j += 1) {
      const a = edges[i].points;
      const b = edges[j].points;
      if (a.length < 2 || b.length < 2) continue;
      const ends = [a[0], a[a.length - 1], b[0], b[b.length - 1]];
      const found = [];
      for (let s = 0; s < a.length - 1; s += 1) {
        for (let t = 0; t < b.length - 1; t += 1) {
          const p = segmentIntersection(a[s], a[s + 1], b[t], b[t + 1]);
          if (!p) continue;
          if (ends.some((e) => dist(e, p) < endpointRadius)) continue;
          if (found.some((q) => dist(q, p) < dedupe)) continue;
          found.push(p);
        }
      }
      for (const p of found)
        out.push({ a: edges[i].id, b: edges[j].id, x: Math.round(p[0]), y: Math.round(p[1]) });
    }
  }
  return out;
}

const short = (id) =>
  String(id || '')
    .replace(/^my-svg-/, '')
    .replace(/^flowchart-/, '')
    .slice(0, 80);

/**
 * @param {object} m measurements from svgmeasure.js: {canvas:{w,h}, nodes:[{id, box, shape, label, clipped}],
 *   edgeLabels:[{id, box}], edges:[{id, points}]}
 * @param {{ maxEdge: number, maxNodes: number }} limits
 * @returns {{ id: string, severity: 'error'|'warn', message: string, elements?: string[] }[]}
 */
export function diagramChecks(m, { maxEdge = 4096, maxNodes = 20 } = {}) {
  const checks = [];
  const nodes = (m.nodes || []).filter((n) => n.box && n.box.w > 0 && n.box.h > 0);
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const a = nodes[i].shape || nodes[i].box;
      const b = nodes[j].shape || nodes[j].box;
      if (intersectArea(a, b) > AREA_EPSILON) {
        checks.push({
          id: 'node_overlap',
          severity: 'error',
          message: `nodes ${short(nodes[i].id)} and ${short(nodes[j].id)} overlap`,
          elements: [nodes[i].id, nodes[j].id],
        });
      }
    }
  }
  for (const n of nodes) {
    if (n.clipped) {
      checks.push({
        id: 'label_clipped',
        severity: 'error',
        message: `label of ${short(n.id)} is cut off inside its box`,
        elements: [n.id],
      });
      continue;
    }
    if (n.label && n.shape && n.label.w > 0 && overflow(n.label, n.shape) > OVERFLOW_TOLERANCE) {
      checks.push({
        id: 'label_overflow',
        severity: 'error',
        message: `label of ${short(n.id)} runs outside its shape by ${Math.round(overflow(n.label, n.shape))}px`,
        elements: [n.id],
      });
    }
  }
  for (const l of (m.edgeLabels || []).filter((e) => e.box && e.box.w > 0 && e.box.h > 0)) {
    const hit = nodes.find((n) => intersectArea(l.box, n.shape || n.box) > AREA_EPSILON);
    if (hit)
      checks.push({
        id: 'edge_label_overlap',
        severity: 'warn',
        message: `an edge label sits on node ${short(hit.id)}`,
        elements: [l.id, hit.id].filter(Boolean),
      });
  }
  const crossings = edgeCrossings(m.edges || []);
  if (crossings.length) {
    checks.push({
      id: 'edge_crossing',
      severity: 'warn',
      message: `${crossings.length} edge crossing${crossings.length === 1 ? '' : 's'} (try another direction, subgraphs, or layout elk)`,
      elements: [...new Set(crossings.flatMap((c) => [c.a, c.b]))].slice(0, 20),
    });
  }
  const w = Math.round(m.canvas?.w || 0);
  const h = Math.round(m.canvas?.h || 0);
  if (w > maxEdge || h > maxEdge) {
    checks.push({
      id: 'canvas_too_large',
      severity: 'error',
      message: `diagram is ${w}x${h}px, over the ${maxEdge}px edge cap: split it`,
    });
  }
  if (nodes.length > maxNodes) {
    checks.push({
      id: 'too_many_nodes',
      severity: 'warn',
      message: `${nodes.length} nodes, over the style cap of ${maxNodes}: split by concern`,
    });
  }
  return checks;
}

export function summarize(checks) {
  return {
    errors: checks.filter((c) => c.severity === 'error').length,
    warnings: checks.filter((c) => c.severity === 'warn').length,
  };
}
