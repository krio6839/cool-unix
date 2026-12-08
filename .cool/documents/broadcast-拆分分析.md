# broadcast.ts 拆分分析（临时）

> 目标：727 行 / 43 方法 / 20 字段拆成 5 个文件，职责隔离。
> 结论：可行，但测试要跟着改 3 处，行数会 +90 左右。

## 一、现状

`store/device/broadcast.ts` 一个文件做 5 件事：

| 职责 | 方法数 | 代表方法 |
|---|---|---|
| 0x50 解析/落库/realtime | 15 | `handleBoundDeviceFound` / `storeBroadcastRecordByDevice` |
| 扫描健康/硬恢复 | 14 | `restartBoundBroadcastScan` / `shouldUseHardBroadcastRecovery` |
| 校时冷却/漂移 | 9 | `handleInvalidBroadcastTime` / `tryEnqueueTimeSync` |
| 事件同步 | 4 | `requestEventSync` / `flushPendingEventSync` |
| 门面/生命周期 | 1 | `constructor` |

## 二、拆分映射

```
store/device/broadcast/
  index.ts        门面：组合 + 生命周期 + 对外入口转发（~120 行）
  adv.ts          0x50 解析、接受、落库、realtime、调试（~260 行）
  health.ts       扫描健康、硬恢复、诊断（~230 行）
  time-sync.ts    校时冷却、漂移判定、失效帧（~140 行）
  event-sync.ts   eventSeq 静默、入队（~80 行）
```

### adv.ts（15 方法）

`handleFoundDevice` / `handleBoundDeviceFound` / `handleGattBroadcastData` / `tryParseBroadcast` / `makeGattPacketContext` / `makeBroadcastPacketContext` / `acceptBroadcastRecord` / `isBoundBroadcastRecord` / `shouldSkipBoundBroadcastDuplicate` / `storeBroadcastRecordByDevice` / `getBroadcastTimestamp` / `isBroadcastUtcUsable` / `getBroadcastUtcDiffSec` / `publishDebugInfoByDevice` / `getBroadcastAgeMs`

字段：`broadcastSeq` / `lastBroadcastUtc` / `lastBroadcastVHex` / `lastAcceptedBoundBroadcastUtc` / `lastStoredBroadcastSec` / `lastBoundScanDebugAt` / `lastBroadcastSeenAt`

### health.ts（14 方法）

`isBoundBroadcastScanning` / `onScanStarted` / `markScanStopped` / `handleBoundDeviceList` / `resetBoundScanWindow` / `logBoundScanMiss` / `handleStaleScannerBroadcast` / `restartBoundBroadcastScan` / `restartBoundBroadcastScanAsync` / `shouldUseHardBroadcastRecovery` / `reportBroadcastUnavailableAfterHardRecovery` / `markBroadcastRecoveryOk` / `resetStaleBroadcastTracking` / `markBoundDeviceUnavailable`

字段：`staleBroadcastRepeatCount` / `consecutiveBroadcastRestartCount` / `hardRecoveryPendingValidation` / `broadcastScanRestartBusy`

### time-sync.ts（9 方法）

`handleInvalidBroadcastTime` / `isTimeSyncDriftConfirmed` / `getTimeSyncDriftElapsedMs` / `clearTimeSyncDriftCandidate` / `tryEnqueueTimeSync` / `requestTimeSyncFromBroadcast` / `resetTimeSyncThrottle` / `markTimeSyncOk` / `hasRecentGoodGattTimestamp`

字段：`lastTimeSyncAttemptAt` / `lastTimeSyncSkipLogAt` / `timeSyncDriftSinceAt` / `timeSyncDriftSec`

### event-sync.ts（4 方法）

`hydrateLatestEventSeq` / `markBroadcastEventNotice` / `requestEventSync` / `flushPendingEventSync`

字段：`lastEventSeqByDevice` / `pendingEventSyncTimer` / `pendingEventSyncDeviceId` / `pendingEventSeq` / `pendingPreviousEventSeq`

## 三、测试迁移（必须改）

`tests/boom-reliability.test.mjs` 有 3 处直接读源码：

| 行 | 断言 | 迁移 |
|---|---|---|
| 405 | `broadcast.includes("tick.poke(")`、不含 `uploadCompletedMinuteIfCrossed` / `onMinuteCompleted` / `Minute(Sec\|Boundary)` | 改读 `broadcast/adv.ts` |
| 1001 | `storeBroadcastRecordByDevice` 到 `getBroadcastTimestamp` 之间不含 `requestPpiUpload` | 改读 `broadcast/adv.ts` |
| 1471 | `storeBroadcastRecordByDevice` 方法体只调一次 `storeBroadcastSecond` | 改读 `broadcast/adv.ts` |

`load(".cool/store/device/broadcast.ts")` 两处（718 / 3006）如果保留门面文件，路径不变。

## 四、风险

| 风险 | 说明 | 缓解 |
|---|---|---|
| 行数增加 | 5 文件合计约 820 行，比 727 多 90（import + 方法签名） | 接受，拆分本来不省行 |
| UTS 跨文件 import | 子模块之间共享 `Device` / `realtime` / `uploader`，可能循环 | 子模块只依赖 `Device` 类型和 `bluetooth`，不互相 import |
| 测试断言失效 | 3 处 `readFile` 路径 | 同步改测试 |
| 行为漂移 | 43 个方法搬家，容易漏字段初始化 | 先搬字段再搬方法，每搬一组跑一次测试 |

## 五、验证

1. 每拆一个子文件，跑 `npm run test:boom`，186 必须全绿。
2. 拆完真机验证：广播接收、扫描恢复、校时、事件触发四条链路各看一遍日志。
3. 重点看 `[BOOM-ADV]` / `[SCAN]` / `[BOOM-BASE]` 三类日志是否还在原来的时机出现。

## 六、预期结果

```
broadcast.ts  727 行
  ↓
broadcast/index.ts      120
broadcast/adv.ts        260
broadcast/health.ts     230
broadcast/time-sync.ts  140
broadcast/event-sync.ts  80
  ↓
合计 830 行（+103）
```

单文件最大 260 行，职责单一，改广播解析不用再看扫描健康。
