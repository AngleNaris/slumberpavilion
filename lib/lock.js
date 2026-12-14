// 跨进程归档清单锁。
//
// 同一归档根目录可能同时被多个 DSH 进程扫描或执行工具调用。清单与文件搬移
// 必须在同一把锁内完成，否则两个进程会互相覆盖 manifest，甚至在还原途中把
// 刚放回 .dsh 的会话再次搬走。锁文件采用 O_EXCL 原子创建；本机进程死亡后
// 的残留锁用 PID 存活检查回收，跨主机共享目录上的锁不会猜测过期时间。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const LOCK_FILENAME = ".slumberpavilion.lock";

function token() {
	return randomBytes(12).toString("hex");
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function processAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

function readLock(file) {
	try {
		const info = JSON.parse(fs.readFileSync(file, "utf8"));
		return info && typeof info === "object" && !Array.isArray(info) ? info : null;
	} catch {
		return null;
	}
}

function reclaimDeadLocalLock(file) {
	const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
	if (text === null) return true;
	let info;
	try { info = JSON.parse(text); } catch { return false; }
	if (!info || info.host !== os.hostname() || processAlive(info.pid)) return false;
	try {
		// 内容在读取后变化时不能删：那可能是另一个进程刚接手的新锁。
		if (fs.readFileSync(file, "utf8") !== text) return false;
		fs.unlinkSync(file);
		return true;
	} catch {
		return false;
	}
}

function tryCreateLock(file) {
	let fd;
	try {
		fd = fs.openSync(file, "wx", 0o600);
	} catch (error) {
		if (error?.code === "EEXIST") return null;
		throw error;
	}
	const id = token();
	try {
		const body = JSON.stringify({
			pid: process.pid,
			host: os.hostname(),
			token: id,
			createdAt: new Date().toISOString(),
		});
		fs.writeFileSync(fd, body, "utf8");
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	return id;
}

function lockHandle(root, file, id) {
	let released = false;
	return {
		root,
		path: file,
		token: id,
		get released() { return released; },
		release() {
			if (released) return;
			released = true;
			try {
				const info = readLock(file);
				if (info?.token !== id) return;
				fs.unlinkSync(file);
			} catch {}
		},
	};
}

/**
 * 尝试立即取得归档根目录锁；被其他进程占用时返回 null。
 * @param {string} root 归档根目录
 */
export function tryAcquireArchiveLock(root) {
	const dir = path.resolve(root);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, LOCK_FILENAME);
	for (let attempt = 0; attempt < 3; attempt++) {
		const id = tryCreateLock(file);
		if (id) return lockHandle(dir, file, id);
		if (!reclaimDeadLocalLock(file)) return null;
	}
	return null;
}

/**
 * 等待取得归档根目录锁；超时返回 null。不自动回收其他主机或仍存活进程的锁。
 * @param {string} root 归档根目录
 * @param {{waitMs?: number, pollMs?: number}} options 等待配置
 */
export async function acquireArchiveLock(root, options = {}) {
	const waitMs = Math.max(0, Number(options.waitMs) || 0);
	const pollMs = Math.max(10, Math.min(500, Number(options.pollMs) || 50));
	const deadline = Date.now() + waitMs;
	for (;;) {
		const lock = tryAcquireArchiveLock(root);
		if (lock || Date.now() >= deadline) return lock;
		await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
	}
}
