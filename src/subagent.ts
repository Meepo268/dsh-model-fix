import type { Context } from '@deepseek-ai/cordis'
import type { LlmCallConfig, LlmCallConfigAdapterDefaults, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { getConfig } from '@/config'
import { errorText } from '@/shared/errors'
import { EFFORT_LEVELS, PLUGIN_NAME, SUBAGENT_EFFORTS_KEY } from '@/shared/constants'
import { mappedEffort, parseSubagentEffortMap } from '@/shared/effort-map'
import { ownSection } from '@/section'

/** 子智能体跟随父路由的两种宿主形态：
 * · 新宿主（DSH 0.2.3-alpha.2 起）：`agent/request` 只允许改 controls，路由与档位必须走 `agent.model.select()`；
 *   插件在 `agent/created` / `agent/pre-step` / `modelSelection` 投影变化时把子 Agent 的选择改成父的当前选择，输出预算仍走 `agent/request`。
 * · 老宿主：`agent/request` 是路由唯一可写处，按 `next()` 之后的最终配置整条覆盖。
 * 两种形态都只在宿主「允许 Agent 为子智能体选择模型」关着时生效；开着时路由由模型在授权范围内自挑。
 * 裁决见 docs/decisions-session.md「子智能体」 */

/** 宿主契约（`Agent` 只读面、子智能体选模型设置服务、会话投影服务）——按契约复制，不引宿主包类型。
 * 原因：宿主富面 `Agent` 只在 `@deepseek-ai/dsh-agent` 包根导出，「允许选择模型」设置住在 `@deepseek-ai/dsh-tool-subagent/model-selection-settings`；这两个包都会把 `@deepseek-ai/dsh-session` 包根类型拉进程序，顶掉浏览器半 `ctx.sessions` 的增补（`ISessions` → `SessionStore`）。
 * 故只声明实际读取的成员；升级宿主按 `docs/host/` 对应条目复核 */
interface SubagentHost {
    readonly session: {
        readonly header: { readonly id?: SessionId; readonly origin?: string; readonly parentSession?: SessionId }
        requestHeader(): { readonly config: LlmCallConfig; readonly adapterDefaults?: LlmCallConfigAdapterDefaults } | undefined
    }
    /** 宿主 `AgentOptions` 的路由四项（provider/model 可缺，故逐项判后再用） */
    readonly options: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: ReasoningEffortId; readonly maxTokens?: number }
    /** 新宿主的模型选择面；老宿主没有 `model`，只走 `agent/request` */
    readonly model?: {
        current(): Readonly<HostModelSelection> | undefined
        select(selection: Readonly<HostModelSelection>): void
    }
}

/** 宿主 LLM 服务的档位解析面（按契约复制） */
interface HostLlm {
    resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<HostResolvedModelInfo>
}

/** 宿主 `LlmResolvedModelInfo` 的档位面（按契约复制） */
interface HostResolvedModelInfo {
    readonly reasoning?: {
        readonly efforts: readonly { readonly id: ReasoningEffortId }[]
    }
}

/** 宿主 `ModelSelection` 的只读面 */
interface HostModelSelection {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: ReasoningEffortId
}

/** 宿主 `AgentRegistry` 的只读面（按契约复制） */
interface HostAgentRegistry {
    get(id: SessionId): SubagentHost | undefined
    list?(): readonly SubagentHost[]
}

/** 宿主「允许 Agent 为子智能体选择模型」设置服务的只读面。新宿主只有 `allowedRoutes()`；老宿主只有 `current()` */
interface HostSelectionService {
    allowedRoutes?(): readonly unknown[] | undefined
    current?(): { readonly enabled?: boolean }
}

/** 宿主 `ModelSelection` 投影状态的只读面（按契约复制）。`pending` 是 UI 换模型/换档位后、尚未被任何一次请求消费掉的选择 */
interface HostModelSelectionState {
    readonly pending: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null
}

/** 宿主会话投影服务的只读面。0.3.0 起服务级 `stateOf` 移除，改由 `getProjections(session, keys)` 返回
 * `{ values }`（wire 视图 `modelSelection = { lastUsed, next }`，`next = pending ?? lastUsed`）；
 * 两条读法都按存在与否分派，`onChanged` 用于听路由变化。 */
interface HostSessionProjections {
    stateOf?(session: SubagentHost['session'], key: 'modelSelection'): HostModelSelectionState | undefined
    getProjections?(session: SubagentHost['session'], keys?: readonly string[]): { readonly values: Readonly<Record<string, unknown>> }
    onChanged?(listener: (session: SubagentHost['session'], key: string) => void): () => void
}

/** 宿主事件监听签名：具体载荷在监听体内收窄；`never[]` 让任意参数形状都能交给 Cordis */
type AnyListener = (...args: never[]) => unknown

/** `ctx.on` 的本地收窄面（事件名与签名随 SubagentHost 一并按契约本地声明） */
type OnAny = (this: Context, name: string, listener: AnyListener, options?: { prepend?: boolean }) => unknown

/** 装上「跟随父智能体」：单个子 fiber 覆盖全部 Agent（含 `origin === 'subagent'` 会话），作用域随 ctx 销毁自动卸载。
 * 只服务 `followParent` 一个开关。三个宿主服务经 `ctx.inject` 子 fiber 注入：全就绪才注册，任一缺席 PENDING 静默 */
export function installSubagentFollowParent(ctx: Context): void {
    ctx.inject(['agents', 'sessionProjections', 'subagentModelSelection', 'llm'], (child) => {
        const agents = child.get('agents') as HostAgentRegistry
        const projections = child.get('sessionProjections') as HostSessionProjections
        const selectionService = child.get('subagentModelSelection') as HostSelectionService
        const llm = child.get('llm') as HostLlm
        const on = child.on as unknown as OnAny
        if (typeof selectionService.allowedRoutes === 'function') {
            installModernFollow(ctx, child, on, agents, projections, selectionService, llm)
            return
        }
        on.call(child, 'agent/request', async (payload: unknown, next: () => Promise<LlmCallConfig>) => {
            const config = await next()
            const agent = (payload as { agent?: SubagentHost }).agent
            try {
                return resolveRequest(agents, projections, selectionService, agent, config)
            } catch (error) {
                // 读宿主设置/父 Agent 失败都不该拖垮子智能体的这一次请求：原样放行，交由宿主自身校验
                ctx.logger.warn(`${PLUGIN_NAME}: 子智能体推理级别未生效：${errorText(error)}`)
                return config
            }
        }, { prepend: true })
    })
}

/** 新宿主：路由走 `agent.model.select()`，`agent/request` 只保留输出预算合并。
 * `agent/created` 兜首步；`agent/pre-step` 兜没有投影通知的宿主；`onChanged` 在父选择落库时即时更新子 Agent */
function installModernFollow(
    ctx: Context,
    child: Context,
    on: OnAny,
    agents: HostAgentRegistry,
    projections: HostSessionProjections,
    selectionService: HostSelectionService,
    llm: HostLlm,
): void {
    on.call(child, 'agent/created', async (payload: unknown) => {
        const agent = (payload as { agent?: SubagentHost }).agent
        if (agent === undefined) return
        try {
            await syncAgent(agents, projections, selectionService, llm, agent)
            enforceMappedEffort(ctx, selectionService, agent)
        } catch (error) {
            ctx.logger.warn(`${PLUGIN_NAME}: 子智能体推断失败：${errorText(error)}`)
        }
    })

    on.call(child, 'agent/pre-step', async (payload: unknown, next: () => Promise<unknown>) => {
        const agent = (payload as { agent?: SubagentHost }).agent
        if (agent !== undefined) {
            try {
                await syncAgent(agents, projections, selectionService, llm, agent)
                enforceMappedEffort(ctx, selectionService, agent)
            } catch (error) {
                ctx.logger.warn(`${PLUGIN_NAME}: 子智能体推断失败：${errorText(error)}`)
            }
        }
        return next()
    })

    // 父会话的 model/selection 一落库就更新直接子 Agent；放到微任务，避免在父事件驱动中重入 Session.append
    child.effect(() => {
        const off = projections.onChanged?.((session, key) => {
            if (key !== 'modelSelection') return
            queueMicrotask(() => {
                void syncChildren(agents, projections, selectionService, llm, session).catch((error: unknown) => {
                    ctx.logger.warn(`${PLUGIN_NAME}: 子智能体推断失败：${errorText(error)}`)
                })
            })
        })
        return () => { off?.() }
    })

    // 新宿主只允许 agent/request 改 controls；路由已由 model.select() 落到下一步，这里只合并输出预算
    on.call(child, 'agent/request', async (payload: unknown, next: () => Promise<LlmCallConfig>) => {
        const config = await next()
        const agent = (payload as { agent?: SubagentHost }).agent
        try {
            return applyBudget(agents, projections, selectionService, agent, config)
        } catch (error) {
            ctx.logger.warn(`${PLUGIN_NAME}: 子智能体推理级别未生效：${errorText(error)}`)
            return config
        }
    }, { prepend: true })
}

/** 把 Agent 的下一步选择改成父的当前选择；非子智能体、宿主开着选择、开关关着或父不可得时不动。
 * 档位先按子模型声明的档位吸附（父 max、子只支持 xhigh 时取 xhigh），避免宿主请求期报 UNSUPPORTED_REASONING_EFFORT */
async function syncAgent(
    agents: HostAgentRegistry,
    projections: HostSessionProjections,
    selectionService: HostSelectionService,
    llm: HostLlm,
    agent: SubagentHost,
): Promise<void> {
    if (agent.session.header.origin !== 'subagent') return
    if (hostSelectionEnabled(selectionService)) return
    if (!getConfig().userExperience.followParent) return
    const model = agent.model
    if (model === undefined) return
    const follow = resolveFollow(agents, projections, agent)
    if (follow === undefined) return
    const snapped = await snappedFollow(llm, follow)
    const current = model.current()
    if (
        current !== undefined
        && current.provider === snapped.provider
        && current.model === snapped.model
        && current.reasoningEffort === snapped.reasoningEffort
    ) return
    model.select({
        provider: snapped.provider,
        model: snapped.model,
        ...snapped.reasoningEffort === undefined ? {} : { reasoningEffort: snapped.reasoningEffort },
    })
}

/** 父选择变化时更新它的直接子 Agent；孙代由子 Agent 自己的 modelSelection 变化继续驱动 */
async function syncChildren(
    agents: HostAgentRegistry,
    projections: HostSessionProjections,
    selectionService: HostSelectionService,
    llm: HostLlm,
    session: SubagentHost['session'],
): Promise<void> {
    const parentId = session.header.id
    if (parentId === undefined) return
    await Promise.all((agents.list?.() ?? []).map(async (child) => {
        if (child.session.header.origin !== 'subagent') return
        if (child.session.header.parentSession !== parentId) return
        await syncAgent(agents, projections, selectionService, llm, child)
    }))
}

/** 官方允许 Agent 自选模型时，按用户映射表把「这个模型」的档位强制补上；路由仍由官方/Agent 决定。
 * 只在映射命中且当前档位不同时 `select`，不碰 provider/model；映射表由设置页直接写自有段。 */
function enforceMappedEffort(ctx: Context, selectionService: HostSelectionService, agent: SubagentHost): void {
    if (agent.session.header.origin !== 'subagent') return
    if (!hostSelectionEnabled(selectionService)) return
    if (typeof selectionService.allowedRoutes !== 'function') return
    const model = agent.model
    if (model === undefined) return
    const current = model.current()
    if (current === undefined) return
    const effort = mappedEffort(parseSubagentEffortMap(ownSection(ctx)?.[SUBAGENT_EFFORTS_KEY]), current.provider, current.model)
    if (effort === undefined || current.reasoningEffort === effort) return
    model.select({
        provider: current.provider,
        model: current.model,
        reasoningEffort: effort as ReasoningEffortId,
    })
}

/** 宿主已解析的模型声明档位缓存；`null` 表示该模型没有声明 reasoning（明确按“不支持档位”处理） */
const effortCache = new Map<string, readonly ReasoningEffortId[] | null>()

/** 把父的档位换成子模型支持的最接近档位；宿主没有 llm 面、解析失败或模型未声明档位时保持原样/省略。
 * 平局取更高档：max 与 high/xhigh 等距时取 xhigh，进度语义上更接近父的 max */
async function snappedFollow(llm: HostLlm, follow: FollowRoute): Promise<FollowRoute> {
    if (follow.reasoningEffort === undefined) return follow
    const efforts = await allowedEfforts(llm, follow.provider, follow.model)
    if (efforts === undefined) return follow
    return { ...follow, reasoningEffort: nearestEffort(follow.reasoningEffort, efforts) }
}

/** 读子模型声明的档位。解析失败返回 undefined（不缓存），由调用方保持父档位；成功但无 reasoning 返回 [] */
async function allowedEfforts(llm: HostLlm, provider: string, model: string): Promise<readonly ReasoningEffortId[] | undefined> {
    const key = `${provider}\u0000${model}`
    if (effortCache.has(key)) return effortCache.get(key) ?? undefined
    try {
        const info = await llm.resolveModelInfo(provider, model)
        const efforts = info.reasoning?.efforts.map(effort => effort.id) ?? []
        effortCache.set(key, efforts)
        return efforts
    } catch {
        return undefined
    }
}

/** 在声明档位里找与目标序数距离最近的一档；平局取更高档，不认识的目标档取最高可用档 */
function nearestEffort(target: ReasoningEffortId, efforts: readonly ReasoningEffortId[]): ReasoningEffortId | undefined {
    if (efforts.length === 0) return undefined
    if (efforts.includes(target)) return target
    const levels: readonly string[] = EFFORT_LEVELS
    const targetIndex = levels.indexOf(target)
    if (targetIndex === -1) return efforts[efforts.length - 1]
    let best: ReasoningEffortId | undefined
    let bestDistance = Number.POSITIVE_INFINITY
    for (const effort of efforts) {
        const index = levels.indexOf(effort)
        if (index === -1) continue
        const distance = Math.abs(index - targetIndex)
        if (distance < bestDistance || (distance === bestDistance && index > (best === undefined ? -1 : levels.indexOf(best)))) {
            best = effort
            bestDistance = distance
        }
    }
    return best ?? efforts[efforts.length - 1]
}

/** 新宿主的 `agent/request`：只合并输出预算，绝不改 provider/model/effort（宿主会拒绝） */
function applyBudget(
    agents: HostAgentRegistry,
    projections: HostSessionProjections,
    selectionService: HostSelectionService,
    agent: SubagentHost | undefined,
    config: LlmCallConfig,
): LlmCallConfig {
    if (agent?.session.header.origin !== 'subagent') return config
    if (hostSelectionEnabled(selectionService)) return config
    if (!getConfig().userExperience.followParent) return config
    const follow = resolveFollow(agents, projections, agent)
    if (follow?.maxTokens === undefined) return config
    const budget = mergedBudget(config.maxTokens, follow.maxTokens)
    if (budget === undefined || budget === config.maxTokens) return config
    return { ...config, maxTokens: budget }
}

/** 老宿主：按配置算出本次请求该用的调用配置；非子智能体 Agent 或开关不适用时原样返回入参 */
function resolveRequest(agents: HostAgentRegistry, projections: HostSessionProjections, selectionService: HostSelectionService, agent: SubagentHost | undefined, config: LlmCallConfig): LlmCallConfig {
    if (agent?.session.header.origin !== 'subagent') return config
    // 宿主开着「允许 Agent 为子智能体选择模型」时，路由由模型自己在授权范围内挑，不该由插件覆盖
    if (hostSelectionEnabled(selectionService)) return config
    if (!getConfig().userExperience.followParent) return config
    const follow = resolveFollow(agents, projections, agent)
    return follow === undefined ? config : applyFollow(config, follow)
}

/** 宿主是否开着「允许 Agent 为子智能体选择模型」——跟着关时跟随才生效。
 * 新宿主用 `allowedRoutes()`：返回数组=开启、undefined=关闭、「已开启但授权表为空」抛错=开启（不覆盖官方设置）。
 * 老宿主回落 `current().enabled`，其抛错按关闭处理 */
function hostSelectionEnabled(service: HostSelectionService): boolean {
    if (typeof service.allowedRoutes === 'function') {
        try {
            return service.allowedRoutes() !== undefined
        } catch {
            return true
        }
    }
    if (typeof service.current === 'function') {
        try {
            return service.current().enabled === true
        } catch {
            return false
        }
    }
    return false
}

/** 父 Agent 下一次请求该用的路由：新宿主先取父 `model.current()`（含待生效选择），没有才取投影 `pending`，再回落请求头，再无则回落 Agent 自身 options。裁决见 docs/decisions-session.md「子智能体」 */
function resolveFollow(agents: HostAgentRegistry, projections: HostSessionProjections, agent: SubagentHost): FollowRoute | undefined {
    const parentId = agent.session.header.parentSession
    if (parentId === undefined) return undefined
    const parent = agents.get(parentId)
    if (!parent) return undefined
    return currentFollow(parent) ?? pendingFollow(projections, parent.session) ?? headerFollow(parent)
}

/** 父 `model.current()` 的路由（新宿主）；适配器声明档位为默认值时丢弃 effort，`maxTokens` 取请求头或 options */
function currentFollow(parent: SubagentHost): FollowRoute | undefined {
    const current = parent.model?.current?.()
    if (current === undefined) return undefined
    if (typeof current.provider !== 'string' || current.provider === '') return undefined
    if (typeof current.model !== 'string' || current.model === '') return undefined
    const header = parent.session.requestHeader()
    const effort = header?.adapterDefaults?.reasoningEffort === true ? undefined : current.reasoningEffort
    const maxTokens = header?.config.maxTokens ?? parent.options.maxTokens
    return {
        provider: current.provider,
        model: current.model,
        ...effort === undefined ? {} : { reasoningEffort: effort },
        ...maxTokens === undefined ? {} : { maxTokens },
    }
}

/** 父会话待生效的选择：UI 的每次切换都落一条 `model/selection` 事件，投影据此置 `pending`，直到匹配的那次请求把它消费掉。该投影未注册时读不到，按「没有待生效选择」处理 */
function pendingFollow(projections: HostSessionProjections, session: SubagentHost['session']): FollowRoute | undefined {
    const pending = readPendingSelection(projections, session)
    if (pending === undefined || pending === null) return undefined
    if (typeof pending.provider !== 'string' || pending.provider === '') return undefined
    if (typeof pending.model !== 'string' || pending.model === '') return undefined
    return {
        provider: pending.provider,
        model: pending.model,
        ...pending.reasoningEffort === undefined ? {} : { reasoningEffort: pending.reasoningEffort as ReasoningEffortId },
    }
}

/** 待生效选择的两种读法：旧宿主服务级 `stateOf().pending`，0.3.0 起 `getProjections().values.modelSelection.next` */
function readPendingSelection(
    projections: HostSessionProjections,
    session: SubagentHost['session'],
): { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null | undefined {
    if (typeof projections.stateOf === 'function') return projections.stateOf(session, 'modelSelection')?.pending
    if (typeof projections.getProjections !== 'function') return undefined
    const view = projections.getProjections(session, ['modelSelection']).values.modelSelection as
        | { readonly next?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null }
        | undefined
    return view?.next
}

/** 父会话最近一次请求的配置；无请求头时回落 Agent 自身的 options。取不到即 undefined。 */
function headerFollow(parent: SubagentHost): FollowRoute | undefined {
    const header = parent.session.requestHeader()
    const source = header?.config ?? parent.options
    if (typeof source.provider !== 'string' || source.provider === '') return undefined
    if (typeof source.model !== 'string' || source.model === '') return undefined
    const effort = header?.adapterDefaults?.reasoningEffort === true ? undefined : source.reasoningEffort
    return {
        provider: source.provider,
        model: source.model,
        ...effort === undefined ? {} : { reasoningEffort: effort },
        ...typeof source.maxTokens === 'number' ? { maxTokens: source.maxTokens } : {},
    }
}

/** 跟随父 Agent 时取到的路由四件套（`reasoningEffort` / `maxTokens` 缺项表示父当前没有该值） */
interface FollowRoute {
    provider: string
    model: string
    reasoningEffort?: ReasoningEffortId
    maxTokens?: number
}

/** 继承值更大时只抬升差值的八成：既不被旧的小预算卡死，也不一步顶到新值 */
const BUDGET_SCALE = 0.8

/** 输出预算合并：继承值不大于现值取继承值；更大时只抬升差值八成（直接顶到新值部分端点拒绝）；缺项视作不限，只有一方给出即取那一方，两方都没有不写该键 */
function mergedBudget(current: number | undefined, inherited: number | undefined): number | undefined {
    if (current === undefined) return inherited
    if (inherited === undefined) return current
    if (inherited <= current) return inherited
    return Math.floor(current + (inherited - current) * BUDGET_SCALE)
}

/** 老宿主整条覆盖为父的路由：provider / model / 档位照父的来，输出预算按 `mergedBudget` 合并 */
function applyFollow(config: LlmCallConfig, follow: FollowRoute): LlmCallConfig {
    const budget = mergedBudget(config.maxTokens, follow.maxTokens)
    const next = { ...config }
    delete next.reasoningEffort
    delete next.maxTokens
    return {
        ...next,
        provider: follow.provider,
        model: follow.model,
        ...follow.reasoningEffort === undefined ? {} : { reasoningEffort: follow.reasoningEffort },
        ...budget === undefined ? {} : { maxTokens: budget },
    }
}
