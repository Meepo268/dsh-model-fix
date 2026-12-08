/** 模型设置页租约上报：页面打开期间每 20 秒续租，关闭/卸载时释放。
 * 节点半据此暂停自动填充——官方模型卡片打开时钉住 settings revision，插件在此时写入会让用户下一次保存报 conflict。
 * 组件不渲染任何东西，只挂在 `settings.models.footer` 的隐藏条目上 */

import { useEffect, useMemo } from 'react'

/** 续租间隔：Node 侧租约 60 秒，留三倍余量 */
const HEARTBEAT_MS = 20_000

export interface ModelsEditingProps {
    setModelsEditing: (token: string, active: boolean) => Promise<unknown>
}

export function ModelsEditingReporter({ setModelsEditing }: ModelsEditingProps) {
    const token = useMemo(() => crypto.randomUUID(), [])
    useEffect(() => {
        void setModelsEditing(token, true)
        const timer = setInterval(() => { void setModelsEditing(token, true) }, HEARTBEAT_MS)
        return () => {
            clearInterval(timer)
            void setModelsEditing(token, false)
        }
    }, [setModelsEditing, token])
    return null
}
