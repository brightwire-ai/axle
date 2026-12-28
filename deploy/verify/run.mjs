#!/usr/bin/env node
// Run deploy-verify checks for one manifest card, or for the e2e-standard set.
// Writes RESULT.json files and SUMMARY.md. Does not post anywhere.

import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { main } from './lib/runner.mjs';

export function spawnExec(bin, args, { timeoutMs = 180000, cwd } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const take = (prev, chunk) => (prev + chunk.toString('utf8')).slice(-200000);
    child.stdout.on('data', (chunk) => {
      stdout = take(stdout, chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr = take(stderr, chunk);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      if (err && err.code === 'ENOENT')
        resolve({ missing: true, code: 127, stdout: '', stderr: '' });
      else
        resolve({
          missing: false,
          code: 127,
          stdout: '',
          stderr: String(err?.message || 'command failed'),
        });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ missing: false, code: code ?? 1, stdout, stderr });
    });
  });
}

export async function liveFetch(url, opts = {}) {
  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers: opts.headers,
    body: opts.body,
    redirect: opts.redirect || 'manual',
    signal: AbortSignal.timeout(opts.timeoutMs || 15000),
  });
  const body = await res.text();
  return {
    status: res.status,
    body: body.slice(0, 100000),
    location: res.headers.get('location') || '',
  };
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === entry) {
  const code = await main(process.argv.slice(2), { exec: spawnExec, fetch: liveFetch });
  process.exit(code);
}
