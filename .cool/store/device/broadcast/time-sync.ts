/**
 * 广播校时：UTC 偏差跨帧确认、冷却、入队。
 *
 * 只做校时本身，不碰广播帧的解析/落库。`handleInvalidBroadcastTime` 留在 adv——
 * 它决定「这一帧丢了」，这里只回答「该不该校、什么时候校」。
 */
import { logger } from "../../../service/logger";
import type { Device } from "../index";

const BROADCAST_TIME_SYNC_DRIFT_SEC = 60;
const BROADCAST_TIME_SYNC_CONFIRM_MS = 5 * 1000;
const BROADCAST_TIME_SYNC_COOLDOWN_MS = 60 * 1000;
const BROADCAST_TIME_DRIFT_SEC = 10;
const RECENT_GATT_TIME_SYNC_SUPPRESS_MS = 60 * 1000;

export class BroadcastTimeSync {
	private device: Device;
	private lastAttemptAt: number = 0;
	private lastSkipLogAt: number = 0;
	private driftSinceAt: number = 0;
	private driftSec: number = 0;

	constructor(device: Device) {
		this.device = device;
	}

	/**
	 * 返回是否真的投递了校时任务（冷却中被吞掉的返回 false）。
	 *
	 * 调用方靠这个返回值区分「已经安排校时」和「只是把帧丢了」，否则日志会把冷却期
	 * 说成「正在尝试校时」，排查时完全误导。
	 */
	tryEnqueue(diffSec: number, sourceUtc: number): boolean {
		if (this.device.boundDeviceId == "") return false;
		const nowMs = Date.now();
		if (nowMs - this.lastAttemptAt < BROADCAST_TIME_SYNC_COOLDOWN_MS) return false;
		this.lastAttemptAt = nowMs;
		this.device.scheduler.enqueueTimeSync(diffSec, sourceUtc);
		return true;
	}

	/** 广播侧请求校时：刚有过可信的 GATT 时间就不重复校。 */
	requestFromBroadcast(diffSec: number, broadcastUtc: number): boolean {
		const nowSec = Math.floor(Date.now() / 1000);
		if (this.hasRecentGoodGattTimestamp(nowSec) == true) return false;
		return this.tryEnqueue(diffSec, broadcastUtc);
	}

	/**
	 * 清掉校时冷却与跨帧确认进度。
	 *
	 * 删除设备会让在途的校时任务连同 GATT 通道一起作废，那次「尝试」根本没把 0x33 发
	 * 出去。冷却如果照常计时，重新绑定后要再等满 60 秒才会校时，这段时间设备回的
	 * 全是 2000 年的时间轴，整帧整帧地丢。新绑定同理：换了设备，旧的冷却不该带过来。
	 */
	resetThrottle(): void {
		this.lastAttemptAt = 0;
		this.lastSkipLogAt = 0;
		this.clearDrift();
		logger.info("bluetooth", "[BOOM-ADV] 校时冷却已重置");
	}

	markOk(): void {
		this.clearDrift();
	}

	/**
	 * 判「设备时钟真的偏了」必须跨帧确认，不能拿单帧的 `receivedAt - utc` 下结论。
	 *
	 * BLE 扫描缓存会把积压的广播一次性倒出来：同一秒内进来好几帧，`utc` 却横跨几十秒，
	 * 单帧算出来的偏差和真偏一模一样，据此校时纯属误判——这时候探活读回的设备时间往往
	 * 和手机一秒不差。缓存积压的特征是它自己会消失：下一帧 `utc` 追上手机时间，偏差归零；
	 * 真偏差则每一帧都在，且不会因为多等几秒而缩小。
	 */
	isDriftConfirmed(diffSec: number, utc: number): boolean {
		if (diffSec < BROADCAST_TIME_SYNC_DRIFT_SEC) {
			this.clearDrift();
			return false;
		}
		const now = Date.now();
		if (this.driftSinceAt == 0) {
			this.driftSinceAt = now;
			this.driftSec = diffSec;
			logger.warn(
				"bluetooth",
				`[BOOM-ADV] 广播 UTC 偏差首次出现，先跨帧确认再校时: diff=${diffSec}s, utc=${utc}`
			);
			return false;
		}
		return now - this.driftSinceAt >= BROADCAST_TIME_SYNC_CONFIRM_MS;
	}

	driftElapsedMs(): number {
		if (this.driftSinceAt == 0) return 0;
		return Date.now() - this.driftSinceAt;
	}

	getDriftSec(): number {
		return this.driftSec;
	}

	/** 冷却期内的跳过日志按 5 秒节流，避免每帧一条 warn 冲掉有用日志。 */
	shouldLogSkip(nowMs: number): boolean {
		if (nowMs - this.lastSkipLogAt < 5000) return false;
		this.lastSkipLogAt = nowMs;
		return true;
	}

	clearDrift(): void {
		this.driftSinceAt = 0;
		this.driftSec = 0;
	}

	private hasRecentGoodGattTimestamp(nowSec: number): boolean {
		const boomSec = this.device.event.boomTimestamp.value;
		if (boomSec <= 0) return false;
		let diffSec = nowSec - boomSec;
		if (diffSec < 0) diffSec = 0 - diffSec;
		if (diffSec > BROADCAST_TIME_DRIFT_SEC) return false;
		const lastNotifyAt = this.device.event.lastNotifyAtValue;
		if (lastNotifyAt <= 0) return false;
		return Date.now() - lastNotifyAt < RECENT_GATT_TIME_SYNC_SUPPRESS_MS;
	}
}
