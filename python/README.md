# OpenCyc Knowledge Graph Importer

This directory contains the Python ETL (Extract, Transform, Load) pipeline (`import_opencyc.py`) for ingesting, cleaning, indexing, and embedding the OpenCyc ontology into Neo4j 5 or exporting a cleaned RDF Turtle file.

OpenCyc's raw OWL files rely heavily on opaque GUIDs (e.g., `Mx4rvViALpwpEbGdrcN5Y29ycA`) for both concepts and predicates. This pipeline resolves GUIDs to plain English labels, cleans metadata, creates Neo4j constraints/indexes for fast GraphRAG and inference queries, and optionally computes 384-dimensional cosine vector embeddings.

---

## Features

* **Intelligent Name Resolution:** Replaces OpenCyc GUIDs with their primary English `rdfs:label` for both concepts and relationship predicates (with per-run QName caching).
* **Safe Relationship Remapping:** Translates raw OWL predicates into validated Cypher relationship identifiers (e.g., `TYPE`, `SUBCLASSOF`, `DISJOINTWITH`) with strict identifier checks before Cypher execution.
* **Metadata Cleaning:**
  * Consolidates alternate names and pluralizations into pipe-delimited `alias` fields.
  * Strips defunct `sw.opencyc.org` URIs from `comment` definitions.
  * Normalizes and deduplicates Wikipedia links as clickable HTTPS URLs (`wiki_url`).
* **Automatic Neo4j Indexing:** Creates unique, range, text (`CONTAINS`), GUID, and optional vector indexes automatically.
* **Resumable Vector Embeddings:** Generates normalized `all-MiniLM-L6-v2` embeddings outside Neo4j write transactions, with `--embed-only` and `--skip-existing` keyset pagination for resumable runs.
* **Dual Export Targets:** Export to Neo4j (`--neo4j`), cleaned RDF Turtle (`--rdf`), or both (`--all`).

---

## Prerequisites

* **Python 3.12+** (required by `pyproject.toml`)
* **[uv](https://github.com/astral-sh/uv)** (recommended for dependency management)
* **Neo4j 5.x** (when exporting to Neo4j or running `--embed` / `--embed-only`)

### Installing `uv` & Syncing Dependencies
```bash
# Install uv if not already installed
curl -LsSf https://astral.sh/uv/install.sh | sh

# Sync project dependencies from pyproject.toml
uv sync
```

---

## Usage

Always pass your Neo4j password via the `NEO4J_PASSWORD` environment variable rather than a CLI flag (to avoid leaking secrets in shell history or process lists).

**By default, running with no export flags imports into Neo4j only.**

```bash
export NEO4J_URI="bolt://localhost:7687"
export NEO4J_USER="neo4j"
export NEO4J_PASSWORD="your-strong-password"

# Import into Neo4j
uv run import_opencyc.py --neo4j

# Import into Neo4j AND generate 384-dim embeddings in one run
uv run import_opencyc.py --neo4j --embed

# Generate or resume embeddings on an already-imported Neo4j DB (skips OWL parsing)
uv run import_opencyc.py --embed-only --skip-existing

# Export cleaned RDF Turtle only (no Neo4j connection required)
uv run import_opencyc.py --rdf

# Export to both Neo4j and RDF Turtle
uv run import_opencyc.py --all
```

### CLI Flags & Arguments

| Flag / Argument | Default | Description |
| :--- | :--- | :--- |
| `--neo4j` | *(default if no target given)* | Import parsed ontology into Neo4j |
| `--rdf` | `false` | Serialize cleaned ontology to RDF Turtle |
| `--all` | `false` | Export to both Neo4j and RDF Turtle |
| `--embed` | `false` | Generate 384-dim `all-MiniLM-L6-v2` embeddings and create `node_embedding` vector index |
| `--embed-only` | `false` | Skip OWL parsing/import and embed existing `:CycConcept` nodes directly from Neo4j |
| `--skip-existing` | `false` | Skip nodes where `n.embedding IS NOT NULL` (enables resumable embedding runs) |
| `--input-file` | `../opencyc-src/opencyc-latest.owl.gz` | Path to compressed OpenCyc OWL file |
| `--rdf-output` | `../export/opencyc-converted.ttl` | Destination path for exported Turtle file |
| `--neo4j-uri` | `$NEO4J_URI` or `bolt://localhost:7687` | Neo4j Bolt URI |
| `--neo4j-user` | `$NEO4J_USER` or `neo4j` | Neo4j username |
| `--neo4j-password` | `$NEO4J_PASSWORD` *(required for Neo4j)* | Neo4j password |
| `--batch-size` | `5000` | Positive integer batch size for Neo4j node/edge writes |
| `--embed-batch-size` | `500` | Positive integer batch size for embedding generation |

---

## Neo4j Data Model & Indexes

* **Node Label:** `:CycConcept`
  * `name` *(unique)*: Resolved English concept name (e.g., `"Dog"`).
  * `lowercase_name`: Lowercased `name` for fast case-insensitive exact, prefix, and substring searches.
  * `guid`: Original OpenCyc GUID identifier.
  * `alias`: Pipe-delimited synonyms/pluralizations.
  * `comment`: Cleaned plain-text definition.
  * `wiki_url`: Deduplicated HTTPS Wikipedia link(s).
  * `embedding` *(when `--embed` / `--embed-only` is run)*: Normalized 384-float cosine vector.
* **Relationships:** Validated uppercase predicates (e.g., `(Source)-[:SUBCLASSOF {label: "sub class of"}]->(Target)`).
* **Constraints & Indexes Created Automatically:**
  * `cyc_concept_name`: `UNIQUE` constraint on `(c:CycConcept) REQUIRE c.name IS UNIQUE`
  * `cyc_lowercase_name`: Range index on `(c:CycConcept) ON (c.lowercase_name)`
  * `cyc_lowercase_name_text`: Text index on `(c:CycConcept) ON (c.lowercase_name)` (accelerates `CONTAINS` queries)
  * `cyc_concept_guid`: Range index on `(c:CycConcept) ON (c.guid)`
  * `node_embedding` *(with `--embed` / `--embed-only`)*: 384-dim cosine vector index on `(n:CycConcept) ON (n.embedding)`

---

## Performance & Memory Notes

* The `rdflib` XML parser loads the `.owl.gz` triples into memory during Step 1, and `import_opencyc.py` frees the in-memory `Graph` and intermediate edge structures immediately after restructuring—before Neo4j writes and PyTorch model loading begin.
* Embeddings are computed in memory **outside** Neo4j write transactions so database locks are never held during ML inference and transient DB retries never re-run the model.
* `--embed-only` uses indexed keyset pagination (`WHERE n.name > $last_name ORDER BY n.name ASC LIMIT $limit`) for constant-memory, O(N) traversal across 239k+ nodes.

---

## Testing

Unit tests live in [`tests/test_import_opencyc.py`](tests/test_import_opencyc.py) and run with Python's standard library (no live Neo4j required):
```bash
python3 -m unittest discover -s tests -v
```

---

## License

This project is licensed under the MIT License. Copyright (c) 2026 Andrew Marcum.
