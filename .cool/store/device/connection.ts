/**
 * BOOM 设备连接管理
 *
 * 职责：
 * - 蓝牙适配器初始化、状态监听
 * - 设备扫描：设备名前缀匹配 "BOOM-"
 * - 绑定设备广播解析 → broadcast_data（每秒一行），本轮状态同步到 device.realtime
 * - GATT 临时直连 + 配对扫描（首次配对）
 * - 连接成功后的 GATT 流程（services 发现 → notify 启用）
 */

import { t } from "../../locale";
import { TARGET_DEVICE_NAME_PREFIX } from "./types/device-constants";
import type { ScanPurpose } from "./state";

export type ConnectModeReason = "scheduler" | "unbind";
import { BOOM_GATT_SERVICE_UUID, bluetoothUploader } from "../../bluetooth";

//#ifndef H5
import {
	openAdapter,
	closeAdapter,
	startDiscovery,
	stopDiscovery,
	onDeviceFound,
	offDeviceFound,
	recreateKuxBluetooth,
	hasBackgroundLocationPermission,
	connect,
	disconnect,
	onConnectionStateChange,
	onAdapterStateChange
} from "../../bluetooth/kux";
import type { DeviceInfo } from "../../bluetooth/kux";
//#endif

import type { Device, ShowDevicePickerOptions } from "./index";
import { sleepTimeout } from "@/.cool/utils";
import { logger } from "../../service/logger";

export class DeviceConnection {
	private device: Device;

	/* ===== 直连 / 扫描配置 ===== */
	/** 绑定设备临时 GATT 直连最多等 8 秒；更长会让队列任务和广播恢复显得卡顿。 */
	private static readonly DIRECT_CONNECT_TIMEOUT_MS = 8000;
	/** 首次配对由用户主动触发，给连接和 services 发现稍长一点时间，但不能无限卡住。 */
	private static readonly PAIRING_CONNECT_TIMEOUT_MS = 15000;
	/** 停止扫描/断开后给系统 BLE 栈一点释放时间，再重新启动绑定广播扫描或发起 GATT 连接。 */
	private static readonly BOUND_BROADCAST_RESTART_DELAY_MS = 600;
	/**
	 * 设备离场期间，扫描最多连续跑这么久就兜底重开一次。
	 *
	 * 插件可能在没有任何回调的情况下静默停止扫描，且 `discovering` 不翻转
	 * （`startDiscovery` 曾挂起 1 小时 47 分），单靠状态变量发现不了。离场时重启是
	 * 安全的：这期间不会发起连接，清空发现表没有代价，只保证设备回来时确实有扫描在跑。
	 */
	private static readonly ABSENCE_SCAN_REFRESH_MS = 10 * 60 * 1000;
	/** 首次配对扫描窗口：期间发现设备会先弹窗，扫描继续累计到 30 秒。 */
	private static readonly PAIRING_SCAN_TIMEOUT_MS = 30000;
	private _isInitializingBluetooth: boolean = false;
	private _initBluetoothPromise: Promise<void> | null = null;
	private _isInitializingConnectedDevice: boolean = false;
	private _initializeConnectedDevicePromise: Promise<boolean> | null = null;
	private _isSearching: boolean = false;
	private _adapterStateListening: boolean = false;
	private _connectionStateListening: boolean = false;
	private _adapterResetting: boolean = false;
	private _scanHardRecovering: boolean = false;
	/** `startDiscovery` 在途。这期间 `discovering` 还没翻成 true，不能据此判扫描坏了。 */
	private _scanStarting: boolean = false;
	/** 最近一次扫描成功启动的时刻，设备离场时的兜底重启按它计时。 */
	private _lastScanStartedAt: number = 0;
	private _pairingScanTimer: number = 0;
	private _broadcastScanRecoverTimer: number = 0;
	private _pairingPickerVisible: boolean = false;
	private _ignoreConnectionStateChange: boolean = false;
	private _isSwitchingToBroadcastMode: boolean = false;
	private _isRequestingBackgroundAccess: boolean = false;
	constructor(device: Device) {
		this.device = device;
	}

	/* ===== 蓝牙适配器初始化 ===== */

	/** 打开蓝牙适配器 */
	async initBluetooth(): Promise<void> {
		if (this._isInitializingBluetooth == true) {
			if (this._initBluetoothPromise != null) {
				return await this._initBluetoothPromise;
			}
			return;
		}
		this._isInitializingBluetooth = true;
		const promise = this.runInitBluetooth();
		this._initBluetoothPromise = promise;
		try {
			await promise;
		} finally {
			this._isInitializingBluetooth = false;
			this._initBluetoothPromise = null;
		}
	}

	private async runInitBluetooth(): Promise<void> {
		logger.info("bluetooth", "开始初始化蓝牙");
		this.device.clearError();
		//#ifndef H5
		await openAdapter();
		if (this.device.boundDeviceId != "" && this.device.currentDeviceId == "") {
			await this.startBoundBroadcastScan();
		}
		//#endif
	}

	initBluetoothSafely(): void {
		this.initBluetooth().catch((e) => {
			logger.error("bluetooth", "[BOOM] 初始化蓝牙失败:", e);
		});
	}

	/** 订阅蓝牙适配器开关变化 */
	onBluetoothAdapterStateChange(force: boolean = false): void {
		//#ifndef H5
		if (this._adapterStateListening == true && force == false) return;
		this._adapterStateListening = true;
		logger.info("bluetooth", "开始监听蓝牙适配器状态变化");
		onAdapterStateChange((res) => {
			this.handleAdapterStateChange(res.available, res.discovering);
		});
		//#endif
	}

	/**
	 * 适配器开关的统一处理。
	 *
	 * 原生回调只在 open/close 时触发，系统蓝牙开关收不到；
	 * 轮询发现变化后也走这里，保证两条路径行为一致。
	 */
	private handleAdapterStateChange(available: boolean, discovering: boolean): void {
		logger.info(
			"bluetooth",
			"蓝牙适配器状态变化",
			`available=${available}, discovering=${discovering}`
		);
		this.device.state.setDiscovering(discovering);
		if (this.device.state.available.value == available) return;
		this.device.state.setAvailable(available);
		this.device.touchState();
		if (available == false) {
			// 蓝牙关闭：插件那边 scanning 已经失效，App 层也要清，
			// 否则重开蓝牙后 startBoundBroadcastScan 会误判「已在进行」跳过启动。
			logger.warn("bluetooth", "蓝牙已关闭");
			this.markScanIdle();
			this.device.state.set("UNPAIRED", "connection");
			this.device.state.setError(t("蓝牙未开启"));
		} else {
			// 蓝牙开启：只自动恢复已绑定设备的广播扫描；未绑定时等待用户主动开始配对
			logger.info("bluetooth", "蓝牙已开启");
			if (this._adapterResetting == true) {
				logger.info("bluetooth", "[SCAN] 适配器重置中，跳过状态回调自动扫描");
				this.device.state.clearError();
				return;
			}
			if (this.device.boundDeviceId == "") {
				this.device.state.set("UNPAIRED", "connection");
				this.device.touchState();
			} else if (this.device.isDeletingDevice == true) {
				logger.info("bluetooth", "[DEVICE] 删除设备中，跳过蓝牙开启后的自动扫描");
			} else if (this.device.currentDeviceId == "") {
				this.startBoundBroadcastScanSafely("adapter available");
			}
			this.device.state.clearError();
		}
	}

	async switchToBroadcastMode(): Promise<boolean> {
		if (this._isSwitchingToBroadcastMode == true) {
			logger.info("bluetooth", "[BOOM] 正在切换广播模式，跳过重复请求");
			return true;
		}
		this._isSwitchingToBroadcastMode = true;
		try {
			await this.disconnectCurrentGatt(350);
			await sleepTimeout(120);
			return await this.startBoundBroadcastScan();
		} finally {
			this._ignoreConnectionStateChange = false;
			this._isSwitchingToBroadcastMode = false;
		}
	}

	async disconnectGattOnly(): Promise<void> {
		await this.disconnectCurrentGatt(350);
	}

	/** GATT 任务结束统一出口：先静默断开，再回到广播主流程。 */
	private async disconnectCurrentGatt(settleMs: number): Promise<void> {
		try {
			await this.stopBluetoothSearch();
			await this.disconnectCurrentDeviceSilently(settleMs);
			this._resetConnectionState();
		} finally {
			this._ignoreConnectionStateChange = false;
		}
	}

	/** 主动断开时忽略系统连接回调，避免回调里把广播恢复/重连流程抢跑。 */
	private async disconnectCurrentDeviceSilently(settleMs: number): Promise<void> {
		//#ifndef H5
		if (this.device.currentDeviceId == "") return;
		this._ignoreConnectionStateChange = true;
		await disconnect(this.device.currentDeviceId);
		if (settleMs > 0) {
			await sleepTimeout(settleMs);
		}
		//#endif
	}

	async startBoundBroadcastScan(): Promise<boolean> {
		if (this.device.isDeletingDevice == true) {
			logger.info("bluetooth", "[SCAN] 删除设备中，跳过绑定广播扫描");
			return false;
		}
		if (this._isSearching == true && this.device.state.scanPurpose.value == "boundBroadcast") {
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

	/** 体检绑定广播扫描；必要时复用 start/restart，不直接操作底层扫描。 */
	async maintainBoundBroadcastScan(reason: string): Promise<boolean> {
		const boundId = this.device.boundDeviceId;
		if (boundId == "") return false;
		const gattBusy = this.device.isGattTaskBusy();
		const scanning = this._isSearching == true && this.device.state.scanPurpose.value == "boundBroadcast";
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
			if (Date.now() - this._lastScanStartedAt < DeviceConnection.ABSENCE_SCAN_REFRESH_MS) {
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

	private startBoundBroadcastScanSafely(reason: string): void {
		this.startBoundBroadcastScan().catch((e) => {
			logger.error("bluetooth", `[SCAN] 恢复绑定广播扫描失败: ${reason}`, e);
		});
	}

	private recoverBoundBroadcastAfterDisconnectDeferred(reason: string): void {
		if (this._broadcastScanRecoverTimer != 0) return;
		// 断连回调可能和 Vue 当前 UI flush 同帧发生，延后状态重置/恢复扫描可降低框架队列并发风险。
		// @ts-ignore setTimeout 在 UTS 不同平台返回类型不一,这里用 number 容器
		this._broadcastScanRecoverTimer = setTimeout(() => {
			this._broadcastScanRecoverTimer = 0;
			this._resetConnectionState();
			this.startBoundBroadcastScanSafely(reason);
		}, 250);
	}

	async restartBoundBroadcastScan(reason: string, hardRecover: boolean): Promise<boolean> {
		logger.warn("bluetooth", `[SCAN] 重启绑定广播扫描: ${reason}, hardRecover=${hardRecover}`);
		await this.stopBluetoothSearch();
		if (hardRecover == true) {
			await this.resetAdapterBeforeBroadcastScan(reason);
		}
		await sleepTimeout(DeviceConnection.BOUND_BROADCAST_RESTART_DELAY_MS);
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
			this._adapterStateListening = false;
			this._connectionStateListening = false;
			this.device.event.resetKuxListener();
			this.onBluetoothAdapterStateChange(true);
			this.onBLEConnectionStateChange(true);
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

	/** 标记已连接：刷新状态 + 持久化绑定 */
	private async _markConnected(deviceId: string, deviceName: string): Promise<void> {
		await this.stopBluetoothSearch();
		const boundName = this.device.boundDeviceName;
		let displayName = deviceName == "" ? boundName : deviceName;
		if (displayName == "") {
			displayName = deviceId;
		}
		this.device.currentDeviceId = deviceId;
		this.device.currentDeviceName = displayName;
		this.device.state.set("CONNECTED", "connected");
		await this.device.saveBoundDevice(deviceId, displayName);
		bluetoothUploader.setDeviceInfo(displayName, deviceId);
		this.device.touchState();
	}

	private requestBackgroundBluetoothAccessAfterFirstBind(): void {
		if (this._isRequestingBackgroundAccess == true) return;
		if (hasBackgroundLocationPermission() == true) {
			logger.info("bluetooth", "[BLE] 后台定位权限已开启，跳过引导");
			return;
		}
		this._isRequestingBackgroundAccess = true;
		// 后台定位在 Android 10+ 往往会打断当前连接流程；设备绑定成功后再用业务弹窗引导。
		setTimeout(() => {
			this._isRequestingBackgroundAccess = false;
			if (hasBackgroundLocationPermission() == true) {
				logger.info("bluetooth", "[BLE] 后台定位权限已开启，跳过引导");
				return;
			}
			this.showBackgroundLocationSettingGuide();
		}, 150);
	}

	private showBackgroundLocationSettingGuide(): void {
		uni.showModal({
			title: t("设备已绑定"),
			content: t("如需后台自动重连和持续接收设备数据，请在权限设置中将定位改为始终允许。"),
			confirmText: t("去设置"),
			cancelText: t("稍后再说"),
			success: (res) => {
				if (res.confirm == true) {
					uni.openAppAuthorizeSetting({
						success: () => {
							logger.info("bluetooth", "[BLE] 已打开应用权限设置页");
						},
						fail: (e) => {
							logger.warn("bluetooth", "[BLE] 打开应用权限设置页失败:", e);
						}
					});
				}
			},
			fail: (e) => {
				logger.warn("bluetooth", "[BLE] 后台定位权限引导弹窗失败:", e);
			}
		});
	}

	/* ===== 设备扫描 ===== */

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
		if (this._isSearching == true) {
			if (this.device.state.scanPurpose.value == purpose) {
				logger.info("bluetooth", "[SCAN] 当前扫描已在进行,跳过");
				return true;
			}
			await this.stopBluetoothSearch();
		}
		this._isSearching = true;
		this.device.state.setScanPurpose(purpose);
		this._scanStarting = true;
		this.device.broadcast.setBoundBroadcastScanning(purpose == "boundBroadcast");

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
			// 内部 1 次自动 retry,规避 kux 库的 `if (this.scanning)` 并发守护
			let ok = await startDiscovery(scanDeviceId);
			if (ok == false) {
				logger.warn("bluetooth", "[SCAN] startDiscovery 返回 false,500ms 后重试一次");
				await sleepTimeout(500);
				ok = await startDiscovery(scanDeviceId);
			}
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
			this._isSearching = false;
			this.device.state.setScanPurpose("none");
			this.device.broadcast.markScanStopped();
			await this.resetAdapterBeforeBroadcastScan(reason);
			await sleepTimeout(DeviceConnection.BOUND_BROADCAST_RESTART_DELAY_MS);

			this._isSearching = true;
			this.device.state.setScanPurpose(purpose);
			this.device.broadcast.setBoundBroadcastScanning(purpose == "boundBroadcast");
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
		this.device.cacheFoundDevice(found, name);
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
				this.connectToFoundDevice(deviceId);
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
		}, DeviceConnection.PAIRING_SCAN_TIMEOUT_MS);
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

	/** 底层扫描生命周期只在 connection 收口，页面和 broadcast 不直接改扫描状态。 */
	private markScanIdle(): void {
		this._isSearching = false;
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

	/* ===== 连接 / 断开 ===== */

	/**
	 * 连接设备
	 * @param deviceId 蓝牙 deviceId
	 * @param deviceName 可选 UI 展示名
	 */
	async connectToDevice(deviceId: string, deviceName?: string): Promise<void> {
		const ok = await this.connectToDeviceWithTimeout(deviceId, deviceName ?? "", 100000);
		if (ok == false) {
			this.device.state.set("PAIRING", "pairing");
		}
	}

	private async connectToDeviceWithTimeout(
		deviceId: string,
		deviceName: string,
		timeoutMs: number
	): Promise<boolean> {
		this.device.state.set("SEARCHING", "scan");
		const shouldRequestBackgroundAccess = this.device.boundDeviceId == "";
		logger.info("bluetooth", "[BOOM] 开始连接设备", `${deviceId}, timeout=${timeoutMs}`);
		//#ifndef H5
		const ok = await connect(deviceId, timeoutMs);
		if (ok == false) {
			logger.error("bluetooth", "[BOOM] 连接设备失败", deviceId);
			return false;
		}
		logger.info("bluetooth", "连接设备成功", deviceId);
		//#endif
		await this._markConnected(deviceId, deviceName);
		const initialized = await this._initializeConnectedDevice(deviceId);
		if (initialized == false || this.isProtocolReady() == false) {
			logger.error("bluetooth", "[BOOM] 连接初始化未完成", deviceId);
			//#ifndef H5
			this._ignoreConnectionStateChange = true;
			await disconnect(deviceId);
			this._ignoreConnectionStateChange = false;
			//#endif
			this._resetConnectionState();
			return false;
		}
		if (shouldRequestBackgroundAccess == true) {
			this.requestBackgroundBluetoothAccessAfterFirstBind();
		}
		logger.info("bluetooth", "设备连接状态", this.device.state.phase.value);
		return true;
	}

	/** 从广播模式临时切到 GATT 连接模式：只直连绑定设备，失败后恢复广播 */
	async switchToConnectMode(reason: ConnectModeReason): Promise<boolean> {
		const boundId = this.device.boundDeviceId;
		logger.info("bluetooth", `[BOOM] 切换连接模式: reason=${reason}, bound=${boundId}`);
		if (boundId == "") return false;
		await this.stopBluetoothSearch();
		await sleepTimeout(DeviceConnection.BOUND_BROADCAST_RESTART_DELAY_MS);
		if (this.device.currentDeviceId != "") {
			logger.info(
				"bluetooth",
				`[BOOM] 已有连接，重新校验 GATT 通道: ${this.device.currentDeviceId}`
			);
			const initialized = await this._initializeConnectedDevice(this.device.currentDeviceId);
			if (initialized == true && this.isProtocolReady() == true) return true;
			logger.warn("bluetooth", "[BOOM] 现有连接 GATT 不可用，断开后重新连接");
			await this.disconnectStaleConnection();
		}

		this.device.state.set("SEARCHING", "scan");
		this.device.state.clearError();

		//#ifndef H5
		let connectId = boundId;
		let connectName = this.device.getDisplayDeviceName();
		const cached = this.device.findCachedDevice(boundId);
		if (cached != null) {
			connectId = cached.deviceId;
			connectName = cached.name ?? cached.localName ?? connectName;
		}
		logger.info("bluetooth", "[BOOM] 连接模式直连绑定设备:", connectId);
		const ok = await this.connectToDeviceWithTimeout(
			connectId,
			connectName,
			DeviceConnection.DIRECT_CONNECT_TIMEOUT_MS
		);
		if (ok == true) {
			return true;
		}
		logger.warn("bluetooth", "[BOOM] 连接模式直连失败，任务本轮结束并恢复广播");
		this._resetConnectionState();
		await this.startBoundBroadcastScan();
		return false;
		//#endif

		return false;
	}

	private async disconnectStaleConnection(): Promise<void> {
		try {
			await this.disconnectCurrentDeviceSilently(0);
		} catch (e) {
			logger.warn("bluetooth", "[BOOM] 断开失效 GATT 连接失败:", e);
		} finally {
			this._ignoreConnectionStateChange = false;
		}
		this._resetConnectionState();
	}

	private async _initializeConnectedDevice(deviceId: string): Promise<boolean> {
		if (this._isInitializingConnectedDevice == true) {
			if (this._initializeConnectedDevicePromise != null) {
				return await this._initializeConnectedDevicePromise;
			}
			return this.isProtocolReady();
		}
		this._isInitializingConnectedDevice = true;
		this.device.isDeviceInitialized = false;
		const promise = this.runConnectedDeviceInitialization(deviceId);
		this._initializeConnectedDevicePromise = promise;
		const result = await promise;
		return result;
	}

	private async runConnectedDeviceInitialization(deviceId: string): Promise<boolean> {
		try {
			await this.afterConnected(deviceId);
			const ready = this.isProtocolReady();
			this.device.isDeviceInitialized = ready;
			this.device.touchState();
			return ready;
		} catch (e) {
			logger.error("bluetooth", "[BOOM] 连接后初始化失败:", e);
			this.device.isDeviceInitialized = false;
			this.device.touchState();
			return false;
		} finally {
			this._isInitializingConnectedDevice = false;
			this._initializeConnectedDevicePromise = null;
		}
	}

	private isProtocolReady(): boolean {
		return (
			this.device.currentDeviceId != "" &&
			this.device.protocol.writeCharUuid != "" &&
			this.device.protocol.notifyCharUuid != ""
		);
	}

	/**
	 * 连接成功后的 BOOM GATT 流程：
	 * 1. 获取 services + characteristics，校验是否含 BOOM GATT Service
	 * 2. 启用 notify
	 */
	private async afterConnected(deviceId: string): Promise<void> {
		try {
			if (this.device.currentDeviceId != deviceId) {
				this.device.currentDeviceId = deviceId;
				if (this.device.currentDeviceName == "") {
					this.device.currentDeviceName = this.device.getDisplayDeviceName();
				}
				await this.device.saveBoundDevice(deviceId, this.device.currentDeviceName);
				bluetoothUploader.setDeviceInfo(this.device.currentDeviceName, deviceId);
				this.device.touchState();
			}

			await this.device.protocol.getDeviceServicesAndCharacteristics(deviceId);
			logger.info(
				"bluetooth",
				"获取设备服务和特征值成功",
				`services=${this.device.protocol.services.length}, write=${this.device.protocol.writeCharUuid}, notify=${this.device.protocol.notifyCharUuid}`
			);

			// 校验 BOOM GATT Service
			let hasBoom = false;
			for (let i = 0; i < this.device.protocol.services.length; i++) {
				const s = this.device.protocol.services[i];
				if (s == null) continue;
				if (s.uuid.toLowerCase() == BOOM_GATT_SERVICE_UUID.toLowerCase()) {
					hasBoom = true;
					break;
				}
			}
			if (hasBoom == false) {
				this.device.state.set("UNPAIRED", "connection");
				this.device.state.setError(t("非 BOOM 设备，请检查"));
				logger.error("bluetooth", "非 BOOM 设备，请检查", deviceId);
				return;
			}

			await this.device.protocol.enableNotify();
			await sleepTimeout(200);

			this.device.state.set("CONNECTED", "connected");
			// 标记本次连接起点：上一次连接留下的 0x35/0x36 缓存不能再用。
			this.device.biometric.markConnected();
			this.device.touchState();
			//#ifndef H5
			// 补发配对页暂存的位置；生物识别读取由 device-tick 统一入队
			this.device.biometric.flushPending();
			//#endif
		} catch (e) {
			logger.error("bluetooth", "[BOOM] afterConnected 流程异常", `${e}`);
			throw e;
		}
	}

	/** 订阅 GATT 连接状态变化 */
	onBLEConnectionStateChange(force: boolean = false): void {
		//#ifndef H5
		if (this._connectionStateListening == true && force == false) return;
		this._connectionStateListening = true;
		onConnectionStateChange((res) => {
			logger.info("bluetooth", "蓝牙连接状态变化:", res);
			if (res.connected) {
				if (this.shouldIgnoreConnectedCallback(res.deviceId) == true) {
					logger.info("bluetooth", "[BOOM] 广播模式忽略连接状态回调:", res.deviceId);
					if (this.shouldDisconnectIgnoredConnectedCallback(res.deviceId) == true) {
						this.disconnectIgnoredBroadcastConnection(res.deviceId);
					}
					return;
				}
				if (
					this.device.isDeviceInitialized &&
					this.device.protocol.writeCharUuid != "" &&
					this.device.protocol.notifyCharUuid != ""
				) {
					logger.info("bluetooth", "设备已初始化，跳过");
					return;
				}
				logger.info("bluetooth", "连接状态回调: 已连接", res.deviceId);
				this.initializeConnectedDeviceSafely(res.deviceId);
			} else {
				if (res.deviceId == this.device.currentDeviceId) {
					logger.warn("bluetooth", "连接状态回调: 已断开", res.deviceId);
					if (
						this._ignoreConnectionStateChange == true ||
						this._isSwitchingToBroadcastMode == true ||
						this.device.isDeletingDevice == true
					) {
						if (this.device.isDeletingDevice == true) {
							logger.info(
								"bluetooth",
								"[DEVICE] 删除设备中，跳过断开后的自动恢复扫描"
							);
						} else {
							logger.info("bluetooth", "[BOOM] 本次断开由主动流程触发，等待恢复广播");
						}
						return;
					}
					this.recoverBoundBroadcastAfterDisconnectDeferred("connection disconnected");
				}
			}
		});
		//#endif
	}

	private initializeConnectedDeviceSafely(deviceId: string): void {
		this._initializeConnectedDevice(deviceId).catch((e) => {
			logger.error("bluetooth", "[BOOM] 连接状态回调初始化设备失败:", e);
		});
	}

	private shouldIgnoreConnectedCallback(deviceId: string): boolean {
		if (this.device.isGattTaskBusy() == true) return false;
		return (
			this._isSwitchingToBroadcastMode == true ||
			this._ignoreConnectionStateChange == true ||
			this.device.state.scanPurpose.value == "boundBroadcast"
		);
	}

	private shouldDisconnectIgnoredConnectedCallback(deviceId: string): boolean {
		if (this._isSwitchingToBroadcastMode == true && this.device.currentDeviceId == deviceId) {
			return false;
		}
		if (this._ignoreConnectionStateChange == true && this.device.currentDeviceId == deviceId) {
			return false;
		}
		return true;
	}

	private async disconnectIgnoredBroadcastConnection(deviceId: string): Promise<void> {
		//#ifndef H5
		try {
			await disconnect(deviceId);
		} catch (e) {
			logger.warn("bluetooth", "[BOOM] 广播模式断开残留连接失败:", e);
		}
		//#endif
	}

	/**
	 * 用户从设备列表（actionSheet）点选某个设备后，启动连接
	 */
	public connectToFoundDevice(deviceId: string): void {
		const found = this.device.findCachedDevice(deviceId);
		if (found == null) {
			logger.warn("bluetooth", "[SCAN] 设备列表中找不到 deviceId:", deviceId);
			return;
		}
		const displayName = found.name ?? found.localName ?? "";
		this._pairingPickerVisible = false;
		this.stopBluetoothSearch()
			.catch((e) => {
				logger.warn("bluetooth", "[SCAN] 用户选择连接时停止扫描失败:", e);
			})
			.finally(() => {
				this.connectToDevice(deviceId, displayName);
			});
	}

	/** 主动断开当前设备 */
	async disconnectDevice(): Promise<void> {
		await this.switchToBroadcastMode();
	}

	/** 内部：清空连接相关字段 */
	_resetConnectionState(): void {
		this.device.state.set("UNPAIRED", "connection");
		this.device.currentDeviceId = "";
		this.device.currentDeviceName = "";
		this.device.isDeviceInitialized = false;
		this.device.protocol.services = [];
		this.device.protocol.characteristics.clear();
		this.device.protocol.writeCharUuid = "";
		this.device.protocol.notifyCharUuid = "";
		this.device.realtime.value = null;
		bluetoothUploader.clearDeviceInfo();
		this.device.touchState();
	}

	/** 弹设备选择 actionSheet（直接复用 Device 实例方法） */
	showDevicePicker(options: ShowDevicePickerOptions): void {
		this.device.showDevicePicker(options);
	}
}
