/**
 * BOOM 设备连接：适配器初始化、GATT 连接/断开、连接后初始化。
 *
 * 扫描已拆到 scan.ts；这里只保留连接生命周期和适配器开关回调。
 */

import { t } from "../../locale";
import { deferUi } from "../../utils";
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

import type { Device } from "./index";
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
	/** 等 disconnected 回调的上限；回调先到就提前返回，不再固定 sleep。 */
	private static readonly DISCONNECT_TIMEOUT_MS = 350;
	/** 断开回调后到重启扫描的间隔，给系统释放扫描资源。 */
	private static readonly SCAN_RESTART_DELAY_MS = 120;
	// 扫描相关常量（PAIRING_SCAN_TIMEOUT_MS / ABSENCE_SCAN_REFRESH_MS）已随扫描逻辑搬到 scan.ts。
	/**
	 * 设备离场期间，扫描最多连续跑这么久就兜底重开一次。
	 *
	 * 插件可能在没有任何回调的情况下静默停止扫描，且 `discovering` 不翻转
	 * （`startDiscovery` 曾挂起 1 小时 47 分），单靠状态变量发现不了。离场时重启是
	 * 安全的：这期间不会发起连接，清空发现表没有代价，只保证设备回来时确实有扫描在跑。
	 */
	/** 首次配对扫描窗口：期间发现设备会先弹窗，扫描继续累计到 30 秒。 */
	private _initBluetoothPromise: Promise<void> | null = null;
	private _initializeConnectedDevicePromise: Promise<boolean> | null = null;
	private _adapterStateListening: boolean = false;
	private _connectionStateListening: boolean = false;
	private _disconnectWaitResolve: (() => void) | null = null;
	private _disconnectWaitTimer: number = 0;
	private _broadcastScanRecoverTimer: number = 0;
	private _ignoreConnectionStateChange: boolean = false;
	private _isSwitchingToBroadcastMode: boolean = false;
	private _isRequestingBackgroundAccess: boolean = false;
	constructor(device: Device) {
		this.device = device;
	}

	/* ===== 蓝牙适配器初始化 ===== */

	/** 打开蓝牙适配器 */
	async initBluetooth(): Promise<void> {
		// Promise 本身就是「正在初始化」的标记，不再另设布尔影子。
		if (this._initBluetoothPromise != null) {
			return await this._initBluetoothPromise;
		}
		const promise = this.runInitBluetooth();
		this._initBluetoothPromise = promise;
		try {
			await promise;
		} finally {
			this._initBluetoothPromise = null;
		}
	}

	private async runInitBluetooth(): Promise<void> {
		logger.info("bluetooth", "开始初始化蓝牙");
		this.device.clearError();
		//#ifndef H5
		await openAdapter();
		if (this.device.boundDeviceId != "" && this.device.currentDeviceId == "") {
			await this.device.scan.startBoundBroadcastScan();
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
			this.device.scan.markScanIdle();
			this.device.state.set("UNPAIRED", "connection");
			this.device.state.setError(t("蓝牙未开启"));
		} else {
			// 蓝牙开启：只自动恢复已绑定设备的广播扫描；未绑定时等待用户主动开始配对
			logger.info("bluetooth", "蓝牙已开启");
			if (this.device.scan.isResettingAdapter() == true) {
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
				this.device.scan.startBoundBroadcastScanSafely("adapter available");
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
			return await this.disconnectGatt(true);
		} finally {
			this._ignoreConnectionStateChange = false;
			this._isSwitchingToBroadcastMode = false;
		}
	}

	/** 删除设备前的断开：不恢复广播。 */
	async disconnectForDelete(): Promise<void> {
		await this.disconnectGatt(false);
	}

	/**
	 * 断开当前 GATT。
	 * resumeBroadcast=true 时断开后回到广播扫描，否则只清理连接状态。
	 */
	private async disconnectGatt(resumeBroadcast: boolean): Promise<boolean> {
		await this.disconnectCurrentGatt(DeviceConnection.DISCONNECT_TIMEOUT_MS);
		if (resumeBroadcast == false) return true;
		await sleepTimeout(DeviceConnection.SCAN_RESTART_DELAY_MS);
		return await this.device.scan.startBoundBroadcastScan();
	}

	/** GATT 任务结束统一出口：先静默断开，再回到广播主流程。 */
	private async disconnectCurrentGatt(timeoutMs: number): Promise<void> {
		try {
			await this.device.scan.stopBluetoothSearch();
			await this.disconnectCurrentDeviceSilently(timeoutMs);
			this._resetConnectionState();
		} finally {
			this._ignoreConnectionStateChange = false;
		}
	}

	/** 主动断开时忽略系统连接回调，避免回调里把广播恢复/重连流程抢跑。 */
	private async disconnectCurrentDeviceSilently(timeoutMs: number): Promise<void> {
		//#ifndef H5
		if (this.device.currentDeviceId == "") return;
		this._ignoreConnectionStateChange = true;
		const wait = this.waitForDisconnected(timeoutMs);
		await disconnect(this.device.currentDeviceId);
		const gotCallback = await wait;
		if (gotCallback == false) {
			logger.warn("bluetooth", "[BOOM] 等待断开回调超时，继续清理");
		}
		//#endif
	}

	/** 等系统 disconnected 回调；超时才继续，不再固定 sleep 350ms。 */
	private waitForDisconnected(timeoutMs: number): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			this._disconnectWaitResolve = () => {
				resolve(true);
			};
			// @ts-ignore setTimeout 在 UTS 不同平台返回类型不一,这里用 number 容器
			this._disconnectWaitTimer = setTimeout(() => {
				this._disconnectWaitTimer = 0;
				this._disconnectWaitResolve = null;
				resolve(false);
			}, timeoutMs);
		});
	}

	private settleDisconnectWait(): void {
		if (this._disconnectWaitTimer != 0) {
			clearTimeout(this._disconnectWaitTimer);
			this._disconnectWaitTimer = 0;
		}
		if (this._disconnectWaitResolve != null) {
			const resolve = this._disconnectWaitResolve;
			this._disconnectWaitResolve = null;
			resolve();
		}
	}

	private recoverBoundBroadcastAfterDisconnectDeferred(reason: string): void {
		if (this._broadcastScanRecoverTimer != 0) return;
		// 断连回调可能和 Vue 当前 UI flush 同帧发生，延后状态重置/恢复扫描可降低框架队列并发风险。
		// @ts-ignore setTimeout 在 UTS 不同平台返回类型不一,这里用 number 容器
		this._broadcastScanRecoverTimer = setTimeout(() => {
			this._broadcastScanRecoverTimer = 0;
			this._resetConnectionState();
			this.device.scan.startBoundBroadcastScanSafely(reason);
		}, 250);
	}

	/** 标记已连接：刷新状态 + 持久化绑定 */
	private async _markConnected(deviceId: string, deviceName: string): Promise<void> {
		await this.device.scan.stopBluetoothSearch();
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
		await this.device.scan.stopBluetoothSearch();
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
		const cached = this.device.scan.findCachedDevice(boundId);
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
		await this.device.scan.startBoundBroadcastScan();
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
		if (this._initializeConnectedDevicePromise != null) {
			return await this._initializeConnectedDevicePromise;
		}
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
					// 主动断开在等这个回调，先唤醒再决定是否恢复广播。
					this.settleDisconnectWait();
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
		const found = this.device.scan.findCachedDevice(deviceId);
		if (found == null) {
			logger.warn("bluetooth", "[SCAN] 设备列表中找不到 deviceId:", deviceId);
			return;
		}
		const displayName = found.name ?? found.localName ?? "";
		this.device.scan.clearPairingPickerVisible();
		this.device.scan.stopBluetoothSearch()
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
		bluetoothUploader.clearDeviceInfo();
		// 断开回调里同步清实时值会和布局线程撞（FlexNode 子节点错位），延后一帧。
		deferUi(() => {
			this.device.realtime.value = null;
			this.device.touchState();
		});
	}

}
