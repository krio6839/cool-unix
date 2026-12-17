import { ref } from "vue";
import { request } from "../service";
import { getErrorMessage, isArray, isNull, isObject, parse, CachedQuery, QueryBox } from "../utils";
import type { StatusApiResponse } from "../types/status";
import type { TimeValuePair, DateValuePair } from "../types/common";

const STATUS_CACHE_TTL_MS = 30 * 1000;

function emptyStatus(): StatusApiResponse {
	return {
		totalStatus: 0,
		statusProgress: 0,
		hrv: 0,
		restingHeartRate: 0,
		hrvData: []
	};
}

export class Status {
	data = ref<StatusApiResponse | null>(null);
	readinessQuery: QueryBox = new QueryBox(STATUS_CACHE_TTL_MS);

	totalStatus = ref<number>(0);
	statusProgress = ref<number>(0);
	hrv = ref<number>(0);
	restingHeartRate = ref<number>(0);
	hrvData = ref<TimeValuePair[]>([]);
	statusLoading = ref<boolean>(false);

	private statusQuery: CachedQuery = new CachedQuery(STATUS_CACHE_TTL_MS);

	private applyStatus(statusData: StatusApiResponse): void {
		this.data.value = statusData;
		this.totalStatus.value = statusData.totalStatus ?? 0;
		this.statusProgress.value = statusData.statusProgress ?? 0;
		this.hrv.value = statusData.hrv ?? 0;
		this.restingHeartRate.value = statusData.restingHeartRate ?? 0;
		this.hrvData.value = statusData.hrvData ?? [];
	}

	private clearStatusDisplay(): void {
		this.data.value = null;
		this.totalStatus.value = 0;
		this.statusProgress.value = 0;
		this.hrv.value = 0;
		this.restingHeartRate.value = 0;
		this.hrvData.value = [];
	}

	fetchStatus(deviceId: string, date?: string): Promise<void> {
		if (deviceId == null || deviceId === "") {
			return Promise.reject("deviceId is null");
		}
		const key = "status|" + (date ?? "");
		return this.statusQuery.run(
			key,
			() => this.requestStatus(deviceId, date),
			(data: any) => {
				this.applyStatus(data as StatusApiResponse);
			},
			() => {
				this.clearStatusDisplay();
			},
			(loading: boolean) => {
				this.statusLoading.value = loading;
			}
		);
	}

	private requestStatus(deviceId: string, date?: string): Promise<any> {
		return new Promise((resolve, reject) => {
			request({
				url: `/devices/${deviceId}/status`,
				method: "GET",
				data: { date }
			})
				.then((res) => {
					if (res != null && isObject(res)) {
						resolve(parse<StatusApiResponse>(res)!);
					} else {
						resolve(emptyStatus());
					}
				})
				.catch((err) => {
					console.error("获取状态数据失败:", err);
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	fetchReadiness(deviceId: string, startDate: string, endDate: string): Promise<void> {
		if (deviceId == null || deviceId === "") {
			return Promise.reject("deviceId is null");
		}
		const key = "readiness|" + startDate + "|" + endDate;
		return this.readinessQuery.fetch(key, () => this.requestReadiness(deviceId, startDate, endDate));
	}

	private requestReadiness(deviceId: string, startDate: string, endDate: string): Promise<any> {
		return new Promise((resolve, reject) => {
			request({
				url: `/devices/${deviceId}/readiness`,
				method: "GET",
				data: { startDate, endDate }
			})
				.then((res) => {
					if (res != null && isArray(res)) {
						resolve((res as any[]).map((item) => parse<DateValuePair>(item)!));
					} else {
						resolve([] as DateValuePair[]);
					}
				})
				.catch((err) => {
					console.error("获取准备度数据失败:", err);
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	setStatusData(data: any): void {
		if (isNull(data)) {
			return;
		}
		const statusData = parse<StatusApiResponse>(data)!;
		this.applyStatus(statusData);
	}

	setReadinessData(data: any): void {
		if (isNull(data)) {
			return;
		}
		const parsed = parse<DateValuePair[]>(data);
		if (parsed != null) {
			this.readinessQuery.data.value = parsed;
		}
	}

	clear(): void {
		this.clearStatusDisplay();
		this.readinessQuery.clear();
		this.statusLoading.value = false;
	}
}

export const status = new Status();
