#!/usr/bin/env bash
# twenty-local-storage stays unbound unless twenty.storage.volumeName names a restored PV.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
render > "$out"
python3 - "$out" <<'PY' || fail "default claim must not set volumeName"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "PersistentVolumeClaim"]
assert len(docs) == 1
assert docs[0]["metadata"]["name"] == "twenty-local-storage"
spec = docs[0]["spec"]
assert "volumeName" not in spec, spec
assert spec["storageClassName"] == "standard-rwo"
assert spec["accessModes"] == ["ReadWriteOnce"]
print("default claim omits volumeName")
PY

render --set twenty.storage.volumeName=bw-twenty-local-restored-20261118 > "$out"
python3 - "$out" <<'PY' || fail "restored volume name"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "PersistentVolumeClaim"]
spec = docs[0]["spec"]
assert spec["volumeName"] == "bw-twenty-local-restored-20261118", spec
assert spec["storageClassName"] == "standard-rwo"
assert spec["accessModes"] == ["ReadWriteOnce"]
print("restored volume name rendered")
PY

render --set twenty.storage.volumeName= > "$out"
python3 - "$out" <<'PY' || fail "empty volumeName must be omitted"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "PersistentVolumeClaim"]
spec = docs[0]["spec"]
assert "volumeName" not in spec, spec
print("empty volumeName omitted")
PY
rm -f "$out"
pass
