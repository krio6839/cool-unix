/** 设备档案：固件版本 / 设备编号，读一次后持久化。 */
import { ref } from "vue";
import { sleepTimeout, storage } from "../../utils";
import { logger } from "../../service/logger";
import { KEY_DEVICE_FIRMWARE, KEY_DEVICE_NUMBER } from "./types/device-constants";
import type { FirmwareVersion } from "../../bluetooth";
import type { Device } from "./index";

/**
 * 设备档案：固件版本、设备编号这类「静态设备信息」的唯一归属。
 *
 * 这些值不会随使用变化，读到就持久化，下次启动先用缓存；
 * 连接后由 device-tick 判断缺值再补读。
 */
export class DeviceProfile {
	private device: Device;

	firmwareVersion = ref<FirmwareVersion | null>(null);
	deviceNumber = ref<string>("");

	constructor(device: Device) {
		this.device = device;
	}

	loadSaved(): void {
		const savedFirmware = storage.get(KEY_DEVICE_FIRMWARE);
		if (savedFirmware != null) {
			const parts = `${savedFirmware}`.split(".");
			if (parts.length == 3) {
				this.firmwareVersion.value = {
					major: parseInt(parts[0], 10),
					minor: parseInt(parts[1], 10),
					revision: parseInt(parts[2], 10)
				};
			}
		}
		const savedNumber = storage.get(KEY_DEVICE_NUMBER);
		if (savedNumber != null) {
			this.deviceNumber.value = `${savedNumber}`;
		}
	}

	applyFirmware(version: FirmwareVersion): void {
		this.firmwareVersion.value = version;
		storage.set(
			KEY_DEVICE_FIRMWARE,
			`${version.major}.${version.minor}.${version.revision}`,
			0
		);
		this.device.touchState();
	}

	applyDeviceNumber(number: string): void {
		this.deviceNumber.value = number;
		storage.set(KEY_DEVICE_NUMBER, number, 0);
		this.device.touchState();
	}

	clear(): void {
		this.firmwareVersion.value = null;
		this.deviceNumber.value = "";
		storage.remove(KEY_DEVICE_FIRMWARE);
		storage.remove(KEY_DEVICE_NUMBER);
	}

	/** 本地缺值时读一次（0x30 固件版本 / 0x32 设备编号），由 device-tick 首次连接调用。 */
	readInfo(): void {
		//#ifndef H5
		const needFirmware = this.firmwareVersion.value == null;
		const needNumber = this.deviceNumber.value == "";
		if (needFirmware == false && needNumber == false) return;
		this.device.scheduler.runManualGattTask(
			"device-info:read",
			async (): Promise<boolean> => {
				if (needFirmware == true) {
					await this.device.protocol.readFirmwareVersion();
					await sleepTimeout(100);
				}
				if (needNumber == true) {
					await this.device.protocol.readDeviceNumber();
				}
				return true;
			}
		);
		logger.info("bluetooth", "[BOOM] 已入队设备信息读取");
		//#endif
	}
}
