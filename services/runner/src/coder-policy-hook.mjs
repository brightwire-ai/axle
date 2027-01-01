#!/usr/bin/env node
// Claude Code PreToolUse hook. Reads the frozen policy file (argv[2]) and the
// tool call on stdin. A missing or unreadable policy file denies the call.
// Exit 0 with no JSON leaves the previous permission path unchanged. A JSON
// permissionDecision of allow or deny is the coder policy.
import fs from 'node:fs';
import { classifyCoderBash, verifyTestChecks } from './coder-policy.mjs';

function emit(decision, reason) {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        permissionDecisionReason: reason,
      },
    })}\n`,
  );
}

const policyPath = process.argv[2];
if (!policyPath) {
  emit('deny', 'coder policy file is missing');
  process.exit(0);
}
let policy;
try {
  policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
} catch (err) {
  const missing = err && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
  emit('deny', missing ? 'coder policy file is missing' : 'coder policy file is unreadable');
  process.exit(0);
}
let input = '';
try {
  input = fs.readFileSync(0, 'utf8');
} catch {
  process.exit(0);
}
let body;
try {
  body = JSON.parse(input);
} catch {
  process.exit(0);
}
const tool = body?.tool_name || body?.toolName;
if (tool && tool !== 'Bash') process.exit(0);
const command = body?.tool_input?.command ?? body?.tool_input?.cmd;
if (typeof command !== 'string') process.exit(0);
const decision = classifyCoderBash(command, policy);
if (decision.decision === 'passthrough') process.exit(0);
if (decision.decision === 'allow' && !verifyTestChecks(decision.checks)) {
  emit('deny', 'a declared test command changed after the run started');
  process.exit(0);
}
emit(decision.decision, decision.reason);
