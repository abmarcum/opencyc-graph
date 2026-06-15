const express = require('express');
const neo4j = require('neo4j-driver');
const router = express.Router();
const { driver, debugLog } = require('../services/neo4j');
const { getEmbedder } = require('../services/embedder');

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
                            RETURN coalesce(n.name, n.id) AS entityId, n.comment AS comment, labels(n) AS systemLabels, score, COUNT { (n)--() } as centrality
                            ORDER BY score DESC
                        `;
                        const vResult = await session.run(vectorQuery, { embedding, threshold: parseFloat(threshold) });
                        entities = vResult.records.map(r => ({
                            entityId: r.get('entityId'),
                            comment: r.get('comment') || "No explanatory notes available.",
                            types: r.get('systemLabels'),
                            score: r.get('score'),
                            centrality: r.get('centrality').toNumber()
                        }));
                    } catch (e) {
                        console.error('Vector search failed (falling back to text):', e.message);
                    }
                }

                if (entities.length === 0) {
                    const query = `
                        MATCH (n)
                        WHERE n.id = $text OR n.name = $text OR n.lowercase_name = toLower($text)
                        RETURN coalesce(n.name, n.id) AS entityId, n.comment AS comment, labels(n) AS systemLabels, COUNT { (n)--() } as centrality LIMIT 1
                    `;
                    const result = await session.run(query, { text });
                    entities = result.records.map(r => ({
                        entityId: r.get('entityId'),
                        comment: r.get('comment') || "No explanatory notes available.",
                        types: r.get('systemLabels'),
                        score: 1.0,
                        centrality: r.get('centrality').toNumber()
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
                    MATCH (s) WHERE (s.guid = $source OR s.id = $source OR s.name = $source OR s.lowercase_name = toLower($source))
                    WITH s LIMIT 1
                    MATCH (t) WHERE (t.guid = $target OR t.id = $target OR t.name = $target OR t.lowercase_name = toLower($target))
                    WITH s, t LIMIT 1
                    MATCH path = SHORTEST 3 PATHS (s) ( ()-[]-(m) WHERE m = t OR COUNT { (m)--() } <= 1000 ){1,10} (t)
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

            case 'qa_context': {
                const { question } = params;
                if (!question) return res.status(400).json({ error: "qa_context requires a 'question' parameter." });

                let entities = [];
                try {
                    const embedder = await getEmbedder();
                    const output = await embedder(question, { pooling: 'mean', normalize: true });
                    const embedding = Array.from(output.data);

                    const vectorQuery = `
                        CALL db.index.vector.queryNodes('node_embedding', 2, $embedding)
                        YIELD node AS n, score
                        WHERE score >= 0.3
                        RETURN coalesce(n.name, n.id) AS entityId, n.comment AS comment, score, COUNT { (n)--() } as centrality
                        ORDER BY score DESC
                    `;
                    const vResult = await session.run(vectorQuery, { embedding });
                    
                    if (vResult.records.length === 0) {
                        return res.json({ contextBlock: "No relevant ontological concepts found to answer this question." });
                    }

                    let synthesizedContext = "### OPEN_CYC KNOWLEDGE BASE CONTEXT ###\n\n";

                    for (const record of vResult.records) {
                        const entityId = record.get('entityId');
                        const comment = record.get('comment') || "Axiomatic concept.";
                        const centrality = record.get('centrality').toNumber();
                        
                        synthesizedContext += `Concept: ${entityId}\nDefinition: ${comment}\nGraph Centrality: ${centrality} connections (Macro-Insight)\n`;

                        // Fetch immediate relations for context
                        const relQuery = `
                            MATCH (n)-[r]->(m)
                            WHERE n.id = $entityId OR n.name = $entityId
                            RETURN type(r) AS relType, coalesce(m.name, m.id) AS relatedEntity LIMIT 15
                        `;
                        const relRes = await session.run(relQuery, { entityId });
                        if (relRes.records.length > 0) {
                            synthesizedContext += "Key Relationships:\n";
                            relRes.records.forEach(r => {
                                synthesizedContext += `- ${entityId} --[${r.get('relType')}]--> ${r.get('relatedEntity')}\n`;
                            });
                        }
                        synthesizedContext += "\n";
                    }

                    return res.json({
                        contextType: "qa_synthesized",
                        contextBlock: synthesizedContext.trim()
                    });

                } catch (e) {
                    return res.status(500).json({ error: "QA Context generation failed", details: e.message });
                }
            }

            case 'hybrid_search': {
                const { searchTerm, constraintNode } = params;
                if (!searchTerm || !constraintNode) return res.status(400).json({ error: "hybrid_search requires searchTerm and constraintNode." });
                try {
                    const embedder = await getEmbedder();
                    const output = await embedder(searchTerm, { pooling: 'mean', normalize: true });
                    const embedding = Array.from(output.data);

                    const query = `
                        CALL db.index.vector.queryNodes('node_embedding', 100, $embedding) YIELD node AS n, score
                        MATCH path = (n)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..5]->(c)
                        WHERE (c.guid = $constraintNode OR c.id = $constraintNode OR c.name = $constraintNode OR c.lowercase_name = toLower($constraintNode))
                        RETURN DISTINCT coalesce(n.name, n.id) AS concept, score, length(path) AS logicDepth
                        ORDER BY score DESC LIMIT 10
                    `;
                    const result = await session.run(query, { embedding, constraintNode });
                    
                    if (result.records.length === 0) {
                        return res.json({ message: `No concepts similar to '${searchTerm}' were found that are also descendants of '${constraintNode}'.` });
                    }
                    
                    const matches = result.records.map(r => ({
                        concept: r.get('concept'),
                        similarityScore: r.get('score'),
                        logicalDepthToConstraint: r.get('logicDepth').toNumber()
                    }));
                    return res.json({ contextType: "hybrid_search", matches });
                } catch (e) {
                    return res.status(500).json({ error: "Hybrid search failed", details: e.message });
                }
            }

            case 'implicit_edges': {
                const { concept } = params;
                if (!concept) return res.status(400).json({ error: "implicit_edges requires concept." });
                try {
                    const query = `
                        MATCH (s)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..5]->(ancestor)-[:DISJOINTWITH]-(enemy)
                        WHERE (s.id = $concept OR s.name = $concept OR s.lowercase_name = toLower($concept))
                          AND NOT (s)-[:DISJOINTWITH]-(enemy)
                        RETURN DISTINCT coalesce(enemy.name, enemy.id) AS target, coalesce(ancestor.name, ancestor.id) AS reason LIMIT 20
                    `;
                    const result = await session.run(query, { concept });
                    
                    if (result.records.length === 0) {
                        return res.json({ message: `No implicit disjoint edges logically inferred for '${concept}'.` });
                    }
                    
                    const edges = result.records.map(r => ({
                        inferredRelation: 'DISJOINT_WITH',
                        target: r.get('target'),
                        reason: `Logically inherited from ancestor '${r.get('reason')}'`
                    }));
                    return res.json({ contextType: "implicit_edges", inferredEdges: edges });
                } catch (e) {
                    return res.status(500).json({ error: "Implicit edge generation failed", details: e.message });
                }
            }

            case 'non_monotonic': {
                const { concept } = params;
                if (!concept) return res.status(400).json({ error: "non_monotonic requires concept." });
                try {
                    const query = `
                        MATCH path = (c)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..5]->(anc)-[r]->(val)
                        WHERE (c.guid = $concept OR c.id = $concept OR c.name = $concept OR c.lowercase_name = toLower($concept))
                          AND type(r) <> 'TYPE' AND type(r) <> 'SUBCLASSOF' AND type(r) <> 'DISJOINTWITH'
                        
                        // Extract all intermediate nodes between 'c' and 'anc' (inclusive of 'c', exclusive of 'anc')
                        WITH anc, r, val, nodes(path)[0..-1] AS intermediates
                        
                        // For each intermediate node, count if it has an overriding relationship of the same type but different target
                        WITH anc, r, val, [n IN intermediates WHERE COUNT { (n)-[r_ov]->(v) WHERE type(r_ov) = type(r) AND v <> val } > 0 | coalesce(n.name, n.id)] AS overrides
                        
                        RETURN DISTINCT coalesce(anc.name, anc.id) AS source, 
                                        type(r) AS property, 
                                        coalesce(val.name, val.id) AS value,
                                        size(overrides) > 0 AS isOverridden,
                                        overrides[0] AS overriddenBy
                        LIMIT 30
                    `;
                    const result = await session.run(query, { concept });
                    
                    if (result.records.length === 0) {
                        return res.json({ message: `No inherited properties found for '${concept}'.` });
                    }
                    
                    const properties = result.records.map(r => ({
                        property: r.get('property'),
                        value: r.get('value'),
                        status: r.get('isOverridden') ? "OVERRIDDEN" : "INHERITED",
                        sourceOfTruth: r.get('isOverridden') ? r.get('overriddenBy') : r.get('source')
                    }));
                    return res.json({ contextType: "non_monotonic", properties });
                } catch (e) {
                    return res.status(500).json({ error: "Non-monotonic logic failed", details: e.message });
                }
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
