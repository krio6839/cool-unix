export type SleepStatusApiResponse = {
	totalSleep: number;
	sleepProgress: number;
	sleepDuration: string;
	sleepQuality: number;
	suggestedSleepDuration: string;
	recoverySleepPercentage: number;
	recoverySleepDuration: string;
	avgRecoverySleepPercentage: string;
	avgRecoverySleepDuration: string;
};

export type SleepDateValuePair = {
	date: string;
	value: string;
};

export type SleepModeApiResponse = {
	bedtimes: SleepDateValuePair[];
	wakeTimes: SleepDateValuePair[];
	avgBedtime: string;
	avgWakeTime: string;
};

export type StructureTimeBase = {
	recordStart: string;
	timezone: string | null;
	durationMin: number;
};

export type StructureSummary = {
	restorativeSleepMin: number | null;
	parasympatheticH: number | null;
	stepMin: number | null;
	validWindowCount: number;
	invalidWindowCount: number;
	stateMinutes: UTSJSONObject | null;
	statePct: UTSJSONObject | null;
	parasympatheticEpisodeCount: number | null;
	parasympatheticMaxMin: number | null;
};

export type StructureCurvePoint = {
	tMin: number;
	lfHf: number | null;
	lfHfSmooth: number | null;
	state: string;
};

export type StructureSegment = {
	id: number;
	state: string;
	startMin: number;
	endMin: number;
	durationMin: number;
	windowCount: number;
	lfHfMedian: number | null;
};

export type NightStructure = {
	date: string;
	timeBase: StructureTimeBase;
	summary: StructureSummary;
	curve: StructureCurvePoint[];
	segments: StructureSegment[];
};

export type RecoveryStatusData = {
	asOf: string | null;
	stale: boolean;
	sleepStart: string | null;
	tsleepH: number | null;
	structure: NightStructure | null;
};
