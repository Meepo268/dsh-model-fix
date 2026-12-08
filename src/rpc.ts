/** RPC 端点：forceUpdate / resetModels / restoreModels 三个写回端点（共用事件流守卫互斥）+ reportLocale 语言上报
 * + sources / setSource 「参数来源」读写 + refreshDeclarations 手动刷新上游声明 + fetchCatalog 手动拉取目录；
 * 验证与探测档位的进度各开一条 `connection.fetch` exact 路由。
 * 通道优先挂宿主 `connection.rpc.handle`（信封、信任围栏、浏览器会话认证全在宿主里，与 `/api` 同一条路），
 * 拿不到时退回自建的 `webServer` 前缀路由（见 `src/rpc-route.ts`） */

import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler, ConnectionRpcResult, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
// ctx.llm 服务面声明合并（仅 type-only，不引运行期依赖；LLM 服务是插件 inject 依赖，装载即在）
import type {} from '@deepseek-ai/dsh-llm'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { SettingsPathOp } from '@deepseek-ai/dsh-settings'
import {
    API_NS, DECLARATION_REFRESH_THROTTLE_MS, ENDPOINT_ADOPT_MODELS, ENDPOINT_FETCH_CATALOG, ENDPOINT_FORCE_UPDATE,
    ENDPOINT_MODELS_EDITING, ENDPOINT_REFRESH_DECLARATIONS,
    ENDPOINT_REPORT_LOCALE, FORCE_COOLDOWN_MS,
    ENDPOINT_RESET_MODELS, ENDPOINT_RESTORE_MODELS,
    ENDPOINT_SET_SOURCE, ENDPOINT_SOURCES,
    ENDPOINT_SET_SUBAGENT_EFFORT, ENDPOINT_SUBAGENT_EFFORTS,
    PLUGIN_NAME, PLUGIN_NS, PROBE_STREAM_ROUTE, SUBAGENT_EFFORTS_KEY, VERIFY_STREAM_ROUTE,
} from '@/shared/constants'
import { errorText } from '@/shared/errors'
import { logLine } from '@/log'
import { encodeProgressFrame } from '@/shared/verify-progress'
import type { VerifyProgressFrame, VerifySummary } from '@/shared/verify-progress'
import type { ProbeRunOptions } from '@/probe-engine'
import { cacheWriteInfo, catalogInfo, fetchLatest, getCatalog, readCache, setCatalog } from '@/catalog'
import { resolveConfig } from '@/config'
import { adoptPending, type PendingRef } from '@/adopt'
import { fix, lastFixReport } from '@/fix'
import { reportLocale } from '@/effort-name'
import { endIgnoreAll, isIgnoreAll, startIgnoreAll } from '@/guard'
import { modelsEditingNow, touchModelsEditing } from '@/edit-lock'
import { queueTask } from '@/host'
import { probeAndFill } from '@/probe'
import { resetModels } from '@/reset'
import { restoreModels } from '@/restore'
import { descriptorOf, ownSection } from '@/section'
import { parseSubagentEffortMap } from '@/shared/effort-map'
import type { SubagentEffortCatalog } from '@/shared/types'
import { buildSourceSnapshot } from '@/source'
import { CONFIG_VERSION, versionKey } from '@/shared/config-schema'
import { providersOf } from '@/shared/types'
import { fetchDeclarations, clearUpstreamCache, summarizeDeclarations } from '@/upstream'
import { verifyModels } from '@/verify'
import { createChannelRoute } from '@/rpc-route'
import type { ChannelFence, EndpointHandler } from '@/rpc-route'

/** 一轮执行的入口：载荷 → 进度帧 → 终帧。验证与探测档位同型，只有执行器不同 */
type ProgressRunner = (payload: unknown, options: ProbeRunOptions) => Promise<VerifySummary>

/** 守卫已开（另一写回在途）时的统一拒绝结果 */
const writeInProgress = (): ConnectionRpcResult<unknown> => ({
    ok: false,
    error: { code: 'model-fix/write-in-progress', message: '另一操作进行中，请稍后重试', details: {} },
})

/** 最近一次真正打网关端点的时刻（两个端点共享）：5 秒内的重复点击不再重抓，10 秒内的「刷新声明」直接回 throttled */
let lastFetchAt = 0

/** 有无值得抓取的提供方（`http(s)` baseURL 才算）：都没有时不能把「上游没声明」报成「上游未响应」 */
function hasFetchableProvider(providers: Record<string, unknown>): boolean {
    return Object.values(providers).some((profile) => {
        if (typeof profile !== 'object' || profile === null) return false
        const baseURL = (profile as { baseURL?: unknown }).baseURL
        return typeof baseURL === 'string' && /^https?:\/\//i.test(baseURL)
    })
}

/** 「立即更新」：先重抓上游声明（不清缓存就抓不动），再按最新值整片覆盖（`force=true`）。
 * 连点由浏览器侧 5 秒禁用承担；这里那道同名窗口只作跨席位兜底——窗口内跳过重抓、**照常覆盖**（用户要的是结果，不是被拒） */
async function handleForceUpdate(ctx: Context): Promise<ConnectionRpcResult<unknown>> {
    if (isIgnoreAll()) return writeInProgress()
    const now = Date.now()
    const refetch = now - lastFetchAt >= FORCE_COOLDOWN_MS
    if (refetch) lastFetchAt = now
    startIgnoreAll()
    try {
        const providers = providersOf(descriptorOf(ctx, API_NS)?.user) ?? {}
        if (refetch) clearUpstreamCache()
        const declarations = refetch ? await fetchDeclarations(ctx, providers) : undefined
        const changed = await fix(ctx, true)
        const summary = summarizeDeclarations(declarations)
        const upstreamEmpty = refetch && hasFetchableProvider(providers) && summary.models === 0
        logLine(`${PLUGIN_NAME}: 立即更新完成：重抓=${refetch ? '是' : '否'}，声明 ${summary.providers} 家/${summary.models} 条，覆盖 ${changed} 个模型`)
        return {
            ok: true,
            value: {
                changed,
                providers: summary.providers,
                models: summary.models,
                refetched: refetch,
                // 有可抓的提供方、抓完却一条声明都没有：网关没响应或没声明，本次覆盖用的是目录值
                upstreamEmpty,
            },
        }
    } catch (error) {
        logLine(`${PLUGIN_NAME}: 立即更新失败：${errorText(error)}`)
        return { ok: false, error: { code: 'model-fix/force-update-failed', message: errorText(error), details: {} } }
    } finally {
        endIgnoreAll()
    }
}

/** 「拉取目录」：重抓 models.dev 的**目录数据本身**（不是网关声明）并补一轮填充。
 * 与「立即更新」的分工：那条换的是上游声明（数据来源优先级里的第二档），这条换的是目录（第三档）；
 * 目录平时只在启动链 6 小时过期时才自动重拉，因此「上游改了但目录还旧」需要一个人工入口。
 * 失败不阻塞：抓取自带 10 秒超时（`FETCH_MS`），失败即以错误结果返回，界面只出一条提示，卡片不会挂在占用态。
 * 返回值里的 `written` 是排查用的事实：抓到数据却没落盘时，界面能说清「缓存没写成」而不是让用户以为网络坏了 */
async function handleFetchCatalog(ctx: Context): Promise<ConnectionRpcResult<unknown>> {
    if (isIgnoreAll()) return writeInProgress()
    const before = cacheWriteInfo().writtenAt
    startIgnoreAll()
    try {
        const indexed = await fetchLatest(ctx)
        setCatalog(indexed, 'network')
        const changed = await fix(ctx)
        const view = catalogInfo()
        const written = cacheWriteInfo().writtenAt > before
        logLine(`${PLUGIN_NAME}: 拉取目录完成：${view.providers} 家/${view.models} 个模型，落盘=${written ? '是' : '否'}，覆盖 ${changed} 个模型`)
        return {
            ok: true,
            value: {
                providers: view.providers,
                models: view.models,
                changed,
                written,
            },
        }
    } catch (error) {
        logLine(`${PLUGIN_NAME}: 拉取目录失败：${errorText(error)}`)
        return { ok: false, error: { code: 'model-fix/fetch-catalog-failed', message: errorText(error), details: {} } }
    } finally {
        endIgnoreAll()
    }
}

/** 重置推理级别：守卫已开即拒 */
async function handleResetModels(ctx: Context): Promise<ConnectionRpcResult<unknown>> {
    if (isIgnoreAll()) return writeInProgress()
    try {
        return { ok: true, value: { changed: await resetModels(ctx) } }
    } catch (error) {
        return { ok: false, error: { code: 'model-fix/reset-models-failed', message: errorText(error), details: {} } }
    }
}

/** 恢复备份：守卫已开即拒 */
async function handleRestoreModels(ctx: Context): Promise<ConnectionRpcResult<unknown>> {
    if (isIgnoreAll()) return writeInProgress()
    try {
        return { ok: true, value: { changed: await restoreModels(ctx) } }
    } catch (error) {
        return { ok: false, error: { code: 'model-fix/restore-models-failed', message: errorText(error), details: {} } }
    }
}

/** 一键上线：把 `pending` 里勾选的对话模型写进模型列表，再跑一轮填充补参数；空选 = 整批忽略（守卫已开即拒） */
async function handleAdoptModels(ctx: Context, payload: unknown): Promise<ConnectionRpcResult<unknown>> {
    if (isIgnoreAll()) return writeInProgress()
    startIgnoreAll()
    try {
        const parsed = parseAdopt(payload)
        if (!parsed) return { ok: false, error: { code: 'model-fix/adopt-models-invalid', message: '一键上线载荷非法', details: {} } }
        const result = await adoptPending(ctx, parsed)
        logLine(`${PLUGIN_NAME}: 待上线处理：上线 ${result.added.length} 个，忽略 ${result.ignored.length} 个`)
        return { ok: true, value: result }
    } catch (error) {
        logLine(`${PLUGIN_NAME}: 一键上线失败：${errorText(error)}`)
        return { ok: false, error: { code: 'model-fix/adopt-models-failed', message: errorText(error), details: {} } }
    } finally {
        endIgnoreAll()
    }
}

/** 一键上线载荷：勾选的条目列表 */
function parseAdopt(payload: unknown): PendingRef[] | undefined {
    if (typeof payload !== 'object' || payload === null) return
    const items = (payload as { items?: unknown }).items
    if (!Array.isArray(items)) return
    const picked: PendingRef[] = []
    for (const item of items) {
        if (typeof item !== 'object' || item === null) continue
        const { provider, model } = item as Record<string, unknown>
        if (typeof provider !== 'string' || provider === '') continue
        if (typeof model !== 'string' || model === '') continue
        picked.push({ provider, model })
    }
    return picked
}

/** 模型设置页租约：打开/心跳时占住，关闭时释放；释放后补跑一轮因租约跳过的填充。
 * 延迟半秒再跑，给 React StrictMode / 路由切换的「卸载后又挂回」留出续租窗口 */
function handleModelsEditing(ctx: Context, payload: unknown): ConnectionRpcResult<unknown> {
    if (typeof payload !== 'object' || payload === null) return modelsEditingInvalid()
    const { token, active } = payload as { token?: unknown; active?: unknown }
    if (typeof token !== 'string' || token === '' || typeof active !== 'boolean') return modelsEditingInvalid()
    const wasEditing = modelsEditingNow()
    const editing = touchModelsEditing(token, active)
    if (wasEditing && !editing) {
        setTimeout(() => {
            if (modelsEditingNow()) return
            void fix(ctx).catch((error: unknown) => {
                logLine(`${PLUGIN_NAME}: 模型设置页关闭后补填失败：${errorText(error)}`)
            })
        }, 500)
    }
    return { ok: true, value: { editing } }
}

/** 租约载荷非法 */
function modelsEditingInvalid(): ConnectionRpcResult<unknown> {
    return { ok: false, error: { code: 'model-fix/models-editing-invalid', message: '模型设置页租约载荷非法', details: {} } }
}

/** 宿主官方「允许 Agent 为子智能体选择模型」的只读面（按契约复制） */
interface HostSubagentSelection {
    allowedRoutes?(): readonly { readonly provider: string; readonly model: string }[] | undefined
}

/** 宿主 LLM 模型信息里与档位有关的那一丁点面 */
interface HostEffortLlm {
    resolveModelInfo(provider: string, model: string): Promise<{
        readonly reasoning?: {
            readonly efforts: readonly { readonly id: string }[]
            readonly defaultEffort?: string
        }
    }>
}

/** 读官方 allowed routes 与每个模型声明的档位，连同自有段里的映射一起给浏览器半 */
async function handleSubagentEfforts(ctx: Context): Promise<ConnectionRpcResult<unknown>> {
    const mapping = parseSubagentEffortMap(ownSection(ctx)?.[SUBAGENT_EFFORTS_KEY])
    const selection = ctx.get('subagentModelSelection') as HostSubagentSelection | undefined
    const llm = ctx.get('llm') as HostEffortLlm | undefined
    const disabled: SubagentEffortCatalog = { enabled: false, routes: [], mapping }
    if (selection === undefined || typeof selection.allowedRoutes !== 'function' || llm === undefined) {
        return { ok: true, value: disabled }
    }
    let routes: readonly { readonly provider: string; readonly model: string }[]
    try {
        const allowed = selection.allowedRoutes()
        if (allowed === undefined) return { ok: true, value: disabled }
        routes = allowed
    } catch {
        // 已开启但授权表为空：官方会拒绝委派；这里仍按“开启”展示空表，让用户看到状态
        return { ok: true, value: { enabled: true, routes: [], mapping } }
    }
    const items = await Promise.all(routes.map(async (route) => {
        try {
            const info = await llm.resolveModelInfo(route.provider, route.model)
            return {
                provider: route.provider,
                model: route.model,
                efforts: (info.reasoning?.efforts ?? []).map((effort) => String(effort.id)),
                ...info.reasoning?.defaultEffort === undefined ? {} : { defaultEffort: String(info.reasoning.defaultEffort) },
            }
        } catch {
            return { provider: route.provider, model: route.model, efforts: [] }
        }
    }))
    return { ok: true, value: { enabled: true, routes: items, mapping } satisfies SubagentEffortCatalog }
}

/** 写一个模型的映射档位（空串删除）；只动自有段 `subagentEfforts`，不碰 version 快照 */
async function handleSetSubagentEffort(ctx: Context, payload: unknown): Promise<ConnectionRpcResult<unknown>> {
    if (typeof payload !== 'object' || payload === null) return setSubagentEffortInvalid()
    const { provider, model, effort } = payload as { provider?: unknown; model?: unknown; effort?: unknown }
    if (typeof provider !== 'string' || provider === ''
        || typeof model !== 'string' || model === ''
        || typeof effort !== 'string') return setSubagentEffortInvalid()
    const descriptor = descriptorOf(ctx, PLUGIN_NS)
    if (!descriptor) {
        return { ok: false, error: { code: 'model-fix/config-unreadable', message: `${PLUGIN_NAME}: 自有配置段 ${PLUGIN_NS} 不可读`, details: {} } }
    }
    const path = [SUBAGENT_EFFORTS_KEY, provider, model]
    const op: SettingsPathOp = effort === '' ? { op: 'unset', path } : { op: 'set', path, value: effort }
    try {
        await queueTask(() => ctx.settings.mutate(PLUGIN_NS, [op], descriptor.revision))
        return { ok: true, value: {} }
    } catch (error) {
        return { ok: false, error: { code: 'model-fix/set-subagent-effort-failed', message: errorText(error), details: {} } }
    }
}

/** 子智能体档位载荷非法 */
function setSubagentEffortInvalid(): ConnectionRpcResult<unknown> {
    return { ok: false, error: { code: 'model-fix/set-subagent-effort-invalid', message: '子智能体档位载荷非法', details: {} } }
}

/** 浏览器半启动时上报探测语言：Node 侧没有 locale 服务，见 effort-name.ts 的语言解析 */
function handleReportLocale(payload: unknown): ConnectionRpcResult<unknown> {
    reportLocale(payload)
    return { ok: true, value: {} }
}

/** 「参数来源」载荷：模型定位 + 来源值（空串 = 回到自动） */
interface SetSourcePayload {
    provider: string
    model: string
    source: string
}

/** 校验「参数来源」载荷：provider / model 必须是非空字符串，source 允许空串（= 自动） */
function parseSetSource(payload: unknown): SetSourcePayload | undefined {
    if (typeof payload !== 'object' || payload === null) return
    const { provider, model, source } = payload as Record<string, unknown>
    if (typeof provider !== 'string' || provider === '') return
    if (typeof model !== 'string' || model === '') return
    if (typeof source !== 'string') return
    return { provider, model, source }
}

/** 参数来源快照（只读）：读 `llm-pi-ai` 的提供方与模型，装配上游声明后交给纯函数出视图 */
async function handleSources(ctx: Context): Promise<ConnectionRpcResult<unknown>> {
    try {
        const providers = providersOf(descriptorOf(ctx, API_NS)?.user) ?? {}
        const declarations = await fetchDeclarations(ctx, providers)
        const config = resolveConfig(descriptorOf(ctx, PLUGIN_NS)?.user)
        // 自愈：宿主里没有索引时当场重读一次磁盘缓存。启动链若因竞态或异常没填上，这里能让下拉当场恢复而不必重启；
        // 仍然为空时 `catalogInfo()` 会带上失败原因，弹层顶部那行就能分辨「目录空」与「没匹配上」
        let indexed = getCatalog()
        if (indexed.groups.size === 0) {
            const cached = await readCache((message) => ctx.logger.warn(message))
            if (cached) {
                setCatalog(cached, 'cache')
                indexed = cached
            }
        }
        return { ok: true, value: buildSourceSnapshot(config, providers, indexed, declarations, catalogInfo()) }
    } catch (error) {
        return { ok: false, error: { code: 'model-fix/sources-failed', message: errorText(error), details: {} } }
    }
}

/** 写一个模型的参数来源 pin（空串 = 回到自动）：只动自有段的 `sources` 键，
 * 随后的填充由 `settings/document-updated` 的既有接线自动触发，故本端点不自己再跑一轮 */
async function handleSetSource(ctx: Context, payload: unknown): Promise<ConnectionRpcResult<unknown>> {
    const parsed = parseSetSource(payload)
    if (!parsed) return { ok: false, error: { code: 'model-fix/set-source-invalid', message: '参数来源载荷非法', details: {} } }
    const descriptor = descriptorOf(ctx, PLUGIN_NS)
    if (!descriptor) return { ok: false, error: { code: 'model-fix/config-unreadable', message: `${PLUGIN_NAME}: 自有配置段 ${PLUGIN_NS} 不可读`, details: {} } }
    const path = [versionKey(CONFIG_VERSION), 'sources', parsed.provider, parsed.model]
    const source = parsed.source.trim()
    const op: SettingsPathOp = source === '' ? { op: 'unset', path } : { op: 'set', path, value: source }
    try {
        await queueTask(() => ctx.settings.mutate(PLUGIN_NS, [op], descriptor.revision))
        return { ok: true, value: {} }
    } catch (error) {
        return { ok: false, error: { code: 'model-fix/set-source-failed', message: errorText(error), details: {} } }
    }
}

/** 「刷新上游声明」（只挂在「参数来源」弹层）：清声明缓存 → 当场重抓一次 → 按既有闸门补一轮填充。
 * 关键取舍：填充走 `fix(ctx)`（force=false），刷新不是「覆盖手改值」的授权——指纹与「允许更新」开关照旧生效 */
async function handleRefreshDeclarations(ctx: Context): Promise<ConnectionRpcResult<unknown>> {
    if (isIgnoreAll()) return writeInProgress()
    const now = Date.now()
    if (now - lastFetchAt < DECLARATION_REFRESH_THROTTLE_MS) {
        logLine(`${PLUGIN_NAME}: 刷新声明被跳过（${DECLARATION_REFRESH_THROTTLE_MS / 1000} 秒内重复点击）`)
        return { ok: true, value: { providers: 0, models: 0, changed: 0, throttled: true } }
    }
    lastFetchAt = now
    startIgnoreAll()
    try {
        const providers = providersOf(descriptorOf(ctx, API_NS)?.user) ?? {}
        // 不清缓存则 fetchDeclarations 直接回 6 小时内的旧值，这次点击等于什么都没做
        clearUpstreamCache()
        const declarations = await fetchDeclarations(ctx, providers)
        const changed = await fix(ctx)
        const report = lastFixReport()
        const removedCount = report.removed.length
        const summary = summarizeDeclarations(declarations)
        logLine(`${PLUGIN_NAME}: 刷新声明完成：${summary.providers} 家/${summary.models} 条，覆盖 ${changed} 个模型${removedCount > 0 ? `，移除 ${removedCount} 个已下架模型` : ''}`)
        return {
            ok: true,
            value: {
                ...summary,
                changed,
                removed: report.removed,
                discovered: report.discovered,
                throttled: false,
            },
        }
    } catch (error) {
        logLine(`${PLUGIN_NAME}: 刷新声明失败：${errorText(error)}`)
        return { ok: false, error: { code: 'model-fix/refresh-declarations-failed', message: errorText(error), details: {} } }
    } finally {
        endIgnoreAll()
    }
}

/** 宿主 connection 服务上与围栏有关的那一丁点面：0.2.3-alpha 起是 `admit(request) → { peer } | { rejection: 401|403|503 }`，
 * 0.1.x 是 `requestRejection(request) → 401 | 403 | undefined`。两者的判定内容相同（受信来源 + 浏览器会话认证） */
interface FenceRequest {
    readonly headers: Record<string, string | string[] | undefined>
    readonly method?: string | undefined
    readonly url?: string | undefined
    readonly socket?: { readonly destroyed: boolean } | undefined
}

interface FenceHost {
    readonly admit?: (request: FenceRequest) => { readonly peer?: unknown } | { readonly rejection?: number }
    readonly requestRejection?: (request: FenceRequest) => number | undefined
}

/** 合成信任围栏：优先 `admit`（0.2.3-alpha 起的宿主），其次 `requestRejection`（旧宿主），都没有返回 undefined
 * 让路由退回「宿主 auth 传了 peer 才放行」。`admit` 抛错按拒绝处理——围栏要 fail closed，不能靠异常冒到宿主变成 400 */
export function fenceOf(connection: unknown): ChannelFence | undefined {
    const host = connection as FenceHost
    if (typeof host.admit === 'function') {
        const admit = host.admit.bind(host)
        return (request) => {
            let admission: ReturnType<NonNullable<FenceHost['admit']>>
            try {
                admission = admit({
                    headers: request.headers,
                    method: request.method,
                    url: request.url,
                    socket: request.socket,
                })
            } catch {
                return 403
            }
            return 'rejection' in admission ? admission.rejection : undefined
        }
    }
    if (typeof host.requestRejection === 'function') {
        const rejectionOf = host.requestRejection.bind(host)
        return (request) => rejectionOf(request)
    }
    return undefined
}

/** 宿主 channel 注册面：`connection.rpc.handle(channel, handler) → 异步 disposer`。
 * 0.2.3-alpha 起 `get rpc()` 只把 `register` 绑给调用方，不再求值 `owner.webServer`，
 * 因此在 Node 半可以安全取用；旧宿主上取值或注册可能抛错，一律当作「不可用」返回 undefined 交给兜底路由 */
interface HostChannelRpc {
    readonly handle?: (channel: string, handler: ConnectionRpcHandler) => () => Promise<void>
}

/** 把通道挂到宿主 RPC 注册表；返回 disposer，宿主不提供这条面（或当场抛错）时返回 undefined */
export function registerHostChannel(
    connection: unknown,
    channel: string,
    handler: EndpointHandler,
): (() => void) | undefined {
    let rpc: HostChannelRpc | undefined
    try {
        rpc = (connection as { rpc?: HostChannelRpc }).rpc
    } catch {
        return undefined
    }
    const handle = rpc?.handle
    if (typeof handle !== 'function') return undefined
    try {
        const dispose = handle.call(rpc, channel, (endpoint, payload, signal) => handler(endpoint, payload, signal))
        logLine(`${PLUGIN_NAME}: 通道 ${channel} 挂在宿主 connection.rpc 上`)
        return () => {
            void dispose()
        }
    } catch (error) {
        logLine(`${PLUGIN_NAME}: 宿主 connection.rpc 注册失败，改用自建路由：${errorText(error)}`)
        return undefined
    }
}

/** 注册一个 channel（三个写回端点 + 三条「参数来源/目录」端点 + 语言上报）；register 返回 disposer，经 ctx.effect 挂卸载自动回收 */
export function installRpc(ctx: Context): void {
    // 子 fiber 声明 connection + webServer；无 webServer 的 profile（如 headless）下子 fiber 不启动，其余功能不受影响
    ctx.inject(['connection', 'webServer'], (rpcCtx) => {
        const connection = rpcCtx.get('connection') as Pick<HostConnectionService, 'fetch'>
        const webServer = rpcCtx.get('webServer') as WebServer
        rpcCtx.effect(() => {
            const channel = `/${PLUGIN_NS}`
            // 三个写回端点都不读载荷（各按整份配置重算、或剔除模型上的推理级别）；只有语言上报读
            const handler: EndpointHandler = async (endpoint, payload) => {
                switch (endpoint) {
                    case ENDPOINT_FORCE_UPDATE: return handleForceUpdate(ctx)
                    case ENDPOINT_FETCH_CATALOG: return handleFetchCatalog(ctx)
                    case ENDPOINT_RESET_MODELS: return handleResetModels(ctx)
                    case ENDPOINT_RESTORE_MODELS: return handleRestoreModels(ctx)
                    case ENDPOINT_REPORT_LOCALE: return handleReportLocale(payload)
                    case ENDPOINT_SOURCES: return handleSources(ctx)
                    case ENDPOINT_SET_SOURCE: return handleSetSource(ctx, payload)
                    case ENDPOINT_REFRESH_DECLARATIONS: return handleRefreshDeclarations(ctx)
                    case ENDPOINT_ADOPT_MODELS: return handleAdoptModels(ctx, payload)
                    case ENDPOINT_MODELS_EDITING: return handleModelsEditing(ctx, payload)
                    case ENDPOINT_SUBAGENT_EFFORTS: return handleSubagentEfforts(ctx)
                    case ENDPOINT_SET_SUBAGENT_EFFORT: return handleSetSubagentEffort(ctx, payload)

                    default:
                        return { ok: false, error: { code: 'model-fix/unknown-endpoint', message: `未知端点：${endpoint}`, details: {} } }
                }
            }
            // 优先把通道挂到宿主的 RPC 注册表上：信封解析、Method/Content-Type 校验、信任围栏与浏览器会话认证
            // 都由宿主完成，与官方 `/api` 通道走同一条路（自建路由要自己复刻这一整套，且宿主围栏一改就跟着坏）
            let disposeChannel = registerHostChannel(connection, channel, handler)
            // 兜底：宿主没有可用 `connection.rpc.handle`（或它当场抛错）时自建前缀路由，
            // auth 不显式写——宿主对路由的默认策略就是 required（未认证不派发、认证过才给 peer），
            // 而 0.1.x 的 WebRoute 还没有这个字段，省略它两边都成立
            if (disposeChannel === undefined) {
                const fence = fenceOf(connection)
                disposeChannel = webServer.register({ kind: 'prefix', path: channel, handler: createChannelRoute(fence, channel, handler) })
            }
            // 两条进度流走 connection.fetch exact 路由（RPC 一次调用只对应一个 JSON 结果，装不下持续多帧的响应）
            const disposeStream = connection.fetch.register({
                path: VERIFY_STREAM_ROUTE,
                methods: ['POST'],
                requestBody: 'buffered',
                fetch: progressStreamFetch((payload, options) => verifyModels(ctx.llm, payload, options)),
            })
            // 探测档位的流多带一个 ctx：它一轮之内要写两次配置（预声明 + 收敛），都在守卫内完成
            const disposeProbe = connection.fetch.register({
                path: PROBE_STREAM_ROUTE,
                methods: ['POST'],
                requestBody: 'buffered',
                fetch: progressStreamFetch((payload, options) => probeAndFill(ctx, ctx.llm, payload, options), true),
            })
            return () => {
                disposeChannel()
                void disposeStream() // fetch.register 的 disposer 是异步的，effect 只负责同步调用它
                void disposeProbe()
            }
        }, `${PLUGIN_NAME}: rpc`)
    })
}

/** 进度流的 Fetch 实现：请求体是模型清单，响应以 SSE 分帧。
 * 走 `connection.fetch.register` 而非 `webServer.register`：前者代管信任围栏、浏览器认证与客户端断开 → `request.signal`。
 * 验证与探测档位共用此实现（线上形状同形，只有执行器不同）；`needsIdleGuard` 只给写配置的那条流（与写回端点互斥，已开即拒 409）。
 * 执行器抛错收于 `failed` 终帧，客户端已中止则不发（停止不是失败） */
export function progressStreamFetch(
    run: ProgressRunner,
    needsIdleGuard = false,
): (request: Request) => Promise<Response> {
    const encoder = new TextEncoder()
    return async (request) => {
        let payload: unknown
        try {
            payload = await request.json()
        } catch {
            return new Response('invalid json body', { status: 400 })
        }
        // 写配置的流（探测档位）在此查守卫：载荷先解析，判定与执行器置位之间无 await，并发请求不会双双通过
        if (needsIdleGuard && isIgnoreAll()) return new Response('另一操作进行中，请稍后重试', { status: 409 })
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                const settle = (): void => {
                    try {
                        controller.close()
                    } catch {
                        // 客户端已断开，控制器随之失效，不必上报
                    }
                }
                const push = (frame: VerifyProgressFrame): void => {
                    try {
                        controller.enqueue(encoder.encode(encodeProgressFrame(frame)))
                    } catch {
                        // 同上：流已不可写，执行器随即随 signal 停下
                    }
                }
                run(payload, {
                    // 客户端断开时 request.signal 中止，让执行循环早停（即用即弃的诊断，用户已不在）
                    signal: request.signal,
                    onProgress: push,
                }).then(settle, (error: unknown) => {
                    if (!request.signal.aborted) push({ type: 'failed', message: errorText(error) })
                    settle()
                })
            },
        })
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }
}
