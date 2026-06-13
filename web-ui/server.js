/**
 * MIT License
 * Copyright (c) 2026 Andrew Marcum
 */

const express = require('express');
const cors = require('cors');
const neo4j = require('neo4j-driver');
const path = require('path');

// ==========================================
// CONFIGURATION
// ==========================================
const DEBUG = false; // Set to false to disable verbose console logging

function debugLog(...args) {
    if (DEBUG) {
        console.log(...args);
    }
}
// ==========================================

const app = express();
app.use(cors());
app.use(express.json());

app.use(express.static(path.join(__dirname, 'public')));

const driver = neo4j.driver(
    process.env.NEO4J_URI || 'bolt://192.168.1.196:7687',
    neo4j.auth.basic(process.env.NEO4J_USER || 'neo4j', process.env.NEO4J_PASSWORD || 'helloworld')
);

// Core endpoint for graph exploration and search
app.post('/api/explore', async (req, res) => {
    const { searchTerm, name } = req.body;
    const session = driver.session();

    let cypherQuery = '';
    let queryParams = {};

    if (name) {
        cypherQuery = `
            MATCH (n)
            WHERE n.id = $name OR n.name = $name OR toLower(n.id) = toLower($name) OR toLower(n.name) = toLower($name)
            OPTIONAL MATCH (n)-[r]-(m)
            RETURN n, r, m LIMIT 50
        `;
        queryParams = { name };
    } else if (searchTerm) {
        cypherQuery = `
            MATCH (n)
            WHERE toLower(n.id) CONTAINS toLower($searchTerm) OR toLower(n.name) CONTAINS toLower($searchTerm) OR toLower(n.label) CONTAINS toLower($searchTerm)
            OPTIONAL MATCH (n)-[r]-(m)
            RETURN n, r, m LIMIT 35
        `;
        queryParams = { searchTerm };
    } else {
        cypherQuery = `
            MATCH (n)
            OPTIONAL MATCH (n)-[r]->(m)
            RETURN n, r, m LIMIT 40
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

// Helper function to verify a node exists
async function checkNodeExists(session, concept) {
    if (!concept) return null;
    const checkQuery = `
        MATCH (c)
        WHERE c.id = $concept OR c.name = $concept OR toLower(c.id) = toLower($concept) OR toLower(c.name) = toLower($concept)
        RETURN coalesce(c.name, c.id) AS exactName LIMIT 1
    `;
    const res = await session.run(checkQuery, { concept });
    return res.records.length > 0 ? res.records[0].get('exactName') : null;
}

// 1. Upward Subsumption (Ancestors)
app.get('/api/inference/ancestors', async (req, res) => {
    const { concept } = req.query;
    if (!concept) return res.status(400).json({ error: 'Concept parameter required' });

    debugLog(`\n[INFERENCE] --- Ancestor Query Initiated ---`);
    debugLog(`[INFERENCE] Target string: "${concept}"`);

    const session = driver.session();
    try {
        const exactName = await checkNodeExists(session, concept);
        if (!exactName) {
            debugLog(`[INFERENCE] Validation Failed: Node "${concept}" does not exist in the database.`);
            return res.json({ target: concept, inferredAncestors: [], message: "Node not found." });
        }
        
        debugLog(`[INFERENCE] Node found in DB as: "${exactName}". Executing *1..25 traversal...`);

        const query = `
            MATCH (c)-[:TYPE|SUBCLASSOF*1..25]->(ancestor)
            WHERE c.id = $concept OR c.name = $concept OR toLower(c.id) = toLower($concept) OR toLower(c.name) = toLower($concept)
            RETURN DISTINCT coalesce(ancestor.name, ancestor.id) AS inferredName, ancestor.comment AS definition LIMIT 100
        `;
        const result = await session.run(query, { concept });
        
        debugLog(`[INFERENCE] Traversal complete. Found ${result.records.length} ancestor paths.`);
        
        res.json({ target: concept, inferredAncestors: result.records.map(r => ({ name: r.get('inferredName'), definition: r.get('definition') || 'No definition available.' })) });
    } catch (error) {
        console.error('[INFERENCE] Fatal Error (Ancestors):', error);
        res.status(500).json({ error: 'Failed to compute ancestors', details: error.message });
    } finally { 
        await session.close(); 
    }
});

// 2. Downward Subsumption (Descendants)
app.get('/api/inference/descendants', async (req, res) => {
    const { concept } = req.query;
    if (!concept) return res.status(400).json({ error: 'Concept parameter required' });

    debugLog(`\n[INFERENCE] --- Descendant Query Initiated ---`);
    debugLog(`[INFERENCE] Target string: "${concept}"`);

    const session = driver.session();
    try {
        const exactName = await checkNodeExists(session, concept);
        if (!exactName) {
            debugLog(`[INFERENCE] Validation Failed: Node "${concept}" does not exist in the database.`);
            return res.json({ target: concept, inferredDescendants: [], message: "Node not found." });
        }
        
        debugLog(`[INFERENCE] Node found in DB as: "${exactName}". Executing reverse *1..25 traversal...`);

        const query = `
            MATCH (descendant)-[:TYPE|SUBCLASSOF*1..25]->(c)
            WHERE c.id = $concept OR c.name = $concept OR toLower(c.id) = toLower($concept) OR toLower(c.name) = toLower($concept)
            RETURN DISTINCT coalesce(descendant.name, descendant.id) AS inferredName, descendant.guid AS guid LIMIT 100
        `;
        const result = await session.run(query, { concept });
        
        debugLog(`[INFERENCE] Traversal complete. Found ${result.records.length} descendant paths.`);
        
        res.json({ target: concept, inferredDescendants: result.records.map(r => ({ name: r.get('inferredName'), guid: r.get('guid') || null })) });
    } catch (error) {
        console.error('[INFERENCE] Fatal Error (Descendants):', error);
        res.status(500).json({ error: 'Failed to compute descendants', details: error.message });
    } finally { 
        await session.close(); 
    }
});

// 3. Explain Relationship (Shortest Path Logic Proof)
app.get('/api/inference/explain', async (req, res) => {
    const { source, target } = req.query;
    if (!source || !target) return res.status(400).json({ error: 'Both source and target concepts required' });

    debugLog(`\n[INFERENCE] --- Shortest Path Proof Initiated ---`);
    debugLog(`[INFERENCE] Source: "${source}" | Target: "${target}"`);

    const session = driver.session();
    try {
        const sourceName = await checkNodeExists(session, source);
        const targetName = await checkNodeExists(session, target);
        
        if (!sourceName) debugLog(`[INFERENCE] Validation Error: Source node "${source}" not found.`);
        if (!targetName) debugLog(`[INFERENCE] Validation Error: Target node "${target}" not found.`);
        
        if (!sourceName || !targetName) return res.json({ inference: false, message: `Validation failed: One or both concepts do not exist.` });

        debugLog(`[INFERENCE] Both nodes confirmed. Executing shortestPath algorithm...`);

        const query = `
            MATCH path = shortestPath((s)-[:TYPE|SUBCLASSOF*1..25]->(t))
            WHERE (s.id = $source OR s.name = $source OR toLower(s.id) = toLower($source) OR toLower(s.name) = toLower($source))
              AND (t.id = $target OR t.name = $target OR toLower(t.id) = toLower($target) OR toLower(t.name) = toLower($target))
            RETURN nodes(path) AS logicNodes, relationships(path) AS logicRels
        `;
        const result = await session.run(query, { source, target });
        
        if (result.records.length === 0) {
            debugLog(`[INFERENCE] Engine traversed 25 hops but found NO path between "${sourceName}" and "${targetName}".`);
            return res.json({ inference: false, message: `Could not logically prove an inference link from '${source}' to '${target}'.` });
        }

        debugLog(`[INFERENCE] Proof successfully calculated!`);

        const record = result.records[0];
        const nodes = record.get('logicNodes').map(n => n.properties.name || n.properties.id);
        const relTypes = record.get('logicRels').map(r => r.properties.label || r.type);

        let proof = nodes[0];
        for (let i = 0; i < relTypes.length; i++) proof += ` --[${relTypes[i]}]--> ${nodes[i + 1]}`;

        res.json({ inference: true, source, target, steps: nodes.length - 1, proof });
    } catch (error) {
        console.error('[INFERENCE] Fatal Error (Explain):', error);
        res.status(500).json({ error: 'Failed to compute logical proof', details: error.message });
    } finally { 
        await session.close(); 
    }
});

// 4. EXPERT INFERENCE ENGINE
app.post('/api/inference/advanced', async (req, res) => {
    const { source, target, maxHops, edgeTypes, direction, mode } = req.body;
    
    debugLog(`\n[EXPERT INFERENCE] Mode: ${mode} | Source: "${source}"`);
    debugLog(`[EXPERT INFERENCE] Params: Hops 1..${maxHops}, Edges: ${edgeTypes || 'ALL'}, Dir: ${direction}`);

    const session = driver.session();
    try {
        const sourceName = await checkNodeExists(session, source);
        if (!sourceName) {
            debugLog(`[EXPERT INFERENCE] Validation Failed: Source node "${source}" not found.`);
            return res.json({ success: false, message: `Source concept '${source}' not found in database.` });
        }

        // Build the dynamic relationship string
        // Sanitize edge types to prevent Cypher injection (allow only letters, numbers, underscores, and pipes)
        const sanitizedEdges = edgeTypes ? edgeTypes.replace(/[^A-Z0-9_|]/gi, '') : '';
        const relStr = sanitizedEdges ? `:${sanitizedEdges}*1..${maxHops}` : `*1..${maxHops}`;

        // Build direction arrows
        let leftArrow = direction === 'incoming' ? '<-' : '-';
        let rightArrow = direction === 'outgoing' ? '->' : '-';
        if (direction === 'bidirectional') { leftArrow = '-'; rightArrow = '-'; }

        let query = '';
        let params = { source };

        if (mode === 'proof') {
            // Shortest Path Mode
            const targetName = await checkNodeExists(session, target);
            if (!targetName) {
                debugLog(`[EXPERT INFERENCE] Validation Failed: Target node "${target}" not found.`);
                return res.json({ success: false, message: `Target concept '${target}' not found.` });
            }
            params.target = target;

            query = `
                MATCH path = shortestPath((s)${leftArrow}[r${relStr}]${rightArrow}(t))
                WHERE (s.id = $source OR s.name = $source OR toLower(s.id) = toLower($source) OR toLower(s.name) = toLower($source))
                  AND (t.id = $target OR t.name = $target OR toLower(t.id) = toLower($target) OR toLower(t.name) = toLower($target))
                RETURN nodes(path) AS logicNodes, relationships(path) AS logicRels
            `;
            
            debugLog(`[EXPERT INFERENCE] Executing shortestPath advanced query...`);
            const result = await session.run(query, params);
            
            if (result.records.length === 0) {
                debugLog(`[EXPERT INFERENCE] No advanced path found.`);
                return res.json({ success: false, message: `No path found matching these constraints.` });
            }

            const record = result.records[0];
            const nodes = record.get('logicNodes').map(n => n.properties.name || n.properties.id);
            const rels = record.get('logicRels').map(r => r.type);

            let proof = nodes[0];
            for (let i = 0; i < rels.length; i++) proof += ` --[${rels[i]}]--> ${nodes[i + 1]}`;

            debugLog(`[EXPERT INFERENCE] Advanced proof calculated.`);
            return res.json({ success: true, type: 'proof', steps: nodes.length - 1, proof, nodesFound: nodes });

        } else {
            // Discovery Mode
            query = `
                MATCH (s)${leftArrow}[r${relStr}]${rightArrow}(m)
                WHERE (s.id = $source OR s.name = $source OR toLower(s.id) = toLower($source) OR toLower(s.name) = toLower($source))
                RETURN DISTINCT coalesce(m.name, m.id) AS inferredName
                LIMIT 200
            `;
            
            debugLog(`[EXPERT INFERENCE] Executing discovery advanced query...`);
            const result = await session.run(query, params);
            const nodes = result.records.map(r => r.get('inferredName'));
            
            debugLog(`[EXPERT INFERENCE] Discovery complete. Found ${nodes.length} nodes.`);
            return res.json({ success: true, type: 'discovery', count: nodes.length, nodesFound: nodes });
        }

    } catch (error) {
        console.error('[EXPERT INFERENCE] Fatal Error:', error);
        res.status(500).json({ success: false, error: 'Engine failure', details: error.message });
    } finally {
        await session.close();
    }
});

// SPA routing fallback
app.get('/*splat', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    // We always log the startup string regardless of DEBUG state
    console.log(`OpenCyc Explorer Engine online at http://192.168.1.196:${PORT}`);
});
