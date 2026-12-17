import { ref } from "vue";
import { request } from "../service";
import { getErrorMessage, isArray, isNull, isObject, parse, CachedQuery } from "../utils";
import type { SuperRecoveryApiResponse, AtlCtlTrendData } from "../types/recovery";

const RECOVERY_CACHE_TTL_MS = 60 * 1000;

type RecoveryTrendSnapshot = {
	atl: number[];
	ctl: number[];
	dates: string[];
};

export class Recovery {
	data = ref<SuperRecoveryApiResponse | null>(null);

	tsb = ref<number>(0);
	atl = ref<number>(0);
	ctl = ref<number>(0);
	atlTrendData = ref<number[]>([]);
	ctlTrendData = ref<number[]>([]);
	trendDates = ref<string[]>([]);
	trendLoading = ref<boolean>(false);

	private trendQuery: CachedQuery = new CachedQuery(RECOVERY_CACHE_TTL_MS);

	fetchStatus(deviceId: string): Promise<void> {
		return new Promise((resolve, reject) => {
			request({
				url: `/devices/${deviceId}/superrecovery`,
				method: "GET"
			})
				.then((res) => {
					if (res != null && isObject(res)) {
						this.setStatusData(res);
					}
					resolve();
				})
				.catch((err) => {
					console.error("获取超量恢复状态失败:", err);
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	fetchTrend(deviceId: string, startDate: string, endDate: string): Promise<void> {
		const key = "recovery|" + startDate + "|" + endDate;
		return this.trendQuery.run(
			key,
			() => this.requestTrend(deviceId, startDate, endDate),
			(data: any) => {
				const snapshot = data as RecoveryTrendSnapshot;
				this.atlTrendData.value = snapshot.atl;
				this.ctlTrendData.value = snapshot.ctl;
				this.trendDates.value = snapshot.dates;
			},
			() => {
				this.atlTrendData.value = [];
				this.ctlTrendData.value = [];
				this.trendDates.value = [];
			},
			(loading: boolean) => {
				this.trendLoading.value = loading;
			}
		);
	}

	private requestTrend(
		deviceId: string,
		startDate: string,
		endDate: string
	): Promise<any> {
		return new Promise((resolve, reject) => {
			request({
				url: `/devices/${deviceId}/atlctl`,
				method: "GET",
				data: { startDate, endDate } as UTSJSONObject
			})
				.then((res) => {
					const list =
						res != null && isArray(res)
							? (res as any[]).map((item) => parse<AtlCtlTrendData>(item)!)
							: ([] as AtlCtlTrendData[]);
					const atl: number[] = [];
					const ctl: number[] = [];
					const dates: string[] = [];
					list.forEach((item) => {
						atl.push(item.atl);
						ctl.push(item.ctl);
						dates.push(item.date);
					});
					resolve({ atl: atl, ctl: ctl, dates: dates });
				})
				.catch((err) => {
					console.error("获取超量恢复趋势失败:", err);
					reject(getErrorMessage(err, "请求失败"));
				});
		});
	}

	setStatusData(data: any): void {
		if (isNull(data)) {
			return;
		}
		const statusData = parse<SuperRecoveryApiResponse>(data)!;
		this.data.value = statusData;
		this.tsb.value = statusData.tsb ?? 0;
		this.atl.value = statusData.atl ?? 0;
		this.ctl.value = statusData.ctl ?? 0;
	}

	setTrendData(data: any): void {
		if (isNull(data)) {
			return;
		}
		const trendDataResult = (data as any[]).map((item) => parse<AtlCtlTrendData>(item)!);
		this.atlTrendData.value = trendDataResult.map((item) => item.atl);
		this.ctlTrendData.value = trendDataResult.map((item) => item.ctl);
		this.trendDates.value = trendDataResult.map((item) => item.date);
	}

	clear(): void {
		this.data.value = null;
		this.tsb.value = 0;
		this.atl.value = 0;
		this.ctl.value = 0;
		this.atlTrendData.value = [];
		this.ctlTrendData.value = [];
		this.trendDates.value = [];
		this.trendLoading.value = false;
	}
}

export const recovery = new Recovery();
