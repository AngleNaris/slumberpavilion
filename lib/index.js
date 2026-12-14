// slumberpavilion（沉眠阁）
//
// ── 它解决什么 ──────────────────────────────────────────────────────────
//
// DSH 的「归档」只是给会话贴个标签：写进 storages/workspace.json 的
// archivedSessionIds 数组，归档会话不能再跑模型步骤。但它的日志仍在
// .dsh/sessions/<工作区>/<会话id>/，投影记录仍在
// .dsh/storages/session_projcache/sessions/<id>.json。
//
// 而 session_projcache 这个存储域用的是 JSON 后端，官方注释写明
// 「读写共享存储域内一致的内存状态」—— 全部记录常驻内存。所以归档
// 一百个会话，内存一个字节都不会少。
//
// 本插件做的事：检测到某个会话被归档后，把它的日志目录和投影记录
// **移动**出 DSH 的加载路径，放进 DSH-Archive。不是删除，manifest 完整
// 记录来源与去向，随时可还原。
//
// ── 为什么不用 archiveAdmission 事件 ────────────────────────────────────
//
// archiveAdmission() 是「准入查询」—— 归档前问一句「这个会话还有没有
// 没干完的活」，不是「归档发生了」的通知。所以这里改用最笨也最稳的办法：
// 盯着 workspace.json 里 archivedSessionIds 的长度变化。
//
// ── 安全 ────────────────────────────────────────────────────────────────
//
// 只在目标不存在时才移动；每一步都有 try/catch，单条失败不影响其余，
// 更不会阻断 DSH 启动。工具注册失败也只降级，归档功能照常。

import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import z from "@deepseek-ai/schemastery";

import {
	archiveRoot,
	dshHome,
	findArchivedSession,
	isInside,
	listArchivedSessions,
	listManifests,
	readArchivedSession,
} from "./reader.js";
import { acquireArchiveLock, tryAcquireArchiveLock } from "./lock.js";

/** 加载器诊断时显示的名字。 */
export const name = "slumber-pavilion";

/**
 * Cordis 的服务声明。没有这一行时 `ctx.tools` 一读就抛
 * 「cannot get property "tools" without inject」——原来那段注册代码把
 * 这个异常吞进了 try/catch，于是工具永远静默缺席。
 *
 * workspaceRegistry 供 archive_session 标记归档；宿主缺它时插件整体不激活，
 * 归档循环也会一起停，所以只在两者都是核心服务的前提下才这样声明。
 */
export const inject = ["tools", "workspaceRegistry"];

export const Config = z.object({
	/** 总开关。关掉后完全不干预，等同于没装。 */
	enabled: z.boolean().default(true).description("总开关。").volatile(),
	/** 归档根目录。留空 = ~/DSH-Archive。 */
	archiveRoot: z.string().default("").description("归档根目录。留空 = ~/DSH-Archive。").volatile(),
	/** 轮询间隔（毫秒）。 */
	checkIntervalMs: z
		.number()
		.default(20000)
		.description("检查 workspace.json 归档列表的间隔（毫秒）。")
		.volatile(),
	/** 是否搬走会话日志目录。 */
	moveLogs: z.boolean().default(true).description("是否移动 sessions 下的日志目录。").volatile(),
	/** 是否搬走投影缓存记录。 */
	moveProjections: z
		.boolean()
		.default(true)
		.description("是否移动 session_projcache 下的投影记录（内存收益主要来自这里）。")
		.volatile(),
});

function read(config, key, fallback) {
	const raw = config?.[key];
	const value = raw !== null && typeof raw === "object" && typeof raw.get === "function" ? raw.get() : raw;
	return value === undefined ? fallback : value;
}

function message(error) {
	return error && error.message ? error.message : String(error);
}

/** 宿主没给日志出口时的排障痕迹：%TEMP%/slumber-pavilion-diag.log。 */
function diag(message) {
	try {
		const file = path.join(os.tmpdir(), "slumber-pavilion-diag.log");
		if (fs.existsSync(file) && fs.statSync(file).size > 262144) fs.unlinkSync(file);
		fs.appendFileSync(file, new Date().toISOString() + " pid=" + process.pid + " " + message + "\n");
	} catch {}
}

/**
 * 取宿主的 defineTool。
 *
 * @deepseek-ai/dsh-tools 只跟着宿主一起打包在 app.asar 里，profile 的
 * node_modules 没有这个包 —— 所以 `await import()` 走 Node 的 ESM 解析器
 * 必然失败，工具就静默缺席了。Electron 主进程认得 asar 路径，createRequire
 * 能取到（同 profile 的 dsh-pc-pilot 就是这么做的）。
 */
function resolveDefineTool() {
	try {
		const mod = createRequire(import.meta.url)("@deepseek-ai/dsh-tools");
		const defineTool = mod?.defineTool ?? mod?.default?.defineTool;
		if (typeof defineTool === "function") return defineTool;
	} catch {}
	return null;
}

/**
 * 把简写定义（properties 里用 `required: true` 标记必填，即 defineTool 的
 * DSL）交给 defineTool；拿不到 defineTool 时就地展开成完整 JSON Schema。
 * 两条路的产物都能直接喂给 ctx.tools.register。
 */
function normalizeToolDefinition(definition, defineTool) {
	if (typeof defineTool === "function") {
		try {
			return defineTool(definition);
		} catch {}
	}

	const shorthand = definition?.parameters;
	const properties = {};
	const required = [];
	if (shorthand && typeof shorthand === "object") {
		for (const [name, spec] of Object.entries(shorthand)) {
			if (!spec || typeof spec !== "object") {
				properties[name] = spec;
				continue;
			}
			const { required: wanted, ...rest } = spec;
			properties[name] = rest;
			if (wanted === true) required.push(name);
		}
	}

	return {
		...definition,
		parameters:
			required.length > 0 ? { type: "object", properties, required } : { type: "object", properties },
	};
}

/** 递归找出 workspace.json 里所有 archivedSessionIds。 */
function collectArchivedIds(node, out = new Set(), depth = 0) {
	if (depth > 12 || node === null || typeof node !== "object") return out;
	if (Array.isArray(node)) {
		for (const v of node) collectArchivedIds(v, out, depth + 1);
		return out;
	}
	for (const [k, v] of Object.entries(node)) {
		if (k === "archivedSessionIds" && Array.isArray(v)) {
			for (const x of v) if (typeof x === "string" && x !== "") out.add(x);
		} else {
			collectArchivedIds(v, out, depth + 1);
		}
	}
	return out;
}

function dirSize(dir) {
	let total = 0;
	try {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, entry.name);
			try {
				total += entry.isDirectory() ? dirSize(p) : fs.statSync(p).size;
			} catch {}
		}
	} catch {}
	return total;
}

/** 为可重试还原记录内容指纹，不跟随符号链接或把不同目标视为同一文件。 */
function fingerprint(source) {
	const hash = createHash("sha256");
	const buffer = Buffer.allocUnsafe(1024 * 1024);
	function visit(target, relative) {
		const stat = fs.lstatSync(target);
		if (stat.isSymbolicLink()) throw new Error("还原目标包含符号链接：" + target);
		if (stat.isDirectory()) {
			hash.update("D\0" + relative + "\0");
			for (const name of fs.readdirSync(target).sort()) visit(path.join(target, name), relative ? relative + "/" + name : name);
			return;
		}
		if (!stat.isFile()) throw new Error("还原目标不是普通文件：" + target);
		hash.update("F\0" + relative + "\0" + stat.size + "\0");
		const fd = fs.openSync(target, "r");
		try {
			let size;
			while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, size));
		} finally { fs.closeSync(fd); }
	}
	visit(source, "");
	return hash.digest("hex");
}

/** 会话目录名就是会话 ID：可能是裸 UUID，也可能是 session-<UUID>。 */
const SESSION_DIR_PATTERN = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 在 .dsh/sessions 下按 ID 或片段找「还没归档」的会话。
 * 精确命中排在前面；模糊命中多于一条时由调用方拒绝执行，免得搬错。
 */
function findLiveSessions(sessionsDir, query) {
	const raw = String(query || "").trim();
	if (raw === "") return [];
	const q = raw.replace(/^session-/, "");

	let workspaceDirs = [];
	try {
		workspaceDirs = fs.readdirSync(sessionsDir, { withFileTypes: true });
	} catch {
		return [];
	}

	const exact = [];
	const fuzzy = [];
	for (const workspace of workspaceDirs) {
		if (!workspace.isDirectory()) continue;
		const workspacePath = path.join(sessionsDir, workspace.name);

		let entries = [];
		try {
			entries = fs.readdirSync(workspacePath, { withFileTypes: true });
		} catch {
			continue;
		}

		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			if (!SESSION_DIR_PATTERN.test(entry.name)) continue;

			const bare = entry.name.replace(/^session-/, "");
			const item = {
				id: entry.name,
				workspace: workspace.name,
				dir: path.join(workspacePath, entry.name),
			};

			if (entry.name === raw) exact.push(item);
			else if (q !== "" && (entry.name.includes(q) || bare.includes(q))) fuzzy.push(item);
		}
	}

	return exact.length > 0 || SESSION_DIR_PATTERN.test(raw) ? exact : fuzzy;
}

/** 宿主的会话 ID 有时带 `session-` 前缀、有时是裸 UUID，判断前先摊平。 */
function idVariants(id) {
	const raw = String(id || "").trim();
	if (raw === "") return [];
	const bare = raw.replace(/^session-/, "");
	return raw === bare ? [bare, "session-" + bare] : ["session-" + bare, bare];
}

/**
 * 归档前问宿主：这条会话记在哪个工作区、宿主用的是哪种 ID 写法。
 * 宿主一旦写工作区就会剔掉「日志已经不在盘上」的会话，所以这两项必须
 * 进清单，还原时才挂得回去。
 */
function matchWorkspace(registry, id) {
	if (!registry || typeof registry.list !== "function") return null;
	try {
		const matches = registry.list().filter((workspace) => Array.from(workspace.sessionIds || []).includes(id));
		return matches.length === 1 ? { path: String(matches[0].path || ""), sessionId: id } : null;
	} catch {
		return null;
	}
}

/** 读取可选宿主服务；测试替身与旧宿主都可能不提供 ctx.get。 */
function hostService(ctx, name) {
	try {
		if (typeof ctx?.get === "function") {
			const value = ctx.get(name);
			if (value !== undefined) return value;
		}
		return ctx?.[name] ?? null;
	} catch {
		return null;
	}
}

function sessionIdCandidates(id) {
	const out = [];
	for (const value of [id, ...idVariants(id)]) {
		if (typeof value === "string" && value !== "" && !out.includes(value)) out.push(value);
	}
	return out;
}

/**
 * 取得宿主的跨进程单写者所有权。期间其他进程或当前进程的写句柄都会被拒绝；
 * 调用方必须在文件搬移和清单落盘完成之后再 close()。只有 host 提供 JSONL
 * 持久化、且该快照指向待搬移目录内部时才使用，避免误锁别的存储后端。
 */
async function acquireWriteOwnership(ctx, dir, id) {
	const persistence = hostService(ctx, "sessionPersistence");
	if (!persistence || typeof persistence.open !== "function") {
		throw new Error("宿主未提供 sessionPersistence，拒绝在没有写所有权保护时搬移日志");
	}
	let lastError = null;
	for (const candidate of sessionIdCandidates(id)) {
		try {
			const snapshot = typeof persistence.stat === "function" ? await persistence.stat(candidate) : undefined;
			if (!snapshot || !snapshot.location || snapshot.location.kind !== "jsonl" ||
				typeof snapshot.location.path !== "string" || !isInside(dir, snapshot.location.path)) continue;
			const handle = await persistence.open(candidate, "write");
			return { handle, id: candidate };
		} catch (error) {
			lastError = error;
			if (error?.name === "SessionPersistenceNotFoundError") continue;
			throw error;
		}
	}
	throw lastError || new Error("找不到可取得写所有权的 JSONL 会话：" + id);
}

async function closeWriteOwnership(lease) {
	if (!lease?.handle || typeof lease.handle.close !== "function") return;
	await lease.handle.close();
}

/** 日志已经搬走、只剩投影时仍需确认宿主没有该会话的活跃对象。 */
function assertNoLiveSession(ctx, id) {
	const sessions = hostService(ctx, "sessions");
	if (!sessions || typeof sessions.get !== "function") {
		throw new Error("宿主未提供 sessions，无法确认会话不在活跃状态");
	}
	for (const candidate of sessionIdCandidates(id)) {
		if (sessions.get(candidate) !== undefined) {
			throw new Error("会话仍在活跃会话表中：" + candidate);
		}
	}
}

/**
 * 等待 session_projcache 域里此前排队的写入落盘。会话刚 detach 时的投影
 * checkpoint 会在同一写链上排队；使用同一张表的无变化 update 作为屏障，
 * 之后才允许移动磁盘上的投影文件。返回 false 表示内存域里已没有记录。
 */
async function waitProjectionWrites(ctx, id) {
	const facility = hostService(ctx, "storageDomain");
	if (!facility || typeof facility.get !== "function") {
		throw new Error("宿主未提供 storageDomain，拒绝在没有投影写屏障时搬移投影");
	}
	const domain = facility.get("session_projcache");
	const table = domain && typeof domain.table === "function" ? domain.table("sessions") : null;
	if (!table || typeof table.update !== "function") {
		throw new Error("宿主未打开 session_projcache.sessions，无法等待投影写入");
	}
	if (typeof table.get === "function" && table.get(id) === undefined) return false;
	await table.update(id, (current) => current);
	return true;
}

/** 前缀不是别名：只撤销清单记录的精确宿主 ID，并回读归档集合。 */
async function clearArchiveMark(registry, id) {
	if (!registry || typeof registry.unarchiveSession !== "function") {
		return { ok: false, detail: "宿主没有 workspaceRegistry.unarchiveSession" };
	}
	try {
		const archived = registry.archivedSessionIds;
		if (!Array.isArray(archived)) return { ok: false, detail: "宿主未提供可核对的归档集合" };
		if (!archived.includes(id)) return { ok: true, detail: "" };
		await registry.unarchiveSession(id);
		const after = registry.archivedSessionIds;
		if (!Array.isArray(after) || after.includes(id)) {
			return { ok: false, detail: "宿主未确认撤销该会话的归档标记" };
		}
		return { ok: true, detail: "" };
	} catch (error) {
		return { ok: false, detail: message(error) };
	}
}

/** 还原后把会话挂回原工作区；宿主缺接口或校验失败时如实说明，不假装成功。 */
async function ensureWorkspaceAccounted(registry, hit) {
	if (!registry) return "⚠ 无法补回工作区归属：宿主没有 workspaceRegistry";
	const path = String(hit.wsPath || "");
	if (path === "") return "⚠ 清单里没记原工作区（旧批次条目），重启 DSH 后确认它回到列表";
	let workspace = null;
	try {
		workspace = registry.list().find((w) => String(w.path) === path) || null;
	} catch {}
	if (!workspace) return "⚠ 原工作区已不在注册表里（" + path + "）：文件已还原，重启 DSH 后到该目录重新打开";
	const id = hit.sessionId || hit.id;
	const accounted = () => {
		try {
			return Array.from(workspace.sessionIds || []).includes(id);
		} catch {
			return false;
		}
	};
	if (accounted()) return "归属完好：" + path;
	if (typeof workspace.attachSession !== "function") return "⚠ 宿主不支持 attachSession：文件已还原，但工作区归属未确认";
	let detail = "";
	try {
		await workspace.attachSession(id);
		if (accounted()) return "已挂回工作区：" + path;
		// 首次 attach 可能只剔掉缺头索引的旧记录；仅对同一精确 ID 补试。
		await workspace.attachSession(id);
		if (accounted()) return "已挂回工作区：" + path;
		detail = "宿主未确认会话归属";
	} catch (error) {
		detail = message(error);
	}
	return "⚠ 自动挂回失败（" + detail + "）：文件已还原，但工作区归属未确认，请重新打开原工作区检查；不保证重启可恢复";
}

function readManifest(root) {
	const file = path.join(root, "manifest.json");
	if (!fs.existsSync(file)) {
		return { version: 1, updatedAt: new Date().toISOString(), sessions: [], projcache: [] };
	}
	try {
		const man = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!man || typeof man !== "object" || Array.isArray(man) ||
			(man.sessions !== undefined && !Array.isArray(man.sessions)) ||
			(man.projcache !== undefined && !Array.isArray(man.projcache))) throw new Error("清单结构无效");
		man.sessions = man.sessions || [];
		man.projcache = man.projcache || [];
		return man;
	} catch (error) {
		throw new Error("归档清单无法读取，拒绝覆盖：" + message(error));
	}
}

function fsyncDirectory(dir) {
	if (process.platform === "win32") return;
	let fd;
	try {
		fd = fs.openSync(dir, "r");
		fs.fsyncSync(fd);
	} catch {}
	finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch {}
		}
	}
}

function writeManifest(root, man) {
	man.updatedAt = new Date().toISOString();
	fs.mkdirSync(root, { recursive: true });
	const file = path.join(root, "manifest.json");
	const temporary = path.join(root, ".manifest-" + process.pid + "-" + randomBytes(8).toString("hex") + ".tmp");
	let created = false;
	try {
		const fd = fs.openSync(temporary, "wx");
		created = true;
		try { fs.writeFileSync(fd, JSON.stringify(man, null, 2), "utf8"); fs.fsyncSync(fd); }
		finally { fs.closeSync(fd); }
		fs.renameSync(temporary, file);
		fsyncDirectory(root);
	} finally {
		if (created && fs.existsSync(temporary)) fs.unlinkSync(temporary);
	}

	const lines = [
		"# DSH 归档会话索引",
		"",
		"更新时间：" + new Date().toLocaleString("zh-CN"),
		"会话数：" + man.sessions.length + "，投影记录：" + man.projcache.length,
		"",
		"| 大小 | 工作区 | 会话 ID |",
		"|---|---|---|",
	];
	for (const s of [...man.sessions].sort((a, b) => (b.bytes || 0) - (a.bytes || 0))) {
		lines.push("| " + ((s.bytes || 0) / 1048576).toFixed(1) + " MB | " + (s.ws || "") + " | " + s.id + " |");
	}
	try {
		fs.writeFileSync(path.join(root, "INDEX.md"), lines.join("\n"), "utf8");
		return "";
	} catch (error) {
		return "索引文件未更新：" + message(error);
	}
}

export function apply(ctx, config) {
	const log = (level, msg) => {
		try {
			const logger = ctx?.logger;
			if (logger && typeof logger[level] === "function") logger[level]("[slumber-pavilion] " + msg);
			else if (level === "warn" || level === "error") console.warn("[slumber-pavilion] " + msg);
		} catch {}
	};

	let sweeping = false;
	let manifestBusy = false;
	const restoring = new Set();

	diag("apply called; ctx.tools.register=" + typeof ctx?.tools?.register);

	/** 扫一轮：把新归档的会话搬出去。 */
	async function sweep() {
		if (sweeping || manifestBusy) return;
		if (read(config, "enabled", true) !== true) return;
		sweeping = true;
		let lock = null;
		try {
			const home = dshHome();
			const wsFile = path.join(home, "storages", "workspace.json");
			if (!fs.existsSync(wsFile)) return;

			let ws;
			try {
				ws = JSON.parse(fs.readFileSync(wsFile, "utf8"));
			} catch {
				return;
			}

			const diskArchived = collectArchivedIds(ws);
			const registryArchived = ctx.workspaceRegistry.archivedSessionIds;
			if (!Array.isArray(registryArchived) || registryArchived.some((id) => typeof id !== "string" || id === "")) {
				log("warn", "宿主未提供可核对的归档集合，跳过本轮搬移。");
				return;
			}
			const archived = new Set(registryArchived);
			if (archived.size !== diskArchived.size || [...archived].some((id) => !diskArchived.has(id))) {
				log("warn", "宿主归档集合与磁盘记录不一致，跳过本轮搬移与回退。");
				return;
			}

			const root = archiveRoot(read(config, "archiveRoot", ""));
			// 同一归档根目录可能被多个 DSH 进程同时扫描；拿不到锁就跳过本轮，
			// 让持有者完成一致的文件与清单更新。
			lock = tryAcquireArchiveLock(root);
			if (!lock) return;
			const man = readManifest(root);
			const wantLogs = read(config, "moveLogs", true) === true;
			const wantProj = read(config, "moveProjections", true) === true;

			// done / doneProj 必须覆盖「顶层 + 各批次目录」的清单：老批次里的条目不在
			// 顶层 manifest.json 里，只读顶层会让它们被当成没搬过、每轮反复尝试。
			// 日志与投影分开记，两个开关才能各自独立生效。
			const done = new Set();
			const doneProj = new Set();
			const restorePending = new Set();
			for (const { manifest } of listManifests(root)) {
				for (const entry of manifest.sessions || []) {
					if (entry && typeof entry.id === "string" && entry.id !== "") {
						done.add(entry.id);
						if (entry.restorePending) restorePending.add(entry.id);
					}
				}
				for (const entry of manifest.projcache || []) {
					if (!entry || typeof entry.file !== "string") continue;
					doneProj.add(entry.file.replace(/\.json$/, ""));
				}
			}

			const sessionsDir = path.join(home, "sessions");
			const pcDir = path.join(home, "storages", "session_projcache", "sessions");

			if (!fs.existsSync(sessionsDir)) return;

			// 写前 intent 保留来源、目标和内容指纹；重启后只处理可证明属于同一搬移的状态。
			function finishMove(entry, kind) {
				const intent = entry.movePending;
				const sourceRoot = kind === "logs" ? sessionsDir : pcDir;
				if (!intent || intent.version !== 1 || !/^[0-9a-f]{64}$/.test(intent.digest || "") ||
					typeof entry.from !== "string" || typeof entry.to !== "string" ||
					!isInside(sourceRoot, entry.from) || path.resolve(sourceRoot) === path.resolve(entry.from) ||
					!isInside(root, entry.to) || path.resolve(root) === path.resolve(entry.to)) {
					throw new Error("搬移记录或路径无效");
				}
				let source = fs.existsSync(entry.from), destination = fs.existsSync(entry.to);
				if (source && destination && kind === "projection") {
					const a = fs.statSync(entry.from), b = fs.statSync(entry.to);
					if (a.ino && a.ino === b.ino && a.dev === b.dev && fingerprint(entry.from) === intent.digest) {
						fs.unlinkSync(entry.from);
						source = false;
					}
				}
				if (source && destination) throw new Error("搬移来源和目标同时存在，需人工核对");
				if (!source && !destination) throw new Error("搬移来源和目标都不存在");
				if (fingerprint(source ? entry.from : entry.to) !== intent.digest) throw new Error("搬移内容已变化，需人工核对");
				if (source) {
					fs.mkdirSync(path.dirname(entry.to), { recursive: true });
					if (fs.existsSync(entry.to)) throw new Error("搬移目标已出现，未覆盖");
					if (kind === "projection") { fs.linkSync(entry.from, entry.to); fs.unlinkSync(entry.from); }
					else fs.renameSync(entry.from, entry.to);
				}
				entry.moveDigest = intent.digest;
				delete entry.movePending;
				try { writeManifest(root, man); }
				catch (error) { entry.movePending = intent; throw error; }
			}
			function undoMove(entry, kind, entries) {
				const intent = entry.movePending, sourceRoot = kind === "logs" ? sessionsDir : pcDir;
				if (!intent || intent.version !== 1 || !/^[0-9a-f]{64}$/.test(intent.digest || "") ||
					typeof entry.from !== "string" || typeof entry.to !== "string" ||
					!isInside(sourceRoot, entry.from) || path.resolve(sourceRoot) === path.resolve(entry.from) ||
					!isInside(root, entry.to) || path.resolve(root) === path.resolve(entry.to)) throw new Error("搬移记录或路径无效");
				let source = fs.existsSync(entry.from), destination = fs.existsSync(entry.to);
				if (source && destination && kind === "projection") {
					const a = fs.statSync(entry.from), b = fs.statSync(entry.to);
					if (a.ino && a.ino === b.ino && a.dev === b.dev && fingerprint(entry.from) === intent.digest) {
						fs.unlinkSync(entry.to);
						destination = false;
					}
				}
				if (source && destination) throw new Error("原位置和归档位置同时存在，需人工核对");
				if (!source && !destination) throw new Error("原位置和归档位置都不存在");
				if (fingerprint(source ? entry.from : entry.to) !== intent.digest) throw new Error("搬移内容已变化，需人工核对");
				if (destination) {
					fs.mkdirSync(path.dirname(entry.from), { recursive: true });
					if (fs.existsSync(entry.from)) throw new Error("原位置已出现，未覆盖");
					if (kind === "projection") { fs.linkSync(entry.to, entry.from); fs.unlinkSync(entry.to); }
					else fs.renameSync(entry.to, entry.from);
				}
				const index = entries.indexOf(entry);
				entries.splice(index, 1);
				try { writeManifest(root, man); }
				catch (error) { entries.splice(index, 0, entry); throw error; }
			}
			// 如果搬移中途被宿主取消归档，同一会话已完成的另一资源也要一起回退。
			const canceled = new Set();
			for (const entry of man.sessions) {
				if (entry?.movePending && !archived.has(entry.id)) canceled.add(entry.id);
			}
			for (const entry of man.projcache) {
				const id = typeof entry?.file === "string" ? entry.file.replace(/\.json$/, "") : "";
				if (id && entry.movePending && !archived.has(id)) canceled.add(id);
			}
			const blockedUndo = new Set();
			for (const id of canceled) {
				const related = [...man.sessions.filter((entry) => entry.id === id),
					...man.projcache.filter((entry) => entry.file === id + ".json")];
				if (related.some((entry) => !entry.movePending && !/^[0-9a-f]{64}$/.test(entry.moveDigest || ""))) {
					blockedUndo.add(id);
					log("warn", "取消归档后的搬移记录缺少指纹，需人工核对 " + id);
					continue;
				}
				let changed = false;
				for (const entry of related) {
					if (!entry.movePending) { entry.movePending = { version: 1, digest: entry.moveDigest }; changed = true; }
				}
				if (changed) writeManifest(root, man);
			}
			for (const entry of [...man.sessions]) {
				if (!entry?.movePending || restoring.has(entry.id) || restorePending.has(entry.id) || blockedUndo.has(entry.id)) continue;
				try { if (archived.has(entry.id)) finishMove(entry, "logs"); else undoMove(entry, "logs", man.sessions); }
				catch (error) { log("warn", "待完成日志搬移 " + entry.id + ": " + message(error)); }
			}
			for (const entry of [...man.projcache]) {
				const id = typeof entry?.file === "string" ? entry.file.replace(/\.json$/, "") : "";
				if (!entry?.movePending || restoring.has(id) || restorePending.has(id) || blockedUndo.has(id)) continue;
				try { if (archived.has(id)) finishMove(entry, "projection"); else undoMove(entry, "projection", man.projcache); }
				catch (error) { log("warn", "待完成投影搬移 " + id + ": " + message(error)); }
			}

			// 空闲快路径：没有「新归档且尚未处理」的会话时，直接退出，一个目录都不扫。
			// 否则每轮都要 readdir 2000+ 个会话目录，纯属白烧 CPU。
			const pending = [...archived].filter((id) => {
				if (restoring.has(id) || restorePending.has(id)) return false;
				const logsDone = done.has(id);
				const projDone = doneProj.has(id);
				return (wantLogs && !logsDone) || (wantProj && !projDone);
			});
			if (pending.length === 0) return;

			let moved = 0;
			let projMoved = 0;
			const attempted = new Set();
			async function moveProjection(id) {
				if (!wantProj || doneProj.has(id) || restoring.has(id) || restorePending.has(id) ||
					!/^[A-Za-z0-9._-]+$/.test(id) || id === "." || id === "..") return;
				const cand = id + ".json", p = path.join(pcDir, cand), pDst = path.join(root, "projcache", cand);
				if (!fs.existsSync(p) || fs.existsSync(pDst)) return;
				try {
					assertNoLiveSession(ctx, id);
					// 先把该会话已经排队的投影 checkpoint 写链走完，再读取/移动文件。
					if (!(await waitProjectionWrites(ctx, id))) return;
					if (!fs.existsSync(p) || fs.existsSync(pDst)) return;
					if (!ctx.workspaceRegistry.archivedSessionIds.includes(id)) return;
					const entry = { file: cand, bytes: fs.statSync(p).size, from: p, to: pDst,
						movePending: { version: 1, digest: fingerprint(p) } };
					man.projcache.push(entry);
					try { writeManifest(root, man); }
					catch (error) { man.projcache.pop(); throw error; }
					doneProj.add(id);
					finishMove(entry, "projection");
					projMoved += 1;
				} catch (error) { log("warn", "移动投影失败 " + id + ": " + message(error)); }
			}

			for (const wsEntry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
				if (!wsEntry.isDirectory()) continue;
				const wsPath = path.join(sessionsDir, wsEntry.name);

				let inner;
				try {
					inner = fs.readdirSync(wsPath, { withFileTypes: true });
				} catch {
					continue;
				}

				for (const sess of inner) {
					if (!sess.isDirectory()) continue;
					const id = sess.name;

					// rc.3 目录名会对特殊字符转义；不能将转义目录名误当成另一个真实 ID。
					if (id.includes("~")) continue;
					if (!archived.has(id) || restoring.has(id) || restorePending.has(id)) continue;

					const logsDone = done.has(id);
					const projDone = doneProj.has(id);
					const needLogs = wantLogs && !logsDone;
					const needProj = wantProj && !projDone;
					if (!needLogs && !needProj) continue;

					const src = path.join(wsPath, id);
					const dst = path.join(root, "sessions", wsEntry.name, id);
					let lease = null;
					attempted.add(id);
					try {
						const logMove = needLogs && !fs.existsSync(dst) && fs.existsSync(src);
						const projSource = path.join(pcDir, id + ".json");
						const projMoveCandidate = needProj && fs.existsSync(projSource) &&
							!fs.existsSync(path.join(root, "projcache", id + ".json"));
						if (!logMove && !projMoveCandidate) continue;
						if (logMove) {
							// 持有宿主 JSONL 的跨进程单写者锁，直到日志与投影都搬完并落盘。
							lease = await acquireWriteOwnership(ctx, src, id);
						}
						assertNoLiveSession(ctx, id);
						if (!ctx.workspaceRegistry.archivedSessionIds.includes(id) ||
							restoring.has(id) || restorePending.has(id)) continue;
						if (logMove) {
							const owner = matchWorkspace(ctx?.workspaceRegistry, id);
							const entry = {
								id, ws: wsEntry.name, bytes: dirSize(src), from: src, to: dst,
								wsPath: owner ? owner.path : "", sessionId: owner ? owner.sessionId : "",
								movePending: { version: 1, digest: fingerprint(src) },
							};
							man.sessions.push(entry);
							try { writeManifest(root, man); }
							catch (error) { man.sessions.pop(); throw error; }
							done.add(id);
							finishMove(entry, "logs");
							moved += 1;
						}
						// 投影与日志各自记 intent；日志写所有权仍在手上时完成同一个会话的投影。
						if (needProj) await moveProjection(id);
					} catch (e) {
						log("warn", "搬移跳过 " + id + ": " + (e && e.message ? e.message : e));
					} finally {
						try { await closeWriteOwnership(lease); }
						catch (e) { log("warn", "释放会话写所有权失败 " + id + ": " + message(e)); }
					}
				}
			}

			// 日志可能已在上一轮搬走；投影重试不能依赖原日志目录仍存在。
			for (const id of pending) {
				if (attempted.has(id)) continue;
				await moveProjection(id);
			}
			if (moved > 0 || projMoved > 0) {
				log("info", "已归档 " + moved + " 个会话、搬走 " + projMoved + " 份投影记录到 " + root);
			}
		} catch (e) {
			log("warn", "扫描失败: " + (e && e.message ? e.message : e));
		} finally {
			lock?.release();
			sweeping = false;
		}
	}

	// 首次加载稍等再扫，避开启动高峰。
	ctx.effect(() => {
		const boot = setTimeout(() => {
			sweep().catch(() => {});
		}, 15000);

		const interval = Math.max(5000, Number(read(config, "checkIntervalMs", 20000)) || 20000);
		const timer = setInterval(() => {
			sweep().catch(() => {});
		}, interval);

		return () => {
			clearTimeout(boot);
			clearInterval(timer);
		};
	}, "slumber-pavilion: sweep loop");

	// ── 读取工具 ─────────────────────────────────────────────────────────
	// 取 defineTool 走 createRequire（见 resolveDefineTool 的注释），取不到就
	// 用本地展开的 ToolDefinition。全程同步，不跟加载器抢时序；注册失败只降级，
	// 不影响上面的归档功能。
	try {
		const tools = ctx.tools;
		if (!tools || typeof tools.register !== "function") {
			log("warn", "ctx.tools.register 不可用，读取工具未注册");
			diag("ctx.tools.register 不可用");
			return;
		}
		const defineTool = resolveDefineTool();
		diag("defineTool=" + (typeof defineTool === "function" ? "ok" : "null"));

		const listTool = {
			name: "archive_list",
			description:
				"列出归档清单中的 DSH 会话，含工作区、会话 ID 和未完成状态；文件搬走不会立即释放当前进程内存。",
			parameters: {
				limit: { type: "number", description: "最多返回多少条，默认 30。" },
			},
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{ type: "text", text: String(value) }],
			},
			async execute(args) {
				const root = archiveRoot(read(config, "archiveRoot", ""));
				const all = listArchivedSessions(root);
				const limit = Math.max(1, Math.min(500, Number(args?.limit) || 30));
				if (all.length === 0) return "归档区里还没有会话。";
				const head = "归档根目录：" + root + "\n共 " + all.length + " 个会话，列出前 " + Math.min(limit, all.length) + " 个：\n";
				return (
					head +
					all
						.slice(0, limit)
						.map(
							(x, i) =>
								(i + 1) +
								". " +
								((x.bytes || 0) / 1048576).toFixed(1) +
								" MB  " +
								x.id +
								"  @" +
								x.workspace +
								(x.movePending ? "  [搬移待完成]" : x.restorePending ? "  [还原待完成]" : ""),
						)
						.join("\n")
				);
			},
		};

		const readTool = {
			name: "archive_read",
			description:
				"读取一个已归档 DSH 会话的内容。可给会话 ID（或片段）与关键词过滤。用于翻找归档里可能还有用的历史信息。",
			parameters: {
				session: { type: "string", required: true, description: "会话 ID 或其片段。" },
				keyword: { type: "string", description: "可选。只返回包含该关键词的行。" },
				limit: { type: "number", description: "最多返回多少行，默认 40。" },
				offset: { type: "number", description: "跳过前多少行，默认 0。" },
				compact: {
					type: "boolean",
					description:
						"可选。为 true 时只保留 user/assistant 对话轮次，丢掉工具调用与工具结果，用于大会话的快速通读与总结。",
				},
				maxChars: {
					type: "number",
					description: "可选。每条消息截断长度，默认 600 字符，范围 80~4000。",
				},
			},
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{ type: "text", text: String(value) }],
			},
			async execute(args) {
				const root = archiveRoot(read(config, "archiveRoot", ""));
				let hit;
				try { hit = findArchivedSession(root, args?.session); }
				catch (error) { return message(error); }
				if (!hit) return "找不到这个归档会话：" + args?.session + "\n可先用 archive_list 看看有哪些。";
				if (hit.movePending || hit.restorePending) return "该会话有未完成的搬移或还原，请先核对清单状态。";
				if (!isInside(root, hit.dir) || path.resolve(root) === path.resolve(hit.dir)) return "拒绝：归档来源不在允许的目录内。";
				let r;
				try {
					r = readArchivedSession(hit.dir, {
						keyword: args?.keyword,
						limit: args?.limit,
						offset: args?.offset,
						compact: args?.compact,
						maxChars: args?.maxChars,
					});
				} catch (error) {
					return "读取归档失败：" + message(error);
				}
				const head =
					"会话 " +
					hit.id +
					"  @" +
					hit.workspace +
					"\n来源 " + r.filename + "（原始物理日志，未做宿主格式迁移）" +
					"\n总行数 " +
					r.total +
					"，匹配 " +
					r.matched +
					"，压缩帧 " +
					r.frames +
					(r.failed > 0 ? "，⚠ 解压失败帧 " + r.failed : "") +
					"\n" +
					"—".repeat(30) +
					"\n";
				const body = r.items
					.map((x) => (x.kind ? "[" + x.kind + "]" : "") + (x.where || "") + " " + x.body)
					.join("\n");
				return head + body + (r.hasMore ? "\n… 还有更多，用 offset 继续。" : "");
			},
		};

		const deleteTool = {
			name: "archive_delete",
			description:
				"永久删除一个已归档的 DSH 会话（日志目录 + 投影记录 + 清单条目），不可恢复，工具调用没有二次确认。配合记忆插件用于「先总结要点、再删掉原文」的清理流程。建议先用 dryRun 确认目标是哪一个。",
			parameters: {
				session: { type: "string", required: true, description: "会话 ID 或其片段。" },
				dryRun: {
					type: "boolean",
					description: "可选。为 true 时只报告将删除什么，不做任何删除。",
				},
			},
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{ type: "text", text: String(value) }],
			},
			async execute(args) {
				const root = archiveRoot(read(config, "archiveRoot", ""));
				let hit;
				try { hit = findArchivedSession(root, args?.session); }
				catch (error) { return message(error); }
				if (!hit) {
					return "找不到这个归档会话：" + args?.session + "\n可先用 archive_list 看看有哪些。";
				}
				if (hit.movePending) return "该会话有未完成的搬移，拒绝删除；请先核对清单状态。";
				if (hit.sessionId && hit.sessionId !== hit.id) return "清单中的会话 ID 与宿主 ID 不一致，拒绝删除；请先核对原始身份。";
				try { assertNoLiveSession(ctx, hit.sessionId || hit.id); }
				catch (error) { return "拒绝：会话仍在宿主活跃表中，不能删除它的文件：" + message(error); }

				if (!isInside(root, hit.dir) || path.resolve(root) === path.resolve(hit.dir)) {
					return "拒绝：清单里的目标路径不在归档根目录内，疑似被改过：\n  " + hit.dir;
				}
				const bytes = dirSize(hit.dir);
				const mb = (bytes / 1048576).toFixed(1);
				const pendingRestore = restoring.has(hit.id) || listManifests(root).some(({ manifest }) =>
					(manifest.sessions || []).some((entry) => entry.id === hit.id && entry.restorePending));
				if (pendingRestore) return "该会话有未完成的还原，禁止删除；请先继续还原或人工核对清单。";

				const projectionFile = (hit.sessionId || hit.id) + ".json";
				const manifests = listManifests(root), projFiles = [];
				for (const { dir, manifest } of manifests) {
					for (const p of manifest.projcache || []) {
						if (!p || p.file !== projectionFile) continue;
						if (typeof p.to !== "string" || !p.to) return "投影清单缺少目标路径，拒绝删除。";
						const target = path.isAbsolute(p.to) ? p.to : path.join(dir, p.to);
						if (!isInside(root, target) || path.resolve(root) === path.resolve(target)) return "投影目标不在归档根目录内，拒绝删除。";
						projFiles.push({ entry: p, target });
					}
				}

				if (args?.dryRun === true) {
					return (
						"将永久删除：\n" +
						"  会话   " + hit.id + "\n" +
						"  工作区 " + hit.workspace + "\n" +
						"  体积   " + mb + " MB\n" +
						"  目录   " + hit.dir + "\n" +
						"  投影   " + projFiles.length + " 个记录\n\n" +
						"确认无误后，去掉 dryRun 再调用一次。"
					);
				}

				for (const item of projFiles) {
					try {
						if (fs.existsSync(item.target)) fs.rmSync(item.target, { force: true });
						if (fs.existsSync(item.target)) throw new Error("目标仍然存在");
					} catch (error) {
						return "投影删除未完成：" + message(error) + "；日志与清单仍保留，已删除的投影不会恢复，可用完整 ID 重试。";
					}
				}
				try {
					fs.rmSync(hit.dir, { recursive: true, force: true });
					if (fs.existsSync(hit.dir)) throw new Error("日志目录仍然存在");
				} catch (error) {
					return "日志删除未完成：" + message(error) + "；清单仍保留，可用完整 ID 重试。";
				}
				const unarchived = await clearArchiveMark(ctx.workspaceRegistry, hit.sessionId || hit.id);
				if (!unarchived.ok) return "文件已删除，但归档标记未确认撤销（" + unarchived.detail + "）；清单保留，可重试。";

				let cleared = 0;
				// 先清理其他批次，最后清理含会话的清单，失败时保留重试入口。
				manifests.sort((a, b) => Number((a.manifest.sessions || []).some((s) => s.id === hit.id)) - Number((b.manifest.sessions || []).some((s) => s.id === hit.id)));
				try {
					for (const { dir: batchDir, manifest } of manifests) {
						const sessions = manifest.sessions || [], projections = manifest.projcache || [];
						const updated = { ...manifest,
							sessions: sessions.filter((s) => s.id !== hit.id),
							projcache: projections.filter((p) => !(p && p.file === projectionFile)) };
						const removed = sessions.length - updated.sessions.length + projections.length - updated.projcache.length;
						if (removed > 0) { writeManifest(batchDir, updated); cleared += removed; }
					}
				} catch (error) {
					return "文件已删除、标记已撤销，但清单更新未完成：" + message(error) + "；请核对清单后重试。";
				}
				return "已永久删除 " + hit.id + "，释放约 " + mb + " MB。清单条目清理 " + cleared + " 条。归档标记已撤销。";
			},
		};

		const archiveTool = {
			name: "archive_session",
			description:
				"归档会话：先由宿主标记，再尝试搬到归档区。可能触发宿主工作树清理；stopActivity 仅请求停止，不等待后台工作完全结束，自动搬移存在竞争风险。会话 ID 或唯一片段必须唯一；dryRun 只报告不动作。",
			parameters: {
				session: { type: "string", required: true, description: "会话 ID 或其唯一片段。" },
				dryRun: {
					type: "boolean",
					description: "可选。为 true 时只报告将归档哪个会话，不做任何改动。",
				},
				stopActivity: {
					type: "boolean",
					description: "可选。为 true 时连正在跑的会话也归档（会请求停掉它的工作）；默认拒绝对活跃会话动手。",
				},
			},
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{ type: "text", text: String(value) }],
			},
			async execute(args, exec) {
				const root = archiveRoot(read(config, "archiveRoot", ""));
				const home = dshHome();
				const matches = findLiveSessions(path.join(home, "sessions"), args?.session);

				if (matches.length === 0) {
					let already;
					try { already = findArchivedSession(root, args?.session); }
					catch (error) { return message(error); }
					return already
						? "这个会话已经在归档区了：" + already.id + "\n用 archive_read / archive_list 看它。"
						: "找不到这个未归档会话：" + args?.session + "\n（已归档的用 archive_list 查）";
				}
				if (matches.length > 1) {
					return (
						"匹配到 " +
						matches.length +
						" 个会话，请给更长更精确的片段：\n" +
						matches
							.slice(0, 20)
							.map((x) => "  " + x.id + "  @" + x.workspace + "  " + (dirSize(x.dir) / 1048576).toFixed(1) + " MB")
							.join("\n")
					);
				}

				const hit = matches[0];
				const bytes = dirSize(hit.dir);
				const mb = (bytes / 1048576).toFixed(1);

				if (exec?.agent?.id && idVariants(exec.agent.id).some((v) => idVariants(hit.id).includes(v))) {
					return "拒绝：这条会话正在执行当前对话，归档它会把自己停掉。";
				}

				if (args?.dryRun === true) {
					return (
						"将归档：\n" +
						"  会话   " + hit.id + "\n" +
						"  工作区 " + hit.workspace + "\n" +
						"  体积   " + mb + " MB\n" +
						"  目录   " + hit.dir + "\n" +
						"  ⚠ 宿主可能清理符合条件的工作树；强制停工只请求停止，后台工作可能尚未结束。\n\n" +
						"确认无误后，去掉 dryRun 再调用一次。"
					);
				}

				const registry = ctx.workspaceRegistry;
				if (!registry || typeof registry.archiveSession !== "function") {
					return "宿主没有 workspaceRegistry.archiveSession，无法安全标记归档；未搬动任何文件。";
				}

				try {
					await registry.archiveSession(
						hit.id,
						args?.stopActivity === true ? { stopActivity: true } : {},
					);
				} catch (e) {
					return (
						"标记归档失败：" +
						message(e) +
						"\n如果它正在跑，确认要停就加 stopActivity=true 再来一次。"
					);
				}

				// 标记已落盘，立刻扫一轮把文件搬走，不等 20 秒轮询。
				try {
					await sweep();
				} catch {}

				const moved = listArchivedSessions(root).find((x) => x.id === hit.id);
				if (moved?.movePending) return "已在 DSH 标记归档，但搬移尚未完成；清单保留了待处理记录，请稍后核对。";
				if (moved) {
					const projectionPath = path.join(home, "storages", "session_projcache", "sessions", hit.id + ".json");
					const projection = fs.existsSync(projectionPath)
						? "投影文件仍在加载路径，未确认搬移。"
						: "投影文件不在加载路径；当前进程内存不会因此立即释放。";
					return (
						"已归档并搬走日志：" + hit.id + "\n" +
						"  工作区 " + hit.workspace + "\n" +
						"  体积   " + mb + " MB\n" +
						"  目录   " + moved.dir + "\n" +
						"  归属   " + (moved.wsPath ? "已记录 " + moved.wsPath : "未取到（宿主没给），还原时可能挂不回工作区") + "\n" +
						"  投影   " + projection + "\n" +
					"  ✓ 搬移期间持有宿主会话写所有权，并等待投影写链落盘。"
					);
				}

				return (
					"已在 DSH 里标记归档：" + hit.id + "\n" +
					"文件这次没搬（归档开关关闭或扫描跳过）。后台扫描会在下次运行时搬走；" +
					"也可以用 archive_list 复查。"
				);
			},
		};

		const restoreTool = {
			name: "archive_restore",
			description:
				"还原一个已归档的会话：把日志目录与投影记录搬回 .dsh，撤销 DSH 的归档标记，并清掉清单条目。会话 ID 或唯一片段都可以；dryRun 只报告不动作。",
			parameters: {
				session: { type: "string", required: true, description: "会话 ID 或其唯一片段。" },
				dryRun: {
					type: "boolean",
					description: "可选。为 true 时只报告将还原到哪个目录，不做任何改动。",
				},
			},
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{ type: "text", text: String(value) }],
			},
			async execute(args) {
				const root = archiveRoot(read(config, "archiveRoot", ""));
				let hit;
				try { hit = findArchivedSession(root, args?.session); }
				catch (error) { return message(error); }
				if (!hit) {
					return "归档区里没有这个会话：" + args?.session + "\n先用 archive_list 看看有哪些。";
				}
				if (hit.movePending) return "该会话有未完成的搬移，拒绝还原；请先核对清单状态。";
				if (hit.sessionId && hit.sessionId !== hit.id) return "清单中的会话 ID 与宿主 ID 不一致，拒绝还原；请先核对原始身份。";

				// 找到承载它的那份清单（批次目录或顶层）
				let owner = null;
				for (const { dir, manifest } of listManifests(root)) {
					const entry = (manifest.sessions || []).find((s) => s.id === hit.id);
					if (entry) {
						owner = { dir, manifest, entry };
						break;
					}
				}

				if (!owner) return "无法确认归档清单，未搬动任何文件。";
				const home = dshHome();
				const projectionFile = (hit.sessionId || hit.id) + ".json";
				const projFiles = (owner.manifest.projcache || []).filter((p) => p && p.file === projectionFile);
				const otherProjections = listManifests(root).some(({ dir, manifest }) =>
					path.resolve(dir) !== path.resolve(owner.dir) && (manifest.projcache || []).some((p) => p && p.file === projectionFile));
				if (otherProjections) return "会话日志与投影分布在不同清单，拒绝部分还原；请先核对归档批次。";

				const sessionsRoot = path.join(home, "sessions");
				const original = owner.entry.from || "";
				// 清单可编辑；明确记录的非法原路径不能静默换成另一个位置。
				if (original && (typeof original !== "string" || !path.isAbsolute(original) || !isInside(sessionsRoot, original))) {
					return "拒绝：清单中的原路径不在 .dsh/sessions 内。";
				}
				const target = original || path.join(sessionsRoot, hit.workspace, hit.id);
				if (!isInside(sessionsRoot, target) || path.resolve(target) === path.resolve(sessionsRoot) ||
					!isInside(root, hit.dir) || path.resolve(hit.dir) === path.resolve(root)) {
					return "拒绝：归档来源或还原目标不在允许的目录内。";
				}
				const bytes = fs.existsSync(hit.dir) ? dirSize(hit.dir) : hit.bytes;
				const mb = (bytes / 1048576).toFixed(1);

				if (args?.dryRun === true) {
					return (
						"将还原：\n" +
						"  会话   " + hit.id + "\n" +
						"  工作区 " + hit.workspace + "\n" +
						"  体积   " + mb + " MB\n" +
						"  来源   " + hit.dir + "\n" +
						"  去向   " + target + "\n" +
						"  投影   " + projFiles.length + " 个记录\n" +
						"  清单   " + (owner ? owner.dir : "(找不到，只搬文件)") + "\n\n" +
						"确认无误后，去掉 dryRun 再调用一次。"
					);
				}

				if (restoring.has(hit.id)) return "该会话正在还原，请等待当前操作结束。";
				restoring.add(hit.id);
				try {
					const projectionRoot = path.join(home, "storages", "session_projcache", "sessions");
					const expected = [{ kind: "logs", from: hit.dir, to: target }];
					for (const p of projFiles) {
						if (typeof p.to !== "string" || !p.to || typeof p.from !== "string" || !path.isAbsolute(p.from)) {
							return "投影清单缺少可靠的来源或目标，未搬动任何文件。";
						}
						const from = path.isAbsolute(p.to) ? p.to : path.join(owner.dir, p.to);
						if (!isInside(root, from) || path.resolve(from) === path.resolve(root) ||
							!isInside(projectionRoot, p.from) || path.resolve(p.from) === path.resolve(projectionRoot)) {
							return "拒绝：投影来源或目标不在允许的目录内。";
						}
						expected.push({ kind: "projection", from, to: p.from });
					}
					const key = (value) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
					if (new Set(expected.map((item) => key(item.from))).size !== expected.length ||
						new Set(expected.map((item) => key(item.to))).size !== expected.length) {
						return "投影清单含重复路径，未搬动任何文件。";
					}
					let journal = owner.entry.restorePending;
					if (!journal) {
						for (const item of expected) {
							if (!fs.existsSync(item.from)) return "归档来源不存在，清单已保留：" + item.from;
							if (fs.existsSync(item.to)) return "目标位置已经存在，未覆盖；请先核对：" + item.to;
						}
						journal = { version: 1, moves: expected.map((item) => ({ ...item, digest: fingerprint(item.from) })) };
						owner.entry.restorePending = journal;
						writeManifest(owner.dir, owner.manifest);
					} else if (journal.version !== 1 || !Array.isArray(journal.moves) || journal.moves.length !== expected.length ||
						journal.moves.some((item, index) => !item || item.kind !== expected[index].kind ||
							key(item.from) !== key(expected[index].from) || key(item.to) !== key(expected[index].to) ||
							!/^[0-9a-f]{64}$/.test(item.digest || ""))) {
						return "还原记录与当前清单不一致，拒绝猜测；原清单已保留。";
					}

					function sameProjectionLink(item) {
						if (item.kind !== "projection") return false;
						const a = fs.lstatSync(item.from), b = fs.lstatSync(item.to);
						return a.isFile() && b.isFile() && a.ino && a.ino === b.ino && a.dev === b.dev;
					}
					for (const item of journal.moves) {
						const source = fs.existsSync(item.from), destination = fs.existsSync(item.to);
						if (source && destination && !sameProjectionLink(item)) return "还原来源和目标同时存在，清单已保留，请先人工核对：" + item.to;
						if (!source && !destination) return "还原来源和目标都不存在，清单已保留：" + item.from;
						const current = source ? item.from : item.to;
						if (fingerprint(current) !== item.digest) return "还原内容已变化，清单已保留，请先人工核对：" + current;
					}
					for (const item of journal.moves) {
						if (!fs.existsSync(item.from)) continue;
						if (fs.existsSync(item.to)) {
							if (sameProjectionLink(item) && fingerprint(item.from) === item.digest) { fs.unlinkSync(item.from); continue; }
							return "目标位置在还原时出现，未覆盖；清单已保留：" + item.to;
						}
						fs.mkdirSync(path.dirname(item.to), { recursive: true });
						if (item.kind === "projection") {
							// 硬链接以独占方式占位，避免 rename 覆盖并发出现的目标文件。
							if (!fs.lstatSync(item.from).isFile()) return "投影不是普通文件，清单已保留。";
							fs.linkSync(item.from, item.to);
							fs.unlinkSync(item.from);
						} else {
							fs.renameSync(item.from, item.to);
						}
					}
					for (const item of journal.moves) {
						if (!fs.existsSync(item.to) || fingerprint(item.to) !== item.digest) {
							return "还原后内容校验失败，清单已保留，请人工核对：" + item.to;
						}
					}
					const registry = ctx.workspaceRegistry;
					const cleared = await clearArchiveMark(registry, hit.sessionId || hit.id);
					if (!cleared.ok) return "文件已搬回，但归档标记未确认撤销（" + cleared.detail + "）；清单和还原记录已保留，可重试。";
					const accounted = await ensureWorkspaceAccounted(registry, hit);
					if (accounted.startsWith("⚠")) {
						const next = hit.wsPath ? "确认工作区可用后可重试。" : "旧清单缺少工作区路径，重试无法自行补齐；请先人工核对归属。";
						return "文件已搬回、归档标记已撤销，但" + accounted + "；清单和还原记录已保留。" + next;
					}
					const updated = { ...owner.manifest,
						sessions: (owner.manifest.sessions || []).filter((s) => s.id !== hit.id),
						projcache: (owner.manifest.projcache || []).filter((p) => !projFiles.includes(p)) };
					const indexWarning = writeManifest(owner.dir, updated);
					return "已还原：" + hit.id + "\n" +
						"  工作区 " + hit.workspace + "\n" +
						"  体积   " + mb + " MB\n" +
						"  目录   " + target + "\n" +
						"  投影   " + projFiles.length + "/" + projFiles.length + " 个已搬回\n" +
						"  清单   已清理\n" +
						"  归属   " + accounted + "\n" +
						"  DSH 归档标记已撤销。" + (indexWarning ? "\n  ⚠ " + indexWarning : "");
				} catch (error) {
					return "还原未完成：" + message(error) + "。未主动清理原清单；请用同一完整 ID 重试，或先核对冲突路径。";
				} finally {
					restoring.delete(hit.id);
				}
			},
		};

		// 清单由扫描与多个工具共享；跨 await 的修改必须持同一实例锁，不能拿旧快照覆盖新条目。
		for (const tool of [deleteTool, restoreTool]) {
			const execute = tool.execute;
			tool.execute = async (...args) => {
				if (manifestBusy || sweeping) return "另一个归档操作正在修改清单，请稍后重试。";
				manifestBusy = true;
				let lock = null;
				try {
					const root = archiveRoot(read(config, "archiveRoot", ""));
					lock = await acquireArchiveLock(root, { waitMs: 1500 });
					if (!lock) return "另一个进程正在修改归档清单，请稍后重试。";
					return await execute(...args);
				} finally {
					lock?.release();
					manifestBusy = false;
				}
			};
		}

		const definitions = [listTool, readTool, deleteTool, archiveTool, restoreTool].map((definition) =>
			normalizeToolDefinition(definition, defineTool),
		);
		ctx.effect(() => {
			const disposers = [];
			for (const definition of definitions) {
				try {
					disposers.push(tools.register(definition));
					diag("registered " + definition.name);
				} catch (e) {
					log("warn", "注册 " + definition.name + " 失败：" + message(e));
					diag("register failed " + definition.name + ": " + message(e));
				}
			}
			return () => {
				for (const dispose of disposers) {
					try {
						if (typeof dispose === "function") dispose();
					} catch {}
				}
			};
		}, "slumber-pavilion: archive tools");
		log(
			"info",
			"读取工具已注册：archive_list / archive_read / archive_session / archive_restore / archive_delete（" +
				(defineTool ? "defineTool" : "本地兜底定义") +
				"）",
		);
	} catch (e) {
		log("warn", "读取工具注册失败: " + message(e));
		diag("registration block failed: " + message(e));
	}
}
