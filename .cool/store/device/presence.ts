import type { Device } from "./index";

/**
 * 设备在场判定：把「设备还在不在场」这一个问题收敛到一处。
 *
 * 之前这套判定散在三个文件、六组常量里，且互相矛盾——`broadcast.ts` 有一个 12 秒
 * 轮询的 watcher 在判离场，`connection.ts` 的 `maintainBoundBroadcastScan` 却只看
 * 「70 秒内有没有扫描回调」，而绑定扫描是按 deviceId 过滤的，收不到回调根本区分不了
 * 「扫描坏了」和「设备不在场」。于是设备一离场就无限重启扫描、清空插件发现表，
 * 让设备回来后的首次连接直接 10002（见 20261203 取证报告）。
 *
 * 现在只在场判定留在这里；扫描健康改为看系统自己报的 `discovering`，不再靠猜回调。
 */
export class DevicePresence {
	/**
	 * 设备在场窗口：这么久没收到绑定广播就认为设备离场。
	 *
	 * 设备正常时约 1 秒一包，60 秒没动静基本等于不在了。取值不能太长——插件发现表
	 * 在设备停止广播几十秒后就查不到该 MAC，`createBLEConnection` 会 1~2ms 内返回
	 * 10002（不是 8 秒超时），放行注定失败的连接只是空耗。
	 */
	private static readonly PRESENT_WINDOW_MS = 60 * 1000;

	private device: Device;

	constructor(device: Device) {
		this.device = device;
	}

	/**
	 * 设备是否已离场。冷启动还没收到过广播时返回 false（未知按在场处理），
	 * 否则冷启动阶段会被误判成不在、永远不发起连接。
	 */
	isAbsent(): boolean {
		const ageMs = this.device.broadcast.getBroadcastAgeMs();
		if (ageMs < 0) return false;
		return ageMs >= DevicePresence.PRESENT_WINDOW_MS;
	}

	/** 是否可以发起一次补录/事件连接。离场时连接只会撞 10002。 */
	canAttemptConnect(): boolean {
		return this.isAbsent() == false;
	}
}
