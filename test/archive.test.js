import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import test from "node:test";
import { apply } from "../lib/index.js";
import { decompressMultiFrame, decompressSessionDir, findArchivedSession } from "../lib/reader.js";
import { tryAcquireArchiveLock } from "../lib/lock.js";

const archivedId = "session-11111111-1111-4111-8111-111111111111";
const liveId = "22222222-2222-4222-8222-222222222222";
const settle = async () => { for (let i = 0; i < 64; i++) await Promise.resolve(); };

function fixture(t, config = {}, services = {}) {
	const temporaryParent = path.resolve(os.tmpdir());
	const root = fs.mkdtempSync(path.join(temporaryParent, "slumberpavilion-test-"));
	const home = path.join(root, ".dsh");
	const archive = path.join(root, "DSH-Archive");
	const workspace = path.join(home, "storages", "workspace.json");
	const previousHome = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	t.mock.method(os, "homedir", () => root);
	t.mock.method(os, "tmpdir", () => root);
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const write = (file, text) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	};
	const logs = (id) => path.join(home, "sessions", "fixture", id);
	const projection = (id) => path.join(home, "storages", "session_projcache", "sessions", id + ".json");
	for (const id of [archivedId, liveId]) {
		write(path.join(logs(id), "session.v4.jsonl"), JSON.stringify({ fixture: id }) + "\n");
		write(projection(id), JSON.stringify({ fixture: id }));
	}
	write(workspace, JSON.stringify({ fixture: { archivedSessionIds: [archivedId] } }));
	const tools = new Map();
	const disposers = [];
	const warnings = [];
	const unarchived = [];
	const attached = [];
	const archivedIds = [archivedId];
	const liveSessionIds = new Set();
	const writeLeases = new Set();
	const projectionWrites = [];
	const projectionRecords = new Map();
	const workspacePath = path.join(root, "workspace");
	fs.mkdirSync(workspacePath, { recursive: true });
	const workspaceEntity = {
		path: workspacePath,
		sessionIds: [archivedId],
		async attachSession(id) {
			attached.push(id);
			if (!this.sessionIds.includes(id)) this.sessionIds.push(id);
		},
	};
	t.after(() => {
		for (const dispose of disposers.reverse()) dispose?.();
		if (previousHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previousHome;
		// Only remove the directory just created by mkdtemp, never a user session path.
		assert.equal(path.dirname(path.resolve(root)), temporaryParent);
		assert.equal(path.basename(root).startsWith("slumberpavilion-test-"), true);
		fs.rmSync(root, { recursive: true, force: true });
	});
	const registry = {
		async unarchiveSession(id) {
			const at = archivedIds.indexOf(id);
			if (at >= 0) archivedIds.splice(at, 1);
			unarchived.push(id);
		},
		get archivedSessionIds() { return archivedIds; },
		list() { return [workspaceEntity]; },
	};
	const findSessionDir = (id) => {
		try {
			for (const workspaceDir of fs.readdirSync(path.join(home, "sessions"), { withFileTypes: true })) {
				if (!workspaceDir.isDirectory()) continue;
				const dir = path.join(home, "sessions", workspaceDir.name, id);
				if (fs.existsSync(dir)) return dir;
			}
		} catch {}
		return null;
	};
	const sessionPersistence = {
		async stat(id) {
			const dir = findSessionDir(id);
			if (!dir) return undefined;
			return { header: { id }, location: { kind: "jsonl", path: path.join(dir, "session.v4.jsonl") } };
		},
		async open(id) {
			const dir = findSessionDir(id);
			if (!dir) throw Object.assign(new Error("session not found"), { name: "SessionPersistenceNotFoundError" });
			if (liveSessionIds.has(id) || writeLeases.has(id)) {
				throw Object.assign(new Error("session already owned"), { name: "SessionAlreadyOwnedError" });
			}
			writeLeases.add(id);
			return { id, async close() { writeLeases.delete(id); } };
		},
	};
	const sessions = {
		get(id) { return liveSessionIds.has(id) ? { id } : undefined; },
	};
	const storageDomain = {
		get(name) {
			if (name !== "session_projcache") return undefined;
			return {
				table(tableName) {
					if (tableName !== "sessions") return undefined;
					return {
						get(id) { return projectionRecords.get(id) ?? {}; },
						async update(id, fn) {
							projectionWrites.push(id);
							const next = fn(projectionRecords.get(id) ?? {});
							projectionRecords.set(id, next);
							return next;
						},
					};
				},
			};
		},
	};
	const host = {
		effect(fn) { disposers.push(fn()); },
		logger: { info() {}, warn(value) { warnings.push(value); } },
		tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
		workspaceRegistry: registry,
	};
	if (!services.withoutSessionPersistence) host.sessionPersistence = sessionPersistence;
	if (!services.withoutStorageDomain) host.storageDomain = storageDomain;
	if (!services.withoutSessions) host.sessions = sessions;
	apply(host, config);
	return {
		home, archive, logs, projection, tools, warnings, unarchived, attached, archivedIds, registry,
		workspace: workspaceEntity, liveSessionIds, writeLeases, projectionWrites, sessionPersistence, storageDomain,
		manifest: () => JSON.parse(fs.readFileSync(path.join(archive, "manifest.json"), "utf8")),
	};
}

for (const [moveLogs, moveProjections] of [[false, true], [true, false], [true, true], [false, false]]) {
	test(`internal movement flags are independent: logs=${moveLogs}, projections=${moveProjections}`, async (t) => {
		const f = fixture(t, { moveLogs, moveProjections });
		t.mock.timers.tick(15000);
		await settle();
		assert.equal(fs.existsSync(f.logs(archivedId)), !moveLogs);
		assert.equal(fs.existsSync(f.projection(archivedId)), !moveProjections);
		assert.equal(fs.existsSync(path.join(f.archive, "sessions", "fixture", archivedId)), moveLogs);
		assert.equal(fs.existsSync(path.join(f.archive, "projcache", archivedId + ".json")), moveProjections);
		assert.equal(fs.existsSync(f.logs(liveId)), true);
		assert.equal(fs.existsSync(f.projection(liveId)), true);
		if (moveLogs || moveProjections) {
			assert.equal(f.manifest().sessions.length, Number(moveLogs));
			assert.equal(f.manifest().projcache.length, Number(moveProjections));
			// A second poll must not duplicate manifest entries or warn.
			t.mock.timers.tick(20000);
			await settle();
			assert.equal(f.manifest().sessions.length, Number(moveLogs));
			assert.equal(f.manifest().projcache.length, Number(moveProjections));
		}
		assert.deepEqual(f.warnings, []);
	});
}

test("defaults wait 15 seconds, move only archived sessions and register five tools", async (t) => {
	const f = fixture(t);
	assert.equal(f.tools.size, 5);
	t.mock.timers.tick(14999);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	t.mock.timers.tick(1);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(fs.existsSync(f.projection(archivedId)), false);
	assert.equal(fs.existsSync(f.logs(liveId)), true);
	assert.equal(fs.existsSync(f.projection(liveId)), true);
	assert.equal(f.manifest().sessions[0].from, f.logs(archivedId));
	assert.equal(f.manifest().projcache[0].from, f.projection(archivedId));
});

test("restore dryRun preserves fixtures; restore returns files and clears the manifest", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const restore = f.tools.get("archive_restore");
	await restore.execute({ session: archivedId, dryRun: true });
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(f.manifest().sessions.length, 1);
	assert.deepEqual(f.unarchived, []);
	await restore.execute({ session: archivedId });
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	assert.deepEqual(f.unarchived, [archivedId]);
	assert.equal(f.manifest().sessions.length, 0);
	assert.equal(f.manifest().projcache.length, 0);
});

test("delete dryRun is read-only; one subsequent call deletes archived fixtures without a second confirmation", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const remove = f.tools.get("archive_delete");
	const archivedLogs = path.join(f.archive, "sessions", "fixture", archivedId);
	const archivedProjection = path.join(f.archive, "projcache", archivedId + ".json");
	await remove.execute({ session: archivedId, dryRun: true });
	assert.equal(fs.existsSync(archivedLogs), true);
	assert.equal(fs.existsSync(archivedProjection), true);
	assert.equal(f.manifest().sessions.length, 1);
	await remove.execute({ session: archivedId });
	assert.equal(fs.existsSync(archivedLogs), false);
	assert.equal(fs.existsSync(archivedProjection), false);
	assert.equal(f.manifest().sessions.length, 0);
	assert.equal(f.manifest().projcache.length, 0);
	assert.equal(fs.existsSync(f.logs(liveId)), true);
});

test("archive_read reads an uncompressed .jsonl archive instead of requiring .zstd", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const output = await f.tools.get("archive_read").execute({ session: archivedId });
	assert.equal(output.includes(archivedId), true);
});

test("the self-archive guard matches one conversation across the session- spelling", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const output = await f.tools
		.get("archive_session")
		.execute({ session: liveId }, { agent: { id: "session-" + liveId } });
	assert.equal(output.startsWith("拒绝："), true);
	assert.equal(fs.existsSync(f.logs(liveId)), true);
});

test("archiving records the owning workspace so restore can re-attach a dropped session", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(f.manifest().sessions[0].wsPath, f.workspace.path);
	assert.equal(f.manifest().sessions[0].sessionId, archivedId);
	// 宿主只要写过一次工作区，就会剔掉日志已不在盘上的会话。
	f.workspace.sessionIds = [];
	const output = await f.tools.get("archive_restore").execute({ session: archivedId });
	assert.deepEqual(f.attached, [archivedId]);
	assert.equal(output.includes("已挂回工作区：" + f.workspace.path), true);
	// 归档标记按宿主的 ID 写法撤销，撤销后归档集合里不再有它。
	assert.equal(f.archivedIds.length, 0);
});

test("restore reindexes a raw workspace member hidden by the restarted host header index", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	// The archive mark may already have been cleared without rewriting the workspace record.
	f.archivedIds.length = 0;
	let recorded = [archivedId];
	const indexed = new Set();
	const attempts = [];
	Object.defineProperty(f.workspace, "sessionIds", {
		configurable: true,
		get() { return recorded.filter((id) => indexed.has(id)); },
	});
	t.mock.method(f.workspace, "attachSession", async (id) => {
		attempts.push(id);
		// DSH 0.2.2-rc.1 skips the header read for a raw record member, then
		// mutate() removes IDs absent from the canonical-cwd header index.
		if (!recorded.includes(id)) {
			if (!fs.existsSync(f.logs(id))) throw new Error("session header missing");
			indexed.add(id);
			recorded.push(id);
		}
		recorded = recorded.filter((value) => indexed.has(value));
	});
	const output = await f.tools.get("archive_restore").execute({ session: archivedId });
	assert.deepEqual(f.workspace.sessionIds, [archivedId]);
	assert.deepEqual(attempts, [archivedId, archivedId]);
	assert.equal(output.includes("已挂回工作区：" + f.workspace.path), true);
});

test("restore does not report workspace success when attach resolves without visible membership", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	f.workspace.sessionIds = [];
	t.mock.method(f.workspace, "attachSession", async () => {});
	const output = await f.tools.get("archive_restore").execute({ session: archivedId });
	assert.equal(output.includes("已挂回工作区："), false);
	assert.equal(output.includes("⚠"), true);
	assert.equal(output.includes("宿主未确认会话归属"), true);
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.equal(Boolean(f.manifest().sessions[0].restorePending), true);
});

test("ambiguous fragments and duplicate exact IDs never select an archive", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const second = "session-11111111-2222-4222-8222-222222222222";
	const secondDir = path.join(f.archive, "sessions", "fixture", second);
	fs.mkdirSync(secondDir, { recursive: true });
	const manifest = f.manifest();
	manifest.sessions.push({ id: second, ws: "fixture", to: secondDir, bytes: 1 });
	fs.writeFileSync(path.join(f.archive, "manifest.json"), JSON.stringify(manifest));
	for (const name of ["archive_read", "archive_restore", "archive_delete"]) {
		const output = await f.tools.get(name).execute({ session: "11111111" });
		assert.match(output, /不唯一/);
	}
	assert.equal(fs.existsSync(secondDir), true);
	assert.equal(findArchivedSession(f.archive, archivedId).id, archivedId);
	const batch = path.join(f.archive, "duplicate-batch");
	fs.mkdirSync(batch, { recursive: true });
	fs.writeFileSync(path.join(batch, "manifest.json"), JSON.stringify({ sessions: [{ id: archivedId, to: secondDir }] }));
	assert.throws(() => findArchivedSession(f.archive, archivedId), /不唯一/);
	assert.match(await f.tools.get("archive_delete").execute({ session: archivedId }), /不唯一/);
});

test("reader selects the highest numeric canonical generation and refuses mixed encodings", async (t) => {
	const f = fixture(t);
	const dir = f.logs(archivedId);
	fs.writeFileSync(path.join(dir, "session.jsonl"), "old\n");
	fs.writeFileSync(path.join(dir, "session.v2.jsonl"), "two\n");
	fs.writeFileSync(path.join(dir, "session.v10.jsonl"), "ten\n");
	fs.writeFileSync(path.join(dir, "session.v99.jsonl.tmp"), "temporary\n");
	fs.writeFileSync(path.join(dir, "session.v01.jsonl"), "invalid\n");
	assert.equal(decompressSessionDir(dir).text, "ten\n");
	assert.equal(decompressSessionDir(dir).filename, "session.v10.jsonl");
	fs.writeFileSync(path.join(dir, "session.v5.jsonl.zstd"), "not decoded");
	assert.throws(() => decompressSessionDir(dir), /混有压缩和明文/);
});

test("sweep does not equate a bare ID with a distinct session-prefixed ID", async (t) => {
	const f = fixture(t);
	const bare = archivedId.replace(/^session-/, "");
	fs.mkdirSync(f.logs(bare), { recursive: true });
	fs.writeFileSync(path.join(f.logs(bare), "session.v4.jsonl"), "other\n");
	fs.writeFileSync(f.projection(bare), "other projection");
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(fs.existsSync(f.logs(bare)), true);
	assert.equal(fs.existsSync(f.projection(bare)), true);
});

test("restoring one exact ID never unarchives or removes the other spelling", async (t) => {
	const f = fixture(t);
	const bare = archivedId.replace(/^session-/, "");
	fs.mkdirSync(f.logs(bare), { recursive: true });
	fs.writeFileSync(path.join(f.logs(bare), "session.v4.jsonl"), "other\n");
	fs.writeFileSync(f.projection(bare), "other projection");
	f.workspace.sessionIds.push(bare);
	f.archivedIds.push(bare);
	fs.writeFileSync(path.join(f.home, "storages", "workspace.json"), JSON.stringify({ archivedSessionIds: [archivedId, bare] }));
	t.mock.timers.tick(15000);
	await settle();
	const output = await f.tools.get("archive_restore").execute({ session: archivedId });
	assert.match(output, /已还原/);
	assert.deepEqual(f.unarchived, [archivedId]);
	assert.deepEqual(f.archivedIds, [bare]);
	assert.deepEqual(f.manifest().sessions.map((item) => item.id), [bare]);
	assert.deepEqual(f.manifest().projcache.map((item) => item.file), [bare + ".json"]);
});

test("projection move failure retains an intent and retries without losing either file", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const link = t.mock.method(fs, "linkSync", () => { throw new Error("fixture EACCES"); });
	const failed = await f.tools.get("archive_restore").execute({ session: archivedId });
	assert.match(failed, /还原未完成/);
	assert.equal(Boolean(f.manifest().sessions[0].restorePending), true);
	assert.equal(f.manifest().projcache.length, 1);
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.equal(fs.existsSync(path.join(f.archive, "projcache", archivedId + ".json")), true);
	assert.deepEqual(f.archivedIds, [archivedId]);
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.match(await f.tools.get("archive_delete").execute({ session: archivedId }), /未完成的还原/);
	link.mock.restore();
	const retried = await f.tools.get("archive_restore").execute({ session: archivedId });
	assert.match(retried, /已还原/);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	assert.equal(f.manifest().sessions.length, 0);
	assert.equal(f.manifest().projcache.length, 0);
});

test("a modified partial restore is never mistaken for the original", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const link = t.mock.method(fs, "linkSync", () => { throw new Error("fixture EACCES"); });
	await f.tools.get("archive_restore").execute({ session: archivedId });
	link.mock.restore();
	fs.appendFileSync(path.join(f.logs(archivedId), "session.v4.jsonl"), "changed\n");
	const output = await f.tools.get("archive_restore").execute({ session: archivedId });
	assert.match(output, /内容已变化/);
	assert.equal(Boolean(f.manifest().sessions[0].restorePending), true);
	assert.deepEqual(f.archivedIds, [archivedId]);
});

test("a corrupted manifest is not silently replaced during a sweep", async (t) => {
	const f = fixture(t);
	fs.mkdirSync(f.archive, { recursive: true });
	const file = path.join(f.archive, "manifest.json");
	fs.writeFileSync(file, "{broken");
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.readFileSync(file, "utf8"), "{broken");
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.equal(f.warnings.length > 0, true);
});

test("complete IDs never fall back to a different prefixed identity", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const bare = archivedId.replace(/^session-/, "");
	assert.equal(findArchivedSession(f.archive, bare), null);
	for (const name of ["archive_read", "archive_restore", "archive_delete", "archive_session"]) {
		const output = await f.tools.get(name).execute({ session: bare });
		assert.match(output, /找不到|没有这个会话/);
	}
	assert.equal(fs.existsSync(path.join(f.archive, "sessions", "fixture", archivedId)), true);
	assert.deepEqual(f.archivedIds, [archivedId]);
});

test("mismatched legacy manifest identities fail closed", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const man = f.manifest();
	man.sessions[0].sessionId = archivedId.replace(/^session-/, "");
	fs.writeFileSync(path.join(f.archive, "manifest.json"), JSON.stringify(man));
	for (const name of ["archive_restore", "archive_delete"]) {
		assert.match(await f.tools.get(name).execute({ session: archivedId }), /ID 与宿主 ID 不一致/);
	}
	assert.deepEqual(f.unarchived, []);
	assert.equal(fs.existsSync(path.join(f.archive, "sessions", "fixture", archivedId)), true);
});

test("intent write failure never moves logs without an index", async (t) => {
	const f = fixture(t);
	const original = fs.renameSync;
	const mock = t.mock.method(fs, "renameSync", (from, to) => {
		if (path.basename(to) === "manifest.json") throw new Error("fixture manifest failure");
		return original(from, to);
	});
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	mock.mock.restore();
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(f.manifest().sessions.length, 1);
});

test("an interrupted log move leaves an intent and resumes safely", async (t) => {
	const f = fixture(t);
	const original = fs.renameSync;
	const mock = t.mock.method(fs, "renameSync", (from, to) => {
		if (from === f.logs(archivedId)) throw new Error("fixture log move failure");
		return original(from, to);
	});
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.equal(Boolean(f.manifest().sessions[0].movePending), true);
	mock.mock.restore();
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(Boolean(f.manifest().sessions[0].movePending), false);
});

test("a failed projection unlink is resumed only for the same hard link", async (t) => {
	const f = fixture(t);
	const original = fs.unlinkSync;
	const mock = t.mock.method(fs, "unlinkSync", (file) => {
		if (file === f.projection(archivedId)) throw new Error("fixture unlink failure");
		return original(file);
	});
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(Boolean(f.manifest().projcache[0].movePending), true);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	assert.equal(fs.existsSync(path.join(f.archive, "projcache", archivedId + ".json")), true);
	mock.mock.restore();
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(f.projection(archivedId)), false);
	assert.equal(Boolean(f.manifest().projcache[0].movePending), false);
});

test("a restore holds the manifest lock across async host calls", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const original = f.registry.unarchiveSession.bind(f.registry);
	t.mock.method(f.registry, "unarchiveSession", async (id) => {
		await gate;
		await original(id);
		fs.writeFileSync(path.join(f.home, "storages", "workspace.json"), JSON.stringify({ archivedSessionIds: f.archivedIds }));
	});
	const pending = f.tools.get("archive_restore").execute({ session: archivedId });
	f.archivedIds.push(liveId);
	fs.writeFileSync(path.join(f.home, "storages", "workspace.json"), JSON.stringify({ archivedSessionIds: [archivedId, liveId] }));
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(f.logs(liveId)), true);
	release();
	assert.match(await pending, /已还原/);
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(f.logs(liveId)), false);
	assert.deepEqual(f.manifest().sessions.map((item) => item.id), [liveId]);
});

test("projection delete failure preserves the session and manifest for retry", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const projection = path.join(f.archive, "projcache", archivedId + ".json");
	const original = fs.rmSync;
	const mock = t.mock.method(fs, "rmSync", (target, options) => {
		if (target === projection) throw new Error("fixture projection failure");
		return original(target, options);
	});
	const output = await f.tools.get("archive_delete").execute({ session: archivedId });
	assert.match(output, /投影删除未完成/);
	assert.equal(fs.existsSync(projection), true);
	assert.equal(fs.existsSync(path.join(f.archive, "sessions", "fixture", archivedId)), true);
	assert.equal(f.manifest().projcache.length, 1);
	mock.mock.restore();
	assert.match(await f.tools.get("archive_delete").execute({ session: archivedId }), /已永久删除/);
});

test("restore refuses projections indexed in a different batch", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const man = f.manifest(), entry = man.projcache.pop();
	fs.writeFileSync(path.join(f.archive, "manifest.json"), JSON.stringify(man));
	const batch = path.join(f.archive, "other-batch");
	fs.mkdirSync(batch, { recursive: true });
	fs.writeFileSync(path.join(batch, "manifest.json"), JSON.stringify({ sessions: [], projcache: [entry] }));
	assert.match(await f.tools.get("archive_restore").execute({ session: archivedId }), /不同清单/);
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(fs.existsSync(entry.to), true);
});

test("compressed canonical generations decode once and corruption is reported", async (t) => {
	const f = fixture(t);
	const dir = path.join(f.archive, "compressed-fixture");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "session.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from("old\n")));
	fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), Buffer.concat([
		zlib.zstdCompressSync(Buffer.from("new-1\n")), zlib.zstdCompressSync(Buffer.from("new-2\n")),
	]));
	const result = decompressSessionDir(dir);
	assert.equal(result.filename, "session.v4.jsonl.zstd");
	assert.equal(result.text, "new-1\nnew-2\n");
	assert.equal(result.frames, 2);
	assert.equal(result.failed, 0);
	assert.equal(decompressMultiFrame(Buffer.from("corrupt")).failed > 0, true);
	assert.equal(decompressMultiFrame(Buffer.from([0x28, 0xb5])).failed > 0, true);
});

test("an interrupted intent commit can resume from the archived target", async (t) => {
	const f = fixture(t);
	const original = fs.renameSync;
	let commits = 0;
	const mock = t.mock.method(fs, "renameSync", (from, to) => {
		if (path.basename(to) === "manifest.json" && ++commits === 2) throw new Error("fixture commit failure");
		return original(from, to);
	});
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(Boolean(f.manifest().sessions[0].movePending), true);
	mock.mock.restore();
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(Boolean(f.manifest().sessions[0].movePending), false);
	assert.equal(fs.existsSync(path.join(f.archive, "sessions", "fixture", archivedId)), true);
});

test("encoded directory names are not mistaken for literal session IDs", async (t) => {
	const f = fixture(t);
	const encodedOther = path.join(f.home, "sessions", "fixture", "a~002Fb");
	const encodedSelected = path.join(f.home, "sessions", "fixture", "a~007E002Fb");
	fs.mkdirSync(encodedOther, { recursive: true });
	fs.mkdirSync(encodedSelected, { recursive: true });
	fs.writeFileSync(path.join(encodedOther, "session.v4.jsonl"), "other\n");
	fs.writeFileSync(path.join(encodedSelected, "session.v4.jsonl"), "selected\n");
	f.archivedIds.splice(0, f.archivedIds.length, "a~002Fb");
	fs.writeFileSync(path.join(f.home, "storages", "workspace.json"), JSON.stringify({ archivedSessionIds: ["a~002Fb"] }));
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(encodedOther), true);
	assert.equal(fs.existsSync(encodedSelected), true);
});

test("restore rejects archive paths escaping through a junction", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const external = path.join(f.home, "outside-fixture"), link = path.join(f.archive, "junction-fixture");
	fs.mkdirSync(external, { recursive: true });
	try { fs.symlinkSync(external, link, "junction"); }
	catch (error) { t.skip("junction unavailable: " + error.message); return; }
	const target = path.join(link, archivedId);
	fs.mkdirSync(target, { recursive: true });
	fs.writeFileSync(path.join(target, "session.v4.jsonl"), "outside\n");
	const man = f.manifest();
	man.sessions[0].to = target;
	fs.writeFileSync(path.join(f.archive, "manifest.json"), JSON.stringify(man));
	assert.match(await f.tools.get("archive_restore").execute({ session: archivedId }), /不在允许的目录/);
	assert.match(await f.tools.get("archive_delete").execute({ session: archivedId }), /不在归档根目录/);
	assert.equal(fs.existsSync(path.join(external, archivedId, "session.v4.jsonl")), true);
});

test("projection retries after logs were moved and initial projection inspection failed", async (t) => {
	const f = fixture(t);
	const original = fs.statSync;
	const mock = t.mock.method(fs, "statSync", (target, ...args) => {
		if (target === f.projection(archivedId)) throw new Error("fixture projection unavailable");
		return original(target, ...args);
	});
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	assert.equal(f.manifest().projcache.length, 0);
	mock.mock.restore();
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(f.projection(archivedId)), false);
	assert.equal(f.manifest().projcache.length, 1);
});

test("unarchiving an interrupted move rolls back both logs and projection", async (t) => {
	const f = fixture(t);
	const original = fs.renameSync;
	let commits = 0;
	const mock = t.mock.method(fs, "renameSync", (from, to) => {
		if (path.basename(to) === "manifest.json" && ++commits === 2) throw new Error("fixture commit failure");
		return original(from, to);
	});
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(Boolean(f.manifest().sessions[0].movePending), true);
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	mock.mock.restore();
	f.archivedIds.splice(0);
	fs.writeFileSync(path.join(f.home, "storages", "workspace.json"), JSON.stringify({ archivedSessionIds: [] }));
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	assert.equal(f.manifest().sessions.length, 0);
	assert.equal(f.manifest().projcache.length, 0);
});

test("a busy first sweep is retried by the interval", async (t) => {
	const f = fixture(t);
	const archivedLogs = path.join(f.archive, "sessions", "fixture", archivedId);
	const archivedProjection = path.join(f.archive, "projcache", archivedId + ".json");
	fs.mkdirSync(path.dirname(archivedLogs), { recursive: true });
	fs.mkdirSync(path.dirname(archivedProjection), { recursive: true });
	fs.renameSync(f.logs(archivedId), archivedLogs);
	fs.renameSync(f.projection(archivedId), archivedProjection);
	fs.writeFileSync(path.join(f.archive, "manifest.json"), JSON.stringify({
		sessions: [{ id: archivedId, ws: "fixture", from: f.logs(archivedId), to: archivedLogs, wsPath: f.workspace.path, sessionId: archivedId }],
		projcache: [{ file: archivedId + ".json", from: f.projection(archivedId), to: archivedProjection }],
	}));
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const original = f.registry.unarchiveSession.bind(f.registry);
	t.mock.method(f.registry, "unarchiveSession", async (id) => {
		await gate; await original(id);
		fs.writeFileSync(path.join(f.home, "storages", "workspace.json"), JSON.stringify({ archivedSessionIds: f.archivedIds }));
	});
	const restoring = f.tools.get("archive_restore").execute({ session: archivedId });
	f.archivedIds.push(liveId);
	fs.writeFileSync(path.join(f.home, "storages", "workspace.json"), JSON.stringify({ archivedSessionIds: [archivedId, liveId] }));
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(f.logs(liveId)), true);
	release();
	assert.match(await restoring, /已还原/);
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(f.logs(liveId)), false);
	assert.deepEqual(f.manifest().sessions.map((entry) => entry.id), [liveId]);
});

test("restore retries an interrupted projection hard-link move", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const archiveProjection = path.join(f.archive, "projcache", archivedId + ".json");
	const original = fs.unlinkSync;
	const mock = t.mock.method(fs, "unlinkSync", (target) => {
		if (target === archiveProjection) throw new Error("fixture unlink failure");
		return original(target);
	});
	assert.match(await f.tools.get("archive_restore").execute({ session: archivedId }), /还原未完成/);
	assert.equal(fs.existsSync(archiveProjection), true);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	mock.mock.restore();
	assert.match(await f.tools.get("archive_restore").execute({ session: archivedId }), /已还原/);
	assert.equal(fs.existsSync(archiveProjection), false);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
});

test("delete resolves relative projection paths against their manifest batch", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	const man = f.manifest(), projection = man.projcache[0].to;
	man.projcache[0].to = path.relative(f.archive, projection);
	fs.writeFileSync(path.join(f.archive, "manifest.json"), JSON.stringify(man));
	assert.match(await f.tools.get("archive_delete").execute({ session: archivedId }), /已永久删除/);
	assert.equal(fs.existsSync(projection), false);
});

test("an empty or stale disk archive list cannot roll back a pending move", async (t) => {
	const f = fixture(t);
	const original = fs.renameSync;
	let commits = 0;
	const mock = t.mock.method(fs, "renameSync", (from, to) => {
		if (path.basename(to) === "manifest.json" && ++commits === 2) throw new Error("fixture commit failure");
		return original(from, to);
	});
	t.mock.timers.tick(15000);
	await settle();
	mock.mock.restore();
	const archivedLogs = path.join(f.archive, "sessions", "fixture", archivedId);
	assert.equal(Boolean(f.manifest().sessions[0].movePending), true);
	assert.equal(fs.existsSync(archivedLogs), true);
	fs.writeFileSync(path.join(f.home, "storages", "workspace.json"), "{}");
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(archivedLogs), true);
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(Boolean(f.manifest().sessions[0].movePending), true);
	assert.equal(f.warnings.some((warning) => warning.includes("归档集合与磁盘记录不一致")), true);
});

test("a stale disk archive mark cannot move a live session", async (t) => {
	const f = fixture(t);
	f.archivedIds.splice(0);
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	assert.equal(f.warnings.some((warning) => warning.includes("归档集合与磁盘记录不一致")), true);
});

test("a live write lease defers the archived move until it is released", async (t) => {
	const f = fixture(t);
	f.liveSessionIds.add(archivedId);
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	assert.equal(fs.existsSync(path.join(f.archive, "manifest.json")), false);
	assert.equal(f.warnings.some((warning) => warning.includes("搬移跳过")), true);
	assert.equal(f.writeLeases.size, 0);
	f.liveSessionIds.delete(archivedId);
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(fs.existsSync(f.projection(archivedId)), false);
	assert.deepEqual(f.projectionWrites, [archivedId]);
	assert.equal(f.writeLeases.size, 0);
});

test("projection move waits for queued projection-cache writes", async (t) => {
	const f = fixture(t);
	const original = f.storageDomain.get.bind(f.storageDomain);
	let release, started;
	const gate = new Promise((resolve) => { release = resolve; });
	const began = new Promise((resolve) => { started = resolve; });
	f.storageDomain.get = (name) => {
		const domain = original(name);
		const base = domain.table.bind(domain);
		return {
			table(tableName) {
				const table = base(tableName);
				return {
					...table,
					async update(id, fn) {
						started();
						await gate;
						return table.update(id, fn);
					},
				};
			},
		};
	};
	t.mock.timers.tick(15000);
	await began;
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	assert.equal(fs.existsSync(path.join(f.archive, "projcache", archivedId + ".json")), false);
	release();
	await settle();
	assert.equal(fs.existsSync(f.projection(archivedId)), false);
	assert.equal(fs.existsSync(path.join(f.archive, "projcache", archivedId + ".json")), true);
	assert.equal(f.manifest().projcache.length, 1);
	assert.deepEqual(f.projectionWrites, [archivedId]);
	assert.equal(f.writeLeases.size, 0);
});

test("a host without sessionPersistence fails closed instead of moving unsafely", async (t) => {
	const f = fixture(t, {}, { withoutSessionPersistence: true });
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	assert.equal(fs.existsSync(path.join(f.archive, "manifest.json")), false);
	assert.equal(f.warnings.some((warning) => warning.includes("sessionPersistence")), true);
});

test("a host without storageDomain moves logs but leaves projections behind", async (t) => {
	const f = fixture(t, {}, { withoutStorageDomain: true });
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	assert.equal(fs.existsSync(path.join(f.archive, "projcache", archivedId + ".json")), false);
	assert.equal(f.manifest().sessions.length, 1);
	assert.equal(f.manifest().projcache.length, 0);
	assert.equal(f.warnings.some((warning) => warning.includes("storageDomain")), true);
});

test("a sweep skips while another live process holds the archive manifest lock", async (t) => {
	const f = fixture(t);
	const lock = tryAcquireArchiveLock(f.archive);
	assert.ok(lock);
	t.mock.timers.tick(15000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), true);
	assert.equal(fs.existsSync(f.projection(archivedId)), true);
	lock.release();
	t.mock.timers.tick(20000);
	await settle();
	assert.equal(fs.existsSync(f.logs(archivedId)), false);
	assert.equal(fs.existsSync(f.projection(archivedId)), false);
});

test("delete refuses an archived session that is still live", async (t) => {
	const f = fixture(t);
	t.mock.timers.tick(15000);
	await settle();
	f.liveSessionIds.add(archivedId);
	const output = await f.tools.get("archive_delete").execute({ session: archivedId, dryRun: true });
	assert.match(output, /活跃/);
	assert.equal(fs.existsSync(path.join(f.archive, "sessions", "fixture", archivedId)), true);
});
