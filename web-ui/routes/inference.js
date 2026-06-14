const express = require('express');
const router = express.Router();
const { driver, checkNodeExists, debugLog } = require('../services/neo4j');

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
            MATCH (c)-[:TYPE|SUBCLASSOF*1..25]->(ancestor)
            WHERE c.id = $concept OR c.name = $concept OR c.lowercase_name = toLower($concept)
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
            MATCH (descendant)-[:TYPE|SUBCLASSOF*1..25]->(c)
            WHERE c.id = $concept OR c.name = $concept OR c.lowercase_name = toLower($concept)
            RETURN DISTINCT coalesce(descendant.name, descendant.id) AS inferredName, descendant.guid AS guid LIMIT 100
        `;
        const result = await session.run(query, { concept });
        res.json({ target: concept, inferredDescendants: result.records.map(r => ({ name: r.get('inferredName'), guid: r.get('guid') || null })) });
    } catch (error) {
        console.error('[INFERENCE] Error:', error);
        res.status(500).json({ error: 'Failed to compute descendants' });
    } finally { await session.close(); }
});

// 3. Explain Relationship (Shortest Path Logic Proof)
router.get('/explain', async (req, res) => {
    const { source, target } = req.query;
    if (!source || !target) return res.status(400).json({ error: 'Both source and target concepts required' });

    debugLog(`\n[INFERENCE] --- Shortest Path Proof Initiated ---`);
    const session = driver.session();
    try {
        const sourceName = await checkNodeExists(session, source);
        const targetName = await checkNodeExists(session, target);
        if (!sourceName || !targetName) return res.json({ inference: false, message: `Validation failed.` });

        const query = `
            MATCH path = shortestPath((s)-[:TYPE|SUBCLASSOF*1..25]->(t))
            WHERE (s.id = $source OR s.name = $source OR s.lowercase_name = toLower($source))
              AND (t.id = $target OR t.name = $target OR t.lowercase_name = toLower($target))
            RETURN nodes(path) AS logicNodes, relationships(path) AS logicRels
        `;
        const result = await session.run(query, { source, target });
        if (result.records.length === 0) return res.json({ inference: false, message: `No path found.` });

        const record = result.records[0];
        const nodes = record.get('logicNodes').map(n => n.properties.name || n.properties.id);
        const relTypes = record.get('logicRels').map(r => r.properties.label || r.type);

        let proof = nodes[0];
        for (let i = 0; i < relTypes.length; i++) proof += ` --[${relTypes[i]}]--> ${nodes[i + 1]}`;

        res.json({ inference: true, source, target, steps: nodes.length - 1, proof });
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
                MATCH path = shortestPath((s)${leftArrow}[r${relStr}]${rightArrow}(t))
                WHERE (s.id = $source OR s.name = $source OR s.lowercase_name = toLower($source))
                  AND (t.id = $target OR t.name = $target OR t.lowercase_name = toLower($target))
                RETURN nodes(path) AS logicNodes, relationships(path) AS logicRels
            `;
            const result = await session.run(query, params);
            if (result.records.length === 0) return res.json({ success: false, message: `No path found.` });

            const record = result.records[0];
            const nodes = record.get('logicNodes').map(n => n.properties.name || n.properties.id);
            const rels = record.get('logicRels').map(r => r.type);

            let proof = nodes[0];
            for (let i = 0; i < rels.length; i++) proof += ` --[${rels[i]}]--> ${nodes[i + 1]}`;

            return res.json({ success: true, type: 'proof', steps: nodes.length - 1, proof, nodesFound: nodes });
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

module.exports = router;
