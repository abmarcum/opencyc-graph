const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const htmlPath = path.join(__dirname, '..', 'public', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch, 'Expected inline <script> block in index.html');

function createFrontendSandbox() {
    const sandbox = {
        URL,
        Map,
        Set,
        AbortController,
        setTimeout,
        clearTimeout,
        console,
        window: {},
        document: {
            addEventListener: () => {},
            getElementById: () => null,
            activeElement: null
        },
        history: { replaceState: () => {} }
    };
    vm.createContext(sandbox);
    vm.runInContext(scriptMatch[1], sandbox);
    return sandbox;
}

test('Frontend escapeHtml neutralizes script and attribute injection', () => {
    const sb = createFrontendSandbox();
    const out = sb.escapeHtml(`<img src=x onerror="alert('xss')">`);
    assert.equal(out.includes('<'), false);
    assert.equal(out.includes('>'), false);
    assert.equal(out.includes('"'), false);
    assert.equal(out.includes("'"), false);
});

test('Frontend sanitizeExternalUrl blocks javascript: and data: URIs', () => {
    const sb = createFrontendSandbox();
    assert.equal(sb.sanitizeExternalUrl('javascript:alert(1)'), null);
    assert.equal(sb.sanitizeExternalUrl('data:text/html,<script>alert(1)</script>'), null);
    assert.equal(sb.sanitizeExternalUrl('https://en.wikipedia.org/wiki/Dog'), 'https://en.wikipedia.org/wiki/Dog');
});

test('Frontend formatCommentHtml safely renders #$Concepts and external links', () => {
    const sb = createFrontendSandbox();
    const formatted = sb.formatCommentHtml('See #$Dog and <script>alert(1)</script> at https://example.com/a');
    assert.equal(formatted.includes('<script>'), false);
    assert.ok(formatted.includes('data-node-name="Dog"'));
    assert.ok(formatted.includes('rel="noopener noreferrer"'));
});

test('Frontend HTML contains no unsafe inline onclick concept interpolations', () => {
    assert.equal(/onclick="(handleNodeClick|triggerNodeSearch|hideNode)\(/.test(html), false);
});
