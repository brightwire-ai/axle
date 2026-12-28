// Source citations in a PR body (wiki pages, planning documents): what a reviewer checks the text
// against and what the runner policy `requireSources` demands before a Job exists. Shared by
// reviews.js and runners.js (kept apart from both so neither imports the other).
//
// Recognised forms:
//   owner/repo#N            a pull request in any repository
//   #N, PR #N               a pull request in `defaultRepo`
//   ADR-00N                 an architecture decision record
//   docs/status/<file>.md   a dated status note
//   owner/repo:path/file.ext  a file read through GET /api/repos (planning research); `@ref` optional
//                           (owner/repo@main:docs/x.md)

export const MAX_SOURCES = 40;

export function extractSources(body, { defaultRepo = '' } = {}) {
  const text = String(body || '');
  const out = [];
  const seen = new Set();
  const push = (x) => {
    const k = `${x.kind}|${x.repo || ''}|${x.number || ''}|${x.path || ''}|${x.ref}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(x);
    }
  };
  for (const m of text.matchAll(/(?<![\w/])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)/g))
    push({ kind: 'pr', repo: m[1], number: Number(m[2]), ref: `${m[1]}#${m[2]}` });
  for (const m of text.matchAll(/(?<![\w/#])(?:PR\s*)?#(\d+)\b/g))
    if (defaultRepo)
      push({ kind: 'pr', repo: defaultRepo, number: Number(m[1]), ref: `${defaultRepo}#${m[1]}` });
  for (const m of text.matchAll(/\bADR-(\d{3})\b/g)) push({ kind: 'adr', ref: `ADR-${m[1]}` });
  for (const m of text.matchAll(/docs\/status\/[A-Za-z0-9_.-]+\.md/g))
    push({ kind: 'status', ref: m[0] });
  for (const m of text.matchAll(
    /(?<![\w/])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:@([A-Za-z0-9._/-]{1,100}))?:((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,10})\b/g,
  )) {
    if (/^https?$/i.test(m[1].split('/')[0])) continue;
    push({
      kind: 'file',
      repo: m[1],
      path: m[3],
      gitRef: m[2] || null,
      ref: `${m[1]}${m[2] ? `@${m[2]}` : ''}:${m[3]}`,
    });
  }
  return out.slice(0, MAX_SOURCES);
}
