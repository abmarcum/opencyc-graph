/**
 * MIT License
 *
 * Copyright (c) 2026 Andrew Marcum
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const express = require('express');
const cors = require('cors');
const neo4j = require('neo4j-driver');
const path = require('path');
const os = require('os');

// ==========================================
// CONFIGURATION
// ==========================================
const DEBUG = true; // Set to false to disable verbose console logging

function debugLog(...args) {
    if (DEBUG) {
        console.log(...args);
    }
}

// Helper to resolve the machine's local network IP address
function getLocalIpAddress() {
    const interfaces = os.networkInterfaces();
    for (const interfaceName in interfaces) {
        const addresses = interfaces[interfaceName];
        for (const addr of addresses) {
            if (addr.family === 'IPv4' && !addr.internal) {
                return addr.address;
            }
        }
    }
    return 'localhost';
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
    const session = driver.session();
    try {
        const exactName = await checkNodeExists(session, concept);
        if (!exactName) return res.json({ target: concept, inferredAncestors: [], message: "Node not found." });

        const query = `
            MATCH (c)-[:TYPE|SUBCLASSOF*1..25]->(ancestor)
            WHERE c.id = $concept OR c.name = $concept OR toLower(c.id) = toLower($concept) OR toLower(c.name) = toLower($concept)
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
app.get('/api/inference/descendants', async (req, res) => {
    const { concept } = req.query;
    if (!concept) return res.status(400).json({ error: 'Concept parameter required' });

    debugLog(`\n[INFERENCE] --- Descendant Query Initiated ---`);
    const session = driver.session();
    try {
        const exactName = await checkNodeExists(session, concept);
        if (!exactName) return res.json({ target: concept, inferredDescendants: [], message: "Node not found." });

        const query = `
            MATCH (descendant)-[:TYPE|SUBCLASSOF*1..25]->(c)
            WHERE c.id = $concept OR c.name = $concept OR toLower(c.id) = toLower($concept) OR toLower(c.name) = toLower($concept)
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
app.get('/api/inference/explain', async (req, res) => {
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
            WHERE (s.id = $source OR s.name = $source OR toLower(s.id) = toLower($source) OR toLower(s.name) = toLower($source))
              AND (t.id = $target OR t.name = $target OR toLower(t.id) = toLower($target) OR toLower(t.name) = toLower($target))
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
app.post('/api/inference/advanced', async (req, res) => {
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
                WHERE (s.id = $source OR s.name = $source OR toLower(s.id) = toLower($source) OR toLower(s.name) = toLower($source))
                  AND (t.id = $target OR t.name = $target OR toLower(t.id) = toLower($target) OR toLower(t.name) = toLower($target))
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
                WHERE (s.id = $source OR s.name = $source OR toLower(s.id) = toLower($source) OR toLower(s.name) = toLower($source))
                RETURN DISTINCT coalesce(m.name, m.id) AS inferredName LIMIT 200
            `;
            const result = await session.run(query, params);
            return res.json({ success: true, type: 'discovery', count: result.records.length, nodesFound: result.records.map(r => r.get('inferredName')) });
        }
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    } finally { await session.close(); }
});

// 5. GRAPHRAG INTERFACE ENDPOINT
app.post('/api/agent/graphrag', async (req, res) => {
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
                    WHERE toLower(n.id) CONTAINS toLower($text) 
                       OR toLower(n.name) CONTAINS toLower($text)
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
                
                // Upgraded to use case-insensitive constraints
                const query = `
                    MATCH path = (s)-[r*1..${maxHops}]-(m)
                    WHERE s.id = $entityId OR s.name = $entityId 
                       OR toLower(s.id) = toLower($entityId) OR toLower(s.name) = toLower($entityId)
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
                    WHERE n.id = $entityId OR n.name = $entityId
                       OR toLower(n.id) = toLower($entityId) OR toLower(n.name) = toLower($entityId)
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

                // Upgraded with case-insensitive path tracking bounds
                const query = `
                    MATCH path = shortestPath((s)-[*1..15]-(t))
                    WHERE (s.id = $source OR s.name = $source OR toLower(s.id) = toLower($source) OR toLower(s.name) = toLower($source))
                      AND (t.id = $target OR t.name = $target OR toLower(t.id) = toLower($target) OR toLower(t.name) = toLower($target))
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

// SPA routing fallback
app.get('/*splat', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    const localIp = getLocalIpAddress();
    console.log(`OpenCyc Explorer Engine online at http://${localIp}:${PORT}`);
});
