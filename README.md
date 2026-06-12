# OpenCyc Graph

A complete ecosystem for ingesting, transforming, and interactively exploring the OpenCyc ontology as a modern property graph.

OpenCyc's raw OWL data is historically difficult to read, heavily relying on obscure GUIDs (e.g., `Mx4rvViALpwpEbGdrcN5Y29ycA`) instead of human-readable names. This project solves that by providing an ETL pipeline to translate those GUIDs into plain English labels, alongside a web-based visualization tool to explore the resulting Knowledge Graph dynamically.

## Repository Structure

* **`opencyc-src/`**: A local directory containing the forked OpenCyc repository. This serves as the raw source data (primarily the `.owl.gz` files) for the pipeline.
* **`python/`** *(or root depending on your layout)*: Contains the Python ETL script (`import_opencyc.py`) and `pyproject.toml` for cleaning and migrating the ontology.
* **`server/`** *(or root depending on your layout)*: Contains the Node.js/Express backend and the Cytoscape.js frontend application (`server.js`, `index.html`).

## Ecosystem Overview

### 1. The ETL Importer (Python)
A robust Python script utilizing `rdflib` and the Neo4j driver to parse the raw OpenCyc OWL files. It uses `uv` for fast, modern dependency management via `pyproject.toml`.
* **Intelligent Resolution:** Translates unreadable node GUIDs and relationship predicates into standard, readable English (e.g., converting raw relations to `IS_A`, `SUB_CLASS_OF`).
* **Data Cleaning:** Cleans definition comments by stripping dead `sw.opencyc.org` URIs, groups aliases/pluralizations into arrays, and normalizes Wikipedia links to valid HTTPS URLs.
* **Flexible Export:** Configurable via CLI flags. Export to a local Neo4j database (`--neo4j`), output a cleaned RDF Turtle file (`--rdf`), or both (`--all`). Connections and batch sizes are fully customizable via arguments.

### 2. The Graph Explorer (Node.js & UI)
A web-based interface for traversing the converted Neo4j database.
* **Backend API:** A lightweight Node.js/Express server providing a REST API (`/api/explore`) to execute case-insensitive searches and neighborhood expansion queries against Neo4j.
* **Interactive Visualization:** A clean UI powered by Cytoscape.js. 
  * Seamlessly toggle between "Force Directed" and "Hierarchical" graph layouts.
  * Hover-based node isolation to easily trace connections in dense clusters.
  * **Dynamic Sidebar:** A property inspector that elegantly renders array badges and automatically parses OpenCyc `#$Concepts` and URLs within comments, converting them into interactive buttons that fetch and expand the graph without reloading the page.

## Getting Started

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
npm install
node server.js
```
By default, you can now open your browser and access the explorer at `http://localhost:3000`.

## Deployment (Nginx)

The frontend is designed with path-relative `fetch` calls, making it highly compatible with reverse proxies. If you are deploying this application behind Nginx to run on a subpath, **you must include a trailing slash** in your `proxy_pass` directive. This prevents 404 routing errors for static assets.

```nginx
server {
    # ...
    location /opencyc/ {
        # Trailing slash is critical here
        proxy_pass http://localhost:3000/;
    }
}
```

## License

This project is licensed under the MIT License. Copyright (c) 2026 Andrew Marcum.
