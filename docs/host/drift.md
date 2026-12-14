# 宿主漂移：观察项与升级检查清单

查阅的宿主源码可能比 devDep 新（`0.3.0-rc.1`）：差异记入「观察项」，**不顺手改代码、不据此升 devDep**（README 支持范围与类型面基线是两件事）。升宿主大版本按「检查清单」逐条过。

## 观察项

- **settings 路径 op 数组下标中间段**：较新版本已支持。本仓按 provider 整段 `set` 在两种语义下都成立；若改用下标写法须先在 devDep 版本实测。
- **平台模块表**：已与 `0.3.0-rc.1` 的 `packages/client/web/src/platform.ts` 逐位比对——宿主表多 `@deepseek-ai/dsh-client-ui-dockkit`，本仓 `CLIENT_EXTERNALS` 只列实际值导入故不含它，无遗漏。升宿主时仍逐位比对。
- **官方 provider 的 `models` 有默认兜底**（`llm-deepseek` 的 `.default(DEFAULT_MODELS)`）：清空配置来隐藏它实测不生效，故本仓拦目录生成链路。该兜底若被去掉，这条观察可撤。
- **`NODE_EXTERNALS` 含 `@deepseek-ai/dsh-credentials`**：tsdown 默认只外置 dependencies/peerDependencies、devDependencies 会被内联（实测 0.22.14 内联出的 `credentialRef` 与宿主服务面脱钩），故加进 `NODE_EXTERNALS`。升 tsdown 时复核 `lib/index.js` 首行仍是外置 import。
- **pi-ai 适配器的 `listModels` 对未解析凭据改为返回空清单**（alpha.3：rc.2 是直接抛出）：`official-filter` 按 `describe().configured` 判定、不看是否抛，功能不变；`memory.ts` 把「读失败」与「成功但空」分开处理，alpha.3 下未配凭据的自定义提供方记忆被清——按「凭据缺失即用不了模型、删记忆是对的」口径接受。
- **宿主自 `0.2.1-alpha.2` 起原生隐藏「未配密钥的官方 API 组」**：本仓功能保留作老宿主兜底。`deepseek-account` 自带登录门，宿主凭据判定显式跳过它 ⇒ **不得加进 `HIDDEN_OFFICIAL_PROVIDERS`**。
- **`Pill` 的形态由 `onClick` 是否存在决定**（无则静态 `span`、有则 `button`；无 `:disabled` 规则）⇒ 卡片「恒定展示行」用「不传 `onClick`」表达不可操作态，置灰走本地 `.dsh-mf-pillLocked`。
- **「经典设置」依赖宿主两件事**：账号包服务缺席则 fiber PENDING、不认领 `settings.launcher`，侧栏底显示外壳自己的回退触发器（本仓复刻的正是它）；以及遮蔽规则（`priority` 升序、最小者渲染；`registrant` = 注册方 fiber 名）。宿主改这两条须复核 `src/client/classic-setting.tsx`。
- **`settings.models.footer` 的 SlotMap 定义在 `dsh-client-ui-settings-models` 而非 ui-settings**——搜 slot 定义时别只搜后者。
- **`settings.plugins.tab` 已删除（`0.2.2-rc.3` 起）**：宿主把插件设置页迁到 `settings.section`，`@deepseek-ai/dsh-client-ui-settings-plugins` 包一并移除。本仓按新席位注册，并保留「插件详情页」的两张卡（bundle / row config）；分区在插件页的抑制规则见 `client.md`。
- **`uiSession.sessionStatus` 是独立服务（`0.3.0` 起）**：`UiSession` 不再自带状态表，改由 `@deepseek-ai/dsh-client-ui-session-status` 的 `UiSessionStatus` 提供（`super(ctx, 'uiSession.sessionStatus')`，web-app `cordis.patch.yml` 默认装）。读法 `getSnapshot()/subscribe()`；`SessionStatus` 字段 `running / pendingInteraction / completionUnread / completionFailed`。本仓 `back-to-chat.tsx` 经子 fiber `child.get('uiSession.sessionStatus')` 取本地 `SessionStatusTable` 最小面。
- **`sessionProjections.stateOf` 已删（`0.3.0` 起）**：改 `getProjections(session, keys?) → { asOfSeq, values, meta }`，wire `modelSelection = { lastUsed, next }`（`next = pending ?? lastUsed`）。本仓 `src/subagent.ts` 按 `stateOf` / `getProjections` 存在性分派。
- **`ConfigFormSnapshot.mode` 已删（`0.3.0` 起）**：宿主快照只剩 `status / value / base / user / revision / writable`，本仓本地快照同形。
- **`ModelProviderGroup` 迁移（`0.3.0` 起）**：由 `@deepseek-ai/dsh-api-settings-controller/types` 导出，`api-session-controller/types` 不再导出。本仓 `effort.ts` 与 `test/effort.test.ts` 改引新包。
- **`agent/request` 自 `0.2.3-alpha.2` 起只允许改 controls**：step 准备先固定 `selection`，`agent/request` 改 provider/model/reasoningEffort 会抛 `... use agent.model.select() before step preparation`（`0.3.0-rc.1` 未变）：路由改写走 `agent.model.select()`，保留给老宿主的 request 路径按 `allowedRoutes` 是否存在分派。
- **`subagentModelSelection` 自 `0.2.3-alpha.2` 起只有 `allowedRoutes()`**（`0.3.0-rc.1` 同；另有 `defaultRoute()`），不再有 `current()`；空授权表抛 `INVALID_MODEL_SELECTION_SETTINGS`。本仓按 `allowedRoutes()` 优先、`current()` 兜底。
- **`agent/pre-step` 与 `agent/created` 的先后语义**：`preStep()` 先捕获 `selection` 再发瀑布，故 pre-step 内 `model.select()` 只影响下一步；`agent/created` 在排队工作释放前串行 await，可在首步前 select（`0.3.0-rc.1` 同）。
- **`sessionProjections.onChanged`**：每个变化的投影单元回调 `(session, key, value, seq)`，可在父 `model/selection` 落库时更新子 Agent（`0.3.0-rc.1` 同）。
- **官方模型卡片按打开时的 settings revision 校验写回**：`ProviderEditor` 把 `namespace.revision` 钉进 `useState`，只有自己的写成功才更新；任何外部写 `llm-pi-ai` 都会让卡片下一次保存回 `conflict`。插件在没有模型页租约时自动填充即触发该冲突；现以 `settings.models.footer` 隐藏 reporter 的 60 秒租约暂停填充，租约协议见 `src/rpc.ts` 的 `ENDPOINT_MODELS_EDITING`。
- **`ctx.llm.resolveModelInfo()` 的 `reasoning.efforts[].id` 是模型声明档位**（`0.3.0-rc.1` 同形）：跟随时用它把父档位吸附到子模型最近档；未声明 `reasoning` 时省略 effort。

## 升级检查清单

### 打包与模块表

- 逐位比对 `BROWSER_HOST_BASELINE`（`eslint.config.ts`）与 `CLIENT_EXTERNALS`（`scripts/build-externals.mjs`）同宿主 `platform.ts`（已比对 `0.3.0-rc.1`：宿主表含 `dockkit`；本仓只列实际值导入，无遗漏）。
- 复核 `lib/index.js` 首行仍是外置 import。

### 类型与符号

- 对所有宿主类型导入跑 typecheck（`0.3.0-rc.1` 已过）；**值导入的符号漂移 typecheck 抓不到**，须人工比对 `@deepseek-ai/dsh-client-ui-primitives` 用到的全部符号。
- 逐字段比对 `TerminalBlockLabels`（`0.3.0-rc.1` 已含必填 `commandLine`，交集声明已撤）。
- 复核 `@deepseek-ai/dsh-session` 包根与 `@deepseek-ai/dsh-api-session-controller/client` 对 `Context.sessions` 的声明合并是否仍冲突（`0.3.0-rc.1` 未解，保留 `imports.md` 的契约复制）。
- 复核 `settings.section` 的 SlotMap 定义、owner props（`close()`）与 `SlotLabel` 形态未变。
- 复核 `uiSession.sessionStatus` 服务名、`SessionStatus` 字段，以及 `ui-session-status` 是否仍在 web-app 的 `cordis.patch.yml` 默认行。
- 复核 `ModelProviderGroup` / `ModelSelection` 的导出包是否又迁移。

### 运行时面

- 复核 `uiWorkspace.openSession` 仍是换 `mainView` 的唯一入口（`UiWorkspaceService.mainReference` 是私有字段）。
- 复核适配器是否仍兑现 `options.signal`（超时两级硬闸靠它传中止）。
- 复核 `ctx.sessions.binding()`（返回 `undefined`）与 `ctx.modelDirectories.directoryFor()`（抛错）的失败契约，互换会让记忆链路 try/catch 失准。

### LLM

- 复核 `classifyPiAiError` 的文案正则（它决定 `TRANSPORT` / `STREAM_CLOSED` 的归一化来源）；码清单见 `literals.md`。

### slots / locale

- 复核七个 slot key、`rowConfigKey` 拼接、`PropsLocale`（`t` 只在声明 `locale:` 时上 props）；另复核 `settings.launcher` 的遮蔽规则与 `registrant` 盖名方式。
- 复核 `settings.section` 的插件页抑制规则（本包已注册 `plugins.bundle.config` / `plugins.row.config`，插件页不应重复出现该分区）。

### 子智能体注入面

- `0.3.0-rc.1`：`agent.model.current()` / `select()` 仍在；`agent/created` 仍在排队工作释放前串行 await；`agent/pre-step` 仍在 `selection` 捕获之后；`sessionProjections.getProjections` / `onChanged` 存在；`allowedRoutes()` 仍以 `undefined` 表示关闭、空授权表抛错；`agents.list()` 仍可枚举全部 Agent；`session.requestHeader()` 仍只反映父已发过的请求。
- 老宿主（`≤0.2.x`，只留 0.38.x 分支）：`agent/request` 仍可 prepend 且种子仍 `deepFreeze`；未打 scope 标签的 ctx 仍全局收事件；`ctx.agents.get()` 仍返回富面 `Agent`；`sessionProjections.stateOf` 的 `modelSelection` 形状与 pending 语义未变；`subagentModelSelection` 缺席/抛错语义未变。

### 档位自调

- `tools.register` definition 形状与 `systemPrompt.section` 形状；`selectModel` 失败仍抛 `RemoteError`；`resolveModelInfo` 返回的 `reasoning` 形状未变。

### 功能专属

- 「隐藏官方API」四条：`llm.listModels` 仍是原型方法；`buildModelCatalog` 仍滤空组；`credentials.describe` 与 `credentialRef` / `isCredentialRefName` 签名未变（已核 `0.3.0-rc.1`）；宿主自 `0.2.1-alpha.2` 起 `discoverModels` 在 `MISSING_CREDENTIAL` 时返回 `[]`（本层据此空转）。
- 宿主版本读取面两条：`pluginPackages.packageOf(specifier, parentURL)` 仍返回带 `version` 的包；`__DSH_BOOT__.release.version` 仍是版本号字符串。任一改形 ⇒ 降级为「版本未知」⇒ 不空转。
- 「本地化推理级别」三条：远程方法仍装成可配置访问器；「方法先于依赖方装载」的同步窗口仍在；档位显示名仍由适配器按 id 现算（宿主若自带本地化词条或渲染插槽，本层可撤）。
