// In-page measurement of a rendered Mermaid SVG (evaluated through DevTools; page scripts stay disabled). Returns
// plain numbers only: client rectangles of nodes, their shapes and labels, edge labels, and sampled edge polylines.
// geometry.js turns them into checks.

export const MEASURE_IN_PAGE = `(svg) => {
  const rect = (el) => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };
  const SHAPES = 'rect, polygon, circle, ellipse, path';
  const nodes = [...svg.querySelectorAll('g.node')].map((n) => {
    const shape = [...n.children].find((c) => c.matches(SHAPES) || (c.tagName === 'g' && !c.classList.contains('label') && c.querySelector(SHAPES)));
    const label = n.querySelector(':scope > g.label, :scope > .label');
    let clipped = false;
    for (const div of n.querySelectorAll('foreignObject div, foreignObject span')) {
      if (div.scrollWidth > div.clientWidth + 2 && getComputedStyle(div).overflow !== 'visible') clipped = true;
    }
    for (const fo of n.querySelectorAll('foreignObject')) {
      const inner = fo.firstElementChild;
      if (!inner) continue;
      const a = fo.getBoundingClientRect();
      const b = inner.getBoundingClientRect();
      if (b.width > a.width + 2 || b.height > a.height + 2) clipped = true;
    }
    return { id: n.id || '', box: rect(n), shape: shape ? rect(shape) : null, label: label ? rect(label) : null, clipped };
  });
  const edgeLabels = [...svg.querySelectorAll('g.edgeLabel')]
    .filter((e) => (e.textContent || '').trim())
    .map((e) => ({ id: e.id || '', box: rect(e.querySelector('.label') || e) }));
  const paths = [...svg.querySelectorAll('path.flowchart-link, .edgePaths path, path.relation, path.transition, path[data-edge="true"]')];
  const seen = new Set();
  const edges = [];
  for (const p of paths) {
    if (seen.has(p)) continue;
    seen.add(p);
    let len = 0;
    try { len = p.getTotalLength(); } catch { len = 0; }
    if (!(len > 0)) continue;
    const ctm = p.getScreenCTM();
    if (!ctm) continue;
    const n = Math.min(64, Math.max(8, Math.ceil(len / 12)));
    const points = [];
    for (let i = 0; i <= n; i += 1) {
      const q = p.getPointAtLength((i * len) / n);
      const t = new DOMPoint(q.x, q.y).matrixTransform(ctm);
      points.push([t.x, t.y]);
    }
    edges.push({ id: p.id || '', points });
  }
  const c = svg.getBoundingClientRect();
  return { canvas: { w: c.width, h: c.height }, nodes, edgeLabels, edges };
}`;
