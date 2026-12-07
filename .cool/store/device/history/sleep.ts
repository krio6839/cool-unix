/**
 * 睡眠事件落库：从事件列表里挑出 SleepResult，转成 SleepData 存库。
 *
 * 纯转换 + 落库，不持有读取状态，也不依赖 Device。
 */
import { bluetoothDataManager, LOG_EVENT_TYPE } from "../../../bluetooth";
import type { LogDataItem, SleepData } from "../../../bluetooth";
import { logger } from "../../../service/logger";
import { getParsedNumber } from "../../../utils/parse";

export async function persistSleepResultsFromEvents(items: LogDataItem[]): Promise<number> {
	let saved = 0;
	let found = 0;
	let skipped = 0;
	const seen = new Map<number, boolean>();
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		if (item.eventType != LOG_EVENT_TYPE.SleepResult) continue;
		found++;
		if (seen.get(item.ts) == true) continue;
		seen.set(item.ts, true);
		const sleepData = toSleepData(item);
		if (sleepData == null) {
			skipped++;
			logger.warn(
				"bluetooth",
				`[BOOM] 睡眠事件跳过: ts=${item.ts}, data=${item.eventDataHex}`
			);
			continue;
		}
		// 只有 SQL 成功才计数；相同 reportTimestamp 的重复事件按幂等成功处理。
		const stored = await bluetoothDataManager.storeSleepData(sleepData);
		if (stored == true) saved++;
	}
	if (found > 0 || saved > 0 || skipped > 0) {
		logger.info(
			"bluetooth",
			`[BOOM] 睡眠事件处理完成: found=${found}, saved=${saved}, skipped=${skipped}`
		);
	}
	return saved;
}

function toSleepData(item: LogDataItem): SleepData | null {
	const parsed = item.parsedEvent;
	const sleepOnsetTime = getParsedNumber(parsed, "sleepOnsetTime");
	const awakeTime = getParsedNumber(parsed, "awakeTime");
	const lightSleepPeriod = getParsedNumber(parsed, "lightSleepPeriod");
	const deepSleepPeriod = getParsedNumber(parsed, "deepSleepPeriod");
	const otherSleepPeriod = getParsedNumber(parsed, "otherSleepPeriod");
	const heartRateRest = getParsedNumber(parsed, "heartRateRest");
	if (item.ts <= 0 || sleepOnsetTime <= awakeTime || awakeTime < 0) return null;
	return {
		reportTimestamp: item.ts,
		sleepOnsetTime,
		awakeTime,
		lightSleepPeriod,
		deepSleepPeriod,
		otherSleepPeriod,
		heartRateRest
	} as SleepData;
}
