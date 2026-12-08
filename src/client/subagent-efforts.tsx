/** 子智能体瓦片：跟随父智能体（官方关闭时）与「模型 → 档位」映射（官方开启时）放在一起，
 * 用同一段文案说明两种模式互斥；官方 allowed routes 没有 per-model effort 列，故由本表补齐。 */
import { useId, useState } from 'react'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SubagentEffortCatalog } from '@/shared/types'
import { TIP_MAX_WIDTH } from '@/client/card-styles'

const CHEVRON_DOWN = primitives.IconChevronDownOutlineRegular
const { Switch, Tag, Tooltip, IconInfoOutlineRegular } = primitives

/** 一条映射的计数：只数已设置的模型 */
function mappedCount(catalog: SubagentEffortCatalog | undefined): number {
    if (catalog === undefined) return 0
    return Object.values(catalog.mapping).reduce((total, models) => total + Object.keys(models).length, 0)
}

/** 子智能体瓦片：summary 显示已映射数量；展开体上方是跟随开关，下方逐条 allowed route 给档位下拉 */
export function SubagentTile(props: {
    t: TranslateNS<'settings.modelFix'>
    catalog: SubagentEffortCatalog | undefined
    loading: boolean
    error: string | undefined
    open: boolean
    disabled: boolean
    followParent: boolean
    onToggle: () => void
    onToggleFollow: () => void
    onChange: (provider: string, model: string, effort: string) => Promise<void>
}) {
    const { t, catalog } = props
    const uid = useId()
    const id = `${uid}-subagent`
    const [busy, setBusy] = useState<string | null>(null)
    const [failure, setFailure] = useState<string | undefined>(undefined)
    const title = t('colSubagent')
    const count = mappedCount(catalog)
    const choose = async (provider: string, model: string, effort: string) => {
        const key = `${provider}\u0000${model}`
        setBusy(key)
        setFailure(undefined)
        try {
            await props.onChange(provider, model, effort)
        } catch (error) {
            setFailure(error instanceof Error ? error.message : String(error))
        } finally {
            setBusy(null)
        }
    }
    return (
        <div className="dsh-mf-item" role="group" data-open={props.open ? 'true' : undefined} aria-labelledby={`${id}-title`}>
            <div className="dsh-mf-itemHead">
                <button
                    type="button"
                    className="dsh-mf-itemToggle"
                    aria-expanded={props.open}
                    aria-controls={props.open ? `${id}-body` : undefined}
                    aria-labelledby={`${id}-title`}
                    onClick={props.onToggle}
                />
                <strong className="dsh-mf-itemTitle" id={`${id}-title`}>{title}</strong>
                <span className="dsh-mf-itemTrailing">
                    <Tag tone={count > 0 ? 'success' : 'neutral'}>{t('subagentEffortCount', { count })}</Tag>
                    <CHEVRON_DOWN size={12} className="dsh-mf-itemChevron" />
                </span>
            </div>
            {props.open ? (
                <div className="dsh-mf-itemBody" id={`${id}-body`}>
                    <p className="dsh-mf-itemHint">{t('hintSubagent')}</p>
                    <div className="dsh-mf-itemRow">
                        <span className="dsh-mf-itemLabelGroup">
                            <span className="dsh-mf-itemLabel">{t('subagentFollow')}</span>
                            <Tooltip label={t('subagentFollowHint')} side="top" maxWidth={TIP_MAX_WIDTH} portal>
                                <button type="button" className="dsh-mf-help" aria-label={t('subagentFollowHint')}>
                                    <IconInfoOutlineRegular size={12} />
                                </button>
                            </Tooltip>
                        </span>
                        <Switch
                            checked={props.followParent}
                            disabled={props.disabled}
                            label={t('subagentFollow')}
                            onChange={props.onToggleFollow}
                        />
                    </div>
                    <p className="dsh-mf-itemHint">{t('subagentMapTitle')}</p>
                    <p className="dsh-mf-itemHint">{t('subagentSaveHint')}</p>
                    {props.loading ? <p className="dsh-mf-line" role="status">{t('loading')}</p> : null}
                    {props.error !== undefined ? <p className="dsh-mf-fieldError" role="alert">{props.error}</p> : null}
                    {!props.loading && catalog !== undefined && !catalog.enabled ? (
                        <p className="dsh-mf-line dsh-mf-warn" role="status">{t('subagentEffortsDisabled')}</p>
                    ) : null}
                    {!props.loading && catalog?.enabled && catalog.routes.length === 0 ? (
                        <p className="dsh-mf-line dsh-mf-warn" role="status">{t('subagentEffortsEmpty')}</p>
                    ) : null}
                    {catalog?.routes.map((route) => {
                        const key = `${route.provider}\u0000${route.model}`
                        const selected = catalog.mapping[route.provider]?.[route.model] ?? ''
                        const options = route.efforts.filter((effort) => effort !== '')
                        return (
                            <div key={key} className="dsh-mf-itemRow">
                                <span className="dsh-mf-itemLabelGroup">
                                    <span className="dsh-mf-itemLabel">{route.provider} / {route.model}</span>
                                </span>
                                <select
                                    className="dsh-mf-select"
                                    aria-label={`${route.provider} / ${route.model}`}
                                    disabled={props.disabled || busy === key || options.length === 0}
                                    value={selected}
                                    onChange={(event) => { void choose(route.provider, route.model, event.target.value) }}
                                >
                                    <option value="">{t('subagentEffortAuto')}</option>
                                    {options.map((effort) => (
                                        <option key={effort} value={effort}>
                                            {effort}
                                            {effort === route.defaultEffort ? ` · ${t('subagentEffortDefault')}` : ''}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        )
                    })}
                    {failure !== undefined ? <p className="dsh-mf-fieldError" role="alert">{failure}</p> : null}
                </div>
            ) : null}
        </div>
    )
}
