import { useDoc } from '@docusaurus/plugin-content-docs/client';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import { freshness, sourceDate } from '@site/src/theme/freshness';
// biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
import React, { useEffect, useState } from 'react';

/**
 * Badge for the page `changed` (or `updated`) front matter.
 * The first paint uses the build instant from site config so server HTML and
 * hydration agree. After mount, the same rule runs against the render clock
 * so a page can become stale without a rebuild.
 */
export default function DocFreshness() {
  const { frontMatter } = useDoc();
  const { siteConfig } = useDocusaurusContext();
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const builtAt = siteConfig.customFields && siteConfig.customFields.builtAt;
  const [now, setNow] = useState(builtAt);
  useEffect(() => {
    setNow(new Date());
  }, []);

  const state = freshness(sourceDate(frontMatter), now);
  if (!state) return null;

  return (
    <div className="theme-doc-freshness">
      <time
        dateTime={state.iso}
        className="badge badge--secondary"
        data-freshness-changed={state.label}
      >
        {`Changed ${state.label}`}
      </time>
      {state.stale ? (
        <span className="badge badge--warning" role="status" data-freshness="stale">
          {`Stale: last changed more than ${state.staleAfterDays} days ago`}
        </span>
      ) : null}
    </div>
  );
}
