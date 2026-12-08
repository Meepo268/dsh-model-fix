/** 模型设置页租约：官方卡片在打开时钉住 settings revision，任何外部写都会让它的下一次保存报 conflict。
 * 浏览器半在 `settings.models.footer` 挂一个隐藏 reporter，页面打开期间按心跳续租；Node 半据此暂停自动填充。
 * 租约带过期时间，页面崩溃/断连后最多 60 秒自动放行，不会永久卡住自动填充 */

/** 租约时长：客户端每 20 秒续一次，留三倍余量 */
const LEASE_MS = 60_000

/** token -> 到期时刻。token 由客户端每个页面实例生成，关闭时主动删除 */
const leases = new Map<string, number>()

/** 当前是否有模型设置页持有租约；顺带清掉过期项 */
export function modelsEditingNow(): boolean {
    const now = Date.now()
    for (const [token, expiry] of leases) {
        if (expiry <= now) leases.delete(token)
    }
    return leases.size > 0
}

/** 新增/续租或释放一个页面实例；返回释放后是否仍有页面占着 */
export function touchModelsEditing(token: string, active: boolean): boolean {
    if (active) leases.set(token, Date.now() + LEASE_MS)
    else leases.delete(token)
    return modelsEditingNow()
}
