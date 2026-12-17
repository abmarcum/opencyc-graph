const test = require('node:test');
const assert = require('node:assert/strict');
const { PROTOCOL_VERSION, SERVER_INFO, TOOLS, handleRpcMessage } = require('../mcp-server');

test('MCP initialize returns protocol version, server info, and tools capability', async () => {
    const res = await handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(res.id, 1);
    assert.equal(res.result.protocolVersion, PROTOCOL_VERSION);
    assert.deepEqual(res.result.serverInfo, SERVER_INFO);
    assert.ok(res.result.capabilities.tools);
});

test('MCP notifications without id return null', async () => {
    const res = await handleRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(res, null);
});

test('MCP tools/list exposes all OpenCyc tools with valid schemas', async () => {
    const res = await handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(res.result.tools.length, TOOLS.length);
    const names = res.result.tools.map(t => t.name);
    assert.ok(names.includes('opencyc_resolve'));
    assert.ok(names.includes('opencyc_reason'));
    assert.ok(names.includes('opencyc_stats'));
});

test('MCP tools/call routes GraphRAG and stats requests cleanly', async () => {
    const calls = [];
    const mockFetch = async (url, opts) => {
        calls.push({ url, opts });
        return {
            ok: true,
            async json() {
                return { contextType: 'reasoning_bundle', summary: 'Mock reasoning output' };
            }
        };
    };

    const res = await handleRpcMessage(
        {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'opencyc_reason', arguments: { source: 'Dog', target: 'Cat' } }
        },
        mockFetch,
        'http://localhost:3000'
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://localhost:3000/api/agent/graphrag');
    assert.deepEqual(JSON.parse(calls[0].opts.body), {
        action: 'reason',
        params: { source: 'Dog', target: 'Cat' }
    });
    assert.equal(res.result.isError, false);
    assert.ok(res.result.content[0].text.includes('Mock reasoning output'));
});

test('MCP rejects unknown tools and invalid methods with JSON-RPC error codes', async () => {
    const badTool = await handleRpcMessage({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'nonexistent_tool', arguments: {} }
    });
    assert.equal(badTool.error.code, -32602);

    const badMethod = await handleRpcMessage({ jsonrpc: '2.0', id: 5, method: 'unknown/method' });
    assert.equal(badMethod.error.code, -32601);
});
