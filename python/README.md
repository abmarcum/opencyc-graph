

```
$ npm install express neo4j-driver cors
$ uv sync
$ source .venv/bin/activate 
$ python convert-owl-csv.py
$ cp ../data/neo4j_import_*.csv /var/lib/neo4j/import/
$ python create-node-summary-vertex-batch.py 
$ scp $BUCKET/ ../data/
$ deactivate
```
