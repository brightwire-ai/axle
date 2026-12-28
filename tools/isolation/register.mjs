import { register } from 'node:module';

register('./ts-js-resolve-hook.mjs', import.meta.url);

const importFlag = `--import=${import.meta.url}`;
const current = process.env.NODE_OPTIONS ?? '';
if (!current.includes(importFlag)) {
  process.env.NODE_OPTIONS = current ? `${current} ${importFlag}` : importFlag;
}
