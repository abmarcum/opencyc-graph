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

const app = express();
app.use(cors());
app.use(express.json());

app.use(express.static(path.join(__dirname, 'public')));

const driver = neo4j.driver(
    process.env.NEO4J_URI || 'bolt://192.168.1.196:7687',
    neo4j.auth.basic(process.env.NEO4J_USER || 'neo4j', process.env.NEO4J_PASSWORD || 'helloworld')
);

app.post('/api/explore', async (req, res) => {
    const { searchTerm, name } = req.body;
    const session = driver.session();

    let cypherQuery = '';
    let queryParams = {};

    if (name) {
        // Double-click expansion - matches exactly on id or name
        cypherQuery = `
            MATCH (n)
            WHERE n.id = $name
               OR n.name = $name
               OR toLower(n.id) = toLower($name)
               OR toLower(n.name) = toLower($name)
            OPTIONAL MATCH (n)-[r]-(m)
            RETURN n, r, m LIMIT 50
        `;
        queryParams = { name };
    } else if (searchTerm) {
        // Search term query - fully case-insensitive across all text fields
        cypherQuery = `
            MATCH (n)
            WHERE toLower(n.id) CONTAINS toLower($searchTerm)
               OR toLower(n.name) CONTAINS toLower($searchTerm)
               OR toLower(n.label) CONTAINS toLower($searchTerm)
            OPTIONAL MATCH (n)-[r]-(m)
            RETURN n, r, m LIMIT 35
        `;
        queryParams = { searchTerm };
    } else {
        // Initial loading base graph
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
                const props = nodeN.properties;
                const id = props.id || props.name;
                if (id && !elementsMap.has(id)) {
                    elementsMap.set(id, {
                        data: {
                            id: id,
                            label: props.label || props.name || id,
                            properties: { ...props }
                        }
                    });
                }
            }

            if (nodeM) {
                const props = nodeM.properties;
                const id = props.id || props.name;
                if (id && !elementsMap.has(id)) {
                    elementsMap.set(id, {
                        data: {
                            id: id,
                            label: props.label || props.name || id,
                            properties: { ...props }
                        }
                    });
                }
            }

            if (relR && nodeN && nodeM) {
                const sourceId = nodeN.properties.id || nodeN.properties.name;
                const targetId = nodeM.properties.id || nodeM.properties.name;
                const edgeId = relR.elementId || (relR.identity ? relR.identity.toString() : Math.random().toString());

                if (sourceId && targetId && !edgesMap.has(edgeId)) {
                    const readableLabel = relR.properties && relR.properties.label ? relR.properties.label : relR.type;
                    edgesMap.set(edgeId, {
                        data: {
                            id: edgeId,
                            source: sourceId,
                            target: targetId,
                            label: readableLabel 
                        }
                    });
                }
            }
        });

        const responseData = [...elementsMap.values(), ...edgesMap.values()];
        res.json(responseData);

    } catch (error) {
        console.error("Neo4j Execution Pipeline Error:", error);
        res.status(500).json({ error: "Internal server data streaming error" });
    } finally {
        await session.close();
    }
});

app.get('/*splat', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`OpenCyc Explorer Engine online at http://192.168.1.196:${PORT}`);
});
