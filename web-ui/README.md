# OpenCyc Web UI & Inference Engine

This directory contains the Node.js backend (`server.js`) and the Cytoscape.js frontend (`public/index.html`) for interacting with the OpenCyc Neo4j database. 

It provides three distinct ways to interact with the knowledge graph: a visual graph explorer, an Expert Inference Engine for advanced logical queries, and a dedicated GraphRAG API for Large Language Model (LLM) agents.

## Setup & Running

1. Install dependencies:
   ```bash
npm install express cors neo4j-driver
```
2. Configure your Neo4j credentials. By default, the server looks for `neo4j` / `helloworld` at `bolt://localhost:7687`, but you can override these using environment variables:
   ```bash
   export NEO4J_URI="bolt://localhost:7687"
   export NEO4J_USER="neo4j"
   export NEO4J_PASSWORD="yourpassword"
```
3. Start the server:
   ```bash
node server.js
```
   *The server will automatically detect your machine's local network IP and print the access URL to the console.*

## Features

### 1. Visual Explorer (`public/index.html`)
A Single Page Application (SPA) utilizing Cytoscape.js and Bootstrap 5. 
*   **Search**: Look up concepts by exact ID, Name, or partial match.
*   **Basic Inference**: Quickly find Ancestors (`TYPE`, `SUBCLASSOF`) or Descendants of a target concept.
*   **Relationship Proofs**: Calculate and visualize the shortest logical path between two arbitrary concepts.

### 2. Expert Inference Engine (UI Modal)
Accessible via the frontend UI, this tool allows for highly customized graph traversals:
*   **Modes**: Discovery (find all related nodes) or Pathfinding (prove relation to a target).
*   **Directionality**: Filter by Incoming, Outgoing, or Bidirectional edges.
*   **Depth Control**: Specify exact hop limits (1-50).
*   **Edge Filtering**: Constrain traversals to specific relationship types.

### 3. GraphRAG Agent API (`/api/agent/graphrag`)
A case-insensitive, robust JSON API designed specifically for LLM tool-calling workflows. It supports three distinct actions:

#### A. Entity Resolution (`resolve`)
Finds the exact internal OpenCyc ID and definitions based on fuzzy text matching.
```bash
curl -X POST http://localhost:3000/api/agent/graphrag \
  -H "Content-Type: application/json" \
  -d '{
    "action": "resolve",
    "params": { "text": "Quarterback" }
  }'
```

#### B. Knowledge Subgraph Extraction (`subgraph`)
Extracts the local topology around a concept, returning a flattened list of semantic triplets (`Subject --[Predicate]--> Object`) suitable for LLM context windows.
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
Discovers the shortest logical path connecting two disparate concepts, returning the exact node and edge chain.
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

## Backend Architecture (`server.js`)
*   **Express.js**: Handles routing and API endpoints.
*   **Neo4j-Driver**: Manages the connection pool and executes Cypher queries.
*   **Case-Insensitive Resolution**: All core endpoints utilize `toLower()` Cypher string matching to prevent capitalization mismatches between user input, LLM output, and the database schema.
*   **Dynamic IP Binding**: Utilizes Node's native `os.networkInterfaces()` to serve the UI accurately across local networks.
```
