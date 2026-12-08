/**
 * 生命体征补录（0x3A/0x3B）：从 B 起顺序读，每页落库并推进基准。
 */
import { formatHistorySec, historyBaseline } from "../../../bluetooth/history/baseline";
import { bluetoothDatabase } from "../../../bluetooth/database";
import {
	bluetoothUploader,
	parseVitalDataResponse,
	VITAL_DIRECTION_OLDER
} from "../../../bluetooth";
import type { VitalDataQueryResponse } from "../../../bluetooth";
import type { Device } from "../index";
import type {
	DeviceHistoryReader,
	HistoryReadStatus,
	VitalAutoReadOptions,
	VitalAutoReadResult,
	VitalRangeReadOptions
} from "./index";
import { logger } from "../../../service/logger";
import { sleepTimeout } from "../../../utils";

/** 等待一帧 0x3A/0x3B 响应的默认超时时间。 */
const DEFAULT_TIMEOUT_MS = 8000;
/** 手动/自动续读的默认最大页数兜底，防止设备异常时无限续读。 */
const DEFAULT_MAX_PAGES = 100;
/** 测试读取使用 0 表示不设总页数上限，由调用方或设备结束读取。 */
const UNLIMITED_MAX_PAGES = 0x7fffffff;
/** 连续发送 0x3B 前的短暂停顿，给设备一点处理时间。 */
const DEFAULT_PAGE_DELAY_MS = 250;

/* ===== 最近窗口生命体征补拉 ===== */
/**
 * 自动补录每页请求 2 分钟，方向固定向更新方向（`1`）：从 `B` 起顺序读，设备跳过没记录的
 * 区间直接给下一段有数据的页，所以一次连接读 `[B, stableCeiling)` 就是完整补录。
 */
const VITAL_READ_MINUTES = 2;
const VITAL_READ_DIRECTION = 1;


export class VitalReader {
	latestVitalDataResponse: VitalDataQueryResponse | null = null;
	/** 响应序号：waitForVitalResponse 的判据 */
	vitalDataResponseSeqValue: number = 0;

	private device: Device;
	private history: DeviceHistoryReader;

	constructor(history: DeviceHistoryReader) {
		this.history = history;
		this.device = history.device;
	}

	/** 丢弃一次历史超时可能留下的半包，避免污染下一段读取。 */
	resetVitalResponseState(): void {
		this.device.event.resetDataIdentifierReassembler();
	}

	/**
	 * 处理 0x3A/0x3B 响应（多帧重组由 EventHandler 完成，到这里 V 已完整）
	 */
	handleVitalData(vHex: string, t: number): void {
		const resp = parseVitalDataResponse(vHex);
		this.latestVitalDataResponse = resp;
		this.vitalDataResponseSeqValue = this.vitalDataResponseSeqValue + 1;
		if (this.history.isDisplaySuspended() == false) {
			this.history.vitalDataResponse.value = resp;
		}
		let validCount = 0;
		for (let i = 0; i < resp.vitalData.length; i++) {
			if (resp.vitalData[i].valid == true) validCount++;
		}
		logger.info(
			"bluetooth",
			`[BOOM] 生命体征响应: t=0x${t.toString(16)}, n=${resp.n}, vitalCount=${resp.vitalData.length}, validCount=${validCount}`
		);
	}

	/** 读 [fromSec, toSec)：补录入口，实现 RangeReader。 */
	async readVitalRangeForward(
		fromSec: number,
		toSec: number,
		options: VitalRangeReadOptions | null
	): Promise<VitalAutoReadResult> {
		let label = "基准补录";
		if (options != null && options.label != null) label = options.label!;
		return await this.readVitalRange(label, fromSec, toSec, options);
	}

	/**
	 * 读 [startSec, anchor)：建一次 0x3A 上下文，持续 0x3B 向新翻页。
	 *
	 * 每页落库后把可确认范围并进 B，只推到 stableCeiling；中途失败不丢已确认部分。
	 * 设备跳过区间是正常路径（关机/未佩戴），B 直接推过去。
	 *
	 * 记账前提是 startSec <= B：从更晚起点读会把 [B, startSec) 误记成已记账，
	 * 这种情况降级为「只落库不记账」。direction=0 从 anchor 往回翻，同样不记账。
	 */
	private async readVitalRange(
		label: string,
		startSec: number,
		anchor: number,
		options: VitalRangeReadOptions | null
	): Promise<VitalAutoReadResult> {
		const boundDeviceId = this.device.boundDeviceId;
		if (boundDeviceId == "") return this.makeVitalResult("STOPPED", "no bound device", 0, []);
		if (anchor <= startSec)
			return this.makeVitalResult("STOPPED", "read window is empty", 0, []);
		let retainResponses = false;
		let externalStop: (() => boolean) | null = null;
		let direction = VITAL_READ_DIRECTION;
		let minutes = VITAL_READ_MINUTES;
		let onProgress: ((pages: number, saved: number) => void) | null = null;
		if (options != null) {
			if (options.retainResponses == true) retainResponses = true;
			if (options.shouldStop != null) externalStop = options.shouldStop!;
			if (options.direction != null) direction = options.direction!;
			if (options.minutes != null && options.minutes! > 0) minutes = options.minutes!;
			if (options.onProgress != null) onProgress = options.onProgress!;
		}
		const readOlder = direction == VITAL_DIRECTION_OLDER;
		// 记账判定放在占用 GATT 任务之前：这中间只有一次读库，但它会抛，抛了就没有 finally
		// 去 `endGattTask`，通道会一直显示为忙。
		const currentBaseline = await historyBaseline.getBaseline();
		const readOnly = options != null && options.readOnly == true;
		// `B` 只向上推进：向更早方向读的整段都在 `B` 以下，一步都不能记账。
		// 只读观测的窗口与 `B` 无关，同样一步都不记账——测试读数据不能改正式补录状态。
		const account = readOnly == false && readOlder == false && startSec <= currentBaseline;
		if (readOnly == true) {
			logger.info(
				"bluetooth",
				`[BOOM-HISTORY] ${label}只读观测，不推进基准: window=${formatHistorySec(startSec)}~${formatHistorySec(anchor)}, B=${formatHistorySec(currentBaseline)}`
			);
		} else if (readOlder == true) {
			logger.info(
				"bluetooth",
				`[BOOM-HISTORY] ${label}向更早读取，本轮只落库不记账: window=${formatHistorySec(startSec)}~${formatHistorySec(anchor)}, B=${formatHistorySec(currentBaseline)}`
			);
		} else if (account == false) {
			logger.warn(
				"bluetooth",
				`[BOOM-HISTORY] ${label}起点晚于基准，本轮只落库不记账: window=${formatHistorySec(startSec)}~${formatHistorySec(anchor)}, B=${formatHistorySec(currentBaseline)}`
			);
		}
		if (this.device.beginGattTask("vitalHistory") == false)
			return this.makeVitalResult("STOPPED", "gatt busy", 0, []);
		this.history.setDisplaySuspended(true);
		let saved = 0;
		let saveOk = true;
		let stopRead = false;
		let confirmed = 0;
		let readPages = 0;
		let lastStart = 0;
		let failure = "";
		let pageStalled = false;
		/** 已经「记账或确认」到的那一端：向更新方向是右端，向更早方向是左端。 */
		let accountedUntil = readOlder == true ? anchor : startSec;
		// 页层诊断计数：累计到整段结束一并打印，逐页打印会把诊断缓冲区冲掉。
		let pageSeconds = 0;
		let validSeconds = 0;
		let invalidSeconds = 0;
		const startedAt = Date.now();
		try {
			logger.info(
				"bluetooth",
				`[BOOM-HISTORY] ${label}开始: window=${formatHistorySec(startSec)}~${formatHistorySec(anchor)}, minutes=${minutes}, direction=${direction}, 记账=${account}`
			);
			const result = await this.readVitalPages({
				// 0x3A 的起点是「从哪一秒开始翻页」：向更新读是窗口左端，向更早读是窗口右端。
				startSec: readOlder == true ? anchor : startSec,
				direction: direction,
				minutes: minutes,
				maxPages: 0,
				timeoutMs: DEFAULT_TIMEOUT_MS,
				pageDelayMs: DEFAULT_PAGE_DELAY_MS,
				retainResponses: retainResponses,
				shouldStop: () => {
					if (stopRead) return true;
					if (this.device.boundDeviceId != boundDeviceId) return true;
					return externalStop != null && externalStop!();
				},
				persistPage: async (response) => {
					try {
						if (this.device.boundDeviceId != boundDeviceId)
							throw new Error("绑定设备已改变");
						const nowSec = Math.floor(Date.now() / 1000);
						if (response.startSec == 0) {
							// 设备声明 `startSec` 之后没有更多数据：剩下整段确认无数据。
							if (account == true) {
								await historyBaseline.advanceAccounted(anchor, nowSec);
								confirmed += anchor - accountedUntil;
								logger.info(
									"bluetooth",
									`[BOOM-HISTORY] 设备无数据确认: window=${formatHistorySec(accountedUntil)}~${formatHistorySec(anchor)}, confirmed秒=${anchor - accountedUntil}`
								);
							}
							stopRead = true;
							return true;
						}
						if (lastStart > 0) {
							const stalled =
								readOlder == true
									? response.startSec >= lastStart
									: response.startSec <= lastStart;
							if (stalled) {
								pageStalled = true;
								failure =
									readOlder == true
										? "历史页面未向更早时间推进"
										: "历史页面未向更晚时间推进";
								logger.warn(
									"bluetooth",
									`[BOOM-HISTORY] ${label}页面停滞: previous=${formatHistorySec(lastStart)}, current=${formatHistorySec(response.startSec)}, 倒退=${lastStart - response.startSec}s`
								);
								return false;
							}
						}
						if (
							response.n <= 0 ||
							response.n > 2 ||
							response.rmssdSdnn.length != response.n
						)
							throw new Error("历史页面结构无效");
						if (readOlder == false && response.startSec >= anchor) {
							// 设备直接跳到窗口右端之外：`[accountedUntil, anchor)` 整段无数据。
							// 按「没返回就是没有」收尾，不当作读取失败。
							if (account == true) {
								await historyBaseline.advanceAccounted(anchor, nowSec);
								confirmed += anchor - accountedUntil;
								logger.info(
									"bluetooth",
									`[BOOM-HISTORY] 设备跳到窗口之后，按无数据收尾: page=${formatHistorySec(response.startSec)}, window=${formatHistorySec(accountedUntil)}~${formatHistorySec(anchor)}, confirmed秒=${anchor - accountedUntil}`
								);
							}
							stopRead = true;
							return true;
						}
						if (response.startSec > accountedUntil) {
							// 跳页确认：设备把没记录的这段直接略过（关机 / 未佩戴）。正常路径，
							// 不是失败——按「设备已确认无数据」记账，`B` 才能越过它继续往前。
							if (account == true) {
								await historyBaseline.advanceAccounted(
									Math.min(anchor, response.startSec),
									nowSec
								);
								confirmed += response.startSec - accountedUntil;
								logger.info(
									"bluetooth",
									`[BOOM-HISTORY] 设备跳过无数据段: ${formatHistorySec(accountedUntil)}~${formatHistorySec(response.startSec)}, confirmed秒=${response.startSec - accountedUntil}`
								);
							}
						}
						for (let i = 0; i < response.vitalData.length; i++) {
							pageSeconds++;
							if (response.vitalData[i].valid == true) validSeconds++;
							else invalidSeconds++;
						}
					saved += await this.saveVitalPage(response, startSec, anchor, account);
					readPages++;
					if (onProgress != null) onProgress(readPages, saved);
					lastStart = response.startSec;
						// 覆盖边界跟着页走：页声明的范围就是「设备回答过这一段」，哪怕整页
						// 都是全 FF 也要推进，否则下一轮又来读同一段。向更早读时页终点在
						// 起点之前，边界要取页起点。
						const pageEnd = response.startSec + response.n * 60;
						if (readOlder == true) {
							if (response.startSec < accountedUntil)
								accountedUntil = response.startSec;
						} else if (pageEnd > accountedUntil) {
							accountedUntil = pageEnd;
						}
						stopRead =
							readOlder == true ? accountedUntil <= startSec : accountedUntil >= anchor;
						return true;
					} catch (error) {
						saveOk = false;
						failure = `${error}`;
						logger.error("bluetooth", `[BOOM-HISTORY] ${label}页面处理失败`, error);
						return false;
					}
				}
			});
			result.savedRecords = saved;
			result.uploadScheduled = saved > 0;
			result.saveOk = saveOk;
			result.skippedAccounting = account == false;
			// 页面重复/回跳与无回复超时是不同状态，但由补录层复用同一页级失败策略。
			if (pageStalled == true) result.status = "PAGE_STALLED";
			if (result.status == "TIMEOUT" || result.status == "PAGE_STALLED") {
				// 失败的是「最近一次收到的页之后（或之前）那一页」；首包就失败则退化成
				// 窗口靠近起点的那一页。补录层用这个区间在日志里指出设备卡在哪一页。
				if (readOlder == true) {
					const failedTo = lastStart > 0 ? lastStart : anchor;
					result.failedFromSec = Math.max(startSec, failedTo - minutes * 60);
					result.failedToSec = failedTo;
				} else {
					const failedFrom = lastStart > 0 ? lastStart : startSec;
					result.failedFromSec = failedFrom;
					result.failedToSec = Math.min(anchor, failedFrom + minutes * 60);
				}
			}
			if (
				result.status == "STOPPED" &&
				result.message == "stopped by caller" &&
				stopRead &&
				saveOk
			) {
				result.status = "DONE";
				result.message = "target window complete";
			}
			// 一页都没读到、也没走到确认分支，说明设备既没给页也没声明没数据。
			if (result.status == "DONE" && saved == 0 && confirmed == 0)
				result.message = "range read made no progress";
			if (failure != "") result.message = failure;
			logger.info(
				"bluetooth",
				`[BOOM-HISTORY] ${label}结束: window=${formatHistorySec(startSec)}~${formatHistorySec(anchor)}, status=${result.status}, pages=${result.pages}, 秒记录=${pageSeconds}, 有效秒=${validSeconds}, 全FF秒=${invalidSeconds}, 落库=${saved}, 已记账=${confirmed}s, elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`
			);
			if (
				result.status == "TIMEOUT" ||
				result.status == "PAGE_STALLED" ||
				result.status == "SEND_FAILED" ||
				saveOk == false
			) {
				logger.warn(
					"bluetooth",
					`[BOOM-HISTORY] ${label}失败: window=${formatHistorySec(startSec)}~${formatHistorySec(anchor)}, status=${result.status}, pages=${result.pages}, message=${result.message}`
				);
			}
			return result;
		} catch (error) {
			logger.error("bluetooth", `[BOOM-HISTORY] ${label}异常: ${error}`);
			throw error;
		} finally {
			if (saved > 0) bluetoothUploader.scheduleUpload();
			this.history.setDisplaySuspended(false);
			this.device.endGattTask("vitalHistory");
		}
	}

	/**
	 * 落一页数据并记账，顺序固定：先把有效秒写进 `broadcast_data`（`uploaded=0`）留住数据，
	 * 再把该页**可确认的范围**记进 `B`（`advanceAccounted` 内部按 `stableCeiling` 封顶）。
	 *
	 * 无效秒（全 `FF`）不写 `broadcast_data`，但它们同样是「设备确认这里没有」，所以整页范围仍然
	 * 让 `B` 前进。若只有取到数据才算数，设备确实没记录的那一分钟会永远不合格、`B` 永远卡死。
	 *
	 * `account` 为 `false` 时只落库：窗口左端晚于 `B`，这段记账会越过没读过的秒。
	 */
	private async saveVitalPage(
		page: VitalDataQueryResponse,
		fromSec: number,
		toSec: number,
		account: boolean
	): Promise<number> {
		const nowSec = Math.floor(Date.now() / 1000);
		// 协议规定短页表示“这一段里只有前一部分有有效数据”：有效秒按实际返回内容落库，
		// 记账范围则必须覆盖这一页声明的完整 `n` 分钟。只按 vitalData.length 记账会把短页
		// 尾部永久留成未记账，而后续 `0x3B` 已经向更晚的页面移动，再也不会返回那一段。
		const pageEnd = page.startSec + page.n * 60;
		const statements: string[] = [];
		const values: string[] = [];
		const ids: string[] = [];
		const hrCases: string[] = [];
		const ppiCases: string[] = [];
		for (let i = 0; i < page.vitalData.length; i++) {
			const timestamp = page.startSec + i;
			const item = page.vitalData[i];
			if (item.valid == false) continue;
			if (timestamp < fromSec || timestamp >= toSec) continue;
			if (timestamp >= nowSec) continue;
			const activity = item.status & 0x07;
			values.push(`('${timestamp}',${timestamp},${item.hr},0,${item.ppi},${activity},0)`);
			ids.push(`'${timestamp}'`);
			hrCases.push(`WHEN '${timestamp}' THEN ${item.hr}`);
			ppiCases.push(`WHEN '${timestamp}' THEN ${item.ppi}`);
			// 旧版留下的占位记录（hr=255/ppi=65535）要按真实值修正并重新排队上传。
			if (item.hr != 255 || item.ppi != 65535)
				statements.push(`UPDATE broadcast_data SET hr=${item.hr},ppi=${item.ppi},uploaded=0
   WHERE id='${timestamp}' AND hr=255 AND ppi=65535`);
		}
		if (values.length > 0) {
			// 广播先落库时可能是未佩戴的 0 值；补录读到有效值要能覆盖它，否则这一秒永远是 0。
			// Android SQLite 不支持 ON CONFLICT DO UPDATE，只能先批量 UPDATE 无效行，再 INSERT OR IGNORE 补新秒。
			statements.push(
				`UPDATE broadcast_data SET hr=CASE id ${hrCases.join(" ")} ELSE hr END, ppi=CASE id ${ppiCases.join(" ")} ELSE ppi END, uploaded=0 WHERE id IN (${ids.join(",")}) AND (hr=0 OR ppi=0)`
			);
			statements.push(
				`INSERT OR IGNORE INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES ${values.join(",")}`
			);
		}
		if (statements.length > 0) {
			if ((await bluetoothDatabase.transaction(statements)) == false)
				throw new Error("历史页面落库失败");
		}
		// 整页可确认范围记账：`B` 推到页终点，右端由 `advanceAccounted` 封顶在
		// `stableCeiling`，也不越过本次读取窗口的右端。
		const pageLimit = Math.min(toSec, pageEnd);
		const accountedTo = Math.min(pageLimit, historyBaseline.stableCeiling(nowSec));
		if (account == true && accountedTo > page.startSec)
			await historyBaseline.advanceAccounted(pageLimit, nowSec);
		logger.info(
			"bluetooth",
			`[BOOM-HISTORY] 页落库: page=${formatHistorySec(page.startSec)}, 新增秒=${values.length}, 记账到=${account == true ? formatHistorySec(accountedTo) : "跳过"}`
		);
		return values.length;
	}

	/** 一次 0x3A 上下文 + 连续 0x3B：把这段窗口里的页全部读完。 */
	private async readVitalPages(
		options: VitalAutoReadOptions
	): Promise<VitalAutoReadResult> {
		let timeoutMs = DEFAULT_TIMEOUT_MS;
		if (options.timeoutMs != null) timeoutMs = options.timeoutMs;
		if (timeoutMs <= 0) timeoutMs = DEFAULT_TIMEOUT_MS;
		let maxPages = DEFAULT_MAX_PAGES;
		if (options.maxPages === 0) maxPages = UNLIMITED_MAX_PAGES;
		else if (options.maxPages != null && options.maxPages > 0) maxPages = options.maxPages;
		let pageDelayMs = DEFAULT_PAGE_DELAY_MS;
		if (options.pageDelayMs != null) pageDelayMs = options.pageDelayMs;
		if (pageDelayMs < 0) pageDelayMs = DEFAULT_PAGE_DELAY_MS;
		const responses: VitalDataQueryResponse[] = [];
		let page = 0;

		if (options.onProgress != null) {
			options.onProgress!({ phase: "0x3A", page, message: "start" });
		}
		this.device.event.resetDataIdentifierReassembler();
		let beforeSeq = this.vitalDataResponseSeqValue;
		let ok = await this.device.protocol.readVitalData({
			startSec: options.startSec,
			direction: options.direction,
			minutes: options.minutes
		});
		if (ok == false) {
			return this.makeVitalResult("SEND_FAILED", "0x3A send failed", page, responses);
		}

		while (true) {
			const response = await this.waitForVitalResponse(beforeSeq, timeoutMs);
			if (response == null) {
				return this.makeVitalResult(
					"TIMEOUT",
					"wait vital response timeout",
					page,
					responses
				);
			}

			page++;
			if (options.retainResponses != false) responses.push(response);
			if (options.persistPage != null && (await options.persistPage!(response)) == false) {
				return this.makeVitalResult("STOPPED", "page persistence failed", page, responses);
			}
			if (options.shouldStop != null && options.shouldStop!() == true) {
				return this.makeVitalResult("STOPPED", "stopped by caller", page, responses);
			}

			if (response.startSec == 0) {
				if (options.onProgress != null) {
					options.onProgress!({ phase: "done", page, message: "no-more-data" });
				}
				return this.makeVitalResult("DONE", "no more data", page, responses);
			}

			if (page >= maxPages) {
				if (options.onProgress != null) {
					options.onProgress!({ phase: "limit", page, message: "max-pages" });
				}
				return this.makeVitalResult("LIMIT", "max pages reached", page, responses);
			}

			beforeSeq = this.vitalDataResponseSeqValue;
			if (options.onProgress != null) {
				options.onProgress!({ phase: "0x3B", page, message: "continue" });
			}
			if (options.shouldStop != null && options.shouldStop!() == true) {
				return this.makeVitalResult("STOPPED", "stopped by caller", page, responses);
			}
			if (pageDelayMs > 0) {
				await sleepTimeout(pageDelayMs);
			}

			ok = await this.device.protocol.continueReadVitalData(options.minutes);
			if (ok == false) {
				return this.makeVitalResult("SEND_FAILED", "0x3B send failed", page, responses);
			}
		}
	}

	private makeVitalResult(
		status: HistoryReadStatus,
		message: string,
		pages: number,
		responses: VitalDataQueryResponse[]
	): VitalAutoReadResult {
		return {
			status,
			message,
			pages,
			responses,
			done: status == "DONE",
			stoppedByLimit: status == "LIMIT",
			savedRecords: 0,
			saveOk: true,
			skippedAccounting: false,
			uploadScheduled: false,
			failedFromSec: null,
			failedToSec: null
		};
	}

	/** 等 0x3A/0x3B 响应：vitalDataResponseSeqValue 变化即返回。 */
	private async waitForVitalResponse(
		beforeSeq: number,
		timeoutMs: number
	): Promise<VitalDataQueryResponse | null> {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			if (this.vitalDataResponseSeqValue > beforeSeq) {
				return this.latestVitalDataResponse;
			}
			await sleepTimeout(120);
		}
		return null;
	}

}
