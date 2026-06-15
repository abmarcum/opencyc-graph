const express = require('express');
const router = express.Router();
const { driver, checkNodeExists, debugLog } = require('../services/neo4j');
const { getEmbedder } = require('../services/embedder');

// 1. Upward Subsumption (Ancestors)
router.get('/ancestors', async (req, res) => {
    const { concept } = req.query;
    if (!concept) return res.status(400).json({ error: 'Concept parameter required' });

    debugLog(`\n[INFERENCE] --- Ancestor Query Initiated ---`);
    const session = driver.session();
    try {
        const exactName = await checkNodeExists(session, concept);
        if (!exactName) return res.json({ target: concept, inferredAncestors: [], message: "Node not found." });

        const query = `
            MATCH (c)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..5]->(ancestor)
            WHERE c.guid = $concept OR c.id = $concept OR c.name = $concept OR c.lowercase_name = toLower($concept)
            RETURN DISTINCT coalesce(ancestor.name, ancestor.id) AS inferredName, ancestor.comment AS definition LIMIT 100
        `;
        const result = await session.run(query, { concept });
        res.json({ target: concept, inferredAncestors: result.records.map(r => ({ name: r.get('inferredName'), definition: r.get('definition') || 'No definition available.' })) });
    } catch (error) {
        console.error('[INFERENCE] Error:', error);
        res.status(500).json({ error: 'Failed to compute ancestors' });
    } finally { await session.close(); }
});

// 2. Downward Subsumption (Descendants)
router.get('/descendants', async (req, res) => {
    const { concept } = req.query;
    if (!concept) return res.status(400).json({ error: 'Concept parameter required' });

    debugLog(`\n[INFERENCE] --- Descendant Query Initiated ---`);
    const session = driver.session();
    try {
        const exactName = await checkNodeExists(session, concept);
        if (!exactName) return res.json({ target: concept, inferredDescendants: [], message: "Node not found." });

        const query = `
            MATCH (descendant)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..5]->(c)
            WHERE c.guid = $concept OR c.id = $concept OR c.name = $concept OR c.lowercase_name = toLower($concept)
            RETURN DISTINCT coalesce(descendant.name, descendant.id) AS inferredName, descendant.guid AS guid LIMIT 100
        `;
        const result = await session.run(query, { concept });
        res.json({ target: concept, inferredDescendants: result.records.map(r => ({ name: r.get('inferredName'), guid: r.get('guid') || null })) });
    } catch (error) {
        console.error('[INFERENCE] Error:', error);
        res.status(500).json({ error: 'Failed to compute descendants' });
    } finally { await session.close(); }
});

// 3. Explain Relationship (All Shortest Paths Proof)
router.get('/explain', async (req, res) => {
    const { source, target } = req.query;
    if (!source || !target) return res.status(400).json({ error: 'Both source and target concepts required' });

    debugLog(`\n[INFERENCE] --- All Shortest Paths Proof Initiated ---`);
    const session = driver.session();
    try {
        const sourceName = await checkNodeExists(session, source);
        const targetName = await checkNodeExists(session, target);
        if (!sourceName || !targetName) return res.json({ inference: false, message: `Validation failed.` });

        const query = `
            MATCH path = allShortestPaths((s)-[*1..4]-(t))
            WHERE (s.id = $source OR s.name = $source OR s.lowercase_name = toLower($source))
              AND (t.id = $target OR t.name = $target OR t.lowercase_name = toLower($target))
            RETURN nodes(path) AS logicNodes, relationships(path) AS logicRels LIMIT 3
        `;
        const result = await session.run(query, { source, target });
        if (result.records.length === 0) return res.json({ inference: false, message: `No path found.` });

        let allPathNodes = [];
        const paths = result.records.map(record => {
            const nodes = record.get('logicNodes').map(n => n.properties.name || n.properties.id);
            const relTypes = record.get('logicRels').map(r => r.properties.label || r.type);
            allPathNodes.push(...nodes);
            let proof = nodes[0];
            for (let i = 0; i < relTypes.length; i++) proof += ` --[${relTypes[i]}]--> ${nodes[i + 1]}`;
            return proof;
        });

        const pathNodes = [...new Set(allPathNodes)];
        res.json({ inference: true, source, target, paths, pathNodes, steps: result.records[0].get('logicNodes').length - 1 });
    } catch (error) {
        res.status(500).json({ error: 'Failed to compute logical proof' });
    } finally { await session.close(); }
});

// 4. EXPERT INFERENCE ENGINE
router.post('/advanced', async (req, res) => {
    const { source, target, maxHops, edgeTypes, direction, mode } = req.body;
    const session = driver.session();
    try {
        const sourceName = await checkNodeExists(session, source);
        if (!sourceName) return res.json({ success: false, message: `Source concept '${source}' not found.` });

        const sanitizedEdges = edgeTypes ? edgeTypes.replace(/[^A-Z0-9_|]/gi, '') : '';
        const relStr = sanitizedEdges ? `:${sanitizedEdges}*1..${maxHops}` : `*1..${maxHops}`;

        let leftArrow = direction === 'incoming' ? '<-' : '-';
        let rightArrow = direction === 'outgoing' ? '->' : '-';
        if (direction === 'bidirectional') { leftArrow = '-'; rightArrow = '-'; }

        let query = '';
        let params = { source };

        if (mode === 'proof') {
            const targetName = await checkNodeExists(session, target);
            if (!targetName) return res.json({ success: false, message: `Target concept '${target}' not found.` });
            params.target = target;

            query = `
                MATCH path = allShortestPaths((s)${leftArrow}[r${relStr}]${rightArrow}(t))
                WHERE (s.id = $source OR s.name = $source OR s.lowercase_name = toLower($source))
                  AND (t.id = $target OR t.name = $target OR t.lowercase_name = toLower($target))
                RETURN nodes(path) AS logicNodes, relationships(path) AS logicRels LIMIT 3
            `;
            const result = await session.run(query, params);
            if (result.records.length === 0) return res.json({ success: false, message: `No path found.` });

            const proofs = result.records.map(record => {
                const nodes = record.get('logicNodes').map(n => n.properties.name || n.properties.id);
                const rels = record.get('logicRels').map(r => r.type);

                let proof = nodes[0];
                for (let i = 0; i < rels.length; i++) proof += ` --[${rels[i]}]--> ${nodes[i + 1]}`;
                return { proof, steps: nodes.length - 1 };
            });

            return res.json({ success: true, type: 'proof', proofs });
        } else {
            query = `
                MATCH (s)${leftArrow}[r${relStr}]${rightArrow}(m)
                WHERE (s.id = $source OR s.name = $source OR s.lowercase_name = toLower($source))
                RETURN DISTINCT coalesce(m.name, m.id) AS inferredName LIMIT 200
            `;
            const result = await session.run(query, params);
            return res.json({ success: true, type: 'discovery', count: result.records.length, nodesFound: result.records.map(r => r.get('inferredName')) });
        }
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    } finally { await session.close(); }
});

// 5. Lowest Common Ancestor (LCA)
router.get('/lca', async (req, res) => {
    const { source, target } = req.query;
    if (!source || !target) return res.status(400).json({ error: 'Both source and target required' });

    const session = driver.session();
    try {
        const sourceName = await checkNodeExists(session, source);
        const targetName = await checkNodeExists(session, target);
        if (!sourceName || !targetName) return res.json({ message: 'Validation failed' });

        const query = `
            MATCH pathA = (a)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..4]->(ancestor)
            MATCH pathB = (b)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..4]->(ancestor)
            WHERE (a.id = $source OR a.name = $source OR a.lowercase_name = toLower($source))
              AND (b.id = $target OR b.name = $target OR b.lowercase_name = toLower($target))
              AND NOT toLower(coalesce(ancestor.name, '')) IN ['thing', 'entity', 'individual', 'collection', 'setormodelikeconcept']
            RETURN coalesce(ancestor.name, ancestor.id) AS lcaName, length(pathA) + length(pathB) AS totalDist, nodes(pathA) as pathANodes, nodes(pathB) as pathBNodes
            ORDER BY totalDist ASC LIMIT 1
        `;
        const result = await session.run(query, { source, target });
        if (result.records.length === 0) return res.json({ message: 'No meaningful common ancestor found.' });
        
        const pathANodes = result.records[0].get('pathANodes').map(n => n.properties.name || n.properties.id);
        const pathBNodes = result.records[0].get('pathBNodes').map(n => n.properties.name || n.properties.id);
        const pathNodes = [...new Set([...pathANodes, ...pathBNodes])];

        res.json({ lca: result.records[0].get('lcaName'), distance: result.records[0].get('totalDist').toNumber(), pathNodes });
    } catch (e) { res.status(500).json({ error: e.message }); }
    finally { await session.close(); }
});

// 6. Contradiction Detection (Disjointness)
router.get('/contradiction', async (req, res) => {
    const { source, target } = req.query;
    if (!source || !target) return res.status(400).json({ error: 'Both required' });
    const session = driver.session();
    try {
        const query = `
            MATCH (a)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*0..4]->(a_anc)
            MATCH (b)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*0..4]->(b_anc)
            MATCH (a_anc)-[:DISJOINTWITH]-(b_anc)
            WHERE (a.id = $source OR a.name = $source OR a.lowercase_name = toLower($source))
              AND (b.id = $target OR b.name = $target OR b.lowercase_name = toLower($target))
            RETURN coalesce(a_anc.name, a_anc.id) AS aName, coalesce(b_anc.name, b_anc.id) AS bName LIMIT 1
        `;
        const result = await session.run(query, { source, target });
        if (result.records.length === 0) return res.json({ contradiction: false, message: 'No contradiction detected.' });
        const rec = result.records[0];
        res.json({ contradiction: true, message: `Contradiction: ${rec.get('aName')} is structurally disjoint with ${rec.get('bName')}.` });
    } catch (e) { res.status(500).json({ error: e.message }); }
    finally { await session.close(); }
});

// 7. Property Inheritance
router.get('/inheritance', async (req, res) => {
    const { concept } = req.query;
    const session = driver.session();
    try {
        const query = `
            MATCH (c)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..4]->(anc)-[r]->(val)
            WHERE (c.id = $concept OR c.name = $concept OR c.lowercase_name = toLower($concept))
              AND type(r) <> 'TYPE' AND type(r) <> 'SUBCLASSOF' AND type(r) <> 'DISJOINTWITH'
            RETURN DISTINCT coalesce(anc.name, anc.id) AS source, type(r) AS property, coalesce(val.name, val.id) AS value LIMIT 20
        `;
        const result = await session.run(query, { concept });
        const properties = result.records.map(r => ({
            inheritedFrom: r.get('source'),
            property: r.get('property'),
            value: r.get('value')
        }));
        res.json({ target: concept, properties });
    } catch (e) { res.status(500).json({ error: e.message }); }
    finally { await session.close(); }
});

// 8. Semantic Similarity (Jaccard on ancestors)
router.get('/similarity', async (req, res) => {
    const { source, target } = req.query;
    const session = driver.session();
    try {
        const query = `
            MATCH (a)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..4]->(n) WHERE (a.id = $source OR a.name = $source OR a.lowercase_name = toLower($source))
            WITH collect(distinct id(n)) as a_anc
            MATCH (b)-[:TYPE|SUBCLASSOF|BROADER_TERM|BT*1..4]->(m) WHERE (b.id = $target OR b.name = $target OR b.lowercase_name = toLower($target))
            WITH a_anc, collect(distinct id(m)) as b_anc
            WITH [x IN a_anc WHERE x IN b_anc] AS intersection, a_anc + [x IN b_anc WHERE NOT x IN a_anc] AS union
            RETURN size(intersection) * 1.0 / size(union) as similarity
        `;
        const result = await session.run(query, { source, target });
        if (result.records.length === 0) return res.json({ similarity: 0 });
        res.json({ similarity: result.records[0].get('similarity') });
    } catch (e) { res.status(500).json({ error: e.message }); }
    finally { await session.close(); }
});

// 8. Find Semantically Similar (Vector k-NN)
router.get('/similar-vector', async (req, res) => {
    const { concept } = req.query;
    if (!concept) return res.status(400).json({ error: 'Concept parameter required' });

    const session = driver.session();
    try {
        // First get the node's natural language properties to embed
        const nodeQuery = `MATCH (n) WHERE n.name = $concept OR n.id = $concept RETURN n`;
        const nodeResult = await session.run(nodeQuery, { concept });
        if (nodeResult.records.length === 0) return res.status(404).json({ error: 'Node not found.' });
        
        const node = nodeResult.records[0].get('n');
        const textToEmbed = node.properties.comment || node.properties.name || node.properties.id;

        const embedder = await getEmbedder();
        const output = await embedder(textToEmbed, { pooling: 'mean', normalize: true });
        const vector = Array.from(output.data);

        // Find nearest 6 nodes (excluding the target node itself)
        const vectorQuery = `
            CALL db.index.vector.queryNodes('node_embedding', 6, $vector) YIELD node AS n, score
            WHERE n.name <> $concept AND coalesce(n.id, '') <> $concept
            RETURN n.name AS name, n.id AS id, score
            LIMIT 5
        `;
        const vectorResult = await session.run(vectorQuery, { vector, concept });
        const results = vectorResult.records.map(r => ({
            name: r.get('name') || r.get('id'),
            score: r.get('score')
        }));

        res.json({ results });
    } catch (e) { 
        res.status(500).json({ error: e.message }); 
    } finally { 
        await session.close(); 
    }
});

module.exports = router;
