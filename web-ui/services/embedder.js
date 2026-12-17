const MAX_CACHE_ENTRIES = 500;
const MAX_EMBED_TEXT_LENGTH = 1000;

let embedderPromise = null;
const embeddingCache = new Map();

async function getEmbedder() {
    if (!embedderPromise) {
        embedderPromise = (async () => {
            const { pipeline, env } = await import('@xenova/transformers');
            env.allowLocalModels = false; // explicitly fetch from HF Hub
            return pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
        })().catch(err => {
            // Reset promise on failure so subsequent calls can retry
            embedderPromise = null;
            throw err;
        });
    }
    return embedderPromise;
}

/**
 * Computes (or retrieves from an LRU cache) a normalized 384-dim embedding vector for text.
 */
async function embedText(text) {
    if (typeof text !== 'string') {
        throw new Error('Embedding input must be a string.');
    }
    const normalizedInput = text.trim().slice(0, MAX_EMBED_TEXT_LENGTH);
    if (!normalizedInput) {
        throw new Error('Embedding input must not be empty.');
    }

    const cacheKey = normalizedInput.toLowerCase();
    if (embeddingCache.has(cacheKey)) {
        const cached = embeddingCache.get(cacheKey);
        // Refresh LRU position
        embeddingCache.delete(cacheKey);
        embeddingCache.set(cacheKey, cached);
        return cached;
    }

    const embedder = await getEmbedder();
    const output = await embedder(normalizedInput, { pooling: 'mean', normalize: true });
    const vector = Array.from(output.data);

    if (embeddingCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = embeddingCache.keys().next().value;
        embeddingCache.delete(oldestKey);
    }
    embeddingCache.set(cacheKey, vector);

    return vector;
}

module.exports = { getEmbedder, embedText };
