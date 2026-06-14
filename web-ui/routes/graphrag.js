const express = require('express');
const router = express.Router();
const neo4j = require('neo4j-driver');
const { driver, debugLog } = require('../services/neo4j');

router.post('/', async (req, res) => {
    const { action, params } = req.body;
    
    if (!action) return res.status(400).json({ error: "Missing 'action' parameter." });
    if (!params) return res.status(400).json({ error: "Missing 'params' configuration block." });

    debugLog(`[GraphRAG Agent] Action invoked: "${action}"`);
    const session = driver.session();

    try {
        switch (action) {
            case 'resolve': {
                const { text } = params;
                if (!text) return res.status(400).json({ error: "Resolution requires 'text' string parameter." });

                const query = `
                    MATCH (n)
                    WHERE n.lowercase_name CONTAINS toLower($text) 
                       OR toLower(n.id) CONTAINS toLower($text)
                       OR toLower(n.label) CONTAINS toLower($text)
                    RETURN coalesce(n.name, n.id) AS entityId, n.comment AS comment, labels(n) AS systemLabels
                    LIMIT 5
                `;
                const result = await session.run(query, { text });
                const entities = result.records.map(r => ({
                    entityId: r.get('entityId'),
                    comment: r.get('comment') || "No explanatory notes available.",
                    types: r.get('systemLabels')
                }));

                return res.json({ contextType: "entity_resolution", matches: entities });
            }

            case 'subgraph': {
                const { entityId, depth = 1, limit = 50 } = params;
                if (!entityId) return res.status(400).json({ error: "Subgraph extraction requires an 'entityId'." });

                const maxHops = Math.min(parseInt(depth), 2);
                
                const query = `
                    MATCH path = (s)-[r*1..${maxHops}]-(m)
                    WHERE s.id = $entityId OR s.name = $entityId OR s.lowercase_name = toLower($entityId)
                    UNWIND relationships(path) AS rel
                    WITH startNode(rel) AS sourceNode, rel, endNode(rel) AS targetNode
                    RETURN DISTINCT 
                        coalesce(sourceNode.name, sourceNode.id) AS subject,
                        rel.type AS predicate,
                        coalesce(targetNode.name, targetNode.id) AS object
                    LIMIT $limit
                `;
                
                const result = await session.run(query, { entityId, limit: neo4j.int(parseInt(limit)) });
                const triplets = result.records.map(r => 
                    `(${r.get('subject')}) --[${r.get('predicate')}]--> (${r.get('object')})`
                );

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
                    MATCH path = shortestPath((s)-[*1..15]-(t))
                    WHERE (s.id = $source OR s.name = $source OR s.lowercase_name = toLower($source))
                      AND (t.id = $target OR t.name = $target OR t.lowercase_name = toLower($target))
                    RETURN [n IN nodes(path) | coalesce(n.name, n.id)] AS nodeChain,
                           [r IN relationships(path) | r.type] AS relChain
                `;
                const result = await session.run(query, { source, target });

                if (result.records.length === 0) {
                    return res.json({ contextType: "relationship_bridge", connected: false, message: `No ontological links connect '${source}' and '${target}' within bounds.` });
                }

                const record = result.records[0];
                const nodeChain = record.get('nodeChain');
                const relChain = record.get('relChain');

                let dynamicStringPath = nodeChain[0];
                for (let i = 0; i < relChain.length; i++) {
                    dynamicStringPath += ` ==[${relChain[i]}]==> ${nodeChain[i + 1]}`;
                }

                return res.json({
                    contextType: "relationship_bridge",
                    connected: true,
                    pathString: dynamicStringPath,
                    depth: relChain.length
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
