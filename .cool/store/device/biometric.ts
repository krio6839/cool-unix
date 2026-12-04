import { sleepTimeout, storage } from "../../utils";
import { logger } from "../../service/logger";
import { PPG_POSITION_OPTIONS } from "../../bluetooth/boom-constants";
import type { PpgPositionOption, PpgPositionValue, VitalBiometric } from "../../bluetooth/boom-types";
import type { Device } from "./index";

/* ===== 佩戴位置：类型 / 常量 / 工具 ===== */

export type WearLocation = PpgPositionValue;
export type WearLocationOption = PpgPositionOption;

/** 与协议默认一致（0=手腕）；仅用于「从未读到设备值」时的兜底 */
export const DEFAULT_WEAR_LOCATION: WearLocation = 0;

export const KEY_WEAR_LOCATION = "device_wear_location";

export function isValidWearLocation(value: number): boolean {
	for (let i = 0; i < PPG_POSITION_OPTIONS.length; i++) {
		const item = PPG_POSITION_OPTIONS[i];
		if (item != null && item.value == value) return true;
	}
	return false;
}

export function normalizeWearLocation(value: any): WearLocation {
	if (typeof value == "number" && isValidWearLocation(value)) return value;
	// 页面 picker 回传的是数字字符串（"2"），这里统一转成协议值
	if (typeof value == "string") {
		const parsed = parseInt(value, 10);
		if (Number.isNaN(parsed) == false && isValidWearLocation(parsed)) return parsed;
	}
	return DEFAULT_WEAR_LOCATION;
}

export function getWearLocationLabel(location: WearLocation): string {
	for (let i = 0; i < PPG_POSITION_OPTIONS.length; i++) {
		const item = PPG_POSITION_OPTIONS[i];
		if (item != null && item.value == location) return item.label;
	}
	return "手腕";
}

export function getWearLocationOptions(): WearLocationOption[] {
	return PPG_POSITION_OPTIONS.slice();
}

/* ===== 0x35 / 0x36 整包读写 ===== */

const RESPONSE_TIMEOUT_MS = 2500;
const POLL_INTERVAL_MS = 150;

export function sameBiometric(a: VitalBiometric | null, b: VitalBiometric): boolean {
	if (a == null) return false;
	return (
		a.gender == b.gender &&
		a.weight == b.weight &&
		a.height == b.height &&
		a.age == b.age &&
		a.ppgPosition == b.ppgPosition &&
		a.bhr == b.bhr
	);
}

/**
 * 等 0x35/0x36 响应。`expected` 非空时要求全字段一致；为空时只看序号 / 时间是否前进。
 *
 * 测试页与生产共用同一套判定：两边各写一份的话，改了生产忘了测试页，排障结论就会失真。
 */
export async function waitBiometricResponse(
	device: Device,
	beforeSeq: number,
	sentAt: number,
	expected: VitalBiometric | null,
	timeoutMs: number
): Promise<VitalBiometric | null> {
	//#ifndef H5
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const current = device.event.biometricInfo.value;
		if (current != null) {
			if (expected != null && sameBiometric(current, expected)) return current;
			if (
				expected == null &&
				(device.event.biometricInfoSeq.value > beforeSeq ||
					device.event.biometricInfoReceivedAt.value >= sentAt)
			) {
				return current;
			}
		}
		await sleepTimeout(POLL_INTERVAL_MS);
	}
	//#endif
	return null;
}

/**
 * 生物识别配置（0x35/0x36）与佩戴位置的唯一归属。
 *
 * 佩戴位置只是 `VitalBiometric` 的一个字段，单独建类会把整包语义割裂，所以按「整包」建模：
 * 读回完整结构、改字段、再整包写回。本地只缓存位置一个值（storage），完整结构永远从设备拿。
 */
export class DeviceBiometric {
	private device: Device;

	/** 设备佩戴位置的本地镜像；未连接 / 读失败时用于展示 */
	currentWearLocation: WearLocation = DEFAULT_WEAR_LOCATION;
	/** 配对页在设备未连接时选的位置，连上后补发；只放内存 */
	pendingWearLocation: WearLocation | null = null;
	/** 本次连接建立时间（ms）；早于它的 biometricInfo 是上次连接留下的旧值 */
	private connectedAt: number = 0;

	constructor(device: Device) {
		this.device = device;
	}

	/** 启动时从 storage 恢复本地镜像 */
	loadSaved(): void {
		const saved = storage.get(KEY_WEAR_LOCATION);
		if (saved != null) {
			this.currentWearLocation = normalizeWearLocation(saved);
			storage.set(KEY_WEAR_LOCATION, this.currentWearLocation, 0);
		}
	}

	/** 删除设备：缓存一起清，下次绑定从设备值重新读 */
	clear(): void {
		this.currentWearLocation = DEFAULT_WEAR_LOCATION;
		this.pendingWearLocation = null;
		storage.remove(KEY_WEAR_LOCATION);
	}

	/** 连接建立：上次连接留下的 0x35/0x36 缓存不能再用 */
	markConnected(): void {
		this.connectedAt = Date.now();
	}

	/** 写本地镜像（设备确认后调用） */
	cache(location: WearLocation): void {
		const normalized = normalizeWearLocation(location);
		this.currentWearLocation = normalized;
		storage.set(KEY_WEAR_LOCATION, normalized, 0);
		this.device.touchState();
	}

	/** 配对页选择：设备未连接，只落本地 + 记待发 */
	queue(location: WearLocation): void {
		this.cache(location);
		this.pendingWearLocation = this.currentWearLocation;
	}

	/** 0x36 读整包。失败/超时返回 null，绝不返回默认值。 */
	async read(): Promise<VitalBiometric | null> {
		//#ifndef H5
		const ok = await this.device.scheduler.runManualGattTask(
			"biometric:read",
			async (): Promise<boolean> => {
				const info = await this.readOnce();
				return info != null;
			}
		);
		if (ok == false) return null;
		return this.device.event.biometricInfo.value;
		//#endif
		return null;
	}

	/** 0x35 整包写。返回设备确认后的结构；未确认返回 null。 */
	async write(info: VitalBiometric): Promise<VitalBiometric | null> {
		//#ifndef H5
		const ok = await this.device.scheduler.runManualGattTask(
			"biometric:write",
			async (): Promise<boolean> => {
				const confirmed = await this.writeOnce(info);
				return confirmed != null;
			}
		);
		if (ok == false) return null;
		return this.device.event.biometricInfo.value;
		//#endif
		return null;
	}

	/** 只改佩戴位置：读回整包 → 改 ppgPosition → 整包写回。 */
	async setWearLocation(location: WearLocation): Promise<boolean> {
		if (isValidWearLocation(location) == false) return false;
		//#ifndef H5
		return this.device.scheduler.runManualGattTask(
			"wear-location:set",
			async (): Promise<boolean> => {
				// 0x35 整包覆盖，必须拿到完整结构；同一次连接内复用最近一次响应即可。
				const base = await this.ensureOnce();
				// 拿不到完整结构就中止：用默认值拼包会把性别/体重/身高/年龄/BHR 写坏。
				if (base == null) return false;
				const req: VitalBiometric = {
					gender: base.gender,
					weight: base.weight,
					height: base.height,
					age: base.age,
					ppgPosition: location,
					bhr: base.bhr
				};
				const confirmed = await this.writeOnce(req);
				if (confirmed == null) return false;
				this.cache(location);
				// 只清掉本次写成功的那条暂存；期间用户又选了新值就留着，别把新选择顶掉。
				const pendingNow = this.pendingWearLocation;
				if (pendingNow != null && pendingNow == location) {
					this.pendingWearLocation = null;
				}
				return true;
			}
		);
		//#endif
		this.cache(location);
		return false;
	}

	/** 读设备佩戴位置，成功则回写本地镜像。 */
	async readWearLocation(): Promise<WearLocation | null> {
		//#ifndef H5
		await this.flushPending();
		// 补发失败时设备里还是旧值，读回来会覆盖用户刚选的位置，这里保持本地。
		if (this.pendingWearLocation != null) return this.currentWearLocation;
		const ok = await this.device.scheduler.runManualGattTask(
			"wear-location:read",
			async (): Promise<boolean> => {
				const info = await this.readOnce();
				if (info == null || isValidWearLocation(info.ppgPosition) == false) return false;
				this.cache(info.ppgPosition);
				return true;
			}
		);
		if (ok == false) return null;
		return this.currentWearLocation;
		//#endif
		return null;
	}

	/**
	 * 连接成功后补发配对页选的位置。
	 *
	 * 先清 pending 再发：失败时若用户还没重新选过，才恢复 pending 留待下次连接；
	 * 用户重新选过就直接用新值，避免旧值把新选择顶掉。
	 */
	async flushPending(): Promise<void> {
		//#ifndef H5
		const pending = this.pendingWearLocation;
		if (pending == null) return;
		this.pendingWearLocation = null;
		try {
			const ok = await this.setWearLocation(pending);
			if (ok == false && this.pendingWearLocation == null) {
				this.pendingWearLocation = pending;
			}
		} catch (e) {
			logger.warn("bluetooth", "[BOOM-BIO] 补发佩戴位置异常:", `${e}`);
			if (this.pendingWearLocation == null) {
				this.pendingWearLocation = pending;
			}
		}
		//#endif
	}

	/**
	 * 同一次连接内复用最近一次 0x35/0x36 响应。
	 *
	 * 只看「连接建立之后收到的」：重连时 `connectedAt` 会更新，上次连接的值自动失效。
	 * 设备绑定稳定、位置不常改，这样设置时通常只需要第一次读整包。
	 */
	private async ensureOnce(): Promise<VitalBiometric | null> {
		//#ifndef H5
		const info = this.device.event.biometricInfo.value;
		const receivedAt = this.device.event.biometricInfoReceivedAt.value;
		if (info != null && receivedAt > 0 && receivedAt >= this.connectedAt) {
			return info;
		}
		return this.readOnce();
		//#endif
		return null;
	}

	private async readOnce(): Promise<VitalBiometric | null> {
		//#ifndef H5
		const beforeSeq = this.device.event.biometricInfoSeq.value;
		const sentAt = Date.now();
		const sent = await this.device.protocol.readBiometric();
		if (sent == false) return null;
		return this.waitResponse(beforeSeq, sentAt, null);
		//#endif
		return null;
	}

	private async writeOnce(info: VitalBiometric): Promise<VitalBiometric | null> {
		//#ifndef H5
		const beforeSeq = this.device.event.biometricInfoSeq.value;
		const sentAt = Date.now();
		const sent = await this.device.protocol.setBiometric(info);
		if (sent == false) return null;
		return this.waitResponse(beforeSeq, sentAt, info);
		//#endif
		return null;
	}

	private async waitResponse(
		beforeSeq: number,
		sentAt: number,
		expected: VitalBiometric | null
	): Promise<VitalBiometric | null> {
		return waitBiometricResponse(this.device, beforeSeq, sentAt, expected, RESPONSE_TIMEOUT_MS);
	}
}
