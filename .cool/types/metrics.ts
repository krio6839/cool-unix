import type { DateValuePair, TimeValuePair } from "./common";

export type BodyMetricsApiResponse = {
	currentData: string;
	normalRange: string;
	trendData: DateValuePair[];
	analysisText: string;
	updateTime: string;
};

export type BodyMetricsTodayApiResponse = {
	currentData: string;
	normalRange: string;
	trendData: TimeValuePair[];
	analysisText: string;
	updateTime: string;
};
