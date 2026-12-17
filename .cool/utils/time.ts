import { dayUts } from "./day";
import { isEmpty, isNumber } from "./comm";

/** 解析 "HH:mm" / "HH:mm:ss" 为从 0 点起的分钟数；空值或不足两段返回 NaN */
export function parseTimeToMinutes(timeStr: string): number {
	if (isEmpty(timeStr)) {
		return NaN;
	}
	const parts = timeStr.split(":");
	if (parts.length < 2) {
		return NaN;
	}
	const hours = parseInt(parts[0], 10);
	const minutes = parseInt(parts[1], 10);
	if (!isNumber(hours) || !isNumber(minutes)) {
		return NaN;
	}
	return hours * 60 + minutes;
}

/** 分钟数转 "HH:mm"（24 小时回绕）；非法值返回 "--" */
export function minutesToClockTime(minutes: number): string {
	if (!isNumber(minutes)) {
		return "--";
	}
	const hours = Math.floor(minutes / 60) % 24;
	const mins = minutes % 60;
	return `${hours.toString().padStart(2, "0")}:${mins.toString().padStart(2, "0")}`;
}

/** 解析时间并映射到以中午 12 点为 0 点的 24 小时循环分钟数；空值或非法返回 0 */
export function timeToMinutesFrom24(time: string): number {
	if (time === "") {
		return 0;
	}
	const parts = time.split(":");
	if (parts.length < 2) {
		return 0;
	}
	const hours = parseInt(parts[0]);
	const minutes = parseInt(parts[1]);
	if (!isNumber(hours) || !isNumber(minutes)) {
		return 0;
	}
	const min = (hours - 12) * 60 + minutes;
	if (min < 0) {
		return 1440 + min;
	}
	return min;
}

/** 计算醒来相对入睡的分钟差，跨零点自动 +1440 */
export function getWakeMinutesAfterBedtime(bedtime: string, wakeTime: string): number {
	const bedMinutes = timeToMinutesFrom24(bedtime);
	let wakeMinutes = timeToMinutesFrom24(wakeTime);
	if (wakeMinutes < bedMinutes) {
		wakeMinutes += 1440;
	}
	return wakeMinutes;
}

/** 分钟数转中文时长："5小时40分" / "2小时" / "20分钟" */
export function formatDurationMinutes(minutes: number): string {
	const hours = Math.floor(minutes / 60);
	const mins = minutes % 60;
	if (hours > 0 && mins > 0) {
		return `${hours}小时${mins}分钟`;
	}
	if (hours > 0) {
		return `${hours}小时`;
	}
	return `${mins}分钟`;
}

/** cl-select-time 等三段式时间组件要求 "HH:mm:ss"：两段补 ":00"，不足两段回退默认值 */
export function normalizeHmsTime(value: string, fallback: string): string {
	const parts = value.split(":");
	if (parts.length >= 3) {
		return value;
	}
	if (parts.length == 2) {
		return `${value}:00`;
	}
	return fallback;
}

/** 当前 Unix 秒 */
export function getNowSec(): number {
	return Math.floor(Date.now() / 1000);
}

/** Unix 秒 -> "YYYY-MM-DD HH:mm:ss"（本地时区） */
export function formatDateTimeSec(sec: number): string {
	return dayUts(new Date(sec * 1000)).format("YYYY-MM-DD HH:mm:ss");
}

/** Unix 秒 -> "YYYY-MM-DD HH:mm:ss"，非正值显示 "-"（弹窗展示口径） */
export function formatSecDateTime(sec: number): string {
	if (sec <= 0) {
		return "-";
	}
	return formatDateTimeSec(sec);
}

/** "YYYY-MM-DD HH:mm:ss" -> Unix 秒；空值/非法返回 0 */
export function parseDateTimeToSec(value: string): number {
	if (value == "") {
		return 0;
	}
	const ms = dayUts(value).valueOf();
	return Number.isNaN(ms) ? 0 : Math.floor(ms / 1000);
}
