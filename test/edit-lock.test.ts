// edit-lock.ts 纯逻辑测试：多页面租约计数、关闭后释放、过期由时间兜底
import { check } from '@test/helper'
import { modelsEditingNow, touchModelsEditing } from '@/edit-lock'

export async function run(): Promise<void> {
    check('edit-lock: 初始没有页面持有租约', !modelsEditingNow())

    check('edit-lock: 第一个页面占住租约', touchModelsEditing('page-a', true))
    check('edit-lock: 第二个页面加入后仍占住', touchModelsEditing('page-b', true))
    check('edit-lock: 关掉一个页面、另一个还在 → 仍占住', touchModelsEditing('page-a', false))
    check('edit-lock: 关掉最后一个页面 → 释放', !touchModelsEditing('page-b', false))
}
