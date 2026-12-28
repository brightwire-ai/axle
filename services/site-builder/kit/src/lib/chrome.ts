/** Which kit chrome a page shows. Omitted keys stay visible. `false` hides header, footer, title band and dev bar. */
export interface PageChrome {
  header: boolean;
  footer: boolean;
  title: boolean;
  devbar: boolean;
}

const KEYS = ['header', 'footer', 'title', 'devbar'] as const;

export function pageChrome(value: boolean | Partial<PageChrome> | null | undefined): PageChrome {
  if (value === false) return { header: false, footer: false, title: false, devbar: false };
  const flags: PageChrome = { header: true, footer: true, title: true, devbar: true };
  if (value && typeof value === 'object') {
    for (const key of KEYS) if (value[key] === false) flags[key] = false;
  }
  return flags;
}
