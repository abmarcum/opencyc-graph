# OpenCyc Knowledge Graph Explorer

This repository contains a Node.js web application and interactive frontend designed to visualize and explore the OpenCyc knowledge graph. It connects directly to the Neo4j database populated by the Python ETL pipeline, providing an intuitive interface to navigate concepts, relationships, and metadata.

## Features

* **Interactive Graph Visualization:** Built with [Cytoscape.js](https://js.cytoscape.org/), allowing users to zoom, pan, drag nodes, and explore complex graph connections dynamically.
* **Dynamic Property Inspector:** A responsive sidebar that displays rich metadata when a node is selected, including aliases, definitions, and Wikipedia links.
* **Smart Text Parsing:** Automatically detects OpenCyc concept references (e.g., `#$Dog`) and standard URLs within the `comment`/definition fields, converting them into clickable links for seamless navigation.
* **Layout Toggles:** Switch between different graph layouts (e.g., force-directed, hierarchical) to best visualize the current data cluster.
* **REST API:** A lightweight Express backend providing an `/api/explore` endpoint to fetch targeted subgraphs from Neo4j.

## Tech Stack

* **Backend:** Node.js, Express.js
* **Database Driver:** `neo4j-driver`
* **Frontend:** HTML5, CSS3, Vanilla JavaScript
* **Visualization:** Cytoscape.js

## Prerequisites

* [Node.js](https://nodejs.org/) (v14 or higher recommended)
* A running Neo4j instance containing the OpenCyc data (imported via the Python script in this project)

## Installation & Setup

1. **Clone the repository and navigate to the application directory:**
```bash
   cd opencyc-graph-explorer
   ```

2. **Install dependencies:**
```bash
   npm install
   ```

3. **Configure the Database Connection:**
   Open `server.js` (or your `.env` file, if configured) and update the Neo4j connection details to match your database:
```javascript
   const uri = 'bolt://localhost:7687'; // or your Neo4j URI
   const user = 'neo4j';
   const password = 'your_password';
   ```

## Running the Application

Start the Node.js server:

```bash
node server.js
```

By default, the server will listen on port `3000`. Open your browser and navigate to `http://localhost:3000` to access the explorer.

## Deployment: Nginx Reverse Proxy Setup

If you are deploying this application behind an Nginx reverse proxy, ensure your `proxy_pass` directive includes the trailing slash. This prevents path routing errors where the application tries to load static assets from the wrong directory level.

**Example Nginx Configuration:**

```nginx
server {
    listen 80;
    server_name yourdomain.com;

    location /opencyc/ {
        # The trailing slash is required to strip '/opencyc' from the forwarded request
        proxy_pass http://localhost:3000/;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

## License

This project is licensed under the MIT License. Copyright (c) 2026 Andrew Marcum.
