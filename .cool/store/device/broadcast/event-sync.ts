/**
 * 广播里的事件序号同步：eventSeq 变化 → 静默合并 → 投一次 readEvent。
 *
 * 从 broadcast.ts 拆出来：它只管「序号变了要读事件」这一件事，
 * 不认识广播帧怎么解析、扫描怎么恢复。
 */
import { logger } from "../../../service/logger";
import { bluetoothDataManager } from "../../../bluetooth";
import type { RealtimeBroadcast } from "../../../bluetooth";
import type { Device } from "../index";

/** eventSeq 短时间连续跳变（佩戴/断开/读事件后）时，静默这么久再连接。 */
const EVENT_SYNC_DEBOUNCE_MS = 30 * 1000;

export class BroadcastEventSync {
	private device: Device;
	/** 每台设备最近一次见过的 eventSeq。 */
	private lastSeqByDevice: Map<string, number> = new Map();
	private pendingTimer: number = 0;
	private pendingDeviceId: string = "";
	private pendingSeq: number = 0;
	private pendingPreviousSeq: number = 0;

	constructor(device: Device) {
		this.device = device;
	}

	/** App 启动时从最近一条广播行恢复 eventSeq，避免把已读序号当成新事件。 */
	async hydrate(): Promise<void> {
		try {
			const record = await bluetoothDataManager.getLatestBroadcastSecond();
			if (record == null || record.deviceId == "") return;
			this.lastSeqByDevice.set(record.deviceId, record.eventSeq);
			logger.info(
				"bluetooth",
				`[BOOM-EVENT] 已恢复最近事件序号: device=${record.deviceId}, eventSeq=${record.eventSeq}`
			);
		} catch (e) {
			logger.warn("bluetooth", "[BOOM-EVENT] 恢复最近事件序号失败:", e);
		}
	}

	/** 收到广播时更新序号；变化了就安排一次静默后的读取。 */
	note(deviceId: string, r: RealtimeBroadcast): void {
		if (deviceId == "") return;
		const hasPrevious = this.lastSeqByDevice.has(deviceId);
		let previousSeq = 0;
		if (hasPrevious == true) {
			const value = this.lastSeqByDevice.get(deviceId);
			if (value != null) previousSeq = value;
		}
		r.hasNewEvent = hasPrevious == true && previousSeq != r.eventSeq;
		this.lastSeqByDevice.set(deviceId, r.eventSeq);
		if (r.hasNewEvent == false) return;
		logger.info(
			"bluetooth",
			`[BOOM-ADV] 事件序号变化: device=${deviceId}, eventSeq=${previousSeq}->${r.eventSeq}`
		);
		this.schedule(deviceId, previousSeq, r.eventSeq);
	}

	private schedule(deviceId: string, previousSeq: number, eventSeq: number): void {
		logger.info(
			"bluetooth",
			`[BOOM-EVENT] 广播提示有新事件，等待静默后读取: device=${deviceId}, eventSeq=${previousSeq}->${eventSeq}`
		);
		this.pendingDeviceId = deviceId;
		this.pendingPreviousSeq = previousSeq;
		this.pendingSeq = eventSeq;
		if (this.pendingTimer != 0) {
			clearTimeout(this.pendingTimer);
			this.pendingTimer = 0;
		}
		// @ts-ignore setTimeout 在 UTS 不同平台返回类型不一,这里用 number 容器
		this.pendingTimer = setTimeout(() => {
			this.pendingTimer = 0;
			this.flush();
		}, EVENT_SYNC_DEBOUNCE_MS);
	}

	private flush(): void {
		const deviceId = this.pendingDeviceId;
		const previousSeq = this.pendingPreviousSeq;
		const eventSeq = this.pendingSeq;
		this.pendingDeviceId = "";
		this.pendingPreviousSeq = 0;
		this.pendingSeq = 0;
		if (deviceId == "" || this.device.boundDeviceId == "") return;
		if (deviceId != this.device.boundDeviceId) return;
		logger.info(
			"bluetooth",
			`[BOOM-EVENT] 事件序号静默完成，入队读取: device=${deviceId}, eventSeq=${previousSeq}->${eventSeq}`
		);
		this.device.scheduler.enqueueReadEvent(deviceId, eventSeq);
	}
}
