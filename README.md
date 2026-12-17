# OpenCyc Graph

A complete ecosystem for ingesting, transforming, interactively exploring, and applying AI to the OpenCyc ontology as a modern Neo4j property graph.

OpenCyc's raw OWL data is historically difficult to read, heavily relying on obscure GUIDs (e.g., `Mx4rvViALpwpEbGdrcN5Y29ycA`) instead of human-readable names. This project solves that with a Python ETL pipeline that translates GUIDs into plain English labels, an Apple-inspired light-mode web explorer and inference engine, a GraphRAG REST API with OpenAPI 3.1 documentation, and a zero-dependency Model Context Protocol (MCP) server for LLM clients.

![OpenCyc Graph Web UI Interface](images/cycgraph-screenshot.jpg)

## Repository Structure

| Path | Description |
| :--- | :--- |
| [`python/`](python/README.md) | Python 3.12+ ETL pipeline (`import_opencyc.py`), `pyproject.toml`, Dockerfile, and unit tests (`python/tests/`). |
| [`web-ui/`](web-ui/README.md) | Node.js 20+/Express 5 backend (`server.js`, `routes/`, `services/`), Apple-inspired Cytoscape.js frontend (`public/index.html`), MCP server (`mcp-server.js`), Dockerfile, and unit tests (`web-ui/test/`). |
| [`export/`](export/README.md) | Output directory for cleaned, English-resolved RDF Turtle (`.ttl`) exports. |
| [`opencyc-src/`](opencyc-src/README.md) | Raw OpenCyc OWL source archives (`.owl.gz`). |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | System architecture, Neo4j schema/index layout, security model, and MCP/GraphRAG integration guide. |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | Automated CI pipeline for Node.js tests, Python unit tests, and security hygiene checks. |
| [`docker-compose.yml`](docker-compose.yml) | Multi-container Neo4j 5 + Web UI stack (configured via `.env`). |

---

## Ecosystem Overview

### 1. Python ETL Importer ([`python/`](python/README.md))
Parses compressed OpenCyc OWL files with `rdflib` and ingests them into Neo4j 5 (or exports cleaned RDF Turtle):
* **Intelligent Resolution:** Translates GUIDs and predicates into readable English names and Neo4j relationship types (`TYPE`, `SUBCLASSOF`, `DISJOINTWITH`, etc.).
* **Data Cleaning:** Strips dead `sw.opencyc.org` URIs from comments, groups synonyms/pluralizations into `alias`, and normalizes Wikipedia links to HTTPS.
* **Automatic Indexing:** Creates the unique `name` constraint, `lowercase_name` range + text indexes, `guid` index, and optional 384-dim cosine vector index (`node_embedding`).
* **Resumable Vector Embeddings:** Supports `--embed`, `--embed-only` (skips OWL re-parsing), and `--skip-existing` (keyset-paginated resumption for interrupted runs).

### 2. Web Explorer & Inference Engine ([`web-ui/`](web-ui/README.md))
* **Apple-Inspired Light UI:** Clean light-mode interface with live concept autocomplete (`⌘K` / `/`), floating canvas toolbar (zoom, fit, live edge-type filter chips, PNG/JSON export), per-node filtered neighbor expansion, `Shift+click` comparison targeting, shareable URL deep-links (`?concept=Dog`), and an Ontology Health & Stats popover.
* **Inference Engine (`/api/inference/*`):** Upward/downward subsumption (`ancestors`, `descendants`), Lowest Common Ancestor (`lca`), Disjointness Contradiction checking (`contradiction`), Property Inheritance (`inheritance`), Jaccard Similarity (`similarity`), Vector k-NN similarity (`similar-vector`), All Shortest Paths (`explain`), and bounded custom multi-hop traversal (`advanced`).
* **Observability & OpenAPI:** Live health checks (`GET /api/health`), cached ontology metrics & embedding coverage (`GET /api/stats`), and an OpenAPI 3.1 spec (`GET /api/openapi.json`).

### 3. GraphRAG Agent API (`/api/agent/graphrag`) & MCP Server
Eight LLM-oriented strategies (all visualizable directly on the canvas from the built-in GraphRAG Sandbox):
* **`resolve`:** Local vector semantic search (`all-MiniLM-L6-v2` via `@xenova/transformers` with LRU caching) and exact/GUID fallback.
* **`subgraph`:** Localized topology translated into natural-language statements with `includeEdges` / `excludeEdges` filtering.
* **`connect`:** Multi-path ontological bridging via Neo4j 5 Quantified Path Patterns.
* **`reason`:** Combined reasoning bundle returning shortest paths, Lowest Common Ancestor, disjointness contradiction status, and taxonomic profiles in one call.
* **`qa_context`:** Single-query semantic retrieval + centrality + key relationships synthesized for LLM prompt injection.
* **`hybrid_search`:** Vector similarity search strictly constrained to descendants of an ancestor concept.
* **`implicit_edges`:** Infers non-materialized disjointness edges inherited from ancestors.
* **`non_monotonic`:** Resolves inherited properties while identifying intermediate subclass overrides.

A zero-dependency stdio **Model Context Protocol (MCP)** server ([`web-ui/mcp-server.js`](web-ui/mcp-server.js)) exposes all eight GraphRAG actions plus ontology stats as native tools for Claude Desktop, Cursor, and other MCP clients.

---

## Quick Start (Docker Compose — Recommended)

### Prerequisites
* Docker & Docker Compose
* Python 3.12+ and [uv](https://github.com/astral-sh/uv) (for running the ETL importer)

### 1. Configure Credentials & Start the Stack
```bash
cp .env.example .env
# Edit .env and set a strong NEO4J_PASSWORD
docker compose up -d
```
This starts:
* **`neo4j`** (`neo4j:5.26-community`) bound to `127.0.0.1:7687` (Bolt) and `127.0.0.1:7474` (Browser)
* **`web-ui`** (`node:22-alpine`, non-root) available at `http://localhost:3000` (waits until Neo4j is healthy)

### 2. Ingest OpenCyc Data
```bash
cd python
export NEO4J_PASSWORD="your-strong-password"
uv sync
uv run import_opencyc.py --neo4j --neo4j-uri bolt://localhost:7687

# Optional: generate 384-dim vector embeddings (resumable if interrupted)
uv run import_opencyc.py --embed-only --skip-existing --neo4j-uri bolt://localhost:7687
```

To stop the stack:
```bash
docker compose down
```

---

## Local Installation (Without Docker)

### Prerequisites
* **Python 3.12+** and [uv](https://github.com/astral-sh/uv)
* **Node.js 20+** (22 LTS recommended)
* **Neo4j 5.x** (required for Vector Indexes, Text Indexes, `elementId()`, and Quantified Path Patterns)

### Step 1: Import the Data
```bash
cd python
export NEO4J_URI="bolt://localhost:7687"
export NEO4J_USER="neo4j"
export NEO4J_PASSWORD="your-strong-password"

uv sync
uv run import_opencyc.py --neo4j
```

### Step 2: Configure & Start the Web UI
```bash
cd web-ui
cp .env.example .env
# Edit .env with your NEO4J_URI, NEO4J_USER, and NEO4J_PASSWORD
npm install
npm start
```
The server prints its local access URL on startup (default port `3000`).

---

## MCP Client Integration

With the Web UI server running, register [`web-ui/mcp-server.js`](web-ui/mcp-server.js) in any MCP-compatible client (e.g., Claude Desktop or Cursor):

```json
{
  "mcpServers": {
    "opencyc-graph": {
      "command": "node",
      "args": ["/absolute/path/to/opencyc-graph/web-ui/mcp-server.js"],
      "env": {
        "OPENCYC_API_URL": "http://127.0.0.1:3000"
      }
    }
  }
}
```

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `NEO4J_URI` | `bolt://localhost:7687` | Neo4j Bolt connection URI |
| `NEO4J_USER` | `neo4j` | Neo4j username |
| `NEO4J_PASSWORD` | *(required)* | Neo4j password (required by Docker Compose and Python importer) |
| `NEO4J_MAX_POOL_SIZE` | `50` | Max Neo4j driver connection pool size |
| `PORT` | `3000` | Web UI HTTP port |
| `HOST` | `0.0.0.0` | Web UI bind interface |
| `CORS_ORIGIN` | *(empty — same-origin)* | Comma-separated allowed CORS origins (or `*`) |
| `RATE_LIMIT_MAX` | `120` | Max API requests per IP per window (`/api/health` exempt) |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window duration in milliseconds |
| `DEBUG` | `false` | Enable verbose API request logging when set to `true` |
| `OPENCYC_API_URL` | `http://127.0.0.1:3000` | Base URL targeted by `web-ui/mcp-server.js` |

---

## Testing & CI

Run the automated test suites locally:
```bash
# Node.js validation, MCP protocol, and frontend XSS tests
cd web-ui && npm test

# Python ETL unit tests
python3 -m unittest discover -s python/tests -v
```
All checks run automatically on pushes and pull requests via [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

---

## License

This project is licensed under the MIT License. Copyright (c) 2026 Andrew Marcum.
