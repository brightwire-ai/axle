# rag-api

FastAPI and pgvector document retrieval service. The image build installs Python
packages from hashed lockfiles.

## Dependency lockfiles

Direct pins live in `requirements.in` (runtime) and `requirements-dev.in` (tests).
The compiled lockfiles are `requirements.txt` and `requirements-dev.txt`. Each
locked package is an exact version with SHA-256 hashes. Image builds and the
test install in `build.yaml` use `pip install --require-hashes --only-binary=:all:`.

Regenerate both lockfiles on Linux with Python 3.12, matching the service image:

```
python3 -m venv /tmp/rag-api-lock
/tmp/rag-api-lock/bin/pip install --disable-pip-version-check pip-tools==7.7.0
/tmp/rag-api-lock/bin/python lock_requirements.py
```

Edit a direct pin in the `.in` file first, then run the same command. To refresh
every locked package, pass `--upgrade`. To refresh one package, pass
`--upgrade-package NAME`. Commit the updated `.in` files and both lockfiles
together.

Install from a lockfile with:

```
pip install --require-hashes --only-binary=:all: -r requirements-dev.txt
```

## Build and test

```
docker build -t rag-api-local services/rag-api
```

The builder stage installs `requirements-dev.txt` and runs `tests/`. Integration
tests need Postgres with pgvector (`RAG_TEST_DATABASE_URL`); they skip when that
variable is unset.
