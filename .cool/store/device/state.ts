/** 设备状态机：phase / scanPurpose / error / available。 */
import { ref } from "vue";
import { logger } from "../../service/logger";
import type { Device } from "./index";

/** 扫描目的：首次配对 / 绑定后广播 */
export type ScanPurpose = "none" | "pairing" | "boundBroadcast";
/** 与 DeviceStatusEnum 的键保持一致（UTS 不支持 keyof typeof） */
export type DevicePhase = "UNPAIRED" | "PAIRING" | "SEARCHING" | "CONNECTED";
/** 兼容旧命名 */
export type DeviceStatus = DevicePhase;

/** 用 const 对象而不是 enum：测试加载器只做类型剥离，碰到 enum 会直接报错 */
export const DeviceStatusEnum = {
	UNPAIRED: "unpaired",
	PAIRING: "pairing",
	SEARCHING: "searching",
	CONNECTED: "connected"
};

/**
 * 合法迁移只用于告警，不拦截。
 *
 * BLE 回调时序不可控（断开、重连、删除可能交错），硬拦会把正常流程卡死；
 * 这里只把非预期迁移打出来，便于排查。
 */
function isTransitionAllowed(from: DevicePhase, to: DevicePhase): boolean {
	if (from == to) return true;
	if (to == "UNPAIRED") return true;
	if (from == "UNPAIRED" && (to == "PAIRING" || to == "SEARCHING")) return true;
	if (from == "PAIRING" && (to == "SEARCHING" || to == "CONNECTED")) return true;
	if (from == "SEARCHING" && (to == "CONNECTED" || to == "PAIRING")) return true;
	if (from == "CONNECTED" && to == "SEARCHING") return true;
	return false;
}

/**
 * 设备运行时状态：连接阶段、适配器、扫描目的、错误信息。
 *
 * 只放易变状态；绑定关系（boundDeviceId / boundDeviceName）属于设备身份，留在 Device 根。
 */
export class DeviceState {
	private device: Device;

	/** 当前阶段（原 Device.status） */
	phase = ref<DevicePhase>("UNPAIRED");
	/** 最近一次错误文案（原 Device.errorMessage） */
	error = ref<string>("");
	/** 蓝牙适配器是否可用 */
	available = ref<boolean>(false);
	/** 适配器是否正在扫描 */
	discovering = ref<boolean>(false);
	/** 本次扫描目的：区分「首次配对」和「绑定后广播」 */
	scanPurpose = ref<ScanPurpose>("none");

	constructor(device: Device) {
		this.device = device;
	}

	/** 统一状态写入口；返回是否真的变化 */
	set(next: DevicePhase, reason: string): boolean {
		const prev = this.phase.value;
		if (prev == next) return false;
		if (isTransitionAllowed(prev, next) == false) {
			logger.warn("bluetooth", `[BOOM-STATE] 非预期迁移 ${prev} -> ${next}, reason=${reason}`);
		}
		this.phase.value = next;
		logger.info("bluetooth", `[BOOM-STATE] ${prev} -> ${next}, reason=${reason}`);
		return true;
	}

	setError(message: string): boolean {
		if (this.error.value == message) return false;
		this.error.value = message;
		return true;
	}

	clearError(): boolean {
		return this.setError("");
	}

	setAvailable(value: boolean): boolean {
		if (this.available.value == value) return false;
		this.available.value = value;
		return true;
	}

	setDiscovering(value: boolean): boolean {
		if (this.discovering.value == value) return false;
		this.discovering.value = value;
		return true;
	}

	setScanPurpose(purpose: ScanPurpose): boolean {
		if (this.scanPurpose.value == purpose) return false;
		this.scanPurpose.value = purpose;
		return true;
	}

	hasError(): boolean {
		return this.error.value != "";
	}

	isBound(): boolean {
		return this.device.boundDeviceId != "";
	}

	isGattConnected(): boolean {
		return this.phase.value == "CONNECTED";
	}

	/** 首次配对流程（已绑定设备永远不算） */
	isPairingFlow(): boolean {
		if (this.isBound()) return false;
		return this.phase.value == "PAIRING" || this.phase.value == "SEARCHING";
	}

}
