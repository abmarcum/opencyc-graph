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

// Routes
const exploreRoutes = require('./routes/explore');
const inferenceRoutes = require('./routes/inference');
const graphragRoutes = require('./routes/graphrag');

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

const ENABLE_DEBUG_LOGGING = process.env.DEBUG === 'true' || false; // Set to true or run with DEBUG=true to see API requests

const app = express();
app.use(cors());
app.use(express.json());

if (ENABLE_DEBUG_LOGGING) {
    console.log("[DEBUG] Detailed API request logging is ENABLED.");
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

app.use(express.static(path.join(__dirname, 'public')));

// Mount routes
app.use('/api/explore', exploreRoutes);
app.use('/api/inference', inferenceRoutes);
app.use('/api/agent/graphrag', graphragRoutes);

// SPA routing fallback
app.get('/*splat', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    const localIp = getLocalIpAddress();
    console.log(`OpenCyc Explorer Engine online at http://${localIp}:${PORT}`);
});
