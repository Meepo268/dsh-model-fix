// adopt.ts 测试：空选提交 = 整批忽略（清 pending、记 known、不写模型列表）
import type { Context } from '@deepseek-ai/cordis'
import { adoptPending } from '@/adopt'
import { API_NS, PLUGIN_NS } from '@/shared/constants'
import { CONFIG_VERSION, DEFAULT_CONFIG, toStored, versionKey } from '@/shared/config-schema'
import { makeStubCtx, resetModules } from '@test/ctx'
import { check, stable } from '@test/helper'

const KEY = versionKey(CONFIG_VERSION)

export async function run(): Promise<void> {
    resetModules()
    const ctx = makeStubCtx({
        api: { providers: { gw: { api: 'openai-completions', models: [{ id: 'old' }] } } },
        plugin: {
            [KEY]: {
                ...toStored(DEFAULT_CONFIG),
                known: { gw: ['old'] },
                pending: { gw: { fresh: { kind: 'chat' }, 'img-1': { kind: 'image' } } },
            },
        },
    })

    const result = await adoptPending(ctx as unknown as Context, [])
    const after = ctx.userOf(PLUGIN_NS)[KEY] as Record<string, unknown>

    check('空选提交不添加任何模型', result.added.length === 0, result.added)
    check('空选提交忽略全部待上线条目（含非对话模型）',
        stable([...result.ignored].sort()) === stable(['fresh', 'img-1']), result.ignored)
    check('忽略后 pending 清空', stable(after.pending) === stable({}), after.pending)
    check('被忽略的条目记进 known', stable(after.known) === stable({ gw: ['old', 'fresh', 'img-1'] }), after.known)
    check('忽略不写模型列表', ctx.mutateCalls.every((call) => call.ns !== API_NS), ctx.mutateCalls)
}
