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

export type AutonomicState = "parasympathetic" | "sympathetic" | "transition";

export type AutonomicSegment = {
	id: number;
	start: string;
	end: string;
	state: AutonomicState;
	label: string;
	duration: number; // 分钟
};

export type SleepAutonomicApiResponse = {
	segments: AutonomicSegment[];
};
