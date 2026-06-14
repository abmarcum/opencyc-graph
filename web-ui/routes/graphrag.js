const express = require('express');
const router = express.Router();
const neo4j = require('neo4j-driver');
const { driver, debugLog } = require('../services/neo4j');

let embedderPipeline = null;
async function getEmbedder() {
    if (!embedderPipeline) {
        const { pipeline, env } = await import('@xenova/transformers');
        env.allowLocalModels = false; // explicitly fetch from HF Hub
        embedderPipeline = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
    }
    return embedderPipeline;
}

router.post('/', async (req, res) => {
    const { action, params } = req.body;
    
    if (!action) return res.status(400).json({ error: "Missing 'action' parameter." });
    if (!params) return res.status(400).json({ error: "Missing 'params' configuration block." });

    debugLog(`[GraphRAG Agent] Action invoked: "${action}"`);
    const session = driver.session();

    try {
        switch (action) {
            case 'resolve': {
                const { text, useVector = true, threshold = 0.4 } = params;
                if (!text) return res.status(400).json({ error: "Resolution requires 'text' string parameter." });

                let entities = [];

                if (useVector) {
                    try {
                        const embedder = await getEmbedder();
                        const output = await embedder(text, { pooling: 'mean', normalize: true });
                        const embedding = Array.from(output.data);

                        const vectorQuery = `
                            CALL db.index.vector.queryNodes('node_embedding', 5, $embedding)
                            YIELD node AS n, score
                            WHERE score >= $threshold
                            RETURN coalesce(n.name, n.id) AS entityId, n.comment AS comment, labels(n) AS systemLabels, score
                            ORDER BY score DESC
                        `;
                        const vResult = await session.run(vectorQuery, { embedding, threshold: parseFloat(threshold) });
                        entities = vResult.records.map(r => ({
                            entityId: r.get('entityId'),
                            comment: r.get('comment') || "No explanatory notes available.",
                            types: r.get('systemLabels'),
                            score: r.get('score')
                        }));
                    } catch (e) {
                        console.error('Vector search failed (falling back to text):', e.message);
                    }
                }

                if (entities.length === 0) {
                    const query = `
                        MATCH (n)
                        WHERE n.lowercase_name CONTAINS toLower($text) 
                           OR toLower(n.id) CONTAINS toLower($text)
                           OR toLower(n.label) CONTAINS toLower($text)
                        RETURN coalesce(n.name, n.id) AS entityId, n.comment AS comment, labels(n) AS systemLabels
                        LIMIT 5
                    `;
                    const result = await session.run(query, { text });
                    entities = result.records.map(r => ({
                        entityId: r.get('entityId'),
                        comment: r.get('comment') || "No explanatory notes available.",
                        types: r.get('systemLabels'),
                        score: 1.0
                    }));
                }

                return res.json({ contextType: "entity_resolution", matches: entities });
            }

            case 'subgraph': {
                const { entityId, depth = 1, limit = 50, includeEdges, excludeEdges } = params;
                if (!entityId) return res.status(400).json({ error: "Subgraph extraction requires an 'entityId'." });

                const maxHops = Math.min(parseInt(depth), 2);
                
                let edgeFilter = '';
                if (includeEdges && Array.isArray(includeEdges) && includeEdges.length > 0) {
                    const safeIncludes = includeEdges.map(e => e.replace(/[^A-Z0-9_]/gi, ''));
                    edgeFilter = `:${safeIncludes.join('|')}`;
                }

                let excludeCondition = '';
                if (excludeEdges && Array.isArray(excludeEdges) && excludeEdges.length > 0) {
                    const safeExcludes = excludeEdges.map(e => `'${e.replace(/[^A-Z0-9_]/gi, '')}'`);
                    excludeCondition = `AND NOT type(rel) IN [${safeExcludes.join(',')}]`;
                }
                
                const query = `
                    MATCH path = (s)-[r${edgeFilter}*1..${maxHops}]-(m)
                    WHERE (s.id = $entityId OR s.name = $entityId OR s.lowercase_name = toLower($entityId))
                    UNWIND relationships(path) AS rel
                    WITH startNode(rel) AS sourceNode, rel, endNode(rel) AS targetNode
                    WHERE 1=1 ${excludeCondition}
                    RETURN DISTINCT 
                        coalesce(sourceNode.name, sourceNode.id) AS subject,
                        rel.type AS predicate,
                        coalesce(targetNode.name, targetNode.id) AS object
                    LIMIT $limit
                `;
                
                const result = await session.run(query, { entityId, limit: neo4j.int(parseInt(limit)) });
                
                const triplets = result.records.map(r => {
                    const sub = r.get('subject');
                    const pred = r.get('predicate').replace(/_/g, ' ').toLowerCase();
                    const obj = r.get('object');
                    return `The concept "${sub}" ${pred} the concept "${obj}".`;
                });

                const detailsQuery = `
                    MATCH (n) 
                    WHERE n.id = $entityId OR n.name = $entityId OR n.lowercase_name = toLower($entityId)
                    RETURN n.comment AS c LIMIT 1
                `;
                const detailsRes = await session.run(detailsQuery, { entityId });
                const baselineComment = detailsRes.records.length > 0 ? detailsRes.records[0].get('c') : '';

                return res.json({
                    contextType: "knowledge_subgraph",
                    targetEntity: entityId,
                    definition: baselineComment || "Axiomatic concept.",
                    factsText: triplets.join('\n')
                });
            }

            case 'connect': {
                const { entities } = params;
                if (!entities || !Array.isArray(entities) || entities.length < 2) {
                    return res.status(400).json({ error: "Connection mapping requires an array of at least 2 distinct entities." });
                }

                const source = entities[0];
                const target = entities[1];

                const query = `
                    MATCH path = allShortestPaths((s)-[*1..15]-(t))
                    WHERE (s.id = $source OR s.name = $source OR s.lowercase_name = toLower($source))
                      AND (t.id = $target OR t.name = $target OR t.lowercase_name = toLower($target))
                    RETURN [n IN nodes(path) | coalesce(n.name, n.id)] AS nodeChain,
                           [r IN relationships(path) | r.type] AS relChain LIMIT 3
                `;
                const result = await session.run(query, { source, target });

                if (result.records.length === 0) {
                    return res.json({ contextType: "relationship_bridge", connected: false, message: `No ontological links connect '${source}' and '${target}' within bounds.` });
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
                    contextType: "relationship_bridge",
                    connected: true,
                    pathStrings: paths,
                    depth: result.records[0].get('relChain').length
                });
            }

            default:
                return res.status(404).json({ error: `Unknown action strategy: '${action}'.` });
        }
    } catch (err) {
        console.error("[GraphRAG Agent Core Error]:", err);
        return res.status(500).json({ error: "GraphRAG execution sub-routine failed.", details: err.message });
    } finally {
        await session.close();
    }
});

module.exports = router;
