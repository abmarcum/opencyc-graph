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
    sanitizeRelTypesList,
    stripInternalNodeProps
} = require('../services/validation');

// GET /api/explore/suggest?q=...&limit=8 - Fast indexed prefix autocomplete
router.get('/suggest', async (req, res) => {
    const q = asNonEmptyString(req.query.q, 100);
    if (!q || q.length < 1) {
        return res.json({ suggestions: [] });
    }

    const numLimit = parseBoundedInt(req.query.limit, 8, 1, 20);
    if (numLimit === null) {
        return res.status(400).json({ error: 'Invalid limit parameter.' });
    }

    const session = getReadSession();
    try {
        // Fast RANGE/TEXT index prefix lookup on lowercase_name
        const prefixQuery = `
            MATCH (n:CycConcept)
            WHERE n.lowercase_name STARTS WITH toLower($q)
            RETURN coalesce(n.name, n.id) AS name, n.guid AS guid, n.comment AS comment
            LIMIT $limit
        `;
        const prefixRes = await session.run(prefixQuery, { q, limit: neo4j.int(numLimit) });
        const suggestions = [];
        const seen = new Set();

        for (const r of prefixRes.records) {
            const name = r.get('name');
            if (name && !seen.has(name)) {
                seen.add(name);
                suggestions.push({
                    name,
                    guid: r.get('guid') || null,
                    comment: r.get('comment') ? String(r.get('comment')).slice(0, 140) : ''
                });
            }
        }

        // Fill remaining slots with substring CONTAINS if prefix returned fewer than requested
        if (suggestions.length < numLimit && q.length >= 2) {
            const remaining = numLimit - suggestions.length;
            const containsQuery = `
                MATCH (n:CycConcept)
                WHERE n.lowercase_name CONTAINS toLower($q)
                  AND NOT n.lowercase_name STARTS WITH toLower($q)
                RETURN coalesce(n.name, n.id) AS name, n.guid AS guid, n.comment AS comment
                LIMIT $remaining
            `;
            const containsRes = await session.run(containsQuery, { q, remaining: neo4j.int(remaining) });
            for (const r of containsRes.records) {
                const name = r.get('name');
                if (name && !seen.has(name)) {
                    seen.add(name);
                    suggestions.push({
                        name,
                        guid: r.get('guid') || null,
                        comment: r.get('comment') ? String(r.get('comment')).slice(0, 140) : ''
                    });
                }
            }
        }

        res.json({ suggestions });
    } catch (error) {
        console.error('[EXPLORE] Suggest Error:', error);
        res.status(500).json({ error: 'Autocomplete lookup failed.' });
    } finally {
        await session.close();
    }
});

router.post('/', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { searchTerm, name, edgeTypes, useVector = false, skip = 0, limit = 50 } = body;

    const numSkip = parseBoundedInt(skip, 0, 0, 10000);
    const numLimit = parseBoundedInt(limit, 50, 1, 200);
    if (numSkip === null || numLimit === null) {
        return res.status(400).json({ error: 'Invalid pagination parameters.' });
    }

    const validEdgeTypes = edgeTypes !== undefined ? sanitizeRelTypesList(edgeTypes, 20) : [];
    if (validEdgeTypes === null) {
        return res.status(400).json({ error: 'Invalid edgeTypes parameter.' });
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

            const relFilter = validEdgeTypes.length > 0 ? `:${validEdgeTypes.join('|')}` : '';
            cypherQuery = `
                MATCH (n)
                WHERE elementId(n) = $nodeId
                OPTIONAL MATCH (n)-[r${relFilter}]-(m)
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
