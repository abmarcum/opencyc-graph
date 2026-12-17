# OpenCyc Web UI, Inference Engine, GraphRAG API & MCP Server

This directory contains the Node.js 20+/Express 5 backend (`server.js`, `routes/`, `services/`), the Apple-inspired Cytoscape.js frontend (`public/index.html`), the Model Context Protocol stdio server (`mcp-server.js`), and the automated test suite (`test/`).

---

## Setup & Running

### Prerequisites
* **Node.js 20+** (22 LTS recommended)
* **Neo4j 5.x** populated by [`../python/import_opencyc.py`](../python/README.md)

### Installation & Configuration
1. Install dependencies:
```bash
npm install
```
2. Configure environment variables by copying `.env.example` to `.env`:
```bash
cp .env.example .env
# Edit .env and set NEO4J_URI, NEO4J_USER, and NEO4J_PASSWORD
```
3. Run the server, MCP adapter, or tests:
```bash
# Start Express API & Web UI
npm start

# Start the stdio MCP server (targets OPENCYC_API_URL, default http://127.0.0.1:3000)
npm run mcp

# Run unit tests (Node built-in test runner)
npm test
```

*The frontend uses relative paths for all API calls, making it compatible out-of-the-box behind a reverse proxy (e.g., NGINX) or mounted on a subpath.*

---

## Visual Explorer (`public/index.html`)

An Apple-inspired light-mode Single Page Application (SPA) built with Cytoscape.js and Vanilla CSS:
* **Live Concept Autocomplete**: Debounced prefix/substring autocomplete (`GET /api/explore/suggest`) across Search, Targeted Analysis, Expert Inference, and GraphRAG inputs.
* **Floating Canvas Toolbar**: Zoom In/Out, Fit View, Show All (clears isolation/filters), live **Edge-Type filter chips**, **PNG snapshot** & **JSON subgraph** export, and a live **Ontology Health & Stats** popover.
* **Per-Node Filtered Expansion**: Selected node cards include **Expand +** (paginated neighbor loading with an optional edge-type filter), **Set Target**, **Share** (copies deep-link URL), and **Hide**.
* **Visual GraphRAG**: Any GraphRAG Sandbox query returning `graphNodes` enables a **"Visualize in Graph"** button to load and highlight the results directly on the canvas.

### Keyboard Shortcuts & URL Deep-Linking
| Shortcut / URL | Action |
| :--- | :--- |
| `⌘K` / `Ctrl+K` or `/` | Focus and select the concept search box |
| `Esc` | Dismiss autocomplete, popovers, or open modals |
| `Double-click` node | Expand node connections |
| `Shift+click` node | Set node as the Targeted Analysis comparison target |
| `?concept=Dog` | Open and focus a concept directly on load |
| `?source=Dog&target=Cat&mode=explain` | Load two concepts and run `explain`, `lca`, `contradiction`, or `similarity` automatically |

---

## REST API Reference

Live OpenAPI 3.1.0 documentation is served at **`GET /api/openapi.json`**.

### System & Exploration
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Neo4j connectivity check, latency, and uptime (exempt from rate limiting) |
| `GET` | `/api/stats` | Cached (60s) concept count, relationship count, vector embedding coverage `%`, and top 12 relationship types (`?refresh=true` bypasses cache) |
| `GET` | `/api/openapi.json` | OpenAPI 3.1.0 specification |
| `GET` | `/api/explore/suggest?q=&limit=8` | Fast indexed prefix/substring autocomplete suggestions |
| `POST` | `/api/explore` | Search (`searchTerm`, `useVector`), expand (`name`, optional `edgeTypes`), or browse (`skip`, `limit`); strips heavy `embedding` arrays from responses |

### Inference Engine (`/api/inference`)
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/inference/ancestors?concept=` | Upward subsumption (up to 5 hops) |
| `GET` | `/api/inference/descendants?concept=` | Downward subsumption (up to 5 hops) |
| `GET` | `/api/inference/explain?source=&target=` | All shortest paths proof (up to 4 hops) |
| `GET` | `/api/inference/lca?source=&target=` | Lowest Common Ancestor (excluding trivial top-level roots) |
| `GET` | `/api/inference/contradiction?source=&target=` | Checks ancestor hierarchies for `DISJOINTWITH` contradictions |
| `GET` | `/api/inference/inheritance?concept=` | Inherited non-taxonomic properties from ancestors |
| `GET` | `/api/inference/similarity?source=&target=` | Pure-Cypher Jaccard similarity across ancestor sets (`0.0–1.0`) |
| `GET` | `/api/inference/similar-vector?concept=` | Vector k-NN semantic neighbors (reuses stored `n.embedding` when present) |
| `POST` | `/api/inference/advanced` | Bounded custom traversal (`mode`: `discovery`\|`proof`, `direction`: `outgoing`\|`incoming`\|`bidirectional`, `edgeTypes`, `maxHops`: `1–10`) |

---

## GraphRAG Agent API (`POST /api/agent/graphrag`)

A unified, case-insensitive JSON endpoint for LLM tool-calling workflows supporting **eight** actions. Every action returns a `graphNodes` array alongside its structured payload for optional graph visualization.

#### A. Entity Resolution (`resolve`)
Uses `@xenova/transformers` (`Xenova/all-MiniLM-L6-v2` with LRU caching) locally in Node to query Neo4j's vector index, falling back to exact/GUID lookup.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "resolve",
    "params": { "text": "Quarterback", "useVector": true, "threshold": 0.4 }
  }'
```

#### B. Knowledge Subgraph Extraction (`subgraph`)
Extracts local topology (`depth`: `1–2`, `limit`: `1–200`), translates triplets into natural-language sentences, and supports `includeEdges` and `excludeEdges`.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "subgraph",
    "params": {
      "entityId": "Football Quarterback",
      "depth": 1,
      "limit": 25
    }
  }'
```

#### C. Concept Bridging (`connect`)
Discovers up to 3 shortest logical paths between two concepts using Neo4j 5 Quantified Path Patterns.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "connect",
    "params": {
      "entities": ["Doug Flutie", "Football Quarterback"]
    }
  }'
```

#### D. Semantic QA Context Generation (`qa_context`)
Embeds a natural-language question and fetches top matching concepts, centrality, and key relationships in a single Cypher query.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "qa_context",
    "params": { "question": "What is the relationship between animals and humans?" }
  }'
```

#### E. Hybrid Neuro-Symbolic Search (`hybrid_search`)
Performs vector similarity search constrained strictly to descendants of a specified ancestor concept.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "hybrid_search",
    "params": { "searchTerm": "Wild canine", "constraintNode": "Animal" }
  }'
```

#### F. Implicit Edge Materialization (`implicit_edges`)
Infers non-materialized `DISJOINT_WITH` relationships inherited from ancestor classes.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "implicit_edges",
    "params": { "concept": "Dog" }
  }'
```

#### G. Non-Monotonic Inheritance (`non_monotonic`)
Retrieves inherited properties along a concept's lineage while flagging properties overridden by intermediate subclasses.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "non_monotonic",
    "params": { "concept": "Penguin" }
  }'
```

#### H. Combined Reasoning Bundle (`reason`)
Combines concept resolution, shortest connecting paths, Lowest Common Ancestor, disjointness contradiction checking, and taxonomic profiles into a single structured evidence bundle.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "reason",
    "params": { "source": "Dog", "target": "Cat" }
  }'
```

---

## MCP Server (`mcp-server.js`)

A zero-dependency JSON-RPC 2.0 stdio server implementing MCP `2024-11-05`. It exposes nine tools:
* `opencyc_resolve`, `opencyc_subgraph`, `opencyc_connect`, `opencyc_qa_context`, `opencyc_hybrid_search`, `opencyc_implicit_edges`, `opencyc_non_monotonic`, `opencyc_reason`, and `opencyc_stats`.

Example client configuration (Claude Desktop / Cursor):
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

## Security & Configuration

* **Read-Only Neo4j Sessions**: All API routes use `driver.session({ defaultAccessMode: neo4j.session.READ })`.
* **Strict Input Validation**: Shared validators in `services/validation.js` enforce string types, bounded integers/floats, and strict Cypher relationship-type regexes (`^[A-Za-z_][A-Za-z0-9_]*$`).
* **HTTP Security Controls**: Disables `x-powered-by`, sets CSP / `X-Content-Type-Options` / `X-Frame-Options` / `Referrer-Policy` / `Permissions-Policy`, bounds JSON bodies to `100kb`, enforces per-IP rate limiting (default `120 req/min`), and restricts CORS to same-origin unless `CORS_ORIGIN` is configured.
* **XSS Protection**: Frontend escapes all database/API content before rendering, restricts external links to `http:`/`https:` with `rel="noopener noreferrer"`, and uses delegated `data-*` event handlers.

### Environment Variables
| Variable | Default | Description |
| :--- | :--- | :--- |
| `NEO4J_URI` | `bolt://localhost:7687` | Neo4j Bolt URI |
| `NEO4J_USER` | `neo4j` | Neo4j username |
| `NEO4J_PASSWORD` | *(required)* | Neo4j password |
| `NEO4J_MAX_POOL_SIZE` | `50` | Max Neo4j connection pool size |
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | HTTP bind host |
| `CORS_ORIGIN` | *(empty — same-origin)* | Comma-separated allowed origins (or `*`) |
| `RATE_LIMIT_MAX` | `120` | Max API requests per window per IP |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate limit window in ms |
| `DEBUG` | `false` | Verbose request logging (`true` to enable) |
| `OPENCYC_API_URL` | `http://127.0.0.1:3000` | Target URL for `mcp-server.js` |

---

## Modular Backend Architecture
* **`server.js`**: Express 5 app setup, security headers, CORS, rate limiting, static serving, and graceful shutdown (`SIGINT`/`SIGTERM`).
* **`routes/`**: `explore.js`, `inference.js`, `graphrag.js`, and `system.js`.
* **`services/`**:
  * `neo4j.js`: Connection-pooled driver, read sessions, and indexed `resolveConcept()` returning canonical `exactName` + `elementId`.
  * `embedder.js`: Race-free singleton loader for `Xenova/all-MiniLM-L6-v2` with a 500-entry LRU embedding cache.
  * `validation.js`: Shared input sanitization, Cypher identifier validation, and node property stripping.
* **`mcp-server.js`**: Zero-dependency MCP stdio bridge.
* **`test/`**: Automated unit tests (`validation.test.js`, `mcp-server.test.js`, `frontend-security.test.js`).
