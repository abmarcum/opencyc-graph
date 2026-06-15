const express = require('express');
const neo4j = require('neo4j-driver');
const router = express.Router();
const { driver, debugLog } = require('../services/neo4j');
const { getEmbedder } = require('../services/embedder');

router.post('/', async (req, res) => {
    const { searchTerm, name, useVector = false, skip = 0, limit = 50 } = req.body;
    const session = driver.session();

    let cypherQuery = '';
    const numSkip = parseInt(skip, 10);
    const numLimit = parseInt(limit, 10);
    let queryParams = { skip: neo4j.int(numSkip), limit: neo4j.int(numLimit) };

    if (name) {
        cypherQuery = `
            MATCH (n)
            WHERE n.guid = $name OR n.id = $name OR n.name = $name OR n.lowercase_name = toLower($name)
            OPTIONAL MATCH (n)-[r]-(m)
            RETURN n, r, m 
            SKIP $skip LIMIT $limit
        `;
        queryParams.name = name;
    } else if (searchTerm && useVector) {
        try {
            const embedder = await getEmbedder();
            const output = await embedder(searchTerm, { pooling: 'mean', normalize: true });
            const vector = Array.from(output.data);
            
            cypherQuery = `
                CALL db.index.vector.queryNodes('node_embedding', $limit, $vector) YIELD node AS n, score
                OPTIONAL MATCH (n)-[r]-(m)
                RETURN n, r, m, score
                SKIP $skip LIMIT 50
            `;
            queryParams.vector = vector;
        } catch (e) {
            console.error("Vector Search Error:", e);
            return res.status(500).json({ error: "Vector search failed" });
        }
    } else if (searchTerm) {
        cypherQuery = `
            MATCH (n)
            WHERE n.lowercase_name CONTAINS toLower($searchTerm) OR toLower(n.id) CONTAINS toLower($searchTerm) OR toLower(n.label) CONTAINS toLower($searchTerm)
            OPTIONAL MATCH (n)-[r]-(m)
            RETURN n, r, m 
            SKIP $skip LIMIT $limit
        `;
        queryParams.searchTerm = searchTerm;
    } else {
        cypherQuery = `
            MATCH (n)
            OPTIONAL MATCH (n)-[r]->(m)
            RETURN n, r, m 
            SKIP $skip LIMIT $limit
        `;
    }

    try {
        const result = await session.run(cypherQuery, queryParams);
        const elementsMap = new Map();
        const edgesMap = new Map();

        result.records.forEach(record => {
            const nodeN = record.get('n');
            const relR = record.get('r');
            const nodeM = record.get('m');

            if (nodeN) {
                const id = nodeN.properties.id || nodeN.properties.name;
                if (id && !elementsMap.has(id)) elementsMap.set(id, { data: { id, label: nodeN.properties.label || nodeN.properties.name || id, properties: { ...nodeN.properties } } });
            }
            if (nodeM) {
                const id = nodeM.properties.id || nodeM.properties.name;
                if (id && !elementsMap.has(id)) elementsMap.set(id, { data: { id, label: nodeM.properties.label || nodeM.properties.name || id, properties: { ...nodeM.properties } } });
            }
            if (relR && nodeN && nodeM) {
                const sourceId = nodeN.properties.id || nodeN.properties.name;
                const targetId = nodeM.properties.id || nodeM.properties.name;
                const edgeId = relR.elementId || (relR.identity ? relR.identity.toString() : Math.random().toString());

                if (sourceId && targetId && !edgesMap.has(edgeId)) {
                    edgesMap.set(edgeId, { data: { id: edgeId, source: sourceId, target: targetId, label: relR.properties.label || relR.type } });
                }
            }
        });

        res.json([...elementsMap.values(), ...edgesMap.values()]);
    } catch (error) {
        console.error("Neo4j Execution Pipeline Error:", error);
        res.status(500).json({ error: "Internal server data streaming error" });
    } finally {
        await session.close();
    }
});

module.exports = router;
