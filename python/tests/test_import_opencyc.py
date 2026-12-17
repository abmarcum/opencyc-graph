import argparse
import sys
import types
import unittest
from pathlib import Path

# Provide lightweight stub modules so unit tests run cleanly even without neo4j/rdflib installed
if "neo4j" not in sys.modules:
    neo4j_stub = types.ModuleType("neo4j")
    neo4j_stub.GraphDatabase = object
    sys.modules["neo4j"] = neo4j_stub

if "rdflib" not in sys.modules:
    rdflib_stub = types.ModuleType("rdflib")
    rdflib_stub.Graph = object
    rdflib_stub.Literal = object
    rdflib_stub.Namespace = object
    rdflib_stub.URIRef = object
    rdflib_ns_stub = types.ModuleType("rdflib.namespace")
    rdflib_ns_stub.RDFS = types.SimpleNamespace(label="label")
    sys.modules["rdflib"] = rdflib_stub
    sys.modules["rdflib.namespace"] = rdflib_ns_stub

PYTHON_DIR = Path(__file__).resolve().parents[1]
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

import import_opencyc  # noqa: E402


class DummyTx:
    def __init__(self, rows=None):
        self.calls = []
        self.rows = rows or []

    def run(self, query, **kwargs):
        self.calls.append((query, kwargs))
        return self.rows


class TestImportOpenCyc(unittest.TestCase):
    def test_clean_key_handles_special_and_edge_cases(self):
        self.assertEqual(import_opencyc.clean_key("subClassOf"), "subClassOf")
        self.assertEqual(import_opencyc.clean_key("foo-bar baz!"), "foo_bar_baz")
        self.assertEqual(import_opencyc.clean_key(""), "UNKNOWN")
        self.assertEqual(import_opencyc.clean_key("___"), "UNKNOWN")
        self.assertEqual(import_opencyc.clean_key("123abc"), "_123abc")

    def test_positive_int_validation(self):
        self.assertEqual(import_opencyc.positive_int("500"), 500)
        with self.assertRaises(argparse.ArgumentTypeError):
            import_opencyc.positive_int("0")
        with self.assertRaises(argparse.ArgumentTypeError):
            import_opencyc.positive_int("-10")

    def test_chunker_splits_evenly_and_with_remainder(self):
        self.assertEqual(list(import_opencyc.chunker([1, 2, 3, 4, 5], 2)), [[1, 2], [3, 4], [5]])
        self.assertEqual(list(import_opencyc.chunker([], 5)), [])

    def test_insert_edges_batch_rejects_cypher_injection(self):
        tx = DummyTx()
        import_opencyc.insert_edges_batch(
            tx,
            "SUBCLASSOF",
            [{"source": "Dog", "target": "Animal", "label": "sub class of"}],
        )
        self.assertEqual(len(tx.calls), 1)
        self.assertIn("`SUBCLASSOF`", tx.calls[0][0])

        for unsafe in ["", "TYPE`]->(x) DETACH DELETE x //", "123BAD", "A|B", "TYPE; DROP"]:
            with self.assertRaises(ValueError):
                import_opencyc.insert_edges_batch(tx, unsafe, [])

    def test_fetch_nodes_to_embed_keyset_and_skip_existing(self):
        tx = DummyTx(rows=[{"name": "Dog", "comment": "Canine"}])
        rows = import_opencyc.fetch_nodes_to_embed(tx, last_name="Cat", limit=100, skip_existing=True)
        self.assertEqual(rows, [{"name": "Dog", "comment": "Canine"}])
        query, params = tx.calls[0]
        self.assertIn("n.embedding IS NULL", query)
        self.assertIn("n.name > $last_name", query)
        self.assertEqual(params["last_name"], "Cat")
        self.assertEqual(params["limit"], 100)

    def test_cli_flags_embed_only_and_skip_existing(self):
        parser = import_opencyc.build_parser()
        args = import_opencyc.resolve_export_flags(
            parser.parse_args(["--embed-only", "--skip-existing", "--embed-batch-size", "250"])
        )
        self.assertTrue(args.embed_only)
        self.assertTrue(args.skip_existing)
        self.assertEqual(args.embed_batch_size, 250)
        self.assertFalse(args.do_neo4j)
        self.assertFalse(args.do_rdf)


if __name__ == "__main__":
    unittest.main()
