/** 子智能体「模型 → 档位」映射：自有设置段里的普通数据，不参与版本快照；非法项整条跳过，坏一条不连累其它模型。 */
import { isPlainObject } from '@/shared/types'

/** provider → model → reasoningEffort */
export type SubagentEffortMap = Record<string, Record<string, string>>

/** 读自有段里的映射；非纯对象、空键一律当没有 */
export function parseSubagentEffortMap(value: unknown): SubagentEffortMap {
    if (!isPlainObject(value)) return {}
    const map: SubagentEffortMap = {}
    for (const [provider, models] of Object.entries(value)) {
        if (provider === '' || !isPlainObject(models)) continue
        const rows: Record<string, string> = {}
        for (const [model, effort] of Object.entries(models)) {
            if (model === '' || typeof effort !== 'string' || effort === '') continue
            rows[model] = effort
        }
        if (Object.keys(rows).length > 0) map[provider] = rows
    }
    return map
}

/** 取一个 provider/model 的映射档位 */
export function mappedEffort(map: SubagentEffortMap, provider: string, model: string): string | undefined {
    return map[provider]?.[model]
}
