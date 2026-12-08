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

/**
 * 一次补录读的会话。
 *
 * 以前这些字段是 `readVitalRange` 里的十几个局部变量，靠闭包被 `persistPage` 读写；
 * 收进一个对象后，参数传递和状态变更都在明面上。
 */
type VitalReadSession = {
	label: string;
	startSec: number;
	anchor: number;
	direction: number;
	minutes: number;
	/** 是否推进基准：只读观测、向更早读、起点晚于 B，三种情况都是 false。 */
	account: boolean;
	readOlder: boolean;
	boundDeviceId: string;
	retainResponses: boolean;
	onProgress: ((pages: number, saved: number) => void) | null;
	externalStop: (() => boolean) | null;
	// 进度
	saved: number;
	confirmed: number;
	pages: number;
	/** 已经「记账或确认」到的那一端：向更新方向是右端，向更早方向是左端。 */
	accountedUntil: number;
	lastStart: number;
	stopRead: boolean;
	// 诊断
	pageSeconds: number;
	validSeconds: number;
	invalidSeconds: number;
	startedAt: number;
	// 失败
	failure: string;
	saveOk: boolean;
	pageStalled: boolean;
};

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
		if (this.device.boundDeviceId == "")
			return this.makeVitalResult("STOPPED", "no bound device", 0, []);
		if (anchor <= startSec)
			return this.makeVitalResult("STOPPED", "read window is empty", 0, []);

		// 记账判定放在占用 GATT 任务之前：这中间只有一次读库，但它会抛，
		// 抛了就没有 finally 去 `endGattTask`，通道会一直显示为忙。
		const session = await this.createVitalReadSession(label, startSec, anchor, options);
		if (this.device.beginGattTask("vitalHistory") == false)
			return this.makeVitalResult("STOPPED", "gatt busy", 0, []);

		this.history.setDisplaySuspended(true);
		try {
			logger.info(
				"bluetooth",
				`[BOOM-HISTORY] ${label}开始: window=${formatHistorySec(startSec)}~${formatHistorySec(anchor)}, minutes=${session.minutes}, direction=${session.direction}, 记账=${session.account}`
			);
			const result = await this.readVitalPages({
				// 0x3A 的起点是「从哪一秒开始翻页」：向更新读是窗口左端，向更早读是窗口右端。
				startSec: session.readOlder ? anchor : startSec,
				direction: session.direction,
				minutes: session.minutes,
				maxPages: 0,
				timeoutMs: DEFAULT_TIMEOUT_MS,
				pageDelayMs: DEFAULT_PAGE_DELAY_MS,
				retainResponses: session.retainResponses,
				shouldStop: () => this.shouldStopVitalRead(session),
				persistPage: (response) => this.persistVitalPage(session, response)
			});
			return this.finishVitalRead(session, result);
		} catch (error) {
			logger.error("bluetooth", `[BOOM-HISTORY] ${label}异常: ${error}`);
			throw error;
		} finally {
			if (session.saved > 0) bluetoothUploader.scheduleUpload();
			this.history.setDisplaySuspended(false);
			this.device.endGattTask("vitalHistory");
		}
	}

	/* ===== 读会话 ===== */

	private async createVitalReadSession(
		label: string,
		startSec: number,
		anchor: number,
		options: VitalRangeReadOptions | null
	): Promise<VitalReadSession> {
		let direction = VITAL_READ_DIRECTION;
		let minutes = VITAL_READ_MINUTES;
		let retainResponses = false;
		let onProgress: ((pages: number, saved: number) => void) | null = null;
		let externalStop: (() => boolean) | null = null;
		let readOnly = false;
		if (options != null) {
			if (options.direction != null) direction = options.direction!;
			if (options.minutes != null && options.minutes! > 0) minutes = options.minutes!;
			if (options.retainResponses == true) retainResponses = true;
			if (options.onProgress != null) onProgress = options.onProgress!;
			if (options.shouldStop != null) externalStop = options.shouldStop!;
			if (options.readOnly == true) readOnly = true;
		}
		const readOlder = direction == VITAL_DIRECTION_OLDER;
		const currentBaseline = await historyBaseline.getBaseline();
		// `B` 只向上推进：向更早方向读的整段都在 `B` 以下，一步都不能记账。
		// 只读观测的窗口与 `B` 无关，同样一步都不记账——测试读数据不能改正式补录状态。
		const account = readOnly == false && readOlder == false && startSec <= currentBaseline;
		this.logReadMode(label, startSec, anchor, currentBaseline, readOnly, readOlder, account);
		return {
			label,
			startSec,
			anchor,
			direction,
			minutes,
			account,
			readOlder,
			boundDeviceId: this.device.boundDeviceId,
			retainResponses,
			onProgress,
			externalStop,
			saved: 0,
			confirmed: 0,
			pages: 0,
			accountedUntil: readOlder ? anchor : startSec,
			lastStart: 0,
			stopRead: false,
			pageSeconds: 0,
			validSeconds: 0,
			invalidSeconds: 0,
			startedAt: Date.now(),
			failure: "",
			saveOk: true,
			pageStalled: false
		};
	}

	private logReadMode(
		label: string,
		startSec: number,
		anchor: number,
		baseline: number,
		readOnly: boolean,
		readOlder: boolean,
		account: boolean
	): void {
		const window =
			`window=${formatHistorySec(startSec)}~${formatHistorySec(anchor)}, B=${formatHistorySec(baseline)}`;
		if (readOnly == true) {
			logger.info("bluetooth", `[BOOM-HISTORY] ${label}只读观测，不推进基准: ${window}`);
			return;
		}
		if (readOlder == true) {
			logger.info("bluetooth", `[BOOM-HISTORY] ${label}向更早读取，本轮只落库不记账: ${window}`);
			return;
		}
		if (account == false)
			logger.warn("bluetooth", `[BOOM-HISTORY] ${label}起点晚于基准，本轮只落库不记账: ${window}`);
	}

	private shouldStopVitalRead(session: VitalReadSession): boolean {
		if (session.stopRead == true) return true;
		if (this.device.boundDeviceId != session.boundDeviceId) return true;
		return session.externalStop != null && session.externalStop!();
	}

	/* ===== 单页处理 ===== */

	/**
	 * 处理一页。返回 false 表示落库失败、应停止本轮（`readVitalPages` 会转成 STOPPED）；
	 * 正常读完/确认无数据都返回 true，靠 `session.stopRead` 结束循环。
	 */
	private async persistVitalPage(
		session: VitalReadSession,
		response: VitalDataQueryResponse
	): Promise<boolean> {
		try {
			if (this.device.boundDeviceId != session.boundDeviceId)
				throw new Error("绑定设备已改变");
			if (response.startSec == 0) {
				await this.confirmNoData(session, session.anchor, "设备无数据确认");
				session.stopRead = true;
				return true;
			}
			if (this.detectPageStall(session, response) == true) return false;
			this.assertPageStructure(response);
			if (session.readOlder == false && response.startSec >= session.anchor) {
				await this.confirmNoData(session, session.anchor, "设备跳到窗口之后，按无数据收尾");
				session.stopRead = true;
				return true;
			}
			if (response.startSec > session.accountedUntil)
				await this.confirmNoData(
					session,
					Math.min(session.anchor, response.startSec),
					"设备跳过无数据段"
				);
			await this.persistPageRows(session, response);
			return true;
		} catch (error) {
			session.saveOk = false;
			session.failure = `${error}`;
			logger.error("bluetooth", `[BOOM-HISTORY] ${session.label}页面处理失败`, error);
			return false;
		}
	}

	/** 页面没有继续推进：同一页重复或往回跳，按失败停本轮。 */
	private detectPageStall(
		session: VitalReadSession,
		response: VitalDataQueryResponse
	): boolean {
		if (session.lastStart <= 0) return false;
		const stalled = session.readOlder
			? response.startSec >= session.lastStart
			: response.startSec <= session.lastStart;
		if (stalled == false) return false;
		session.pageStalled = true;
		session.failure = session.readOlder
			? "历史页面未向更早时间推进"
			: "历史页面未向更晚时间推进";
		logger.warn(
			"bluetooth",
			`[BOOM-HISTORY] ${session.label}页面停滞: previous=${formatHistorySec(session.lastStart)}, current=${formatHistorySec(response.startSec)}`
		);
		return true;
	}

	private assertPageStructure(response: VitalDataQueryResponse): void {
		if (response.n <= 0 || response.n > 2 || response.rmssdSdnn.length != response.n)
			throw new Error("历史页面结构无效");
	}

	/**
	 * 确认 `[accountedUntil, untilSec)` 这一段设备没有数据，把它记进 B。
	 *
	 * 无效秒（全 `FF`）不写 `broadcast_data`，但它们同样是「设备确认这里没有」，
	 * 所以整段仍然让 `B` 前进。若只有取到数据才算数，设备确实没记录的那一分钟
	 * 会永远不合格、`B` 永远卡死。
	 */
	private async confirmNoData(
		session: VitalReadSession,
		untilSec: number,
		reason: string
	): Promise<void> {
		if (session.account == false) return;
		await historyBaseline.advanceAccounted(untilSec, Math.floor(Date.now() / 1000));
		const span = untilSec - session.accountedUntil;
		session.confirmed += span;
		logger.info(
			"bluetooth",
			`[BOOM-HISTORY] ${session.label}${reason}: window=${formatHistorySec(session.accountedUntil)}~${formatHistorySec(untilSec)}, confirmed秒=${span}`
		);
	}

	/** 落一页 + 推进可确认范围 + 记进度。 */
	private async persistPageRows(
		session: VitalReadSession,
		response: VitalDataQueryResponse
	): Promise<void> {
		for (let i = 0; i < response.vitalData.length; i++) {
			session.pageSeconds++;
			if (response.vitalData[i].valid == true) session.validSeconds++;
			else session.invalidSeconds++;
		}
		session.saved += await this.saveVitalPage(
			response,
			session.startSec,
			session.anchor,
			session.account
		);
		session.pages++;
		if (session.onProgress != null) session.onProgress!(session.pages, session.saved);
		session.lastStart = response.startSec;

		const pageEnd = response.startSec + response.n * 60;
		if (session.readOlder == true) {
			if (response.startSec < session.accountedUntil)
				session.accountedUntil = response.startSec;
		} else if (pageEnd > session.accountedUntil) {
			session.accountedUntil = pageEnd;
		}
		session.stopRead = session.readOlder
			? session.accountedUntil <= session.startSec
			: session.accountedUntil >= session.anchor;
	}

	/* ===== 收尾 ===== */

	private finishVitalRead(
		session: VitalReadSession,
		result: VitalAutoReadResult
	): VitalAutoReadResult {
		result.savedRecords = session.saved;
		result.uploadScheduled = session.saved > 0;
		result.saveOk = session.saveOk;
		result.skippedAccounting = session.account == false;
		// 页面重复/回跳与无回复超时是不同状态，但由补录层复用同一页级失败策略。
		if (session.pageStalled == true) result.status = "PAGE_STALLED";
		if (result.status == "TIMEOUT" || result.status == "PAGE_STALLED")
			this.fillFailedWindow(session, result);
		if (
			result.status == "STOPPED" &&
			result.message == "stopped by caller" &&
			session.stopRead == true &&
			session.saveOk == true
		) {
			result.status = "DONE";
			result.message = "target window complete";
		}
		// 一页都没读到、也没走到确认分支，说明设备既没给页也没声明没数据。
		if (result.status == "DONE" && session.saved == 0 && session.confirmed == 0)
			result.message = "range read made no progress";
		if (session.failure != "") result.message = session.failure;

		logger.info(
			"bluetooth",
			`[BOOM-HISTORY] ${session.label}结束: window=${formatHistorySec(session.startSec)}~${formatHistorySec(session.anchor)}, status=${result.status}, pages=${result.pages}, 秒记录=${session.pageSeconds}, 有效秒=${session.validSeconds}, 全FF秒=${session.invalidSeconds}, 落库=${session.saved}, 已记账=${session.confirmed}s, elapsed=${Math.round((Date.now() - session.startedAt) / 1000)}s`
		);
		if (
			result.status == "TIMEOUT" ||
			result.status == "PAGE_STALLED" ||
			result.status == "SEND_FAILED" ||
			session.saveOk == false
		) {
			logger.warn(
				"bluetooth",
				`[BOOM-HISTORY] ${session.label}失败: window=${formatHistorySec(session.startSec)}~${formatHistorySec(session.anchor)}, status=${result.status}, pages=${result.pages}, message=${result.message}`
			);
		}
		return result;
	}

	/** 失败的是「最近一次收到的页之后（或之前）那一页」；首包就失败则退化成窗口靠近起点的那一页。 */
	private fillFailedWindow(session: VitalReadSession, result: VitalAutoReadResult): void {
		if (session.readOlder == true) {
			const failedTo = session.lastStart > 0 ? session.lastStart : session.anchor;
			result.failedFromSec = Math.max(session.startSec, failedTo - session.minutes * 60);
			result.failedToSec = failedTo;
			return;
		}
		const failedFrom = session.lastStart > 0 ? session.lastStart : session.startSec;
		result.failedFromSec = failedFrom;
		result.failedToSec = Math.min(session.anchor, failedFrom + session.minutes * 60);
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
			if (page >= maxPages) {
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
