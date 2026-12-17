import { ref } from "vue";
import { request } from "../service";
import { getErrorMessage, isArray, isNull, isObject, parse, CachedQuery, QueryBox } from "../utils";
import type { EnergyStatusApiResponse } from "../types/energy";
import type { TimeValuePair, DateValuePair } from "../types/common";

function isNoDataResponse(err?: any | null): boolean {
	return getErrorMessage(err).indexOf("No data found for device") >= 0;
}

const ENERGY_CACHE_TTL_MS = 60 * 1000;

function emptyEnergyStatus(): EnergyStatusApiResponse {
	return {
		totalEnergy: 0,
		energyProgress: 0,
		totalCharge: 0,
		totalConsume: 0,
		energyChartData: []
	};
}

export class Energy {
	data = ref<EnergyStatusApiResponse | null>(null);

	totalEnergy = ref<number>(0);
	energyProgress = ref<number>(0);
	totalCharge = ref<number>(0);
	totalConsume = ref<number>(0);
	energyChartData = ref<TimeValuePair[]>([]);
	statusLoading = ref<boolean>(false);
	trendQuery: QueryBox = new QueryBox(ENERGY_CACHE_TTL_MS);

	private statusQuery: CachedQuery = new CachedQuery(ENERGY_CACHE_TTL_MS);

	private applyStatus(statusData: EnergyStatusApiResponse): void {
		this.data.value = statusData;
		this.totalEnergy.value = statusData.totalEnergy ?? 0;
		this.energyProgress.value = statusData.energyProgress ?? 0;
		this.totalCharge.value = statusData.totalCharge ?? 0;
		this.totalConsume.value = statusData.totalConsume ?? 0;
		this.energyChartData.value = statusData.energyChartData ?? [];
	}

	private clearStatusDisplay(): void {
		this.data.value = null;
		this.totalEnergy.value = 0;
		this.energyProgress.value = 0;
		this.totalCharge.value = 0;
		this.totalConsume.value = 0;
		this.energyChartData.value = [];
	}

	fetchStatus(deviceId: string, date?: string): Promise<void> {
		if (deviceId == null || deviceId === "") {
			return Promise.reject("deviceId is null");
		}
		const key = "energyStatus|" + (date ?? "");
		return this.statusQuery.run(
			key,
			() => this.requestStatus(deviceId, date),
			(data: any) => {
				this.applyStatus(data as EnergyStatusApiResponse);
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
			const params: UTSJSONObject = {};
			if (date != null) {
				params["date"] = date;
			}
			request({
				url: `/devices/${deviceId}/energy_status`,
				method: "GET",
				data: params
			})
				.then((res) => {
					if (res != null && isObject(res)) {
						resolve(parse<EnergyStatusApiResponse>(res)!);
					} else {
						resolve(emptyEnergyStatus());
					}
				})
				.catch((err) => {
					if (isNoDataResponse(err)) {
						resolve(emptyEnergyStatus());
						return;
					}
					console.error("获取储能状态失败:", err);
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	fetchTrend(deviceId: string, startDate: string, endDate: string): Promise<void> {
		if (deviceId == null || deviceId === "") {
			return Promise.reject("deviceId is null");
		}
		const key = "energyTrend|" + startDate + "|" + endDate;
		return this.trendQuery.fetch(key, () => this.requestTrend(deviceId, startDate, endDate));
	}

	private requestTrend(deviceId: string, startDate: string, endDate: string): Promise<any> {
		return new Promise((resolve, reject) => {
			request({
				url: `/devices/${deviceId}/energy_trend`,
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
					if (isNoDataResponse(err)) {
						resolve([] as DateValuePair[]);
						return;
					}
					console.error("获取储能趋势失败:", err);
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	setStatusData(data: any): void {
		if (isNull(data)) {
			return;
		}
		const statusData = parse<EnergyStatusApiResponse>(data)!;
		this.applyStatus(statusData);
	}

	clearStatus(): void {
		this.clearStatusDisplay();
		this.statusLoading.value = false;
	}

	clearTrend(): void {
		this.trendQuery.clear();
	}

	clear(): void {
		this.clearStatus();
		this.clearTrend();
	}
}

export const energy = new Energy();
