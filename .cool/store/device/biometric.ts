/** 生物识别：读写 0x35/0x36，持久化佩戴位置。 */
import { ref } from "vue";
import { sleepTimeout, storage } from "../../utils";
import { t } from "../../locale";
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

/* ===== 生物识别：默认值 / 范围校验（状态说明.txt 2.1.1） ===== */

/** 协议默认值：体重/身高是 ×100 的原始值 */
export function createDefaultBiometric(): VitalBiometric {
	return {
		gender: 0,
		weight: 7000,
		height: 18000,
		age: 20,
		ppgPosition: DEFAULT_WEAR_LOCATION,
		bhr: 60
	};
}

export type BiometricValidation = {
	ok: boolean;
	message: string;
};

/** 整包写入前校验；message 直接给用户看 */
export function validateBiometric(info: VitalBiometric): BiometricValidation {
	if (info.gender != 0 && info.gender != 1) {
		return { ok: false, message: t("性别无效") };
	}
	if (Number.isNaN(info.weight) || info.weight < 1000 || info.weight > 65000) {
		return { ok: false, message: t("体重需 1000~65000") };
	}
	if (Number.isNaN(info.height) || info.height < 10000 || info.height > 28000) {
		return { ok: false, message: t("身高需 10000~28000") };
	}
	if (Number.isNaN(info.age) || info.age < 10 || info.age > 99) {
		return { ok: false, message: t("年龄需 10~99") };
	}
	if (Number.isNaN(info.bhr) || info.bhr < 28 || info.bhr > 240) {
		return { ok: false, message: t("BHR 需 28~240") };
	}
	if (isValidWearLocation(info.ppgPosition) == false) {
		return { ok: false, message: t("佩戴位置无效") };
	}
	return { ok: true, message: "" };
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
 * 是否为「未初始化 / 坏包」的生物识别结构。
 *
 * 设备重启后会先回一份未初始化的空结构；协议 2.1.1 里体重下限 1000、身高下限 10000，
 * 所以 0 只可能是空包，不可能是合法值。NaN 同理来自坏包。
 * 用它统一两处判定：读回包是否采纳、佩戴位置写回是否允许拼包。
 */
export function isUninitializedBiometric(info: VitalBiometric): boolean {
	if (Number.isNaN(info.weight) || Number.isNaN(info.height)) return true;
	return info.weight == 0 || info.height == 0;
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
		const current = device.biometric.info.value;
		if (current != null) {
			if (expected != null && sameBiometric(current, expected)) return current;
			if (
				expected == null &&
				(device.biometric.infoSeq.value > beforeSeq ||
					device.biometric.infoReceivedAt.value >= sentAt)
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

	/** 最近一次 0x35/0x36 响应的完整结构；唯一数据源 */
	info = ref<VitalBiometric | null>(null);
	/** 响应序号（即使内容相同也递增） */
	infoSeq = ref<number>(0);
	/** 最近一次响应到达时间 */
	infoReceivedAt = ref<number>(0);

	/** 设备佩戴位置的本地镜像；未连接 / 读失败时用于展示 */
	currentWearLocation: WearLocation = DEFAULT_WEAR_LOCATION;
	/** 配对页在设备未连接时选的位置，连上后补发；只放内存 */
	pendingWearLocation: WearLocation | null = null;
	/** 本次连接建立时间（ms）；早于它的响应是上次连接留下的旧值 */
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
		this.info.value = null;
		this.infoSeq.value = 0;
		this.infoReceivedAt.value = 0;
		this.currentWearLocation = DEFAULT_WEAR_LOCATION;
		this.pendingWearLocation = null;
		storage.remove(KEY_WEAR_LOCATION);
	}

	/**
	 * 唯一写入口：任何来源的 0x35/0x36 响应都落到这里。
	 *
	 * 测试页、生产读写、设备主动回包走的是同一条 notify，这里不接的话，
	 * 「读到了设备值但 App 显示没变」就会发生。
	 */
	applyInfo(info: VitalBiometric | null): void {
		if (info == null) return;
		// 设备重启后会先回一份未初始化的空结构。采纳它会把界面刷成「0 岁 · 0cm · 0kg」；
		// 丢弃，等设备就绪后的正常回包（info 仍为空时心跳下一轮会再读一次）。
		if (isUninitializedBiometric(info)) {
			logger.warn("bluetooth", "[BOOM-BIO] 丢弃未初始化的生物识别回包:", info);
			return;
		}
		this.info.value = info;
		this.infoSeq.value = this.infoSeq.value + 1;
		this.infoReceivedAt.value = Date.now();
		if (isValidWearLocation(info.ppgPosition)) {
			this.currentWearLocation = info.ppgPosition;
			storage.set(KEY_WEAR_LOCATION, info.ppgPosition, 0);
		}
		this.device.touchState();
	}

	/** 连接建立：上次连接留下的 0x35/0x36 缓存不能再用 */
	markConnected(): void {
		this.connectedAt = Date.now();
	}

	/** 写本地镜像（H5 / 配对暂存用；设备响应统一走 applyInfo） */
	cache(location: WearLocation): void {
		const normalized = normalizeWearLocation(location);
		this.currentWearLocation = normalized;
		if (this.info.value != null) {
			this.info.value = {
				gender: this.info.value.gender,
				weight: this.info.value.weight,
				height: this.info.value.height,
				age: this.info.value.age,
				ppgPosition: normalized,
				bhr: this.info.value.bhr
			};
		}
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
		return this.info.value;
		//#endif
		return null;
	}

	/** 0x35 整包写。设备收到后会挂起数秒，发送成功即返回请求结构。 */
	async write(info: VitalBiometric): Promise<VitalBiometric | null> {
		//#ifndef H5
		const ok = await this.device.scheduler.runManualGattTask(
			"biometric:write",
			async (): Promise<boolean> => {
				const written = await this.writeOnce(info);
				return written != null;
			}
		);
		if (ok == false) return null;
		return info;
		//#endif
		return null;
	}

	/** 只改佩戴位置：先乐观更新 UI，再读回整包 → 改 ppgPosition → 整包写回；失败回滚。 */
	async setWearLocation(location: WearLocation): Promise<boolean> {
		if (isValidWearLocation(location) == false) return false;
		//#ifndef H5
		const previous = this.currentWearLocation;
		// 先让 UI 立即变化；设备确认失败再回滚到设置前的值
		this.cache(location);
		const ok = await this.device.scheduler.runManualGattTask(
			"wear-location:set",
			async (): Promise<boolean> => {
				// 0x35 整包覆盖，必须拿到完整结构；同一次连接内复用最近一次响应即可。
				let base = await this.ensureOnce();
				// 拿不到完整结构就中止：用默认值拼包会把性别/体重/身高/年龄/BHR 写坏。
				if (base == null) return false;
				// 缓存里可能是重启前的空包；先强制重读一次再判断。
				if (isUninitializedBiometric(base)) {
					base = await this.readOnce();
					if (base == null) return false;
				}
				// 重读仍是空包说明设备确实没值。基于它写回会把 0 固化，拒绝这次改位置。
				if (isUninitializedBiometric(base)) {
					logger.warn(
						"bluetooth",
						"[BOOM] 设备生物识别为空，拒绝写佩戴位置，避免把 0 固化"
					);
					return false;
				}
				const req: VitalBiometric = {
					gender: base.gender,
					weight: base.weight,
					height: base.height,
					age: base.age,
					ppgPosition: location,
					bhr: base.bhr
				};
				const sent = await this.device.protocol.setBiometric(req);
				if (sent == false) return false;
				// 设备收到 0x35 后会整段阻塞数秒：实测期间 0x36 不回、write 回调也延迟 5s。
				// 等回包/读回只会把「已写入」误判成失败，GATT 发送成功即视为成功；
				// 但挂起期间设备还在落盘，立刻断开会让本次写入丢失，等 2.5s 再结束任务。
				await sleepTimeout(2500);
				// 只清掉本次写成功的那条暂存；期间用户又选了新值就留着，别把新选择顶掉。
				const pendingNow = this.pendingWearLocation;
				if (pendingNow != null && pendingNow == location) {
					this.pendingWearLocation = null;
				}
				return true;
			}
		);
		if (ok == false) {
			// 设备没确认：回滚到设置前的值，别留「界面已改、设备没改」
			this.cache(previous);
		}
		return ok;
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
				// 响应已由 event-handler → applyInfo 落库，这里只判断是否读到合法值
				return info != null && isValidWearLocation(info.ppgPosition);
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
		const info = this.info.value;
		const receivedAt = this.infoReceivedAt.value;
		if (info != null && receivedAt > 0 && receivedAt >= this.connectedAt) {
			return info;
		}
		return this.readOnce();
		//#endif
		return null;
	}

	private async readOnce(): Promise<VitalBiometric | null> {
		//#ifndef H5
		const beforeSeq = this.infoSeq.value;
		const sentAt = Date.now();
		const sent = await this.device.protocol.readBiometric();
		if (sent == false) return null;
		return this.waitResponse(beforeSeq, sentAt, null);
		//#endif
		return null;
	}

	private async writeOnce(info: VitalBiometric): Promise<VitalBiometric | null> {
		//#ifndef H5
		// 设备收到 0x35 后会挂起数秒（0x36 不回、write 回调延迟），不等回包
		const sent = await this.device.protocol.setBiometric(info);
		if (sent == false) return null;
		// 挂起期间设备还在落盘，立刻断开会让本次写入丢失；等 2.5s 再结束任务。
		await sleepTimeout(2500);
		return info;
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
