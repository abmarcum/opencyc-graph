FROM python:3.11-slim

# Install system dependencies required for uv and network requests
RUN apt-get update && apt-get install -y curl && rm -rf /var/lib/apt/lists/*

# Install uv (Astral's fast Python package manager)
RUN curl -LsSf https://astral.sh/uv/install.sh | sh
ENV PATH="/root/.local/bin:${PATH}"

WORKDIR /app

# Copy dependency definitions and sync them
COPY pyproject.toml .
RUN uv sync

# Copy the script
COPY import_opencyc.py .

# Set default command to show help (users can override with --neo4j, etc.)
ENTRYPOINT ["uv", "run", "import_opencyc.py"]
CMD ["--help"]
