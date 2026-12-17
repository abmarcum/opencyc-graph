# OpenCyc Graph

A complete ecosystem for ingesting, transforming, interactively exploring, and applying AI to the OpenCyc ontology as a modern property graph.

OpenCyc's raw OWL data is historically difficult to read, heavily relying on obscure GUIDs (e.g., `Mx4rvViALpwpEbGdrcN5Y29ycA`) instead of human-readable names. This project solves that by providing an ETL pipeline to translate those GUIDs into plain English labels, alongside a web-based visualization tool and a dedicated GraphRAG API to explore and query the resulting Knowledge Graph dynamically.

![OpenCyc Graph Web UI Interface](images/cycgraph-screenshot.jpg)

## Repository Structure

* **`opencyc-src/`**: A local directory containing the forked OpenCyc repository. This serves as the raw source data (primarily the `.owl.gz` files) for the pipeline.
* **`export/`**: Stores the processed, cleaned, and converted OpenCyc data (e.g., `opencyc-converted.ttl.gz`) ready for database ingestion.
* **`python/`**: Contains the Python ETL script (`import_opencyc.py`) and `pyproject.toml` for cleaning and migrating the ontology.
* **`web-ui/`**: Contains the Node.js/Express backend and the Cytoscape.js frontend application (`server.js`, `index.html`), including the inference engine and LLM API.

## Ecosystem Overview

### 1. The ETL Importer (Python)
A robust Python script utilizing `rdflib` and the Neo4j driver to parse the raw OpenCyc OWL files. It uses `uv` for fast, modern dependency management via `pyproject.toml`.
* **Intelligent Resolution:** Translates unreadable node GUIDs and relationship predicates into standard, readable English (e.g., converting raw relations to `TYPE`, `SUBCLASSOF`).
* **Data Cleaning:** Cleans definition comments by stripping dead `sw.opencyc.org` URIs, groups aliases/pluralizations into arrays, and normalizes Wikipedia links to valid HTTPS URLs.
* **Flexible Export:** Configurable via CLI flags. Export to a local Neo4j database (`--neo4j`), output a cleaned RDF Turtle file (`--rdf`), or both (`--all`). Connections and batch sizes are fully customizable via arguments.

### 2. The Graph Explorer & Inference Engine (Node.js & UI)
A web-based interface for traversing and reasoning over the converted Neo4j database.
* **Interactive Visualization:** A clean UI powered by Cytoscape.js featuring hover-based node isolation and a dynamic sidebar that converts OpenCyc `#$Concepts` in comments into clickable graph-expansion buttons.
* **Advanced Inference Engine:** Includes Lowest Common Ancestor (LCA) detection, Disjointness Contradiction Checking, dynamic Property Inheritance, pure-Cypher Jaccard Similarity scoring, and Multiple Shortest Path proofs.
* **Modern Apple-Inspired Light UI:** A crisp light-mode macOS/iOS-inspired interface with live concept autocomplete, floating canvas controls (zoom, fit, live edge filters, PNG/JSON export), Shift+click comparison targeting, shareable deep-links, and an Ontology Health & Stats popover.
* **Modular Backend & Agent Ecosystem:** An Express.js backend with clean routes (`/api/explore`, `/api/inference`, `/api/agent/graphrag`, `/api/health`, `/api/stats`, `/api/openapi.json`) plus a zero-dependency **MCP (Model Context Protocol) server** (`web-ui/mcp-server.js`) for direct LLM client integration.

### 3. GraphRAG Agent API (`/api/agent/graphrag`)
A robust, case-insensitive REST API designed specifically for Large Language Model (LLM) agent workflows. It exposes the ontology to AI systems via eight core strategies (all visualizable directly on the graph canvas):
* **`resolve`:** Features local **Vector Semantic Search**! Embeds prompt strings using `all-MiniLM-L6-v2` locally via Node.js (`@xenova/transformers`) to query a Neo4j Vector Index. Falls back to exact string match if no semantic match is found.
* **`subgraph`:** Extracts localized topology around a concept, translates semantic triplets into natural language sentences for better LLM comprehension, and supports dynamic Edge Filtering (`includeEdges`, `excludeEdges`).
* **`connect`:** Automatically bridges knowledge gaps by returning an array of parallel logical explanations (via Quantified Path Patterns) for why concepts are related.
* **`reason`:** Combines resolution, shortest logical bridges, Lowest Common Ancestor, disjointness contradiction checking, and taxonomic profiles into a single structured evidence bundle.
* **`qa_context`:** Performs semantic vector search on a question, retrieving top concepts, graph centrality, and immediate triplet relationships, returning a synthesized context block ready to inject into an LLM prompt.
* **`hybrid_search`:** Combines LLM vector similarity with strict ontological constraints (e.g. "Find 'Wild canine' but strictly constrained to descendants of 'Animal'").
* **`implicit_edges`:** Uses structural axioms to hallucinate logically sound edges (like disjointness) that are not physically materialized in the graph database.
* **`non_monotonic`:** Climbs the hierarchy tree to find inherited traits, while intelligently detecting if an intermediate subclass overrides a higher-level trait.

---

## Local Installation & Setup

### Prerequisites
* Python 3.8+
* [uv](https://github.com/astral-sh/uv) (for Python package management)
* Node.js v14+
* A running instance of Neo4j

### Step 1: Import the Data
Ensure your Neo4j instance is running and you have the raw OWL data inside `opencyc-src/`. 

Sync the dependencies and run the importer using `uv`:
```bash
# Sync dependencies from pyproject.toml
uv sync

# Run the importer (defaults to Neo4j export)
uv run import_opencyc.py --neo4j
```

### Step 2: Start the Explorer Server
Navigate to the Node application directory, install the required packages, and start the backend:
```bash
cd web-ui
npm install
node server.js
```
The server will dynamically resolve your machine's local network IP address (e.g., `http://192.168.1.196:3000`) and print it to the console, allowing you to access the explorer from any device on your local network.

---

## Docker Deployment (Recommended)

To run the entire ecosystem (Neo4j and the Node Web UI) without having to configure local environments, a multi-container Docker configuration is provided via Docker Compose.

### Running with Docker Compose

1. **Configure credentials & spin up the stack:** From the root repository directory containing `docker-compose.yml`, copy `.env.example` to `.env`, set `NEO4J_PASSWORD`, and run:
```bash
   cp .env.example .env
   docker compose up -d
   ```
   This will spin up two services:
   * **`neo4j`** available locally at `bolt://localhost:7687` (and HTTP interface at `http://localhost:7474`)
   * **`web-ui`** available at `http://localhost:3000` (auto-waits for Neo4j to be fully healthy)

2. **Ingest your data:** With the containers running, execute the ETL parser to populate the containerized Neo4j database instance:
```bash
   cd python
   uv run import_opencyc.py --neo4j --neo4j-uri bolt://localhost:7687
   ```

### Individual Build Definitions

* **`web-ui/Dockerfile`**: A lightweight Node.js Alpine base that packages production-only dependencies and UI assets. It uses internal networking variables to talk to the database service natively.
* **`python/Dockerfile`**: Available if you wish to run the ingestion pipeline fully isolated inside a Python container environment without host tools installed.

To stop and clean up the container stack and its configurations:
```bash
docker compose down
```

---

## License

This project is licensed under the MIT License. Copyright (c) 2026 Andrew Marcum.
```
