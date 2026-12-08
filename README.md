# dsh-model-fix

DSH[（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 插件：提供更好的模型使用体验，包括但不限于：多种方式填充模型参数、提升模型兼容性、记住推理级别、子智能体实时跟随模型和推理级别、AI 自主调节档位等。

> [!IMPORTANT]
> 如果觉得好用，请给个星哦~
> 你的支持是我继续开发的动力！也能让别人更容易找到这个插件。

> 本插件已在 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 收录，可在 [dsh-market](https://github.com/dsh-market/dsh-market) 中搜索、安装。

插件截图：

![插件管理界面](screenshots/dual.png)

[更多截图](screenshots/)

## 功能

- 开箱即用：启动即以内置缓存填充（离线可用），缓存数据自动保持最新

本插件根据实际需求，提供以下功能：

- 添加了第三方模型，但是不知道推理级别、上下文窗口等参数？【自动填充】按 models.dev 数据补全模型参数（推理级别、上下文窗口、最大输出、图片模态），已有配置不受影响
- 第三方模型参数更新了，却不知道怎么填？【允许更新】自动更新模型参数（已有配置也会更新）
- 上游网关的模型列表变了，配置却还是旧的？【立即更新】先重抓各提供方 `/models` 的声明，再用最新值整片覆盖（有声明用声明，没有的回落 models.dev 目录）；只想刷新数据、不动配置，用「参数来源」里的「刷新数据」
- 手动给模型添加推理级别后，发现请求报错？【禁用`developer`角色】系统提示词改用旧版兼容的`system`角色
- 请求体带 `store` 参数导致报错？【禁用`store`参数】请求体里不再带 `store` 键，兼容不认该参数的端点（如 LiteLLM 代理）
- 某个提供方的模型不想被插件接管？【排除提供方】本插件完全不动（填充、更新、兼容性写入、立即更新、重置推理级别等功能跳过），基本等效于对它关闭插件
- 切换到某个模型后，推理级别重置了，还需要手动再选择一次？【记住推理级别】每模型独立记住上次手动选择的推理级别，切换模型时自动恢复
- 感觉推理级别记忆问题？【清除记忆】关闭「记住推理级别」时询问是否确认清除记忆，可在清除后不保存设置，依然可以继续记忆，但旧记忆已清除
- 新配置的模型也不想自己选推理级别？【默认使用 high】切换模型时，若没有该模型的记忆，且模型提供 `high` 档位，则自动设为 `high`
- 不想已删除的模型还残留推理级别记忆？【忘记已删除模型】删除模型（或提供方）后其记忆随之清除；关闭后不做任何处理，记忆原样保留
- 子智能体启动后还想切换模型与推理级别？【跟随父智能体】子智能体的提供方、模型与推理级别实时同步父智能体（**关闭**「允许 Agent 为子智能体选择模型」时生效）
- 希望 AI 根据任务难度自己选择合适的推理级别？【自主调节档位】AI 可根据任务难度自主调节推理档位
- 没配官方 API 密钥，模型选择器里却挂着一组用不了的官方模型？【隐藏官方API】官方 API 未配置密钥时不在模型选择器中显示（DSH 较新版本已默认隐藏，无需开启）
- 推理级别的名字看着别扭？【本地化推理级别】模型选择器里的推理级别按界面语言显示名称
- 推理级别翻译后对不上原名称？【显示原档位名】在本地化推理级别时，还显示原档位名（如「最大 · Max」），方便对照。
- 自动填充效果不理想，总是填充不上？【尽量匹配】尽量给出一组合适的参数填充，**但无法保证准确**
- 模型 id 带了命名空间前缀（如 `cn:deepseek-v4-pro`）或只有名字对得上，目录里就查不到？【兜底匹配】先剥前导命名空间前缀，再按显示名找；兜底阶段取「逐维多数声明」，凑不出多数就留空，不猜
- 网关自报的档位跟 models.dev 不一致？【上游声明】优先用供应商端点 `GET {baseURL}/models` 自报的档位 / 上下文 / 输出上限 / 模态，端点不声明才看目录；新建 / 修改供应商保存后，密钥入库那一刻会自动补抓一次，不必手点「刷新声明」
- 网关的 `/models` 字段跟别人不一样（magpie 的 `reasoning_levels` + `modalities.input`、OpenRouter 的 `context_length`/`architecture`、LiteLLM 的 `max_input_tokens`、LM Studio 的 `max_context_length`/`capabilities.vision`）？【宽收声明】四维各自按候选表认多种血统：档位多源合并、容量取首个合法值、模态任一为真即真；认不出的键当没声明，回落目录，不猜
- 自动填的值把你手填的覆盖了？【指纹冻结】手改过的字段不再被自动来源改写；「允许更新」只刷新插件自己写过、且现值仍等于指纹的字段
- 某个模型想固定用哪一家提供方的参数？【参数来源】逐模型指定：自动（上游声明 > 目录）/ 只用上游声明 / 目录里某一家，选完即按该来源整体填一次
- 不知道装的是不是最新版？**检查更新**——卡片末尾版本号旁点一下，问 GitHub 要最新 Release，有新版就地给出安装地址（见下）

UI界面还提供了一些额外功能：

- 立即更新：先重抓上游声明，再按最新值整片覆盖一遍（含手改过的字段；上游没声明就用 models.dev 目录值）
- 刷新数据（在「参数来源」弹层里）：一次点击同时重抓 models.dev 目录与各提供方 `/models` 声明，再补一轮填充——目录与声明平时各 6 小时才自动重抓，两者都旧了时用它；**网络不通会在 10 秒内失败退出**，不会把弹层卡住
- 重置推理级别：删除所有模型的推理级别字段（可能触发【自动填充】）
- 恢复备份：回退到插件启动时已存在的模型参数（提供方已删除的不会恢复，已新增的不会删除）
- 验证模型：验证所选模型是否可用（每模型一次最小请求，只读不写配置；不支持的档位可用「探测档位」逐档试出）
- 探测档位：**【最真实】**勾选模型后逐个推理级别试出实际支持的档位（「选择未填充」一键勾好还没填档位的模型）；「自动写入」控制是否把结论写回
- **输入框快捷入口**：聊天输入框工具行常驻「模型优化」入口（点开弹完整配置卡）和「跟随」状态灯（点击即可开关）
- **参数来源**：每个提供方卡片的「添加模型」附近都有入口，弹层里可按模型改来源、看每行当前生效值 / 上游声明 / 现值，支持搜索、只看本提供方、候选过多折叠；自动来源既无声明也无目录命中时标「未命中」，提示手填；入口旁一枚常驻计数按情况说话：`命中 6/6 · 上游声明齐全`（淡绿）、`命中 3/3 · Models.dev 目录匹配`（灰）、混合时 `命中 6/6 · 上游 4 · 目录 2`、有漏时 `命中 5/6 · … · 未命中 1（需手填）`（琥珀）——一眼能看出参数是提供方自己声明的、还是拿 id 去公共目录里匹配来的（本插件不动排除列表里的提供方，整家在排除列表时不显示计数）。弹层顶部常驻一行「目录：N 家提供方 · M 个模型（时间戳）」。括号里是这份目录的取得时刻：缓存取文件修改时间、联网取抓取时间。**目录为空时下拉不会有任何候选**，这行会直接说明，并把读缓存失败的原因写出来；每次打开弹层发现索引为空会当场重读一次磁盘缓存自愈，不必重启
- **悬浮按钮组**：内容区左侧的一组按钮：返回对话、插件图标；「返回对话」按钮会逐级返回到当前会话的「对话」页签
- **经典设置**：侧栏底部恢复为一枚直接的「设置」按钮（遮蔽宿主账号菜单，故意见反馈与登录入口不可见；在【UI 与行为】里关掉即恢复）
- **插件UI相关配置**：【UI 与行为】控制配置插件UI的行为，如设置卡片入口的位置、显示「跟随」状态灯、显示「返回对话」按钮、启用「经典设置」等。
- **检查更新**：卡片末尾版本号旁的一枚小按钮。点一下才查（`api.github.com` 的 `releases/latest`，匿名限 60 次/小时，不轮询、不随卡片挂载自检）；有新版就变成「vX 可用」+「复制安装地址」，复制的是**构建产物 tarball** 的地址（钉在 tag 上、**带 `https://ghfast.top/` 加速前缀**，可直接粘进「设置 → 插件 → 添加插件」），不是仓库地址——仓库里 `lib/` 不入库，装源码会加载失败。想走直连就把前缀去掉。查不到（离线 / 限流 / 被 webview 拦）就退一步直开 Releases 页，不代装、不改 profile

### 可视化设置

- 入口：
  - 「设置」-->「模型」-->「模型参数填充」卡片（卡片默认收起）
  - 「设置」-->「内置插件」-->「模型填充」选项卡-->「模型参数填充」卡片
  - 「插件」-->「已安装插件」-->「模型参数填充」详情页
  - 「插件」-->「已安装插件」-->「模型参数填充」详情页-->「包含的组件」-->「dsh-model-fix」
  - 「输入框」-->「工具栏」-->「模型优化」入口

## 安装

> 以下所有安装方式安装的内容、效果完全相同。

### 方式一：通过插件市场安装（推荐）

> `dsh-market` 插件市场会自动处理本地构建审批、校验和冲突等问题。

直接在插件市场搜索我的用户名：`TikaFlow`，找到「dsh-model-fix」插件，即可安装。

### 方式二：通过 tarball 安装（推荐）

> [!NOTE]
> 已有用户安装/更新其他包时报 `ERR_PNPM_TARBALL_INTEGRITY`，且指出冲突源为本插件时，按以下方式恢复：
>
> **卸载重装**：在「插件」-->「已安装」中卸载本插件，再用方式二的固定版本链接重新安装，装到的即 README 所钉版本。

在 DSH 中，点击「插件」-->「添加插件」，复制以下链接到输入框，完成安装并立即启用：

```txt
https://github.com/Meepo268/dsh-model-fix/releases/download/v0.38.28/dsh-model-fix.tgz
```

国内直连 `github.com` 常常是「TCP 通了、TLS 被丢包」，宿主内的 pnpm 又不读系统代理，表现为 `HEAD … ETIMEDOUT` 重试三轮后 `fetch failed`。此时把地址原样挂到加速镜像后面即可（插件卡片上「复制安装地址」复制的就是这个形态）：

```txt
https://ghfast.top/https://github.com/Meepo268/dsh-model-fix/releases/download/v0.38.28/dsh-model-fix.tgz
```

或在命令行执行：

```bash
dsh plugin --profile web add https://github.com/Meepo268/dsh-model-fix/releases/download/v0.38.28/dsh-model-fix.tgz
```

### 方式三：通过 Git 安装（不推荐）

> [!WARNING]
> 仓库里不含构建产物（`lib/` 被 `.gitignore` 排除），发行包也不带构建脚本，所以从 Git 地址安装得不到可用插件：
>
> - 直接 `dsh plugin add github:…` 装到的包没有 `lib/`，加载即失败；
> - 若安装器尝试现场构建，pnpm 11 默认禁止依赖执行构建脚本，会报 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`。
>
> 确需按 Git 使用的，请先自行 `pnpm install && pnpm build`，再把构建好的目录装进 profile。

### 安装后自检（约 10 秒）

三种方式装到的文件完全相同，装完请确认插件目录是「干净包」形态 —— 这决定 DSH 能否正常启动：

```powershell
$d = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-model-fix"
"条数 = " + (Get-ChildItem $d -Force).Count            # 期望 6
"lib\index.js = " + (Test-Path "$d\lib\index.js")       # 期望 True
"node_modules 存在? " + (Test-Path "$d\node_modules")   # 期望 False
```

若第三项是 `True`，说明安装器在包内跑过一次 `pnpm install`，把开发依赖也装了进去。DSH 启动时会遍历 profile 的依赖闭包，撞上包内 `node_modules` 里的 pnpm 符号链接就报
`DesktopHostFatalError: EPERM … realpath … \node_modules\.pnpm\react-dom@…\node_modules\scheduler`，整个 Host 起不来。

修复不必重装，删掉那棵目录即可：

```powershell
Remove-Item "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-model-fix\node_modules" -Recurse -Force
```

### 排查：参数来源里没有候选

弹层顶部常驻一行「目录：N 家 · M 个模型（…）」，它就是判据：

- **显示「目录为空」**：宿主进程里没有目录索引，此时**所有**自动匹配都会落空。插件会在打开弹层时重读一次磁盘缓存自愈；仍为空时，把它后面括号里的原因（`ENOENT`、格式不合法……）连同 `lib\model-fix.log` 里 `dsh-model-fix: 读取目录缓存失败` 那一行一起反馈即可定位。
- **显示「目录为空」**：宿主进程里没有目录索引，此时**所有**自动匹配都会落空。插件会在打开弹层时重读一次磁盘缓存自愈；仍为空时，把它后面括号里的原因（`ENOENT`、格式不合法……）连同 DSH 日志里的 `dsh-model-fix: 读取目录缓存失败` 一起反馈即可定位。
- **想知道插件到底做了什么**：先在卡片「诊断」组末尾把【记录日志：关】点成【记录日志：开】并保存（**默认关**——只有排查故障时才需要它），之后的日志写进插件目录下的 `lib\model-fix.log`（与 `models-cache.json` 同目录，约 128 KiB 自动轮转）。启动链的每一跳、目录与声明的抓取结果、三个手动端点的成败都在里面——「插件看起来活着却什么都没做」时，先看这个文件。
- **想立刻换一份新数据**：打开「参数来源」，点右上角【刷新数据】。它一次重抓两路（models.dev 目录 + 各提供方 `/models` 声明）；网络不通会在 10 秒内失败并给出原因，不会把弹层卡住。

## 版本说明

DSH 正在快速迭代，本插件所兼容的 DSH 宿主版本追随较新版本。若插件功能异常，请检查 DSH 版本是否满足插件依赖版本。

支持范围：DSH `0.1.7-rc.2` ~ `0.2.1-rc.5`

## 使用说明

无需任何操作，进入 DSH 后插件即自动生效：自动填充缺失的模型参数，并记住用户手动选择的推理级别。某个提供方不想被接管，就把它的 id 加进「排除提供方」。

### 配置

**图形界面（推荐）**：见 [可视化设置](#可视化设置)

**手动编辑**（等效方式）：Web 设置界面右上角「打开配置文件 / Open configuration file」直接编辑 `cordis.patch.yml`：

```yaml
- id: tikaflow-model-fix
  name: dsh-model-fix
  config:
    version-8:
      autoFill:           # 自动填充缺失的字段
        reasoning: true
        context: true
        image: true
      allowUpdate:        # 允许更新已有模型的字段
        reasoning: false
        context: false
        image: false
      compat:             # 兼容性
        disableDeveloper: true
        disableStore: true
      excludes: []        # 排除的提供方 id 列表
      efforts: {}         # 每模型推理级别记忆
      userExperience:     # 用户体验，对所有提供方生效，不支持排除
        rememberEfforts: true
        defaultHigh: true
        forgetRemoved: true
        followParent: false
        selfTune: false
        hideOfficial: true
        localizeEfforts: true
        showOriginalEfforts: true
        looseMatch: false
      behavior:           # 界面显示与行为
        showInModels: true
        showInBuiltinPlugins: true
        showInComposer: true
        showInFloat: true
        showFollowStatus: true
        backToChat: true
        classicSetting: true
```
