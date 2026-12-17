# OpenCyc Graph

An end-to-end ecosystem for transforming the OpenCyc ontology into a readable Neo4j 5 property graph with an interactive web visualizer, symbolic inference engine, GraphRAG REST API, and Model Context Protocol (MCP) server.

OpenCyc's raw OWL files rely on opaque GUIDs (e.g., `Mx4rvViALpwpEbGdrcN5Y29ycA`). OpenCyc Graph translates them into plain English concepts and relationships so both humans and AI agents can explore, query, and reason over the knowledge graph.

![OpenCyc Graph Web UI Interface](images/cycgraph-screenshot.jpg)

## Key Capabilities

* **Python ETL Importer**: Parses OpenCyc `.owl.gz` archives into Neo4j 5 (with automatic constraints, text/GUID/vector indexes, and resumable `all-MiniLM-L6-v2` embeddings) or clean RDF Turtle exports.
* **Interactive Web Explorer**: Apple-inspired light-mode Cytoscape.js UI with live concept autocomplete (`⌘K`), floating canvas controls (zoom, fit, live edge filters, PNG/JSON export), `Shift+click` comparison targeting, shareable deep-links, and live ontology health/stats.
* **Inference & GraphRAG API**: Express 5 backend exposing symbolic inference (`/api/inference/*`), eight GraphRAG agent strategies (`/api/agent/graphrag` including combined `reason`), and a live OpenAPI 3.1 spec (`/api/openapi.json`).
* **MCP Server**: Zero-dependency stdio MCP adapter (`web-ui/mcp-server.js`) exposing OpenCyc GraphRAG tools directly to Claude Desktop, Cursor, and other MCP clients.

## Quick Start (Docker Compose)

Requires Docker, Python 3.12+, and [uv](https://github.com/astral-sh/uv).

```bash
# 1. Configure NEO4J_PASSWORD and start Neo4j 5 + Web UI
cp .env.example .env
docker compose up -d

# 2. Ingest OpenCyc into Neo4j
cd python
export NEO4J_PASSWORD="your-strong-password"
uv sync
uv run import_opencyc.py --neo4j --neo4j-uri bolt://localhost:7687
```

Open **`http://localhost:3000`** to explore the graph. Run `docker compose down` to stop the stack.

## Documentation

| Guide | What It Covers |
| :--- | :--- |
| **[Architecture & Integration](docs/ARCHITECTURE.md)** | System diagram, Neo4j indexes & query design, security model, and MCP/OpenAPI integration |
| **[Web UI, API & MCP Server](web-ui/README.md)** | Local setup, UI shortcuts & deep-links, full REST & GraphRAG API reference, MCP client config, and environment variables |
| **[Python ETL Importer](python/README.md)** | CLI flags, resumable `--embed-only --skip-existing` embeddings, Neo4j data model, and Python tests |
| **[RDF Turtle Exports](export/README.md)** | Generating and querying cleaned `.ttl` ontology exports |
| **[OpenCyc Source Data](opencyc-src/README.md)** | Background and checksums for the upstream OpenCyc OWL archives |

## Testing & CI

```bash
cd web-ui && npm test                            # Node.js validation, MCP, and XSS tests
python3 -m unittest discover -s python/tests -v  # Python ETL unit tests
```

Automated checks run via [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

## License

Licensed under the [MIT License](LICENSE.txt). Copyright (c) 2026 Andrew Marcum.
