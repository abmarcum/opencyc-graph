#!/usr/bin/env node
/**
 * Model Context Protocol (MCP) stdio server for OpenCyc Knowledge Graph.
 * Exposes OpenCyc GraphRAG, reasoning, and ontology statistics as native MCP tools
 * with zero external dependencies (uses Node.js built-in fetch).
 *
 * Environment variables:
 *   OPENCYC_API_URL - Base URL of the OpenCyc Web UI server (default: http://127.0.0.1:3000)
 */

const readline = require('readline');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
    name: 'opencyc-graph-mcp',
    version: '1.1.0'
};

const DEFAULT_API_BASE = (process.env.OPENCYC_API_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');

const TOOLS = [
    {
        name: 'opencyc_resolve',
        description: 'Resolve a natural-language term or concept name to OpenCyc concepts using semantic vector search with exact fallback.',
        inputSchema: {
            type: 'object',
            required: ['text'],
            properties: {
                text: { type: 'string', description: 'Concept name or phrase to resolve' },
                useVector: { type: 'boolean', description: 'Use vector semantic search (default: true)' },
                threshold: { type: 'number', minimum: 0, maximum: 1, description: 'Minimum cosine similarity score (default: 0.4)' }
            }
        }
    },
    {
        name: 'opencyc_subgraph',
        description: 'Extract the local ontology neighborhood around an OpenCyc concept as natural-language facts.',
        inputSchema: {
            type: 'object',
            required: ['entityId'],
            properties: {
                entityId: { type: 'string', description: 'Canonical concept name or GUID' },
                depth: { type: 'integer', minimum: 1, maximum: 2, description: 'Traversal depth in hops (1 or 2)' },
                limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum facts to return' },
                includeEdges: { type: 'array', items: { type: 'string' }, description: 'Optional relationship types to include' },
                excludeEdges: { type: 'array', items: { type: 'string' }, description: 'Optional relationship types to exclude' }
            }
        }
    },
    {
        name: 'opencyc_connect',
        description: 'Discover shortest logical relationship paths bridging two OpenCyc concepts.',
        inputSchema: {
            type: 'object',
            required: ['entities'],
            properties: {
                entities: {
                    type: 'array',
                    minItems: 2,
                    maxItems: 2,
                    items: { type: 'string' },
                    description: 'Two concept names to connect, e.g. ["Dog", "Mammal"]'
                }
            }
        }
    },
    {
        name: 'opencyc_qa_context',
        description: 'Retrieve a synthesized OpenCyc knowledge context block relevant to a natural-language question.',
        inputSchema: {
            type: 'object',
            required: ['question'],
            properties: {
                question: { type: 'string', description: 'Natural-language question' }
            }
        }
    },
    {
        name: 'opencyc_hybrid_search',
        description: 'Perform vector similarity search strictly constrained to descendants of an ancestor concept.',
        inputSchema: {
            type: 'object',
            required: ['searchTerm', 'constraintNode'],
            properties: {
                searchTerm: { type: 'string', description: 'Semantic search phrase' },
                constraintNode: { type: 'string', description: 'Required ancestor concept (e.g. "Animal")' }
            }
        }
    },
    {
        name: 'opencyc_implicit_edges',
        description: 'Infer logically implied disjointness relationships inherited from ancestor classes.',
        inputSchema: {
            type: 'object',
            required: ['concept'],
            properties: {
                concept: { type: 'string', description: 'Concept name or GUID' }
            }
        }
    },
    {
        name: 'opencyc_non_monotonic',
        description: 'Retrieve inherited properties while identifying intermediate subclass overrides.',
        inputSchema: {
            type: 'object',
            required: ['concept'],
            properties: {
                concept: { type: 'string', description: 'Concept name or GUID' }
            }
        }
    },
    {
        name: 'opencyc_reason',
        description: 'Combined reasoning bundle comparing two concepts: shortest paths, Lowest Common Ancestor, disjointness contradiction check, and taxonomic profiles.',
        inputSchema: {
            type: 'object',
            required: ['source', 'target'],
            properties: {
                source: { type: 'string', description: 'First concept name or GUID' },
                target: { type: 'string', description: 'Second concept name or GUID' }
            }
        }
    },
    {
        name: 'opencyc_stats',
        description: 'Fetch OpenCyc ontology metrics: concept count, relationship count, vector embedding coverage, and top relationship types.',
        inputSchema: {
            type: 'object',
            properties: {}
        }
    }
];

const GRAPHRAG_TOOL_ACTION = {
    opencyc_resolve: 'resolve',
    opencyc_subgraph: 'subgraph',
    opencyc_connect: 'connect',
    opencyc_qa_context: 'qa_context',
    opencyc_hybrid_search: 'hybrid_search',
    opencyc_implicit_edges: 'implicit_edges',
    opencyc_non_monotonic: 'non_monotonic',
    opencyc_reason: 'reason'
};

async function invokeTool(toolName, args, fetchImpl = globalThis.fetch, apiBase = DEFAULT_API_BASE) {
    if (toolName === 'opencyc_stats') {
        const res = await fetchImpl(`${apiBase}/api/stats`);
        const data = await res.json();
        return { ok: res.ok, data };
    }

    const action = GRAPHRAG_TOOL_ACTION[toolName];
    if (!action) {
        return { unknown: true };
    }

    const res = await fetchImpl(`${apiBase}/api/agent/graphrag`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, params: args || {} })
    });
    const data = await res.json();
    return { ok: res.ok, data };
}

async function handleRpcMessage(msg, fetchImpl = globalThis.fetch, apiBase = DEFAULT_API_BASE) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        return {
            jsonrpc: '2.0',
            id: msg && msg.id !== undefined ? msg.id : null,
            error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' }
        };
    }

    // JSON-RPC notifications have no id and expect no response
    if (msg.id === undefined || msg.id === null) {
        return null;
    }

    switch (msg.method) {
        case 'initialize':
            return {
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                    protocolVersion: PROTOCOL_VERSION,
                    capabilities: { tools: {} },
                    serverInfo: SERVER_INFO
                }
            };

        case 'ping':
            return { jsonrpc: '2.0', id: msg.id, result: {} };

        case 'tools/list':
            return {
                jsonrpc: '2.0',
                id: msg.id,
                result: { tools: TOOLS }
            };

        case 'tools/call': {
            const params = msg.params || {};
            const toolName = params.name;
            const toolArgs = params.arguments || {};

            try {
                const outcome = await invokeTool(toolName, toolArgs, fetchImpl, apiBase);
                if (outcome.unknown) {
                    return {
                        jsonrpc: '2.0',
                        id: msg.id,
                        error: { code: -32602, message: `Unknown tool: ${toolName}` }
                    };
                }

                return {
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: {
                        content: [{ type: 'text', text: JSON.stringify(outcome.data, null, 2) }],
                        isError: !outcome.ok
                    }
                };
            } catch (err) {
                return {
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: {
                        content: [{ type: 'text', text: `OpenCyc API request failed: ${err.message}` }],
                        isError: true
                    }
                };
            }
        }

        default:
            return {
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32601, message: `Method not found: ${msg.method}` }
            };
    }
}

function startStdioServer() {
    const rl = readline.createInterface({
        input: process.stdin,
        terminal: false
    });

    rl.on('line', async (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch (e) {
            process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Parse error: invalid JSON.' }
            }) + '\n');
            return;
        }

        const response = await handleRpcMessage(parsed);
        if (response !== null) {
            process.stdout.write(JSON.stringify(response) + '\n');
        }
    });
}

if (require.main === module) {
    startStdioServer();
}

module.exports = {
    PROTOCOL_VERSION,
    SERVER_INFO,
    TOOLS,
    handleRpcMessage
};
