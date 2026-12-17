const express = require('express');
const router = express.Router();
const { getReadSession, resolveConcept, debugLog } = require('../services/neo4j');
const { embedText } = require('../services/embedder');
const {
    asNonEmptyString,
    parseBoundedInt,
    sanitizeRelTypesList
} = require('../services/validation');

const ALLOWED_DIRECTIONS = new Set(['outgoing', 'incoming', 'bidirectional']);
const ALLOWED_MODES = new Set(['proof', 'discovery']);

// 1. Upward Subsumption (Ancestors)
router.get('/ancestors', async (req, res) => {
    const concept = asNonEmptyString(req.query.concept);
    if (!concept) return res.status(400).json({ error: 'Valid concept parameter required' });

    debugLog(`\n[INFERENCE] --- Ancestor Query Initiated ---`);
    const session = getReadSession();
    try {
        const resolved = await resolveConcept(session, concept);
        if (!resolved) return res.json({ target: concept, inferredAncestors: [], message: 'Node not found.' });

        const query = `
            MATCH (c)
            WHERE elementId(c) = $nodeId
            MATCH (c)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..5]->(ancestor:CycConcept)
            RETURN DISTINCT coalesce(ancestor.name, ancestor.id) AS inferredName, ancestor.comment AS definition
            LIMIT 100
        `;
        const result = await session.run(query, { nodeId: resolved.nodeId });
        res.json({
            target: resolved.exactName,
            inferredAncestors: result.records.map(r => ({
                name: r.get('inferredName'),
                definition: r.get('definition') || 'No definition available.'
            }))
        });
    } catch (error) {
        console.error('[INFERENCE] Ancestors Error:', error);
        res.status(500).json({ error: 'Failed to compute ancestors' });
    } finally {
        await session.close();
    }
});

// 2. Downward Subsumption (Descendants)
router.get('/descendants', async (req, res) => {
    const concept = asNonEmptyString(req.query.concept);
    if (!concept) return res.status(400).json({ error: 'Valid concept parameter required' });

    debugLog(`\n[INFERENCE] --- Descendant Query Initiated ---`);
    const session = getReadSession();
    try {
        const resolved = await resolveConcept(session, concept);
        if (!resolved) return res.json({ target: concept, inferredDescendants: [], message: 'Node not found.' });

        const query = `
            MATCH (c)
            WHERE elementId(c) = $nodeId
            MATCH (descendant:CycConcept)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..5]->(c)
            RETURN DISTINCT coalesce(descendant.name, descendant.id) AS inferredName, descendant.guid AS guid
            LIMIT 100
        `;
        const result = await session.run(query, { nodeId: resolved.nodeId });
        res.json({
            target: resolved.exactName,
            inferredDescendants: result.records.map(r => ({
                name: r.get('inferredName'),
                guid: r.get('guid') || null
            }))
        });
    } catch (error) {
        console.error('[INFERENCE] Descendants Error:', error);
        res.status(500).json({ error: 'Failed to compute descendants' });
    } finally {
        await session.close();
    }
});

// 3. Explain Relationship (All Shortest Paths Proof)
router.get('/explain', async (req, res) => {
    const source = asNonEmptyString(req.query.source);
    const target = asNonEmptyString(req.query.target);
    if (!source || !target) return res.status(400).json({ error: 'Both source and target concepts required' });

    debugLog(`\n[INFERENCE] --- All Shortest Paths Proof Initiated ---`);
    const session = getReadSession();
    try {
        const [sourceResolved, targetResolved] = await Promise.all([
            resolveConcept(session, source),
            resolveConcept(session, target)
        ]);
        if (!sourceResolved || !targetResolved) {
            return res.json({ inference: false, message: 'Validation failed.' });
        }
        if (sourceResolved.nodeId === targetResolved.nodeId) {
            return res.json({
                inference: true,
                source: sourceResolved.exactName,
                target: targetResolved.exactName,
                paths: [sourceResolved.exactName],
                pathNodes: [sourceResolved.exactName],
                steps: 0
            });
        }

        const query = `
            MATCH (s), (t)
            WHERE elementId(s) = $sourceId AND elementId(t) = $targetId
            MATCH path = allShortestPaths((s)-[*1..4]-(t))
            RETURN nodes(path) AS logicNodes, relationships(path) AS logicRels
            LIMIT 3
        `;
        const result = await session.run(query, {
            sourceId: sourceResolved.nodeId,
            targetId: targetResolved.nodeId
        });
        if (result.records.length === 0) return res.json({ inference: false, message: 'No path found.' });

        const allPathNodes = [];
        const paths = result.records.map(record => {
            const nodes = record.get('logicNodes').map(n => n.properties.name || n.properties.id);
            const relTypes = record.get('logicRels').map(r => r.properties.label || r.type);
            allPathNodes.push(...nodes);
            let proof = nodes[0];
            for (let i = 0; i < relTypes.length; i++) proof += ` --[${relTypes[i]}]--> ${nodes[i + 1]}`;
            return proof;
        });

        const pathNodes = [...new Set(allPathNodes)];
        res.json({
            inference: true,
            source: sourceResolved.exactName,
            target: targetResolved.exactName,
            paths,
            pathNodes,
            steps: result.records[0].get('logicNodes').length - 1
        });
    } catch (error) {
        console.error('[INFERENCE] Explain Error:', error);
        res.status(500).json({ error: 'Failed to compute logical proof' });
    } finally {
        await session.close();
    }
});

// 4. EXPERT INFERENCE ENGINE
router.post('/advanced', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const source = asNonEmptyString(body.source);
    if (!source) return res.status(400).json({ success: false, error: 'Valid source concept is required.' });

    const mode = body.mode === undefined ? 'discovery' : body.mode;
    if (typeof mode !== 'string' || !ALLOWED_MODES.has(mode)) {
        return res.status(400).json({ success: false, error: "Invalid mode. Must be 'proof' or 'discovery'." });
    }

    const direction = body.direction === undefined ? 'outgoing' : body.direction;
    if (typeof direction !== 'string' || !ALLOWED_DIRECTIONS.has(direction)) {
        return res.status(400).json({ success: false, error: "Invalid direction. Must be 'outgoing', 'incoming', or 'bidirectional'." });
    }

    // Strict integer validation and upper bound prevents Cypher injection and graph traversal DoS
    const safeMaxHops = parseBoundedInt(body.maxHops, 4, 1, 10);
    if (safeMaxHops === null) {
        return res.status(400).json({ success: false, error: 'maxHops must be an integer between 1 and 10.' });
    }

    const validEdges = sanitizeRelTypesList(body.edgeTypes, 20);
    if (validEdges === null) {
        return res.status(400).json({ success: false, error: 'Invalid edgeTypes format. Use pipe-separated alphanumeric relationship names.' });
    }

    const session = getReadSession();
    try {
        const sourceResolved = await resolveConcept(session, source);
        if (!sourceResolved) {
            return res.json({ success: false, message: 'Source concept not found.' });
        }

        const relStr = validEdges.length > 0
            ? `:${validEdges.join('|')}*1..${safeMaxHops}`
            : `*1..${safeMaxHops}`;

        const leftArrow = direction === 'incoming' ? '<-' : '-';
        const rightArrow = direction === 'outgoing' ? '->' : '-';

        if (mode === 'proof') {
            const target = asNonEmptyString(body.target);
            if (!target) {
                return res.status(400).json({ success: false, error: 'Valid target concept is required for proof mode.' });
            }

            const targetResolved = await resolveConcept(session, target);
            if (!targetResolved) {
                return res.json({ success: false, message: 'Target concept not found.' });
            }

            if (sourceResolved.nodeId === targetResolved.nodeId) {
                return res.json({
                    success: true,
                    type: 'proof',
                    proofs: [{ proof: sourceResolved.exactName, steps: 0 }]
                });
            }

            const query = `
                MATCH (s), (t)
                WHERE elementId(s) = $sourceId AND elementId(t) = $targetId
                MATCH path = allShortestPaths((s)${leftArrow}[r${relStr}]${rightArrow}(t))
                RETURN nodes(path) AS logicNodes, relationships(path) AS logicRels
                LIMIT 3
            `;
            const result = await session.run(query, {
                sourceId: sourceResolved.nodeId,
                targetId: targetResolved.nodeId
            });
            if (result.records.length === 0) return res.json({ success: false, message: 'No path found.' });

            const proofs = result.records.map(record => {
                const nodes = record.get('logicNodes').map(n => n.properties.name || n.properties.id);
                const rels = record.get('logicRels').map(r => r.type);

                let proof = nodes[0];
                for (let i = 0; i < rels.length; i++) proof += ` --[${rels[i]}]--> ${nodes[i + 1]}`;
                return { proof, steps: nodes.length - 1 };
            });

            return res.json({ success: true, type: 'proof', proofs });
        } else {
            const query = `
                MATCH (s)
                WHERE elementId(s) = $sourceId
                MATCH (s)${leftArrow}[r${relStr}]${rightArrow}(m)
                RETURN DISTINCT coalesce(m.name, m.id) AS inferredName
                LIMIT 200
            `;
            const result = await session.run(query, { sourceId: sourceResolved.nodeId });
            return res.json({
                success: true,
                type: 'discovery',
                count: result.records.length,
                nodesFound: result.records.map(r => r.get('inferredName'))
            });
        }
    } catch (error) {
        console.error('[INFERENCE] Advanced Error:', error);
        res.status(500).json({ success: false, error: 'Advanced inference query failed.' });
    } finally {
        await session.close();
    }
});

// 5. Lowest Common Ancestor (LCA)
router.get('/lca', async (req, res) => {
    const source = asNonEmptyString(req.query.source);
    const target = asNonEmptyString(req.query.target);
    if (!source || !target) return res.status(400).json({ error: 'Both source and target required' });

    const session = getReadSession();
    try {
        const [sourceResolved, targetResolved] = await Promise.all([
            resolveConcept(session, source),
            resolveConcept(session, target)
        ]);
        if (!sourceResolved || !targetResolved) return res.json({ message: 'Validation failed' });

        const query = `
            MATCH (a), (b)
            WHERE elementId(a) = $sourceId AND elementId(b) = $targetId
            MATCH pathA = (a)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..4]->(ancestor:CycConcept)
            WHERE NOT toLower(coalesce(ancestor.name, '')) IN ['thing', 'entity', 'individual', 'collection', 'setormodelikeconcept']
            MATCH pathB = (b)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..4]->(ancestor)
            RETURN coalesce(ancestor.name, ancestor.id) AS lcaName,
                   length(pathA) + length(pathB) AS totalDist,
                   nodes(pathA) AS pathANodes,
                   nodes(pathB) AS pathBNodes
            ORDER BY totalDist ASC
            LIMIT 1
        `;
        const result = await session.run(query, {
            sourceId: sourceResolved.nodeId,
            targetId: targetResolved.nodeId
        });
        if (result.records.length === 0) return res.json({ message: 'No meaningful common ancestor found.' });

        const pathANodes = result.records[0].get('pathANodes').map(n => n.properties.name || n.properties.id);
        const pathBNodes = result.records[0].get('pathBNodes').map(n => n.properties.name || n.properties.id);
        const pathNodes = [...new Set([...pathANodes, ...pathBNodes])];

        res.json({
            lca: result.records[0].get('lcaName'),
            distance: result.records[0].get('totalDist').toNumber(),
            pathNodes
        });
    } catch (e) {
        console.error('[INFERENCE] LCA Error:', e);
        res.status(500).json({ error: 'Failed to compute lowest common ancestor.' });
    } finally {
        await session.close();
    }
});

// 6. Contradiction Detection (Disjointness)
router.get('/contradiction', async (req, res) => {
    const source = asNonEmptyString(req.query.source);
    const target = asNonEmptyString(req.query.target);
    if (!source || !target) return res.status(400).json({ error: 'Both source and target required' });

    const session = getReadSession();
    try {
        const [sourceResolved, targetResolved] = await Promise.all([
            resolveConcept(session, source),
            resolveConcept(session, target)
        ]);
        if (!sourceResolved || !targetResolved) {
            return res.json({ contradiction: false, message: 'One or both concepts were not found.' });
        }

        const query = `
            MATCH (a), (b)
            WHERE elementId(a) = $sourceId AND elementId(b) = $targetId
            MATCH (a)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*0..4]->(a_anc)
            WITH DISTINCT a_anc, b
            MATCH (b)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*0..4]->(b_anc)
            WITH DISTINCT a_anc, b_anc
            MATCH (a_anc)-[:DISJOINTWITH]-(b_anc)
            RETURN coalesce(a_anc.name, a_anc.id) AS aName, coalesce(b_anc.name, b_anc.id) AS bName
            LIMIT 1
        `;
        const result = await session.run(query, {
            sourceId: sourceResolved.nodeId,
            targetId: targetResolved.nodeId
        });
        if (result.records.length === 0) return res.json({ contradiction: false, message: 'No contradiction detected.' });
        const rec = result.records[0];
        res.json({
            contradiction: true,
            message: `Contradiction: ${rec.get('aName')} is structurally disjoint with ${rec.get('bName')}.`
        });
    } catch (e) {
        console.error('[INFERENCE] Contradiction Error:', e);
        res.status(500).json({ error: 'Failed to check contradictions.' });
    } finally {
        await session.close();
    }
});

// 7. Property Inheritance
router.get('/inheritance', async (req, res) => {
    const concept = asNonEmptyString(req.query.concept);
    if (!concept) return res.status(400).json({ error: 'Valid concept parameter required' });

    const session = getReadSession();
    try {
        const resolved = await resolveConcept(session, concept);
        if (!resolved) return res.json({ target: concept, properties: [] });

        const query = `
            MATCH (c)
            WHERE elementId(c) = $nodeId
            MATCH (c)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..4]->(anc)
            WITH DISTINCT anc
            MATCH (anc)-[r]->(val)
            WHERE NOT type(r) IN ['TYPE', 'SUBCLASSOF', 'DISJOINTWITH']
            RETURN DISTINCT coalesce(anc.name, anc.id) AS source, type(r) AS property, coalesce(val.name, val.id) AS value
            LIMIT 20
        `;
        const result = await session.run(query, { nodeId: resolved.nodeId });
        const properties = result.records.map(r => ({
            inheritedFrom: r.get('source'),
            property: r.get('property'),
            value: r.get('value')
        }));
        res.json({ target: resolved.exactName, properties });
    } catch (e) {
        console.error('[INFERENCE] Inheritance Error:', e);
        res.status(500).json({ error: 'Failed to compute inherited properties.' });
    } finally {
        await session.close();
    }
});

// 8. Semantic Similarity (Jaccard on ancestors)
router.get('/similarity', async (req, res) => {
    const source = asNonEmptyString(req.query.source);
    const target = asNonEmptyString(req.query.target);
    if (!source || !target) return res.status(400).json({ error: 'Both source and target required' });

    const session = getReadSession();
    try {
        const [sourceResolved, targetResolved] = await Promise.all([
            resolveConcept(session, source),
            resolveConcept(session, target)
        ]);
        if (!sourceResolved || !targetResolved) return res.json({ similarity: 0 });

        const query = `
            MATCH (a), (b)
            WHERE elementId(a) = $sourceId AND elementId(b) = $targetId
            OPTIONAL MATCH (a)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..4]->(n)
            WITH b, collect(DISTINCT elementId(n)) AS a_anc
            OPTIONAL MATCH (b)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..4]->(m)
            WITH a_anc, collect(DISTINCT elementId(m)) AS b_anc
            WITH [x IN a_anc WHERE x IN b_anc] AS intersection,
                 a_anc + [x IN b_anc WHERE NOT x IN a_anc] AS unionSet
            RETURN CASE WHEN size(unionSet) = 0 THEN 0.0 ELSE size(intersection) * 1.0 / size(unionSet) END AS similarity
        `;
        const result = await session.run(query, {
            sourceId: sourceResolved.nodeId,
            targetId: targetResolved.nodeId
        });
        if (result.records.length === 0) return res.json({ similarity: 0 });
        res.json({ similarity: result.records[0].get('similarity') });
    } catch (e) {
        console.error('[INFERENCE] Similarity Error:', e);
        res.status(500).json({ error: 'Failed to compute semantic similarity.' });
    } finally {
        await session.close();
    }
});

// 9. Find Semantically Similar (Vector k-NN)
router.get('/similar-vector', async (req, res) => {
    const concept = asNonEmptyString(req.query.concept);
    if (!concept) return res.status(400).json({ error: 'Valid concept parameter required' });

    const session = getReadSession();
    try {
        const resolved = await resolveConcept(session, concept);
        if (!resolved) return res.status(404).json({ error: 'Node not found.' });

        // Fetch stored embedding (avoids re-running ML inference when already indexed in Neo4j)
        const nodeQuery = `
            MATCH (n)
            WHERE elementId(n) = $nodeId
            RETURN n.embedding AS embedding, n.comment AS comment, n.name AS name, n.id AS id
        `;
        const nodeResult = await session.run(nodeQuery, { nodeId: resolved.nodeId });
        if (nodeResult.records.length === 0) return res.status(404).json({ error: 'Node not found.' });

        const rec = nodeResult.records[0];
        let vector = rec.get('embedding');
        if (!Array.isArray(vector) || vector.length === 0) {
            const textToEmbed = rec.get('comment') || rec.get('name') || rec.get('id');
            vector = await embedText(textToEmbed);
        }

        // Find nearest 6 nodes (excluding the target node itself)
        const vectorQuery = `
            CALL db.index.vector.queryNodes('node_embedding', 6, $vector) YIELD node AS n, score
            WHERE elementId(n) <> $nodeId
            RETURN n.name AS name, n.id AS id, score
            LIMIT 5
        `;
        const vectorResult = await session.run(vectorQuery, { vector, nodeId: resolved.nodeId });
        const results = vectorResult.records.map(r => ({
            name: r.get('name') || r.get('id'),
            score: r.get('score')
        }));

        res.json({ results });
    } catch (e) {
        console.error('[INFERENCE] Similar Vector Error:', e);
        res.status(500).json({ error: 'Failed to compute semantically similar concepts.' });
    } finally {
        await session.close();
    }
});

module.exports = router;
