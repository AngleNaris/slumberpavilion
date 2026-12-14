# 沉眠阁 · slumberpavilion

把 DSH 里「已归档」的会话**真正搬出加载路径**，并内置读取归档内容的能力。

沉眠阁保持极简、免配置：安装并加载后即可使用，不提供独立的用户配置界面，也不需要用户设置参数。
**自动搬移是插件的设计行为**：加载约 15 秒后首次扫描，后台按 20 秒间隔检查归档列表，
把可识别的已归档会话日志目录和投影记录从 `~/.dsh` 移至 `~/DSH-Archive`；使用 `DSH_HOME`
的宿主则从该目录读取。搬移保留原文和还原清单；`archive_delete` 是单独的永久删除操作，
**不可恢复，工具调用没有二次确认**。

## 它为什么需要存在

DSH 的「归档」只是一个标签，写进 `storages/workspace.json` 的 `archivedSessionIds`。
官方 `archived-session-gate` 的原话是：

> an archived Session ... must not run a model step until it is restored.

它拦的是**能不能跑**，不是**占不占地方**。归档之后：

- 会话日志仍留在 `.dsh/sessions/<工作区>/<会话id>/`
- 投影记录仍留在 `.dsh/storages/session_projcache/sessions/<id>.json`

而 `session_projcache` 用的是 JSON 存储后端，官方注释写明「读写共享存储域内一致的内存状态」——
**全部记录常驻内存**。实测：2395 条记录 / 169.5 MB JSON，其中 126 条已归档的占 40.8 MB（24.1%），
而它们只占条目数的 5%。归档的大多是长篇会话，正是最占地方的那批。

本插件做三件事：

1. 每隔一段时间检查 `archivedSessionIds`，发现新归档的会话
2. 把它的日志目录与投影记录**移动**到 `~/DSH-Archive`（不是删除）
3. `manifest.json` 记下来源与去向，提供还原工具；冲突或缺失信息时需先核对

### 0.1.5 并发与交接边界修复

- 按精确会话 ID 匹配；片段命中多条时拒绝，完整 UUID 不会回退到另一种前缀写法。旧清单的 `id` 与 `sessionId` 不一致时拒绝还原或删除，需先核实身份。
- 读取最高规范日志代次，不拼接历史代；混合压缩格式会拒绝，损坏帧会警告。读取内容是**物理原文**，不等于宿主格式迁移和逻辑回放。
- 搬移前记录路径和内容指纹，还原前记录可重试意图；同一插件实例内串行化清单修改。宿主归档集合和磁盘记录不一致时跳过本轮搬移与回退；投影失败、目标冲突、归属未确认及清单写入失败均不应报完整成功。
- 特殊字符编码目录暂不自动搬移，防止把编码目录名误认成另一个会话 ID；旧清单缺工作区路径或日志与投影分属不同批次时需人工核对。
- 搬移日志前通过宿主 `sessionPersistence.open(id, 'write')` 取得跨进程单写者所有权；存在活跃写句柄或会话仍活跃时跳过本轮，稍后重试。写所有权一直持有到日志与投影搬移及清单落盘完成。
- 搬移投影前，在同一 `session_projcache.sessions` 域写链上排队一次无变化更新作为写屏障，等待会话 detach 等已排队 checkpoint 落盘后才移动磁盘文件。
- 清单与文件搬移由归档根目录的跨进程 O_EXCL 锁保护；还原、删除在异步宿主调用期间持续持锁。同机死进程留下的锁按 PID 存活检查回收，其他主机的锁不会按时间猜测回收。
- 所需宿主服务缺失或取得所有权失败时按失败关闭处理：不搬移对应文件，不写入不完整的搬移意图。仍不覆盖外部程序直接改文件、非本插件写入的旧清单或跨主机共享目录的锁竞争。

### 0.1.3 更新

- 归档前记录原工作区路径和宿主使用的会话 ID，还原时补回工作区归属。
- 每次挂回后读取宿主实际公开的会话列表；重启后旧记录被头索引过滤时，对同一 ID 最多补试一次，确认可见才报告成功。不会主动 detach，也不会承诺重启必然恢复。
- 当前会话防护曾按裸 UUID 和 `session-` 前缀保守拦截；0.1.4 候选只在自归档防护中保留这一保守判断，撤销标记不再把两者当作同一 ID。
- 归档读取支持默认的 zstd 日志及关闭压缩时的明文 `.jsonl`。
- 明确内存边界：移动磁盘文件不会清理当前进程的投影缓存，需完全退出并重启 DSH，
  才会按新的加载路径重新建立内存状态。

## 兼容性

- 声明的 DSH 宿主范围为 `>=0.2.1-rc.2 <0.4.0-0`；0.1.5 已核对 **DSH 0.3.0-rc.2** 的 `workspaceRegistry`、`sessionPersistence`、`storageDomain` 与工具接口，并在临时目录做隔离回归；尚未对真实归档执行破坏性端到端还原，范围声明不代表逐版验证。宿主缺少交接所需服务时按失败关闭处理，不搬移对应文件。
- Node.js 要求 `>=22.15.0`，用于读取 zstd 会话日志；桌面版以其内置 Node.js 为准。
- 插件依赖宿主的 `tools`、`workspaceRegistry` 服务，以及 `sessions`、
  `storages/workspace.json` 和 `storages/session_projcache/sessions` 的内部布局。
  宿主改变这些接口或文件布局时，需要重新验证兼容性。
- `package.json` 在 `dsh.engines.dsh` 声明宿主范围，并在顶层 `engines.dsh` 保留同值，
  供兼容读取使用；这两处都是发布元数据，无需用户配置。

## 安装

在 DSH 插件商店安装沉眠阁并由宿主加载即可，无需填写配置或修改插件参数。
手动集成到 profile 时，在该 profile 目录安装 npm 包：

```bash
npm install slumberpavilion
```

然后在 profile 的 `package.json` 里把包装进 bundles：

```json
"dependencies": {
  "slumberpavilion": "^0.1.5"
},
"dsh": {
  "profile": {
    "bundles": [
      "...",
      "slumberpavilion"
    ]
  }
}
```

重启 DSH。本地开发时可以用 `file:` 依赖 + 一条符号链接代替 npm 安装：

```bash
ln -s ../plugins/slumberpavilion ~/.dsh/profiles/desktop/node_modules/slumberpavilion
```

## 安装后的行为

归档搬移默认自动进行，无需额外启用。插件只搬移已被 DSH 标记为归档的会话，
不会由后台扫描主动归档普通会话。`~/DSH-Archive/manifest.json` 记录原路径与归档路径，
可通过 `archive_list` 查看，再用 `archive_read` 读取或 `archive_restore` 搬回。

源码中的 `Config` schema 与 `cordis.patch.yml` 参数用于 Cordis 宿主装配、内部实现和测试，
并不代表本插件提供了用户设置界面。`volatile` 是宿主侧参数的标记，不是要求用户修改参数。
内部日志搬移与投影搬移逻辑分别判断，默认都会执行；正常使用无需选择或调整它们。

## 读取归档

### 方式一：命令行（不依赖 DSH，随时可用）

```bash
node lib/cli.js list 20
node lib/cli.js read f8ab825e 上下文压缩 50
node lib/cli.js info f8ab825e
```

### 方式二：Agent 工具

注册五个工具，对话里可直接调用：

| 工具 | 作用 |
|---|---|
| `archive_list` | 列出归档会话（按体积降序） |
| `archive_read` | 读一个归档会话；`keyword` 过滤、`compact` 只留对话轮次、`maxChars` 逐条截断 |
| `archive_session` | **执行归档**：标记 + 立刻搬走，不用等后台扫描；先 `dryRun=true` 看清目标 |
| `archive_restore` | **还原归档**：搬回 `.dsh`、撤销归档标记、清清单；同样支持 `dryRun` |
| `archive_delete` | **永久删除**一个归档会话（日志 + 投影文件 + 清单条目）：**不可恢复，且工具调用没有二次确认**；调用前务必先跑 `dryRun=true` |

`archive_session` 走的是宿主的 `ctx.workspaceRegistry.archiveSession()`，所以归档状态
是 DSH 自己写进 `workspace.json` 的，不靠手改文件；标记落盘后插件立刻 `sweep()` 一轮，
把日志与投影搬进归档区，返回里会报出最终目录。

- 只认唯一命中：ID 或片段模糊命中多条时**拒绝执行**并列出候选，免得搬错会话。
- 活跃会话默认拒绝（`WorkspaceActiveSessionError`）；确认要归档正在跑的会话，加 `stopActivity=true`。宿主只会**请求**停止工作；写句柄尚未释放或会话仍活跃时，自动搬移会跳过并在后续扫描重试。
- 拒绝归档「正在执行这条工具的那个会话」，不然等于自断。

`archive_restore` 是它的逆操作，顺序是「搬文件 → 撤销归档标记 → 检查并补回工作区归属 → 清清单」：

- 目标位置已有同名目录时**拒绝**，让你先确认是不是重复还原。
- 清单里记着原始的 `from`，还原优先搬回原位；没有记录时退回
  `.dsh/sessions/<工作区>/<会话 ID>`。
- 投影记录（`projcache`）跟着一起搬回；目标已存在的不覆盖。宿主运行中的内存缓存不会因搬文件而热刷新。
- 新清单记录原工作区路径与宿主会话 ID；若宿主已剔除该会话，调用 `attachSession()` 补回归属。
- 旧批次缺少归属元数据、原工作区已移除或宿主拒绝挂回时，会单独警告；文件搬回不等于已恢复列表可见性，重启也不保证能补回已丢失的归属。
- 撤销标记或确认归属失败时，文件可能已部分搬回；清单与还原意图会保留，返回会说明当前状态。条件恢复后可按完整 ID 重试；旧清单缺少工作区路径时，反复重试不能自行补齐，需人工核实。

这层曾经整个是哑的，原因是三个叠在一起的问题，现在都修了：

1. **没有声明 `inject`**。Cordis 里不 `export const inject = ["tools"]` 就读不了
   `ctx.tools`，一读抛 `cannot get property "tools" without inject`；原来的代码把这句
   写在 `try` 里，异常被吞掉，只剩一条 warn，工具永远静默缺席。
2. **`await import("@deepseek-ai/dsh-tools")` 解析不到**。这个包只随宿主打包在
   `app.asar` 里，profile 的 `node_modules` 没有它，Node 的 ESM 解析器又不认 asar。
   改用 `createRequire(import.meta.url)`（Electron 主进程认得 asar 路径），同步取。
3. **工具定义形状不对**。`defineTool` 收的是「属性表」，必填用 `required: true` 标在
   属性上；`output.render(args, value)` 必须返回 `ContentBlock[]`。原来传的是完整
   JSON Schema、`render` 直接返回字符串。

取不到 `defineTool` 时还有一层本地兜底：`normalizeToolDefinition()` 自己把属性表
展开成完整 JSON Schema，所以换机器/换宿主也不会两头空。

> 排障：插件往 `%TEMP%\slumber-pavilion-diag.log` 记一行 apply、一行
> defineTool 是否取到、每个工具是否注册成功。改了代码重载插件后先看这个文件。

## 还原

两种方式，效果一样：

- 对话里 `archive_restore`（推荐）：搬文件、撤销标记、清清单一次做完，先跑 `dryRun` 看目标。
- 当工具报告清单身份不一致、跨批次投影或缺少归属信息时，先停止相关写入并核对备份、原始会话与清单；不要把手工编辑清单当作通用恢复步骤。

## 已知边界

- **扫描只处理「已归档」的会话**。归档标记由 DSH 写；`archive_session` 只是替你把这个
  标记写进去，然后立刻搬文件。
- 移动后 `workspace.json` 里的 `archivedSessionIds` 不会清理，指向一个不存在的会话。
  实测这不影响启动（列表按投影记录渲染，记录没了就不显示）。
- 若宿主重新生成同一会话的投影，而清单仍标记该投影已搬走，后台不会因此自动覆盖或再次搬走新文件；需单独核对。
- 「已搬过」的判据覆盖**顶层与各批次目录**的 `manifest.json`。早先只读顶层那份，老批次
  条目会被当成没搬过、每轮空转一次；现在不会了。
- `archive_session` 只认磁盘上还在 `.dsh/sessions` 里的会话；只剩归档副本的请用
  `archive_list` / `archive_read`。

## 为什么解压要手写

DSH 的 `session.v4.jsonl.zstd` 是**多帧** zstd（边写边追加，每追加一次一个独立帧）。
Node 的 `zstdDecompressSync` 和 `createZstdDecompress` 都只解第一帧就收工——
实测 1.1 MB 只解出 285 字节，恰好是会话头。

所以 `reader.js` 按帧魔数 `28 B5 2F FD` 切开逐个解，切错就往后找下一个魔数重试。
实测那个 60.6 MB 的会话：**31,528 帧，56,701 行，零失败**，压缩比约 ×3.8。

## License

MIT
