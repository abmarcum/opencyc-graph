const express = require('express');
const neo4j = require('neo4j-driver');
const router = express.Router();
const { getReadSession, resolveConcept, debugLog } = require('../services/neo4j');
const { embedText } = require('../services/embedder');
const {
    MAX_TEXT_LENGTH,
    asNonEmptyString,
    parseBoundedInt,
    parseBoundedFloat,
    sanitizeRelTypesList
} = require('../services/validation');

router.post('/', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { action, params } = body;

    if (typeof action !== 'string' || !action.trim()) {
        return res.status(400).json({ error: "Missing or invalid 'action' parameter." });
    }
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
        return res.status(400).json({ error: "Missing or invalid 'params' configuration block." });
    }

    debugLog(`[GraphRAG Agent] Action invoked: "${action}"`);
    const session = getReadSession();

    try {
        switch (action) {
            case 'resolve': {
                const text = asNonEmptyString(params.text, MAX_TEXT_LENGTH);
                if (!text) return res.status(400).json({ error: "Resolution requires a valid 'text' string parameter." });

                const useVector = params.useVector !== undefined ? Boolean(params.useVector) : true;
                const threshold = parseBoundedFloat(params.threshold, 0.4, 0.0, 1.0);
                if (threshold === null) {
                    return res.status(400).json({ error: 'threshold must be a number between 0 and 1.' });
                }

                let entities = [];

                if (useVector) {
                    try {
                        const embedding = await embedText(text);

                        const vectorQuery = `
                            CALL db.index.vector.queryNodes('node_embedding', 5, $embedding)
                            YIELD node AS n, score
                            WHERE score >= $threshold
                            RETURN coalesce(n.name, n.id) AS entityId, n.comment AS comment, labels(n) AS systemLabels, score, COUNT { (n)--() } AS centrality
                            ORDER BY score DESC
                        `;
                        const vResult = await session.run(vectorQuery, { embedding, threshold });
                        entities = vResult.records.map(r => ({
                            entityId: r.get('entityId'),
                            comment: r.get('comment') || 'No explanatory notes available.',
                            types: r.get('systemLabels'),
                            score: r.get('score'),
                            centrality: r.get('centrality').toNumber()
                        }));
                    } catch (e) {
                        console.error('Vector search failed (falling back to text):', e.message);
                    }
                }

                if (entities.length === 0) {
                    const resolved = await resolveConcept(session, text);
                    if (resolved) {
                        const query = `
                            MATCH (n)
                            WHERE elementId(n) = $nodeId
                            RETURN coalesce(n.name, n.id) AS entityId, n.comment AS comment, labels(n) AS systemLabels, COUNT { (n)--() } AS centrality
                            LIMIT 1
                        `;
                        const result = await session.run(query, { nodeId: resolved.nodeId });
                        entities = result.records.map(r => ({
                            entityId: r.get('entityId'),
                            comment: r.get('comment') || 'No explanatory notes available.',
                            types: r.get('systemLabels'),
                            score: 1.0,
                            centrality: r.get('centrality').toNumber()
                        }));
                    }
                }

                return res.json({ contextType: 'entity_resolution', matches: entities });
            }

            case 'subgraph': {
                const entityId = asNonEmptyString(params.entityId);
                if (!entityId) return res.status(400).json({ error: "Subgraph extraction requires a valid 'entityId'." });

                const maxHops = parseBoundedInt(params.depth, 1, 1, 2);
                const safeLimit = parseBoundedInt(params.limit, 50, 1, 200);
                if (maxHops === null || safeLimit === null) {
                    return res.status(400).json({ error: 'Invalid depth (1-2) or limit (1-200) parameter.' });
                }

                const safeIncludes = params.includeEdges !== undefined ? sanitizeRelTypesList(params.includeEdges, 20) : [];
                const safeExcludes = params.excludeEdges !== undefined ? sanitizeRelTypesList(params.excludeEdges, 20) : [];
                if (safeIncludes === null || safeExcludes === null) {
                    return res.status(400).json({ error: 'includeEdges and excludeEdges must contain valid alphanumeric relationship types.' });
                }

                const resolved = await resolveConcept(session, entityId);
                if (!resolved) {
                    return res.json({
                        contextType: 'knowledge_subgraph',
                        targetEntity: entityId,
                        definition: 'Concept not found.',
                        factsText: ''
                    });
                }

                const edgeFilter = safeIncludes.length > 0 ? `:${safeIncludes.join('|')}` : '';

                const query = `
                    MATCH (s)
                    WHERE elementId(s) = $nodeId
                    OPTIONAL MATCH path = (s)-[r${edgeFilter}*1..${maxHops}]-(m)
                    WITH s.comment AS baselineComment, relationships(path) AS rels
                    UNWIND CASE WHEN rels IS NULL OR size(rels) = 0 THEN [null] ELSE rels END AS rel
                    WITH baselineComment, rel
                    WHERE rel IS NULL OR size($excludeEdges) = 0 OR NOT type(rel) IN $excludeEdges
                    RETURN DISTINCT
                        baselineComment,
                        CASE WHEN rel IS NOT NULL THEN coalesce(startNode(rel).name, startNode(rel).id) END AS subject,
                        CASE WHEN rel IS NOT NULL THEN coalesce(rel.label, type(rel)) END AS predicate,
                        CASE WHEN rel IS NOT NULL THEN coalesce(endNode(rel).name, endNode(rel).id) END AS object
                    LIMIT $limit
                `;

                const result = await session.run(query, {
                    nodeId: resolved.nodeId,
                    excludeEdges: safeExcludes,
                    limit: neo4j.int(safeLimit)
                });

                const baselineComment = result.records.length > 0 ? result.records[0].get('baselineComment') : '';
                const triplets = result.records
                    .filter(r => r.get('subject') && r.get('object'))
                    .map(r => {
                        const sub = r.get('subject');
                        const pred = (r.get('predicate') || 'related to').replace(/_/g, ' ').toLowerCase();
                        const obj = r.get('object');
                        return `The concept "${sub}" ${pred} the concept "${obj}".`;
                    });

                return res.json({
                    contextType: 'knowledge_subgraph',
                    targetEntity: resolved.exactName,
                    definition: baselineComment || 'Axiomatic concept.',
                    factsText: triplets.join('\n')
                });
            }

            case 'connect': {
                const { entities } = params;
                if (!Array.isArray(entities) || entities.length < 2) {
                    return res.status(400).json({ error: 'Connection mapping requires an array of at least 2 distinct entities.' });
                }

                const source = asNonEmptyString(entities[0]);
                const target = asNonEmptyString(entities[1]);
                if (!source || !target) {
                    return res.status(400).json({ error: 'Entities must be valid non-empty strings.' });
                }

                const [sourceResolved, targetResolved] = await Promise.all([
                    resolveConcept(session, source),
                    resolveConcept(session, target)
                ]);
                if (!sourceResolved || !targetResolved) {
                    return res.json({
                        contextType: 'relationship_bridge',
                        connected: false,
                        message: 'One or both entities were not found.'
                    });
                }

                if (sourceResolved.nodeId === targetResolved.nodeId) {
                    return res.json({
                        contextType: 'relationship_bridge',
                        connected: true,
                        pathStrings: [sourceResolved.exactName],
                        depth: 0
                    });
                }

                const query = `
                    MATCH (s), (t)
                    WHERE elementId(s) = $sourceId AND elementId(t) = $targetId
                    MATCH path = SHORTEST 3 PATHS (s) ( ()-[]-(m) WHERE m = t OR COUNT { (m)--() } <= 1000 ){1,8} (t)
                    RETURN [n IN nodes(path) | coalesce(n.name, n.id)] AS nodeChain,
                           [r IN relationships(path) | coalesce(r.label, type(r))] AS relChain
                    LIMIT 3
                `;
                const result = await session.run(query, {
                    sourceId: sourceResolved.nodeId,
                    targetId: targetResolved.nodeId
                });

                if (result.records.length === 0) {
                    return res.json({
                        contextType: 'relationship_bridge',
                        connected: false,
                        message: `No ontological links connect '${sourceResolved.exactName}' and '${targetResolved.exactName}' within bounds.`
                    });
                }

                const paths = result.records.map(record => {
                    const nodeChain = record.get('nodeChain');
                    const relChain = record.get('relChain');

                    let dynamicStringPath = nodeChain[0];
                    for (let i = 0; i < relChain.length; i++) {
                        dynamicStringPath += ` ==[${relChain[i]}]==> ${nodeChain[i + 1]}`;
                    }
                    return dynamicStringPath;
                });

                return res.json({
                    contextType: 'relationship_bridge',
                    connected: true,
                    pathStrings: paths,
                    depth: result.records[0].get('relChain').length
                });
            }

            case 'qa_context': {
                const question = asNonEmptyString(params.question, MAX_TEXT_LENGTH);
                if (!question) return res.status(400).json({ error: "qa_context requires a valid 'question' parameter." });

                try {
                    const embedding = await embedText(question);

                    // Single query fetches top concepts + immediate relationships (avoids N+1 round trips)
                    const vectorQuery = `
                        CALL db.index.vector.queryNodes('node_embedding', 2, $embedding)
                        YIELD node AS n, score
                        WHERE score >= 0.3
                        WITH n, score
                        CALL {
                            WITH n
                            OPTIONAL MATCH (n)-[r]->(m)
                            WITH r, m
                            LIMIT 15
                            RETURN collect(CASE WHEN r IS NOT NULL THEN {
                                relType: type(r),
                                relatedEntity: coalesce(m.name, m.id)
                            } END) AS rels
                        }
                        RETURN coalesce(n.name, n.id) AS entityId,
                               n.comment AS comment,
                               score,
                               COUNT { (n)--() } AS centrality,
                               rels
                        ORDER BY score DESC
                    `;
                    const vResult = await session.run(vectorQuery, { embedding });

                    if (vResult.records.length === 0) {
                        return res.json({ contextBlock: 'No relevant ontological concepts found to answer this question.' });
                    }

                    let synthesizedContext = '### OPEN_CYC KNOWLEDGE BASE CONTEXT ###\n\n';

                    for (const record of vResult.records) {
                        const entityId = record.get('entityId');
                        const comment = record.get('comment') || 'Axiomatic concept.';
                        const centrality = record.get('centrality').toNumber();
                        const rels = (record.get('rels') || []).filter(Boolean);

                        synthesizedContext += `Concept: ${entityId}\nDefinition: ${comment}\nGraph Centrality: ${centrality} connections (Macro-Insight)\n`;

                        if (rels.length > 0) {
                            synthesizedContext += 'Key Relationships:\n';
                            rels.forEach(r => {
                                synthesizedContext += `- ${entityId} --[${r.relType}]--> ${r.relatedEntity}\n`;
                            });
                        }
                        synthesizedContext += '\n';
                    }

                    return res.json({
                        contextType: 'qa_synthesized',
                        contextBlock: synthesizedContext.trim()
                    });
                } catch (e) {
                    console.error('[GraphRAG] QA Context Error:', e);
                    return res.status(500).json({ error: 'QA Context generation failed.' });
                }
            }

            case 'hybrid_search': {
                const searchTerm = asNonEmptyString(params.searchTerm, MAX_TEXT_LENGTH);
                const constraintNode = asNonEmptyString(params.constraintNode);
                if (!searchTerm || !constraintNode) {
                    return res.status(400).json({ error: 'hybrid_search requires valid searchTerm and constraintNode.' });
                }

                try {
                    const constraintResolved = await resolveConcept(session, constraintNode);
                    if (!constraintResolved) {
                        return res.json({ message: `Constraint concept '${constraintNode}' was not found.` });
                    }

                    const embedding = await embedText(searchTerm);

                    const query = `
                        MATCH (c)
                        WHERE elementId(c) = $constraintId
                        WITH c
                        CALL db.index.vector.queryNodes('node_embedding', 100, $embedding) YIELD node AS n, score
                        MATCH path = (n)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..5]->(c)
                        RETURN coalesce(n.name, n.id) AS concept, score, min(length(path)) AS logicDepth
                        ORDER BY score DESC
                        LIMIT 10
                    `;
                    const result = await session.run(query, {
                        embedding,
                        constraintId: constraintResolved.nodeId
                    });

                    if (result.records.length === 0) {
                        return res.json({
                            message: `No concepts similar to '${searchTerm}' were found that are also descendants of '${constraintResolved.exactName}'.`
                        });
                    }

                    const matches = result.records.map(r => ({
                        concept: r.get('concept'),
                        similarityScore: r.get('score'),
                        logicalDepthToConstraint: r.get('logicDepth').toNumber()
                    }));
                    return res.json({ contextType: 'hybrid_search', matches });
                } catch (e) {
                    console.error('[GraphRAG] Hybrid Search Error:', e);
                    return res.status(500).json({ error: 'Hybrid search failed.' });
                }
            }

            case 'implicit_edges': {
                const concept = asNonEmptyString(params.concept);
                if (!concept) return res.status(400).json({ error: 'implicit_edges requires a valid concept.' });

                try {
                    const resolved = await resolveConcept(session, concept);
                    if (!resolved) {
                        return res.json({ message: `Concept '${concept}' was not found.` });
                    }

                    const query = `
                        MATCH (s)
                        WHERE elementId(s) = $nodeId
                        MATCH (s)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..5]->(ancestor)
                        WITH DISTINCT s, ancestor
                        MATCH (ancestor)-[:DISJOINTWITH]-(enemy)
                        WHERE NOT (s)-[:DISJOINTWITH]-(enemy)
                        RETURN DISTINCT coalesce(enemy.name, enemy.id) AS target, coalesce(ancestor.name, ancestor.id) AS reason
                        LIMIT 20
                    `;
                    const result = await session.run(query, { nodeId: resolved.nodeId });

                    if (result.records.length === 0) {
                        return res.json({ message: `No implicit disjoint edges logically inferred for '${resolved.exactName}'.` });
                    }

                    const edges = result.records.map(r => ({
                        inferredRelation: 'DISJOINT_WITH',
                        target: r.get('target'),
                        reason: `Logically inherited from ancestor '${r.get('reason')}'`
                    }));
                    return res.json({ contextType: 'implicit_edges', inferredEdges: edges });
                } catch (e) {
                    console.error('[GraphRAG] Implicit Edges Error:', e);
                    return res.status(500).json({ error: 'Implicit edge generation failed.' });
                }
            }

            case 'non_monotonic': {
                const concept = asNonEmptyString(params.concept);
                if (!concept) return res.status(400).json({ error: 'non_monotonic requires a valid concept.' });

                try {
                    const resolved = await resolveConcept(session, concept);
                    if (!resolved) {
                        return res.json({ message: `Concept '${concept}' was not found.` });
                    }

                    const query = `
                        MATCH (c)
                        WHERE elementId(c) = $nodeId
                        MATCH path = (c)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..5]->(anc)-[r]->(val)
                        WHERE NOT type(r) IN ['TYPE', 'SUBCLASSOF', 'DISJOINTWITH']
                        WITH anc, r, val, nodes(path)[0..-1] AS intermediates
                        WITH anc, r, val, [n IN intermediates WHERE COUNT { (n)-[r_ov]->(v) WHERE type(r_ov) = type(r) AND v <> val } > 0 | coalesce(n.name, n.id)] AS overrides
                        RETURN DISTINCT coalesce(anc.name, anc.id) AS source,
                                        type(r) AS property,
                                        coalesce(val.name, val.id) AS value,
                                        size(overrides) > 0 AS isOverridden,
                                        overrides[0] AS overriddenBy
                        LIMIT 30
                    `;
                    const result = await session.run(query, { nodeId: resolved.nodeId });

                    if (result.records.length === 0) {
                        return res.json({ message: `No inherited properties found for '${resolved.exactName}'.` });
                    }

                    const properties = result.records.map(r => ({
                        property: r.get('property'),
                        value: r.get('value'),
                        status: r.get('isOverridden') ? 'OVERRIDDEN' : 'INHERITED',
                        sourceOfTruth: r.get('isOverridden') ? r.get('overriddenBy') : r.get('source')
                    }));
                    return res.json({ contextType: 'non_monotonic', properties });
                } catch (e) {
                    console.error('[GraphRAG] Non-Monotonic Error:', e);
                    return res.status(500).json({ error: 'Non-monotonic logic failed.' });
                }
            }

            default:
                return res.status(404).json({ error: 'Unknown action strategy.' });
        }
    } catch (err) {
        console.error('[GraphRAG Agent Core Error]:', err);
        return res.status(500).json({ error: 'GraphRAG execution sub-routine failed.' });
    } finally {
        await session.close();
    }
});

module.exports = router;
