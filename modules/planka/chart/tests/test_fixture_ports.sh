#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
python3 - "${CHART_DIR}/tests/fake_planka_sm.py" <<'PY'
import subprocess, sys, urllib.request
processes = []
try:
    for _ in range(3):
        processes.append(subprocess.Popen([sys.executable, sys.argv[1], '0'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True))
    ports = [int(p.stdout.readline().strip().split()[-1]) for p in processes]
    assert 0 not in ports and len(set(ports)) == 3, ports
    for port in ports:
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/__state', timeout=2) as response:
            assert response.status == 200
finally:
    for p in processes:
        p.terminate()
        p.wait(timeout=3)
PY
pass
