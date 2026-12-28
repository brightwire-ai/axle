# rag-mcp: the tenant RAG MCP server (stdlib only) as a gateway-pod container, loopback HTTP mode
# (rag_mcp.py --http 127.0.0.1:8096). Non-root, read-only root compatible, digest-pinned base.
ARG PYTHON_IMAGE=python:3.12-slim@sha256:2f17fc044b579bab302c2e8054d3a686e2cb9a83de48e70534b94cd8ebbe06a9
FROM ${PYTHON_IMAGE} AS test
WORKDIR /app
COPY rag_mcp.py ./
COPY tests ./tests
RUN python -m unittest discover -s tests -p 'test_*.py' -q

FROM ${PYTHON_IMAGE}
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 HOME=/tmp
COPY --from=test /app/rag_mcp.py ./
RUN adduser --disabled-password --gecos "" --uid 1000 axle && chown -R root:root /app && chmod -R a-w /app
USER 1000:1000
EXPOSE 8096
ENTRYPOINT ["python", "/app/rag_mcp.py"]
CMD ["--http", "127.0.0.1:8096"]
