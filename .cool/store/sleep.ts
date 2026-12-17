import { ref } from "vue";
import { request } from "../service";
import { getErrorMessage, isArray, isNull, isObject, parse, minutesToClockTime, parseTimeToMinutes, isNumber } from "../utils";
import type { SleepStatusApiResponse, SleepModeApiResponse, AutonomicState, AutonomicSegment, SleepDateValuePair } from "../types/sleep";
import type { TimeValuePair, DateValuePair } from "../types/common";

function autonomicLabel(state: AutonomicState): string {
	if (state == "parasympathetic") {
		return "副交感神经主导";
	}
	if (state == "sympathetic") {
		return "交感神经主导";
	}
	return "转换阶段";
}

function findSleepTime(list: SleepDateValuePair[], date: string): string {
	for (let i = 0; i < list.length; i++) {
		if (list[i].date == date) {
			return list[i].value;
		}
	}
	return "";
}

type AutonomicWindow = {
	startMinutes: number;
	totalMinutes: number;
};

/** 按真实入睡/醒来时间计算窗口；缺失或异常时退回 23:00 - 07:00（480 分钟） */
function resolveAutonomicWindow(bedtime: string, wakeTime: string): AutonomicWindow {
	let start = parseTimeToMinutes(bedtime);
	let wake = parseTimeToMinutes(wakeTime);
	if (!isNumber(start) || !isNumber(wake)) {
		return { startMinutes: 23 * 60, totalMinutes: 8 * 60 };
	}
	if (wake <= start) {
		wake += 24 * 60;
	}
	const total = wake - start;
	if (total < 120 || total > 16 * 60) {
		return { startMinutes: 23 * 60, totalMinutes: 8 * 60 };
	}
	return { startMinutes: start, totalMinutes: total };
}

/**
 * 模拟后端夜间自主神经接口：在真实睡眠窗口内随机生成分段状态。
 * 接口就绪后由真实 request 替换，组件无需改动。
 */
function buildMockAutonomic(startMinutes: number, totalMinutes: number): AutonomicSegment[] {
	// 窗口为真实入睡/醒来时间；随机 4 或 5 个主段（副交感/交感交替），主段间穿插短暂转换阶段。
	const mainCount = 4 + Math.floor(Math.random() * 2);
	const rawStates: AutonomicState[] = [];
	const rawDurations: number[] = [];

	for (let i = 0; i < mainCount; i++) {
		let state: AutonomicState = "parasympathetic";
		let duration = 80 + Math.floor(Math.random() * 70);
		if (i % 2 == 1) {
			state = "sympathetic";
			duration = 35 + Math.floor(Math.random() * 35);
		}
		rawStates.push(state);
		rawDurations.push(duration);
		if (i < mainCount - 1) {
			rawStates.push("transition");
			rawDurations.push(8 + Math.floor(Math.random() * 8));
		}
	}

	let rawTotal = 0;
	for (let i = 0; i < rawDurations.length; i++) {
		rawTotal += rawDurations[i];
	}

	const segments: AutonomicSegment[] = [];
	let cursor = startMinutes;
	let used = 0;
	for (let i = 0; i < rawStates.length; i++) {
		let duration = 0;
		if (i == rawStates.length - 1) {
			duration = totalMinutes - used;
		} else {
			duration = Math.max(5, Math.floor(rawDurations[i] / rawTotal * totalMinutes));
		}
		if (duration < 1) {
			duration = 1;
		}
		const state = rawStates[i];
		segments.push({
			id: i + 1,
			start: minutesToClockTime(cursor),
			end: minutesToClockTime(cursor + duration),
			state: state,
			label: autonomicLabel(state),
			duration: duration
		});
		cursor += duration;
		used += duration;
	}
	return segments;
}

export class Sleep {
	totalSleep = ref<number>(0);
	sleepProgress = ref<number>(0);
	sleepDuration = ref<string>("");
	sleepQuality = ref<number>(0);
	suggestedSleepDuration = ref<string>("");
	recoverySleepPercentage = ref<number>(0);
	recoverySleepDuration = ref<string>("");
	avgRecoverySleepPercentage = ref<string>("");
	avgRecoverySleepDuration = ref<string>("");
	sleepHeartRateData = ref<TimeValuePair[]>([]);
	sleepHrvData = ref<TimeValuePair[]>([]);
	sleepOxygenData = ref<TimeValuePair[]>([]);
	sleepTrendData = ref<DateValuePair[]>([]);
	sleepModeData = ref<SleepModeApiResponse | null>(null);
	autonomicSegments = ref<AutonomicSegment[]>([]);
	autonomicLoading = ref<boolean>(false);

	fetchStatus(deviceId: string, date?: string): Promise<void> {
		return new Promise((resolve, reject) => {
			const params: UTSJSONObject = {};
			if (date != null) {
				params["date"] = date;
			}

			request({
				url: `/devices/${deviceId}/sleep_status`,
				method: "GET",
				data: params
			})
				.then((res) => {
					if (res != null && isObject(res)) {
						this.setStatusData(res);
					}
					resolve();
				})
				.catch((err) => {
					console.error("获取睡眠状态失败:", err);
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	fetchMetric(deviceId: string, date: string, metric: string): Promise<void> {
		return new Promise((resolve, reject) => {
			request({
				url: `/devices/${deviceId}/sleep_metric`,
				method: "GET",
				data: { date, metric } as UTSJSONObject
			})
				.then((res) => {
					if (res != null && isArray(res)) {
						this.setMetricData(res, metric);
					}
					resolve();
				})
				.catch((err) => {
					console.error("获取睡眠指标失败:", err);
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	fetchTrend(deviceId: string, startDate: string, endDate: string): Promise<void> {
		return new Promise((resolve, reject) => {
			request({
				url: `/devices/${deviceId}/sleep_trend`,
				method: "GET",
				data: { startDate, endDate } as UTSJSONObject
			})
				.then((res) => {
					if (res != null && isArray(res)) {
						this.setTrendData(res);
					}
					resolve();
				})
				.catch((err) => {
					console.error("获取睡眠趋势失败:", err);
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	fetchSleepMode(deviceId: string, startDate: string, endDate: string): Promise<void> {
		return new Promise((resolve, reject) => {
			request({
				url: `/devices/${deviceId}/sleep_mode`,
				method: "GET",
				data: { startDate, endDate } as UTSJSONObject
			})
				.then((res) => {
					if (res != null && isObject(res)) {
						this.setSleepModeData(res);
					}
					resolve();
				})
				.catch((err) => {
					console.error("获取睡眠模式失败:", err);
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	/**
	 * 模拟后端接口：在当天真实睡眠时间范围内随机生成夜间自主神经分段。
	 * 睡眠起止时间取 sleep_mode（优先复用已加载数据，否则单独请求当天）；当前为模拟数据，接口就绪后替换为真实请求。
	 */
	async fetchAutonomic(deviceId: string, date: string): Promise<void> {
		this.autonomicLoading.value = true;
		let bedtime = "";
		let wakeTime = "";
		const mode = this.sleepModeData.value;
		if (mode != null) {
			bedtime = findSleepTime(mode.bedtimes, date);
			wakeTime = findSleepTime(mode.wakeTimes, date);
		}
		if ((bedtime == "" || wakeTime == "") && deviceId != "") {
			try {
				const res = await request({
					url: `/devices/${deviceId}/sleep_mode`,
					method: "GET",
					data: { startDate: date, endDate: date } as UTSJSONObject
				});
				if (res != null && isObject(res)) {
					const modeData = parse<SleepModeApiResponse>(res)!;
					const b = findSleepTime(modeData.bedtimes, date);
					const w = findSleepTime(modeData.wakeTimes, date);
					if (b != "") {
						bedtime = b;
					}
					if (w != "") {
						wakeTime = w;
					}
				}
			} catch (err) {
				console.warn("获取睡眠起止时间失败，夜间自主神经退回默认时段:", err);
			}
		}
		const timeWindow = resolveAutonomicWindow(bedtime, wakeTime);
		await new Promise<void>((resolve) => {
			setTimeout(() => {
				this.autonomicSegments.value = buildMockAutonomic(timeWindow.startMinutes, timeWindow.totalMinutes);
				this.autonomicLoading.value = false;
				resolve();
			}, 260);
		});
	}

	setStatusData(data: any): void {
		if (isNull(data)) {
			return;
		}

		const statusData = parse<SleepStatusApiResponse>(data)!;
		this.totalSleep.value = statusData.totalSleep ?? 0;
		this.sleepProgress.value = statusData.sleepProgress ?? 0;
		this.sleepDuration.value = statusData.sleepDuration ?? "";
		this.sleepQuality.value = statusData.sleepQuality ?? 0;
		this.suggestedSleepDuration.value = statusData.suggestedSleepDuration ?? "";
		this.recoverySleepPercentage.value = statusData.recoverySleepPercentage ?? 0;
		this.recoverySleepDuration.value = statusData.recoverySleepDuration ?? "";
		this.avgRecoverySleepPercentage.value = statusData.avgRecoverySleepPercentage ?? "";
		this.avgRecoverySleepDuration.value = statusData.avgRecoverySleepDuration ?? "";
	}

	setMetricData(data: any, metric: string): void {
		if (isNull(data)) {
			return;
		}

		const list = isArray(data)
			? (data as any[]).map((item: any): TimeValuePair => parse<TimeValuePair>(item)!)
			: [];
		if (metric === "hrv") {
			this.sleepHrvData.value = list;
		} else if (metric === "oxygen") {
			this.sleepOxygenData.value = list;
		} else {
			this.sleepHeartRateData.value = list;
		}
	}

	setTrendData(data: any): void {
		if (isNull(data)) {
			return;
		}

		const trendDataResult = isArray(data)
			? (data as any[]).map((item: any): DateValuePair => parse<DateValuePair>(item)!)
			: [];
		this.sleepTrendData.value = trendDataResult ?? [];
	}

	setSleepModeData(data: any): void {
		if (isNull(data)) {
			return;
		}

		const modeData = parse<SleepModeApiResponse>(data)!;
		this.sleepModeData.value = modeData;
	}

	clearStatus(): void {
		this.totalSleep.value = 0;
		this.sleepProgress.value = 0;
		this.sleepDuration.value = "";
		this.sleepQuality.value = 0;
		this.suggestedSleepDuration.value = "";
		this.recoverySleepPercentage.value = 0;
		this.recoverySleepDuration.value = "";
		this.avgRecoverySleepPercentage.value = "";
		this.avgRecoverySleepDuration.value = "";
	}

	clearMetric(): void {
		this.sleepHeartRateData.value = [];
		this.sleepHrvData.value = [];
		this.sleepOxygenData.value = [];
	}

	clearTrend(): void {
		this.sleepTrendData.value = [];
	}

	clearSleepMode(): void {
		this.sleepModeData.value = null;
	}

	clear(): void {
		this.clearStatus();
		this.clearMetric();
		this.clearTrend();
		this.clearSleepMode();
	}
}

export const sleep = new Sleep();
