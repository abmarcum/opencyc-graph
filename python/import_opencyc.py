"""
MIT License

Copyright (c) 2026 Andrew Marcum

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""

import argparse
import gzip
import logging
import math
import os
import re
import sys
from collections import defaultdict
from typing import Any, Dict, Iterator, List
from urllib.parse import quote

from neo4j import GraphDatabase
from rdflib import Graph, Literal, Namespace, URIRef
from rdflib.namespace import RDFS

# Suppress rdflib's noisy datatype conversion errors
logging.getLogger("rdflib.term").setLevel(logging.CRITICAL)

# Pre-compiled regular expressions for tight-loop triple processing
_RE_CLEAN_KEY = re.compile(r"[^A-Za-z0-9]")
_RE_VALID_REL_TYPE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_RE_CAMEL_CASE = re.compile(r"(?<=[a-z])(?=[A-Z])")
_RE_WHITESPACE = re.compile(r"\s+")
_RE_OPENCYC_URI = re.compile(r"<?https?://sw\.opencyc\.org[^\s>]*>?")
_RE_WIKI_PREFIX = re.compile(r"^.*?(?=[a-zA-Z0-9-]+\.wikipedia\.org)")


def get_short_name(graph: Graph, node: Any, cache: Dict[Any, str] = None) -> str:
    """Formats URIs cleanly with optional per-run caching."""
    if cache is not None and node in cache:
        return cache[node]
    try:
        short = graph.namespace_manager.compute_qname(node)[2]
    except Exception:
        short = str(node).split("#")[-1].split("/")[-1]
    if cache is not None:
        cache[node] = short
    return short


def clean_key(key_string: str) -> str:
    """Ensures property and relationship names are valid Cypher identifiers in Neo4j."""
    cleaned = _RE_CLEAN_KEY.sub("_", key_string or "").strip("_")
    if not cleaned:
        return "UNKNOWN"
    if cleaned[0].isdigit():
        cleaned = f"_{cleaned}"
    return cleaned


def chunker(seq: List[Any], size: int) -> Iterator[List[Any]]:
    """Yields successive chunks for Neo4j batching."""
    for pos in range(0, len(seq), size):
        yield seq[pos : pos + size]


def positive_int(value: str) -> int:
    """Argparse validator for positive integers."""
    parsed = int(value)
    if parsed <= 0:
        raise argparse.ArgumentTypeError("Must be a positive integer.")
    return parsed


# --- Neo4j Transaction Functions ---


def setup_database(tx: Any):
    """Creates constraints and indexes required for fast ingestion and querying."""
    tx.run("CREATE CONSTRAINT cyc_concept_name IF NOT EXISTS FOR (c:CycConcept) REQUIRE c.name IS UNIQUE")
    tx.run("CREATE INDEX cyc_lowercase_name IF NOT EXISTS FOR (c:CycConcept) ON (c.lowercase_name)")
    tx.run("CREATE TEXT INDEX cyc_lowercase_name_text IF NOT EXISTS FOR (c:CycConcept) ON (c.lowercase_name)")
    tx.run("CREATE INDEX cyc_concept_guid IF NOT EXISTS FOR (c:CycConcept) ON (c.guid)")


def insert_nodes_batch(tx, batch):
    query = """
    UNWIND $batch AS row
    MERGE (n:CycConcept {name: row.name})
    SET n += row.properties
    """
    tx.run(query, batch=batch)


def insert_edges_batch(tx, rel_type: str, batch):
    if not _RE_VALID_REL_TYPE.match(rel_type):
        raise ValueError(f"Unsafe relationship type identifier: {rel_type!r}")
    query = f"""
    UNWIND $batch AS row
    MATCH (source:CycConcept {{name: row.source}})
    MATCH (target:CycConcept {{name: row.target}})
    MERGE (source)-[r:`{rel_type}`]->(target)
    SET r.label = row.label
    """
    tx.run(query, batch=batch)


def write_embeddings_batch(tx, records):
    query = """
    UNWIND $records AS record
    MATCH (n:CycConcept {name: record.name})
    SET n.embedding = record.embedding
    """
    tx.run(query, records=records)


def fetch_nodes_to_embed(tx, last_name: str, limit: int, skip_existing: bool):
    """Fetches a keyset-paginated batch of CycConcept nodes from Neo4j for embedding."""
    where_clauses = []
    params: Dict[str, Any] = {"limit": limit}
    if skip_existing:
        where_clauses.append("n.embedding IS NULL")
    if last_name is not None:
        where_clauses.append("n.name > $last_name")
        params["last_name"] = last_name

    where_sql = f"WHERE {' AND '.join(where_clauses)}" if where_clauses else ""
    query = f"""
    MATCH (n:CycConcept)
    {where_sql}
    RETURN n.name AS name, coalesce(n.comment, '') AS comment
    ORDER BY n.name ASC
    LIMIT $limit
    """
    return [{"name": r["name"], "comment": r["comment"]} for r in tx.run(query, **params)]


def run_embedding_pipeline(session, embed_batch_size: int, skip_existing: bool, final_nodes=None):
    """Generates and writes 384-dim cosine embeddings with optional resumable skip-existing mode."""
    print("\n   --- Generating Vector Embeddings ---")
    try:
        from sentence_transformers import SentenceTransformer

        print("   Loading 'all-MiniLM-L6-v2' model...")
        model = SentenceTransformer("all-MiniLM-L6-v2")
    except ImportError:
        print("   ERROR: sentence-transformers not installed.")
        print("   Please run `uv pip install sentence-transformers torch`")
        return

    try:
        session.execute_write(
            lambda tx: tx.run(
                "CREATE VECTOR INDEX node_embedding IF NOT EXISTS "
                "FOR (n:CycConcept) ON (n.embedding) "
                "OPTIONS {indexConfig: { `vector.dimensions`: 384, `vector.similarity_function`: 'cosine'}}"
            )
        )
    except Exception as e:
        print(f"   Note: Could not create vector index (might already exist or Neo4j version doesn't support it): {e}")

    if final_nodes is not None and not skip_existing:
        embed_data = []
        for node in final_nodes:
            name = node.get("name", "")
            comment = node.get("properties", {}).get("comment", "")
            text_to_embed = f"{name} {comment}".strip()
            if text_to_embed:
                embed_data.append({"name": name, "text": text_to_embed})

        total_emb_batches = math.ceil(len(embed_data) / embed_batch_size) if embed_data else 0
        for i, batch in enumerate(chunker(embed_data, embed_batch_size), 1):
            texts = [b["text"] for b in batch]
            embeddings = model.encode(texts, normalize_embeddings=True, show_progress_bar=False)
            records = [
                {"name": b["name"], "embedding": emb.tolist()}
                for b, emb in zip(batch, embeddings)
            ]
            session.execute_write(write_embeddings_batch, records)
            print(f"   -> Embedded batch {i}/{total_emb_batches}")
        print("   -> Finished generating embeddings.")
        return

    # Resumable / embed-only mode: stream directly from Neo4j via indexed keyset pagination
    last_name = None
    batch_num = 0
    total_embedded = 0
    while True:
        rows = session.execute_read(fetch_nodes_to_embed, last_name, embed_batch_size, skip_existing)
        if not rows:
            break
        last_name = rows[-1]["name"]
        batch = []
        for row in rows:
            text_to_embed = f"{row['name']} {row['comment']}".strip()
            if text_to_embed:
                batch.append({"name": row["name"], "text": text_to_embed})

        if batch:
            batch_num += 1
            texts = [b["text"] for b in batch]
            embeddings = model.encode(texts, normalize_embeddings=True, show_progress_bar=False)
            records = [
                {"name": b["name"], "embedding": emb.tolist()}
                for b, emb in zip(batch, embeddings)
            ]
            session.execute_write(write_embeddings_batch, records)
            total_embedded += len(records)
            print(f"   -> Embedded batch {batch_num} ({total_embedded} nodes total)")

    print(f"   -> Finished generating embeddings ({total_embedded} nodes updated).")


# --- RDF Export Function ---


def export_converted_rdf(final_nodes, remapped_edges, output_path):
    print(f"\n--- Exporting converted data to RDF ({output_path}) ---")
    out_g = Graph()

    # Define a clean custom namespace for the English data
    CYC = Namespace("http://opencyc.org/converted/")
    out_g.bind("cyc", CYC)

    def make_uri(name):
        """Creates a safe URI from plain English strings."""
        safe_name = quote(name.replace(" ", "_"))
        return CYC[safe_name]

    print("   Adding nodes to local RDF graph...")
    for node in final_nodes:
        subj = make_uri(node["name"])
        out_g.add((subj, RDFS.label, Literal(node["name"])))

        for k, v in node["properties"].items():
            # Skip internal routing variables we used during processing
            if k in ("guid", "_resolved_name", "lowercase_name"):
                continue

            # Re-split our piped multi-values so they are proper individual RDF triples
            values = str(v).split(" | ")
            prop_uri = CYC[clean_key(k)]

            for val in values:
                stripped = val.strip()
                if stripped:
                    out_g.add((subj, prop_uri, Literal(stripped)))

    print("   Adding edges to local RDF graph...")
    for rel_type, edges in remapped_edges.items():
        pred = CYC[clean_key(rel_type)]
        for edge in edges:
            subj = make_uri(edge["source"])
            obj = make_uri(edge["target"])
            out_g.add((subj, pred, obj))

    print("   Serializing graph to disk (this may take a minute)...")
    out_g.serialize(destination=output_path, format="turtle")
    print("   RDF Export Complete!")


# --- Main Extraction and Ingestion ---


def ingest_ontology(args):
    needs_neo4j = args.do_neo4j or args.embed_only
    if needs_neo4j and not args.neo4j_password:
        print(
            "ERROR: Neo4j password is required. Set the NEO4J_PASSWORD environment variable "
            "or pass --neo4j-password.",
            file=sys.stderr,
        )
        sys.exit(1)

    if args.embed_only:
        print("--- Running in --embed-only mode (skipping OWL parsing) ---")
        with GraphDatabase.driver(args.neo4j_uri, auth=(args.neo4j_user, args.neo4j_password)) as driver:
            with driver.session() as session:
                run_embedding_pipeline(
                    session,
                    embed_batch_size=args.embed_batch_size,
                    skip_existing=args.skip_existing,
                    final_nodes=None,
                )
        print("\nEmbedding Pipeline Complete!")
        return

    g = Graph()
    print(f"\n1. Decompressing and parsing '{args.input_file}'...")

    with gzip.open(args.input_file, "rb") as f:
        g.parse(file=f, format="xml")

    print(f"   Done! Loaded {len(g)} triples into memory.\n")
    print("2. Restructuring RDF into Property Graph format...")

    nodes_dict: Dict[str, Dict[str, Any]] = {}
    raw_edges: List[Dict[str, str]] = []
    short_name_cache: Dict[Any, str] = {}

    def append_multi(node_data: Dict[str, Any], key: str, value: str, deduplicate: bool = False):
        if key not in node_data:
            node_data[key] = [value]
        elif not deduplicate or value not in node_data[key]:
            node_data[key].append(value)

    # Process every triple
    for s, p, o in g:
        if not isinstance(s, URIRef):
            continue

        s_name = get_short_name(g, s, short_name_cache)
        p_guid = get_short_name(g, p, short_name_cache)

        node_data = nodes_dict.get(s_name)
        if node_data is None:
            node_data = {}
            s_str = str(s)
            if "sw.opencyc.org" not in s_str:
                node_data["uri"] = s_str
            nodes_dict[s_name] = node_data

        o_str = str(o)

        # RULE: Wikipedia links -> 'wiki_url' and ensure they are clickable HTTPS
        if "wikipedia.org" in o_str:
            val = o_str.replace("\n", " ").strip()
            if val.startswith("http://"):
                val = val.replace("http://", "https://", 1)
            elif not val.startswith("https://"):
                val = _RE_WIKI_PREFIX.sub("https://", val)

            append_multi(node_data, "wiki_url", val, deduplicate=True)
            continue

        if isinstance(o, Literal):
            val = o_str.replace("\n", " ").strip()

            # RULE: Intercept the rdfs:label to use as the Neo4j Primary Name
            if p_guid == "label":
                val = val.replace("_", " ")
                val = _RE_CAMEL_CASE.sub(" ", val)
                val = _RE_WHITESPACE.sub(" ", val).strip()

                if "_primary_label" not in node_data:
                    node_data["_primary_label"] = val
                else:
                    append_multi(node_data, "alias", val)

            # RULE: Clean comment fields
            elif p_guid == "comment":
                val = _RE_OPENCYC_URI.sub("", val)
                val = _RE_WHITESPACE.sub(" ", val).strip()

                if val:
                    append_multi(node_data, "comment", val)

            # RULE: Store alternative names/pluralizations
            elif p_guid.startswith("Mx4"):
                append_multi(node_data, "alias", val)

            # Standard properties
            else:
                clean_p = clean_key(p_guid)
                append_multi(node_data, clean_p, val)

        elif isinstance(o, URIRef):
            o_name = get_short_name(g, o, short_name_cache)
            raw_edges.append({
                "source_guid": s_name,
                "target_guid": o_name,
                "predicate_guid": p_guid,
            })

    # Free the multi-hundred-MB rdflib Graph and cache immediately
    del g
    del short_name_cache

    print("   Resolving plain English names and remapping relationships...")

    # Step 2b: Resolve names, join list accumulators, and remap edges
    final_nodes = []
    resolved_names: Dict[str, str] = {}
    for guid, data in nodes_dict.items():
        final_name = data.pop("_primary_label", guid)
        resolved_names[guid] = final_name

        flattened: Dict[str, Any] = {}
        for k, v in data.items():
            flattened[k] = " | ".join(v) if isinstance(v, list) else v

        flattened["guid"] = guid
        flattened["lowercase_name"] = final_name.lower()

        final_nodes.append({
            "name": final_name,
            "properties": flattened,
        })

    del nodes_dict

    remapped_edges: Dict[str, List[Dict[str, str]]] = defaultdict(list)
    for edge in raw_edges:
        src_guid = edge["source_guid"]
        tgt_guid = edge["target_guid"]
        pred_guid = edge["predicate_guid"]

        src_name = resolved_names.get(src_guid, src_guid)
        tgt_name = resolved_names.get(tgt_guid, tgt_guid)
        pred_english = resolved_names.get(pred_guid, pred_guid)

        rel_type = clean_key(pred_english).upper()
        readable_label = _RE_CAMEL_CASE.sub(" ", pred_english).replace("_", " ").lower()

        remapped_edges[rel_type].append({
            "source": src_name,
            "target": tgt_name,
            "label": readable_label,
        })

    del raw_edges
    del resolved_names

    total_edges = sum(len(v) for v in remapped_edges.values())
    print(f"   Done! Found {len(final_nodes)} distinct concepts and {total_edges} relationships.\n")

    if args.do_neo4j:
        print("--- Connecting to Neo4j and writing data ---")
        with GraphDatabase.driver(args.neo4j_uri, auth=(args.neo4j_user, args.neo4j_password)) as driver:
            with driver.session() as session:
                session.execute_write(setup_database)

                total_node_batches = math.ceil(len(final_nodes) / args.batch_size) if final_nodes else 0

                print("   Writing Nodes...")
                for i, batch in enumerate(chunker(final_nodes, args.batch_size), 1):
                    session.execute_write(insert_nodes_batch, batch)
                    print(f"   -> Wrote Node Batch {i}/{total_node_batches}")

                print("   Writing Relationships...")
                for rel_type, edges in remapped_edges.items():
                    for batch in chunker(edges, args.batch_size):
                        session.execute_write(insert_edges_batch, rel_type, batch)
                    print(f"   -> Created {len(edges)} [{rel_type}] relationships.")

                if args.embed:
                    run_embedding_pipeline(
                        session,
                        embed_batch_size=args.embed_batch_size,
                        skip_existing=args.skip_existing,
                        final_nodes=final_nodes,
                    )
    else:
        print("--- Skipping Neo4j export ---")

    if args.do_rdf:
        export_converted_rdf(final_nodes, remapped_edges, args.rdf_output)
    else:
        print("\n--- Skipping RDF export ---")

    print("\nExtraction and Ingestion Complete!")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Process and export the OpenCyc ontology.")

    # Export Target Flags
    parser.add_argument("--neo4j", action="store_true", help="Export the parsed data to the configured Neo4j database")
    parser.add_argument("--rdf", action="store_true", help="Export the parsed data to a serialized RDF (Turtle) file")
    parser.add_argument("--all", action="store_true", help="Export to all available targets (Neo4j and RDF)")
    parser.add_argument("--embed", action="store_true", help="Generate and export vector embeddings to Neo4j")
    parser.add_argument(
        "--embed-only",
        action="store_true",
        help="Skip OWL parsing/import and generate vector embeddings directly from existing Neo4j nodes",
    )
    parser.add_argument(
        "--skip-existing",
        action="store_true",
        help="Skip nodes that already have an embedding property (enables resumable embedding runs)",
    )

    # Configuration Arguments (prefer environment variables over CLI flags for secrets)
    parser.add_argument("--input-file", default="../opencyc-src/opencyc-latest.owl.gz", help="Path to the input OpenCyc OWL file")
    parser.add_argument("--rdf-output", default="../export/opencyc-converted.ttl", help="Path to save the exported RDF TTL file")
    parser.add_argument(
        "--neo4j-uri",
        default=os.environ.get("NEO4J_URI", "bolt://localhost:7687"),
        help="Neo4j connection URI (default: $NEO4J_URI or bolt://localhost:7687)",
    )
    parser.add_argument(
        "--neo4j-user",
        default=os.environ.get("NEO4J_USER", "neo4j"),
        help="Neo4j username (default: $NEO4J_USER or neo4j)",
    )
    parser.add_argument(
        "--neo4j-password",
        default=os.environ.get("NEO4J_PASSWORD"),
        help="Neo4j password (prefer setting $NEO4J_PASSWORD environment variable)",
    )
    parser.add_argument("--batch-size", type=positive_int, default=5000, help="Batch size for Neo4j write operations")
    parser.add_argument("--embed-batch-size", type=positive_int, default=500, help="Batch size for vector embedding generation")
    return parser


def resolve_export_flags(args: argparse.Namespace) -> argparse.Namespace:
    args.do_neo4j = args.neo4j or args.all
    args.do_rdf = args.rdf or args.all

    if not args.do_neo4j and not args.do_rdf and not args.embed_only:
        print("No export target specified. Defaulting to Neo4j export only.")
        args.do_neo4j = True
        args.do_rdf = False
    return args


if __name__ == "__main__":
    parsed_args = resolve_export_flags(build_parser().parse_args())
    ingest_ontology(parsed_args)
