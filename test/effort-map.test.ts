// 子智能体档位映射的纯解析：非法项逐条跳过，不连累其它模型
import { check, stable } from '@test/helper'
import { mappedEffort, parseSubagentEffortMap } from '@/shared/effort-map'

export async function run(): Promise<void> {
    const map = parseSubagentEffortMap({
        pi: { 'model-a': 'high', 'model-b': 'max', bad: 42 },
        empty: {},
        broken: 'x',
    })
    check('parseSubagentEffortMap: 保留合法项、跳过非字符串档位与空提供方',
        stable(map) === stable({ pi: { 'model-a': 'high', 'model-b': 'max' } }))
    check('mappedEffort: 命中返回档位，未命中返回 undefined',
        mappedEffort(map, 'pi', 'model-a') === 'high' && mappedEffort(map, 'pi', 'none') === undefined)
    check('parseSubagentEffortMap: 非对象输入回空表',
        stable(parseSubagentEffortMap(undefined)) === stable({}) && stable(parseSubagentEffortMap([])) === stable({}))
}
