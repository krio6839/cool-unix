/**
 * 事件读取（0x3C/0x3D）：增量读 + 去重 + 已读水位 + 睡眠落库触发。
 */
import { historyBaseline } from "../../../bluetooth/history/baseline";
import {
	BOOM_CMD,
	bluetoothUploader,
	parseEventDataHeader,
	parseLogDataList
} from "../../../bluetooth";
import type { EventDataHeaderResponse, LogDataItem } from "../../../bluetooth";
import type { Device } from "../index";
import type {
	DeviceHistoryReader,
	EventAutoReadOptions,
	EventAutoReadResult,
	HistoryReadStatus
} from "./index";
import { logger } from "../../../service/logger";
import { sleepTimeout } from "../../../utils";

/** 等待一帧 0x3C/0x3D 响应的默认超时时间。 */
const DEFAULT_TIMEOUT_MS = 8000;
/** 手动/自动续读的默认最大页数兜底，防止设备异常时无限续读。 */
const DEFAULT_MAX_PAGES = 100;
/** 测试读取使用 0 表示不设总页数上限，由调用方或设备结束读取。 */
const UNLIMITED_MAX_PAGES = 0x7fffffff;
/** 连续发送 0x3D 前的短暂停顿，给设备一点处理时间。 */
const DEFAULT_PAGE_DELAY_MS = 250;
/** 0x3D 一次续读可能连续吐多个 TLVC，收到首批后等待短暂静默再认为本次响应结束。 */
const EVENT_BATCH_SETTLE_MS = 600;
import { formatMaybeTime, logEventItems, logEventReadResult } from "./log";
import { persistSleepResultsFromEvents } from "./sleep";

export class EventReader {
	latestEventDataHeader: EventDataHeaderResponse | null = null;
	/** 事件头序号：waitForEventHeader 的判据 */
	eventDataHeaderSeqValue: number = 0;
	eventDataListRaw: LogDataItem[] = [];
	/** 事件批次序号：waitForEventBatch 的判据 */
	eventDataListSeqValue: number = 0;
	private eventGlobalSnSeen = new Map<number, boolean>();
	private eventReadActive: boolean = false;
	/** 本次增量读的已读水位；0 表示手动全量读，不过滤。 */
	private eventReadWatermark: number = 0;
	/** 过滤命中的已读序号，>0 表示已经读到水位，可以收敛。 */
	private eventReadHitSn: number = 0;

	private device: Device;
	private history: DeviceHistoryReader;

	constructor(history: DeviceHistoryReader) {
		this.history = history;
		this.device = history.device;
	}

	/**
	 * 处理 0x3C/0x3D 响应
	 * - 0x3C: 17B 头（最早/最晚 sn + ts）
	 * - 0x3D: 多条 Log_Data_t 串联
	 */
	handleEventData(vHex: string, t: number): void {
		try {
			if (this.eventReadActive == false) {
				logger.warn(
					"bluetooth",
					`[BOOM] 忽略迟到/重复事件响应: t=0x${t.toString(16)}, vBytes=${vHex.length / 2}, 当前没有活跃事件读取`
				);
				return;
			}
			logger.info(
				"bluetooth",
				`[BOOM] handleEventData enter: t=0x${t.toString(16)}, vBytes=${vHex.length / 2}`
			);
			// 文档表格把续读响应写成 0x3C，示例则是 0x3D；17B 头长度可用于兼容判断。
			if (t == BOOM_CMD.READ_EVENT_DATA_START && vHex.length == 34) {
				const header = parseEventDataHeader(vHex);
				this.latestEventDataHeader = header;
				this.eventDataHeaderSeqValue = this.eventDataHeaderSeqValue + 1;
				if (this.history.isDisplaySuspended() == false) {
					this.history.eventDataHeader.value = header;
				}
				logger.info(
					"bluetooth",
					`[BOOM] 事件头(0x3C): type=${header.type}, snRange=${header.earliestSn}~${header.latestSn}, timeRange=${header.earliestSec} ${formatMaybeTime(header.earliestSec)} ~ ${header.latestSec} ${formatMaybeTime(header.latestSec)}`
				);
			} else {
				const r = parseLogDataList(vHex, 2);
				const items = this.filterDuplicateEventItems(r.items);
				this.eventDataListSeqValue = this.eventDataListSeqValue + 1;
				logger.info(
					"bluetooth",
					`[BOOM] 事件批次解析: t=0x${t.toString(16)}, vBytes=${vHex.length / 2}, count=${r.items.length}, unique=${items.length}, nextOff=${r.nextOff}`
				);
				logEventItems("[BOOM] 事件批次明细(0x3D)", items, 12);
				if (items.length > 0) {
					this.eventDataListRaw = this.eventDataListRaw.concat(items);
					// 展示用的累积列表只保留最近 500 条，长连接/大量事件时不会只增不减。
					if (this.eventDataListRaw.length > 500) {
						this.eventDataListRaw = this.eventDataListRaw.slice(
							this.eventDataListRaw.length - 500
						);
					}
					if (this.history.isDisplaySuspended() == false) {
						this.history.eventDataList.value = this.eventDataListRaw.slice();
					}
					logger.info(
						"bluetooth",
						`[BOOM] 事件追加: count=${items.length}, total=${this.eventDataListRaw.length}`
					);
				}
			}
		} catch (e) {
			logger.error("bluetooth", "[BOOM] 事件响应解析异常:", e);
		}
	}

	private filterDuplicateEventItems(items: LogDataItem[]): LogDataItem[] {
		const result: LogDataItem[] = [];
		let watermark = this.eventReadWatermark;
		// 整批序号都小于水位：设备解绑后 globalSn 归零重来。此时不能按水位过滤，
		// 否则整批新数据会被当成已读丢掉；清水位后本批正常保留。
		if (watermark > 0) {
			let batchMaxSn = 0;
			for (let i = 0; i < items.length; i++) {
				const sn = items[i].header.globalSn;
				if (sn > batchMaxSn) batchMaxSn = sn;
			}
			if (batchMaxSn > 0 && batchMaxSn < watermark) {
				logger.info(
					"bluetooth",
					`[BOOM] 事件序号回退，重置已读水位: batchMax=${batchMaxSn}, lastRead=${watermark}`
				);
				this.eventReadWatermark = 0;
				this.eventReadHitSn = 0;
				watermark = 0;
				historyBaseline.saveEventGlobalSn(0).catch((e) => {
					logger.warn("bluetooth", "[BOOM] 重置事件已读水位失败:", e);
				});
			}
		}
		let dedupSkipped = 0;
		let skippedRead = 0;
		for (let i = 0; i < items.length; i++) {
			const globalSn = items[i].header.globalSn;
			if (globalSn > 0 && this.eventGlobalSnSeen.get(globalSn) == true) {
				dedupSkipped++;
				continue;
			}
			if (globalSn > 0) this.eventGlobalSnSeen.set(globalSn, true);
			// 已读水位：正常增量读只处理新条目。
			if (watermark > 0 && globalSn > 0 && globalSn <= watermark) {
				if (globalSn > this.eventReadHitSn) this.eventReadHitSn = globalSn;
				skippedRead++;
				continue;
			}
			result.push(items[i]);
		}
		if (dedupSkipped > 0) {
			logger.warn("bluetooth", `[BOOM] 事件批内去重: skipped=${dedupSkipped}`);
		}
		if (skippedRead > 0) {
			logger.info(
				"bluetooth",
				`[BOOM] 事件已读水位过滤: skipped=${skippedRead}, lastRead=${watermark}, maxHit=${this.eventReadHitSn}`
			);
		}
		return result;
	}

	private resetEventReadDeduplication(): void {
		this.eventGlobalSnSeen.clear();
	}

	/**
	 * 增量读事件：先 0x3C 拿头，再连续 0x3D 翻页，按 globalSn 已读水位早停。
	 *
	 * 只处理比水位更新的事件；整批都小于水位说明设备序号回退，重置水位后继续。
	 */
	async readEventDataAuto(options: EventAutoReadOptions): Promise<EventAutoReadResult> {
		if (this.device.beginGattTask("event") == false) {
			return this.makeEventResult(
				"STOPPED",
				"gatt busy",
				null,
				0,
				this.eventDataListRaw.length
			);
		}
		this.history.setDisplaySuspended(true);
		this.eventReadActive = true;
		try {
			this.resetEventReadDeduplication();
			const result = await this.readEventDataAutoInner(options);
			this.eventReadActive = false;
			if (options.persistSleepData == false) return result;
			try {
				const saved = await persistSleepResultsFromEvents(result.items);
				result.savedSleepRecords = saved;
				result.saveOk = true;
				// 保存成功后把水位推到本次读到的最大序号。倒序读取下 items[0] 即最大，
				// 但不依赖顺序，遍历取 max。只抬不降（回退重置已在读取循环里处理）。
				// persistSleepData 区分自动增量读与手动全量读：只有前者推进水位。
				if (options.persistSleepData == true && result.items.length > 0) {
					let maxSn = 0;
					for (let i = 0; i < result.items.length; i++) {
						const sn = result.items[i].header.globalSn;
						if (sn > maxSn) maxSn = sn;
					}
					const current = await historyBaseline.getEventGlobalSn();
					if (maxSn > current) await historyBaseline.saveEventGlobalSn(maxSn);
				}
				if (saved > 0 && options.uploadAfterSave != false) {
					result.uploadAttempted = true;
					result.uploadOk = await bluetoothUploader.uploadSleepData();
				}
			} catch (e) {
				result.saveOk = false;
				logger.error("bluetooth", "[BOOM] 睡眠事件保存/上传异常:", e);
			}
			return result;
		} finally {
			this.eventReadActive = false;
			this.history.setDisplaySuspended(false);
			this.device.endGattTask("event");
		}
	}

	/** 一次 0x3C 上下文 + 连续 0x3D：把这段增量读完。 */
	private async readEventDataAutoInner(
		options: EventAutoReadOptions
	): Promise<EventAutoReadResult> {
		let timeoutMs = DEFAULT_TIMEOUT_MS;
		if (options.timeoutMs != null) timeoutMs = options.timeoutMs;
		if (timeoutMs <= 0) timeoutMs = DEFAULT_TIMEOUT_MS;
		let maxPages = DEFAULT_MAX_PAGES;
		if (options.maxPages === 0) maxPages = UNLIMITED_MAX_PAGES;
		else if (options.maxPages != null && options.maxPages > 0) maxPages = options.maxPages;
		let pageDelayMs = DEFAULT_PAGE_DELAY_MS;
		if (options.pageDelayMs != null) pageDelayMs = options.pageDelayMs;
		if (pageDelayMs < 0) pageDelayMs = DEFAULT_PAGE_DELAY_MS;
		let header: EventDataHeaderResponse | null = null;
		let page = 0;
		const startListCount = this.eventDataListRaw.length;

		if (options.onProgress != null) {
			options.onProgress!({ phase: "0x3C", page, message: "start" });
		}
		this.device.event.resetDataIdentifierReassembler();
		const beforeHeaderSeq = this.eventDataHeaderSeqValue;
		let ok = await this.device.protocol.readEventData({
			type: options.type,
			startSec: options.startSec,
			endSec: options.endSec
		});
		if (ok == false) {
			return this.makeEventResult(
				"SEND_FAILED",
				"0x3C send failed",
				header,
				page,
				startListCount
			);
		}

		header = await this.waitForEventHeader(beforeHeaderSeq, timeoutMs);
		if (header == null) {
			return this.makeEventResult(
				"TIMEOUT",
				"wait event header timeout",
				header,
				page,
				startListCount
			);
		}
		if (options.onHeader != null) {
			options.onHeader!(header);
		}
		if (header.earliestSn <= 0 || header.latestSn <= 0) {
			if (options.onProgress != null) {
				options.onProgress!({ phase: "done", page, message: "empty-header" });
			}
			return this.makeEventResult("DONE", "no event data", header, page, startListCount);
		}

		// 已读到的最大 globalSn。设备倒序返回（最新在前），读到 <= 它的条目即可收敛。
		// 用序号而非时间戳作边界：这台设备时间反复归零、回拨，ts 不可信。
		// 只有自动增量读（persistSleepData=true）用水位早停；手动读取全部事件不设边界，
		// 想读多少读多少，由 shouldStop / maxPages 决定何时停。
		this.eventReadWatermark = 0;
		if (options.persistSleepData == true) {
			this.eventReadWatermark = await historyBaseline.getEventGlobalSn();
		}
		this.eventReadHitSn = 0;

		while (true) {
			if (options.shouldStop != null && options.shouldStop!() == true) {
				return this.makeEventResult(
					"STOPPED",
					"stopped by caller",
					header,
					page,
					startListCount
				);
			}

			if (page >= maxPages) {
				if (options.onProgress != null) {
					options.onProgress!({ phase: "limit", page, message: "max-pages" });
				}
				return this.makeEventResult(
					"LIMIT",
					"max pages reached",
					header,
					page,
					startListCount
				);
			}

			const beforeListSeq = this.eventDataListSeqValue;
			const beforeListCount = this.eventDataListRaw.length;
			if (options.onProgress != null) {
				options.onProgress!({ phase: "0x3D", page, message: "continue" });
			}
			if (options.shouldStop != null && options.shouldStop!() == true) {
				return this.makeEventResult(
					"STOPPED",
					"stopped by caller",
					header,
					page,
					startListCount
				);
			}
			if (pageDelayMs > 0) {
				await sleepTimeout(pageDelayMs);
			}

			ok = await this.device.protocol.continueReadEventData(options.maxCount);
			if (ok == false) {
				return this.makeEventResult(
					"SEND_FAILED",
					"0x3D send failed",
					header,
					page,
					startListCount
				);
			}

			const batchCount = await this.waitForEventBatch(
				beforeListSeq,
				beforeListCount,
				timeoutMs
			);
			if (batchCount == null) {
				return this.makeEventResult(
					"TIMEOUT",
					"wait event batch timeout",
					header,
					page,
					startListCount
				);
			}

			page++;
			const list = this.eventDataListRaw;
			const batch = list.slice(beforeListCount);
			if (options.onBatch != null) {
				options.onBatch!(batch, page);
			}

			if (options.shouldStop != null && options.shouldStop!() == true) {
				return this.makeEventResult(
					"STOPPED",
					"stopped by caller",
					header,
					page,
					startListCount
				);
			}

			// 事件按 globalSn 倒序返回（最新在前）：过滤时一旦命中已读水位，
			// 后续页只会更旧，立即收敛，不再发 0x3D。
			if (this.eventReadWatermark > 0 && this.eventReadHitSn > 0) {
				logger.info(
					"bluetooth",
					`[BOOM] 事件读取到达已读序号: page=${page}, globalSn=${this.eventReadHitSn}, lastRead=${this.eventReadWatermark}`
				);
				if (options.onProgress != null) {
					options.onProgress!({ phase: "done", page, message: "sn-reached" });
				}
				return this.makeEventResult("DONE", "sn reached", header, page, startListCount);
			}

			if (batchCount <= 0 || batchCount < options.maxCount) {
				if (options.onProgress != null) {
					options.onProgress!({ phase: "done", page, message: "no-more-data" });
				}
				return this.makeEventResult("DONE", "no more data", header, page, startListCount);
			}
		}
	}

	private makeEventResult(
		status: HistoryReadStatus,
		message: string,
		header: EventDataHeaderResponse | null,
		pages: number,
		startListCount: number
	): EventAutoReadResult {
		const items = this.eventDataListRaw.slice(startListCount);
		this.eventReadWatermark = 0;
		this.eventReadHitSn = 0;
		logEventReadResult(status, message, header, pages, items);
		return {
			status,
			message,
			header,
			pages,
			items,
			done: status == "DONE",
			stoppedByLimit: status == "LIMIT",
			savedSleepRecords: 0,
			saveOk: true,
			uploadAttempted: false,
			uploadOk: false
		};
	}
	/** 等 0x3C 头：eventDataHeaderSeqValue 变化即返回。 */
	private async waitForEventHeader(
		beforeSeq: number,
		timeoutMs: number
	): Promise<EventDataHeaderResponse | null> {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			if (this.eventDataHeaderSeqValue > beforeSeq) {
				return this.latestEventDataHeader;
			}
			await sleepTimeout(120);
		}
		return null;
	}

	/** 等 0x3D 批次：收到首批后再等 EVENT_BATCH_SETTLE_MS 静默。 */
	private async waitForEventBatch(
		beforeSeq: number,
		beforeListCount: number,
		timeoutMs: number
	): Promise<number | null> {
		const start = Date.now();
		let seenFirstBatch = false;
		let lastSeq = beforeSeq;
		let lastChangedAt = start;
		while (Date.now() - start < timeoutMs) {
			if (this.eventDataListSeqValue > lastSeq) {
				seenFirstBatch = true;
				lastSeq = this.eventDataListSeqValue;
				lastChangedAt = Date.now();
			}
			if (seenFirstBatch == true && Date.now() - lastChangedAt >= EVENT_BATCH_SETTLE_MS) {
				return this.eventDataListRaw.length - beforeListCount;
			}
			await sleepTimeout(120);
		}
		return null;
	}
}
