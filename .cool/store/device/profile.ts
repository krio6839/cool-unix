/** 设备档案：固件版本 / 设备编号，只在内存里，缺值就向设备读。 */
import { ref } from "vue";
import { sleepTimeout } from "../../utils";
import { logger } from "../../service/logger";
import type { FirmwareVersion } from "../../bluetooth";
import type { Device } from "./index";

/**
 * 设备档案：固件版本、设备编号这类「静态设备信息」的唯一归属。
 *
 * 不落 storage：设备刷了固件版本就变了，缓存会把旧版本一直顶在界面上。
 * 和生物识别一样只放内存，启动/删设备后为空，连接后由 device-tick 判断缺值再读。
 */
export class DeviceProfile {
	private device: Device;

	firmwareVersion = ref<FirmwareVersion | null>(null);
	deviceNumber = ref<string>("");

	constructor(device: Device) {
		this.device = device;
	}

	applyFirmware(version: FirmwareVersion): void {
		this.firmwareVersion.value = version;
		this.device.touchState();
	}

	applyDeviceNumber(number: string): void {
		this.deviceNumber.value = number;
		this.device.touchState();
	}

	/** 删除设备：和生物识别一起清，下次绑定从设备重新读。 */
	clear(): void {
		this.firmwareVersion.value = null;
		this.deviceNumber.value = "";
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
