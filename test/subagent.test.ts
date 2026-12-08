// subagent.ts 纯逻辑测试：老宿主 agent/request 整条路由覆盖；新宿主 agent.model.select() 跟随与 agent/request 只合并预算
import type { Context } from '@deepseek-ai/cordis'
import type { LlmCallConfig, LlmCallConfigAdapterDefaults, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { check, stable } from '@test/helper'
import { installSubagentFollowParent } from '@/subagent'
import { PLUGIN_NS, SUBAGENT_EFFORTS_KEY } from '@/shared/constants'
import { setConfigSource } from '@/config'
import { DEFAULT_CONFIG } from '@/shared/config-schema'
import { EFFORT_LEVELS } from '@/shared/constants'
import type { PluginConfig, UserExperienceRules } from '@/shared/types'

/** 最小 Agent 桩类型——与 `src/subagent.ts` 里那份契约复制同形。不引宿主 `@deepseek-ai/dsh-agent` 包根类型：它会把 `@deepseek-ai/dsh-session` 包根类型拉进整个 typecheck 程序，顶掉浏览器半 `ctx.sessions` 的 `ISessions` 增补（详见 `docs/host/`） */
interface Agent {
    readonly session: {
        readonly header: { readonly id?: SessionId; readonly origin?: string; readonly parentSession?: SessionId }
        requestHeader(): { readonly config: LlmCallConfig; readonly adapterDefaults?: LlmCallConfigAdapterDefaults } | undefined
    }
    readonly options: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: ReasoningEffortId; readonly maxTokens?: number }
    readonly model?: {
        current(): Readonly<ModelChoice> | undefined
        select(selection: Readonly<ModelChoice>): void
    }
}

/** 宿主 `ModelSelection` 的只读面 */
interface ModelChoice {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: ReasoningEffortId
}

/** 宿主 LLM 服务的档位解析桩 */
type LlmStub = {
    resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{
        readonly reasoning?: { readonly efforts: readonly { readonly id: ReasoningEffortId }[] }
    }>
}

/** 瀑布监听签名（与宿主 `agent/request` 一致） */
type RequestListener = (payload: { agent: Agent }, next: () => Promise<LlmCallConfig>) => Promise<LlmCallConfig>

/** 最小 Agent 桩：中间件读 `session.header`（id / origin / parentSession）、`session.requestHeader()`、`options` 与新宿主 `model` 面 */
function makeAgent(init: {
    id?: string
    origin?: string
    parentSession?: string
    options?: { provider: string; model: string; reasoningEffort?: string; maxTokens?: number }
    header?: unknown
    model?: Agent['model']
}): Agent {
    return {
        session: {
            header: { id: init.id, origin: init.origin, parentSession: init.parentSession },
            requestHeader: () => init.header,
        },
        options: init.options ?? { provider: 'p', model: 'm' },
        model: init.model,
    } as unknown as Agent
}

/** 最小 ctx 桩：支持 `inject` 子 fiber（deps 全就绪才激活回调，缺席则静默不激活）、任意事件监听与 effect */
function makeCtx(init: {
    selection?: SelectionStub
    parentOf?: (id: string) => Agent | undefined
    list?: readonly Agent[]
    projections?: ProjectionStub
    llm?: LlmStub
    ownSection?: Record<string, unknown>
    getThrows?: boolean
}) {
    const warns: string[] = []
    const listeners = new Map<string, (...args: never[]) => unknown>()
    let options: unknown
    const get = (name: string) => {
        if (init.getThrows === true) throw new Error('服务不可用')
        if (name === 'subagentModelSelection') return init.selection ?? { current: () => ({ enabled: false }) }
        if (name === 'agents') return { get: (id: string) => init.parentOf?.(id), list: () => init.list ?? [] }
        if (name === 'sessionProjections') return init.projections ?? { stateOf: () => undefined }
        if (name === 'llm') {
            return init.llm ?? {
                resolveModelInfo: async () => ({
                    reasoning: { efforts: EFFORT_LEVELS.map(id => ({ id: id as ReasoningEffortId })) },
                }),
            }
        }
        return undefined
    }
    const ctx = {
        on(name: string, fn: (...args: never[]) => unknown, opts?: unknown) {
            listeners.set(name, fn)
            if (name === 'agent/request') options = opts
            return () => {}
        },
        inject(deps: readonly string[], callback: (child: Context) => void) {
            try {
                if (deps.every((name) => get(name) !== undefined)) callback(ctx as unknown as Context)
            } catch {
                // deps unavailable, fiber stays PENDING
            }
            return () => {}
        },
        effect(fn: () => (() => void) | undefined) {
            const off = fn()
            return () => { off?.() }
        },
        get,
        settings: { describe: () => [{ ns: PLUGIN_NS, user: init.ownSection ?? {} }] },
        logger: { info() {}, warn(msg: string) { warns.push(msg) }, error() {} },
    }
    return {
        ctx: ctx as unknown as Context,
        warns,
        /** 取注册到的瀑布监听（未注册即 undefined，注册面本身的断言用） */
        listenerOf: (name = 'agent/request') => listeners.get(name) as RequestListener | undefined,
        /** 取任意事件监听（新宿主的 created / pre-step / request） */
        eventOf: (name: string) => listeners.get(name),
        optionsOf: () => options,
    }
}

/** 宿主「允许 Agent 为子智能体选择模型」服务桩：老宿主只有 `current`，新宿主只有 `allowedRoutes` */
type SelectionStub = { current(): { enabled: boolean } } | { allowedRoutes(): readonly unknown[] | undefined }

/** 宿主 `modelSelection` 投影的待生效选择（用户在 UI 换模型/换档位后、尚未被请求消费的那份） */
interface PendingSelection {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
}

/** 宿主会话投影服务桩（`stateOf` 读待生效选择；`onChanged` 听路由变化，可选） */
interface ProjectionStub {
    stateOf(session: Agent['session'], key: 'modelSelection'): { readonly pending: PendingSelection | null } | undefined
    onChanged?(listener: (session: Agent['session'], key: string) => void): () => void
}

/** 投影服务桩：`pending` 传 undefined 表示该键未注册投影 */
function projectionsOf(pending: PendingSelection | null | undefined): ProjectionStub {
    return { stateOf: () => (pending === undefined ? undefined : { pending }) }
}

interface RunInit {
    /** 只覆盖「用户体验」组（本测试的判据只有 followParent 一项） */
    config?: Partial<UserExperienceRules>
    agent: Agent
    host?: LlmCallConfig
    selection?: SelectionStub
    parentOf?: (id: string) => Agent | undefined
    projections?: ProjectionStub
    llm?: LlmStub
    getThrows?: boolean
}

/** 以指定配置装载插件并跑一次请求：返回宿主原始配置经中间件改写后的结果 */
async function runOnce(init: RunInit): Promise<{ result: LlmCallConfig; warns: string[]; listener: RequestListener | undefined; options: unknown }> {
    const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        userExperience: { ...DEFAULT_CONFIG.userExperience, ...init.config },
    }
    setConfigSource(() => config)
    const stub = makeCtx({
        selection: init.selection,
        parentOf: init.parentOf,
        projections: init.projections,
        llm: init.llm,
        getThrows: init.getThrows,
    })
    installSubagentFollowParent(stub.ctx)
    const listener = stub.listenerOf()
    const host: LlmCallConfig = init.host ?? { provider: 'pi', model: 'dsr' }
    const result = listener === undefined ? host : await listener({ agent: init.agent }, () => Promise.resolve(host))
    return { result, warns: stub.warns, listener, options: stub.optionsOf() }
}

/** 关着「允许 Agent 为子智能体选择模型」的宿主服务 */
const OFF: SelectionStub = { current: () => ({ enabled: false }) }

export async function run(): Promise<void> {
    // ---------- installSubagentFollowParent：注册面与作用域 ----------
    const subagent = makeAgent({ origin: 'subagent', parentSession: 'p1' })
    const mounted = await runOnce({ agent: subagent })
    check('installSubagentFollowParent: 监听注册在 agent/request 且 prepend 为真',
        mounted.listener !== undefined && stable(mounted.options) === stable({ prepend: true }))

    // ---------- 非子智能体会话原样放行 ----------
    const top = await runOnce({
        agent: makeAgent({ origin: undefined, parentSession: 'p1' }),
        config: { followParent: true },
        parentOf: () => makeAgent({ options: { provider: 'pi', model: 'parent-model', reasoningEffort: 'high' } }),
    })
    check('resolveRequest: 非子智能体会话原样放行（跟随开关不碰主 Agent）',
        stable(top.result) === stable({ provider: 'pi', model: 'dsr' }))

    // ---------- 宿主开关关闭：跟随父 Agent 的当前路由（输出预算另按合并规则处理） ----------
    const offIdle = await runOnce({
        agent: subagent,
        config: { followParent: false },
        selection: OFF,
        parentOf: () => makeAgent({ options: { provider: 'pi', model: 'parent-model' } }),
    })
    check('resolveRequest: 宿主开关关闭且未开跟随 → 原样',
        stable(offIdle.result) === stable({ provider: 'pi', model: 'dsr' }))

    const offFollow = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        parentOf: () => makeAgent({
            header: { config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'high' } },
        }),
        host: { provider: 'pi', model: 'dsr', reasoningEffort: 'low', maxTokens: 4096 } as LlmCallConfig,
    })
    check('resolveRequest: 开跟随 → 整条覆盖为父当前生效的路由（档位照父的来，其余字段原样保留）',
        stable(offFollow.result) === stable({ provider: 'pi', model: 'parent-model', reasoningEffort: 'high', maxTokens: 4096 }))

    const offParentTighter = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        parentOf: () => makeAgent({
            header: { config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'high', maxTokens: 2048 } },
        }),
        host: { provider: 'pi', model: 'dsr', maxTokens: 4096 } as LlmCallConfig,
    })
    check('resolveRequest: 父的输出预算比子智能体自带的小 → 取父的（跟随即收缩）',
        stable(offParentTighter.result) === stable({ provider: 'pi', model: 'parent-model', reasoningEffort: 'high', maxTokens: 2048 }))

    const offParentLooser = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        parentOf: () => makeAgent({
            header: { config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'high', maxTokens: 8192 } },
        }),
        host: { provider: 'pi', model: 'dsr', maxTokens: 4096 } as LlmCallConfig,
    })
    check('resolveRequest: 父的输出预算比子智能体自带的大 → 抬升差值的八成（4096 + 4096×0.8 = 7372.8 取整 7372）',
        stable(offParentLooser.result) === stable({ provider: 'pi', model: 'parent-model', reasoningEffort: 'high', maxTokens: 7372 }))

    const offNoBudget = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        parentOf: () => makeAgent({
            header: { config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'high' } },
        }),
        host: { provider: 'pi', model: 'dsr' } as LlmCallConfig,
    })
    check('resolveRequest: 父与子都没有输出预算 → 不写该键，由子智能体的模型自己解析',
        stable(offNoBudget.result) === stable({ provider: 'pi', model: 'parent-model', reasoningEffort: 'high' }))

    const offAdapterDefault = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        parentOf: () => makeAgent({
            header: {
                config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'low' },
                adapterDefaults: { reasoningEffort: true },
            },
        }),
    })
    check('resolveRequest: 父的档位被 adapterDefaults 标为兜底 → 当作未选档位而丢弃该键',
        stable(offAdapterDefault.result) === stable({ provider: 'pi', model: 'parent-model' }))

    const offNoHeader = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        parentOf: () => makeAgent({ options: { provider: 'pi', model: 'parent-model', reasoningEffort: 'medium', maxTokens: 2048 } }),
    })
    check('resolveRequest: 父尚无请求头 → 回落父 Agent 自身的 options（输出预算同样跟过来）',
        stable(offNoHeader.result) === stable({ provider: 'pi', model: 'parent-model', reasoningEffort: 'medium', maxTokens: 2048 }))

    // ---------- 父会话待生效的选择优先：UI 换模型/换档位后，子智能体的下一次请求就用新值 ----------
    const pending = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        projections: projectionsOf({ provider: 'pi', model: 'switched', reasoningEffort: 'high' }),
        parentOf: () => makeAgent({
            header: { config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'low', maxTokens: 2048 } },
        }),
        host: { provider: 'pi', model: 'dsr', maxTokens: 4096 } as LlmCallConfig,
    })
    check('resolveFollow: 父有待生效选择 → 用它而非最近一次请求头的旧路由（切换后下一次请求即生效；待生效选择无输出预算，保持子智能体自己那份）',
        stable(pending.result) === stable({ provider: 'pi', model: 'switched', reasoningEffort: 'high', maxTokens: 4096 }))

    const pendingNoEffort = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        projections: projectionsOf({ provider: 'pi', model: 'switched' }),
        parentOf: () => makeAgent({ header: { config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'low' } } }),
    })
    check('pendingFollow: 待生效选择里没有档位 → 删掉 reasoningEffort 键（父此刻就是「选了模型未选档位」）',
        stable(pendingNoEffort.result) === stable({ provider: 'pi', model: 'switched' }))

    const consumed = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        projections: projectionsOf(null),
        parentOf: () => makeAgent({ header: { config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'high' } } }),
    })
    const unregistered = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        projections: projectionsOf(undefined),
        parentOf: () => makeAgent({ header: { config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'high' } } }),
    })
    check('pendingFollow: 待生效选择已被请求消费掉，或该键未注册投影 → 回落最近一次请求头',
        stable(consumed.result) === stable({ provider: 'pi', model: 'parent-model', reasoningEffort: 'high' })
        && stable(unregistered.result) === stable({ provider: 'pi', model: 'parent-model', reasoningEffort: 'high' }))

    const blankProvider = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        projections: projectionsOf({ provider: '', model: 'switched' }),
        parentOf: () => makeAgent({ header: { config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'high' } } }),
    })
    const blankModel = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        projections: projectionsOf({ provider: 'pi', model: '' }),
        parentOf: () => makeAgent({ header: { config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'high' } } }),
    })
    check('pendingFollow: 待生效选择缺 provider 或 model → 当作没有该选择，回落请求头',
        stable(blankProvider.result) === stable({ provider: 'pi', model: 'parent-model', reasoningEffort: 'high' })
        && stable(blankModel.result) === stable({ provider: 'pi', model: 'parent-model', reasoningEffort: 'high' }))

    const projThrows = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        projections: { stateOf() { throw new Error('投影未初始化') } },
        parentOf: () => makeAgent({ header: { config: { provider: 'pi', model: 'parent-model' } } }),
    })
    check('pendingFollow: 读投影抛错 → 记一条 warn 并原样放行，不拖垮子智能体这一请求',
        stable(projThrows.result) === stable({ provider: 'pi', model: 'dsr' })
        && projThrows.warns.length === 1
        && projThrows.warns[0].includes('子智能体推理级别未生效'))

    const noParentId = await runOnce({ agent: subagent, config: { followParent: true }, selection: OFF })
    const orphan = await runOnce({
        agent: makeAgent({ origin: 'subagent' }),
        config: { followParent: true },
        selection: OFF,
    })
    const missingParent = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        parentOf: () => undefined,
    })
    check('resolveRequest: 父不可得（无 parentSession / 查不到该会话）→ 原样',
        stable(noParentId.result) === stable({ provider: 'pi', model: 'dsr' })
        && stable(orphan.result) === stable({ provider: 'pi', model: 'dsr' })
        && stable(missingParent.result) === stable({ provider: 'pi', model: 'dsr' }))

    // ---------- 宿主服务缺席或抛错 ----------
    const noService = await runOnce({
        agent: subagent,
        config: { followParent: true },
        parentOf: () => makeAgent({ options: { provider: 'pi', model: 'parent-model' } }),
    })
    check('hostSelectionEnabled: 宿主开关关闭 → 跟随父 Agent 的当前路由',
        stable(noService.result) === stable({ provider: 'pi', model: 'parent-model' }))

    const throwing: SelectionStub = {
        current() { throw new Error('已开启但授权表为空') },
    }
    const onThrow = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: throwing,
        parentOf: () => makeAgent({ options: { provider: 'pi', model: 'parent-model' } }),
    })
    check('hostSelectionEnabled: current() 抛错（已开启但授权表为空）按关闭处理',
        stable(onThrow.result) === stable({ provider: 'pi', model: 'parent-model' }) && onThrow.warns.length === 0)

    // ---------- 服务不可得：fiber 静默不激活，监听不注册 ----------
    const broken = await runOnce({
        agent: subagent,
        config: { followParent: true },
        selection: OFF,
        getThrows: true,
    })
    check('installSubagentFollowParent: 宿主服务不可得 → 子 fiber PENDING 静默（监听不注册，不拖垮子智能体）',
        broken.listener === undefined
        && broken.warns.length === 0)

    // ---------- 新宿主（alpha.2+）：agent.model.select() 跟随，agent/request 只合并预算 ----------
    const parentChoice: ModelChoice = { provider: 'pi', model: 'parent-model', reasoningEffort: 'high' as ReasoningEffortId }
    const selected: ModelChoice[] = []
    const modernParent = makeAgent({
        id: 'p1',
        header: { config: { provider: 'pi', model: 'parent-model', reasoningEffort: 'high', maxTokens: 8192 } },
        model: { current: () => parentChoice, select: () => {} },
    })
    const modernChild = makeAgent({
        id: 'c1',
        origin: 'subagent',
        parentSession: 'p1',
        header: { config: { provider: 'child', model: 'child-model' } },
        model: { current: () => undefined, select: (choice) => { selected.push(choice) } },
    })
    let changed: ((session: Agent['session'], key: string) => void) | undefined
    const modernProjections: ProjectionStub = {
        stateOf: () => undefined,
        onChanged(listener) { changed = listener; return () => {} },
    }
    const modern = makeCtx({
        selection: { allowedRoutes: () => undefined },
        parentOf: id => id === 'p1' ? modernParent : undefined,
        list: [modernParent, modernChild],
        projections: modernProjections,
    })
    installSubagentFollowParent(modern.ctx)
    const created = modern.eventOf('agent/created') as ((payload: { agent: Agent }) => Promise<void>) | undefined
    await created?.({ agent: modernChild })
    check('新宿主 agent/created: 子 Agent 首步选择改为父 current()（档位照父的来）',
        selected.length === 1
        && stable(selected[0]) === stable(parentChoice))

    // 父 max、子只声明 high/xhigh：吸附到最近的 xhigh，而不是原样复制 max
    const snapped: ModelChoice[] = []
    const maxParent = makeAgent({
        id: 'p1',
        header: { config: { provider: 'pi', model: 'snap-parent', reasoningEffort: 'max' as ReasoningEffortId } },
        model: {
            current: () => ({ provider: 'pi', model: 'snap-parent', reasoningEffort: 'max' as ReasoningEffortId }),
            select: () => {},
        },
    })
    const snapChild = makeAgent({
        id: 'c2',
        origin: 'subagent',
        parentSession: 'p1',
        header: { config: { provider: 'child', model: 'child-model' } },
        model: { current: () => undefined, select: choice => { snapped.push(choice) } },
    })
    const snapCtx = makeCtx({
        selection: { allowedRoutes: () => undefined },
        parentOf: id => id === 'p1' ? maxParent : undefined,
        list: [maxParent, snapChild],
        projections: { stateOf: () => undefined },
        llm: {
            resolveModelInfo: async () => ({
                reasoning: { efforts: [{ id: 'high' as ReasoningEffortId }, { id: 'xhigh' as ReasoningEffortId }] },
            }),
        },
    })
    installSubagentFollowParent(snapCtx.ctx)
    await (snapCtx.eventOf('agent/created') as (payload: { agent: Agent }) => Promise<void>)({ agent: snapChild })
    check('新宿主档位吸附: 父 max、子只支持 high/xhigh → 取最近的 xhigh',
        snapped.length === 1
        && stable(snapped[0]) === stable({ provider: 'pi', model: 'snap-parent', reasoningEffort: 'xhigh' }))

    // 子模型没有声明 reasoning：省略 effort，让适配器用默认档，而不是写一个不存在的档
    const noEffort: ModelChoice[] = []
    const plainParent = makeAgent({
        id: 'p2',
        header: { config: { provider: 'pi', model: 'plain-parent', reasoningEffort: 'max' as ReasoningEffortId } },
        model: {
            current: () => ({ provider: 'pi', model: 'plain-parent', reasoningEffort: 'max' as ReasoningEffortId }),
            select: () => {},
        },
    })
    const noEffortChild = makeAgent({
        id: 'c3',
        origin: 'subagent',
        parentSession: 'p2',
        header: { config: { provider: 'child', model: 'child-model' } },
        model: { current: () => undefined, select: choice => { noEffort.push(choice) } },
    })
    const noEffortCtx = makeCtx({
        selection: { allowedRoutes: () => undefined },
        parentOf: id => id === 'p2' ? plainParent : undefined,
        list: [plainParent, noEffortChild],
        projections: { stateOf: () => undefined },
        llm: { resolveModelInfo: async () => ({}) },
    })
    installSubagentFollowParent(noEffortCtx.ctx)
    await (noEffortCtx.eventOf('agent/created') as (payload: { agent: Agent }) => Promise<void>)({ agent: noEffortChild })
    check('新宿主档位吸附: 子模型未声明 reasoning → 选择里不带 effort',
        noEffort.length === 1
        && stable(noEffort[0]) === stable({ provider: 'pi', model: 'plain-parent' }))

    // 官方开启时按「模型 → 档位」映射强制补 effort：只改档位，不改路由
    const mappedChoices: ModelChoice[] = []
    const mapParent = makeAgent({
        id: 'p3',
        options: { provider: 'pi', model: 'parent-model' },
        model: { current: () => ({ provider: 'pi', model: 'parent-model', reasoningEffort: 'max' as ReasoningEffortId }), select: () => {} },
    })
    const mapChild = makeAgent({
        id: 'c4',
        origin: 'subagent',
        parentSession: 'p3',
        options: { provider: 'pi', model: 'parent-model' },
        model: {
            current: () => ({ provider: 'pi', model: 'parent-model', reasoningEffort: 'max' as ReasoningEffortId }),
            select: choice => { mappedChoices.push(choice) },
        },
    })
    const mappedCtx = makeCtx({
        selection: { allowedRoutes: () => [{ provider: 'pi', model: 'parent-model' }] },
        parentOf: id => id === 'p3' ? mapParent : undefined,
        list: [mapParent, mapChild],
        projections: { stateOf: () => undefined },
        ownSection: { [SUBAGENT_EFFORTS_KEY]: { pi: { 'parent-model': 'xhigh' } } },
    })
    installSubagentFollowParent(mappedCtx.ctx)
    await (mappedCtx.eventOf('agent/created') as (payload: { agent: Agent }) => Promise<void>)({ agent: mapChild })
    check('官方开启时映射表强制档位: 只把 parent-model 的 max 改成 xhigh，provider/model 不变',
        mappedChoices.length === 1
        && stable(mappedChoices[0]) === stable({ provider: 'pi', model: 'parent-model', reasoningEffort: 'xhigh' }))

    selected.length = 0
    changed?.(modernParent.session, 'modelSelection')
    await new Promise(resolve => setTimeout(resolve, 0))
    check('新宿主 onChanged: 父 model/selection 变化后更新直接子 Agent',
        selected.length === 1
        && stable(selected[0]) === stable(parentChoice))

    const request = modern.listenerOf()
    const budgeted = await request?.({ agent: modernChild }, () => Promise.resolve({ provider: 'child', model: 'child-model', maxTokens: 4096 }))
    check('新宿主 agent/request: 只合并输出预算，不改 provider/model/effort（4096 + 4096×0.8 = 7372）',
        stable(budgeted) === stable({ provider: 'child', model: 'child-model', maxTokens: 7372 }))

    // 宿主开着选择时两种新宿主事件都不覆盖
    selected.length = 0
    const enabledCtx = makeCtx({
        selection: { allowedRoutes: () => [] },
        parentOf: id => id === 'p1' ? modernParent : undefined,
        list: [modernParent, modernChild],
        projections: modernProjections,
    })
    installSubagentFollowParent(enabledCtx.ctx)
    await (enabledCtx.eventOf('agent/created') as (payload: { agent: Agent }) => Promise<void>)({ agent: modernChild })
    check('新宿主 hostSelectionEnabled: allowedRoutes() 有值（官方开启）→ 不覆盖子 Agent 的路由',
        selected.length === 0)

    // 已开启但授权表为空：allowedRoutes() 抛错按开启处理，仍不覆盖
    selected.length = 0
    const throwingModern = makeCtx({
        selection: { allowedRoutes() { throw new Error('已开启但授权表为空') } },
        parentOf: id => id === 'p1' ? modernParent : undefined,
        list: [modernParent, modernChild],
        projections: modernProjections,
    })
    installSubagentFollowParent(throwingModern.ctx)
    await (throwingModern.eventOf('agent/created') as (payload: { agent: Agent }) => Promise<void>)({ agent: modernChild })
    check('新宿主 hostSelectionEnabled: allowedRoutes() 因空授权表抛错 → 按开启处理（不覆盖、不拖垮）',
        selected.length === 0)

    // 收尾把配置源放回默认，避免影响其余模块
    setConfigSource(() => DEFAULT_CONFIG)
}
