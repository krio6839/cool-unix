/**
 * 历史/事件日志格式化。
 *
 * 纯展示逻辑，不碰设备、不碰 DB；从 history-reader 拆出，便于单测。
 */

import { LOG_EVENT_NAMES, LOG_EVENT_TYPE } from "../../../bluetooth";
import type {
	EventDataHeaderResponse,
	LogDataItem,
	VitalDataPerSecond,
	VitalDataQueryResponse
} from "../../../bluetooth";
import { logger } from "../../../service/logger";
import { getParsedNumber, getParsedString } from "../../../utils/parse";

const MAX_FORMAT_DETAIL_LINES = 260;

export function formatVitalAutoDetail(responses: VitalDataQueryResponse[]): string {
	if (responses.length == 0) return "-";
	const lines: string[] = [];
	let total = 0;
	let valid = 0;
	let stopped = false;
	for (let p = 0; p < responses.length; p++) {
		const r = responses[p];
		let pageValid = 0;
		for (let i = 0; i < r.vitalData.length; i++) {
			if (r.vitalData[i].valid == true) pageValid++;
		}
		total += r.vitalData.length;
		valid += pageValid;
		lines.push(
			`page=${p + 1} startSec=${r.startSec} ${formatMaybeTime(r.startSec)} direction=${r.direction} n=${r.n} valid=${pageValid}/${r.vitalData.length}`
		);
		for (let i = 0; i < r.rmssdSdnn.length; i++) {
			const m = r.rmssdSdnn[i];
			lines.push(
				m.valid == true
					? `  minute=${i + 1} rmssd=${m.rmssd.toFixed(2)} sdnn=${m.sdnn.toFixed(2)}`
					: `  minute=${i + 1} rmssd/sdnn=FF`
			);
		}
		for (let i = 0; i < r.vitalData.length; i++) {
			if (lines.length >= MAX_FORMAT_DETAIL_LINES) {
				stopped = true;
				break;
			}
			lines.push("  " + formatVitalSecond(r.vitalData[i], p + 1, i, r.startSec));
		}
		if (stopped == true) break;
	}
	const head = `summary pages=${responses.length} valid=${valid}/${total}`;
	if (stopped == true) {
		lines.push("... 明细过长，已截断");
	}
	return [head].concat(lines).join("\n");
}

export function formatEventAutoDetail(items: LogDataItem[]): string {
	if (items.length == 0) return "-";
	const lines: string[] = [`summary items=${items.length}`];
	for (let i = 0; i < items.length && i < MAX_FORMAT_DETAIL_LINES; i++) {
		const it = items[i];
		const typeName = LOG_EVENT_NAMES[it.eventType] ?? "?";
		lines.push(
			`#${i} sn=${it.header.sn} globalSn=${it.header.globalSn} ts=${it.ts} ${formatMaybeTime(it.ts)} tick=${it.tick} type=${it.eventType}(${typeName}) len=${it.dataLen} data=${it.eventDataHex} parsed=${formatEventParsedForDetail(it.eventType, it.parsedEvent)}`
		);
	}
	if (items.length > MAX_FORMAT_DETAIL_LINES) {
		lines.push("... 明细过长，已截断");
	}
	return lines.join("\n");
}

export function formatEventAutoBrief(items: LogDataItem[], maxLines: number): string {
	if (items.length == 0) return "-";
	let limit = maxLines;
	if (limit <= 0) limit = 20;
	const lines: string[] = [
		`summary items=${items.length}, showing=${items.length < limit ? items.length : limit}`
	];
	for (let i = 0; i < items.length && i < limit; i++) {
		const it = items[i];
		const typeName = LOG_EVENT_NAMES[it.eventType] ?? "?";
		lines.push(
			`#${i} sn=${it.header.sn} globalSn=${it.header.globalSn} ts=${it.ts} ${formatMaybeTime(it.ts)} type=${it.eventType}(${typeName}) parsed=${formatEventParsedForDetail(it.eventType, it.parsedEvent)}`
		);
	}
	if (items.length > limit) {
		lines.push("... 还有更多事件，测试页可查看完整明细");
	}
	return lines.join("\n");
}

export function logEventReadResult(
	status: string,
	message: string,
	header: EventDataHeaderResponse | null,
	pages: number,
	items: LogDataItem[]
): void {
	let headerText = "header=null";
	if (header != null) {
		headerText = `header type=${header.type}, snRange=${header.earliestSn}~${header.latestSn}, timeRange=${formatMaybeTime(header.earliestSec)}~${formatMaybeTime(header.latestSec)}`;
	}
	logger.info(
		"bluetooth",
		`[BOOM] 事件读取结果: status=${status}, message=${message}, pages=${pages}, items=${items.length}, ${headerText}`
	);
	logEventItems("[BOOM] 事件最终明细", items, 20);
}

export function logEventItems(title: string, items: LogDataItem[], maxLines: number): void {
	if (items.length == 0) {
		logger.info("bluetooth", `${title}: empty`);
		return;
	}
	let limit = maxLines;
	if (limit <= 0) limit = 10;
	const lines: string[] = [
		`${title}: count=${items.length}, showing=${items.length < limit ? items.length : limit}`
	];
	for (let i = 0; i < items.length && i < limit; i++) {
		lines.push(formatEventItemForLog(items[i], i));
	}
	if (items.length > limit) {
		lines.push(`... truncated ${items.length - limit}`);
	}
	logger.info("bluetooth", lines.join("\n"));
}

export function formatEventItemForLog(item: LogDataItem, index: number): string {
	const typeName = LOG_EVENT_NAMES[item.eventType] ?? "?";
	return `#${index} globalSn=${item.header.globalSn}, sn=${item.header.sn}, ts=${item.ts} ${formatMaybeTime(item.ts)}, tick=${item.tick}, type=${item.eventType}(${typeName}), len=${item.dataLen}, data=${item.eventDataHex}, parsed=${formatEventParsedForDetail(item.eventType, item.parsedEvent)}`;
}

export function formatEventParsedForDetail(eventType: number, parsed: UTSJSONObject): string {
	if (
		eventType == LOG_EVENT_TYPE.Text ||
		eventType == LOG_EVENT_TYPE.RemoteCmd ||
		eventType == LOG_EVENT_TYPE.SetDeviceSn
	) {
		return `text="${getParsedString(parsed, "text")}"`;
	}
	if (eventType == LOG_EVENT_TYPE.Reset) {
		return `reason=${getParsedNumber(parsed, "value")}`;
	}
	if (eventType == LOG_EVENT_TYPE.SetTime) {
		const oldSec = getParsedNumber(parsed, "oldSec");
		const newSec = getParsedNumber(parsed, "newSec");
		return `old=${oldSec} ${formatMaybeTime(oldSec)} -> new=${newSec} ${formatMaybeTime(newSec)}`;
	}
	if (eventType == LOG_EVENT_TYPE.FormatDS || eventType == LOG_EVENT_TYPE.SflashErase) {
		return `address=${getParsedNumber(parsed, "address")}`;
	}
	if (eventType == LOG_EVENT_TYPE.Wear) {
		const before = getParsedNumber(parsed, "before");
		const after = getParsedNumber(parsed, "after");
		return `wear ${before == 1 ? "佩戴" : "未佩戴"} -> ${after == 1 ? "佩戴" : "未佩戴"}`;
	}
	if (eventType == LOG_EVENT_TYPE.SleepResult) {
		const onset = getParsedNumber(parsed, "sleepOnsetTime");
		const awake = getParsedNumber(parsed, "awakeTime");
		const light = getParsedNumber(parsed, "lightSleepPeriod");
		const deep = getParsedNumber(parsed, "deepSleepPeriod");
		const other = getParsedNumber(parsed, "otherSleepPeriod");
		const heartRateRest = getParsedNumber(parsed, "heartRateRest");
		return `sleep onset=${onset} awake=${awake} light=${formatDurationSeconds(light)} deep=${formatDurationSeconds(deep)} other=${formatDurationSeconds(other)} restHr=${heartRateRest}`;
	}
	if (eventType == LOG_EVENT_TYPE.Sedentary) {
		return `threshold=${formatDurationSeconds(getParsedNumber(parsed, "thresholdSec"))}`;
	}
	if (eventType == LOG_EVENT_TYPE.SetBiometricInfo) {
		return `gender=${getParsedNumber(parsed, "gender")} weight=${(getParsedNumber(parsed, "weight") / 100).toFixed(1)}kg height=${(getParsedNumber(parsed, "height") / 100).toFixed(1)}cm age=${getParsedNumber(parsed, "age")} ppg=${getParsedNumber(parsed, "ppgPosition")} bhr=${getParsedNumber(parsed, "bhr")}`;
	}
	const text = JSON.stringify(parsed);
	if (text == null || text == "") return "{}";
	return text;
}

export function formatDurationSeconds(sec: number): string {
	if (sec <= 0) return "0s";
	const h = Math.floor(sec / 3600);
	const m = Math.floor((sec % 3600) / 60);
	const s = sec % 60;
	if (h > 0) return `${h}h${m}m${s}s`;
	if (m > 0) return `${m}m${s}s`;
	return `${s}s`;
}

export function formatMaybeTime(sec: number): string {
	if (sec <= 0) return "0";
	return new Date(sec * 1000).toLocaleString();
}

export function formatVitalSecond(
	d: VitalDataPerSecond,
	page: number,
	index: number,
	baseSec: number
): string {
	const behavior = (d.status >> 3) & 0x07;
	const activity = d.status & 0x07;
	const sec = baseSec > 0 ? baseSec + index : 0;
	return `p${page}#${index} ts=${sec} ${formatMaybeTime(sec)} hr=${d.hr} valid=${d.valid} status=${d.status} behavior=${behavior} activity=${activity} pitch=${d.pitch} acc=${d.acc} ppi=${d.ppi}`;
}
