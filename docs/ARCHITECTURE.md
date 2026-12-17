# Architecture & Integration Guide

## System Overview

OpenCyc Graph separates offline ontology ingestion from low-latency graph exploration, symbolic reasoning, and AI agent workflows:

```mermaid
flowchart LR
    OWL["opencyc-src/*.owl.gz"] --> ETL["python/import_opencyc.py"]
    ETL -->|"Batched UNWIND + Indexes"| NEO4J["Neo4j 5 (:CycConcept)"]
    ETL -->|"--rdf / --all"| TTL["export/*.ttl"]
    ETL -->|"--embed / --embed-only"| NEO4J

    NEO4J <-->|"Bolt (READ sessions)"| API["web-ui/server.js (Express 5)"]
    API <-->|"all-MiniLM-L6-v2 (LRU cache)"| EMB["services/embedder.js"]

    BROWSER["Web Explorer (Cytoscape.js)"] <-->|"HTTP/JSON"| API
    MCP["web-ui/mcp-server.js (stdio JSON-RPC 2.0)"] <-->|"HTTP/JSON"| API
    LLM["LLM Clients (Claude, Cursor, Gemini)"] <-->|"MCP Tools"| MCP
```

---

## Query & Indexing Design

All backend routes resolve incoming concept strings once via [`web-ui/services/neo4j.js`](../web-ui/services/neo4j.js) (`resolveConcept`), then bind subsequent graph traversals directly via `elementId(n)` (`NodeByElementIdSeek`, O(1)):

1. **Fast Path**: Indexed lookup on `:CycConcept(name)` (unique constraint) or `:CycConcept(lowercase_name)` (range index).
2. **Fallback Path**: Indexed lookup on `:CycConcept(guid)` (range index) or legacy `id`.
3. **Autocomplete & Substring Search**:
   - `GET /api/explore/suggest` uses `STARTS WITH` on `lowercase_name` (index prefix seek) with a bounded `CONTAINS` fallback.
   - `POST /api/explore` uses Neo4j 5's `TEXT INDEX` (`cyc_lowercase_name_text`) for `CONTAINS` searches and `CALL { WITH n OPTIONAL MATCH ... LIMIT }` to cap neighbor fan-out per node.
4. **Payload Efficiency**:
   - `stripInternalNodeProps()` removes the 384-float `embedding` vector from every graph response (cutting payload size by ~85–95%).
   - `GET /api/inference/similar-vector` reuses the node's persisted `n.embedding` when available instead of re-running local neural inference.
5. **Embedding Concurrency**:
   - [`web-ui/services/embedder.js`](../web-ui/services/embedder.js) caches the initialization Promise (preventing duplicate ONNX model loads under concurrent startup traffic) and maintains a 500-entry LRU cache of normalized 384-dim vectors.

### Neo4j Indexes Created by `import_opencyc.py`

| Name | Type | Target | Purpose |
| :--- | :--- | :--- | :--- |
| `cyc_concept_name` | `UNIQUE` Constraint | `(:CycConcept).name` | Fast `MERGE` ingestion, exact lookup, keyset pagination |
| `cyc_lowercase_name` | Range Index | `(:CycConcept).lowercase_name` | Case-insensitive exact & `STARTS WITH` autocomplete |
| `cyc_lowercase_name_text` | Text Index | `(:CycConcept).lowercase_name` | Fast `CONTAINS` substring search |
| `cyc_concept_guid` | Range Index | `(:CycConcept).guid` | OpenCyc GUID (`Mx4...`) lookups |
| `node_embedding` | Vector Index (384, cosine) | `(:CycConcept).embedding` | Semantic k-NN, `resolve`, `qa_context`, `hybrid_search` |

---

## Security Model

* **Cypher Injection Prevention**:
  * All user values are bound via Cypher parameters (`$param`).
  * Dynamic relationship types (`edgeTypes`, `includeEdges`) are validated against `^[A-Za-z_][A-Za-z0-9_]*$` via [`web-ui/services/validation.js`](../web-ui/services/validation.js) and `insert_edges_batch()` in [`python/import_opencyc.py`](../python/import_opencyc.py).
  * Traversal depths (`maxHops`, `depth`) and pagination bounds (`skip`, `limit`) are strictly parsed as bounded integers (`maxHops` capped at `10`, `depth` capped at `2`).
  * All web API Neo4j sessions open in `READ` access mode (`neo4j.session.READ`).
* **HTTP & Browser Hardening**:
  * [`web-ui/server.js`](../web-ui/server.js) sets Content Security Policy, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Permissions-Policy`, disables `x-powered-by`, bounds JSON bodies to `100kb`, restricts CORS to same-origin by default, and enforces per-IP rate limiting.
  * [`web-ui/public/index.html`](../web-ui/public/index.html) escapes all untrusted strings before DOM insertion, validates external links (`http:`/`https:` only) with `rel="noopener noreferrer"`, and delegates click events via `data-*` attributes instead of inline JS interpolation.
* **Secrets & Containers**:
  * No default passwords are hardcoded in source code or Dockerfiles; credentials are injected via `.env` / environment variables.
  * Both Dockerfiles run as non-root users (`node` on `node:22-alpine`, `appuser` on `python:3.12-slim`), and `docker-compose.yml` binds Neo4j ports to `127.0.0.1` with `no-new-privileges:true` on `web-ui`.

---

## AI Agent Integration (OpenAPI & MCP)

### OpenAPI 3.1
Fetch the live machine-readable schema at:
```bash
curl http://localhost:3000/api/openapi.json
```

### Model Context Protocol (MCP)
[`web-ui/mcp-server.js`](../web-ui/mcp-server.js) speaks newline-delimited JSON-RPC 2.0 over `stdio` (`protocolVersion: "2024-11-05"`) and proxies tool calls to `OPENCYC_API_URL`:

| MCP Tool | Backend Target | Use Case |
| :--- | :--- | :--- |
| `opencyc_resolve` | `POST /api/agent/graphrag` (`resolve`) | Ground free-text terms into canonical OpenCyc concepts |
| `opencyc_subgraph` | `POST /api/agent/graphrag` (`subgraph`) | Fetch local facts around a concept as natural-language sentences |
| `opencyc_connect` | `POST /api/agent/graphrag` (`connect`) | Explain multi-hop relationships between two concepts |
| `opencyc_reason` | `POST /api/agent/graphrag` (`reason`) | Full comparison bundle (paths, LCA, contradictions, ancestors) |
| `opencyc_qa_context` | `POST /api/agent/graphrag` (`qa_context`) | Synthesize a prompt-ready context block for a question |
| `opencyc_hybrid_search` | `POST /api/agent/graphrag` (`hybrid_search`) | Vector search constrained to descendants of a class |
| `opencyc_implicit_edges` | `POST /api/agent/graphrag` (`implicit_edges`) | Infer inherited `DISJOINT_WITH` edges |
| `opencyc_non_monotonic` | `POST /api/agent/graphrag` (`non_monotonic`) | Inherited traits with subclass override detection |
| `opencyc_stats` | `GET /api/stats` | Check ontology size and vector index coverage |
