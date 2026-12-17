# OpenCyc Web UI & Inference Engine

This directory contains the Node.js backend (`server.js`) and the Cytoscape.js frontend (`public/index.html`) for interacting with the OpenCyc Neo4j database. 

It provides three distinct ways to interact with the knowledge graph: a visual graph explorer, an Expert Inference Engine for advanced logical queries, and a dedicated GraphRAG API for Large Language Model (LLM) agents.

## Setup & Running

1. Install dependencies:
```bash
npm install
```
2. Configure your Neo4j credentials by copying `.env.example` to `.env` (or exporting environment variables):
```bash
   cp .env.example .env
   export NEO4J_URI="bolt://localhost:7687"
   export NEO4J_USER="neo4j"
   export NEO4J_PASSWORD="your-strong-password"
```
3. Start the server (or run the MCP stdio server for LLM clients):
```bash
npm start
# Optional: start the Model Context Protocol (MCP) server
npm run mcp
# Run automated unit tests
npm test
```
   *The server will automatically detect your machine's local network IP and print the access URL to the console. The frontend is built using relative paths for all API calls, making it completely compatible out-of-the-box when running behind a reverse proxy (like NGINX) or deployed on a subpath.*

## Features

### 1. Visual Explorer (`public/index.html`)
An Apple-inspired light-mode Single Page Application (SPA) utilizing Cytoscape.js and Vanilla CSS.
*   **Live Autocomplete & Search**: Prefix/substring autocomplete (`/api/explore/suggest`), semantic vector k-NN search, `Cmd+K` / `/` shortcut, and shareable URL deep-links (`?concept=Dog`).
*   **Floating Canvas Toolbar**: Zoom, Fit, Clear Highlights, live Edge-Type filter chips, PNG/JSON export, and live Ontology Health & Stats popover (`/api/health`, `/api/stats`, `/api/openapi.json`).
*   **Per-Node Filtered Expansion & Shift+Click**: Expand high-degree hub nodes page-by-page with optional relationship filters, or `Shift+click` a second node to set it as the comparison target.

### 2. Targeted Analysis & Inference Engine
Accessible via the frontend UI sidebar, offering advanced semantic logic:
*   **Contradiction Checking**: Recursively checks ancestor trees to detect disjointness/conflicts between concepts.
*   **Property Inheritance**: Dynamically crawls a concept's hierarchy to find inherited traits.
*   **Semantic Similarity**: Computes a Jaccard Score in pure Cypher to determine conceptual similarity.
*   **Lowest Common Ancestor (LCA)**: Finds the most specific shared ancestor of two concepts.
*   **Multiple Proofs**: Uses `allShortestPaths` to visualize multiple logical connections between concepts.

### 3. GraphRAG Agent API (`/api/agent/graphrag`)
A case-insensitive, robust JSON API designed specifically for LLM tool-calling workflows. It supports seven distinct actions:

#### A. Entity Resolution (`resolve`)
Uses `@xenova/transformers` locally in Node to perform Vector Semantic Search against Neo4j, with text-fallback.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "resolve",
    "params": { "text": "Quarterback" }
  }'
```

#### B. Knowledge Subgraph Extraction (`subgraph`)
Extracts local topology around a concept, translating raw semantic triplets into Natural Language sentences. Supports `includeEdges` and `excludeEdges` for noise reduction.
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
Discovers multiple logical paths connecting two disparate concepts using Neo4j 5.x Quantified Path Patterns, returning arrays of node and edge chains.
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
Embeds a natural language question and performs a vector search against the graph, returning a compiled context block ready for LLM prompt injection.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "qa_context",
    "params": { "question": "What is the relationship between animals and humans?" }
  }'
```

#### E. Hybrid Neuro-Symbolic Search (`hybrid_search`)
Performs a vector search for a natural language term, but strictly constrains the results to concepts that are logically descendants of a specific ancestor node.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "hybrid_search",
    "params": { "searchTerm": "Wild canine", "constraintNode": "Animal" }
  }'
```

#### F. Implicit Edge Materialization (`implicit_edges`)
Climbs the ontological hierarchy to mathematically infer relationships (such as DISJOINT_WITH) that aren't explicitly written to the database, returning the logic behind the inheritance.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "implicit_edges",
    "params": { "concept": "Dog" }
  }'
```

#### G. Non-Monotonic Inheritance (`non_monotonic`)
Finds inherited properties for a concept by walking up its lineage, while intelligently checking if any intermediate subclasses have explicitly overridden those properties.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "non_monotonic",
    "params": { "concept": "Penguin" }
  }'
```

#### H. Combined Reasoning Bundle (`reason`)
Combines resolution, shortest paths, Lowest Common Ancestor, disjointness contradiction checking, and taxonomic profiles into one structured evidence bundle.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "reason",
    "params": { "source": "Dog", "target": "Cat" }
  }'
```

### 4. MCP Server & OpenAPI Specification
*   **OpenAPI 3.1**: Available live at `GET /api/openapi.json`.
*   **MCP Server (`mcp-server.js`)**: Zero-dependency JSON-RPC 2.0 stdio server exposing `opencyc_resolve`, `opencyc_subgraph`, `opencyc_connect`, `opencyc_qa_context`, `opencyc_hybrid_search`, `opencyc_implicit_edges`, `opencyc_non_monotonic`, `opencyc_reason`, and `opencyc_stats`. Set `OPENCYC_API_URL` if the server is not running on `http://127.0.0.1:3000`.

## Modular Backend Architecture
*   **Express.js**: Backend refactored into `/routes` (`explore.js`, `inference.js`, `graphrag.js`) and `/services`.
*   **Neo4j-Driver**: Manages connection pool natively via `services/neo4j.js`.
*   **Case-Insensitive Optimized Resolution**: Search endpoints leverage a dedicated `lowercase_name` property and Neo4j Text Indexes for massive query speedups.
*   **Local Machine Learning**: Executes HuggingFace transformers entirely locally within the Node process.
```
