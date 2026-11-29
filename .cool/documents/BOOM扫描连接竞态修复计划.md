# BOOM 自动补录失败（扫描/连接竞态）修复计划

> 基于 `feat/boom-forward-read` 最新代码 `a8d838a`（2026-11-29 已 pull 到最新）
> 对应证据：`BOOM-20261128日志根因分析报告.md` §2.5 + 附录 H
> 状态：**仅计划，未改代码**

---

## 一、问题回顾（一句话）

自动补录失败、手动补录成功，代码路径完全相同，差别在**连接发起时广播扫描是否刚启动**：
冷启动那一秒，心跳 timer 发起的连接撞上 `keepalive launch/show` 刚拉起的 `startDiscovery`，
`connection.ts` 的 `stopBluetoothSearch()` 只等 API 回调、不等底层扫描管线停稳，
Android/Kux 在 `startDiscovery` 进行中调 `createBLEConnection` 被底层**几毫秒直接拒绝**（4ms 失败，非 8 秒超时）。

## 二、最新代码核查结论

1. **竞态根因仍在**：远程 8 个新提交中 `connection.ts` / `kux.ts` 一行未改。
   - `connection.ts:610-617` `stopBluetoothSearch()`：`await stopDiscovery()` + `offDeviceFound()` + `markScanIdle()` 直接返回，**无 settle**。
   - 对比同文件 `restartBoundBroadcastScan()`（`:281-289`）：stop 之后有 `await sleepTimeout(BOUND_BROADCAST_RESTART_DELAY_MS=600)`——**连接路径缺的就是这一步**。
   - `switchToConnectMode()`（`:687-730`）：`:691` stop 后 `:715` 立即 `connectToDeviceWithTimeout()`，中间无等待。
2. **触发链已核实**：
   - `App.uvue:10/44` `runKeepAliveTick("launch"/"show")` → `keepalive.ts:92` `maintainBoundBroadcastScan()` → `connection.ts:261` `startBoundBroadcastScan()` → `startScan()` / `startDiscovery()`。
   - 同一 tick 内 `keepalive.ts:58` `device.tick.poke("keepalive")` → 心跳三件套 → scheduler `:281` `switchToConnectMode("scheduler")` → 竞态。
   - keepalive 自身有 `gattBusy` 检查（`connection.ts:236/245`），但**扫描在前、心跳 poke 在后**（`keepalive.ts:54→57`），扫描启动时 GATT 任务还没入队，所以 `gattBusy=false`，挡不住。
3. **旁证**：`a8d838a` 新增的"设备离场判断"（`broadcast.ts`，`BOUND_BROADCAST_ABSENCE_MS=5min`）触发条件是广播静默 5 分钟，28 号是设备在场的冷启动抢跑（失败后立即收到广播 diff=0s），命不中，帮不上。

## 三、修复方案（三选一，推荐 A）

### 方案 A：连接前等扫描停稳（推荐，改动最小）

**位置**：`connection.ts` `switchToConnectMode()`，在 `:691` `await this.stopBluetoothSearch()` 之后、`:692` 判断已有连接之前，插入 settle。

```
await this.stopBluetoothSearch();
await sleepTimeout(GATT_CONNECT_SCAN_SETTLE_MS);   // 新增，建议 600ms，复用同文件已有常量思路
```

- 值：直接复用 `BOUND_BROADCAST_RESTART_DELAY_MS = 600`（`:48`），或新增语义化常量 `GATT_CONNECT_SCAN_SETTLE_MS = 600`。
- 依据：`restartBoundBroadcastScan()` 已在用同样的 600ms settle，是经过验证的数值。
- 影响面：只加在 `switchToConnectMode` 一条路径；不影响配对扫描、广播恢复等其它 stop 调用。
- 代价：每次 GATT 连接多等 600ms。连接本来就是低频（10 分钟门槛 + 落后 300s），可接受。

**补充**：`stopBluetoothSearch()` 的 H5 分支是空实现（`//#ifndef H5` 包住），H5 下 settle 会白等 600ms，但 H5 不走真实蓝牙，无所谓。

### 方案 B：让冷启动 keepalive 扫描避开心跳窗口（配合 A，可选）

**位置**：`keepalive.ts` `runKeepAliveTickAsync()`，把 `:54` 的 `maintainBoundBroadcastScanFromKeepAlive` 与 `:57` 的 `tick.poke` 顺序对调——**先 poke 心跳、后维护扫描**。

- 效果：心跳先入队 GATT 任务 → `gattBusy=true` → `maintainBoundBroadcastScan` 的 `:245` 检查直接返回 false，不启动扫描 → 从源头消除竞态。
- 风险：`tick.poke` 内部是异步的，`poke` 返回不代表任务已入队（需要确认 `poke → flush` 是否同步置 lock）。若不能保证同步，此方案不可靠，**仅作为 A 的补充**，不单独使用。

### 方案 C：connect 失败时做一次即时重试（兜底，可选）

**位置**：`switchToConnectMode()` `:723-726` 失败分支。

- 现状：4ms 失败后直接 `startBoundBroadcastScan()` 恢复广播，任务保留到下轮（10 分钟后）。
- 改法：对"**失败耗时 < 1000ms**"的 `connect()`（即竞态型快速失败），等 600ms settle 后重试一次 `connectToDeviceWithTimeout()`；真实超时（8s）不重试。
- 收益：即便 A 没完全覆盖，竞态失败也能当轮自愈，不用等 10 分钟。
- 风险：需要防止与"设备真的不在"混淆——快速失败也可能来自 10002（设备不存在）。可用 `connect()` 的失败码区分，但日志里没拿到具体 code，实现前需先确认 kux `connect()` 的快速失败是否可区分。**优先级低于 A**。

### 推荐组合：**A 必做 + C 视验证结果决定是否加**，B 暂不动。

## 四、改动清单（按推荐方案 A）

| 文件 | 位置 | 改动 |
|---|---|---|
| `.cool/store/device/connection.ts` | `switchToConnectMode()` `:691` 后 | `await this.stopBluetoothSearch()` 之后插入 `await sleepTimeout(600)` (复用 `BOUND_BROADCAST_RESTART_DELAY_MS` 或新常量) |
| `.cool/store/device/connection.ts` | 新增日志（可选） | settle 前后打一条 debug，便于真机确认等待确实发生 |

**不改**：
- `stopBluetoothSearch()` 本身（多处调用，全局加 settle 会拖慢配对/取消/恢复）
- `kux.ts` / 协议层
- 设备侧行为

## 五、测试计划

1. **单测**：`tests/boom-reliability.test.mjs` 新增用例——mock `startDiscovery` 处于 in-flight 时调用 `switchToConnectMode`，断言 `connect()` 在 stop 之后被延迟 ≥600ms 调用（可用 fake timer 或记录调用时序）。
   - 现有测试结构（175+ 用例）里找连接/scheduler 相关的 mock 模式复用。
2. **回归**：`npm run test:boom`（Node ≥ 22.18，当前 22.22.2）全绿。
3. **真机验收**（关键，单测证明不了 BLE 栈行为）：
   - 复现路径：杀掉 App 重开（触发 `launch`+`show` 两次 keepalive），观察第一轮心跳发起的连接。
   - 预期日志：`[BOOM] 切换连接模式` 与 `[BOOM] 连接模式直连绑定设备` 之间间隔 ≥600ms；`连接模式直连失败` 不再出现在冷启动那一秒。
   - 对照 28 号旧日志：10:07:50.627 发起 → .631 失败（4ms）应消失。

## 六、风险与边界

- **600ms 是否够**：Android/Kux 的 `stopDiscovery()` 回调落地后底层管线释放通常是百毫秒级，600ms 与 `restartBoundBroadcastScan` 已验证值一致；真机若仍失败，可调到 800-1000ms 再验。
- **不能全局改 `stopBluetoothSearch()`**：它被 8+ 处调用（配对扫描 `:103/149/166/209`、断连恢复 `:320`、广播重启 `:283`、页面 `:436` 等），全局 settle 会拖慢所有停止路径，且部分路径（如用户取消配对）本就不需要等。
- **设备侧问题不在本次范围**：28 号的 UTC 滞后 551 条、设备时钟跑偏、低电等是设备侧，App 兜底（校时）已有，本次不动。

## 七、验收后动作

- 确认测试和真机日志通过后，代码改动默认**停留在工作区，不 commit / push**（按惯例）。
- 若需要，把本次修复补进 `BOOM-20261128日志根因分析报告.md` 的结论/优化点章节（报告当前在项目 `.cool/documents/` 已有提交版本，工作区这份在工作区根目录）。
