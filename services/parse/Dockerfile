# parse: Docling conversion sidecar (services/parse). CPU-only torch, models baked at build time
# (no runtime downloads: pods have no outbound HTTPS), non-root, read-only root compatible (the
# converter writes only to /tmp). Built by cloudbuild.yaml; the test stage runs the API tests and
# the golden conversions offline against the baked models and must pass for the image to exist.
ARG PYTHON_IMAGE=python:3.12-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76

FROM ${PYTHON_IMAGE} AS base
ENV PIP_NO_CACHE_DIR=1 PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    HF_HOME=/opt/models/hf DOCLING_ARTIFACTS_PATH=/opt/models/docling HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 \
    OMP_NUM_THREADS=2
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends libgl1 libglib2.0-0 >/dev/null && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt ./
RUN pip install -q torch==2.14.0 torchvision==0.29.0 --index-url https://download.pytorch.org/whl/cpu \
 && pip install -q -r requirements.txt
RUN HF_HUB_OFFLINE=0 docling-tools models download -o /opt/models/docling >/dev/null \
 && test -d /opt/models/docling/RapidOcr && chmod -R a+rX /opt/models

FROM base AS test
COPY requirements-dev.txt ./
RUN pip install -q -r requirements-dev.txt
COPY app ./app
COPY tests ./tests
RUN PARSE_SKIP_LOAD=1 python -m pytest -q -p no:cacheprovider tests/test_api.py tests/test_ocr_auto.py \
 && PARSE_SKIP_LOAD=0 python -m pytest -q -p no:cacheprovider tests/test_golden.py

FROM base
LABEL org.opencontainers.image.licenses="Apache-2.0"
COPY --from=test /app/app ./app
RUN adduser --disabled-password --gecos "" --uid 1000 axle && chown -R root:root /app && chmod -R a-w /app
ENV HOME=/tmp PARSE_HOST=127.0.0.1 PARSE_PORT=8200
USER 1000:1000
EXPOSE 8200
CMD ["sh", "-c", "exec python -m uvicorn app.main:app --host \"$PARSE_HOST\" --port \"$PARSE_PORT\" --no-server-header --workers 1"]
