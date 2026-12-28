/** Lightweight host/process resource sampling from /proc (no extra dependencies). */
import { readFileSync } from "node:fs";
import os from "node:os";

function readProcRssKb(pid: number | null | undefined): number {
	if (!pid) return 0;
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
		return m ? Number(m[1]) : 0;
	} catch {
		return 0;
	}
}

function readMemInfo(): { totalKb: number; availableKb: number } {
	try {
		const mem = readFileSync("/proc/meminfo", "utf8");
		const total = /^MemTotal:\s+(\d+)\s+kB/m.exec(mem);
		const avail = /^MemAvailable:\s+(\d+)\s+kB/m.exec(mem);
		return { totalKb: Number(total?.[1] ?? 0), availableKb: Number(avail?.[1] ?? 0) };
	} catch {
		return { totalKb: 0, availableKb: 0 };
	}
}

export interface ResourceSnapshot {
	sampledAt: number;
	host: {
		cpus: number;
		loadAvg: [number, number, number];
		memoryTotalBytes: number;
		memoryAvailableBytes: number;
	};
	gateway: {
		pid: number;
		rssBytes: number;
		heapUsedBytes: number;
		uptimeSeconds: number;
	};
	browser: {
		pid: number | null;
		rssBytes: number;
	};
}

export function sampleResources(browserPid?: number | null): ResourceSnapshot {
	const mem = readMemInfo();
	const usage = process.memoryUsage();
	return {
		sampledAt: Date.now(),
		host: {
			cpus: os.cpus().length,
			loadAvg: [os.loadavg()[0] ?? 0, os.loadavg()[1] ?? 0, os.loadavg()[2] ?? 0] as [number, number, number],
			memoryTotalBytes: mem.totalKb * 1024,
			memoryAvailableBytes: mem.availableKb * 1024,
		},
		gateway: {
			pid: process.pid,
			rssBytes: usage.rss,
			heapUsedBytes: usage.heapUsed,
			uptimeSeconds: Math.round(process.uptime()),
		},
		browser: {
			pid: browserPid ?? null,
			rssBytes: readProcRssKb(browserPid) * 1024,
		},
	};
}
