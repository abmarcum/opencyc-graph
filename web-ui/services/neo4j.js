const neo4j = require('neo4j-driver');

try {
    require('dotenv').config();
} catch (e) {
    // ignore if dotenv isn't installed
}

const DEBUG = true;
function debugLog(...args) {
    if (DEBUG) {
        console.log(...args);
    }
}

const driver = neo4j.driver(
    process.env.NEO4J_URI || 'bolt://192.168.1.196:7687',
    neo4j.auth.basic(process.env.NEO4J_USER || 'neo4j', process.env.NEO4J_PASSWORD || 'helloworld')
);

async function checkNodeExists(session, concept) {
    if (!concept) return null;
    const checkQuery = `
        MATCH (c)
        WHERE c.guid = $concept OR c.id = $concept OR c.name = $concept OR c.lowercase_name = toLower($concept)
        RETURN coalesce(c.name, c.id) AS exactName LIMIT 1
    `;
    const res = await session.run(checkQuery, { concept });
    return res.records.length > 0 ? res.records[0].get('exactName') : null;
}

module.exports = {
    driver,
    checkNodeExists,
    debugLog
};
