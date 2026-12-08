// 测试入口：依次执行各模块用例并汇总退出码
import { run as runCatalog } from '@test/catalog.test'
import { run as runAdopt } from '@test/adopt.test'
import { run as runClientModel } from '@test/client-model.test'
import { run as runCompat } from '@test/compat.test'
import { run as runConfig } from '@test/config.test'
import { run as runEffort } from '@test/effort.test'
import { run as runEffortName } from '@test/effort-name.test'
import { run as runEffortMap } from '@test/effort-map.test'
import { run as runEditLock } from '@test/edit-lock.test'
import { run as runEmpty } from '@test/empty.test'
import { run as runFix } from '@test/fix.test'
import { run as runGuard } from '@test/guard.test'
import { run as runLifecycle } from '@test/lifecycle.test'
import { run as runLookup } from '@test/lookup.test'
import { run as runMemory } from '@test/memory.test'
import { run as runMigrate } from '@test/migrate.test'
import { run as runOfficialFilter } from '@test/official-filter.test'
import { run as runUpgrade } from '@test/upgrade.test'
import { run as runVersion } from '@test/version.test'
import { run as runProbe } from '@test/probe.test'
import { run as runProbeBackup } from '@test/probe-backup.test'
import { run as runRefresh } from '@test/refresh.test'
import { run as runReset } from '@test/reset.test'
import { run as runRestore } from '@test/restore.test'
import { run as runRpcCarrier } from '@test/rpc-carrier.test'
import { run as runRpcRoute } from '@test/rpc-route.test'
import { run as runRpc } from '@test/rpc.test'
import { run as runSelfTune } from '@test/self-tune.test'
import { run as runSubagent } from '@test/subagent.test'
import { run as runStamp } from '@test/stamp.test'
import { run as runUpstream } from '@test/upstream.test'
import { run as runRoster } from '@test/roster.test'
import { run as runUpdateCheck } from '@test/update-check.test'
import { run as runSource } from '@test/source.test'
import { run as runSourceView } from '@test/source-view.test'
import { run as runVerify } from '@test/verify.test'
import { section, summary } from '@test/helper'

section('catalog.test.ts')
runCatalog()
section('adopt.test.ts')
await runAdopt()
section('client-model.test.ts')
runClientModel()
section('compat.test.ts')
runCompat()
section('config.test.ts')
runConfig()
section('effort.test.ts')
runEffort()
section('effort-name.test.ts')
runEffortName()
section('effort-map.test.ts')
await runEffortMap()
section('edit-lock.test.ts')
await runEditLock()
section('empty.test.ts')
runEmpty()
section('guard.test.ts')
runGuard()
section('lifecycle.test.ts')
runLifecycle()
section('lookup.test.ts')
runLookup()
section('memory.test.ts')
await runMemory()
section('migrate.test.ts')
runMigrate()
section('upgrade.test.ts')
runUpgrade()
section('version.test.ts')
runVersion()
section('official-filter.test.ts')
runOfficialFilter()
section('refresh.test.ts')
await runRefresh()
section('reset.test.ts')
runReset()
section('restore.test.ts')
runRestore()
section('verify.test.ts')
await runVerify()
section('probe.test.ts')
await runProbe()
section('probe-backup.test.ts')
await runProbeBackup()
section('rpc-carrier.test.ts')
await runRpcCarrier()
section('rpc-route.test.ts')
await runRpcRoute()
section('rpc.test.ts')
await runRpc()
section('self-tune.test.ts')
await runSelfTune()
section('fix.test.ts')
await runFix()
section('stamp.test.ts')
runStamp()
section('source.test.ts')
runSource()
section('source-view.test.ts')
runSourceView()
section('upstream.test.ts')
await runUpstream()

section('roster.test.ts')
await runRoster()
section('subagent.test.ts')
await runSubagent()
section('update-check.test.ts')
await runUpdateCheck()
summary()
