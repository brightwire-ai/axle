import DocFreshness from '@theme/DocItem/Freshness';
import Content from '@theme-original/DocItem/Content';
// biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
import React from 'react';

export default function DocItemContent(props) {
  return (
    <>
      <DocFreshness />
      <Content {...props} />
    </>
  );
}
