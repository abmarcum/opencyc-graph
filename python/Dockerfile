FROM ghcr.io/astral-sh/uv:0.6 AS uv_bin

FROM python:3.12-slim

# Copy pinned uv binary from official image instead of piping curl to sh
COPY --from=uv_bin /uv /uvx /usr/local/bin/

RUN useradd --create-home --shell /bin/bash appuser

WORKDIR /app

# Copy dependency definitions and sync them
COPY pyproject.toml ./
RUN uv sync --no-dev

# Copy the importer script
COPY import_opencyc.py ./
RUN chown -R appuser:appuser /app

USER appuser

# Set default command to show help (users can override with --neo4j, etc.)
ENTRYPOINT ["uv", "run", "import_opencyc.py"]
CMD ["--help"]
