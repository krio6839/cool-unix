/** GATT 任务队列：优先级、连接模式切换、补录编排。 */
import { EVENT_QUERY_TYPE_ALL } from "../../bluetooth";
import { sleepTimeout } from "../../utils";
import { repairFromBaseline } from "./history/repair";
import type { Device } from "./index";
import type {
	GattFlushReason,
	GattQueuePriority,
	GattQueueTaskKind,
	GattTaskOutcome,
	SyncReason
} from "./types/gatt-types";
import { logger } from "../../service/logger";
import { BROADCAST_TIME_DRIFT_SEC } from "./broadcast";
import { formatEventAutoBrief } from "./history/log";
import type { ProtocolProbeResult } from "./protocol-probe";

const EVENT_SYNC_MAX_COUNT = 10;
const EVENT_SYNC_MAX_PAGES = 20;
const EVENT_SYNC_TIMEOUT_MS = 10000;
const EVENT_SYNC_AFTER_CONNECT_DELAY_MS = 800;
const TIMESTAMP_VERIFY_TIMEOUT_MS = 3000;
/**
 * 校时回读允许的秒级误差（下发到回读之间设备自己会走几秒）。
 *
 * 必须远小于广播那侧的校时门槛（60s）：真失败时回读的偏差是几十秒甚至几年，
 * 不会被这点余量放过。
 */
const TIMESTAMP_VERIFY_TOLERANCE_SEC = 10;

export type GattQueueTask = {
	seq: number;
	key: string;
	kind: GattQueueTaskKind;
	priority: GattQueuePriority;
	deviceId: string;
	manualName: string;
	manualRunner: (() => Promise<boolean>) | null;
	manualResolve: ((ok: boolean) => void) | null;
	eventSeq: number;
	diffSec: number;
	broadcastUtc: number;
	historyReason: SyncReason;
};

type GattSessionState = {
	/** 连接是否已经建立：true 时收尾必须关连接。 */
	connected: boolean;
	/** 探活是否通过：false 时本轮不跑任务，任务保留。 */
	ready: boolean;
};

/** 任务排序分：优先级主序，kind 次序；数字小的先执行。 */
function taskScore(task: GattQueueTask): number {
	let priorityScore = 100;
	if (task.priority == "urgent") priorityScore = 0;
	if (task.priority == "tail") priorityScore = 200;
	let kindScore = 50;
	if (task.kind == "timeSync") kindScore = 10;
	if (task.kind == "manualCommand") kindScore = 40;
	if (task.kind == "readEvent") kindScore = 60;
	if (task.kind == "historyRepair") kindScore = 90;
	return priorityScore + kindScore;
}

/**
 * GATT 任务队列：只做数据结构，不碰连接、不碰协议。
 *
 * 同 key 合并（保留原排队位置，参数用新的）；`defer` 的 key 本轮不再取，
 * 避免任务回队后在同一轮里反复命中。
 */
export class GattQueue {
	private tasks: GattQueueTask[] = [];
	private seq: number = 0;
	private deferred: Map<string, boolean> = new Map();

	makeTask(kind: GattQueueTaskKind, priority: GattQueuePriority, key: string): GattQueueTask {
		this.seq = this.seq + 1;
		return {
			seq: this.seq,
			key,
			kind,
			priority,
			deviceId: "",
			manualName: "",
			manualRunner: null,
			manualResolve: null,
			eventSeq: 0,
			diffSec: 0,
			broadcastUtc: 0,
			historyReason: "timer"
		} as GattQueueTask;
	}

	enqueue(task: GattQueueTask): void {
		const index = this.findIndexByKey(task.key);
		if (index >= 0) {
			// 同 key 合并：排队位置不变，参数用最新的（事件序号、补录原因都要取最新）。
			task.seq = this.tasks[index].seq;
			this.tasks[index] = task;
			logger.info(
				"bluetooth",
				`[BOOM-SCHED] 任务合并: seq=${task.seq}, key=${task.key}, kind=${task.kind}, priority=${task.priority}, size=${this.tasks.length}`
			);
			return;
		}
		this.tasks.push(task);
		logger.info(
			"bluetooth",
			`[BOOM-SCHED] 任务入队: seq=${task.seq}, key=${task.key}, kind=${task.kind}, priority=${task.priority}, size=${this.tasks.length}`
		);
	}

	private findIndexByKey(key: string): number {
		for (let i = 0; i < this.tasks.length; i++) {
			if (this.tasks[i].key == key) return i;
		}
		return -1;
	}

	/** 取走全部任务（`failManualTasks` 用：筛掉手动命令后再把其余放回）。 */
	takeAll(): GattQueueTask[] {
		const all = this.tasks;
		this.tasks = [];
		return all;
	}

	takeNext(): GattQueueTask | null {
		let index = -1;
		let best = 0;
		for (let i = 0; i < this.tasks.length; i++) {
			if (this.deferred.get(this.tasks[i].key) == true) continue;
			const score = taskScore(this.tasks[i]);
			if (index < 0 || score < best) {
				index = i;
				best = score;
			}
		}
		if (index < 0) return null;
		const task = this.tasks[index];
		this.tasks.splice(index, 1);
		return task;
	}

	/** 回队：本轮已跑过，`defer` 会把它挡到下一轮。 */
	requeue(task: GattQueueTask): void {
		this.tasks.push(task);
	}

	/** 标记这个 key 本轮不再取。 */
	defer(key: string): void {
		this.deferred.set(key, true);
	}

	resetDeferred(): void {
		this.deferred.clear();
	}

	clear(): void {
		this.tasks = [];
		this.deferred.clear();
	}

	hasKind(kind: GattQueueTaskKind): boolean {
		for (let i = 0; i < this.tasks.length; i++) {
			if (this.tasks[i].kind == kind) return true;
		}
		return false;
	}

	get size(): number {
		return this.tasks.length;
	}

	get isEmpty(): boolean {
		return this.tasks.length == 0;
	}
}

/**
 * 自动 GATT 任务调度器。
 *
 * 队列只存任务（`GattQueue`）；这里决定「什么时候连接、连上跑什么、跑完断不断」。
 * 连接/断开的实现在 `DeviceConnection`，探活在 `DeviceProtocolProbe`，调度器只调用。
 */
export class DeviceGattScheduler {
	private device: Device;
	private queue: GattQueue = new GattQueue();
	private flushing: boolean = false;
	private runningTask: GattQueueTask | null = null;
	/**
	 * 中止代号。`abortAll()` 自增，在途 flush 靠它发现自己已经作废。
	 *
	 * 只看 `tasks.length` 不够：任务被 `takeNextTask()` 取走后队列就是空的，flush 还会
	 * 接着探活、发帧，而那次连接可能已经被删除设备流程断开。
	 */
	private abortGeneration: number = 0;

	constructor(device: Device) {
		this.device = device;
	}

	/**
	 * 清空队列并中止在途 flush。
	 *
	 * 删除设备时 `unbind` 会抢通道、断连接，队列里的任务如果不作废，就会在一条已经
	 * 断掉（或即将断掉）的链路上继续写特征值，换回 10006/10004/10008 三连错误。
	 */
	abortAll(reason: string): void {
		const dropped = this.queue.size;
		this.abortGeneration++;
		// 顺序不能反：`failManualTasks()` 靠遍历队列找 manual 任务，清空后它就没事可做了，
		// 手动命令的调用方会永远挂在 await 上。
		this.failManualTasks();
		this.queue.clear();
		// 已出队、正在跑的任务由 flush 的代号检查收尾，这里只负责队列里的。
		logger.info(
			"bluetooth",
			`[BOOM-SCHED] 队列已中止: reason=${reason}, 丢弃=${dropped}, 在途=${this.runningTask != null}`
		);
	}

	/** 当前这次 flush 是否已经被 `abortAll()` 作废。 */
	private isFlushAborted(generation: number): boolean {
		return generation != this.abortGeneration;
	}

	/**
	 * 探活读回的设备时间偏了就顺手排一次校时，本轮直接执行，不额外连一次设备。
	 *
	 * `sourceUtc` 传 0：这不是广播触发的，执行器按「探活发现偏差」记日志。
	 */
	private requestTimeSyncFromProbe(probe: ProtocolProbeResult): void {
		if (probe.deviceTimestamp <= 0) return;
		const nowSec = Math.floor(Date.now() / 1000);
		let diffSec = nowSec - probe.deviceTimestamp;
		if (diffSec < 0) diffSec = 0 - diffSec;
		if (diffSec <= BROADCAST_TIME_DRIFT_SEC) return;
		if (this.device.broadcast.tryEnqueueTimeSync(diffSec, 0) == true) {
			logger.warn(
				"bluetooth",
				`[BOOM-SCHED] 探活发现设备时间偏差，本轮顺带校时: diff=${diffSec}s`
			);
		}
	}

	enqueueTimeSync(diffSec: number, broadcastUtc: number): void {
		const task = this.queue.makeTask("timeSync", "urgent", "timeSync");
		task.diffSec = diffSec;
		task.broadcastUtc = broadcastUtc;
		this.queue.enqueue(task);
		this.requestFlush("urgent");
	}

	enqueueReadEvent(deviceId: string, eventSeq: number): void {
		// key 带 deviceId：换设备后旧读取任务不能被新任务直接覆盖。
		const task = this.queue.makeTask("readEvent", "urgent", `readEvent:${deviceId}`);
		task.deviceId = deviceId;
		task.eventSeq = eventSeq;
		if (this.isTaskRunning("readEvent") == true) {
			logger.info("bluetooth", "[BOOM-SCHED] 事件读取正在执行，跳过重复事件任务");
			return;
		}
		this.queue.enqueue(task);
		this.requestFlush("urgent");
	}

	enqueueEventBackfill(deviceId: string, reason: SyncReason): boolean {
		if (deviceId == "") return false;
		// 兜底没有广播帧来推它，所以入队必须自己触发一次 flush，否则要等到下一次
		// `eventSeq` 变化才会被执行。因通道忙回队的事件任务同样要触发——回队后没人管
		// 正是它最大的风险，不能只靠下一次广播。
		if (this.queue.hasKind("readEvent") == true) {
			this.requestFlush("timer");
			return true;
		}
		if (this.isTaskRunning("readEvent") == true) return false;
		const task = this.queue.makeTask("readEvent", "normal", `readEvent:${deviceId}`);
		task.deviceId = deviceId;
		task.eventSeq = -1;
		task.historyReason = reason;
		this.queue.enqueue(task);
		this.requestFlush("timer");
		return true;
	}

	enqueueHistoryRepair(reason: SyncReason): void {
		if (this.isTaskRunning("historyRepair") == true) {
			logger.info("bluetooth", "[BOOM-SCHED] 历史补缺正在执行，跳过重复补缺任务");
			return;
		}
		const task = this.queue.makeTask("historyRepair", "tail", "historyRepair");
		task.historyReason = reason;
		this.queue.enqueue(task);
		if (reason == "manual") this.requestFlush("manual");
	}

	runManualGattTask(name: string, runner: () => Promise<boolean>): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			// 测试页/表单类命令统一走 manualCommand，避免为每个 0x31/0x35 等命令扩散队列类型。
			const task = this.queue.makeTask("manualCommand", "urgent", "manualCommand");
			task.manualName = name;
			task.manualRunner = runner;
			task.manualResolve = resolve;
			task.key = `manualCommand:${task.seq}`;
			this.queue.enqueue(task);
			this.requestFlush("manual");
		});
	}

	requestFlush(reason: GattFlushReason): void {
		// 在途 flush 的 while 循环会捡到新入队的任务，不需要再排一轮。
		if (this.flushing == true) return;
		this.flush(reason);
	}

	private isTaskRunning(kind: GattQueueTaskKind): boolean {
		const task = this.runningTask;
		return task != null && task.kind == kind;
	}

	private async flush(reason: GattFlushReason): Promise<void> {
		if (this.flushing == true) return;
		if (this.queue.isEmpty == true) return;
		this.flushing = true;
		this.queue.resetDeferred();
		const generation = this.abortGeneration;
		let connected = false;
		try {
			// 一轮 flush 只占用一次 GATT：停广播、连接、按优先级执行、最后恢复广播。
			logger.info(
				"bluetooth",
				`[BOOM-SCHED] 开始执行队列: reason=${reason}, tasks=${this.queue.size}`
			);
			const session = await this.openGattSession(generation);
			connected = session.connected;
			if (session.ready == false) return;
			await this.runTaskLoop(generation);
		} catch (e) {
			logger.warn("bluetooth", "[BOOM-SCHED] 队列执行异常:", e);
		} finally {
			const wasAborted = this.isFlushAborted(generation);
			// 中止后连接归删除流程处理（它自己会断），这里再切广播会把扫描拉起来。
			if (connected == true && wasAborted == false) await this.closeGattSession();
			this.flushing = false;
			// 中止后队列里还有新任务（例如重绑后的校时）：本轮已作废，重新排一轮，
			// 否则要等到下一次广播/心跳来推它才会执行。
			if (wasAborted == true && this.queue.isEmpty == false) this.requestFlush("timer");
		}
	}

	/**
	 * 连接 + 探活 + 顺手校时。
	 *
	 * `connected` 告诉调用方要不要在收尾时关连接；`ready` 决定本轮跑不跑任务。
	 * 探活失败时连接已经建立，必须让 `flush` 的 finally 去关，否则通道一直占着。
	 */
	private async openGattSession(generation: number): Promise<GattSessionState> {
		if (this.device.isGattTaskBusy() == true) {
			logger.info(
				"bluetooth",
				`[BOOM-SCHED] GATT 通道忙(${this.device.getGattTaskName()})，任务保留到下轮`
			);
			this.failManualTasks();
			return { connected: false, ready: false } as GattSessionState;
		}
		const connected = await this.device.connection.switchToConnectMode("scheduler");
		if (connected == false) {
			logger.warn("bluetooth", "[BOOM-SCHED] 连接失败，任务保留到下轮");
			this.failManualTasks();
			return { connected: false, ready: false } as GattSessionState;
		}
		if (this.isFlushAborted(generation) == true)
			return { connected: true, ready: false } as GattSessionState;
		await sleepTimeout(EVENT_SYNC_AFTER_CONNECT_DELAY_MS);
		if (this.isFlushAborted(generation) == true)
			return { connected: true, ready: false } as GattSessionState;
		const probe = await this.device.protocolProbe.check();
		if (this.isFlushAborted(generation) == true)
			return { connected: true, ready: false } as GattSessionState;
		if (probe.status != "OK") {
			this.device.health.recordUnresponsive();
			this.failManualTasks();
			logger.warn(
				"bluetooth",
				`[BOOM-SCHED] 设备协议探活失败，本轮任务保留: status=${probe.status}`
			);
			return { connected: true, ready: false } as GattSessionState;
		}
		// 探活已经读回了设备时间：偏了就在本轮顺手校掉。连接态扫描是停的，收不到广播，
		// 设备 RTC 真偏了只能靠这里发现——绑定后的新设备往往就是这种情况。
		this.requestTimeSyncFromProbe(probe);
		return { connected: true, ready: true } as GattSessionState;
	}

	/** 按优先级跑完队列；执行期间入队的新任务下一圈自然捡到，不需要断连重来。 */
	private async runTaskLoop(generation: number): Promise<void> {
		let protocolHealthy = true;
		while (this.queue.isEmpty == false && this.isFlushAborted(generation) == false) {
			const task = this.queue.takeNext();
			if (task == null) break;
			const outcome = await this.runTask(task);
			if (outcome == "STOP_DEVICE_UNRESPONSIVE") {
				protocolHealthy = false;
				this.device.health.recordUnresponsive();
				break;
			}
			if (this.isFlushAborted(generation) == true) break;
		}
		if (protocolHealthy == true) this.device.health.recordHealthyConnection();
	}

	private async closeGattSession(): Promise<void> {
		if (this.shouldRestoreBroadcast() == true) {
			try {
				await this.device.connection.switchToBroadcastMode();
			} catch (e) {
				logger.warn("bluetooth", "[BOOM-SCHED] 恢复广播失败:", e);
			}
			return;
		}
		try {
			await this.device.connection.disconnectDevice();
		} catch (e) {
			logger.warn("bluetooth", "[BOOM-SCHED] 断开 GATT 失败:", e);
		}
	}

	private shouldRestoreBroadcast(): boolean {
		if (this.device.boundDeviceId == "") return false;
		if (this.device.state.error.value.indexOf("设备时间异常") >= 0) {
			return false;
		}
		return true;
	}

	private async runTask(task: GattQueueTask): Promise<GattTaskOutcome> {
		logger.info(
			"bluetooth",
			`[BOOM-SCHED] 执行任务: seq=${task.seq}, key=${task.key}, kind=${task.kind}`
		);
		this.runningTask = task;
		try {
			switch (task.kind) {
				case "timeSync":
					await this.runTimeSync(task);
					return "CONTINUE";
				case "readEvent":
					await this.runReadEvent(task);
					return "CONTINUE";
				case "historyRepair":
					return await this.runHistoryRepair(task);
				case "manualCommand":
					await this.runManualCommand(task);
					return "CONTINUE";
				default:
					logger.info("bluetooth", `[BOOM-SCHED] 任务类型暂未接入执行器: ${task.kind}`);
					return "CONTINUE";
			}
		} finally {
			this.runningTask = null;
		}
	}

	private async runTimeSync(task: GattQueueTask): Promise<void> {
		if (this.device.beginGattTask("timeSync") == false) {
			this.requeueTask(task);
			return;
		}
		let ok = false;
		try {
			// `broadcastUtc == 0` 是探活那条路排的，此时没有广播可比对，不能说成「偏差过大」。
			const trigger =
				task.broadcastUtc > 0
					? "广播时间偏差过大"
					: "探活发现设备时间偏差";
			logger.warn(
				"bluetooth",
				`[BOOM-ADV] ${trigger}: diff=${task.diffSec}s, advUtc=${task.broadcastUtc}`
			);
			const nowSec = Math.floor(Date.now() / 1000);
			const beforeSeq = this.device.event.boomTimestampSeqValue;
			const sent = await this.device.protocol.setTimestamp(nowSec);
			if (sent == false) {
				logger.warn("bluetooth", "[BOOM-ADV] 自动校时发送 0x33 失败");
				return;
			}
			await sleepTimeout(300);
			await this.device.protocol.readTimestamp();
			ok = await this.waitForTimestampResponse(beforeSeq, nowSec, TIMESTAMP_VERIFY_TIMEOUT_MS);
			if (ok == true) {
				logger.info("bluetooth", `[BOOM-ADV] 自动校时完成: utc=${nowSec}`);
				this.device.broadcast.markTimeSyncOk();
			} else {
				logger.warn("bluetooth", "[BOOM-ADV] 自动校时未生效: 回读未确认新时间");
			}
		} catch (e) {
			logger.warn("bluetooth", "[BOOM-ADV] 自动校时异常:", e);
		} finally {
			this.device.endGattTask("timeSync");
			if (ok == false) {
				this.device.broadcast.markBoundDeviceUnavailable();
			}
		}
	}

	private async runReadEvent(task: GattQueueTask): Promise<void> {
		const isBackfill = task.eventSeq < 0;
		logger.info(
			"bluetooth",
			`[BOOM-EVENT] 开始读取${isBackfill ? "事件兜底" : "新事件"}: device=${task.deviceId}, eventSeq=${task.eventSeq}, maxCount=${EVENT_SYNC_MAX_COUNT}`
		);
		// 事件读取只按 globalSn 增量：0x3C 用「读全部」(type=0)，不再传时间窗口。
		// 设备本就不按窗口过滤（倒序从最新全给），早停由已读 sn 水位负责。
		const result = await this.device.history.readEventDataAuto({
			type: EVENT_QUERY_TYPE_ALL,
			startSec: 0,
			endSec: 0,
			maxCount: EVENT_SYNC_MAX_COUNT,
			maxPages: EVENT_SYNC_MAX_PAGES,
			timeoutMs: EVENT_SYNC_TIMEOUT_MS,
			persistSleepData: true,
			uploadAfterSave: true
		});
		if (result.status == "STOPPED" && result.message == "gatt busy") {
			this.requeueTask(task);
			return;
		}
		logger.info(
			"bluetooth",
			`[BOOM-EVENT] 新事件读取完成: status=${result.status}, pages=${result.pages}, items=${result.items.length}, savedSleep=${result.savedSleepRecords}, saveOk=${result.saveOk}, 上传已尝试=${result.uploadAttempted}, upload=${result.uploadOk}`
		);
		if (result.items.length > 0) {
			logger.info(
				"bluetooth",
				`[BOOM-EVENT] 新事件解析结果:\n${formatEventAutoBrief(result.items, 20)}`
			);
		}
		// 读事件期间停广播留下的缺秒不在这里补：它和其他未记账的秒一样，由下一次连接
		// （10 分钟自动检查，或任何本来就要连的任务）按统一记账补掉。
	}

	private async runHistoryRepair(task: GattQueueTask): Promise<GattTaskOutcome> {
		// 读取窗口是 `[B, stableCeiling)` 一整段，不按区间逐段截断；连接本身由本调度器
		// 持有（停广播 → 连接 → 跑任务 → 恢复广播），`repairFromBaseline()` 只负责在
		// 已连接的通道上把这一段顺序读掉，不碰连接。
		// 返回值只用于判断设备是否失活；补录数字仍由历史模块自行记录。
		try {
			const stopReason = await repairFromBaseline(this.device.history, this.device.protocolProbe);
			this.device.tick.markHistorySynced();
			if (stopReason == "DEVICE_UNRESPONSIVE") return "STOP_DEVICE_UNRESPONSIVE";
		} catch (e) {
			logger.warn("bluetooth", "[BOOM-HISTORY] 补录异常:", e);
		}
		return "CONTINUE";
	}

	private requeueTask(task: GattQueueTask): void {
		this.queue.requeue(task);
		this.queue.defer(task.key);
		logger.info("bluetooth", `[BOOM-SCHED] 任务回队: seq=${task.seq}, key=${task.key}`);
	}

	private async runManualCommand(task: GattQueueTask): Promise<void> {
		let ok = false;
		try {
			logger.info("bluetooth", `[BOOM-SCHED] 执行手动 GATT 任务: ${task.manualName}`);
			const runner = task.manualRunner;
			if (runner != null) ok = await runner();
		} catch (e) {
			// Android 日志将 Error 对象序列化为 {}，必须写入字符串才方便定位测试命令异常。
			logger.warn(
				"bluetooth",
				`[BOOM-SCHED] 手动 GATT 任务异常: ${task.manualName}, error=${e}`
			);
			ok = false;
		} finally {
			const resolve = task.manualResolve;
			if (resolve != null) resolve(ok);
		}
	}

	private failManualTasks(): void {
		const kept: GattQueueTask[] = [];
		const all = this.queue.takeAll();
		for (let i = 0; i < all.length; i++) {
			const task = all[i];
			if (task.kind == "manualCommand") {
				const resolve = task.manualResolve;
				if (resolve != null) resolve(false);
			} else {
				kept.push(task);
			}
		}
		for (let i = 0; i < kept.length; i++) this.queue.requeue(kept[i]);
	}

	/**
	 * 校时生没生效，只看设备回读的时间戳等不等于下发值。
	 *
	 * 设备写失败时同样会回一帧 0x33（回显的是改前的旧值），只判「有没有新帧」会把
	 * 失败当成功——既不重试也不提示，用户看到的就是「一直在校时、时间永远对不上」。
	 * 回显的值必须等于刚写下去的值。中间可能夹着上一帧的残响，所以要在超时窗口里
	 * 等到一帧匹配为止，而不是见到第一帧不一致就判死。
	 */
	private async waitForTimestampResponse(
		beforeSeq: number,
		expectedSec: number,
		timeoutMs: number
	): Promise<boolean> {
		const start = Date.now();
		let seenSeq = beforeSeq;
		let readBackSec = 0;
		while (Date.now() - start < timeoutMs) {
			const seq = this.device.event.boomTimestampSeqValue;
			if (seq > seenSeq) {
				seenSeq = seq;
				readBackSec = this.device.event.boomTimestamp.value;
				let skewSec = readBackSec - expectedSec;
				if (skewSec < 0) skewSec = 0 - skewSec;
				if (skewSec <= TIMESTAMP_VERIFY_TOLERANCE_SEC) return true;
			}
			await sleepTimeout(120);
		}
		if (readBackSec != 0) {
			logger.warn(
				"bluetooth",
				`[BOOM-ADV] 自动校时回读不一致: 下发=${expectedSec}, 回读=${readBackSec}`
			);
		}
		return false;
	}

}
