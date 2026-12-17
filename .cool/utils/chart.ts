import { assign } from "./comm";
import { dayUts } from "./day";
import type { DateValuePair } from "../types/common";

// 折线点数超过该值时默认隐藏逐点圆点，避免点阵糊成一片并降低绘制开销。
const AUTO_HIDE_SYMBOL_MIN_POINTS = 60;
// 可拖动时初始可视窗口大约容纳的点数（约对应手机画布宽度，保证一进图就有拖动空间）。
const ZOOM_VISIBLE_POINTS = 200;

function newObject(): UTSJSONObject {
	return {} as UTSJSONObject;
}

function enhanceAxis(rawAxis: UTSJSONObject, isXAxis: boolean): UTSJSONObject {
	const axis = assign(newObject(), rawAxis);
	if (isXAxis == true) {
		if (axis["axisLabel"] == null) {
			const axisLabel = newObject();
			axisLabel["color"] = "rgba(255,255,255,0.6)";
			axis["axisLabel"] = axisLabel;
		}
		if (axis["axisLine"] == null) {
			const lineStyle = newObject();
			lineStyle["color"] = "rgba(255,255,255,0.2)";
			const axisLine = newObject();
			axisLine["lineStyle"] = lineStyle;
			axis["axisLine"] = axisLine;
		}
	} else {
		const type = axis["type"] as string | null;
		if (type == null || type == "value") {
			if (axis["axisLine"] == null) {
				const axisLine = newObject();
				axisLine["show"] = false;
				axis["axisLine"] = axisLine;
			}
			if (axis["axisLabel"] == null) {
				const axisLabel = newObject();
				axisLabel["show"] = false;
				axis["axisLabel"] = axisLabel;
			}
			if (axis["splitLine"] == null) {
				const splitLine = newObject();
				splitLine["show"] = false;
				axis["splitLine"] = splitLine;
			}
		}
	}
	return axis;
}

function enhanceSeries(raw: UTSJSONObject): UTSJSONObject {
	const type = raw["type"] as string | null;
	const data = raw["data"] as any[] | null;
	const len = data != null ? data.length : 0;
	if (type != "line") {
		return raw;
	}
	const shouldHideSymbol =
		len > AUTO_HIDE_SYMBOL_MIN_POINTS && raw["showSymbol"] == null && raw["symbol"] == null;
	const lineStyleRaw = raw["lineStyle"] as UTSJSONObject | null;
	const shouldSetLineWidth = lineStyleRaw == null || lineStyleRaw["width"] == null;
	if (shouldHideSymbol == false && shouldSetLineWidth == false) {
		return raw;
	}
	const copied = assign(newObject(), raw);
	if (shouldHideSymbol == true) {
		copied["showSymbol"] = false;
	}
	if (shouldSetLineWidth == true) {
		const lineStyle = assign(newObject(), lineStyleRaw ?? newObject());
		lineStyle["width"] = 2;
		copied["lineStyle"] = lineStyle;
	}
	return copied;
}

/** 默认 grid（左右顶 0、bottom 可调、containLabel） */
export function createGrid(bottom: number = 30): UTSJSONObject {
	const grid = newObject();
	grid["left"] = 0;
	grid["right"] = 0;
	grid["top"] = 0;
	grid["bottom"] = bottom;
	grid["containLabel"] = true;
	return grid;
}

/** 类目 x 轴（颜色/轴线样式由 enhanceChartOption 补默认） */
export function createCategoryAxis(data: string[]): UTSJSONObject {
	const axis = newObject();
	axis["type"] = "category";
	axis["data"] = data;
	return axis;
}

/** 数值 y 轴（隐藏轴线/刻度/分割线由 enhanceChartOption 补默认） */
export function createValueAxis(): UTSJSONObject {
	const axis = newObject();
	axis["type"] = "value";
	return axis;
}

/** 折线面积渐变（从上到下两色） */
export function createAreaGradient(startColor: string, endColor: string): UTSJSONObject {
	const stopTop = newObject();
	stopTop["offset"] = 0;
	stopTop["color"] = startColor;
	const stopBottom = newObject();
	stopBottom["offset"] = 1;
	stopBottom["color"] = endColor;
	const colorStops: UTSJSONObject[] = [stopTop, stopBottom];
	const color = newObject();
	color["type"] = "linear";
	color["x"] = 0;
	color["y"] = 0;
	color["x2"] = 0;
	color["y2"] = 1;
	color["colorStops"] = colorStops;
	const areaStyle = newObject();
	areaStyle["color"] = color;
	return areaStyle;
}

/** 柱状图 tooltip：axis 触发 + shadow 指示 */
export function createBarTooltip(): UTSJSONObject {
	const axisPointer = newObject();
	axisPointer["type"] = "shadow";
	const tooltip = newObject();
	tooltip["trigger"] = "axis";
	tooltip["axisPointer"] = axisPointer;
	return tooltip;
}

/** 基础折线 series（名称/数据/颜色；面积渐变可选） */
export function createLineSeries(
	name: string,
	data: any[],
	color: string,
	smooth: boolean = true,
	withArea: boolean = false
): UTSJSONObject {
	const series = newObject();
	series["name"] = name;
	series["type"] = "line";
	series["data"] = data;
	series["smooth"] = smooth;
	const itemStyle = newObject();
	itemStyle["color"] = color;
	series["itemStyle"] = itemStyle;
	const lineStyle = newObject();
	lineStyle["color"] = color;
	lineStyle["width"] = 2;
	series["lineStyle"] = lineStyle;
	if (withArea == true) {
		series["areaStyle"] = createAreaGradient(`${color}4D`, `${color}00`);
	}
	return series;
}

/**
 * 图表通用配置增强：所有使用共用 chart 组件的图表都会经过这里。
 * 公共视觉属性（坐标轴、tooltip 样式、折线默认样式、可拖动）统一在这里补默认值，
 * 页面只写业务数据与差异化配置即可；不直接修改传入的 option，返回浅拷贝后的新对象。
 */
export function enhanceChartOption(option: UTSJSONObject, zoomable: boolean = true): UTSJSONObject {
	const result: UTSJSONObject = assign(newObject(), option);

	const seriesArr = result["series"] as UTSJSONObject[] | null;
	let maxPoints = 0;
	if (seriesArr != null) {
		const nextSeries: UTSJSONObject[] = [];
		for (let i = 0; i < seriesArr.length; i++) {
			const raw = seriesArr[i];
			const data = raw["data"] as any[] | null;
			const len = data != null ? data.length : 0;
			if (len > maxPoints) {
				maxPoints = len;
			}
			nextSeries.push(enhanceSeries(raw));
		}
		result["series"] = nextSeries;
	}

	if (result["grid"] == null) {
		const grid = newObject();
		grid["left"] = 0;
		grid["right"] = 0;
		grid["top"] = 0;
		grid["bottom"] = 30;
		grid["containLabel"] = true;
		result["grid"] = grid;
	}

	const rawTooltip = result["tooltip"] as UTSJSONObject | null;
	if (rawTooltip != null) {
		const tooltip = assign(newObject(), rawTooltip);
		if (tooltip["confine"] == null) {
			tooltip["confine"] = true;
		}
		if (tooltip["backgroundColor"] == null) {
			tooltip["backgroundColor"] = "rgba(0,0,0,0.8)";
		}
		if (tooltip["borderColor"] == null) {
			tooltip["borderColor"] = "#FFD700";
		}
		if (tooltip["borderWidth"] == null) {
			tooltip["borderWidth"] = 1;
		}
		if (tooltip["padding"] == null) {
			tooltip["padding"] = 10;
		}
		const rawTextStyle = tooltip["textStyle"] as UTSJSONObject | null;
		const textStyle = assign(newObject(), rawTextStyle ?? newObject());
		if (textStyle["color"] == null) {
			textStyle["color"] = "#fff";
		}
		tooltip["textStyle"] = textStyle;
		result["tooltip"] = tooltip;
	}

	const rawXAxis = result["xAxis"] as UTSJSONObject | null;
	if (rawXAxis != null) {
		result["xAxis"] = enhanceAxis(rawXAxis, true);
	}
	const rawYAxis = result["yAxis"] as UTSJSONObject | null;
	if (rawYAxis != null) {
		result["yAxis"] = enhanceAxis(rawYAxis, false);
	}

	if (zoomable == true && result["dataZoom"] == null) {
		// 拖动/缩放时关闭动画，避免每次 setOption 重播导致卡顿。
		result["animation"] = false;
		let start = 0;
		if (maxPoints > ZOOM_VISIBLE_POINTS) {
			start = Math.max(0, Math.round((1 - ZOOM_VISIBLE_POINTS / maxPoints) * 100));
		}
		const zoom = newObject();
		zoom["type"] = "inside";
		zoom["start"] = start;
		zoom["end"] = 100;
		const dataZoom: UTSJSONObject[] = [];
		dataZoom.push(zoom);
		result["dataZoom"] = dataZoom;
	}

	return result;
}

/** 时间范围选项值转天数（兼容 7/14/30/60 天各页组合，未知值回退 7） */
export function getDaysFromOption(option: string): number {
	if (option == "7d") {
		return 7;
	}
	if (option == "14d") {
		return 14;
	}
	if (option == "30d") {
		return 30;
	}
	if (option == "60d") {
		return 60;
	}
	return 7;
}

/** 生成截止 endDate 的最近 days 天日期列表（升序 YYYY-MM-DD） */
export function getDateList(endDate: string, days: number): string[] {
	const dates: string[] = [];
	for (let i = days - 1; i >= 0; i--) {
		dates.push(dayUts(endDate).subtract(i, "day").format("YYYY-MM-DD"));
	}
	return dates;
}

/** 趋势图 x 轴日期标签（MM-DD） */
export function getDateAxisData(endDate: string, days: number): string[] {
	return getDateList(endDate, days).map((date: string): string => date.slice(5));
}

/** 按日期把趋势数据对齐成 x 轴顺序的数值数组，缺失为 null */
export function getDateValueData(
	chartData: DateValuePair[],
	endDate: string,
	days: number
): (number | null)[] {
	return getDateList(endDate, days).map((date: string): number | null => {
		const item = chartData.find((chartItem: DateValuePair): boolean => {
			return chartItem.date == date;
		});
		return item?.value ?? null;
	});
}
