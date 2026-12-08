/** 模型参数填充卡片（浏览器半）：复刻官方插件卡的可折叠卡片。六处挂载点（四个席位 + 输入框 / 悬浮按钮两处弹层）共用同一外壳，差异只有折叠态策略与是否允许折叠。
 * 本文件只做**卡片外壳的编排**：草稿与保存、三个写回动作、四层二次确认、瓦片与 footer 渲染；诊断两条链在 `card-verify.ts` / `card-probe.ts`，弹层外壳在 `diagnose-dialog.tsx`，记录区文案层在 `card-records.ts`。
 * 展开体为六张瓦片（顺序由 TILE_ORDER 单一分发），瓦片手风琴：默认收起、同时只开一个。编辑只改本地草稿，「保存」才经 settings scope 原子写当前版本快照键（efforts 取写入当刻实时值，卡片不拥有该字段）。
 * 样式数值见 `card-styles.ts`。行为细节见 docs/decisions-ui.md「卡片与编排」 */

import { useCallback, useLayoutEffect, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
// primitives 由宿主模块表注入
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
// RPC 返回信封：写回结果的读取走 reportWriteback
import type { ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
// scope 类型来自本项目的 ConfigForm decode 包装层
import type { DecodedScope } from '@/client/scope'
import { ensureStyles } from '@/client/card-styles'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
    VERSION_KEY,
    addExclude,
    applyGroup,
    groupAllPicked,
    groupValue,
    isDirty,
    masterValue,
    providerIdsOf,
    removeExclude,
    resolveHits,
    toggleCell,
    verifyCandidatesOf,
    TILE_ORDER,
} from '@/client/model'
import type { Flags, Group, RowKey } from '@/client/model'
import { ExcludesTile, GroupTile } from '@/client/tile'
import { CardMeta } from '@/client/card-meta'
import { ConfirmModal } from '@/client/confirm'
import { DiagnoseDialog } from '@/client/diagnose-dialog'
import { ProbeDialog } from '@/client/probe-dialog'
import type { RpcCarrier } from '@/client/rpc-carrier'
import { errorText } from '@/shared/errors'
import { FORCE_COOLDOWN_MS } from '@/shared/constants'
import { DEFAULT_CONFIG, toStored } from '@/shared/config-schema'
import type { CardBusy, Notice } from '@/client/card-notice'
import { isWritebackTimeout, truncateMessage } from '@/client/card-notice'
import { PendingBanner } from '@/client/pending-banner'
import { SubagentTile } from '@/client/subagent-efforts'
import { useVerifyRun } from '@/client/card-verify'
import { useProbeRun } from '@/client/card-probe'
import type { SubagentEffortCatalog } from '@/shared/types'

/** 瓦片 chevron：宿主 ui-primitives 导出的描边 chevron 图标 */
const CHEVRON_DOWN = primitives.IconChevronDownOutlineRegular
const { Tag } = primitives

/** 卡片组件 props（t 由 locale 席位合成注入；调 Node 半的五个方法取 `RpcCarrier` 调用面，语言上报不经过卡片故不传） */
export interface CardProps extends Omit<RpcCarrier, 'reportLocale'> {
    t: TranslateNS<'settings.modelFix'>
    scope: DecodedScope<Flags>
    /** 宿主 llm-pi-ai 命名空间：只取 snapshot.user 的提供方 id，判定排除项是否命中 */
    providersScope: DecodedScope<readonly unknown[]>
    /** 初始折叠态：详情席位与选项卡席默认展开；模型页 footer 席不传即默认收起。同时决定保存成功后是否自动收起 */
    defaultOpen?: boolean
    /** 是否允许点 header 折叠整卡：输入框弹层传 false（面板尺寸固定，折叠会让面板内容与指针下的尺寸脱钩） */
    collapsible?: boolean
}

export function Card(props: CardProps) {
    useLayoutEffect(() => { ensureStyles() }, [])
    const scope = props.scope
    const { t } = props
    const snap = useSyncExternalStore(scope.subscribe, scope.getSnapshot, scope.getSnapshot)
    // 提供方 id 来源 scope：只消费其 user 层（宿主 describe mirror 保证快照引用稳定）
    const providersScope = props.providersScope
    const providersSnap = useSyncExternalStore(providersScope.subscribe, providersScope.getSnapshot, providersScope.getSnapshot)
    const providerIds = useMemo(
        () => providerIdsOf(providersSnap.status === 'ready' ? providersSnap.user : undefined),
        [providersSnap],
    )
    // 验证候选与提供方 id 同源（同一份 llm-pi-ai user 层）
    const verifyCandidates = useMemo(
        () => verifyCandidatesOf(providersSnap.status === 'ready' ? providersSnap.user : undefined),
        [providersSnap],
    )
    // draft === null 表示未编辑、跟随已存值；首次点击即冻结当前显示值为草稿
    const [draft, setDraft] = useState<Flags | null>(null)
    // 全部写操作共用单一互斥标志（形状见 card-notice.ts 的 CardBusy）
    const [busy, setBusy] = useState<CardBusy>(null)
    const collapsible = props.collapsible !== false
    // 折叠态为卡片本地状态（读姿而非配置）；草稿跨折叠存活
    const [open, setOpen] = useState(collapsible ? (props.defaultOpen ?? false) : true)
    // 保存后自动收起只对默认收起的席位生效（默认展开的席位保存后保持展开）
    const autoCollapse = props.defaultOpen !== true
    // 瓦片折叠态：官方手风琴语义（同时只开一个、默认全收起）
    const [tileOpen, setTileOpen] = useState<string | null>(null)
    // 子智能体档位目录：官方 allowed routes + 各模型声明档位 + 当前映射；独立于版本快照，直接 RPC 读写
    const [effortCatalog, setEffortCatalog] = useState<SubagentEffortCatalog | undefined>(undefined)
    const [effortLoading, setEffortLoading] = useState(false)
    const [effortError, setEffortError] = useState<string | undefined>(undefined)
    const subagentEfforts = props.subagentEfforts
    const loadEfforts = useCallback(() => {
        setEffortLoading(true)
        setEffortError(undefined)
        void subagentEfforts()
            .then((result) => {
                if (result.ok) setEffortCatalog(result.value as SubagentEffortCatalog)
                else setEffortError(result.error.message)
            })
            .catch((error: unknown) => { setEffortError(errorText(error)) })
            .finally(() => { setEffortLoading(false) })
    }, [subagentEfforts])
    useEffect(() => { loadEfforts() }, [loadEfforts])
    // 内联结果提示：常驻至下一次操作（官方 .savedNotice 无定时器，故不设自动淡出）
    const [notice, setNotice] = useState<Notice | null>(null)
    // 四层二次确认各控一个状态（执行态统一在 busy）：三个写回端点 + 清空记忆
    const [confirmOpen, setConfirmOpen] = useState(false)
    const [resetConfirmOpen, setResetConfirmOpen] = useState(false)
    const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false)
    const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
    const saveStarted = useRef(false)
    // 「立即更新」键的冷却：点完禁用 5 秒。连点的代价是各打一轮网关端点（白花额度），
    // 且后端那道窗口对跨席位点击只能「跳过重抓」、挡不住覆盖，故禁用放在浏览器侧才看得见
    const [cooling, setCooling] = useState(false)
    const coolTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
    useEffect(() => () => {
        if (coolTimer.current !== undefined) clearTimeout(coolTimer.current)
    }, [])
    const startCooldown = () => {
        setCooling(true)
        if (coolTimer.current !== undefined) clearTimeout(coolTimer.current)
        coolTimer.current = setTimeout(() => { setCooling(false) }, FORCE_COOLDOWN_MS)
    }

    const saved = snap.value
    const shown = draft ?? saved ?? DEFAULT_CONFIG
    const ready = snap.status === 'ready' && saved !== undefined
    const canWrite = ready && snap.writable === true
    const dirty = draft !== null && saved !== undefined && isDirty(draft, saved)
    // 命中集合按草稿算（编辑中即所见即所得）
    const hits = useMemo(() => resolveHits(shown.excludes, providerIds), [shown.excludes, providerIds])
    // 保存成功（保存结束且 dirty 归 false）后自动收起，仅限默认收起的席位；写失败保留草稿与展开态可重试
    useEffect(() => {
        if (busy === 'save') {
            saveStarted.current = true
            return
        }
        if (busy !== null) return
        if (!saveStarted.current) return
        saveStarted.current = false
        if (!dirty && autoCollapse) setOpen(false)
    }, [busy, dirty, autoCollapse])

    // 「验证模型」「探测档位」的整轮编排内聚在 card-verify.ts / card-probe.ts；
    // hooks 必须在早退 return 之前调用
    const verify = useVerifyRun({
        t,
        busy,
        setBusy,
        candidates: verifyCandidates,
        verifyModels: props.verifyModels,
    })
    const probe = useProbeRun({
        t,
        busy,
        setBusy,
        user: providersSnap.status === 'ready' ? providersSnap.user : undefined,
        probeEfforts: props.probeEfforts,
        onNotice: setNotice,
    })
    // 六个动作键共用一个占用态：任一处在途或任一弹层开着，其余五个一并禁用
    const configLocked = busy !== null || verify.open || probe.open

    // 配置服务不可用：保留静态外壳（无展开语义）
    if (snap.status === 'unavailable') {
        return (
            <div className="dsh-mf-card">
                <div className="dsh-mf-header dsh-mf-headerStatic">
                    <span className="dsh-mf-headText">
                        <span className="dsh-mf-name">{t('title')}</span>
                        <span className="dsh-mf-desc">{t('unavailable')}</span>
                    </span>
                </div>
            </div>
        )
    }

    /**
     * 三个写回动作的结果汇报同形：成功按条数出一句、失败取原因出一句、传输层 reject 与 `ok:false`
     * 走同一条展示路径、收尾一律清占用态，差异只有文案键。
     */
    const reportWriteback = (
        call: Promise<ConnectionRpcResult<unknown>>,
        ok: (count: number) => void,
        failed: (message: string) => void,
        settled?: () => void,
    ): void => {
        call.then((result) => {
            if (result.ok) {
                const value = result.value as { changed?: number } | undefined
                ok(value?.changed ?? 0)
            } else {
                failed(result.error.message)
            }
        })
            .catch((error: unknown) => {
                failed(isWritebackTimeout(error) ? t('writebackTimeout') : errorText(error))
            })
            .finally(() => {
                setBusy(null)
                settled?.()
            })
    }
    // 落草稿；「记住推理级别」由开转关且仍有记忆时立即弹确认。记忆判据取实时值（草稿不拥有 efforts）
    const commitDraft = (next: Flags) => {
        setDraft(next)
        if (
            groupValue(shown, 'userExperience', 'rememberEfforts') &&
            !groupValue(next, 'userExperience', 'rememberEfforts') &&
            Object.keys(snap.value?.efforts ?? {}).length > 0
        ) {
            setClearConfirmOpen(true)
        }
    }
    const onCell = (group: Group, key: RowKey) => {
        setNotice(null)
        commitDraft(toggleCell(shown, group, key))
    }
    // 整组总控：显示值取 masterValue（全开才显示开，部分选中显示关）；点击取反并把该组全部行设为同一值
    const onMaster = (group: Group) => {
        setNotice(null)
        commitDraft(applyGroup(shown, group, !masterValue(shown, group)))
    }
    // 瓦片折叠：官方 toggleRow 同语义——点已开者即收起，否则切到该瓦片
    const onTileToggle = (key: string) => {
        setTileOpen((prev) => (prev === key ? null : key))
    }
    // 排除列表的增删同样只改草稿（保存才落盘），与单格/总控一条路径
    const onAddExclude = (id: string) => {
        setNotice(null)
        setDraft(addExclude(shown, id))
    }
    const onRemoveExclude = (id: string) => {
        setNotice(null)
        setDraft(removeExclude(shown, id))
    }
    // 排查日志开关：设置项而非动作，同样只改草稿、保存才落盘（与瓦片一条路径）。默认关——
    // 只有排查故障时才需要它，平时开着等于给每次启动留一份没人看的文件
    const onToggleLog = () => {
        if (!canWrite) return
        setNotice(null)
        setDraft({ ...shown, debugLog: shown.debugLog !== true })
    }
    const onSave = () => {
        if (!canWrite || !dirty || busy) return
        setNotice(null)
        setBusy('save')
        // 写入成功由宿主回推新 value（dirty 自动归 false，触发自动收起）；失败由 scope 重读恢复，保持 dirty 可重试。
        // efforts 取写入当刻的实时值：卡片不拥有该字段，用草稿副本会覆盖「开卡后切过模型」的记忆
        const liveEfforts = scope.getSnapshot().value?.efforts
        void scope.set(VERSION_KEY, toStored({ ...shown, efforts: liveEfforts ?? shown.efforts }))
            .then(() => {
                // 官方 card-form 范式：写后读回核对，未落地不算成功
                const latest = scope.getSnapshot().value
                if (latest !== undefined && !isDirty(shown, latest)) {
                    setNotice({ text: t('saveDone'), tone: 'success' })
                }
            })
            .catch(() => {
                /* 恢复读由 scope 负责，失败保持 dirty 态可重试 */
            })
            .finally(() => {
                setBusy(null)
            })
    }
    // 取消：草稿归 null 即回到「跟随已存值」形态，dirty 随之消失（不发任何写）
    const onDiscard = () => {
        if (busy === 'save') return
        setNotice(null)
        setDraft(null)
    }
    // 「立即更新」：危险操作先弹 Modal 二次确认；不依赖 canWrite/dirty（不改配置，只按最新值覆盖写回模型字段）。
    // 结果带「重抓规模 + 覆盖数」三个数，与其它写回端点的单值 `changed` 不同形，故不走 reportWriteback
    const onForce = () => {
        if (!ready || busy || cooling) return
        setNotice(null)
        setConfirmOpen(true)
    }
    const runForce = () => {
        setConfirmOpen(false)
        setBusy('force')
        startCooldown()
        void props.forceUpdate()
            .then((result) => {
                if (!result.ok) {
                    setNotice({ text: t('forceFailed', { message: truncateMessage(result.error.message) }), tone: 'error' })
                    return
                }
                const value = result.value as {
                    changed?: number
                    providers?: number
                    models?: number
                    refetched?: boolean
                    upstreamEmpty?: boolean
                } | undefined
                const count = value?.changed ?? 0
                if (count === 0) {
                    setNotice({ text: t('forceNone'), tone: 'success' })
                    return
                }
                // 一条声明都没拿到时本次覆盖用的是目录值：必须说清，否则用户以为用的是网关声明的值
                if (value?.upstreamEmpty === true) {
                    setNotice({ text: t('forceDoneCatalogOnly', { count }), tone: 'error' })
                    return
                }
                setNotice(value?.refetched === false
                    ? { text: t('forceDoneCached', { count }), tone: 'success' }
                    : {
                        text: t('forceDone', { providers: String(value?.providers ?? 0), models: String(value?.models ?? 0), count }),
                        tone: 'success',
                    })
            })
            .catch((error: unknown) => {
                setNotice({
                    text: t('forceFailed', { message: truncateMessage(isWritebackTimeout(error) ? t('writebackTimeout') : errorText(error)) }),
                    tone: 'error',
                })
            })
            .finally(() => { setBusy(null) })
    }
    // 重置推理级别：与强制更新同形（危险键 + 二次确认）；配置段零写入（开关不变），竞态防护由 Node 半事件流守卫负责
    const onReset = () => {
        if (!ready || busy) return
        setNotice(null)
        setResetConfirmOpen(true)
    }
    const runReset = () => {
        setResetConfirmOpen(false)
        setBusy('reset')
        reportWriteback(
            props.resetModels(),
            (count) => setNotice({ text: t('resetDone', { count }), tone: 'success' }),
            (message) => setNotice({ text: t('resetFailed', { message: truncateMessage(message) }), tone: 'error' }),
        )
    }
    // 恢复备份：与重置同形（次级样式 + 二次确认）；回退「备份与当前都存在」的 provider+model，其下被删的 model 复活
    const onRestore = () => {
        if (!ready || busy) return
        setNotice(null)
        setRestoreConfirmOpen(true)
    }
    const runRestore = () => {
        setRestoreConfirmOpen(false)
        setBusy('restore')
        reportWriteback(
            props.restoreModels(),
            (count) => setNotice({ text: t('restoreDone', { count }), tone: 'success' }),
            (message) => setNotice({ text: t('restoreFailed', { message: truncateMessage(message) }), tone: 'error' }),
        )
    }
    // 清空记忆：前端经自有 NS 的 settings scope 直写（与「保存」同一条写通道）；失败要显式提示。
    // 与保存共用 busy 互斥：保存整段写含 efforts 实时值，并发时后落者会覆盖先落者
    const clearEfforts = () => {
        if (busy) return
        setClearConfirmOpen(false)
        setBusy('clear')
        void scope.mutate([{ op: 'set', path: [VERSION_KEY, 'efforts'], value: {} }])
            .then((accepted) => { setNotice({ text: t(accepted ? 'clearEffortsDone' : 'clearEffortsFailed'), tone: accepted ? 'success' : 'error' }) })
            .catch(() => { setNotice({ text: t('clearEffortsFailed'), tone: 'error' }) })
            .finally(() => { setBusy(null) })
    }

    // 结果提示挂在折叠条件之外：收起不吞掉在途/已到的结果
    const isError = notice?.tone === 'error'
    const notices = notice !== null ? (
        <p
            className={isError ? 'dsh-mf-notice dsh-mf-noticeError' : 'dsh-mf-notice dsh-mf-noticeSuccess'}
            role={isError ? 'alert' : 'status'}
            aria-live={isError ? undefined : 'polite'}
        >
            {notice.text}
        </p>
    ) : null
    // 模型上新：一键上线 / 忽略。两者都写回宿主配置，pending 列表随后由 settings 变更事件自然刷新。
    // 「忽略」= 空选提交：adopt 本来就把未勾选的一律记进 known，故不另开端点
    const runPending = async (picked: readonly { provider: string; model: string }[], done: string): Promise<void> => {
        try {
            const result = await props.adoptModels(picked)
            setNotice(result.ok ? { text: done, tone: 'success' } : { text: result.error.message, tone: 'error' })
        } catch (error) {
            setNotice({
                text: truncateMessage(isWritebackTimeout(error) ? t('writebackTimeout') : errorText(error)),
                tone: 'error',
            })
        }
    }
    const onAdoptPending = (picked: readonly { provider: string; model: string }[]): Promise<void> =>
        runPending(picked, t('pendingAdopted'))
    const onDismissPending = (): Promise<void> => runPending([], t('pendingDismissed'))
    // 写一个模型的映射档位：空串删除；成功后只改本地目录，不触发版本快照保存
    const onSetEffort = async (provider: string, model: string, effort: string): Promise<void> => {
        const result = await props.setSubagentEffort(provider, model, effort)
        if (!result.ok) throw new Error(result.error.message)
        setEffortCatalog((prev) => {
            if (prev === undefined) return prev
            const rows = { ...(prev.mapping[provider] ?? {}) }
            if (effort === '') delete rows[model]
            else rows[model] = effort
            const mapping = { ...prev.mapping }
            if (Object.keys(rows).length === 0) delete mapping[provider]
            else mapping[provider] = rows
            return { ...prev, mapping }
        })
    }
    // 正文（状态行 + 瓦片栅格 + footer）：卡片展开体与插件页正文共用，只换容器
    const body = (
        <>
            <PendingBanner
                t={t}
                pending={shown.pending}
                disabled={!canWrite || busy !== null}
                onAdopt={onAdoptPending}
                onDismiss={onDismissPending}
            />
            {!ready ? <p className="dsh-mf-line" role="status">{t('loading')}</p> : null}
            {ready && !snap.writable ? <p className="dsh-mf-line dsh-mf-warn" role="status">{t('readOnly')}</p> : null}
            {/* 五个布尔组由组枚举与键表派生；「排除提供方」与「子智能体档位」形状不同单独分发；顺序见 TILE_ORDER */}
            <div className="dsh-mf-items">
                {TILE_ORDER.map((tile) => tile === 'excludes' ? (
                    <ExcludesTile
                        key={tile}
                        t={t}
                        flags={shown}
                        hits={hits}
                        open={tileOpen === tile}
                        disabled={!canWrite}
                        onToggle={() => { onTileToggle(tile) }}
                        onAdd={onAddExclude}
                        onRemove={onRemoveExclude}
                    />
                ) : tile === 'subagent' ? (
                    <SubagentTile
                        key={tile}
                        t={t}
                        catalog={effortCatalog}
                        loading={effortLoading}
                        error={effortError}
                        open={tileOpen === tile}
                        disabled={!canWrite}
                        followParent={shown.userExperience.followParent}
                        onToggle={() => {
                            onTileToggle(tile)
                            if (tileOpen !== tile) loadEfforts()
                        }}
                        onToggleFollow={() => { onCell('userExperience', 'followParent') }}
                        onChange={onSetEffort}
                    />
                ) : (
                    <GroupTile
                        key={tile}
                        group={tile}
                        t={t}
                        flags={shown}
                        open={tileOpen === tile}
                        disabled={!canWrite}
                        onToggle={() => { onTileToggle(tile) }}
                        onMaster={() => { onMaster(tile) }}
                        onCell={(key) => { onCell(tile, key) }}
                        // 「插件管理」是回入口，恒可见且不可关（故不绑配置键，见 tile.tsx 的 lockedRows）
                        lockedRows={tile === 'behavior' ? [{ label: 'rowShowInPluginManager', tip: 'tipShowInPluginManager' }] : undefined}
                    />
                ))}
            </div>
            <div className="dsh-mf-footer">
                <span className="dsh-mf-actions">
                    {/* 取消键只在有未保存编辑时出现（保存后自动隐去）；保存中保持可见但禁用 */}
                    {dirty ? (
                        <button
                            type="button"
                            className="dsh-mf-discard"
                            disabled={busy === 'save'}
                            onClick={onDiscard}
                        >
                            {t('cancel')}
                        </button>
                    ) : null}
                    <button
                        type="button"
                        className="dsh-mf-save"
                        disabled={!canWrite || !dirty || busy !== null}
                        onClick={onSave}
                    >
                        {busy === 'save' ? t('saving') : t('save')}
                    </button>
                </span>
            </div>
            <div className="dsh-mf-bar">
                <div className="dsh-mf-barGroup">
                    <span className="dsh-mf-barLabel">{t('groupFill')}</span>
                    <span className="dsh-mf-actions">
                        <button
                            type="button"
                            className="dsh-mf-force dsh-mf-hintBtn"
                            disabled={!ready || configLocked || cooling}
                            onClick={onForce}
                        >
                            <span className="dsh-mf-btnMain">{busy === 'force' ? t('forceBusy') : t('force')}</span>
                            <span className="dsh-mf-btnHint">{t('forceHint')}</span>
                        </button>
                    </span>
                </div>
                <div className="dsh-mf-barGroup">
                    <span className="dsh-mf-barLabel">{t('groupDiagnose')}</span>
                    <span className="dsh-mf-actions">
                        {/* 弹层自带额度提示与 warn 语义确认键，已构成自确认，不叠二次确认弹层；触发键同取 warn 语义 */}
                        <button
                            type="button"
                            className="dsh-mf-discard dsh-mf-warn dsh-mf-hintBtn"
                            disabled={!ready || configLocked}
                            onClick={verify.onOpen}
                        >
                            <span className="dsh-mf-btnMain">{t('verify')}</span>
                            <span className="dsh-mf-btnHint">{t('verifyHint')}</span>
                        </button>
                        {/* 与验证同一 warn 语义（花额度且写回）；放在验证之后——写回前用户应已读过只读验证的结论 */}
                        <button
                            type="button"
                            className="dsh-mf-discard dsh-mf-warn dsh-mf-hintBtn"
                            disabled={!ready || configLocked}
                            onClick={probe.onOpen}
                        >
                            <span className="dsh-mf-btnMain">{t('probe')}</span>
                            <span className="dsh-mf-btnHint">{t('probeHint')}</span>
                        </button>
                        {/* 排查日志：设置项而非动作，故与上面两个键同一行但取默认（非 warn）语义；改草稿、保存才落盘 */}
                        <button
                            type="button"
                            className="dsh-mf-discard dsh-mf-hintBtn"
                            disabled={!canWrite || busy !== null}
                            aria-pressed={shown.debugLog === true}
                            onClick={onToggleLog}
                        >
                            <span className="dsh-mf-btnMain">{shown.debugLog === true ? t('logOn') : t('logOff')}</span>
                            <span className="dsh-mf-btnHint">{t('logHint')}</span>
                        </button>
                    </span>
                </div>
                <div className="dsh-mf-barGroup">
                    <span className="dsh-mf-barLabel">{t('groupCleanup')}</span>
                    <span className="dsh-mf-actions">
                        <button
                            type="button"
                            className="dsh-mf-force dsh-mf-hintBtn"
                            disabled={!ready || configLocked}
                            onClick={onReset}
                        >
                            <span className="dsh-mf-btnMain">{busy === 'reset' ? t('resetBusy') : t('reset')}</span>
                            <span className="dsh-mf-btnHint">{t('resetHint')}</span>
                        </button>
                        <button
                            type="button"
                            className="dsh-mf-discard dsh-mf-hintBtn"
                            disabled={!ready || configLocked}
                            onClick={onRestore}
                        >
                            <span className="dsh-mf-btnMain">{busy === 'restore' ? t('restoreBusy') : t('restore')}</span>
                            <span className="dsh-mf-btnHint">{t('restoreHint')}</span>
                        </button>
                    </span>
                </div>
            </div>
            <CardMeta t={t} />
        </>
    )
    // 四层二次确认同形，差异只有标题 / 说明 / 两键文案与红 tint 语义：都归 confirm.tsx 的 ConfirmModal
    const confirms = (
        <>
            <ConfirmModal
                open={confirmOpen}
                onClose={() => { setConfirmOpen(false) }}
                title={t('force')}
                closeLabel={t('close')}
                description={t('forceConfirm')}
                cancelLabel={t('cancel')}
                confirmLabel={t('forceGo')}
                onConfirm={runForce}
                danger
            />
            <ConfirmModal
                open={resetConfirmOpen}
                onClose={() => { setResetConfirmOpen(false) }}
                title={t('reset')}
                closeLabel={t('close')}
                description={t('resetConfirm')}
                cancelLabel={t('cancel')}
                confirmLabel={t('resetGo')}
                onConfirm={runReset}
                danger
            />
            {/* 恢复不上 danger：操作不删用户任何东西，红色与语义不符 */}
            <ConfirmModal
                open={restoreConfirmOpen}
                onClose={() => { setRestoreConfirmOpen(false) }}
                title={t('restore')}
                closeLabel={t('close')}
                description={t('restoreConfirm')}
                cancelLabel={t('cancel')}
                confirmLabel={t('restoreGo')}
                onConfirm={runRestore}
            />
            {/* 清空记忆确认：只问记忆去留（开关此时已转关）；清空即删除类操作，故 danger */}
            <ConfirmModal
                open={clearConfirmOpen}
                onClose={() => { setClearConfirmOpen(false) }}
                title={t('clearEffortsTitle')}
                closeLabel={t('close')}
                description={t('clearEffortsConfirm')}
                cancelLabel={t('clearEffortsKeep')}
                confirmLabel={t('clearEffortsGo')}
                onConfirm={clearEfforts}
                danger
                confirmDisabled={busy !== null}
            />
            <DiagnoseDialog
                t={t}
                titleKey="verifyTitle"
                descriptionKey="verifyDesc"
                quotaKey="verifyQuota"
                modelsTabKey="verifyTabModels"
                recordsTabKey="verifyTabRecords"
                listEmptyKey="verifyEmpty"
                terminalCwdKey="verify"
                terminalCommandKey="verifyCommand"
                runKey="verifyGo"
                stopKey="verifyStop"
                open={verify.open}
                onClose={verify.close}
                running={verify.running}
                idle={busy === null}
                candidates={verifyCandidates}
                picked={verify.picked}
                onTogglePick={verify.togglePick}
                onToggleGroup={verify.toggleGroup}
                tools={verifyCandidates.length === 0 ? [] : [{
                    label: groupAllPicked(verify.picked, verifyCandidates) ? t('verifyDeselectAll') : t('verifySelectAll'),
                    onClick: verify.toggleAll,
                }]}
                total={verify.total}
                done={verify.done}
                lines={verify.lines}
                terminalLabels={verify.terminalLabels}
                onRun={verify.run}
                onStop={verify.stop}
            />
            <ProbeDialog
                t={t}
                open={probe.open}
                onClose={probe.close}
                running={probe.running}
                idle={busy === null}
                candidates={probe.candidates}
                picked={probe.picked}
                onTogglePick={probe.togglePick}
                onToggleGroup={probe.toggleGroup}
                tools={[
                    ...(probe.unfilledCount > 0 ? [{
                        label: probe.allUnfilledPicked ? t('probeDeselectUnfilled') : t('probeSelectUnfilled'),
                        onClick: probe.toggleUnfilled,
                    }] : []),
                    ...(probe.candidates.length > 0 ? [{
                        label: groupAllPicked(probe.picked, probe.candidates) ? t('verifyDeselectAll') : t('verifySelectAll'),
                        onClick: probe.toggleAll,
                    }] : []),
                ]}
                autoWrite={probe.autoWrite}
                onAutoWriteChange={probe.setAutoWrite}
                dropUnsupported={probe.dropUnsupported}
                onDropUnsupportedChange={probe.setDropUnsupported}
                total={probe.total}
                done={probe.done}
                lines={probe.lines}
                terminalLabels={probe.terminalLabels}
                onRun={probe.run}
                onStop={probe.stop}
            />
        </>
    )

    // 不可折叠席位（输入框弹层）用静态头渲染：保留名称/描述/未保存胶囊，不给按钮语义与 chevron
    const head = (
        <span className="dsh-mf-headText">
            <span className="dsh-mf-name">{t('title')}</span>
            <span className="dsh-mf-desc">{t('description')}</span>
        </span>
    )

    return (
        <div className={open ? 'dsh-mf-card dsh-mf-cardOpen' : 'dsh-mf-card'}>
            {collapsible ? (
                <button
                    type="button"
                    className="dsh-mf-header"
                    aria-expanded={open}
                    aria-label={`${t(open ? 'collapse' : 'expand')}: ${t('title')}`}
                    onClick={() => { setOpen(!open) }}
                >
                    {head}
                    {/* 胶囊挂在 header：收起态也要说明卡里存着未落盘的编辑 */}
                    {dirty ? <Tag tone="neutral">{t('unsaved')}</Tag> : null}
                    <CHEVRON_DOWN className={open ? 'dsh-mf-chevron dsh-mf-chevronOpen' : 'dsh-mf-chevron'} />
                </button>
            ) : (
                <div className="dsh-mf-header dsh-mf-headerStatic">
                    {head}
                    {dirty ? <Tag tone="neutral">{t('unsaved')}</Tag> : null}
                </div>
            )}
            {notices}
            {open ? <div className="dsh-mf-body">{body}</div> : null}
            {confirms}
        </div>
    )
}