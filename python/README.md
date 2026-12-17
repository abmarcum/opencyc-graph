# OpenCyc Knowledge Graph Importer

This repository contains a robust Python ETL (Extract, Transform, Load) script designed to ingest, clean, and map the OpenCyc ontology into a Property Graph database (Neo4j) or a cleaned RDF Turtle format.

OpenCyc's raw OWL files rely heavily on obscure GUIDs (e.g., `Mx4rvViALpwpEbGdrcN5Y29ycA`) for both nodes and relationships. This pipeline resolves those GUIDs into plain English labels, cleans up metadata, and creates a highly readable, queryable knowledge graph configured specifically to support GraphRAG and our custom inference engines.

## Features

* **Intelligent Name Resolution:** Replaces unreadable OpenCyc GUIDs with their primary English `rdfs:label` for both nodes and relationship predicates.
* **Relationship Remapping:** Translates raw OWL predicates into strict, standard Neo4j relationship types required by the inference engine (e.g., converting instance and subclass relations exactly to `TYPE` and `SUBCLASSOF`).
* **Metadata Cleaning:**
  * Consolidates alternate names and pluralizations into pipe-delimited `alias` fields.
  * Cleans up `comment` fields by stripping out defunct `sw.opencyc.org` URIs.
  * Normalizes Wikipedia links to ensure they are clickable HTTPS URLs.
* **Dual Export Targets:**
  * **Neo4j:** Uses batched transactions and constraints for high-performance ingestion.
  * **RDF (Turtle):** Generates a clean, custom `.ttl` file utilizing the resolved English terminology.

## Prerequisites

* Python 3.8+
* [uv](https://github.com/astral-sh/uv) (for lightning-fast dependency management)
* A running instance of Neo4j (if exporting to Neo4j)

### Dependencies

This project relies on `pyproject.toml` and `uv` to manage dependencies seamlessly without needing a traditional virtual environment or `pip` installs.

If you don't have `uv` installed, install it first:
```bash
curl -LsSf [https://astral.sh/uv/install.sh](https://astral.sh/uv/install.sh) | sh
```

Sync the project dependencies:
```bash
uv sync
```

## Usage

The script is executed via the command line and uses `argparse` to handle export targets and configuration values. We recommend running the script using `uv run`.

**By default, running the script with no arguments will only export to Neo4j using the default configuration.**

```bash
# Default run: Imports data into Neo4j only
uv run import_opencyc.py
```

### Export Target Flags

You can control exactly where the parsed data is routed using the following flags:

* `--neo4j` : Export the parsed data to the configured Neo4j database.
* `--rdf`   : Export the parsed data to a serialized RDF (Turtle) file.
* `--all`   : Export to both Neo4j and RDF.
* `--embed` : Generates and stores 384-dimensional vector embeddings for concepts locally using `sentence-transformers` and creates a Neo4j Vector Index.
* `--embed-only` : Skips OWL parsing/import and generates embeddings directly from existing Neo4j `:CycConcept` nodes using indexed keyset pagination.
* `--skip-existing` : Skips nodes that already have `n.embedding` set, making long embedding runs resumable after interruption.

```bash
# Export to RDF only
uv run import_opencyc.py --rdf

# Export to both Neo4j and RDF
uv run import_opencyc.py --all
```

### Configuration Arguments

You can override any of the default file paths or database connection strings using CLI arguments:

| Argument | Default Value | Description |
| :--- | :--- | :--- |
| `--input-file` | `../opencyc-src/opencyc-latest.owl.gz` | Path to the compressed OpenCyc OWL file. |
| `--rdf-output` | `../export/opencyc-converted.ttl` | Path to save the exported RDF Turtle file. |
| `--neo4j-uri` | `$NEO4J_URI` or `bolt://localhost:7687` | Connection URI for your Neo4j instance. |
| `--neo4j-user` | `$NEO4J_USER` or `neo4j` | Neo4j database username. |
| `--neo4j-password` | `$NEO4J_PASSWORD` (required for Neo4j) | Neo4j database password (prefer env var over CLI arg). |
| `--batch-size` | `5000` | Number of records to write per Neo4j transaction. |
| `--embed-batch-size` | `500` | Number of nodes to embed per batch. |

**Example with custom configuration:**

```bash
uv run import_opencyc.py --all --input-file ./data/my-cyc.owl.gz --neo4j-uri bolt://localhost:7687 --neo4j-password mysecret
```

## Data Model (Neo4j)

Once imported into Neo4j, the graph adheres to the following structure, customized for the `server.js` exploration and inference logic:

* **Nodes:** Labelled as `CycConcept`.
  * `name` (Primary Key): The resolved English name (e.g., "Dog").
  * `guid`: The original OpenCyc GUID identifier.
  * `alias`: Pipe-delimited list of synonyms or pluralizations.
  * `comment`: Cleaned definition of the concept.
  * `wiki_url`: Clickable HTTPS link to the associated Wikipedia article.
* **Relationships:** Dynamically mapped based on the translated predicate (e.g., `(Source)-[:TYPE]->(Target)` or `(Source)-[:SUBCLASSOF]->(Target)`).

## Performance Notes

Parsing massive ontologies into memory requires sufficient RAM. The `rdflib` parser will load the entire `.owl.gz` into an in-memory graph before the restructuring process begins. 
* *Note: The script intentionally suppresses standard `rdflib` datatype conversion logging to prevent terminal spam during the initial parse.*

## License

This project is licensed under the MIT License. Copyright (c) 2026 Andrew Marcum. See the file header for full license text.
```
