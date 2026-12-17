const MAX_CONCEPT_LENGTH = 256;
const MAX_TEXT_LENGTH = 1000;
const REL_TYPE_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Validates that a value is a non-empty string within maxLen characters.
 */
function asNonEmptyString(val, maxLen = MAX_CONCEPT_LENGTH) {
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (trimmed.length === 0 || trimmed.length > maxLen) return null;
    return trimmed;
}

/**
 * Safely parses an integer and clamps it to [min, max].
 * Returns defaultVal when val is undefined, null, or empty string.
 * Returns null when val is provided but not a valid integer.
 */
function parseBoundedInt(val, defaultVal, min, max) {
    if (val === undefined || val === null || val === '') return defaultVal;
    const parsed = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return null;
    return Math.min(Math.max(parsed, min), max);
}

/**
 * Safely parses a finite float and clamps it to [min, max].
 */
function parseBoundedFloat(val, defaultVal, min, max) {
    if (val === undefined || val === null || val === '') return defaultVal;
    const parsed = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(parsed)) return null;
    return Math.min(Math.max(parsed, min), max);
}

/**
 * Validates and sanitizes a single Cypher relationship type identifier.
 */
function sanitizeRelType(raw) {
    if (typeof raw !== 'string') return null;
    const cleaned = raw.trim();
    if (!REL_TYPE_REGEX.test(cleaned)) return null;
    return cleaned;
}

/**
 * Parses a pipe-separated string or array of strings into validated Cypher relationship types.
 */
function sanitizeRelTypesList(input, maxCount = 20) {
    if (input === undefined || input === null || input === '') return [];
    let rawItems;
    if (typeof input === 'string') {
        rawItems = input.split('|');
    } else if (Array.isArray(input)) {
        rawItems = input;
    } else {
        return null;
    }

    const valid = [];
    const seen = new Set();
    for (const item of rawItems) {
        if (typeof item !== 'string') return null;
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (!REL_TYPE_REGEX.test(trimmed)) return null;
        if (!seen.has(trimmed)) {
            seen.add(trimmed);
            valid.push(trimmed);
            if (valid.length >= maxCount) break;
        }
    }
    return valid;
}

/**
 * Returns a copy of Neo4j node properties without large internal vectors (e.g. embedding).
 */
function stripInternalNodeProps(properties) {
    if (!properties || typeof properties !== 'object') return {};
    const cleaned = {};
    for (const [key, value] of Object.entries(properties)) {
        if (key === 'embedding') continue;
        cleaned[key] = value;
    }
    return cleaned;
}

module.exports = {
    MAX_CONCEPT_LENGTH,
    MAX_TEXT_LENGTH,
    asNonEmptyString,
    parseBoundedInt,
    parseBoundedFloat,
    sanitizeRelType,
    sanitizeRelTypesList,
    stripInternalNodeProps
};
