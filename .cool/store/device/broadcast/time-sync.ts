/**
 * 广播校时：UTC 偏差跨帧确认、冷却、入队。
 *
 * 只做校时本身，不碰广播帧的解析/落库。`handleInvalidBroadcastTime` 留在 adv——
 * 它决定「这一帧丢了」，这里只回答「该不该校、什么时候校」。
 */
import { logger } from "../../../service/logger";
import type { Device } from "../index";

/** 偏差达到这个秒数才算「设备时钟漂了」；小于它按正常抖动忽略。 */
const DRIFT_CONFIRM_SEC = 60;
/** 偏差要连续存在这么久才确认。单帧不下结论——BLE 缓存积压会伪造出同样的偏差。 */
const DRIFT_CONFIRM_MS = 5 * 1000;
/** 两次校时间的最小间隔，避免每帧都往队列里投 0x33。 */
const SYNC_COOLDOWN_MS = 60 * 1000;
/** GATT 读回的时间与手机相差在这个秒数内，算「刚校过、可信」。 */
const GATT_TRUST_SEC = 10;
/** 最近一次 GATT notify 在这个窗口内，才认为 GATT 时间仍然新鲜。 */
const GATT_TRUST_WINDOW_MS = 60 * 1000;

export class BroadcastTimeSync {
	private device: Device;
	/** 上次真正投递校时任务的时刻（毫秒），用于冷却。 */
	private lastAttemptAt: number = 0;
	/** 上次「冷却中跳过」日志的时刻，避免每帧一条 warn。 */
	private lastSkipLogAt: number = 0;
	/** 偏差第一次出现的时刻；0 表示当前没有待确认的偏差。 */
	private driftSinceAt: number = 0;
	/** 偏差第一次出现时的秒数，只用于日志。 */
	private driftSec: number = 0;

	constructor(device: Device) {
		this.device = device;
	}

	/**
	 * 投递一次校时任务。
	 *
	 * @param diffSec 设备 UTC 与手机的偏差秒数，正数表示设备慢
	 * @param sourceUtc 触发这次校时的广播 UTC，0 表示不是广播触发（探活路径）
	 * @returns 是否真的投递了任务；冷却中被吞掉返回 false
	 */
	tryEnqueue(diffSec: number, sourceUtc: number): boolean {
		if (this.device.boundDeviceId == "") return false;
		const nowMs = Date.now();
		if (nowMs - this.lastAttemptAt < SYNC_COOLDOWN_MS) return false;
		this.lastAttemptAt = nowMs;
		this.device.scheduler.enqueueTimeSync(diffSec, sourceUtc);
		return true;
	}

	/**
	 * 广播侧请求校时：刚有过可信的 GATT 时间就不重复校。
	 *
	 * @param diffSec 当前帧算出的偏差秒数
	 * @param broadcastUtc 当前帧的广播 UTC
	 */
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

	/** 校时成功：清掉待确认偏差。 */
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
	 *
	 * @param diffSec 当前帧算出的偏差秒数
	 * @param utc 当前帧的广播 UTC，仅用于日志
	 */
	isDriftConfirmed(diffSec: number, utc: number): boolean {
		if (diffSec < DRIFT_CONFIRM_SEC) {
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
		return now - this.driftSinceAt >= DRIFT_CONFIRM_MS;
	}

	/** 待确认偏差已经持续了多久（毫秒）；没有待确认偏差返回 0。 */
	driftElapsedMs(): number {
		if (this.driftSinceAt == 0) return 0;
		return Date.now() - this.driftSinceAt;
	}

	/** 首次观察到偏差时的秒数，只用于日志展示。 */
	getDriftSec(): number {
		return this.driftSec;
	}

	/**
	 * 冷却期内的跳过日志按 5 秒节流，避免每帧一条 warn 冲掉有用日志。
	 *
	 * @param nowMs 当前时刻（毫秒）
	 * @returns 是否应该打这条日志
	 */
	shouldLogSkip(nowMs: number): boolean {
		if (nowMs - this.lastSkipLogAt < 5000) return false;
		this.lastSkipLogAt = nowMs;
		return true;
	}

	/** 清掉待确认偏差（连续多帧没有偏差、或校时成功后调用）。 */
	clearDrift(): void {
		this.driftSinceAt = 0;
		this.driftSec = 0;
	}

	/**
	 * GATT 刚读回的时间是否可信。
	 *
	 * @param nowSec 当前手机时间（秒）
	 * @returns GATT 时间与手机差在 `GATT_TRUST_SEC` 内、且最近有 notify，返回 true
	 */
	private hasRecentGoodGattTimestamp(nowSec: number): boolean {
		const boomSec = this.device.event.boomTimestamp.value;
		if (boomSec <= 0) return false;
		let diffSec = nowSec - boomSec;
		if (diffSec < 0) diffSec = 0 - diffSec;
		if (diffSec > GATT_TRUST_SEC) return false;
		const lastNotifyAt = this.device.event.lastNotifyAtValue;
		if (lastNotifyAt <= 0) return false;
		return Date.now() - lastNotifyAt < GATT_TRUST_WINDOW_MS;
	}
}
