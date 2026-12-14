# 宿主契约：子智能体与档位自调注入面

契约基线 devDep `0.3.0-rc.1`（差异见 `drift.md`）。

## 子智能体路由：`agent/request` 与 `agent.model.select()`

- **老宿主**：`agent/request` 是路由唯一可写处。瀑布（`DSH/packages/core/agent/src/runtime-types.ts`）：`'agent/request'(this: Scoped<Agent>, payload: { agent; turn; step; signal }, next)`；派发器把 `payload.agent` 覆盖为运行期 Agent。种子配置被 `deepFreeze(structuredClone(...))`（`agent-loop/src/agent.ts` 的 `prepareRequest`）⇒ 中间件只能返回新对象；`next()` 返回本次请求实际生效的 `LlmCallConfig`。本仓 `{ prepend: true }` 钉最外层，`await next()` 后整条覆盖。
- **新宿主（0.2.3-alpha.2 起）**：`preStep` 在 step 准备时捕获 selection，`prepareRequest` 再改 provider/model/effort 会抛 `agent/request proposed ... after step preparation fixed ...; use agent.model.select() before step preparation`（alpha.4 `agent-loop/src/agent.ts:617-622`）。路由必须走 `agent.model.select()`；`agent/request` 只允许改 `maxTokens` 等 controls。本仓新宿主路径：`agent/created` 兜首步、`agent/pre-step` 每步兜底、`sessionProjections.onChanged` 在父 `model/selection` 落库时更新直接子 Agent；`agent/request` 只合并预算。跟随父档位时再经 `ctx.llm.resolveModelInfo()` 的 `reasoning.efforts[].id` 吸附到子模型最近的档（父 max、子仅 high/xhigh ⇒ xhigh；等距取更高；未声明则省略 effort）。
- `agent/model.select(selection)`（alpha.2/4 `core/agent/src/model-selection.ts:113-116`）只 append `model/selection`，相等时 no-op；`model.current()` 先读投影 `pending ?? lastUsed`，否则回落 `options`。`agent/created` 在注册后、排队工作释放前串行 await（alpha.4 `AgentFactory`），故 created 里 select 能赶在首步前。
- **scope 与 prepend**：全局覆盖靠 scope 过滤器（`scopeOf(ctx) === undefined` 全局收事件）⇒ 插件根 ctx 单个监听覆盖全部 Agent。`ctx.on` 的 `prepend` 选项：钩子表全局一张按注册先后排（outermost-first）⇒ HMR 重载后仍钉最外层。
- `agents` 服务（`DSH/packages/core/agent/src/index.ts`）：`get(id)` 返回**富面 Agent**（含 `options / session / model / ctx`）；`list()` 返回全部 Agent（alpha.2/4 均有）。`@deepseek-ai/dsh-agent/types` 子路径只导出精简 `{ id }`，必须包根导入。**本仓不引该包**（包根类型顶掉浏览器半 `ctx.sessions`，见 `imports.md`），在 `src/subagent.ts` 复制只读的 `session.header` / `requestHeader()` / `options` / `model`，经子 fiber 注入。
- 会话头与请求头（`DSH/packages/core/session/src/{types,index}.ts`）：`SessionHeader{ id; parentSession?; origin?: 'subagent' }`；`requestHeader(): EpochHeader{ config; adapterDefaults?; tools?; system? } | undefined`——只反映父已发过的请求。`adapterDefaults?.reasoningEffort === true` 表示档位是适配器默认值、本仓视为「未选」。
- 父会话待生效选择：服务名 `sessionProjections`。`0.3.0` 删掉了服务级 `stateOf`，改 `getProjections(session, keys?)` 返回 `{ asOfSeq, values, meta }`（`snapshot` 是 deprecated 别名）；`values.modelSelection` 的 wire 视图是 `{ lastUsed, next }`，`next = pending ?? lastUsed` 即「父下一次请求该用的路由」：UI 每次选择落 `model/selection` 事件置位，匹配请求头落库后清空。`onChanged(listener)` 按每个变化的投影单元回调 `(session, key, value, seq)`，用于新宿主即时更新子 Agent。本仓不引该包类型，只在 `src/subagent.ts` 本地声明返回面；读取按存在性分派——老宿主 `stateOf(session, 'modelSelection')` 取 `pending`，新宿主 `getProjections(session, ['modelSelection']).values.modelSelection?.next`。
- 「允许 Agent 为子智能体选择模型」（服务名 `subagentModelSelection`）：alpha.2/4 只有 `allowedRoutes()`——返回数组=开启、`undefined`=关闭、`enabled && allowedModels.length === 0` 抛 `INVALID_MODEL_SELECTION_SETTINGS`；alpha.4 另有 `defaultRoute()`。老宿主只有 `current()`。本仓按 `allowedRoutes` 是否存在分派，空授权表抛错按开启处理。四服务（`agents` / `sessionProjections` / `subagentModelSelection` / `llm`）全就绪才注册监听。
- 死路备忘：改宿主 `subagentModelSelection` schema（strict 对象）；拦截 `llm/stream` 瀑布（绕过授权校验且与 session log 请求头失步）；`Config.agentOptions`（第三方拿不到别的 fiber 的 config 引用）；给 fork 子智能体开路由选择（宿主刻意不给：路由变更丢失继承前缀的 KV-Cache 复用）。

## 档位自调：四个服务

四服务（连同投影）由 `installSelfTune` 经 `ctx.inject` 子 fiber 统一声明（全就绪才执行，缺席 PENDING 静默）。下列只记服务契约，实现契约全部复制在 `src/self-tune.ts`。

- **`tools`**（`DSH/packages/core/tools/src/index.ts`）：`register(definition)` 返回同步 disposer，同名重复注册抛错。`definition`：`name / description（必填）/ parameters / output{ schema; render } / execute(args, exec)`——**register 不做参数校验**，信任边界在工具自己；`exec` 给 `signal` 与 `agent?`。`execute` 抛错的宿主处置未确认，故本仓按「可能不捕获」防御：读宿主投影/请求头失败归 `undefined`、工具回 `no-route`，不让异常冒泡出 `execute`。
- **`systemPrompt`**（`DSH/packages/core/system-prompt/src/index.ts`）：`section({ name, order, text })`，重名抛错；宿主 order 序列 `MCP_SERVERS=3100`、`TOOLS_SDK=5000`，本插件用 `order: 3200` 落位其间。
- **`sessionController.selectModel`**（`@deepseek-ai/dsh-api-session-controller` 的 `src/types/commands.ts`）：会话级模型选择生效——与 UI 选择器同一链路（落 `model/selection` 成投影 `pending`），返回值带 `{ selected }`；失败**抛 `RemoteError`**（子智能体持有会话 `session/agent-busy`、模型不支持所选档位 `session/model-unavailable`），本仓文案原样透传。
- **`sessionProjections`**：同上一节，自调的查询侧按同一条路由回落链取当前路由。

## credentials：凭据状态面

- `ctx.credentials` 在 `src/index.ts` 的 `inject` 里作顶级依赖（与 `settings` / `llm` 并列），不用 `ctx.get`：宿主基础配置无条件挂载它 ⇒ 缺失即异常部署，PENDING 暴露好过静默降级。
- `describe(ref): Promise<CredentialInfo{ configured; source?; writable }>`：按引用名描述、**永不回值**；解析分层 进程环境 → provider 存储 → `.env`，空值视为未配置。本仓只读 `configured`。判定口径与宿主模型页 `hasProviderApiKey` 同源（settingsNs 段沿 settingsPath 取 profile → `apiKeyEnv` → `describe().configured`）。
- `credentialRef(value)`（**值导入**）：裸字符串品牌化，语法外（POSIX 标识符）抛 `TypeError` ⇒ 调用前须过 `isCredentialRefName` 预检（同包值导出、不抛）；本仓语法外引用名一律放行不隐藏。
- 官方适配器默认引用名：`llm-deepseek-api-key` 的 `Config.apiKeyEnv` 默认 `"DEEPSEEK_API_KEY"`（volatile）⇒ 段缺该字段时本仓判定回退同名常量 `DEFAULT_OFFICIAL_API_KEY_ENV`。
