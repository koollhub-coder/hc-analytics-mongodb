'use strict';

const http = require('http');
const net = require('net');
const { URL } = require('url');
const logger = require('./logger');

/**
 * Local authenticating proxy relay.
 *
 * WHY THIS EXISTS:
 *   Playwright's default headless build (chrome-headless-shell) cannot perform
 *   proxy authentication -> it throws net::ERR_PROXY_AUTH_UNSUPPORTED whenever
 *   a username/password proxy (like IPRoyal) is configured. The `channel:
 *   "chromium"` workaround is unreliable across machines.
 *
 *   This relay sidesteps the problem entirely:
 *     Chromium  --(no auth)-->  127.0.0.1:LOCAL  --(adds Basic auth)-->  IPRoyal
 *
 *   We start a local HTTP proxy that Chromium talks to WITHOUT credentials.
 *   For every request/CONNECT we open a connection to the upstream IPRoyal
 *   proxy and inject the `Proxy-Authorization` header. Chromium therefore never
 *   needs to authenticate, so the headless limitation no longer matters.
 *
 * Supports HTTP CONNECT (HTTPS sites like Instagram) and plain HTTP.
 * For SOCKS5 upstreams we cannot relay this way, so we fall back to passing the
 * proxy straight to Playwright (socks5 auth generally works there).
 */

function authHeader(username, password) {
    const token = Buffer.from(`${username || ''}:${password || ''}`).toString('base64');
    return `Basic ${token}`;
}

/**
 * Start a relay for an upstream proxy { host, port, username, password }.
 * Returns a promise resolving to:
 *   { server: 'http://127.0.0.1:<port>', close: fn }
 * which can be passed directly to Playwright as { proxy: { server } } with NO
 * username/password (the relay handles auth).
 */
function startRelay(upstream) {
    return new Promise((resolve, reject) => {
        const { host, port, username, password } = upstream;
        const upPort = Number(port);
        const auth = authHeader(username, password);

        let active = 0;

        const server = http.createServer((clientReq, clientRes) => {
            // Plain HTTP request: Chromium sends an absolute URL in the request line.
            active += 1;
            let target;
            try {
                target = new URL(clientReq.url);
            } catch {
                clientRes.writeHead(400);
                clientRes.end('bad url');
                active -= 1;
                return;
            }

            const options = {
                host,
                port: upPort,
                method: clientReq.method,
                path: clientReq.url, // absolute URL -> upstream proxy will fetch it
                headers: { ...clientReq.headers, 'Proxy-Authorization': auth },
            };

            const upReq = http.request(options, (upRes) => {
                clientRes.writeHead(upRes.statusCode || 502, upRes.headers);
                upRes.pipe(clientRes);
            });
            upReq.on('error', (e) => {
                logger.warn(`[proxyRelay] HTTP upstream error: ${e.message}`);
                if (!clientRes.headersSent) clientRes.writeHead(502);
                clientRes.end();
            });
            clientReq.pipe(upReq);
            clientRes.on('close', () => { active -= 1; });
        });

        // HTTPS / CONNECT tunneling (this is what Instagram uses).
        server.on('connect', (req, clientSocket, head) => {
            active += 1;
            // Open a socket to the UPSTREAM proxy and send our own CONNECT with auth.
            const upSocket = net.connect(upPort, host, () => {
                upSocket.write(
                    `CONNECT ${req.url} HTTP/1.1\r\n` +
                    `Host: ${req.url}\r\n` +
                    `Proxy-Authorization: ${auth}\r\n` +
                    `Proxy-Connection: keep-alive\r\n` +
                    `\r\n`
                );
            });

            let established = false;
            let buffer = Buffer.alloc(0);

            upSocket.on('data', (chunk) => {
                if (established) return; // after handshake, the pipe() handles data
                buffer = Buffer.concat([buffer, chunk]);
                const headerEnd = buffer.indexOf('\r\n\r\n');
                if (headerEnd === -1) return; // wait for full status line/headers

                const headerText = buffer.slice(0, headerEnd).toString('utf8');
                const statusLine = headerText.split('\r\n')[0] || '';
                const ok = / 200 /.test(statusLine);

                if (!ok) {
                    logger.warn(`[proxyRelay] upstream CONNECT failed: ${statusLine.trim()}`);
                    clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\n\r\n`);
                    clientSocket.end();
                    upSocket.end();
                    active -= 1;
                    return;
                }

                established = true;
                // Tell Chromium the tunnel is ready.
                clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');

                // Flush any extra bytes that arrived after the headers.
                const leftover = buffer.slice(headerEnd + 4);
                if (leftover.length) clientSocket.write(leftover);
                if (head && head.length) upSocket.write(head);

                // Now just pipe both ways.
                upSocket.pipe(clientSocket);
                clientSocket.pipe(upSocket);
            });

            const cleanup = () => { active -= 1; };
            upSocket.on('error', (e) => {
                logger.warn(`[proxyRelay] upstream socket error: ${e.message}`);
                clientSocket.end();
                cleanup();
            });
            clientSocket.on('error', () => { upSocket.end(); });
            clientSocket.on('close', () => { upSocket.end(); });
        });

        server.on('error', (e) => reject(e));

        // Listen on a random free port, localhost only.
        server.listen(0, '127.0.0.1', () => {
            const localPort = server.address().port;
            const localServer = `http://127.0.0.1:${localPort}`;
            logger.info(`[proxyRelay] started -> forwarding to ${host}:${upPort} with auth (local ${localServer})`);
            resolve({
                server: localServer,
                close: () =>
                    new Promise((res) => {
                        try {
                            server.close(() => res());
                        } catch {
                            res();
                        }
                    }),
            });
        });
    });
}

module.exports = { startRelay };
