/**
 * 设备扫描：绑定广播扫描、配对扫描、扫描健康检查、硬恢复。
 *
 * 从 connection 拆出；扫描状态只认 `device.state.scanPurpose`，本地只保留
 * 「启动中 / 恢复中 / 适配器重建中」这类瞬时互斥量。
 */

import { t } from "../../locale";
import { bluetoothUploader } from "../../bluetooth";
import { logger } from "../../service/logger";
import { sleepTimeout } from "../../utils";
import { TARGET_DEVICE_NAME_PREFIX } from "./types/device-constants";
import type { ScanPurpose } from "./state";
import type { Device, ShowDevicePickerOptions } from "./index";

//#ifndef H5
import {
	openAdapter,
	closeAdapter,
	startDiscovery,
	stopDiscovery,
	onDeviceFound,
	offDeviceFound,
	recreateKuxBluetooth
} from "../../bluetooth/kux";
import type { DeviceInfo } from "../../bluetooth/kux";
//#endif
//#ifdef H5
type DeviceInfo = any;
//#endif

export class DeviceScan {
	private device: Device;

	private static readonly PAIRING_SCAN_TIMEOUT_MS = 30000;
	private static readonly BOUND_BROADCAST_RESTART_DELAY_MS = 600;
	private static readonly ABSENCE_SCAN_REFRESH_MS = 10 * 60 * 1000;

	private _scanStarting: boolean = false;
	private _scanHardRecovering: boolean = false;
	private _adapterResetting: boolean = false;
	private _lastScanStartedAt: number = 0;
	private _pairingScanTimer: number = 0;
	private _pairingPickerVisible: boolean = false;

	constructor(device: Device) {
		this.device = device;
	}

	/** 适配器重建中：connection 的开关回调据此跳过自动扫描。 */
	isResettingAdapter(): boolean {
		return this._adapterResetting;
	}

	clearPairingPickerVisible(): void {
		this._pairingPickerVisible = false;
	}

	/** 扫描发现的设备入列表，按 RSSI 降序。列表本身仍挂在 Device 上供页面读。 */
	cacheFoundDevice(found: DeviceInfo, name: string): void {
		const nextDevices = this.device.devices.slice();
		let index = -1;
		for (let i = 0; i < nextDevices.length; i++) {
			if (nextDevices[i].deviceId == found.deviceId) {
				index = i;
				break;
			}
		}
		let shouldTouch = index < 0;
		if (index >= 0) {
			const old = nextDevices[index];
			if (old.name != name) shouldTouch = true;
			if ((old.localName ?? "") != (found.localName ?? name)) shouldTouch = true;
			if ((old.RSSI ?? 0) != (found.RSSI ?? 0)) shouldTouch = true;
		}
		const item = {
			name,
			localName: found.localName ?? name,
			deviceId: found.deviceId,
			RSSI: found.RSSI ?? 0,
			advertisData: found.advertisData ?? [],
			advertisServiceUUIDs: found.advertisServiceUUIDs ?? [],
			serviceData: found.serviceData,
			connectable: true
		} as DeviceInfo;
		if (index >= 0) {
			nextDevices.splice(index, 1, item);
		} else {
			nextDevices.push(item);
		}
		this.device.devices = this.sortDevicesByRssiDesc(nextDevices);
		if (shouldTouch == true) {
			this.device.touchState();
		}
	}

	findCachedDevice(deviceId: string): DeviceInfo | null {
		for (let i = 0; i < this.device.devices.length; i++) {
			const item = this.device.devices[i];
			if (item.deviceId == deviceId) return item;
		}
		return null;
	}

	private sortDevicesByRssiDesc(list: DeviceInfo[]): DeviceInfo[] {
		const sorted: DeviceInfo[] = [];
		for (let i = 0; i < list.length; i++) {
			const item = list[i];
			const itemRssi = item.RSSI ?? -100;
			let inserted = false;
			for (let j = 0; j < sorted.length; j++) {
				const current = sorted[j];
				const currentRssi = current.RSSI ?? -100;
				if (itemRssi > currentRssi) {
					sorted.splice(j, 0, item);
					inserted = true;
					break;
				}
			}
			if (inserted == false) {
				sorted.push(item);
			}
		}
		return sorted;
	}

	async startBoundBroadcastScan(): Promise<boolean> {
		if (this.device.isDeletingDevice == true) {
			logger.info("bluetooth", "[SCAN] 删除设备中，跳过绑定广播扫描");
			return false;
		}
		if (this.device.state.scanPurpose.value == "boundBroadcast") {
			logger.info("bluetooth", "[SCAN] 绑定广播扫描已在进行,跳过重复启动");
			return true;
		}
		await this.stopBluetoothSearch();
		if (this.device.boundDeviceId == "") return false;
		if (this.device.state.available.value == false) {
			try {
				await openAdapter();
				this.device.state.setAvailable(true);
				this.device.touchState();
			} catch (e) {
				logger.warn("bluetooth", "[SCAN] 启动绑定广播扫描前打开蓝牙适配器失败:", e);
				return false;
			}
		}
		this.device.state.set("SEARCHING", "scan");
		this.device.state.clearError();
		const deviceName = this.device.getDisplayDeviceName();
		bluetoothUploader.setDeviceInfo(deviceName, this.device.boundDeviceId);
		const ok = await this.startScan("boundBroadcast");
		if (ok == true) {
			this.device.touchState();
		}
		return ok;
	}

	startBoundBroadcastScanSafely(reason: string): void {
		this.startBoundBroadcastScan().catch((e) => {
			logger.warn("bluetooth", `[SCAN] 启动绑定广播扫描异常: ${reason}`, e);
		});
	}

	/** 体检绑定广播扫描；必要时复用 start/restart，不直接操作底层扫描。 */
	async maintainBoundBroadcastScan(reason: string): Promise<boolean> {
		const boundId = this.device.boundDeviceId;
		if (boundId == "") return false;
		const gattBusy = this.device.isGattTaskBusy();
		const scanning = this.device.state.scanPurpose.value == "boundBroadcast";
		const discovering = this.device.state.discovering.value;
		logger.info(
			"bluetooth",
			`[SCAN] 检查绑定广播扫描: reason=${reason}, bound=${boundId}, scanning=${scanning}, purpose=${this.device.state.scanPurpose.value}, current=${this.device.currentDeviceId}, gattBusy=${gattBusy}, discovering=${discovering}`
		);
		if (this.device.currentDeviceId != "") return false;
		if (this.device.isDeletingDevice == true) return false;
		if (gattBusy == true) return false;
		// 没在扫就启动，与离场无关：设备不在时更要有扫描在等它回来。
		if (scanning == false) return await this.startBoundBroadcastScan();
		// startDiscovery 在途时 discovering 还没翻 true，此刻不能判定扫描坏了。
		if (this._scanStarting == true) return true;
		// 离场时扫描该继续跑着等设备回来，不定时重启——那会清空发现表、让设备回来后的
		// 首次连接 10002。只留一道很慢的兜底：插件可能静默停止扫描且不翻转 discovering，
		// 那种情况只能靠定期重开来恢复。离场期间不发起连接，重开没有代价。
		if (this.device.presence.isAbsent() == true) {
			if (Date.now() - this._lastScanStartedAt < DeviceScan.ABSENCE_SCAN_REFRESH_MS) {
				return true;
			}
			logger.warn(
				"bluetooth",
				`[SCAN] 设备离场且扫描已运行超时，兜底重开一次: reason=${reason}, startedAt=${this._lastScanStartedAt}`
			);
			return await this.restartBoundBroadcastScan(reason, false);
		}
		// 判据只能是 discovering：按 deviceId 过滤的扫描收不到回调，既可能是扫描坏了、
		// 也可能是设备不在场，无法区分。拿「多久没回调」当判据会导致设备一离场就无限
		// 重启扫描、清空插件发现表，让设备回来后的首次连接 10002。
		if (discovering == true) return true;
		logger.warn(
			"bluetooth",
			`[SCAN] 系统报告未在扫描，重启扫描: reason=${reason}, scanning=${scanning}, discovering=${discovering}`
		);
		return await this.restartBoundBroadcastScan(reason, false);
	}

	async restartBoundBroadcastScan(reason: string, hardRecover: boolean): Promise<boolean> {
		logger.warn("bluetooth", `[SCAN] 重启绑定广播扫描: ${reason}, hardRecover=${hardRecover}`);
		await this.stopBluetoothSearch();
		if (hardRecover == true) {
			await this.resetAdapterBeforeBroadcastScan(reason);
		}
		await sleepTimeout(DeviceScan.BOUND_BROADCAST_RESTART_DELAY_MS);
		return await this.startBoundBroadcastScan();
	}

	/** 广播扫描连续异常时由 broadcast 模块决定是否升级到适配器重建。 */
	private async resetAdapterBeforeBroadcastScan(reason: string): Promise<void> {
		//#ifndef H5
		try {
			this._adapterResetting = true;
			logger.warn("bluetooth", `[SCAN] 重建蓝牙扫描栈: ${reason}`);
			await closeAdapter();
			recreateKuxBluetooth(reason);
			this.device.event.resetKuxListener();
			this.device.connection.onBluetoothAdapterStateChange(true);
			this.device.connection.onBLEConnectionStateChange(true);
			this.device.event.onCharacteristicValueChange(true);
			await sleepTimeout(500);
			await openAdapter();
			this.device.state.setAvailable(true);
			this.device.state.setDiscovering(false);
			this.device.touchState();
		} catch (e) {
			logger.warn("bluetooth", "[SCAN] 重建蓝牙扫描栈失败:", e);
		} finally {
			this._adapterResetting = false;
		}
		//#endif
	}

	/**
	 * 启动扫描
	 * - pairing: 首次配对，展示所有 BOOM 设备
	 * - boundBroadcast: 已绑定设备广播扫描，只解析绑定设备 0x50
	 */
	startPairingScan(): Promise<boolean> {
		this.device.state.set("SEARCHING", "scan");
		this.device.state.clearError();
		return this.startScan("pairing");
	}

	private async startScan(purpose: ScanPurpose): Promise<boolean> {
		if (purpose == "none") return false;
		logger.info("bluetooth", "[SCAN] 开始扫描", `purpose=${purpose}`);
		//#ifndef H5
		if (this.device.state.scanPurpose.value != "none") {
			if (this.device.state.scanPurpose.value == purpose) {
				logger.info("bluetooth", "[SCAN] 当前扫描已在进行,跳过");
				return true;
			}
			await this.stopBluetoothSearch();
		}
		this.device.state.setScanPurpose(purpose);
		this._scanStarting = true;
		this.device.broadcast.onScanStarted(purpose == "boundBroadcast");

		try {
			if (purpose != "boundBroadcast") {
				// 搜索前清空旧设备列表,避免残留
				this.device.devices = [];
				this._pairingPickerVisible = false;
			}

			offDeviceFound();
			onDeviceFound((devices) => {
				this.handleScannedDevices(devices);
			});

			const scanDeviceId = this.getScanFilterDeviceId(purpose);
			// 插件已重置 scanning 残留（P3），失败直接硬恢复，不再做 500ms 重试。
			let ok = await startDiscovery(scanDeviceId);
			if (ok == false) {
				ok = await this.hardRecoverAndStartScan(purpose, "startDiscovery failed");
			}
			if (ok == false) {
				this.device.state.set("UNPAIRED", "connection");
				this.device.state.setError(t("搜索设备失败,请检查蓝牙和位置权限"));
				this.markScanIdle();
				offDeviceFound();
				logger.error("bluetooth", "[SCAN] 扫描启动失败", `purpose=${purpose}`);
				return false;
			}
			logger.info("bluetooth", "[SCAN] 扫描已启动", `purpose=${purpose}`);
			// 主动置真：个别机型不回调适配器状态，若只依赖回调，`discovering` 会一直是
			// false，心跳每分钟都判定「系统没在扫」并重启一次。
			this.device.state.setDiscovering(true);
			this._lastScanStartedAt = Date.now();
			if (purpose != "boundBroadcast") {
				this._schedulePairingScanTimeout();
			}

			return true;
		} catch (e) {
			this.markScanIdle();
			offDeviceFound();
			logger.error("bluetooth", "[SCAN] 扫描异常", `${e}`);
			throw e;
		} finally {
			this._scanStarting = false;
		}
		//#endif
		return false;
	}

	private async hardRecoverAndStartScan(purpose: ScanPurpose, reason: string): Promise<boolean> {
		//#ifndef H5
		if (this._scanHardRecovering == true) return false;
		this._scanHardRecovering = true;
		try {
			logger.warn("bluetooth", `[SCAN] 扫描启动失败，执行硬恢复: ${reason}`);
			this._clearPairingScanTimeout();
			await stopDiscovery();
			offDeviceFound();
			this.device.state.setScanPurpose("none");
			this.device.broadcast.markScanStopped();
			await this.resetAdapterBeforeBroadcastScan(reason);
			await sleepTimeout(DeviceScan.BOUND_BROADCAST_RESTART_DELAY_MS);

			this.device.state.setScanPurpose(purpose);
			this.device.broadcast.onScanStarted(purpose == "boundBroadcast");
			offDeviceFound();
			onDeviceFound((devices) => {
				this.handleScannedDevices(devices);
			});
			const ok = await startDiscovery(this.getScanFilterDeviceId(purpose));
			if (ok == true) {
				logger.info("bluetooth", `[SCAN] 硬恢复后扫描已启动,purpose=${purpose}`);
				this.device.state.setDiscovering(true);
				this._lastScanStartedAt = Date.now();
				return true;
			}
			this.markScanIdle();
			offDeviceFound();
			return false;
		} finally {
			this._scanHardRecovering = false;
		}
		//#endif
		return false;
	}

	private getScanFilterDeviceId(purpose: ScanPurpose): string {
		if (purpose != "boundBroadcast") return "";
		return this.device.boundDeviceId;
	}

	private handleScannedDevices(devices: DeviceInfo[]): void {
		//#ifndef H5
		if (this.device.state.scanPurpose.value == "boundBroadcast") {
			this.device.broadcast.handleBoundDeviceList(devices);
			return;
		}

		// 累计所有匹配设备,不去重(去重在 _handleFoundDevice 内部用 deviceId 判断)
		devices.forEach((d) => {
			// Nordic 设备的广播包经常只设 localName,不设 GAP name
			// 优先用 name,fallback 到 localName
			const name = d.name ?? d.localName ?? "";
			if (name.startsWith(TARGET_DEVICE_NAME_PREFIX)) {
				this._handleFoundDevice(d, name);
			}
		});
		//#endif
	}

	/**
	 * 处理已发现的目标 BOOM 设备:入列表 + 按 RSSI 排序(信号最强在最前)。
	 * 配对扫描首次发现目标设备就弹列表，扫描继续跑到超时/用户选择/用户取消。
	 */
	private _handleFoundDevice(found: DeviceInfo, name: string): void {
		logger.info(
			"bluetooth",
			"[SCAN] 发现目标设备",
			`${name}/${found.deviceId}/RSSI=${found.RSSI}`
		);
		const beforeCount = this.device.devices.length;
		this.cacheFoundDevice(found, name);
		const count = this.device.devices.length;
		if (this._pairingPickerVisible == false) {
			logger.info("bluetooth", "[SCAN] 首次发现目标设备,立即弹窗并继续扫描");
			this._pairingPickerVisible = true;
			this.openPairingDevicePicker();
			return;
		}
		if (beforeCount != count) {
			logger.info("bluetooth", `[SCAN] 配对扫描继续累计设备: count=${count}`);
		}
	}

	private openPairingDevicePicker(): void {
		const pickerOptions: ShowDevicePickerOptions = {
			description: t("搜索仍在继续，连接或取消会停止搜索；超时后会显示最终列表"),
			onSelect: (deviceId: string, _device: DeviceInfo) => {
				logger.info("bluetooth", `[SCAN] 用户选择连接: ${deviceId}`);
				this.device.connection.connectToFoundDevice(deviceId);
			},
			onCancel: () => {
				logger.info("bluetooth", "[SCAN] 用户取消,停止配对扫描并降级为未配对");
				this.cancelPairingScan();
			}
		};
		this.device.showDevicePicker(pickerOptions);
	}

	/** 调度扫描超时定时器 */
	private _schedulePairingScanTimeout(): void {
		this._clearPairingScanTimeout();
		// @ts-ignore setTimeout 在 UTS 不同平台返回类型不一,这里用 number 容器
		this._pairingScanTimer = setTimeout(() => {
			this._handlePairingScanTimeout();
		}, DeviceScan.PAIRING_SCAN_TIMEOUT_MS);
	}

	/** 清理扫描超时定时器 */
	private _clearPairingScanTimeout(): void {
		if (this._pairingScanTimer != 0) {
			clearTimeout(this._pairingScanTimer);
			this._pairingScanTimer = 0;
		}
	}

	/**
	 * 扫描超时处理
	 * 已经弹出单设备列表时，超时只在发现多台设备后刷新，避免同一台设备重复刷新弹窗。
	 */
	private async _handlePairingScanTimeout(): Promise<void> {
		const mode = this.device.state.scanPurpose.value;
		const count = this.device.devices.length;
		logger.info("bluetooth", `[SCAN] 配对扫描结束,mode=${mode},共发现 ${count} 个目标设备`);
		await this.stopBluetoothSearch();

		if (count == 0) {
			this.device.state.set("UNPAIRED", "connection");
			this.device.state.setError(t("未找到设备,请确认设备已开机且在范围内"));
			return;
		}

		this.device.state.set("PAIRING", "pairing");
		this.device.touchState();
		const shouldRefreshPicker = this._pairingPickerVisible == false || count > 1;
		if (shouldRefreshPicker == false) {
			logger.info("bluetooth", `[SCAN] 扫描超时，设备列表无变化，保留当前弹窗: ${count}`);
			return;
		}
		if (this._pairingPickerVisible == false) {
			logger.info("bluetooth", `[SCAN] 扫描超时发现 ${count} 个设备,补弹窗让用户选择`);
			this._pairingPickerVisible = true;
		} else {
			logger.info("bluetooth", `[SCAN] 扫描超时，设备列表有变化，刷新最终设备列表: ${count}`);
		}
		this.openPairingDevicePicker();
	}

	/** 停止扫描 + 清理定时器 */
	async stopBluetoothSearch(): Promise<void> {
		//#ifndef H5
		this._clearPairingScanTimeout();
		await stopDiscovery();
		offDeviceFound();
		this.markScanIdle();
		//#endif
	}

	/** 底层扫描生命周期只在 scan 收口，页面和 broadcast 不直接改扫描状态。 */
	markScanIdle(): void {
		this.device.state.setScanPurpose("none");
		this.device.state.setDiscovering(false);
		this.device.broadcast.markScanStopped();
	}

	private cancelPairingScan(): void {
		this.stopBluetoothSearch().catch((e) => {
			logger.warn("bluetooth", "[SCAN] 用户取消时停止扫描失败:", e);
		});
		this._pairingPickerVisible = false;
		this.device.devices = [];
		this.device.state.set("UNPAIRED", "connection");
		this.device.state.setError(t("已取消,请重新配对"));
		this.device.touchState();
	}
}
