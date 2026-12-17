const test = require('node:test');
const assert = require('node:assert/strict');
const {
    asNonEmptyString,
    parseBoundedInt,
    parseBoundedFloat,
    sanitizeRelType,
    sanitizeRelTypesList,
    stripInternalNodeProps
} = require('../services/validation');

test('asNonEmptyString trims valid strings and rejects invalid types/lengths', () => {
    assert.equal(asNonEmptyString('  Dog  '), 'Dog');
    assert.equal(asNonEmptyString(''), null);
    assert.equal(asNonEmptyString('   '), null);
    assert.equal(asNonEmptyString(null), null);
    assert.equal(asNonEmptyString(['Dog']), null);
    assert.equal(asNonEmptyString({ name: 'Dog' }), null);
    assert.equal(asNonEmptyString('a'.repeat(257), 256), null);
    assert.equal(asNonEmptyString('a'.repeat(256), 256), 'a'.repeat(256));
});

test('parseBoundedInt clamps values and rejects Cypher injection / non-integers', () => {
    assert.equal(parseBoundedInt(undefined, 4, 1, 10), 4);
    assert.equal(parseBoundedInt('', 4, 1, 10), 4);
    assert.equal(parseBoundedInt('25', 4, 1, 10), 10);
    assert.equal(parseBoundedInt('-5', 4, 1, 10), 1);
    assert.equal(parseBoundedInt(7, 4, 1, 10), 7);
    assert.equal(parseBoundedInt('1}]-(x) MATCH (n) DETACH DELETE n //', 4, 1, 10), null);
    assert.equal(parseBoundedInt('3.5', 4, 1, 10), null);
    assert.equal(parseBoundedInt('NaN', 4, 1, 10), null);
});

test('parseBoundedFloat clamps finite floats and rejects NaN/Infinity', () => {
    assert.equal(parseBoundedFloat(undefined, 0.4, 0, 1), 0.4);
    assert.equal(parseBoundedFloat('0.75', 0.4, 0, 1), 0.75);
    assert.equal(parseBoundedFloat('2.5', 0.4, 0, 1), 1);
    assert.equal(parseBoundedFloat('-1', 0.4, 0, 1), 0);
    assert.equal(parseBoundedFloat('NaN', 0.4, 0, 1), null);
    assert.equal(parseBoundedFloat('Infinity', 0.4, 0, 1), null);
});

test('sanitizeRelType and sanitizeRelTypesList block Cypher injection', () => {
    assert.equal(sanitizeRelType('SUBCLASSOF'), 'SUBCLASSOF');
    assert.equal(sanitizeRelType('BROADER_TERM'), 'BROADER_TERM');
    assert.equal(sanitizeRelType('123INVALID'), null);
    assert.equal(sanitizeRelType('TYPE]->(x) DETACH DELETE x //'), null);

    assert.deepEqual(sanitizeRelTypesList('TYPE|SUBCLASSOF|TYPE'), ['TYPE', 'SUBCLASSOF']);
    assert.deepEqual(sanitizeRelTypesList(['TYPE', 'DISJOINTWITH']), ['TYPE', 'DISJOINTWITH']);
    assert.deepEqual(sanitizeRelTypesList('|||'), []);
    assert.equal(sanitizeRelTypesList('TYPE|BAD;DROP'), null);
    assert.equal(sanitizeRelTypesList({ bad: true }), null);
});

test('stripInternalNodeProps removes large embedding vectors while keeping metadata', () => {
    const props = { name: 'Dog', comment: 'Domesticated canine', embedding: [0.1, 0.2, 0.3] };
    const cleaned = stripInternalNodeProps(props);
    assert.equal(cleaned.name, 'Dog');
    assert.equal(cleaned.comment, 'Domesticated canine');
    assert.equal('embedding' in cleaned, false);
});
