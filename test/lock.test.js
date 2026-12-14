import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireArchiveLock, LOCK_FILENAME, tryAcquireArchiveLock } from "../lib/lock.js";

function makeRoot(t) {
	const parent = path.resolve(os.tmpdir());
	const root = fs.mkdtempSync(path.join(parent, "slumber-lock-test-"));
	t.after(() => {
		assert.equal(path.dirname(path.resolve(root)), parent);
		assert.equal(path.basename(root).startsWith("slumber-lock-test-"), true);
		fs.rmSync(root, { recursive: true, force: true });
	});
	return root;
}

test("archive lock is exclusive and release allows reacquisition", (t) => {
	const root = makeRoot(t);
	const first = tryAcquireArchiveLock(root);
	assert.ok(first);
	assert.equal(tryAcquireArchiveLock(root), null);
	first.release();
	first.release();
	const second = tryAcquireArchiveLock(root);
	assert.ok(second);
	second.release();
	assert.equal(fs.existsSync(path.join(root, LOCK_FILENAME)), false);
});

test("a dead local process lock is reclaimed safely", (t) => {
	const root = makeRoot(t);
	fs.writeFileSync(path.join(root, LOCK_FILENAME), JSON.stringify({
		pid: 2147483646, host: os.hostname(), token: "stale", createdAt: new Date(0).toISOString(),
	}));
	const lock = tryAcquireArchiveLock(root);
	assert.ok(lock);
	const info = JSON.parse(fs.readFileSync(path.join(root, LOCK_FILENAME), "utf8"));
	assert.equal(info.pid, process.pid);
	assert.notEqual(info.token, "stale");
	lock.release();
});

test("foreign or malformed locks are never stolen", async (t) => {
	const root = makeRoot(t);
	const file = path.join(root, LOCK_FILENAME);
	fs.writeFileSync(file, JSON.stringify({
		pid: process.pid, host: "another-host.invalid", token: "other", createdAt: new Date(0).toISOString(),
	}));
	assert.equal(tryAcquireArchiveLock(root), null);
	assert.equal(await acquireArchiveLock(root, { waitMs: 40, pollMs: 10 }), null);
	fs.writeFileSync(file, "{not json");
	assert.equal(tryAcquireArchiveLock(root), null);
});

test("waiter acquires after a live holder releases", async (t) => {
	const root = makeRoot(t);
	const first = tryAcquireArchiveLock(root);
	assert.ok(first);
	const waiting = acquireArchiveLock(root, { waitMs: 1000, pollMs: 20 });
	setTimeout(() => first.release(), 30);
	const second = await waiting;
	assert.ok(second);
	second.release();
});
