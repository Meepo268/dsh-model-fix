/** 「UI 与行为」组（`behavior`）的执行面：把四个可隐匿部件按开关做**真正的挂载 / 卸载**。
 * 必须是装卸而非组件内显隐：宿主 tab 头按**注册账本**画出，组件返回 `null` 只会让内容空掉、tab 头照旧，撤销注册才是让部件从宿主账本里消失的唯一途径（见 docs/decisions-ui.md「卡片与编排」）。
 * 编排单位是部件：`conversation.input.left` 贡献两条（模型优化 / 跟随状态灯），list 席位按 `id` 记账、id 不同可并存 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { groupValue } from '@/client/model'
import type { Flags } from '@/client/model'
import type { DecodedScope } from '@/client/scope'
import { CARD_NS } from '@/client/locale-keys'
import { API_NS, PLUGIN_NS as MODEL_FIX_NS } from '@/shared/constants'
import { ComposerEntry, FollowLamp, type ComposerProps } from '@/client/composer'
import { NewModelsChip } from '@/client/new-models-chip'
import { Card, type CardProps } from '@/client/card'
import { SourceSeat } from '@/client/source-seat'
import { ModelsEditingReporter } from '@/client/models-editing'

/** 提供方条目里的提供方 id：`llm-pi-ai` 的 user 段是 `{ providers: [{ provider, models, … }] }` 的数组；
 * 段值在宿主侧是 `unknown`，故先做一次形状检查再取 */
function providerIdsOf(providers: unknown): string[] {
    if (!Array.isArray(providers)) return []
    return providers.flatMap((entry: unknown) => {
        if (entry === null || typeof entry !== 'object') return []
        const id = (entry as { provider?: unknown }).provider
        return typeof id === 'string' && id !== '' ? [id] : []
    })
}

/** 三个宿主 slot（`conversation.input.left` 贡献两条，故此处去重） */
type ManagedSlot = 'settings.models.footer' | 'settings.section' | 'conversation.input.left'

/** 一个可挂载的部件：`conversation.input.left` 下的两枚 chip 各有自己的条目 id */
interface Part {
    slot: ManagedSlot
    /** 部件键：同一 slot 下的多个部件靠它区分（同时用作 mounted 账本的键） */
    key: string
    /** 支配开关；缺省即常驻（新模型提醒不受 `behavior` 支配：只在有待上线条目时出现） */
    flag: 'showInModels' | 'showInBuiltinPlugins' | 'showInComposer' | 'showFollowStatus' | undefined
    mount: () => () => void
}

/** 卡片入参的共有部分：scope / providersScope 由本文件补齐，其余字段逐席相同故只传一份 */
type SharedCardProps = Omit<CardProps, 't' | 'scope' | 'providersScope'>

/** 模型页 footer 席位的 order：取足够小的值以排在全部既有条目之前（list 渲染器按 order 单键重排） */
const FOOTER_ORDER = -999999
/** 设置页分区席位的 order：落在官方条目之后 */
const TAB_ORDER = 20
/** 输入框工具行两枚 chip 的 order：模型优化在前、跟随灯在后 */
/** 新模型提醒的 order：排在模型优化之前（有待上线条目时它比入口更急） */
const NEW_MODELS_ORDER = 4
const COMPOSER_ORDER = 5
const FOLLOW_ORDER = 6

/** 挂上装卸编排：每个部件在所属 slot 声明到达后按开关决定挂不挂，之后每次配置变更重算。
 * `ctx` 是注册所挂的 ctx（`boot` 传入的子 fiber ctx）：注册与订阅都挂在它上面，fiber 卸载即级联撤销 */
export function applySlotVisibility(
    ctx: ClientContext,
    scope: DecodedScope<Flags>,
    shared: SharedCardProps,
    composerProps: Omit<ComposerProps, 'cardProps'>,
    setModelsEditing: (token: string, active: boolean) => Promise<unknown>,
): void {
    const t = ctx.locale.bind(CARD_NS)
    const card = { ...shared, scope, providersScope: composerProps.providersScope }
    // 每个部件当前挂载着的 disposer；undefined 即当前未挂载（reconcile 的幂等依据）
    const mounted = new Map<string, (() => void) | undefined>()

    const parts: readonly Part[] = [
        {
            // 隐藏条目：只上报“模型设置页打开中”，与 showInModels 无关——卡片被关掉时自动填充仍可能写回
            slot: 'settings.models.footer',
            key: 'modelsEditing',
            flag: undefined,
            mount: () => ctx.slots.register({
                name: 'settings.models.footer',
                id: `${MODEL_FIX_NS}-editing`,
                order: FOOTER_ORDER,
                locale: CARD_NS,
            }, () => <ModelsEditingReporter setModelsEditing={setModelsEditing} />),
        },
        {
            slot: 'settings.models.footer',
            key: 'modelsFooter',
            flag: 'showInModels',
            mount: () => ctx.slots.register({
                name: 'settings.models.footer',
                id: MODEL_FIX_NS,
                order: FOOTER_ORDER,
                locale: CARD_NS,
            }, (props) => <Card {...card} {...props} />),
        },
        {
            // 设置页分区：0.3.0 起宿主用 settings.section 承载插件自己的设置页（原 settings.plugins.tab 已随
            // ui-settings-plugins 包移除）。id 与 NS 同名，供「插件」页按注册包名归位
            slot: 'settings.section',
            key: 'settingsSection',
            flag: 'showInBuiltinPlugins',
            mount: () => ctx.slots.register({
                name: 'settings.section',
                id: MODEL_FIX_NS,
                order: TAB_ORDER,
                // 导航 label 走 thunk，section 每次读账本时求值、切语言即跟随
                label: () => t('tabLabel'),
                locale: CARD_NS,
            }, (props) => <Card {...card} defaultOpen {...props} />),
        },
        {
            slot: 'conversation.input.left',
            key: 'newModelsChip',
            flag: undefined,
            mount: () => ctx.slots.register({
                name: 'conversation.input.left',
                id: `${MODEL_FIX_NS}-new`,
                order: NEW_MODELS_ORDER,
                locale: CARD_NS,
            }, (props) => <NewModelsChip {...props} {...composerProps} cardProps={card} />),
        },
        {
            slot: 'conversation.input.left',
            key: 'composerEntry',
            flag: 'showInComposer',
            mount: () => ctx.slots.register({
                name: 'conversation.input.left',
                id: `${MODEL_FIX_NS}-entry`,
                order: COMPOSER_ORDER,
                locale: CARD_NS,
            }, (props) => <ComposerEntry {...props} {...composerProps} cardProps={card} />),
        },
        {
            slot: 'conversation.input.left',
            key: 'followLamp',
            flag: 'showFollowStatus',
            mount: () => ctx.slots.register({
                name: 'conversation.input.left',
                id: `${MODEL_FIX_NS}-follow`,
                order: FOLLOW_ORDER,
                locale: CARD_NS,
            }, (props) => <FollowLamp {...props} {...composerProps} cardProps={card} />),
        },
    ]

    /**
     * 目标态与已挂载态不一致才动：这是幂等的全部依据。只处理 `key` 这一个部件。
     */
    const reconcileOne = (key: string): void => {
        const part = parts.find((p) => p.key === key)
        // 编排表是本文件的字面量，key 必在其中；缺失即内部错误
        if (part === undefined) return
        const dispose = mounted.get(key)
        const wanted = part.flag === undefined || groupValue(scope.getSnapshot().value, 'behavior', part.flag)
        if (wanted) {
            if (dispose === undefined) mounted.set(key, part.mount())
        } else if (dispose !== undefined) {
            dispose()
            mounted.set(key, undefined)
        }
    }

    for (const slot of new Set(parts.map((p) => p.slot))) {
        const keys = parts.filter((p) => p.slot === slot).map((p) => p.key)
        // 宿主在声明到达后执行本回调（同一 slot 只需等一次声明，旗下各部件共用它）
        ctx.slots.inject(slot, () => {
            for (const key of keys) reconcileOne(key)
            // subscribe 只推失效通知、不推首值，故上面已按当前快照补跑一遍
            const unsubscribe = scope.subscribe(() => { for (const key of keys) reconcileOne(key) })
            return () => {
                unsubscribe()
                for (const key of keys) {
                    mounted.get(key)?.()
                    mounted.set(key, undefined)
                }
            }
        })
    }

    // 提供方卡片里的「参数来源」入口：席位按提供方 settingsNs 定向分发（`renderSlot(..., { entryKey: row.entry.settingsNs })`），
    // 而自定义提供方全都挂在同一个设置文档 `llm-pi-ai` 下（`settingsPath: ['providers', <id>]`），故真正的键是
    // `API_NS` 而不是提供方 id；提供方 id 由席位的 owner props（`provider.provider`）当场取。
    // 另外把每个提供方 id 也注册一遍：个别适配器以提供方 id 作 settingsNs，多注册的键不会命中，无副作用。
    ctx.slots.inject('settings.models.provider-card', () => {
        const live = new Map<string, () => void>()
        const sync = (): void => {
            const on = groupValue(scope.getSnapshot().value, 'behavior', 'showInModels')
            const wanted = on
                ? [API_NS, ...providerIdsOf(composerProps.providersScope.getSnapshot().user)]
                : []
            for (const key of wanted) {
                if (live.has(key)) continue
                live.set(key, ctx.slots.register({
                    name: 'settings.models.provider-card',
                    key,
                    locale: CARD_NS,
                }, (props) => (
                    <SourceSeat
                        {...props}
                        fallbackProvider={key}
                        sources={card.sources}
                        setSource={card.setSource}
                        refreshDeclarations={card.refreshDeclarations}
                        fetchCatalog={card.fetchCatalog}
                        providersScope={composerProps.providersScope}
                    />
                )))
            }
            for (const [key, dispose] of [...live]) {
                if (wanted.includes(key)) continue
                dispose()
                live.delete(key)
            }
        }
        sync()
        const offProviders = composerProps.providersScope.subscribe(sync)
        const offFlags = scope.subscribe(sync)
        return () => {
            offProviders()
            offFlags()
            for (const dispose of live.values()) dispose()
            live.clear()
        }
    })
}
