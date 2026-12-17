/**
 * MIT License
 *
 * Copyright (c) 2026 Andrew Marcum
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const express = require('express');
const cors = require('cors');
const path = require('path');
const os = require('os');
const { driver } = require('./services/neo4j');

// Routes
const exploreRoutes = require('./routes/explore');
const inferenceRoutes = require('./routes/inference');
const graphragRoutes = require('./routes/graphrag');
const systemRoutes = require('./routes/system');

// Helper to resolve the machine's local network IP address
function getLocalIpAddress() {
    const interfaces = os.networkInterfaces();
    for (const interfaceName in interfaces) {
        const addresses = interfaces[interfaceName];
        for (const addr of addresses) {
            if (addr.family === 'IPv4' && !addr.internal) {
                return addr.address;
            }
        }
    }
    return 'localhost';
}

const ENABLE_DEBUG_LOGGING = process.env.DEBUG === 'true';

const app = express();
app.disable('x-powered-by');

// Security headers middleware
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    res.setHeader(
        'Content-Security-Policy',
        [
            "default-src 'self'",
            "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
            "font-src 'self' https://fonts.gstatic.com",
            "img-src 'self' data: https://upload.wikimedia.org https://*.wikipedia.org",
            "connect-src 'self' https://*.wikipedia.org",
            "object-src 'none'",
            "base-uri 'self'",
            "frame-ancestors 'none'"
        ].join('; ')
    );
    next();
});

// Configure CORS: restricted to same-origin by default unless CORS_ORIGIN is explicitly configured
const configuredOrigins = (process.env.CORS_ORIGIN || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);

if (configuredOrigins.includes('*')) {
    app.use(cors());
} else if (configuredOrigins.length > 0) {
    app.use(cors({
        origin(origin, callback) {
            if (!origin || configuredOrigins.includes(origin)) {
                return callback(null, true);
            }
            return callback(new Error('CORS origin not allowed'));
        }
    }));
}

app.use(express.json({ limit: '100kb' }));

// Return clean JSON errors on malformed JSON payloads or CORS rejections
app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        return res.status(400).json({ error: 'Invalid JSON request payload.' });
    }
    if (err && err.message === 'CORS origin not allowed') {
        return res.status(403).json({ error: 'Origin not allowed by CORS policy.' });
    }
    return next(err);
});

// Lightweight in-memory rate limiter for API endpoints
const RATE_LIMIT_WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 60_000;
const RATE_LIMIT_MAX = parseInt(process.env.RATE_LIMIT_MAX, 10) || 120;
const rateLimitStore = new Map();

const rateLimitCleanup = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of rateLimitStore.entries()) {
        if (now >= entry.resetAt) {
            rateLimitStore.delete(ip);
        }
    }
}, RATE_LIMIT_WINDOW_MS);
if (typeof rateLimitCleanup.unref === 'function') {
    rateLimitCleanup.unref();
}

function apiRateLimiter(req, res, next) {
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    let entry = rateLimitStore.get(key);

    if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
        rateLimitStore.set(key, entry);
    }

    entry.count += 1;
    res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT_MAX));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, RATE_LIMIT_MAX - entry.count)));

    if (entry.count > RATE_LIMIT_MAX) {
        res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
        return res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
    }

    return next();
}

if (ENABLE_DEBUG_LOGGING) {
    console.log('[DEBUG] Detailed API request logging is ENABLED.');
    app.use((req, res, next) => {
        console.log(`\n[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`);
        if (req.query && Object.keys(req.query).length > 0) console.log('Query:', req.query);
        if (req.body && Object.keys(req.body).length > 0) console.log('Body:', req.body);
        const start = Date.now();
        res.on('finish', () => {
            console.log(`-> Responded with status ${res.statusCode} in ${Date.now() - start}ms`);
        });
        next();
    });
}

app.use(express.static(path.join(__dirname, 'public'), {
    maxAge: '1h',
    etag: true
}));

// Mount health & system routes (health check exempt from API rate limiting for container probes)
app.use('/api', (req, res, next) => {
    if (req.path === '/health') return next();
    return apiRateLimiter(req, res, next);
});
app.use('/api', systemRoutes);
app.use('/api/explore', exploreRoutes);
app.use('/api/inference', inferenceRoutes);
app.use('/api/agent/graphrag', graphragRoutes);

// Return JSON 404 for unknown API paths instead of serving index.html
app.use('/api', (req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
});

// SPA routing fallback
app.get('/*splat', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
const BIND_HOST = process.env.HOST || '0.0.0.0';
const server = app.listen(PORT, BIND_HOST, () => {
    const localIp = getLocalIpAddress();
    console.log(`OpenCyc Explorer Engine online at http://${localIp}:${PORT}`);
});

async function shutdown(signal) {
    console.log(`\nReceived ${signal}. Shutting down gracefully...`);
    server.close(async () => {
        try {
            await driver.close();
        } catch (err) {
            console.error('Error closing Neo4j driver:', err.message);
        }
        process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
