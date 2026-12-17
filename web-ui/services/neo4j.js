const neo4j = require('neo4j-driver');

try {
    require('dotenv').config();
} catch (e) {
    // ignore if dotenv isn't installed
}

const DEBUG = process.env.DEBUG === 'true';
function debugLog(...args) {
    if (DEBUG) {
        console.log(...args);
    }
}

const NEO4J_URI = process.env.NEO4J_URI || 'bolt://localhost:7687';
const NEO4J_USER = process.env.NEO4J_USER || 'neo4j';
const NEO4J_PASSWORD = process.env.NEO4J_PASSWORD;

if (!NEO4J_PASSWORD) {
    console.warn('[WARN] NEO4J_PASSWORD is not set. Configure NEO4J_PASSWORD in your environment or .env file.');
}

const parsedPoolSize = parseInt(process.env.NEO4J_MAX_POOL_SIZE, 10);
const driver = neo4j.driver(
    NEO4J_URI,
    neo4j.auth.basic(NEO4J_USER, NEO4J_PASSWORD || ''),
    {
        maxConnectionPoolSize: Number.isInteger(parsedPoolSize) && parsedPoolSize > 0 ? parsedPoolSize : 50,
        connectionAcquisitionTimeout: 10000,
        connectionTimeout: 10000,
        maxTransactionRetryTime: 15000
    }
);

function getReadSession() {
    return driver.session({ defaultAccessMode: neo4j.session.READ });
}

/**
 * Resolves a concept identifier to its exact canonical name and Neo4j elementId.
 * Uses indexed CycConcept lookups first before falling back to GUID / legacy id lookups.
 */
async function resolveConcept(session, concept) {
    if (typeof concept !== 'string' || !concept.trim()) return null;

    // Fast path: indexed lookups on :CycConcept (name unique constraint & lowercase_name index)
    const fastQuery = `
        MATCH (c:CycConcept)
        WHERE c.name = $concept OR c.lowercase_name = toLower($concept)
        RETURN coalesce(c.name, c.id) AS exactName, elementId(c) AS nodeId
        LIMIT 1
    `;
    const fastRes = await session.run(fastQuery, { concept });
    if (fastRes.records.length > 0) {
        return {
            exactName: fastRes.records[0].get('exactName'),
            nodeId: fastRes.records[0].get('nodeId')
        };
    }

    // Fallback: GUID lookup on :CycConcept (uses cyc_concept_guid index when present)
    const guidQuery = `
        MATCH (c:CycConcept)
        WHERE c.guid = $concept OR c.id = $concept
        RETURN coalesce(c.name, c.id) AS exactName, elementId(c) AS nodeId
        LIMIT 1
    `;
    const guidRes = await session.run(guidQuery, { concept });
    if (guidRes.records.length > 0) {
        return {
            exactName: guidRes.records[0].get('exactName'),
            nodeId: guidRes.records[0].get('nodeId')
        };
    }

    return null;
}

async function checkNodeExists(session, concept) {
    const resolved = await resolveConcept(session, concept);
    return resolved ? resolved.exactName : null;
}

module.exports = {
    driver,
    getReadSession,
    resolveConcept,
    checkNodeExists,
    debugLog
};
