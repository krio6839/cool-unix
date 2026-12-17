import { ref } from "vue";
import { request } from "../service";
import { getErrorMessage, isArray, isNull, isObject, parse, QueryBox } from "../utils";
import type { LoadStatusApiResponse, LoadZones, HeartRateZoneItems } from "../types/load";
import type { TimeValuePair, DateValuePair } from "../types/common";

const LOAD_CACHE_TTL_MS = 60 * 1000;

export class Load {
	data = ref<LoadStatusApiResponse | null>(null);

	totalLoad = ref<number>(0);
	loadProgress = ref<number>(0);
	avgLoad = ref<number>(0);
	restingHeartRate = ref<number | null>(null);
	steps = ref<number | null>(null);
	calories = ref<number | null>(null);
	realtimeLoadData = ref<TimeValuePair[]>([]);
	loadZones = ref<LoadZones | null>(null);
	heartRateZoneData = ref<TimeValuePair[]>([]);
	heartRateZoneItems = ref<HeartRateZoneItems | null>(null);
	// 三张趋势图各自独立的时间范围，用独立查询盒，避免互相顶掉在途请求。
	loadTrendQuery: QueryBox = new QueryBox(LOAD_CACHE_TTL_MS);
	sportLoadQuery: QueryBox = new QueryBox(LOAD_CACHE_TTL_MS);
	sleepPressureQuery: QueryBox = new QueryBox(LOAD_CACHE_TTL_MS);

	fetchStatus(deviceId: string, date?: string): Promise<void> {
		return new Promise((resolve, reject) => {
			const params: UTSJSONObject = {};
			if (date != null) {
				params["date"] = date;
			}

			request({
				url: `/devices/${deviceId}/load_status`,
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
					console.error("获取负荷状态失败:", err);
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	private requestTrendList(
		url: string,
		startDate: string,
		endDate: string
	): Promise<any> {
		return new Promise((resolve, reject) => {
			request({
				url: url,
				method: "GET",
				data: { startDate, endDate } as UTSJSONObject
			})
				.then((res) => {
					if (res != null && isArray(res)) {
						resolve((res as any[]).map((item) => parse<DateValuePair>(item)!));
					} else {
						resolve([] as DateValuePair[]);
					}
				})
				.catch((err) => {
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	fetchTrend(deviceId: string, startDate: string, endDate: string): Promise<void> {
		return this.loadTrendQuery.fetch("load|" + startDate + "|" + endDate, () =>
			this.requestTrendList(`/devices/${deviceId}/load_trend`, startDate, endDate)
		);
	}

	fetchSportLoad(deviceId: string, startDate: string, endDate: string): Promise<void> {
		return this.sportLoadQuery.fetch("sport|" + startDate + "|" + endDate, () =>
			this.requestTrendList(`/devices/${deviceId}/sport_load`, startDate, endDate)
		);
	}

	fetchSleepPressure(deviceId: string, startDate: string, endDate: string): Promise<void> {
		return this.sleepPressureQuery.fetch("sleepPressure|" + startDate + "|" + endDate, () =>
			this.requestTrendList(`/devices/${deviceId}/sleep_pressure`, startDate, endDate)
		);
	}

	setStatusData(data: any): void {
		if (isNull(data)) {
			return;
		}

		const statusData = parse<LoadStatusApiResponse>(data)!;
		this.data.value = statusData;
		this.totalLoad.value = statusData.totalLoad ?? 0;
		this.loadProgress.value = statusData.loadProgress ?? 0;
		this.avgLoad.value = statusData.avgLoad ?? 0;
		this.restingHeartRate.value = statusData.restingHeartRate ?? null;
		this.steps.value = statusData.steps ?? null;
		this.calories.value = statusData.calories ?? null;
		this.realtimeLoadData.value = statusData.realtimeLoadData ?? [];
		this.loadZones.value = statusData.loadZones ?? null;
		this.heartRateZoneData.value = statusData.heartRateZoneData ?? [];
		this.heartRateZoneItems.value = statusData.heartRateZoneItems ?? null;
	}

	clear(): void {
		this.data.value = null;
		this.totalLoad.value = 0;
		this.loadProgress.value = 0;
		this.avgLoad.value = 0;
		this.restingHeartRate.value = null;
		this.steps.value = null;
		this.calories.value = null;
		this.realtimeLoadData.value = [];
		this.loadZones.value = null;
		this.heartRateZoneData.value = [];
		this.heartRateZoneItems.value = null;
		this.loadTrendQuery.clear();
		this.sportLoadQuery.clear();
		this.sleepPressureQuery.clear();
	}
}

export const load = new Load();
