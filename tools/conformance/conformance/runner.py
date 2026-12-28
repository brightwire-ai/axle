"""External commands for the checks: kubectl, helm, az, gcloud and bash, never anything else.

Every command runs with a timeout, its argv and output pass through redact() before they reach the run log, and
stdin carries anything secret (a pod script, a token for a probe) so it never sits in argv. Tests replace
SubprocessRunner with a fake that answers argv patterns (tests/fakes.py).
"""

import os
import re
import shutil
import subprocess
import threading
import time

# Credential-shaped strings never reach the log or the report (same families as tools/migrate/lib/redact.py).
_SECRET_RES = [
    re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]{8,}"),
    re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
    re.compile(r"ya29\.[A-Za-z0-9._-]{10,}"),
    re.compile(r"sk-[A-Za-z0-9_-]{12,}"),
    # key = value pairs whose value looks like a credential (12+ characters with a digit), not prose like "TOKEN: denied"
    re.compile(
        r'(?i)((?:api[_-]?key|token|secret|password|passwd|client_secret|access_token|authorization)["\']?\s*[:=]\s*["\']?)(?=[^\s"\',}]*\d)[^\s"\',}]{12,}'
    ),
    re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"xox[abprs]-[A-Za-z0-9-]{10,}"),
    re.compile(
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"
    ),
]


def redact(text, extra=()):
    """Replace credential-shaped substrings (and any known secret value in `extra`) with [REDACTED]."""
    s = str(text)
    for v in extra:
        if v and len(v) >= 6:
            s = s.replace(v, "[REDACTED]")
    for rx in _SECRET_RES:
        s = rx.sub(
            lambda m: (m.group(1) if m.groups() and m.group(1) else "") + "[REDACTED]",
            s,
        )
    return s


class CmdResult:
    def __init__(self, argv, rc, out, err, seconds=0.0):
        self.argv = list(argv)
        self.rc = rc
        self.out = out
        self.err = err
        self.seconds = seconds

    @property
    def ok(self):
        return self.rc == 0

    def brief(self, n=300):
        """One redacted line about the failure (stderr first), for evidence."""
        text = (self.err or self.out or "").strip().replace("\n", " ")
        return redact(text)[:n]


class SubprocessRunner:
    """Runs real binaries. `which` decides check requirements; `spawn` is for kubectl port-forward only."""

    def __init__(self, log=None, env=None):
        self.log = log or (lambda line: None)
        self.env = dict(os.environ if env is None else env)
        self._lock = threading.Lock()

    def which(self, name):
        return shutil.which(name, path=self.env.get("PATH"))

    def run(self, argv, input=None, timeout=60, env=None):
        t0 = time.monotonic()
        e = dict(self.env)
        e.update(env or {})
        try:
            p = subprocess.run(
                argv,
                input=input,
                capture_output=True,
                text=True,
                timeout=max(1, timeout),
                env=e,
            )
            res = CmdResult(
                argv, p.returncode, p.stdout, p.stderr, time.monotonic() - t0
            )
        except subprocess.TimeoutExpired:
            res = CmdResult(
                argv,
                124,
                "",
                f"timed out after {int(timeout)} s",
                time.monotonic() - t0,
            )
        except FileNotFoundError:
            res = CmdResult(
                argv, 127, "", f"{argv[0]}: not found", time.monotonic() - t0
            )
        with self._lock:
            self.log(
                f"$ {redact(' '.join(argv))}  -> rc={res.rc} ({res.seconds:.1f} s)"
            )
            if res.rc != 0 and res.err:
                self.log("  " + redact(res.err.strip())[:600])
        return res

    def spawn(self, argv, env=None):
        e = dict(self.env)
        e.update(env or {})
        self.log(f"$ {redact(' '.join(argv))} &")
        return subprocess.Popen(
            argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=e
        )
