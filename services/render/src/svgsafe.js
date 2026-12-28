// SVG output sanitising (fleet-rendering PRD N1 "SVG output sanitized"). Two layers:
//   1. SANITIZE_IN_PAGE runs on the parsed DOM in the measuring page (page JavaScript is off; DevTools evaluates it)
//      and removes active content and every reference that would fetch: scripts, event handlers, foreign frames,
//      non-fragment / non-data hrefs, CSS @import and url() to anything but data: or a fragment.
//   2. assertSvgSafe re-checks the serialised string in Node and fails closed, so a sanitiser gap is a refused
//      render, never an unsafe artifact. Committed website SVGs and Docs/Word rasters come out of this path only.

import { RenderError } from './errors.js';

export const SANITIZE_IN_PAGE = `(svg) => {
  const removeTags = ['script', 'iframe', 'frame', 'object', 'embed', 'audio', 'video', 'portal', 'base', 'meta', 'link', 'animate', 'set', 'animateMotion', 'animateTransform'];
  for (const tag of removeTags) for (const el of [...svg.getElementsByTagName(tag)]) el.remove();
  const okRef = (v) => /^\\s*(#|data:image\\/(png|jpeg|gif|webp);)/i.test(v || '');
  const cleanCss = (css) => String(css)
    .replace(/@import[^;]*;?/gi, '')
    .replace(/url\\(\\s*(['"]?)(.*?)\\1\\s*\\)/gi, (m, q, v) => (/^(#|data:)/i.test(v.trim()) ? m : 'none'));
  for (const el of [svg, ...svg.querySelectorAll('*')]) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) { el.removeAttribute(attr.name); continue; }
      if (name === 'href' || name === 'xlink:href' || name === 'src' || name === 'action' || name === 'formaction') {
        if (!okRef(attr.value)) el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'style') el.setAttribute('style', cleanCss(attr.value));
    }
  }
  for (const style of svg.querySelectorAll('style')) style.textContent = cleanCss(style.textContent);
  return new XMLSerializer().serializeToString(svg);
}`;

const UNSAFE = [
  [/<script[\s>/]/i, 'script element'],
  [/<(?:iframe|frame|object|embed|base|link|meta)[\s>/]/i, 'active element'],
  [/\son[a-z]+\s*=/i, 'event handler attribute'],
  [
    /(?:href|src)\s*=\s*["']\s*(?!#|data:image\/(?:png|jpeg|gif|webp);)[^"']+["']/i,
    'external reference',
  ],
  [/@import/i, 'CSS @import'],
  [/url\(\s*['"]?\s*(?!#|data:)[^)'"]+/i, 'CSS url() to a non-data resource'],
  [/javascript:/i, 'javascript: URL'],
];

export function assertSvgSafe(svg) {
  for (const [re, what] of UNSAFE) {
    if (re.test(svg))
      throw new RenderError(
        500,
        'engine_unavailable',
        `rendered SVG failed the safety check (${what}); refused`,
      );
  }
  return svg;
}
