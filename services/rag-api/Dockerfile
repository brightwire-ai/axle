# rag-api: FastAPI + pgvector tenant RAG service. Non-root, read-only root
# compatible (writes nothing), digest-pinned base. Built by cloudbuild.yaml.
ARG PYTHON_IMAGE=python:3.12-slim@sha256:2f17fc044b579bab302c2e8054d3a686e2cb9a83de48e70534b94cd8ebbe06a9
FROM ${PYTHON_IMAGE} AS build
WORKDIR /app
COPY requirements.txt requirements-dev.txt ./
RUN pip install --no-cache-dir --prefix=/install --require-hashes --only-binary=:all: -r requirements-dev.txt
COPY app ./app
COPY requirements.in requirements-dev.in build.yaml Dockerfile ./
COPY tests ./tests
ENV PYTHONPATH=/install/lib/python3.12/site-packages
RUN python -m pytest -q tests

FROM ${PYTHON_IMAGE}
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PORT=8100 HOME=/tmp
COPY requirements.txt ./
RUN pip install --no-cache-dir --require-hashes --only-binary=:all: -r requirements.txt && rm -rf /root/.cache
COPY app ./app
RUN adduser --disabled-password --gecos "" --uid 1000 axle && chown -R root:root /app && chmod -R a-w /app
USER 1000:1000
EXPOSE 8100
CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8100", "--no-server-header"]
