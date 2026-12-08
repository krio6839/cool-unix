# BOOM 蓝牙模块分析报告

> 范围：`.cool/bluetooth/`（4055 行）+ `.cool/store/device/`（6426 行），约 1 万行。
> 这一版读了核心实现（落库、账本、调度、上传、恢复），结论从「文件体量」下到「数据一致性 / 故障模型 / 分层」。

## 一、总体判断

架构骨架是对的：**采集 → 协议 → 落库 → 上传 → 编排** 五层，依赖方向单一，GATT 有互斥和优先级，账本（B/C）自洽。

真正的问题不在「文件大」，在四处：

1. **数据一致性**：广播无效值先落库，补录的有效值被 `INSERT OR IGNORE` 吞掉，且没有修正路径。
2. **上传语义**：广播落库不触发上传，实时数据靠心跳 5 分钟一次，延迟是设计选择但没有明确边界。
3. **故障模型**：设备挂起时连接重试没有退避；任务异常丢失不 requeue。
4. **分层泄漏**：store 层直接写 SQL，采集层依赖展示层。

## 二、板块划分

### A. 采集层

| 子板块 | 文件 | 行数 | 职责 |
|---|---|---|---|
| 广播采集 | `broadcast.ts` | 727 | 0x50 解析、落库、扫描健康、事件同步、校时 |
| 扫描 | `scan.ts` | 492 | 扫描启停、硬恢复、直连 |
| 连接 | `connection.ts` | 645 | 适配器、GATT 连接/断开、断开后恢复 |
| GATT 调度 | `gatt-scheduler.ts` | 626 | 优先级队列、连接模式、任务执行 |
| 探活/健康 | `protocol-probe.ts` + `device-health.ts` | 172 | 0x34/0x33 探活、失活判定 |

### B. 协议层

| 子板块 | 文件 | 行数 | 职责 |
|---|---|---|---|
| 编解码 | `boom-codec.ts` + `boom-bytes.ts` | 462 | TLVC 组帧/拆帧、CRC |
| 解析 | `boom-parser.ts` | 617 | 各命令响应解析 |
| 类型/常量 | `boom-types.ts` + `boom-constants.ts` | 390 | 结构体、命令字 |

### C. 数据层

| 子板块 | 文件 | 行数 | 职责 |
|---|---|---|---|
| 数据库 | `database.ts` | 394 | 建表、事务、迁移 |
| 数据管理 | `data-manager.ts` | 600 | 广播/PPI/睡眠落库、查询、上传标记 |
| 基准账本 | `history/baseline.ts` + `coverage.ts` | 600 | B/C 游标、合格判定、缺口 |
| 事件分发 | `event-handler.ts` | 316 | notify 串行队列、多帧重组、分派 |

### D. 上传层

| 子板块 | 文件 | 行数 | 职责 |
|---|---|---|---|
| 上传器 | `upload.ts` | 333 | PPI / 睡眠上传、设备信息、防抖 |
| 触发点 | 4 处 | — | 心跳、补录后、睡眠事件后、手动 |

### E. 编排层

| 子板块 | 文件 | 行数 | 职责 |
|---|---|---|---|
| 心跳 | `device-tick.ts` | 268 | classify → upload → 连接闸门 |
| 补录编排 | `history/repair.ts` | 146 | B → ceiling，重锚最多 8 次 |
| 生命体征 | `history/vital.ts` | 517 | 0x3A/0x3B 读、落库、推 B |
| 事件 | `history/event.ts` | 460 | 0x3C/0x3D 读、去重、水位 |
| 睡眠 | `history/sleep.ts` | 62 | SleepResult 转换落库 |
| 生物识别 | `biometric.ts` | 418 | 0x35/0x36 整包读写 |
| 在场 | `presence.ts` | 116 | 60s 窗口判在场 |

## 三、数据一致性模型（核心）

### 3.1 三条写入路径

| 路径 | 表 | 主键 | 冲突处理 |
|---|---|---|---|
| 广播 0x50 | `broadcast_data` | `id = utc 秒` | `INSERT OR IGNORE` |
| 历史补录 0x3A | `broadcast_data` | 同上 | `INSERT OR IGNORE` + 修 `255/65535` 占位 |
| 事件 0x3D | `sleep_data` 等 | `reportTimestamp` | 按主键 |

### 3.2 已确认的数据丢失路径（P0）

```
设备未佩戴，广播 hr=0  → storeBroadcastSecond 落库（注释明确：原始值不做范围过滤）
用户戴上，补录读到该秒 hr=72 → saveVitalPage 执行 INSERT OR IGNORE
                              → 该秒已存在，补录值被丢弃
                              → 库里永远是 hr=0，上传到云端也是 0
```

只有 `hr=255 && ppi=65535` 的旧版占位值会被 `UPDATE` 修正，`hr=0` 没有修正路径。

**同类问题**：10Hz 广播只落首帧（`lastStoredBroadcastSec` 去重），首帧 hr=0 时，同秒后续有效帧不会补写。

**影响**：未佩戴时段的数据永久为 0，补录白读。云端曲线出现空洞，但 B 已经记过账，不会重读。

**修复方向**：补录改成 `INSERT ... ON CONFLICT(id) DO UPDATE SET hr=excluded.hr, ppi=excluded.ppi, uploaded=0 WHERE broadcast_data.hr=0 OR broadcast_data.ppi=0`，只修无效值，不覆盖有效值。

### 3.3 账本一致性（已验证没问题）

- `classify` 从 C 起判，`B` 只在 `B == C` 时推进
- 贴右端的短缺失留 `pendingFromSec`，等下一轮
- `advanceAccounted` 封顶 `stableCeiling`，不越界
- 补录失败不记账，B 停在实际读到的位置

## 四、获取数据的方式

| 方式 | 命令 | 频率 | 落库 |
|---|---|---|---|
| 广播被动 | 0x50 | 1 Hz（10Hz 只落首帧） | `broadcast_data` |
| 探活 | 0x34/0x33 | 每次连接 | 不落库 |
| 生命体征补录 | 0x3A/0x3B | 连接时按 B 落后量 | `broadcast_data` |
| 事件读取 | 0x3C/0x3D | eventSeq 变化 + 每小时兜底 | `sleep_data` 等 |
| 生物识别 | 0x35/0x36 | 首屏/手动 | `vital_biometric` |

## 五、上传语义

### 5.1 触发点（4 个，入口统一）

| 触发 | 内容 | 频率 |
|---|---|---|
| 心跳 `runTick` | PPI + 睡眠 | 5 分钟 |
| 补录落库后 `scheduleUpload` | PPI | 每次补录 |
| 睡眠事件落库后 | 睡眠 | 事件驱动 |
| 手动重传 | 睡眠 | 用户触发 |

**广播落库不直接上传，而是 `poke("broadcast")` 喊心跳**。心跳有 60 秒最小间隔（`TICK_MIN_INTERVAL_MS`），所以实时 PPI 最坏延迟 60 秒，不是 5 分钟。这是「节奏全部收敛在 `device-tick.ts`」的设计，不是缺陷：广播层不认识上传概念，只负责落库和喊一声。

### 5.2 幂等与顺序

- PPI 上传：先传后标记（`markPpiDataAsUploaded`），失败重传靠 `uploaded=0`
- 睡眠上传：按 `reportTimestamp` 主键，服务端需幂等
- 上传前 `cutoff` 冻结窗口，避免新秒喂饱循环
- 时区跨批截断，保证同一请求内时间解释一致

### 5.3 锁

- PPI：查询前抢锁（严格）
- 睡眠：查询后抢锁（并发多查一次，不会重复上传）

## 六、架构层发现

### 6.1 分层泄漏

| 位置 | 问题 |
|---|---|
| `history/vital.ts:382` | store 层直接调 `bluetoothDatabase.transaction`，SQL 写在 store 里，绕过 `data-manager` |
| `broadcast.ts` | 采集层同时依赖 `realtime`（展示层）和 `bluetoothUploader`（上传层），反向依赖 |
| `event-handler.ts` | 协议层持有 `boomTimestamp` / `lastVibration` 等 ref（UI 状态） |

`vital.ts` 的 SQL 应该收进 `data-manager`（比如 `storeVitalPage(rows)`），store 只做编排。

### 6.2 内存与增长

| 位置 | 问题 | 风险 |
|---|---|---|
| `event-handler._notifyQueue` | 无上限，只 push 不限制 | 历史批量读每秒几十帧，处理慢时堆积 |
| `history/event.eventDataListRaw` | 只增不减，读取期间累积 | 大量事件时内存上涨 |
| `broadcast_data` 清理 | 只在 PPI 上传成功后 `pruneUploadedPpiBefore` | 上传长期失败则表无限增长（86400 行/天） |

### 6.3 故障模型

| 场景 | 现状 | 问题 |
|---|---|---|
| 设备挂起 5-10 分钟 | 连接 8s 超时，任务保留，12s 后重试 | 无退避，日志刷屏、耗电（用户日志两次 10012） |
| 任务执行抛异常 | `runTask` 无 catch，任务已弹出 | 不 requeue，等下次入队 |
| 扫描被系统挂起 | `hardRecoverAndStartScan` 依赖 `discovering` 状态 | 插件不翻转状态时检测不到（注释提过挂 1h47m） |
| 设备重启丢生物识别 | 已加「读到 0 重读 + 拒绝写回」 | 固件问题，App 只能防二次污染 |

### 6.4 可观测性

能回答「这一秒为什么没数据」：广播缺失 → 基准分类日志；补录失败 → `[BOOM-HISTORY]`；上传失败 → `[BOOM-UPLOAD]`。

缺的是**指标**：B 落后量、缺口总秒数、上传积压条数只在日志里，没有快照接口，诊断页要自己算。

### 6.5 测试性

- `repair.ts` 只依赖 `RangeReader` 接口，可配假 reader 独立测
- `gatt-scheduler` / `connection` / `scan` 依赖 `Device` 整体，几乎没有单测
- 186 条回归覆盖：历史账本、协议解析、结构断言；**调度器/连接层是空白**

## 七、封装评估

### 好的

1. 五层依赖方向单一
2. `history/` 拆分到位（vital / event / sleep / log / repair）
3. GATT 互斥 + 优先级队列 + `generation` 防并发
4. 账本模型自洽，缺口不存表
5. 协议层纯函数，可测
6. `uploadPpiData` 的 `cutoff` 冻结窗口 + 设备切换检查

### 问题（按严重度）

| 优先级 | 问题 | 建议 |
|---|---|---|
| **P0** | 补录有效值被 `INSERT OR IGNORE` 吞掉，`hr=0` 无修正路径 | 改成 `ON CONFLICT DO UPDATE WHERE hr=0` |
| ~~P1~~ | ~~上传触发点分散~~ 误判：广播落库 `poke` 心跳，60s 节流，延迟 ≤60s，设计正确 | 无 |
| **P2** | `broadcast.ts` 727 行 5 子职责 | 拆 `broadcast/`（adv / health / event-sync / time-sync） |
| ~~P2~~ | ~~连接重试无退避~~ 误判：补录连接间隔 10 分钟（`CONNECT_INTERVAL_MS`），落后门槛 5 分钟；12s 两次是手动命令，用户触发 | 无 |
| **P3** | `gatt-scheduler` 任务实现混在队列 | 任务搬到 `tasks/` |
| **P3** | `vital.ts` 直接写 SQL | SQL 收进 `data-manager` |
| **P3** | `_notifyQueue` / `eventDataListRaw` 无上限 | 加上限或消费即清 |
| **P4** | `connection` / `scan` 边界模糊 | 扫描恢复只留一处 |
| **P4** | `data-manager` 600 行 | 按表拆 |
| **P4** | 睡眠上传查询在锁外 | 查询前抢锁 |

## 八、数据流总图

```
                    ┌──────────────────────────────────────────┐
                    │            device-tick（5 分钟）           │
                    │  classify(B) → uploadData → 连接闸门       │
                    └───────────────┬──────────────────────────┘
                                    │ 放行
                                    ▼
设备 ──0x50 广播──> broadcast ──> data-manager ──> broadcast_data
  │                   │                                   │
  │                   └─> realtime（首页 4 卡）            │
  │                                                       │
  └──GATT──> gatt-scheduler ──> history/vital ──> broadcast_data（INSERT OR IGNORE）
                    │              history/event ──> sleep_data
                    │              history/repair（重锚 8 次）
                    └─> biometric / protocol-probe

心跳 ──> uploadData ──> PPI（cutoff 冻结） + 睡眠（独立锁） ──> 云端
```

## 九、建议路线

1. **先修 P0**：补录冲突改成 `ON CONFLICT DO UPDATE WHERE hr=0`，让补录的有效值能覆盖广播的 0。这是数据正确性问题，不是重构。
2. **明确上传边界**：把「实时 PPI 延迟 5 分钟」写进文档和页面提示，或者给广播加一个节流触发（比如每 30 秒最多一次）。
3. **连接退避**：连续超时后拉长间隔，避免挂起期间 12s 一次的重试。
4. **拆 `broadcast.ts`**：727 行 5 职责，改动最频繁的文件。
5. **补调度器测试**：`gatt-scheduler` 的队列/中止/暂停是核心，但零单测。
