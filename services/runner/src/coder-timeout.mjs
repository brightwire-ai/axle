// How long the coder may run inside a job. The job timeout itself is unchanged.
// Reserve 90s for the runner to finish, plus 360s when VERIFY contains a command
// the runner will execute. The reserve is at most half the job, and the coder
// always gets at least 60s.
import { parseVerifyCommand } from './verify-commands.mjs';

const DEFAULT_JOB_SECONDS = 1800;
const FINISH_RESERVE_MS = 90_000;
const VERIFY_COMMAND_RESERVE_MS = 360_000;
const MIN_CODER_MS = 60_000;

/** Milliseconds the coder may run before the runner reserves time to finish. */
export function coderTimeoutMs(timeoutSeconds, verifyLines) {
  const given = Number(timeoutSeconds);
  const jobMs = (Number.isFinite(given) && given > 0 ? given : DEFAULT_JOB_SECONDS) * 1000;
  const hasCommand =
    Array.isArray(verifyLines) &&
    verifyLines.some((line) => parseVerifyCommand(line).kind === 'command');
  const reserveMs = Math.min(
    FINISH_RESERVE_MS + (hasCommand ? VERIFY_COMMAND_RESERVE_MS : 0),
    jobMs / 2,
  );
  return Math.max(MIN_CODER_MS, jobMs - reserveMs);
}
