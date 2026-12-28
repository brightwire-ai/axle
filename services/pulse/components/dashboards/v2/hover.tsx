'use client';

import { useEffect } from 'react';

/**
 * Progressive hover layer for the server-rendered charts. Attaches once per
 * page: a crosshair + one tooltip listing every series at the nearest X on
 * line charts (`data-dv2-line`), and a lift on hovered bars/segments. All
 * values are read from data attributes the server wrote; nothing is fetched,
 * and text is inserted with textContent only. Keyboard focus mirrors hover.
 */
export function ChartHoverLayer() {
  useEffect(() => {
    const tip = document.createElement('div');
    tip.className = 'dv2-tip';
    tip.setAttribute('role', 'status');
    tip.hidden = true;
    document.body.appendChild(tip);

    const show = (
      x: number,
      y: number,
      rows: { swatch?: string; label: string; value: string }[],
      head?: string,
    ) => {
      tip.replaceChildren();
      if (head) {
        const h = document.createElement('div');
        h.className = 'dv2-tip-head';
        h.textContent = head;
        tip.appendChild(h);
      }
      for (const r of rows) {
        const row = document.createElement('div');
        row.className = 'dv2-tip-row';
        if (r.swatch) {
          const s = document.createElement('span');
          s.className = 'dv2-tip-key';
          s.style.background = r.swatch;
          row.appendChild(s);
        }
        const v = document.createElement('strong');
        v.textContent = r.value;
        row.appendChild(v);
        const l = document.createElement('span');
        l.textContent = r.label;
        row.appendChild(l);
        tip.appendChild(row);
      }
      tip.hidden = false;
      const w = tip.offsetWidth,
        h = tip.offsetHeight;
      const px = Math.min(window.innerWidth - w - 8, Math.max(8, x + 14));
      const py = Math.max(8, y - h - 12);
      tip.style.transform = `translate(${px}px, ${py}px)`;
    };
    const hide = () => {
      tip.hidden = true;
    };

    const onMove = (ev: PointerEvent) => {
      const target = ev.target as Element | null;
      if (!target) return hide();
      const mark = target.closest<SVGElement | HTMLElement>('[data-dv2-mark]');
      if (mark) {
        const swatch = mark.getAttribute('data-swatch') ?? undefined;
        show(
          ev.clientX,
          ev.clientY,
          [
            {
              swatch,
              label: mark.getAttribute('data-label') ?? '',
              value: mark.getAttribute('data-value') ?? '',
            },
          ],
          mark.getAttribute('data-head') ?? undefined,
        );
        return;
      }
      const svg = target.closest<SVGSVGElement>('svg[data-dv2-line]');
      if (!svg) return hide();
      const xs: number[] = JSON.parse(svg.getAttribute('data-xs') ?? '[]');
      const labels: string[] = JSON.parse(svg.getAttribute('data-xlabels') ?? '[]');
      const series: { name: string; color: string; values: (string | null)[] }[] = JSON.parse(
        svg.getAttribute('data-series') ?? '[]',
      );
      if (!xs.length) return hide();
      const rect = svg.getBoundingClientRect();
      const vb = svg.viewBox.baseVal;
      const sx = vb.width / rect.width;
      const px = (ev.clientX - rect.left) * sx;
      let best = 0;
      for (let i = 1; i < xs.length; i++)
        if (Math.abs(xs[i] - px) < Math.abs(xs[best] - px)) best = i;
      let cross = svg.querySelector<SVGLineElement>('.dv2-crosshair');
      if (!cross) {
        cross = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        cross.setAttribute('class', 'dv2-crosshair');
        cross.setAttribute('y1', String(vb.y));
        cross.setAttribute('y2', String(vb.y + vb.height - 28));
        svg.appendChild(cross);
      }
      cross.setAttribute('x1', String(xs[best]));
      cross.setAttribute('x2', String(xs[best]));
      cross.style.display = '';
      show(
        ev.clientX,
        ev.clientY,
        series.map((s) => ({ swatch: s.color, label: s.name, value: s.values[best] ?? '—' })),
        labels[best],
      );
    };
    const onLeave = (ev: PointerEvent) => {
      const el = (ev.target as Element | null)?.closest?.('svg[data-dv2-line]');
      el?.querySelector<SVGLineElement>('.dv2-crosshair')?.style.setProperty('display', 'none');
      hide();
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerleave', onLeave, true);
    document.addEventListener('focusin', (ev) => {
      const m = (ev.target as Element).closest?.('[data-dv2-mark]');
      if (m) {
        const r = m.getBoundingClientRect();
        show(
          r.left + r.width / 2,
          r.top,
          [
            {
              swatch: m.getAttribute('data-swatch') ?? undefined,
              label: m.getAttribute('data-label') ?? '',
              value: m.getAttribute('data-value') ?? '',
            },
          ],
          m.getAttribute('data-head') ?? undefined,
        );
      }
    });
    document.addEventListener('focusout', hide);
    return () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerleave', onLeave, true);
      tip.remove();
    };
  }, []);
  return null;
}
