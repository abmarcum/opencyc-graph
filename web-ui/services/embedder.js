let embedderPipeline = null;

async function getEmbedder() {
    if (!embedderPipeline) {
        const { pipeline, env } = await import('@xenova/transformers');
        env.allowLocalModels = false; // explicitly fetch from HF Hub
        embedderPipeline = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
    }
    return embedderPipeline;
}

module.exports = { getEmbedder };
