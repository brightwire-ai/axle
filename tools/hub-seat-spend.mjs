#!/usr/bin/env node
// 48-hour gateway seat table: hub-agents and each spoke's tenant-<slug> key.
//
//   CONTROL_API_URL=https://control-api.platform.svc:8080 CONTROL_API_TOKEN=... node tools/hub-seat-spend.mjs
//   node tools/hub-seat-spend.mjs --file spend.json
//
// Reads GET /api/fleet/spend?since=48h (spend logs, not the daily aggregate) and prints
// tenant x seat x model, then tenant x job x seat. Chat, runner, and reviewer keys are
// not in this table. See docs/runbooks/tenant-spend.md.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const money = (n) => (Number(n) || 0).toFixed(6);
const cell = (v) => String(v ?? '').replace(/\|/g, '/');

export function formatHubSeatReadout(body) {
  const seats = Array.isArray(body?.seats) ? body.seats : [];
  const jobs = Array.isArray(body?.jobs) ? body.jobs : [];
  const lines = [];
  lines.push(
    `# gateway seats ${body?.window || '48h'}  ${body?.since || '?'} .. ${body?.until || '?'}`,
  );
  lines.push('');
  lines.push(`source: ${body?.source || '?'}; truncated: ${Boolean(body?.truncated)}`);
  if (body?.notes?.persona) lines.push(body.notes.persona);
  lines.push('');
  lines.push('| tenant | persona | model | spend_usd | requests | tokens |');
  lines.push('| --- | --- | --- | ---: | ---: | ---: |');
  if (!seats.length) lines.push('| (none) |  |  |  |  |  |');
  for (const seat of seats) {
    const models =
      Array.isArray(seat.models) && seat.models.length
        ? seat.models
        : [{ model: '', spendUsd: seat.spendUsd, requests: seat.requests, tokens: seat.tokens }];
    for (const model of models) {
      lines.push(
        `| ${cell(seat.tenant)} | ${cell(seat.persona)} | ${cell(model.model)} | ${money(model.spendUsd)} | ${model.requests ?? 0} | ${model.tokens ?? 0} |`,
      );
    }
  }
  lines.push('');
  lines.push('| tenant | job | persona | spend_usd | requests | tokens |');
  lines.push('| --- | --- | --- | ---: | ---: | ---: |');
  if (!jobs.length) lines.push('| (none) |  |  |  |  |  |');
  for (const job of jobs) {
    lines.push(
      `| ${cell(job.tenant)} | ${cell(job.job)} | ${cell(job.persona)} | ${money(job.spendUsd)} | ${job.requests ?? 0} | ${job.tokens ?? 0} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

async function load() {
  const fileFlag = process.argv.indexOf('--file');
  if (fileFlag !== -1) return JSON.parse(readFileSync(process.argv[fileFlag + 1], 'utf8'));
  const base = String(process.env.CONTROL_API_URL || '').replace(/\/$/, '');
  const token = process.env.CONTROL_API_TOKEN || '';
  if (!base || !token) {
    console.error('Set CONTROL_API_URL and CONTROL_API_TOKEN, or pass --file <spend.json>.');
    process.exit(2);
  }
  const res = await fetch(`${base}/api/fleet/spend?since=48h`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`GET /api/fleet/spend?since=48h answered ${res.status}`);
    console.error(text.slice(0, 500));
    process.exit(1);
  }
  return JSON.parse(text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const body = await load();
  process.stdout.write(formatHubSeatReadout(body));
}
