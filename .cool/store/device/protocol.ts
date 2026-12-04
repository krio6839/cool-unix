/**
 * BOOM 设备 TLVC 协议层
 *
 * 职责：
 * 1. 发现 BOOM GATT Service（75c276c3-8f97-20bc-a143-b354244886d4）下的 write / notify 特征
 * 2. 启用 notify
 * 3. 高层命令发送封装（设备信息、历史读取、控制命令、连接态 0x50 快照）
 */

import {
	hexStringToArrayBuffer,
	BOOM_GATT_SERVICE_UUID,
	EVENT_QUERY_TYPE_ALL,
	EVENT_QUERY_TYPE_BY_TIME,
	VITAL_DIRECTION_NEWER,
	VITAL_DIRECTION_OLDER,
	encodeTlvc,
	wrapDataIdentifier,
	BOOM_CMD,
	serializeDeviceNumber,
	serializeTimestamp,
	serializeBiometric,
	serializeVibration,
	encodeU8,
	serializeVitalDataQuery,
	serializeVitalContinueQuery,
	serializeEventDataQuery,
	serializeEventContinueQuery,
	PPG_POSITION_OPTIONS
} from "../../bluetooth";
import type {
	VibrationSpec,
	VitalBiometric,
	VitalDataQueryRequest,
	EventDataQuery
} from "../../bluetooth";

//#ifndef H5
import {
	getServices,
	getCharacteristics,
	writeCharacteristic,
	notifyCharacteristic
} from "../../bluetooth/kux";
import type {
	GetBLEDeviceServicesSuccessService,
	BLEDeviceCharacteristic
} from "../../bluetooth/kux";
//#endif

import type { Device } from "./index";
import { logger } from "../../service/logger";

export class DeviceProtocol {
	/** 设备引用（用于回写状态） */
	private device: Device;

	/** 当前设备的 services 列表（动态发现） */
	services: Array<GetBLEDeviceServicesSuccessService> = [];
	/** uuid → characteristics 映射（动态发现） */
	characteristics: Map<string, Array<BLEDeviceCharacteristic>> = new Map();

	/** BOOM 设备的 write 特征 UUID（动态发现） */
	writeCharUuid: string = "";
	/** BOOM 设备的 notify 特征 UUID（动态发现） */
	notifyCharUuid: string = "";

	constructor(device: Device) {
		this.device = device;
	}

	/**
	 * 获取设备所有 services + characteristics，并从中动态发现 BOOM GATT 服务的 write / notify 特征 UUID
	 */
	async getDeviceServicesAndCharacteristics(deviceId: string): Promise<void> {
		//#ifndef H5
		this.services = [];
		this.characteristics.clear();
		this.writeCharUuid = "";
		this.notifyCharUuid = "";
		this.device.touchState();

		// 连接回调早于服务发现完成，首次几乎必失败；先多等一会，减少一次无谓往返
		await new Promise<void>((resolve, reject) => {
			setTimeout(() => {
				resolve();
			}, 800);
		});

		let services: GetBLEDeviceServicesSuccessService[] = [];
		let retryCount = 0;
		const maxRetries = 5;
		// 服务发现时间因设备而异：间隔递增，既不空等 1s，也不过早放弃
		const retryDelays = [400, 600, 800, 1000];

		// 重试机制获取 services
		while (retryCount < maxRetries) {
			try {
				services = await getServices(deviceId);
				if (services && services.length > 0) {
					break;
				}
				logger.warn(
					"bluetooth",
					"[BOOM-PROTO] 获取 services 为空",
					`retry=${retryCount + 1}`
				);
			} catch (error) {
				logger.warn(
					"bluetooth",
					"[BOOM-PROTO] 获取 services 失败",
					`retry=${retryCount + 1}, error=${error}`
				);
			}

			retryCount++;
			if (retryCount < maxRetries) {
				const delay = retryDelays[retryCount - 1] ?? 1000;
				await new Promise<void>((resolve, reject) => {
					setTimeout(() => {
						resolve();
					}, delay);
				});
			}
		}

		if (!services || services.length == 0) {
			logger.error("bluetooth", "[BOOM-PROTO] 获取 services 最终失败", deviceId);
			throw new Error(`无法获取设备 ${deviceId} 的 services，已重试 ${maxRetries} 次`);
		}

		this.services = services;
		const results = await Promise.all(
			services.map((s: GetBLEDeviceServicesSuccessService) =>
				getCharacteristics(deviceId, s.uuid)
			)
		);
		services.forEach((s, i) => {
			const chars = results[i] ?? [];
			this.characteristics.set(s.uuid, chars);
		});

		// 发现 BOOM GATT 服务的 write / notify 特征
		for (let i = 0; i < this.services.length; i++) {
			const s = this.services[i];
			if (s == null) continue;
			if (s.uuid.toLowerCase() != BOOM_GATT_SERVICE_UUID.toLowerCase()) continue;
			const chars = this.characteristics.get(s.uuid);
			if (chars == null) continue;
			for (let j = 0; j < chars.length; j++) {
				const c = chars[j];
				if (c == null) continue;
				const p = c.properties;
				if (p == null) continue;
				if (p.write == true && this.writeCharUuid == "") this.writeCharUuid = c.uuid;
				if ((p.notify == true || p.indicate == true) && this.notifyCharUuid == "")
					this.notifyCharUuid = c.uuid;
			}
		}
		this.device.touchState();
		//#endif
	}

	/** 启用 BOOM GATT notify */
	async enableNotify(): Promise<boolean> {
		//#ifndef H5
		if (this.notifyCharUuid == "") return false;
		return notifyCharacteristic(
			this.device.currentDeviceId,
			BOOM_GATT_SERVICE_UUID,
			this.notifyCharUuid,
			true,
			"notification"
		);
		//#endif
		return false;
	}

	/**
	 * 内部：发一个 TLVC 命令（自动包成单帧 DataIdentifier）
	 * 通过 GATT write 写给设备
	 */
	private async sendTlvc(t: number, vHex: string): Promise<boolean> {
		//#ifndef H5
		if (this.writeCharUuid == "") return false;
		const frame = wrapDataIdentifier(encodeTlvc(t, vHex));
		logger.info("bluetooth", `[BOOM-PROTO] sendTlvc t=0x${t.toString(16)}, frame=${frame}`);
		return writeCharacteristic(
			this.device.currentDeviceId,
			BOOM_GATT_SERVICE_UUID,
			this.writeCharUuid,
			hexStringToArrayBuffer(frame),
			"write"
		);
		//#endif
		return false;
	}

	/**
	 * 直接发送一条完整 GATT 帧 hex（DataIdentifier + TLVC + CRC）
	 * 仅用于"快速发送示例"按钮，绕过高层命令封装
	 * @param hex 完整帧 hex（奇数长度 / 长度异常由调用方保证）
	 */
	async sendRawFrame(hex: string): Promise<boolean> {
		//#ifndef H5
		if (this.writeCharUuid == "") return false;
		logger.info("bluetooth", `[BOOM-PROTO] sendRawFrame frame=${hex}`);
		return writeCharacteristic(
			this.device.currentDeviceId,
			BOOM_GATT_SERVICE_UUID,
			this.writeCharUuid,
			hexStringToArrayBuffer(hex),
			"write"
		);
		//#endif
		return false;
	}

	/* ===== 0x30 ~ 0x40 高层命令 ===== */

	/** 0x30 读固件版本（响应 V=3B） */
	readFirmwareVersion(): Promise<boolean> {
		return this.sendTlvc(BOOM_CMD.READ_FIRMWARE_VERSION, "");
	}

	/** 0x31 写设备编号（请求 V=ASCII） */
	setDeviceNumber(s: string): Promise<boolean> {
		return this.sendTlvc(BOOM_CMD.SET_DEVICE_NUMBER, serializeDeviceNumber(s));
	}

	/** 0x32 读设备编号（响应 V=ASCII） */
	readDeviceNumber(): Promise<boolean> {
		return this.sendTlvc(BOOM_CMD.READ_DEVICE_NUMBER, "");
	}

	/** 0x33 写 UTC 时戳（请求 V=4B U32 LE） */
	setTimestamp(sec: number): Promise<boolean> {
		return this.sendTlvc(BOOM_CMD.SET_BOOM_TIMESTAMP, serializeTimestamp(sec));
	}

	/** 0x34 读 UTC 时戳（响应 V=4B U32 LE） */
	readTimestamp(): Promise<boolean> {
		return this.sendTlvc(BOOM_CMD.READ_BOOM_TIMESTAMP, "");
	}

	/** 0x35 写生物识别（请求 V=8B） */
	setBiometric(b: VitalBiometric): Promise<boolean> {
		let validPpgPosition = false;
		for (let i = 0; i < PPG_POSITION_OPTIONS.length; i++) {
			const item = PPG_POSITION_OPTIONS[i];
			if (item != null && item.value == b.ppgPosition) {
				validPpgPosition = true;
				break;
			}
		}
		if (validPpgPosition == false) {
			logger.warn(
				"bluetooth",
				`[BOOM-PROTO] 0x35 ppgPosition=${b.ppgPosition} 非法（应为0~6）`
			);
			return Promise.resolve(false);
		}
		return this.sendTlvc(BOOM_CMD.SET_BIOMETRIC, serializeBiometric(b));
	}

	/** 0x36 读生物识别（响应 V=8B） */
	readBiometric(): Promise<boolean> {
		return this.sendTlvc(BOOM_CMD.READ_BIOMETRIC, "");
	}

	/** 0x40 震动马达控制（onOffMs 长度=count*2-1；count 上限 10） */
	controlVibration(spec: VibrationSpec): Promise<boolean> {
		if (spec.count < 1 || spec.count > 10) {
			logger.warn("bluetooth", `[BOOM-PROTO] 0x40 count=${spec.count} 非法（应为1~10）`);
			return Promise.resolve(false);
		}
		if (spec.onOffMs.length != spec.count * 2 - 1) {
			logger.warn("bluetooth", "[BOOM-PROTO] 0x40 onOffMs 长度应为 count*2-1");
			return Promise.resolve(false);
		}
		return this.sendTlvc(BOOM_CMD.CONTROL_VIBRATION, serializeVibration(spec));
	}

	/** 0x41 控制设备：0=重启，1=解绑并清除设备数据 */
	controlDevice(code: number): Promise<boolean> {
		return this.sendTlvc(BOOM_CMD.CONTROL_DEVICE, encodeU8(code));
	}

	/** 0x50 读广播数据：连接态读取 custom_adv_data_t 快照 */
	readBroadcastData(): Promise<boolean> {
		return this.sendTlvc(BOOM_CMD.READ_BROADCAST_DATA, "");
	}

	/* ===== 0x3A/0x3B 历史生命体征（1.4.4.8/1.4.4.9） ===== */

	/**
	 * 0x3A 开始读生命体征数据
	 * @param req.startSec UTC 秒
	 * @param req.direction 实测 0=向更早时间读取，1=向更新方向；以设备实测为准
	 * @param req.minutes 2 或 5
	 */
	readVitalData(req: VitalDataQueryRequest): Promise<boolean> {
		if (req.direction != VITAL_DIRECTION_OLDER && req.direction != VITAL_DIRECTION_NEWER) {
			logger.warn(
				"bluetooth",
				`[BOOM-PROTO] 0x3A direction=${req.direction} 非法（应=0或1）`
			);
			return Promise.resolve(false);
		}
		if (req.minutes != 2 && req.minutes != 5) {
			logger.warn("bluetooth", `[BOOM-PROTO] 0x3A minutes=${req.minutes} 非法（应=2或5）`);
			return Promise.resolve(false);
		}
		return this.sendTlvc(BOOM_CMD.READ_VITAL_DATA_START, serializeVitalDataQuery(req));
	}

	/** 0x3B 继续读生命体征数据（minutes 只能是 2 或 5） */
	continueReadVitalData(minutes: number): Promise<boolean> {
		if (minutes != 2 && minutes != 5) {
			logger.warn("bluetooth", `[BOOM-PROTO] 0x3B minutes=${minutes} 非法（应=2或5）`);
			return Promise.resolve(false);
		}
		return this.sendTlvc(
			BOOM_CMD.READ_VITAL_DATA_CONTINUE,
			serializeVitalContinueQuery(minutes)
		);
	}

	/* ===== 0x3C/0x3D 事件日志（1.4.4.10/1.4.4.11） ===== */

	/** 0x3C 开始读事件数据 */
	readEventData(req: EventDataQuery): Promise<boolean> {
		if (req.type != EVENT_QUERY_TYPE_ALL && req.type != EVENT_QUERY_TYPE_BY_TIME) {
			logger.warn("bluetooth", `[BOOM-PROTO] 0x3C type=${req.type} 非法（应=0或1）`);
			return Promise.resolve(false);
		}
		return this.sendTlvc(BOOM_CMD.READ_EVENT_DATA_START, serializeEventDataQuery(req));
	}

	/** 0x3D 继续读事件数据（maxCount 最大条数） */
	continueReadEventData(maxCount: number): Promise<boolean> {
		if (maxCount < 0) {
			logger.warn("bluetooth", `[BOOM-PROTO] 0x3D maxCount=${maxCount} 不能为负`);
			return Promise.resolve(false);
		}
		return this.sendTlvc(
			BOOM_CMD.READ_EVENT_DATA_CONTINUE,
			serializeEventContinueQuery(maxCount)
		);
	}
}
