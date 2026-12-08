/**
 * 绑定广播的扫描恢复：连续未收到有效广播时重启扫描，超过阈值重建扫描栈。
 *
 * 只管「扫描要不要重启」，不认识广播帧怎么解析；adv 收到有效帧调 markRecoveryOk()，
 * 收到陈旧帧调 restartScan()。
 */
import { logger } from "../../../service/logger";
import { realtime } from "../../realtime";
import type { Device } from "../index";

const BROADCAST_HARD_RECOVERY_RESTART_THRESHOLD = 3;
const BROADCAST_RECOVERY_ERROR_TEXT =
	"长时间未收到设备广播，请确认设备在附近；已尝试恢复扫描";

export class BroadcastHealth {
	private device: Device;
	private consecutiveRestartCount: number = 0;
	private hardRecoveryPendingValidation: boolean = false;
	constructor(device: Device) {
		this.device = device;
	}

	/** 重启绑定广播扫描；是否升级为硬恢复由连续失败次数决定。 */
	async restartScan(reason: string): Promise<void> {
		const hardRecover = this.shouldUseHardRecovery(reason);
		await this.device.scan.restartBoundBroadcastScan(reason, hardRecover);
	}

	/** 收到有效绑定广播：清掉恢复计数和错误提示。 */
	markRecoveryOk(): void {
		if (this.consecutiveRestartCount > 0 || this.hardRecoveryPendingValidation == true) {
			logger.info("bluetooth", "[BOOM-ADV] 已重新收到有效绑定广播，清除广播恢复状态");
		}
		this.consecutiveRestartCount = 0;
		this.hardRecoveryPendingValidation = false;
		if (this.device.state.error.value == BROADCAST_RECOVERY_ERROR_TEXT) {
			this.device.state.clearError();
			this.device.touchState();
		}
	}

	/** 设备时间异常且校时失败：停扫描、停心跳、清实时值，交给用户处理。 */
	markDeviceUnavailable(): void {
		logger.warn(
			"bluetooth",
			"[BOOM-ADV] 绑定设备广播时间异常且校时失败，已停止自动使用并提示用户"
		);
		this.device.scan.stopBluetoothSearch();
		this.device.tick.stop();
		this.device.realtime.value = null;
		this.device.broadcastDebug.value = null;
		realtime.clear();
		this.device.setUnpairedError("设备时间异常且自动校时失败，请检查设备后恢复广播扫描");
	}

	/**
	 * 连续失败到阈值才升级为「重建扫描栈」；设备已判定离场时不做任何恢复。
	 *
	 * 离场时重启扫描栈/实例/适配器纯属空耗，还会清空发现表制造 10002。离场判定统一走 presence。
	 */
	private shouldUseHardRecovery(reason: string): boolean {
		if (this.device.presence.isAbsent() == true) {
			logger.warn(
				"bluetooth",
				"[BOOM-ADV] 广播已长时间静默，判定设备离场而非扫描故障，不做硬恢复"
			);
			return false;
		}
		this.consecutiveRestartCount = this.consecutiveRestartCount + 1;
		if (this.hardRecoveryPendingValidation == true) {
			this.reportUnavailableAfterHardRecovery(reason);
		}
		if (this.consecutiveRestartCount < BROADCAST_HARD_RECOVERY_RESTART_THRESHOLD) {
			logger.warn(
				"bluetooth",
				`[BOOM-ADV] 广播恢复尝试: count=${this.consecutiveRestartCount}/${BROADCAST_HARD_RECOVERY_RESTART_THRESHOLD}, reason=${reason}`
			);
			return false;
		}
		this.consecutiveRestartCount = 0;
		this.hardRecoveryPendingValidation = true;
		logger.warn(
			"bluetooth",
			`[BOOM-ADV] 连续未收到有效绑定广播，升级重建扫描栈: reason=${reason}`
		);
		return true;
	}

	private reportUnavailableAfterHardRecovery(reason: string): void {
		if (this.device.state.error.value != BROADCAST_RECOVERY_ERROR_TEXT) {
			logger.warn(
				"bluetooth",
				`[BOOM-ADV] 重建扫描栈后仍未收到有效绑定广播: reason=${reason}`
			);
		}
		this.device.state.setError(BROADCAST_RECOVERY_ERROR_TEXT);
		this.device.touchState();
	}
}
