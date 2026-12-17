const express = require('express');
const neo4j = require('neo4j-driver');
const router = express.Router();
const { getReadSession, resolveConcept } = require('../services/neo4j');
const { embedText } = require('../services/embedder');
const {
    MAX_CONCEPT_LENGTH,
    MAX_TEXT_LENGTH,
    asNonEmptyString,
    parseBoundedInt,
    stripInternalNodeProps
} = require('../services/validation');

router.post('/', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { searchTerm, name, useVector = false, skip = 0, limit = 50 } = body;

    const numSkip = parseBoundedInt(skip, 0, 0, 10000);
    const numLimit = parseBoundedInt(limit, 50, 1, 200);
    if (numSkip === null || numLimit === null) {
        return res.status(400).json({ error: 'Invalid pagination parameters.' });
    }

    const session = getReadSession();

    try {
        let cypherQuery = '';
        let queryParams = { skip: neo4j.int(numSkip), limit: neo4j.int(numLimit) };

        if (name !== undefined && name !== null && name !== '') {
            const cleanName = asNonEmptyString(name, MAX_CONCEPT_LENGTH);
            if (!cleanName) {
                return res.status(400).json({ error: 'Invalid concept name parameter.' });
            }

            const resolved = await resolveConcept(session, cleanName);
            if (!resolved) {
                return res.json([]);
            }

            cypherQuery = `
                MATCH (n)
                WHERE elementId(n) = $nodeId
                OPTIONAL MATCH (n)-[r]-(m)
                RETURN n, r, m
                SKIP $skip LIMIT $limit
            `;
            queryParams.nodeId = resolved.nodeId;
        } else if (searchTerm !== undefined && searchTerm !== null && searchTerm !== '' && Boolean(useVector)) {
            const cleanSearch = asNonEmptyString(searchTerm, MAX_TEXT_LENGTH);
            if (!cleanSearch) {
                return res.status(400).json({ error: 'Invalid searchTerm parameter.' });
            }

            try {
                const vector = await embedText(cleanSearch);
                const k = Math.min(numSkip + numLimit, 50);

                cypherQuery = `
                    CALL db.index.vector.queryNodes('node_embedding', $k, $vector) YIELD node AS n, score
                    WITH n, score
                    SKIP $skip LIMIT $limit
                    CALL {
                        WITH n
                        OPTIONAL MATCH (n)-[r]-(m)
                        RETURN r, m
                        LIMIT 10
                    }
                    RETURN n, r, m, score
                `;
                queryParams.vector = vector;
                queryParams.k = neo4j.int(k);
            } catch (e) {
                console.error('Vector Search Error:', e);
                return res.status(500).json({ error: 'Vector search failed' });
            }
        } else if (searchTerm !== undefined && searchTerm !== null && searchTerm !== '') {
            const cleanSearch = asNonEmptyString(searchTerm, MAX_CONCEPT_LENGTH);
            if (!cleanSearch) {
                return res.status(400).json({ error: 'Invalid searchTerm parameter.' });
            }

            cypherQuery = `
                MATCH (n:CycConcept)
                WHERE n.lowercase_name CONTAINS toLower($searchTerm)
                WITH n
                SKIP $skip LIMIT $limit
                CALL {
                    WITH n
                    OPTIONAL MATCH (n)-[r]-(m)
                    RETURN r, m
                    LIMIT 3
                }
                RETURN n, r, m
            `;
            queryParams.searchTerm = cleanSearch;
        } else {
            cypherQuery = `
                MATCH (n:CycConcept)
                WITH n
                SKIP $skip LIMIT $limit
                CALL {
                    WITH n
                    OPTIONAL MATCH (n)-[r]->(m)
                    RETURN r, m
                    LIMIT 3
                }
                RETURN n, r, m
            `;
        }

        const result = await session.run(cypherQuery, queryParams);
        const elementsMap = new Map();
        const edgesMap = new Map();

        result.records.forEach(record => {
            const nodeN = record.get('n');
            const relR = record.get('r');
            const nodeM = record.get('m');

            if (nodeN) {
                const id = nodeN.properties.id || nodeN.properties.name;
                if (id && !elementsMap.has(id)) {
                    elementsMap.set(id, {
                        data: {
                            id,
                            label: nodeN.properties.label || nodeN.properties.name || id,
                            properties: stripInternalNodeProps(nodeN.properties)
                        }
                    });
                }
            }
            if (nodeM) {
                const id = nodeM.properties.id || nodeM.properties.name;
                if (id && !elementsMap.has(id)) {
                    elementsMap.set(id, {
                        data: {
                            id,
                            label: nodeM.properties.label || nodeM.properties.name || id,
                            properties: stripInternalNodeProps(nodeM.properties)
                        }
                    });
                }
            }
            if (relR && nodeN && nodeM) {
                const nId = nodeN.properties.id || nodeN.properties.name;
                const mId = nodeM.properties.id || nodeM.properties.name;
                const isReversed = relR.startNodeElementId && nodeM.elementId && relR.startNodeElementId === nodeM.elementId;
                const sourceId = isReversed ? mId : nId;
                const targetId = isReversed ? nId : mId;
                const edgeId = relR.elementId || (relR.identity ? relR.identity.toString() : `${sourceId}-${relR.type}-${targetId}`);

                if (sourceId && targetId && !edgesMap.has(edgeId)) {
                    edgesMap.set(edgeId, {
                        data: {
                            id: edgeId,
                            source: sourceId,
                            target: targetId,
                            label: relR.properties.label || relR.type
                        }
                    });
                }
            }
        });

        res.json([...elementsMap.values(), ...edgesMap.values()]);
    } catch (error) {
        console.error('Neo4j Execution Pipeline Error:', error);
        res.status(500).json({ error: 'Internal server data streaming error' });
    } finally {
        await session.close();
    }
});

module.exports = router;
