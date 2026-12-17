import { ref } from "vue";
import { request } from "../service";
import { isObject, parse, minutesToClockTime, nowMs, CachedQuery } from "../utils";
import type { BodyMetricsApiResponse, BodyMetricsTodayApiResponse } from "../types/metrics";
import type { DateValuePair, TimeValuePair } from "../types/common";

// 缓存有效期：过期后先展示旧数据并后台静默刷新（stale-while-revalidate）。
const METRICS_CACHE_TTL_MS = 60 * 1000;

function buildMockTodayMetrics(metric: string): BodyMetricsTodayApiResponse {
	let base = 72;
	let step = 5;
	let min = 52;
	let max = 110;
	let unit = "bpm";
	let normalRange = "60-100 bpm";
	let analysisText = "今日心率整体平稳，活动时段略有升高。";
	if (metric == "restingHeartRate") {
		base = 56;
		step = 2;
		min = 45;
		max = 72;
		normalRange = "50-70 bpm";
		analysisText = "今日静息心率处于正常范围，恢复状态良好。";
	} else if (metric == "oxygen") {
		base = 97;
		step = 1;
		min = 93;
		max = 100;
		unit = "%";
		normalRange = "95-100%";
		analysisText = "今日血氧整体稳定，未见明显偏低时段。";
	} else if (metric == "hrv") {
		base = 58;
		step = 6;
		min = 25;
		max = 115;
		unit = "ms";
		normalRange = "30-100 ms";
		analysisText = "今日 HRV 波动正常，夜间恢复尚可。";
	}

	const now = new Date();
	const nowMinutes = now.getHours() * 60 + now.getMinutes();
	const trendData: TimeValuePair[] = [];
	let value = base;
	for (let m = 0; m <= nowMinutes; m++) {
		value += (Math.random() - 0.5) * step;
		// 靠近基准值轻微回归，避免随机游走跑飞
		value += (base - value) * 0.03;
		if (value < min) {
			value = min;
		}
		if (value > max) {
			value = max;
		}
		const rounded = metric == "oxygen" ? Math.round(value * 10) / 10 : Math.round(value);
		trendData.push({ time: minutesToClockTime(m), value: rounded });
	}
	const currentValue = trendData.length > 0 ? trendData[trendData.length - 1].value : base;
	const nowText = minutesToClockTime(nowMinutes);
	return {
		currentData: `${currentValue}${unit}`,
		normalRange: normalRange,
		trendData: trendData,
		analysisText: analysisText,
		updateTime: nowText
	};
}

type MetricsSnapshot = {
	data: BodyMetricsApiResponse | null;
	currentData: string;
	normalRange: string;
	trendData: DateValuePair[];
	todayTrendData: TimeValuePair[];
	trendDates: string[];
	trendValues: number[];
	analysisText: string;
	updateTime: string;
	isMock: boolean;
};

function emptySnapshot(): MetricsSnapshot {
	return {
		data: null,
		currentData: "",
		normalRange: "",
		trendData: [],
		todayTrendData: [],
		trendDates: [],
		trendValues: [],
		analysisText: "",
		updateTime: "",
		isMock: false
	};
}

function snapshotFromHistory(data: BodyMetricsApiResponse | null): MetricsSnapshot {
	if (data == null) {
		return emptySnapshot();
	}
	const list = data.trendData ?? [];
	return {
		data: data,
		currentData: data.currentData ?? "",
		normalRange: data.normalRange ?? "",
		trendData: list,
		todayTrendData: [],
		trendDates: list.map((item) => item.date),
		trendValues: list.map((item) => item.value),
		analysisText: data.analysisText ?? "",
		updateTime: data.updateTime ?? "",
		isMock: false
	};
}

function snapshotFromToday(data: BodyMetricsTodayApiResponse): MetricsSnapshot {
	const list = data.trendData ?? [];
	return {
		data: null,
		currentData: data.currentData ?? "",
		normalRange: data.normalRange ?? "",
		trendData: [],
		todayTrendData: list,
		trendDates: list.map((item) => item.time),
		trendValues: list.map((item) => item.value),
		analysisText: data.analysisText ?? "",
		updateTime: data.updateTime ?? "",
		isMock: true
	};
}

export class Metrics {
	data = ref<BodyMetricsApiResponse | null>(null);
	currentData = ref<string>("");
	normalRange = ref<string>("");
	trendData = ref<DateValuePair[]>([]);
	todayTrendData = ref<TimeValuePair[]>([]);
	trendValues = ref<number[]>([]);
	trendDates = ref<string[]>([]);
	loading = ref<boolean>(false);
	analysisText = ref<string>("");
	updateTime = ref<string>("");
	isMock = ref<boolean>(false);

	private query: CachedQuery = new CachedQuery(METRICS_CACHE_TTL_MS);

	/**
	 * 指标视图取数（key = metric|range）：无缓存先清空旧指标并 loading；
	 * 有未过期缓存直接展示；过期缓存先展示再后台刷新；过期响应由 CachedQuery 丢弃。
	 */
	async fetchMetricsView(
		deviceId: string,
		metric: string,
		range: string,
		startDate: string,
		endDate: string
	): Promise<void> {
		const key = metric + "|" + range;
		try {
			await this.query.run(
				key,
				() => this.loadSnapshot(metric, range, startDate, endDate, deviceId),
				(data: any) => {
					this.applySnapshot(data as MetricsSnapshot);
				},
				() => {
					this.clearForLoading();
				},
				(loading: boolean) => {
					this.loading.value = loading;
				}
			);
		} catch (err) {
			console.error("获取身体指标失败:", err);
		}
	}

	private loadSnapshot(
		metric: string,
		range: string,
		startDate: string,
		endDate: string,
		deviceId: string
	): Promise<any> {
		if (range == "today") {
			// 模拟独立「今天」分钟级接口，接口就绪后替换为真实 request。
			return new Promise((resolve) => {
				setTimeout(() => {
					resolve(snapshotFromToday(buildMockTodayMetrics(metric)));
				}, 260);
			});
		}
		return new Promise((resolve) => {
			request({
				url: `/devices/${deviceId}/body_metrics`,
				method: "GET",
				data: { metric, startDate, endDate } as UTSJSONObject
			})
				.then((res) => {
					if (res != null && isObject(res)) {
						resolve(snapshotFromHistory(parse<BodyMetricsApiResponse>(res)!));
					} else {
						resolve(emptySnapshot());
					}
				})
				.catch((err) => {
					console.error("获取身体指标失败:", err);
					resolve(emptySnapshot());
				});
		});
	}

	private applySnapshot(snapshot: MetricsSnapshot): void {
		this.data.value = snapshot.data;
		this.currentData.value = snapshot.currentData;
		this.normalRange.value = snapshot.normalRange;
		this.trendData.value = snapshot.trendData;
		this.todayTrendData.value = snapshot.todayTrendData;
		this.trendDates.value = snapshot.trendDates;
		this.trendValues.value = snapshot.trendValues;
		this.analysisText.value = snapshot.analysisText;
		this.updateTime.value = snapshot.updateTime;
		this.isMock.value = snapshot.isMock;
	}

	private clearForLoading(): void {
		this.data.value = null;
		this.currentData.value = "";
		this.normalRange.value = "";
		this.trendData.value = [];
		this.todayTrendData.value = [];
		this.trendDates.value = [];
		this.trendValues.value = [];
		this.analysisText.value = "";
		this.updateTime.value = "";
		this.isMock.value = false;
	}

	clear(): void {
		this.clearForLoading();
		this.loading.value = false;
	}
}

export const metrics = new Metrics();
