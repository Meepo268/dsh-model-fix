/** 浏览器半调 Node 半的唯一出口：三个 channel RPC 写回端点、一条语言上报与两条进度流的读流。
 * 卡片只消费本文件产出的 `RpcCarrier`，自己不发起请求 */

import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
// channel RPC 的结果信封
import type { ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import {
    CATALOG_REFRESH_MS, DECLARATION_REFRESH_MS,
    ENDPOINT_ADOPT_MODELS, ENDPOINT_FETCH_CATALOG,
    ENDPOINT_FORCE_UPDATE, ENDPOINT_MODELS_EDITING, ENDPOINT_REFRESH_DECLARATIONS, ENDPOINT_REPORT_LOCALE, ENDPOINT_RESET_MODELS,
    ENDPOINT_RESTORE_MODELS, ENDPOINT_SET_SOURCE, ENDPOINT_SOURCES, ENDPOINT_SET_SUBAGENT_EFFORT, ENDPOINT_SUBAGENT_EFFORTS,
    PLUGIN_NS, PROBE_STREAM_URL, VERIFY_STREAM_URL, WRITEBACK_MS,
} from '@/shared/constants'
import { decodeProgressFrame } from '@/shared/verify-progress'
import type { VerifyProgressUpdate, VerifySummary } from '@/shared/verify-progress'
import type { VerifyTarget } from '@/client/model'

/** 浏览器半经本文件调 Node 半的调用面：三个写回端点（各带 `WRITEBACK_MS` 等待上限）、语言上报与两条诊断链的读流 */
export interface RpcCarrier {
    /** 「立即更新」：先重抓上游声明，再按最新值整片覆盖；返回 `{ changed, providers, models, refetched, upstreamEmpty }`。
     * 等待上限同「刷新声明」——它要真的打一轮网关端点，10 秒不够 */
    forceUpdate: () => Promise<ConnectionRpcResult<unknown>>
    /** 「拉取目录」：重抓 models.dev 的目录数据（不是网关声明）再按既有闸门补填；返回 `{ providers, models, changed, written }`。
     * `written=false` 表示这次没写缓存（内容无变化，或写入被跳过/失败）——排查时先看这一个字段 */
    fetchCatalog: () => Promise<ConnectionRpcResult<unknown>>
    /** 重置推理级别 RPC：仅剔除模型上的 reasoningEfforts（上下文 / 输出上限 / 图片模态可在模型页自行设置，不清除；excludes 命中跳过），配置段原样保留；返回受影响的模型数 */
    resetModels: () => Promise<ConnectionRpcResult<unknown>>
    /** 恢复备份 RPC：回退启动时备份到当前配置（共有 provider 的共有 model 回退，其下被删的 model 复活）；返回被恢复与复活的模型数 */
    restoreModels: () => Promise<ConnectionRpcResult<unknown>>
    /** 语言上报：把浏览器界面语言告知 Node 半（取值链见 `src/effort-name.ts`）；无等待上限——失败由调用方重报 */
    reportLocale: (locale: string) => Promise<ConnectionRpcResult<unknown>>
    /** 参数来源快照（只读）：读整份配置 + 目录 + 上游声明后装配的弹层数据；等待上限同写回端点 */
    sources: () => Promise<ConnectionRpcResult<unknown>>
    /** 写一个模型的参数来源 pin（空串 = 回到自动）；写回由 `settings/document-updated` 触发填充，本调用只落 pin */
    setSource: (provider: string, model: string, source: string) => Promise<ConnectionRpcResult<unknown>>
    /** 刷新上游声明：清掉声明缓存重抓一次，再按既有闸门补填；返回 `{ providers, models, changed, throttled }`。
     * 等待上限比常规写回端点宽——它要真的打一轮网关端点 */
    refreshDeclarations: () => Promise<ConnectionRpcResult<unknown>>
    /** 一键上线：把待上线的对话模型写进模型列表并补参数；空选 = 整批忽略。返回 { added, ignored } */
    adoptModels: (picked: readonly { provider: string; model: string }[]) => Promise<ConnectionRpcResult<unknown>>
    /** 子智能体档位映射目录：官方 allowed routes + 各模型声明档位 + 当前映射（调用方按 `SubagentEffortCatalog` 收窄） */
    subagentEfforts: () => Promise<ConnectionRpcResult<unknown>>
    /** 写一个模型的映射档位；空串 = 删除该行映射 */
    setSubagentEffort: (provider: string, model: string, effort: string) => Promise<ConnectionRpcResult<unknown>>
    /** 验证模型：走进度流端点，对每个勾选模型发一次不带推理级别的最小请求，逐条回调实时进度；整轮跑完回汇总，被中止（停止 / 关窗 / 断连）回 undefined，没能开跑或中途异常则抛错 */
    verifyModels: (
        models: readonly VerifyTarget[],
        onFrame: (frame: VerifyProgressUpdate) => void,
        signal: AbortSignal,
    ) => Promise<VerifySummary | undefined>
    /** 探测档位：终止态语义同 `verifyModels`；未跑满的模型一律还原成预声明之前的形态（口径见 docs/decisions-diagnose.md「探测」） */
    probeEfforts: (
        models: readonly VerifyTarget[],
        flags: { dropUnsupported: boolean; autoWrite: boolean },
        onFrame: (frame: VerifyProgressUpdate) => void,
        signal: AbortSignal,
    ) => Promise<VerifySummary | undefined>
}

/** 模型设置页租约不在卡片调用面里：它只给隐藏 reporter 用，不参与 CardProps 的 extends */
export interface RpcCarrierWithEditing extends RpcCarrier {
    setModelsEditing: (token: string, active: boolean) => Promise<ConnectionRpcResult<unknown>>
}

/** 取一份调用面。`rpc` 是宿主 connection 服务的 client RPC 面（由调用方在子 fiber 内取用后传入） */
export function makeRpcCarrier(rpc: ClientConnectionRpc): RpcCarrierWithEditing {
    const channel = `/${PLUGIN_NS}`
    const forceUpdate = () => rpc.call(channel, ENDPOINT_FORCE_UPDATE, {}, AbortSignal.timeout(DECLARATION_REFRESH_MS))
    const fetchCatalog = () => rpc.call(channel, ENDPOINT_FETCH_CATALOG, {}, AbortSignal.timeout(CATALOG_REFRESH_MS))
    const resetModels = () => rpc.call(channel, ENDPOINT_RESET_MODELS, {}, AbortSignal.timeout(WRITEBACK_MS))
    const adoptModels = (picked: readonly { provider: string; model: string }[]) => rpc.call(channel, ENDPOINT_ADOPT_MODELS, { items: picked }, AbortSignal.timeout(WRITEBACK_MS))
    const subagentEfforts = () => rpc.call(channel, ENDPOINT_SUBAGENT_EFFORTS, {}, AbortSignal.timeout(WRITEBACK_MS))
    const setSubagentEffort = (provider: string, model: string, effort: string) =>
        rpc.call(channel, ENDPOINT_SET_SUBAGENT_EFFORT, { provider, model, effort }, AbortSignal.timeout(WRITEBACK_MS))
    const restoreModels = () => rpc.call(channel, ENDPOINT_RESTORE_MODELS, {}, AbortSignal.timeout(WRITEBACK_MS))
    const reportLocale = (locale: string) => rpc.call(channel, ENDPOINT_REPORT_LOCALE, locale)
    const setModelsEditing = (token: string, active: boolean) =>
        rpc.call(channel, ENDPOINT_MODELS_EDITING, { token, active }, AbortSignal.timeout(WRITEBACK_MS))
    const sources = () => rpc.call(channel, ENDPOINT_SOURCES, {}, AbortSignal.timeout(WRITEBACK_MS))
    const setSource = (provider: string, model: string, source: string) =>
        rpc.call(channel, ENDPOINT_SET_SOURCE, { provider, model, source }, AbortSignal.timeout(WRITEBACK_MS))
    const refreshDeclarations = () =>
        rpc.call(channel, ENDPOINT_REFRESH_DECLARATIONS, {}, AbortSignal.timeout(DECLARATION_REFRESH_MS))
    /** 读一条进度流：POST 载荷，逐帧回调非终帧，收于终帧时返回整轮汇总。
     * 用 `fetch` + `getReader()` 而非 `EventSource`：后者自动重连，而重连等于把整轮重新跑一遍。非 2xx 时优先用响应体文案（Node 半两条流都会给一句中文原因）。
     * 被中止（点停止 / 关窗 / 断连）时返回 `undefined`，那不是失败 */
    const streamSummary = async (
        url: string,
        body: unknown,
        onFrame: (frame: VerifyProgressUpdate) => void,
        signal: AbortSignal,
    ): Promise<VerifySummary | undefined> => {
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
                signal,
            })
            if (!response.ok || response.body === null) {
                const reason = (await response.text().catch(() => '')).trim()
                throw new Error(reason === '' ? `HTTP ${response.status}` : reason)
            }
            const reader = response.body.getReader()
            const decoder = new TextDecoder()
            let buffer = ''
            let summary: VerifySummary | undefined
            let failure: string | undefined
            for (;;) {
                const { done, value } = await reader.read()
                // 解码走 stream 模式：多字节字符可能横跨两个分片边界
                if (value !== undefined) buffer += decoder.decode(value, { stream: true })
                // SSE 以空行分帧；末尾不足一帧的残片留给下一批
                let cut = buffer.indexOf('\n\n')
                while (cut !== -1) {
                    const frame = decodeProgressFrame(buffer.slice(0, cut))
                    buffer = buffer.slice(cut + 2)
                    cut = buffer.indexOf('\n\n')
                    if (frame === undefined) continue
                    if (frame.type === 'done') summary = frame.summary
                    else if (frame.type === 'failed') failure = frame.message
                    else onFrame(frame)
                }
                if (done) break
            }
            if (failure !== undefined) throw new Error(failure)
            return summary
        } catch (error) {
            if (signal.aborted) return undefined
            throw error
        }
    }
    /** 验证模型：载荷是卡片按勾选收敛好的「提供方 / 模型」清单（每模型一条不带档位参数的请求）。走独立的进度流端点而非 channel RPC——一次调用要回持续多帧的响应。用文档相对路由（去掉前导斜杠）是宿主对浏览器侧的约定，两侧同取 `src/shared/constants.ts` 的同一常量 */
    const verifyModels = (models: readonly VerifyTarget[], onFrame: (frame: VerifyProgressUpdate) => void, signal: AbortSignal) =>
        streamSummary(VERIFY_STREAM_URL, { models }, onFrame, signal)
    /** 探测档位：载荷与验证同形，另带两个开关，须与 Node 半共用同一个值——「剔除不支持」决定收敛口径；「自动写入」关闭时 Node 半在探测结束后只把预声明原样收回 */
    const probeEfforts = (
        models: readonly VerifyTarget[],
        flags: { dropUnsupported: boolean; autoWrite: boolean },
        onFrame: (frame: VerifyProgressUpdate) => void,
        signal: AbortSignal,
    ) => streamSummary(PROBE_STREAM_URL, { models, ...flags }, onFrame, signal)
    return {
        forceUpdate, fetchCatalog, resetModels, restoreModels, reportLocale, setModelsEditing, sources, setSource,
        adoptModels, subagentEfforts, setSubagentEffort,
        refreshDeclarations, verifyModels, probeEfforts,
    }
}
