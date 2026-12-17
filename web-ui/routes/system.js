const express = require('express');
const router = express.Router();
const { getReadSession } = require('../services/neo4j');

const STATS_CACHE_TTL_MS = 60_000;
let statsCache = { data: null, expiresAt: 0 };

// GET /api/health - Liveness & Neo4j connectivity check
router.get('/health', async (req, res) => {
    const session = getReadSession();
    const start = Date.now();
    try {
        await session.run('RETURN 1 AS ok');
        res.json({
            status: 'ok',
            neo4j: 'connected',
            latencyMs: Date.now() - start,
            uptimeSeconds: Math.floor(process.uptime())
        });
    } catch (error) {
        console.error('[SYSTEM] Health check failed:', error.message);
        res.status(503).json({
            status: 'degraded',
            neo4j: 'disconnected',
            latencyMs: Date.now() - start,
            uptimeSeconds: Math.floor(process.uptime())
        });
    } finally {
        await session.close();
    }
});

// GET /api/stats - Cached ontology statistics & embedding coverage
router.get('/stats', async (req, res) => {
    const now = Date.now();
    if (statsCache.data && now < statsCache.expiresAt && req.query.refresh !== 'true') {
        return res.json({ ...statsCache.data, cached: true });
    }

    const session = getReadSession();
    try {
        const [countsRes, embeddedRes, relTypesRes] = await Promise.all([
            session.run(`
                MATCH (n:CycConcept)
                WITH count(n) AS conceptCount
                MATCH ()-[r]->()
                RETURN conceptCount, count(r) AS relationshipCount
            `),
            session.run(`
                MATCH (n:CycConcept)
                WHERE n.embedding IS NOT NULL
                RETURN count(n) AS embeddedCount
            `),
            session.run(`
                MATCH ()-[r]->()
                RETURN type(r) AS relType, count(r) AS count
                ORDER BY count DESC
                LIMIT 12
            `)
        ]);

        const conceptCount = countsRes.records.length > 0 ? countsRes.records[0].get('conceptCount').toNumber() : 0;
        const relationshipCount = countsRes.records.length > 0 ? countsRes.records[0].get('relationshipCount').toNumber() : 0;
        const embeddedCount = embeddedRes.records.length > 0 ? embeddedRes.records[0].get('embeddedCount').toNumber() : 0;
        const embeddingCoveragePct = conceptCount > 0 ? Number(((embeddedCount / conceptCount) * 100).toFixed(1)) : 0;

        const topRelationshipTypes = relTypesRes.records.map(r => ({
            type: r.get('relType'),
            count: r.get('count').toNumber()
        }));

        const data = {
            conceptCount,
            relationshipCount,
            embeddedCount,
            embeddingCoveragePct,
            topRelationshipTypes,
            generatedAt: new Date().toISOString()
        };

        statsCache = { data, expiresAt: now + STATS_CACHE_TTL_MS };
        res.json({ ...data, cached: false });
    } catch (error) {
        console.error('[SYSTEM] Stats query failed:', error);
        res.status(500).json({ error: 'Failed to retrieve ontology statistics.' });
    } finally {
        await session.close();
    }
});

// GET /api/openapi.json - OpenAPI 3.1 specification for LLM tool integration & clients
router.get('/openapi.json', (req, res) => {
    const serverUrl = `${req.protocol}://${req.get('host')}`;
    res.json({
        openapi: '3.1.0',
        info: {
            title: 'OpenCyc Knowledge Graph & GraphRAG API',
            version: '1.1.0',
            description: 'REST API for exploring, reasoning over, and running GraphRAG workflows on the OpenCyc ontology stored in Neo4j.'
        },
        servers: [{ url: serverUrl }],
        paths: {
            '/api/health': {
                get: {
                    summary: 'Service and Neo4j health check',
                    responses: { '200': { description: 'Service is healthy' }, '503': { description: 'Database unavailable' } }
                }
            },
            '/api/stats': {
                get: {
                    summary: 'Ontology statistics and vector embedding coverage',
                    parameters: [{ name: 'refresh', in: 'query', schema: { type: 'boolean' } }],
                    responses: { '200': { description: 'Ontology metrics' } }
                }
            },
            '/api/explore': {
                post: {
                    summary: 'Explore or search the OpenCyc graph',
                    requestBody: {
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        name: { type: 'string', description: 'Exact concept name or GUID to expand' },
                                        searchTerm: { type: 'string', description: 'Substring or semantic search query' },
                                        useVector: { type: 'boolean', default: false },
                                        edgeTypes: { type: 'array', items: { type: 'string' }, description: 'Optional relationship type filters when expanding a node' },
                                        skip: { type: 'integer', minimum: 0, maximum: 10000, default: 0 },
                                        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 }
                                    }
                                }
                            }
                        }
                    },
                    responses: { '200': { description: 'Cytoscape-formatted nodes and edges' } }
                }
            },
            '/api/explore/suggest': {
                get: {
                    summary: 'Fast prefix autocomplete for concept names',
                    parameters: [
                        { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
                        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 20, default: 8 } }
                    ],
                    responses: { '200': { description: 'Matching concept suggestions' } }
                }
            },
            '/api/inference/ancestors': {
                get: {
                    summary: 'Upward subsumption (ancestors)',
                    parameters: [{ name: 'concept', in: 'query', required: true, schema: { type: 'string' } }],
                    responses: { '200': { description: 'Inferred ancestors' } }
                }
            },
            '/api/inference/descendants': {
                get: {
                    summary: 'Downward subsumption (descendants)',
                    parameters: [{ name: 'concept', in: 'query', required: true, schema: { type: 'string' } }],
                    responses: { '200': { description: 'Inferred descendants' } }
                }
            },
            '/api/inference/explain': {
                get: {
                    summary: 'All shortest logical paths between two concepts',
                    parameters: [
                        { name: 'source', in: 'query', required: true, schema: { type: 'string' } },
                        { name: 'target', in: 'query', required: true, schema: { type: 'string' } }
                    ],
                    responses: { '200': { description: 'Logical proof paths' } }
                }
            },
            '/api/inference/lca': {
                get: {
                    summary: 'Lowest Common Ancestor (LCA)',
                    parameters: [
                        { name: 'source', in: 'query', required: true, schema: { type: 'string' } },
                        { name: 'target', in: 'query', required: true, schema: { type: 'string' } }
                    ],
                    responses: { '200': { description: 'Lowest common ancestor and distance' } }
                }
            },
            '/api/inference/contradiction': {
                get: {
                    summary: 'Check disjointness contradictions',
                    parameters: [
                        { name: 'source', in: 'query', required: true, schema: { type: 'string' } },
                        { name: 'target', in: 'query', required: true, schema: { type: 'string' } }
                    ],
                    responses: { '200': { description: 'Contradiction check result' } }
                }
            },
            '/api/inference/inheritance': {
                get: {
                    summary: 'Inherited properties across concept ancestors',
                    parameters: [{ name: 'concept', in: 'query', required: true, schema: { type: 'string' } }],
                    responses: { '200': { description: 'Inherited properties' } }
                }
            },
            '/api/inference/similarity': {
                get: {
                    summary: 'Jaccard semantic similarity on ancestors',
                    parameters: [
                        { name: 'source', in: 'query', required: true, schema: { type: 'string' } },
                        { name: 'target', in: 'query', required: true, schema: { type: 'string' } }
                    ],
                    responses: { '200': { description: 'Similarity score (0.0 - 1.0)' } }
                }
            },
            '/api/inference/similar-vector': {
                get: {
                    summary: 'Vector k-NN semantically similar concepts',
                    parameters: [{ name: 'concept', in: 'query', required: true, schema: { type: 'string' } }],
                    responses: { '200': { description: 'Nearest vector neighbors' } }
                }
            },
            '/api/inference/advanced': {
                post: {
                    summary: 'Custom bounded multi-hop traversal or proof',
                    requestBody: {
                        required: true,
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    required: ['source'],
                                    properties: {
                                        source: { type: 'string' },
                                        target: { type: 'string' },
                                        mode: { type: 'string', enum: ['discovery', 'proof'], default: 'discovery' },
                                        direction: { type: 'string', enum: ['outgoing', 'incoming', 'bidirectional'], default: 'outgoing' },
                                        edgeTypes: { type: 'string', description: 'Pipe-separated relationship types' },
                                        maxHops: { type: 'integer', minimum: 1, maximum: 10, default: 4 }
                                    }
                                }
                            }
                        }
                    },
                    responses: { '200': { description: 'Traversal or proof results' } }
                }
            },
            '/api/agent/graphrag': {
                post: {
                    summary: 'Unified GraphRAG Agent API',
                    requestBody: {
                        required: true,
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    required: ['action', 'params'],
                                    properties: {
                                        action: {
                                            type: 'string',
                                            enum: ['resolve', 'subgraph', 'connect', 'qa_context', 'hybrid_search', 'implicit_edges', 'non_monotonic', 'reason']
                                        },
                                        params: { type: 'object' }
                                    }
                                }
                            }
                        }
                    },
                    responses: { '200': { description: 'Structured GraphRAG context payload' } }
                }
            }
        }
    });
});

module.exports = router;
