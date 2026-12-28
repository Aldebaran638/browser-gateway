/**
 * Local forward proxy used by the gateway-owned Chromium to keep its CDP endpoint
 * (and the gateway's own API port / cloud metadata endpoints) unreachable from pages,
 * including from page scripts that guess the loopback port. Chromium is launched with
 * `--proxy-server=http://127.0.0.1:<port>` and `--proxy-bypass-list="<-loopback>"`, so
 * every request (loopback included) passes through here.
 *
 * Supports plain HTTP forwarding and HTTPS CONNECT tunnels. Chains to an upstream proxy
 * from HTTP_PROXY / HTTPS_PROXY when present (honouring NO_PROXY), which keeps sandboxed
 * or corporate networks working.
 */
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";

function parseHostPort(authority: string, defaultPort: number): { host: string; port: number } | undefined {
	const trimmed = authority.trim();
	if (trimmed.startsWith("[")) {
		const end = trimmed.indexOf("]");
		if (end < 0) return undefined;
		const host = trimmed.slice(1, end);
		const rest = trimmed.slice(end + 1);
		const port = rest.startsWith(":") ? Number(rest.slice(1)) : defaultPort;
		if (!Number.isFinite(port)) return undefined;
		return { host, port };
	}
	const idx = trimmed.lastIndexOf(":");
	if (idx < 0) return { host: trimmed, port: defaultPort };
	const host = trimmed.slice(0, idx);
	const port = Number(trimmed.slice(idx + 1));
	if (!host || !Number.isFinite(port)) return undefined;
	return { host, port };
}

interface Upstream {
	host: string;
	port: number;
}

export class GuardProxy {
	private server?: http.Server;
	private port = 0;
	private blockedPorts = new Set<number>();
	private readonly upstream?: Upstream;
	private readonly noProxy: string[];

	constructor(extraBlockedPorts: number[] = []) {
		for (const p of extraBlockedPorts) if (p > 0) this.blockedPorts.add(p);
		const raw = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy ?? process.env.ALL_PROXY ?? process.env.all_proxy;
		if (raw) {
			try {
				const u = new URL(raw);
				if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname) {
					this.upstream = { host: u.hostname, port: Number(u.port) || (u.protocol === "https:" ? 443 : 80) };
				}
			} catch { /* ignore malformed proxy env */ }
		}
		const no = process.env.NO_PROXY ?? process.env.no_proxy ?? "";
		this.noProxy = no.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
	}

	blockPort(port: number) {
		if (port > 0) this.blockedPorts.add(port);
	}

	async start(): Promise<number> {
		this.server = http.createServer((req, res) => this.handleRequest(req, res));
		this.server.on("connect", (req, socket, head) => this.handleConnect(req, socket, head));
		this.server.on("clientError", (_err, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
		await new Promise<void>((resolve, reject) => {
			this.server!.once("error", reject);
			this.server!.listen(0, "127.0.0.1", () => resolve());
		});
		const addr = this.server.address();
		this.port = typeof addr === "object" && addr ? addr.port : 0;
		return this.port;
	}

	get listenPort() {
		return this.port;
	}

	async close() {
		if (!this.server) return;
		await new Promise<void>((resolve) => this.server!.close(() => resolve()));
		this.server = undefined;
	}

	/** Block CDP / gateway ports, loopback metadata aliases, and cloud metadata hosts. */
	private isBlocked(host: string, port: number): boolean {
		if (this.blockedPorts.has(port)) return true;
		const h = host.toLowerCase().replace(/^\[|\]$/g, "");
		if (h === "metadata.google.internal" || h === "metadata.goog") return true;
		if (h === "169.254.169.254" || h === "fd00:ec2::254" || h === "100.100.100.200") return true;
		const loopback = h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "0.0.0.0";
		if (loopback && port === this.port) return true;
		return false;
	}

	private upstreamFor(host: string): Upstream | undefined {
		if (!this.upstream) return undefined;
		const h = host.toLowerCase();
		for (const rule of this.noProxy) {
			if (rule === "*") return undefined;
			const bare = rule.startsWith(".") ? rule.slice(1) : rule;
			const ruleHost = bare.split(":")[0];
			if (h === ruleHost || h.endsWith(`.${ruleHost}`)) return undefined;
		}
		return this.upstream;
	}

	private reject(res: http.ServerResponse, port: number) {
		res.writeHead(403, {
			"content-type": "text/plain; charset=utf-8",
			"access-control-allow-origin": "*",
		});
		res.end(`Blocked by browser gateway guard proxy (port ${port}).`);
	}

	private handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
		let target: URL;
		try {
			target = new URL(req.url ?? "");
		} catch {
			res.writeHead(400, { "content-type": "text/plain" });
			res.end("Bad proxy request");
			return;
		}
		if (target.protocol !== "http:") {
			res.writeHead(400, { "content-type": "text/plain" });
			res.end("Unsupported protocol");
			return;
		}
		const port = Number(target.port) || 80;
		const host = target.hostname;
		if (this.isBlocked(host, port)) return this.reject(res, port);

		const headers = { ...req.headers };
		delete headers["proxy-connection"];
		const upstream = this.upstreamFor(host);
		const options: http.RequestOptions = upstream
			? { host: upstream.host, port: upstream.port, method: req.method, path: target.toString(), headers: { ...headers, host: target.host } }
			: { host: host.replace(/^\[|\]$/g, ""), port, method: req.method, path: `${target.pathname}${target.search}`, headers: { ...headers, host: target.host } };
		const upstreamReq = http.request(options, (upstreamRes) => {
			res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
			upstreamRes.pipe(res);
		});
		upstreamReq.on("error", (err) => {
			if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
			res.end(`Proxy error: ${err.message}`);
		});
		req.on("aborted", () => upstreamReq.destroy());
		req.pipe(upstreamReq);
	}

	private handleConnect(req: http.IncomingMessage, clientSocket: Duplex, head: Buffer) {
		const parsed = parseHostPort(req.url ?? "", 443);
		if (!parsed) {
			clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
			return;
		}
		if (this.isBlocked(parsed.host, parsed.port)) {
			clientSocket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nBlocked by browser gateway guard proxy.`);
			return;
		}
		const upstream = this.upstreamFor(parsed.host);
		const targetHost = parsed.host.replace(/^\[|\]$/g, "");
		if (upstream) {
			const upstreamSocket = net.connect(upstream.port, upstream.host, () => {
				upstreamSocket.write(`CONNECT ${parsed.host}:${parsed.port} HTTP/1.1\r\nHost: ${parsed.host}:${parsed.port}\r\n\r\n`);
			});
			let established = false;
			let buffer = Buffer.alloc(0);
			const onUpstreamData = (chunk: Buffer) => {
				if (established) return;
				buffer = Buffer.concat([buffer, chunk]);
				const idx = buffer.indexOf("\r\n\r\n");
				if (idx < 0) return;
				const statusLine = buffer.subarray(0, buffer.indexOf("\r\n")).toString();
				const ok = /^HTTP\/1\.[01] 200/.test(statusLine);
				upstreamSocket.off("data", onUpstreamData);
				if (!ok) {
					clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\n\r\nUpstream proxy refused tunnel`);
					upstreamSocket.destroy();
					return;
				}
				established = true;
				clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				const rest = buffer.subarray(idx + 4);
				if (rest.length) clientSocket.write(rest);
				if (head.length) upstreamSocket.write(head);
				upstreamSocket.pipe(clientSocket);
				clientSocket.pipe(upstreamSocket);
			};
			upstreamSocket.on("data", onUpstreamData);
			upstreamSocket.on("error", () => { try { clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); } catch { /* ignore */ } });
			clientSocket.on("error", () => upstreamSocket.destroy());
			clientSocket.on("close", () => upstreamSocket.destroy());
			return;
		}
		const serverSocket = net.connect(parsed.port, targetHost, () => {
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) serverSocket.write(head);
			serverSocket.pipe(clientSocket);
			clientSocket.pipe(serverSocket);
		});
		serverSocket.on("error", () => {
			try { clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); } catch { /* ignore */ }
		});
		clientSocket.on("error", () => serverSocket.destroy());
		clientSocket.on("close", () => serverSocket.destroy());
	}
}
