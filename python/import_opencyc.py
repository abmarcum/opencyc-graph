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

import gzip
import logging
import re
import argparse
import sys
from collections import defaultdict
from urllib.parse import quote
from rdflib import Graph, URIRef, Literal, Namespace
from rdflib.namespace import RDF, RDFS, OWL
from neo4j import GraphDatabase
from typing import Any, Dict, Iterator, List
from concurrent.futures import ThreadPoolExecutor, as_completed

# Suppress rdflib's noisy datatype conversion errors
logging.getLogger("rdflib.term").setLevel(logging.CRITICAL)

def get_short_name(graph: Graph, node: Any) -> str:
    """Formats URIs cleanly."""
    try:
        return graph.namespace_manager.compute_qname(node)[2]
    except Exception:
        return str(node).split('#')[-1].split('/')[-1]

def clean_key(key_string: str) -> str:
    """Ensures property and relationship names are valid in Neo4j."""
    return re.sub(r'[^A-Za-z0-9]', '_', key_string)

def chunker(seq: List[Any], size: int) -> Iterator[List[Any]]:
    """Yields successive chunks for Neo4j batching."""
    for pos in range(0, len(seq), size):
        yield seq[pos:pos + size]

# --- Neo4j Transaction Functions ---

def setup_database(tx: Any):
    """Ensures MERGE operations are fast."""
    tx.run("CREATE CONSTRAINT cyc_concept_name IF NOT EXISTS FOR (c:CycConcept) REQUIRE c.name IS UNIQUE")
    tx.run("CREATE INDEX cyc_lowercase_name IF NOT EXISTS FOR (c:CycConcept) ON (c.lowercase_name)")

def insert_nodes_batch(tx, batch):
    query = """
    UNWIND $batch AS row
    MERGE (n:CycConcept {name: row.name})
    SET n += row.properties
    """
    tx.run(query, batch=batch)

def insert_edges_batch(tx, rel_type, batch):
    query = f"""
    UNWIND $batch AS row
    MATCH (source:CycConcept {{name: row.source}})
    MATCH (target:CycConcept {{name: row.target}})
    MERGE (source)-[r:`{rel_type}`]->(target)
    SET r.label = row.label
    """
    tx.run(query, batch=batch)

# --- RDF Export Function ---

def export_converted_rdf(final_nodes, remapped_edges, output_path):
    print(f"\n--- Exporting converted data to RDF ({output_path}) ---")
    out_g = Graph()
    
    # Define a clean custom namespace for the English data
    CYC = Namespace("http://opencyc.org/converted/")
    out_g.bind("cyc", CYC)
    
    def make_uri(name):
        """Creates a safe URI from plain English strings."""
        safe_name = quote(name.replace(' ', '_'))
        return CYC[safe_name]
        
    print("   Adding nodes to local RDF graph...")
    for node in final_nodes:
        subj = make_uri(node["name"])
        out_g.add((subj, RDFS.label, Literal(node["name"])))
        
        for k, v in node["properties"].items():
            # Skip internal routing variables we used during processing
            if k in ["guid", "_resolved_name"]: 
                continue
                
            # Re-split our piped multi-values so they are proper individual RDF triples
            values = str(v).split(" | ")
            prop_uri = CYC[clean_key(k)]
            
            for val in values:
                out_g.add((subj, prop_uri, Literal(val.strip())))
                
    print("   Adding edges to local RDF graph...")
    for rel_type, edges in remapped_edges.items():
        pred = CYC[clean_key(rel_type)]
        for edge in edges:
            subj = make_uri(edge["source"])
            obj = make_uri(edge["target"])
            out_g.add((subj, pred, obj))
            
    print("   Serializing graph to disk (this may take a minute)...")
    out_g.serialize(destination=output_path, format='turtle')
    print("   RDF Export Complete!")

# --- Main Extraction and Ingestion ---

def ingest_ontology(args):
    g = Graph()
    print(f"\n1. Decompressing and parsing '{args.input_file}'...")
    
    with gzip.open(args.input_file, 'rb') as f:
        g.parse(file=f, format='xml')
        
    print(f"   Done! Loaded {len(g)} triples into memory.\n")
    print("2. Restructuring RDF into Property Graph format...")

    nodes_dict = {}
    raw_edges = []  # Changed to a flat list to hold raw GUIDs temporarily

    # Process every triple
    for s, p, o in g:
        if not isinstance(s, URIRef):
            continue
            
        s_name = get_short_name(g, s)
        p_guid = get_short_name(g, p) # We use the raw GUID for lookups now

        # We keep the dictionary keyed by the GUID (s_name) during parsing
        if s_name not in nodes_dict:
            node_data = {}
            if "sw.opencyc.org" not in str(s):
                node_data["uri"] = str(s)
            nodes_dict[s_name] = node_data

        # RULE: Wikipedia links -> 'wiki_url' and ensure they are clickable HTTPS
        if "wikipedia.org" in str(o):
            val = str(o).replace('\n', ' ').strip()
            if val.startswith("http://"):
                val = val.replace("http://", "https://", 1)
            elif not val.startswith("https://"):
                val = re.sub(r'^.*?(?=[a-zA-Z0-9-]+\.wikipedia\.org)', 'https://', val)

            if "wiki_url" in nodes_dict[s_name]:
                if val not in nodes_dict[s_name]["wiki_url"]:
                    nodes_dict[s_name]["wiki_url"] += f" | {val}"
            else:
                nodes_dict[s_name]["wiki_url"] = val
            continue 

        if isinstance(o, Literal):
            val = str(o).replace('\n', ' ').strip()
            
            # RULE: Intercept the rdfs:label to use as the Neo4j Primary Name
            if p_guid == 'label':
                val = val.replace('_', ' ')
                val = re.sub(r'(?<=[a-z])(?=[A-Z])', ' ', val)
                val = re.sub(r'\s+', ' ', val).strip()
                
                if '_primary_label' not in nodes_dict[s_name]:
                    nodes_dict[s_name]['_primary_label'] = val
                else:
                    if 'alias' in nodes_dict[s_name]:
                        nodes_dict[s_name]['alias'] += f" | {val}"
                    else:
                        nodes_dict[s_name]['alias'] = val
                        
            # RULE: Clean comment fields
            elif p_guid == 'comment':
                val = re.sub(r'<?https?://sw\.opencyc\.org[^\s>]*>?', '', val)
                val = re.sub(r'\s+', ' ', val).strip()
                
                if val:
                    if p_guid in nodes_dict[s_name]:
                        nodes_dict[s_name][p_guid] += f" | {val}"
                    else:
                        nodes_dict[s_name][p_guid] = val
                        
            # RULE: Store alternative names/pluralizations
            elif p_guid.startswith('Mx4'):
                if 'alias' in nodes_dict[s_name]:
                    nodes_dict[s_name]['alias'] += f" | {val}"
                else:
                    nodes_dict[s_name]['alias'] = val
                    
            # Standard properties
            else:
                clean_p = clean_key(p_guid) # Safe Neo4j property key
                if clean_p in nodes_dict[s_name]:
                    nodes_dict[s_name][clean_p] += f" | {val}"
                else:
                    nodes_dict[s_name][clean_p] = val
                
        elif isinstance(o, URIRef):
            o_name = get_short_name(g, o)
            
            # Store the raw GUID of the predicate. We will translate it in Step 2b.
            raw_edges.append({
                "source_guid": s_name, 
                "target_guid": o_name,
                "predicate_guid": p_guid 
            })

    print("   Resolving plain English names and remapping relationships...")
    
    # Step 2b: Resolve names and remap edges
    final_nodes = []
    for guid, data in nodes_dict.items():
        final_name = data.pop('_primary_label', guid)
        data['guid'] = guid 
        data['lowercase_name'] = final_name.lower()
        
        final_nodes.append({
            "name": final_name,
            "properties": data
        })
        nodes_dict[guid]['_resolved_name'] = final_name

    remapped_edges = defaultdict(list)
    for edge in raw_edges:
        src_guid = edge["source_guid"]
        tgt_guid = edge["target_guid"]
        pred_guid = edge["predicate_guid"]
        
        # Translate source and target to English
        src_name = nodes_dict.get(src_guid, {}).get("_resolved_name", src_guid)
        tgt_name = nodes_dict.get(tgt_guid, {}).get("_resolved_name", tgt_guid)
        
        # Translate the predicate (relationship) to English using the exact same logic
        pred_english = nodes_dict.get(pred_guid, {}).get("_resolved_name", pred_guid)
        
        # Format for Neo4j structural Relationship Type (e.g., "IS_A", "SUB_CLASS_OF")
        rel_type = clean_key(pred_english).upper()
        
        # Format for the human-readable visual label (e.g., "is a", "sub class of")
        readable_label = re.sub(r'(?<=[a-z])(?=[A-Z])', ' ', pred_english).replace('_', ' ').lower()
        
        remapped_edges[rel_type].append({
            "source": src_name, 
            "target": tgt_name,
            "label": readable_label
        })

    print(f"   Done! Found {len(final_nodes)} distinct concepts and {sum(len(v) for v in remapped_edges.values())} relationships.\n")

    if args.do_neo4j:
        print("--- Connecting to Neo4j and writing data ---")
        with GraphDatabase.driver(args.neo4j_uri, auth=(args.neo4j_user, args.neo4j_password)) as driver:
            with driver.session() as session:
                session.execute_write(setup_database)
                
                total_node_batches = (len(final_nodes) // args.batch_size) + 1
                
                print("   Writing Nodes...")
                for i, batch in enumerate(chunker(final_nodes, args.batch_size), 1):
                    session.execute_write(insert_nodes_batch, batch)
                    print(f"   -> Wrote Node Batch {i}/{total_node_batches}")

                print("   Writing Relationships...")
                for rel_type, edges in remapped_edges.items():
                    total_edge_batches = (len(edges) // args.batch_size) + 1
                    for i, batch in enumerate(chunker(edges, args.batch_size), 1):
                        session.execute_write(insert_edges_batch, rel_type, batch)
                    print(f"   -> Created {len(edges)} [{rel_type}] relationships.")

                if args.embed:
                    print("\n   --- Generating Vector Embeddings ---")
                    try:
                        from sentence_transformers import SentenceTransformer
                        print("   Loading 'all-MiniLM-L6-v2' model...")
                        model = SentenceTransformer('all-MiniLM-L6-v2')
                    except ImportError:
                        print("   ERROR: sentence-transformers not installed.")
                        print("   Please run `uv pip install sentence-transformers torch`")
                        return

                    try:
                        session.execute_write(lambda tx: tx.run("CREATE VECTOR INDEX node_embedding IF NOT EXISTS FOR (n:CycConcept) ON (n.embedding) OPTIONS {indexConfig: { `vector.dimensions`: 384, `vector.similarity_function`: 'cosine'}}"))
                    except Exception as e:
                        print(f"   Note: Could not create vector index (might already exist or Neo4j version doesn't support it): {e}")

                    def embed_batch(tx, batch):
                        texts = [b['text'] for b in batch]
                        embeddings = model.encode(texts)
                        query = """
                        UNWIND $records AS record
                        MATCH (n:CycConcept {name: record.name})
                        SET n.embedding = record.embedding
                        """
                        records = [{'name': b['name'], 'embedding': emb.tolist()} for b, emb in zip(batch, embeddings)]
                        tx.run(query, records=records)

                    embed_data = []
                    for node in final_nodes:
                        name = node.get('name', '')
                        comment = node.get('properties', {}).get('comment', '')
                        text_to_embed = f"{name} {comment}".strip()
                        if text_to_embed:
                            embed_data.append({'name': name, 'text': text_to_embed})

                    total_emb_batches = (len(embed_data) // 500) + 1
                    for i, batch in enumerate(chunker(embed_data, 500), 1):
                        session.execute_write(embed_batch, batch)
                        print(f"   -> Embedded batch {i}/{total_emb_batches}")
                    print("   -> Finished generating embeddings.")
    else:
        print("--- Skipping Neo4j export ---")

    if args.do_rdf:
        export_converted_rdf(final_nodes, remapped_edges, args.rdf_output)
    else:
        print("\n--- Skipping RDF export ---")

    print("\nExtraction and Ingestion Complete!")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Process and export the OpenCyc ontology.")
    
    # Export Target Flags
    parser.add_argument('--neo4j', action='store_true', help="Export the parsed data to the configured Neo4j database")
    parser.add_argument('--rdf', action='store_true', help="Export the parsed data to a serialized RDF (Turtle) file")
    parser.add_argument('--all', action='store_true', help="Export to all available targets (Neo4j and RDF)")
    parser.add_argument('--embed', action='store_true', help="Generate and export vector embeddings to Neo4j")

    # Configuration Arguments
    parser.add_argument('--input-file', default='../opencyc-src/opencyc-latest.owl.gz', help="Path to the input OpenCyc OWL file")
    parser.add_argument('--rdf-output', default='../export/opencyc-converted.ttl', help="Path to save the exported RDF TTL file")
    parser.add_argument('--neo4j-uri', default='bolt://localhost:7687', help="Neo4j connection URI")
    parser.add_argument('--neo4j-user', default='neo4j', help="Neo4j username")
    parser.add_argument('--neo4j-password', default='helloworld', help="Neo4j password")
    parser.add_argument('--batch-size', type=int, default=5000, help="Batch size for Neo4j write operations")

    args = parser.parse_args()

    # Determine final export flags
    args.do_neo4j = args.neo4j or args.all
    args.do_rdf = args.rdf or args.all

    # If no specific target was requested, default to Neo4j only
    if not args.do_neo4j and not args.do_rdf:
        print("No export target specified. Defaulting to Neo4j export only.")
        args.do_neo4j = True
        args.do_rdf = False

    ingest_ontology(args)
