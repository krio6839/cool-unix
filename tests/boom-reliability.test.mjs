import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRuntime, makeBroadcast } from "./helpers/boom-runtime.mjs";

const rows = (db, sql) =>
	db
		.prepare(sql)
		.all()
		.map((row) => ({ ...row }));
const page = (startSec, n = 2, count = n * 60) => ({
	startSec,
	direction: 0,
	n,
	rmssdSdnn: Array.from({ length: n }, () => ({ rmssd: -1, sdnn: -1 })),
	vitalData: Array.from({ length: count }, () => ({ hr: 60, ppi: 1000, valid: true }))
});
/** 4 字节小端 hex：协议里所有多字节整数都是 LE。 */
const le = (value, bytes) => {
	let hex = "";
	for (let i = 0; i < bytes; i++)
		hex += ((value >> (8 * i)) & 0xff).toString(16).padStart(2, "0");
	return hex;
};
/**
 * 按 2.1.4 拼一条 Log_Data_t。
 * 头部 4B(flag,flag2,crc8,payload_len) + sn(2) + global_sn(4) + ts(4) + tick(4)
 * + eventType(1) + dataLen(1) + eventData = 40B 固定段 + eventData。
 */
const logDataItem = (eventType, eventDataHex, { ts = 1700000000, globalSn = 0 } = {}) =>
	"a5" +
	"00" +
	"00" +
	"00" +
	le(1, 2) +
	le(globalSn, 4) +
	le(ts, 4) +
	le(0, 4) +
	eventType.toString(16).padStart(2, "0") +
	(eventDataHex.length / 2).toString(16).padStart(2, "0") +
	eventDataHex;
/** 2.1.4.2.6 LogEvent_SleepResult：六个字段全 LE，22 字节。 */
const sleepResultEvent = (options = {}) =>
	logDataItem(
		8,
		le(options.sleepOnsetTime ?? 7 * 3600, 4) +
			le(options.awakeTime ?? 1800, 4) +
			le(options.lightSleepPeriod ?? 4 * 3600, 4) +
			le(options.deepSleepPeriod ?? 2 * 3600, 4) +
			le(options.otherSleepPeriod ?? 1800, 4) +
			le(options.heartRateRest ?? 55, 2),
		options
	);
/** 0x3C 事件头：17 字节（type 1 + 四个 u32）。 */
const eventHeader = (earliestSn, latestSn) =>
	le(0, 1) + le(earliestSn, 4) + le(1700000000, 4) + le(latestSn, 4) + le(1700000000, 4);
/**
 * 0x3D 的 V 字段：首字节固定为 0，其后才是 Log_Data_t 串联
 * （状态说明.txt 表格「0x3D Byte 0: 0」）。读取端就是按 1 字节偏移解析的。
 */
const eventBatch = (...items) => "00" + items.join("");

test("vital reads do not spread callback options through Android JSON serialization", async () => {
	const source = await readFile(".cool/store/device/history/index.ts", "utf8");
	const method = source.slice(
		source.indexOf("private async readVitalRange("),
		source.indexOf("private async saveVitalPage(")
	);
	assert.equal(method.includes("...options"), false);
});

test("vital result UI calls a device short page a protocol-allowed response", async () => {
	const source = await readFile("pages/device/test.uvue", "utf8");
	assert.equal(source.includes("本段数据长度不足"), false);
	assert.equal(source.includes("设备返回短页（协议允许）"), true);
});

test("cold start retains history progress so unaccounted seconds are not reread forever", async () => {
	const source = await readFile(".cool/bluetooth/data-manager.ts", "utf8");
	const initDatabase = source.slice(
		source.indexOf("private async initDatabase()"),
		source.indexOf("private async ensureDatabaseReady()")
	);
	assert.equal(initDatabase.includes("clearHistorySessionRaw"), false);
});

test("quick vital history offers export after retaining all parsed pages", async () => {
	const source = await readFile("pages/device/test.uvue", "utf8");
	assert.equal(source.includes("exportVitalHistoryCsv"), true);
	assert.equal(source.includes("buildVitalHistoryCsv"), true);
	assert.equal(source.includes("saveCsvToDownloads"), true);
	assert.equal(source.includes("保存到下载"), true);
	assert.equal(source.includes("Download/BOOM"), true);
	assert.equal(source.includes("停止当前读取"), true);
	// 手动读取不许再走 `readVitalDataAuto` 那条旁路：它自己发 0x3A/0x3B、不落库也不记账。
	// 这里盯住手动读取函数本体：仍只认 `readVitalRangeForward` + 保留页面 + 可中断，
	// 而 0x3A 的方向/分钟作为选项透传下去，由读取器统一发命令。
	const manual = source.slice(
		source.indexOf("async function runManualHistoryRead("),
		source.indexOf("async function testVitalHistoryRange(")
	);
	assert.equal(manual.includes("readVitalRangeForward(fromSec, toSec, {"), true);
	assert.equal(manual.includes("retainResponses: true"), true);
	assert.equal(manual.includes("shouldStop: () => vitalAutoReading.value == false,"), true);
	assert.equal(manual.includes("direction: direction"), true);
	assert.equal(manual.includes("minutes: minutes"), true);
	assert.equal(manual.includes("readOnly: readOnly"), true);
	assert.equal(manual.includes("readVitalDataAuto("), false);
	assert.equal(manual.includes("reachedTarget"), false);
});

test("quick vital history advances the baseline only when linked to B", async () => {
	const source = await readFile("pages/device/test.uvue", "utf8");
	// readOnly 由调用方传入，不再写死：挂钩=记账推进 B，纯协议测试=只读。
	assert.equal(source.includes("readOnly: readOnly"), true);
	assert.equal(source.includes("挂钩读取，基准 B 已按落库推进，可保存到下载"), true);
	assert.equal(source.includes("只读读取，不推进基准 B，可保存到下载"), true);
	// 近 N 天：挂钩关掉才只读；从 B 读取固定记账；生命体征协议固定只读。
	assert.equal(source.includes("payload.linkBaseline == false\n\t);"), true);
	assert.equal(source.includes("t(\"从基准 B 读取\"),\n\t\tdirection,\n\t\t2,\n\t\tfalse"), true);
	// 旧的「起点晚于 B 降级」提示已经删掉。
	assert.equal(source.includes("起点晚于基准 B，本轮只落库不记账"), false);
	assert.equal(source.includes("result.skippedAccounting"), false);
	assert.equal(source.includes("readHistoryFromBaseline"), true);
	assert.equal(source.includes("refreshQuickBaseline"), true);
	// 近 N 天按两个开关算窗口与方向：挂钩时右端取 stableCeiling、否则取当前时间；
	// 方向开关 true=向后(1)/false=向前(0)。
	assert.equal(source.includes("payload.linkBaseline == true ? historyBaseline.stableCeiling(nowSec) : nowSec"), true);
	assert.equal(source.includes("const direction = payload.forward == true ? 1 : 0"), true);
	// 读取中要有实时进度：逐页回调刷新页数/秒数与状态文案，用户看得到在动。
	assert.equal(source.includes("onProgress: (pages: number, saved: number): void"), true);
	assert.equal(source.includes("quickHistoryPages.value = pages"), true);
	assert.equal(source.includes("读取中"), true);
});

test("quick history popup shows an in-progress banner while busy", async () => {
	const source = await readFile("pages/device/components/HistoryQuickReadPopup.uvue", "utf8");
	assert.equal(source.includes('v-if="props.busy"'), true);
	assert.equal(source.includes("reading-banner"), true);
	assert.equal(source.includes("<cl-loading>"), true);
	assert.equal(source.includes("正在读取设备历史，逐页落库中"), true);
});

test("quick history popup has both switches defaulting to linked and forward", async () => {
	const source = await readFile("pages/device/components/HistoryQuickReadPopup.uvue", "utf8");
	assert.equal(source.includes("<cl-switch v-model=\"linkBaseline\">"), true);
	assert.equal(source.includes("<cl-switch v-model=\"forward\">"), true);
	assert.equal(source.includes("ref<boolean>(true)"), true);
	assert.equal(source.includes("makePayload(days)"), true);
});

test("Android CSV export writes into the public Download/BOOM directory", async () => {
	const source = await readFile(
		"uni_modules/boom-csv-saver/utssdk/app-android/index.uts",
		"utf8"
	);
	assert.equal(source.includes("MediaStore.Downloads.EXTERNAL_CONTENT_URI"), true);
	assert.equal(source.includes('Environment.DIRECTORY_DOWNLOADS + "/BOOM"'), true);
});

test("history repair has one independent popup entry", async () => {
	const popup = await readFile("pages/device/components/DataDiagnosticsPopup.uvue", "utf8");
	const page = await readFile("pages/device/test.uvue", "utf8");
	assert.equal(popup.includes("loadHistoryGaps"), false);
	assert.equal(popup.includes("repair-history-gap"), false);
	assert.equal(popup.includes("补此缺口"), false);
	assert.equal(page.includes("repairHistoryWindow"), true);
	assert.equal(page.includes("@repair="), true);
	assert.equal(page.includes("HistoryRepairPopup"), true);
	const repairPopup = await readFile("pages/device/components/HistoryRepairPopup.uvue", "utf8");
	// 补录永远读 `[B, stableCeiling)` 一整段，所以弹窗里没有「组」这一层。
	assert.equal(repairPopup.includes("读取窗口"), true);
	assert.equal(repairPopup.includes("补录整段"), true);
	assert.equal(repairPopup.includes("缺口组"), false);
	assert.equal(repairPopup.includes("实际待补"), false);
	// 窗口是推算出来的，没有游标、重试时间这些任务态字段。
	assert.equal(repairPopup.includes("当前游标"), false);
	assert.equal(repairPopup.includes("下次重试"), false);
	assert.equal(repairPopup.includes("watch(revision"), true);
	assert.equal(repairPopup.includes("scheduleVisibleRefresh"), false);
});

test("test page exposes six independent full-height popup entry points", async () => {
	const source = await readFile("pages/device/test.uvue", "utf8");
	for (const name of [
		"HistoryQuickReadPopup",
		"HistoryRepairPopup",
		"VitalProtocolPopup",
		"EventProtocolPopup",
		"DeviceControlPopup",
		"DataDiagnosticsPopup"
	]) {
		assert.equal(source.includes(`<${name}`), true, `${name} is mounted`);
	}
	assert.equal(source.includes("历史读取与协议调试"), false);
	assert.equal(source.includes("<DatabaseTestPopup"), false);
	for (const key of ["quick", "repair", "vital", "event", "control", "diagnostics"]) {
		assert.equal(source.includes(`key: "${key}"`), true, `entry: ${key}`);
	}
	assert.equal(source.includes('v-for="entry in testEntries"'), true);
	assert.equal(source.includes('@tap="openTestEntry(entry.key)"'), true);
	for (const binding of [
		'@read-range="testVitalHistoryRange"',
		'@read-from-baseline="readHistoryFromBaseline"',
		'@stop="stopVitalAutoRead"',
		'@export="exportVitalHistoryCsv"',
		'@repair="repairHistoryWindow"',
		'@submit="submitVitalFromPopup"',
		'@submit="submitEventFromPopup"',
		'@command="runDeviceCommand"',
		'@submit-form="submitDeviceForm"'
	]) {
		assert.equal(source.includes(binding), true, binding);
	}
	assert.equal(source.includes("DataDiagnosticsPopup"), true);
});

test("six popup components keep their responsibilities and bottom full-height presentation", async () => {
	const expectations = {
		HistoryQuickReadPopup: ["read-range", "read-from-baseline", "stop", "export"],
		HistoryRepairPopup: ["repairWindow", "historyBaseline.snapshot", "scheduleOpenRefresh"],
		VitalProtocolPopup: ["0x3A", "0x3B", "cl-select-date", "协议秒", "directionOptions", "minutesOptions"],
		EventProtocolPopup: ["0x3C", "0x3D", "cl-select-date", "协议秒"],
		DeviceControlPopup: ["disconnect", "restore", "clear-error"],
		DataDiagnosticsPopup: ["upload"]
	};
	for (const [name, markers] of Object.entries(expectations)) {
		const source = await readFile(`pages/device/components/${name}.uvue`, "utf8");
		assert.match(source, /direction=\"bottom\"/);
		assert.match(source, /:size=\"/);
		for (const marker of markers)
			assert.equal(source.includes(marker), true, `${name}: ${marker}`);
	}
});

test("automatic history repair plans from the baseline cursor, not a task queue", async () => {
	// 节奏只有一个决策点：心跳。分类与推进在设备心跳里决定读不读，
	// 真正的读取在 history-repair.ts，两者都不再属于一个「sync」模块。
	const tick = await readFile(".cool/store/device/device-tick.ts", "utf8");
	const repair = await readFile(".cool/store/device/history/repair.ts", "utf8");
	assert.equal(tick.includes("historyBaseline.classify("), true);
	// `classify()` 一次同时推进两个游标，所以「基准」直接取它返回的 `baselineAfter`：
	// 再单独推一次基准就成了一次 tick 里两个写入者。
	assert.equal(tick.includes("classified.baselineAfter"), true);
	assert.equal(tick.includes("advanceBaseline"), false);
	assert.equal(repair.includes("readVitalRangeForward("), true);
	assert.equal(tick.includes("lastCheckAt.value = Date.now()"), true);
	// 待补的秒不再被枚举成一张清单：读取永远是一整段窗口。
	assert.equal(tick.includes("listRepairGaps"), false);
	assert.equal(repair.includes("listRepairGaps"), false);
	// 老的任务表规划路径不应再出现。
	assert.equal(repair.includes("historyProgress"), false);
	assert.equal(repair.includes("groupHistoryTasksForRead"), false);
	assert.equal(repair.includes("readVitalTaskGroup"), false);
	// 旧的 sync 模块整体删除，不留兼容层。
	await assert.rejects(readFile(".cool/store/device/sync.ts", "utf8"));
});

test("one tick does classification and upload in a fixed order", async (t) => {
	const r = await createRuntime(t);
	const now = Math.floor(Date.now() / 1000);
	const order = [];
	r.db.exec(`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec) VALUES (1,${now - 300})`);
	// 本地 PPI 覆盖 [B, ceiling)：判定会把它整段记进 ready，`B` 因此推到右端。
	const values = [];
	for (let second = now - 300; second < now - 10; second++)
		values.push(`('${second}',${second},0,0,0,0,0)`);
	r.db.exec(`INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES ${values.join(",")}`);

	const tick = new r.DeviceTick({ boundDeviceId: "device", biometric: { info: { value: null }, read() {} }, profile: { readInfo() {} } });
	const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
	tick.device.scheduler = {
		enqueueHistoryRepair() {
			order.push("connect");
		},
		requestFlush() {},
		enqueueEventBackfill: () => false
	};
	// 记录两步的先后：判定 → 上传。推进基准不再是独立一步，它就在 `classify()` 里面。
	const realClassify = baseline.classify.bind(baseline);
	baseline.classify = async (nowSec, knownBaseline) => {
		order.push("classify");
		return realClassify(nowSec, knownBaseline);
	};
	const realUpload = r.uploader.uploadPpiData.bind(r.uploader);
	r.uploader.uploadPpiData = async () => {
		order.push("upload");
		return realUpload();
	};

	await tick.runTick("timer");

	// 判定先于上传：上传依据是本地的 broadcast_data，判定不被上传结果影响。
	assert.deepEqual(order, ["classify", "upload"]);
	assert.equal(tick.lastError.value, "");
	assert.equal(tick.lastCheckAt.value > 0, true);
	// 判定确实发生了：合格的秒被吸收进 `B`，追到 `stableCeiling`。
	assert.equal(await baseline.getBaseline(), now - 10);
	// 待补为 0 就不入队连接——落后量只搭顺风车，不制造连接。
	assert.equal(order.includes("connect"), false);
});

test("one tick reads the baseline once and classifies a single window", async (t) => {
	// 一次 tick 里 `B` 是一个值：`runTick` 开头读一次，分类与连接闸门共用它，作为参数
	// 一路传下去。重读不但浪费，断网时每次重读都是一个新的异常点（`getBaseline()`
	// 读失败会抛），会让一轮心跳从来没跑到上传。
	const r = await createRuntime(t);
	const now = Math.floor(Date.now() / 1000);
	const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
	const from = now - 300;
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,${from},${from})`
	);
	// 本地 PPI 覆盖整个窗口：判定会把它整段记进 ready，`B` 一步推到 `stableCeiling`。
	const values = [];
	for (let second = from; second < now - 10; second++)
		values.push(`('${second}',${second},0,0,0,0,0)`);
	r.db.exec(`INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES ${values.join(",")}`);
	const counts = { getBaseline: 0 };
	const original = baseline.getBaseline.bind(baseline);
	baseline.getBaseline = async (...args) => {
		counts.getBaseline += 1;
		return original(...args);
	};
	const tick = new r.DeviceTick({
		boundDeviceId: "device",
		biometric: { info: { value: null }, read() {} }, profile: { readInfo() {} },
		broadcast: { getBroadcastAgeMs: () => 0 },
		presence: { canAttemptConnect: () => true, isAbsent: () => false },
		scheduler: { enqueueHistoryRepair() {}, requestFlush() {}, enqueueEventBackfill: () => false }
	});
	await tick.runTick("timer");
	assert.equal(tick.lastError.value, "");
	assert.equal(counts.getBaseline, 1);
	// 一次判到底：`B` 直接落到窗口右端，不靠循环反复扫描。
	assert.equal(await baseline.getBaseline(), now - 10);
});

test("poke is rate-limited to one tick per minute and never re-enters", async (t) => {
	const r = await createRuntime(t);
	// 用真实的 `runTick`：限流与重入守卫都在它内部，绕开它测的就不是被测对象了。
	const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
	let classifyRuns = 0;
	let concurrent = 0;
	let maxConcurrent = 0;
	const realClassify = baseline.classify.bind(baseline);
	baseline.classify = async (nowSec) => {
		classifyRuns++;
		concurrent++;
		maxConcurrent = Math.max(maxConcurrent, concurrent);
		await new Promise(setImmediate);
		concurrent--;
		return realClassify(nowSec);
	};
	const tick = new r.DeviceTick({ boundDeviceId: "device", biometric: { info: { value: null }, read() {} }, profile: { readInfo() {} } });
	// 一轮 tick 必然以 classify 开头，所以它的调用次数就是 tick 的轮数。
	tick.poke("broadcast");
	tick.poke("broadcast");
	tick.poke("timer");
	await new Promise(setImmediate);
	await new Promise(setImmediate);
	assert.equal(classifyRuns, 1);
	// 一轮还没结束时重入直接返回，两轮不会交错。
	assert.equal(maxConcurrent, 1);
	// 节流窗口过去后才再跑一轮。
	tick.lastTickAt = Date.now() - 61000;
	tick.poke("timer");
	await new Promise(setImmediate);
	await new Promise(setImmediate);
	assert.equal(classifyRuns, 2);
});

test("a stalled connection reason is logged at most once per connect interval", async (t) => {
	const r = await createRuntime(t);
	const tick = new r.DeviceTick({
		boundDeviceId: "device",
		biometric: { info: { value: null }, read() {} }, profile: { readInfo() {} },
		broadcast: { getBroadcastAgeMs: () => 0 },
		// presence 跟随 broadcast 的动态值：测试会在中途改 getBroadcastAgeMs 模拟离场。
		presence: {
			canAttemptConnect: () => tick.device.broadcast.getBroadcastAgeMs() < 60 * 1000,
			isAbsent: () => tick.device.broadcast.getBroadcastAgeMs() >= 60 * 1000
		},
		scheduler: { enqueueHistoryRepair() {}, requestFlush() {}, enqueueEventBackfill: () => false }
	});
	const nowSec = Math.floor(Date.now() / 1000);
	/** 日志桩把 `logger.info(tag, text)` 记成 `{ level, items }`，取 `items[1]` 就是正文。 */
	const stalls = () =>
		r.logs.filter((entry) => entry.items.some((item) => `${item}`.includes("基准停驻")));

	// 落后 20s：没过 300s 门槛，连续五轮都会走到同一条「基准停驻」。
	for (let i = 0; i < 5; i++) await tick.maybeConnect(nowSec, nowSec - 20);
	assert.equal(stalls().length, 1);
	// 原因变化（门槛 → 不在场）不吃限流：这一行是排查「设备关机 vs 门槛拦住」的分界。
	tick.device.broadcast.getBroadcastAgeMs = () => 6 * 60 * 1000;
	await tick.maybeConnect(nowSec, nowSec - 400);
	assert.equal(stalls().length, 2);
	assert.match(`${stalls()[1].items[1]}`, /判定设备不在场/);
	// 同一个原因继续每轮出现时不再重复打，避免每天 1440 行灌满 1000 条缓冲。
	for (let i = 0; i < 5; i++) await tick.maybeConnect(nowSec, nowSec - 400);
	assert.equal(stalls().length, 2);
});

test("broadcast only stores frames and pokes the tick, with no minute concept left", async () => {
	const broadcast = await readFile(".cool/store/device/broadcast/index.ts", "utf8");
	assert.equal(broadcast.includes("tick.poke("), true);
	// 采集层不认识「整分钟」：旧的主触发在广播里叫 uploadCompletedMinuteIfCrossed。
	assert.equal(broadcast.includes("uploadCompletedMinuteIfCrossed"), false);
	assert.equal(broadcast.includes("onMinuteCompleted"), false);
	assert.equal(/Minute(Sec|Boundary)/.test(broadcast), false);
});

test("a connection has no duration budget and does nothing special about its own hole", async () => {
	const scheduler = await readFile(".cool/store/device/gatt-scheduler.ts", "utf8");
	const tick = await readFile(".cool/store/device/device-tick.ts", "utf8");
	const repair = await readFile(".cool/store/device/history/repair.ts", "utf8");
	const connection = await readFile(".cool/store/device/connection.ts", "utf8");
	// 连接不设时长上限：单次预算存在时，它留下的空洞会被反复转交给下一次连接。
	assert.equal(scheduler.includes("GATT_FLUSH_BUDGET_MS"), false);
	assert.equal(tick.includes("HISTORY_AUTO_BACKLOG_INTERVAL_MS"), false);
	// 连接留下的未记账秒由下一次连接顺带补掉（方案 9.2/9.3）。
	// 所以没有任何「识别连接空洞」的机制：不记录起点、不读尾巴、不判定接续。
	assert.equal(connection.includes("ConnectionHole"), false);
	assert.equal(scheduler.includes("readConnectionTailHoleBeforeDisconnect"), false);
	assert.equal(scheduler.includes("readVitalTailHole"), false);
	assert.equal(repair.includes("markBroadcastResume"), false);
	assert.equal(repair.includes("onBoundBroadcastFrame"), false);
});

test("history repair popup still maps a no-data read result to readable text", async () => {
	const reader = await readFile(".cool/store/device/history/vital.ts", "utf8");
	const page = await readFile("pages/device/test.uvue", "utf8");
	// 设备返回段早于目标窗口按“没有数据”收尾，不再是一种失败文案。
	assert.equal(reader.includes("device history page earlier than target"), false);
	assert.equal(page.includes("设备返回页面早于目标范围"), false);
	assert.equal(page.includes("读取完成：设备未返回有效生命体征"), true);
	assert.equal(page.includes("historyReadResultText"), true);
	assert.equal(page.includes('return result.saveOk && result.status == "DONE"'), true);
	// GATT 任务名与取模常量都不再挂着旧的「缺口」叫法。
	assert.equal(reader.includes('"vitalHistory"'), true);
	assert.equal(reader.includes('"vitalGap"'), false);
	assert.equal(reader.includes("VITAL_GAP_READ"), false);
});
test("a manual repair refreshes the panel instead of leaving a stale card", async () => {
	const page = await readFile("pages/device/test.uvue", "utf8");
	// 手动补录绕过 sync，不会更新 lastHistorySyncAt，必须自己抬一次版本。
	assert.equal(page.includes("manualHistoryRevision.value = Date.now()"), true);
	assert.equal(page.includes("manualAt > latest ? manualAt : latest"), true);
});

test("a window the device has no data for is accounted instead of retried forever", async (t) => {
	const r = await createRuntime(t);
	const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
	// 补数据只依赖一个「能按一段时间顺序读」的 reader，因此可以配假 reader 独立跑，
	// 不需要构造整个设备栈（history-repair.ts 不 import Device）。
	const attempted = [];
	const now = Math.floor(Date.now() / 1000);
	const from = now - 900;
	const to = now - 10;
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,${from},${to})`
	);
	// 设备整段都没有记录：读到的东西是 0 秒，但窗口本身被确认过，必须整段记账，
	// 否则 `B` 永远卡在这里、每次连接都从同一个起点重读。
	const reader = {
		async readVitalRangeForward(fromSec, toSec) {
			attempted.push([fromSec, toSec]);
			// 设备整段都没给页，但窗口本身被确认过：读取链路按「设备已确认无数据」
			// 把 `B` 推到窗口右端，读取层与真实实现走同一个入口。
			await baseline.advanceAccounted(toSec, Math.floor(Date.now() / 1000));
			return {
				status: "DONE",
				message: "target window complete",
				pages: 1,
				savedRecords: 0,
				saveOk: true
			};
		}
	};

	const stopReason = await r.historyRepair.repairFromBaseline(reader);
	assert.equal(attempted.length, 1);
	assert.equal(attempted[0][0], from);
	assert.equal(stopReason, "COMPLETE");
	assert.equal(await baseline.getBaseline(), attempted[0][1]);
});

test("a stopped read is not reported as success and does not move the baseline", async (t) => {
	const r = await createRuntime(t);
	const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
	const now = Math.floor(Date.now() / 1000);
	const from = now - 900;
	const to = now - 10;
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,${from},${to})`
	);
	const attempted = [];
	const reader = {
		async readVitalRangeForward(fromSec) {
			attempted.push(fromSec);
			return {
				status: "STOPPED",
				message: "gatt busy",
				pages: 0,
				savedRecords: 0,
				saveOk: true
			};
		}
	};

	await r.historyRepair.repairFromBaseline(reader);
	assert.deepEqual(attempted, [from]);
	// 一段窗口就是一次连接的全部工作量：停了就没有别的可继续，`B` 原地不动。
	const summary = r.logs
		.map((entry) => entry.items.join(" "))
		.find((line) => line.includes("[BOOM-HISTORY] 补录结束"));
	assert.match(summary, /ok=false/);
	assert.equal(await baseline.getBaseline(), from);
});

test("DONE without accounting the whole window is not success", async (t) => {
	const r = await createRuntime(t);
	const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
	const now = Math.floor(Date.now() / 1000);
	const from = now - 900;
	const to = now - 10;
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,${from},${to})`
	);
	const attempted = [];
	const reader = {
		async readVitalRangeForward(fromSec) {
			attempted.push(fromSec);
			// 模拟固件提前给出 DONE，但没有把当前窗口完整记账。
			return {
				status: "DONE",
				message: "range read made no progress",
				pages: 1,
				savedRecords: 0,
				saveOk: true
			};
		}
	};

	await r.historyRepair.repairFromBaseline(reader);
	assert.deepEqual(attempted, [from]);
	const summary = r.logs
		.map((entry) => entry.items.join(" "))
		.find((line) => line.includes("[BOOM-HISTORY] 补录结束"));
	assert.match(summary, /ok=false/);
	assert.equal(await baseline.getBaseline(), from);
});

test("a failed repair cannot look like baseline progress just because the retention window moved", async (t) => {
	const r = await createRuntime(t);
	const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
	const now = Math.floor(Date.now() / 1000);
	const start = now - 30 * 24 * 60 * 60;
	r.db.exec(`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec) VALUES (1,${start})`);
	const reader = {
		resetVitalResponseState() {},
		async readVitalRangeForward() {
			r.dateOffsetMs += 8000;
			return {
				status: "TIMEOUT",
				message: "wait vital response timeout",
				pages: 0,
				savedRecords: 0,
				saveOk: true
			};
		}
	};

	await r.historyRepair.repairFromBaseline(reader);
	assert.equal(await baseline.getBaseline(), start);
	const summary = r.logs
		.map((entry) => entry.items.join(" "))
		.find((line) => line.includes("[BOOM-HISTORY] 补录结束"));
	assert.match(summary, /本段推进=0s/);
});

test("data diagnostics popup only shows database views, logs live in archived files", async () => {
	const source = await readFile("pages/device/components/DataDiagnosticsPopup.uvue", "utf8");
	// 日志只在 Download/BOOM/logs 的 txt 里看：App 内不再渲染日志列表，也不提供复制/导出。
	assert.equal(source.includes("getLogsAsync"), false);
	assert.equal(source.includes("诊断日志"), false);
	assert.equal(source.includes("log-card"), false);
	assert.equal(source.includes("uni.setClipboardData"), false);
	assert.equal(source.includes("saveCsvToDownloads"), false);
});

test("protocol popups select human-readable time and submit Unix seconds", async () => {
	for (const name of ["VitalProtocolPopup", "EventProtocolPopup"]) {
		const source = await readFile(`pages/device/components/${name}.uvue`, "utf8");
		assert.equal(source.includes('type="second"'), true, `${name}: second picker`);
		assert.equal(source.includes("parseDateTimeToSec"), true, `${name}: Unix-second conversion`);
		assert.equal(source.includes("时间戳')"), false, `${name}: no manual timestamp input`);
	}
});

test("event popup crosses the native component boundary with scalar display props", async () => {
	const page = await readFile("pages/device/test.uvue", "utf8");
	const popup = await readFile("pages/device/components/EventProtocolPopup.uvue", "utf8");
	assert.equal(page.includes(':event-text="eventText"'), false);
	assert.equal(page.includes(':event-header="eventHeaderText"'), true);
	assert.equal(page.includes(':event-count="eventCountText"'), true);
	assert.equal(page.includes(':event-items="eventItemsText"'), true);
	assert.equal(popup.includes("props.eventText"), false);
	assert.equal(popup.includes("props.eventHeader"), true);
});

test("protocol popups declare typed emit payloads so the page receives typed objects", async () => {
	// 对象字面量直传 emit 会被编组成 UTSJSONObject，父页面强类型入参收下它就会抛
	// IllegalArgumentException；载荷必须先在弹窗侧声明类型再 emit。
	const popups = {
		VitalProtocolPopup: ["VitalPopupPayload", "submitVitalFromPopup", "VitalPopupPayload"],
		EventProtocolPopup: ["EventPopupPayload", "submitEventFromPopup", "EventPopupPayload"],
		DeviceControlPopup: ["DevicePopupPayload", "submitDeviceForm", "DevicePopupPayload"]
	};
	for (const [name, [payloadType, handler]] of Object.entries(popups)) {
		const source = await readFile(`pages/device/components/${name}.uvue`, "utf8");
		assert.equal(source.includes(`const emit = defineEmits<{`), true, `${name}: typed emits`);
		assert.equal(source.includes(`payload: ${payloadType}`), true, `${name}: typed payload`);
		assert.equal(
			source.includes(`const payload: ${payloadType} = {`),
			true,
			`${name}: typed local`
		);
		assert.match(source, /emit\("[a-z-]+", payload\)/, `${name}: emits the typed local`);
		// 对象字面量不得再直接进 emit。
		assert.equal(/emit\("[a-z-]+",\s*\{/.test(source), false, `${name}: no inline object emit`);
		const page = await readFile("pages/device/test.uvue", "utf8");
		assert.equal(page.includes(handler), true, `${name}: ${handler} still wired`);
	}
});

test("a history repair uses one continuous 0x3A/0x3B reader", async () => {
	const page = await readFile("pages/device/test.uvue", "utf8");
	const reader = await readFile(".cool/store/device/history/vital.ts", "utf8");
	assert.equal(page.includes("readVitalRangeForward("), true);
	assert.equal(reader.includes("readVitalRangeForward("), true);
	// 一整段窗口只建立一次 0x3A 上下文，之后连续 0x3B。
	assert.equal(reader.includes("private async readVitalRange("), true);
	// 逐段读取的旧编排不再存在。
	assert.equal(reader.includes("readVitalGapGroup"), false);
});

test("a valid all-zero broadcast second enters the PPI upload queue with activity", async (t) => {
	const r = await createRuntime(t);
	assert.ok(
		(await r.manager.storeBroadcastSecond({
			broadcast: makeBroadcast({ utc: 12345, activity: 2 }),
			rssi: -60,
			deviceId: "AA:BB"
		})) != null
	);
	assert.deepEqual(rows(r.db, "SELECT timestamp,hr,spo2,ppi,activity,uploaded FROM broadcast_data"), [
		{ timestamp: 12345, hr: 0, spo2: 0, ppi: 0, activity: 2, uploaded: 0 }
	]);
});

test("the stored activity of each second is what gets uploaded", async (t) => {
	const r = await createRuntime(t);
	r.db.exec(
		"INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,steps_everyday,calorie_everyday,uploaded) VALUES ('1',1,60,980,1000,3,120,3450,0),('2',2,61,981,1001,6,180,5200,0)"
	);
	assert.equal(await r.uploader.uploadPpiData(), true);
	const post = r.posts.find((item) => item.url.indexOf("/ppi") >= 0);
	assert.deepEqual(post.data.datas.map((item) => item.activity), [3, 6]);
	// 步数/卡路里是当日累计值，逐秒上报时原样随每秒带出，口径同 spo2/ppi。
	assert.deepEqual(post.data.datas.map((item) => item.steps), [120, 180]);
	assert.deepEqual(post.data.datas.map((item) => item.calorie), [3450, 5200]);
});

test("a stale broadcast_data schema without activity is dropped instead of migrated", async (t) => {
	const r = await createRuntime(t);
	r.db.exec("DROP TABLE broadcast_data");
	r.db.exec(`CREATE TABLE broadcast_data (
		id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, hr INTEGER NOT NULL,
		spo2 INTEGER NOT NULL, ppi INTEGER NOT NULL, uploaded INTEGER DEFAULT 0)`);
	r.db.exec("INSERT INTO broadcast_data VALUES ('old',123,60,980,1000,1)");
	await r.database.close();
	await r.database.open();
	// 缺 activity 的行构造不出上传报文，也不做列对列搬运：整表重建，旧行不留。
	assert.deepEqual(rows(r.db, "SELECT id FROM broadcast_data"), []);
	assert.equal(
		r.db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('broadcast_data') WHERE name='activity' AND \"notnull\"=1").get().n,
		1
	);
	r.db.exec(
		"INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES ('fresh',200,60,980,1000,2,0)"
	);
	assert.deepEqual(rows(r.db, "SELECT id,activity FROM broadcast_data"), [{ id: "fresh", activity: 2 }]);
});
test("broadcast persistence keeps raw values even when display validity is false", async () => {
	const source = await readFile(".cool/bluetooth/data-manager.ts", "utf8");
	const method = source.slice(
		source.indexOf("async storeBroadcastSecond("),
		source.indexOf("private buildBroadcastRecord")
	);
	// 落库只认设备原始值：hr / spo2 / ppi 的「有效位」只影响展示，不能在这一层折算或清零。
	assert.equal(method.includes("${r.hr}"), true);
	assert.equal(method.includes("${r.spo2}"), true);
	assert.equal(method.includes("${r.ppi}"), true);
	assert.equal(method.includes("hrValid"), false);
	assert.equal(method.includes("spo2Valid"), false);
	assert.equal(method.includes("ppiValid"), false);
});
test("a new device second is accepted even when its scan callback arrives within one second", async (t) => {
	const r = await createRuntime(t);
	const { DeviceBroadcast } = await r.load(".cool/store/device/broadcast/index.ts");
	const device = {
		boundDeviceId: "AA:BB",
		currentDeviceId: "",
		realtime: { value: null },
		broadcastDebug: { value: null },
		state: { error: { value: "" }, scanPurpose: { value: "none" } },
		tick: { poke() {} },
		scheduler: { enqueueReadEvent() {}, enqueueTimeSync() {}, enqueueEventBackfill: () => false },
		connection: { restartBoundBroadcastScan() {} },
		event: { boomTimestamp: { value: 0 }, lastNotifyAtValue: 0 },
		saveBoundDeviceName() {},
		scan: { cacheFoundDevice() {}, findCachedDevice() { return null; } },
		touchState() {},
		getDisplayDeviceName: () => "BOOM-test"
	};
	const broadcast = new DeviceBroadcast(device);
	const baseSec = Math.floor(Date.now() / 1000);
	function packet(utc) {
		const bytes = new Array(24).fill(0);
		bytes[0] = utc & 0xff;
		bytes[1] = (utc >> 8) & 0xff;
		bytes[2] = (utc >> 16) & 0xff;
		bytes[3] = (utc >> 24) & 0xff;
		bytes[4] = 0xd8;
		bytes[5] = 0x0e;
		bytes[6] = 0x40;
		bytes[7] = 60;
		bytes[8] = 0xe8;
		bytes[9] = 0x03;
		bytes[10] = 0xd4;
		bytes[11] = 0x03;
		bytes[12] = 55;
		return { deviceId: "AA:BB", name: "BOOM-test", advertisData: bytes };
	}

	broadcast.handleBoundDeviceFound(packet(baseSec));
	assert.equal(device.broadcastDebug.value.utc, baseSec);
	r.dateOffsetMs += 700;
	broadcast.handleBoundDeviceFound(packet(baseSec + 1));
	assert.equal(
		device.broadcastDebug.value.utc,
		baseSec + 1,
		"a new device timestamp must not be dropped by receive-time jitter"
	);
	const acceptedSeq = device.broadcastDebug.value.seq;
	r.dateOffsetMs += 1200;
	broadcast.handleBoundDeviceFound(packet(baseSec + 1));
	assert.equal(
		device.broadcastDebug.value.seq,
		acceptedSeq,
		"the same device second stays deduplicated"
	);
});
test("PPI retention deletes only uploaded rows outside the thirty-day window", async (t) => {
	const r = await createRuntime(t);
	r.db.exec("INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES ('old-uploaded',99,0,0,0,0,1)");
	r.db.exec("INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES ('old-pending',99,0,0,0,0,0)");
	r.db.exec("INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES ('current',100,0,0,0,0,1)");
	assert.equal(await r.manager.pruneUploadedPpiBefore(100), 1);
	assert.deepEqual(rows(r.db, "SELECT id FROM broadcast_data ORDER BY id"), [
		{ id: "current" },
		{ id: "old-pending" }
	]);
});
test("automatic repair continues after one planning/database failure", async (t) => {
	const r = await createRuntime(t);
	const now = Math.floor(Date.now() / 1000);
	r.db.exec(`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec) VALUES (1,${now - 600})`);
	const tick = new r.DeviceTick({ boundDeviceId: "device", biometric: { info: { value: null }, read() {} }, profile: { readInfo() {} } });
	const enqueued = [];
	tick.device.broadcast = { getBroadcastAgeMs: () => 0 };
	tick.device.presence = { canAttemptConnect: () => true, isAbsent: () => false };
	tick.device.scheduler = {
		enqueueHistoryRepair(reason) {
			enqueued.push(reason);
		},
		requestFlush() {},
		enqueueEventBackfill: () => false
	};
	// 第一轮数据库读失败：整轮抛出并记进 lastError，而不是被当成「没有待补」。
	r.queryFailure = true;
	await tick.runTick("timer");
	assert.equal(tick.lastError.value == "", false);
	assert.deepEqual(enqueued, []);
	tick.lastTickAt = 0;
	// 下一轮恢复：同一段窗口要重新被规划出来并入队，失败不能把它吞掉。
	r.queryFailure = false;
	await tick.runTick("timer");
	assert.equal(tick.lastError.value, "");
	assert.deepEqual(enqueued, ["timer"]);
});

for (const response of [null, "ok", {}, { status: "error" }, { code: 0, status: "error" }]) {
	test(`upload keeps pending rows for ambiguous/failed HTTP 200: ${JSON.stringify(response)}`, async (t) => {
		const r = await createRuntime(t);
		r.seed(2);
		r.response = response;
		assert.equal(await r.uploader.uploadPpiData(), false);
		assert.equal(
			r.db.prepare("SELECT COUNT(*) AS n FROM broadcast_data WHERE uploaded = 0").get().n,
			2
		);
	});
}

test("both existing success envelopes acknowledge uploads", async (t) => {
	const r = await createRuntime(t);
	r.seed(2);
	r.response = { code: 0, data: null };
	assert.equal(await r.uploader.uploadPpiData(), true);
	assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM broadcast_data WHERE uploaded = 1").get().n, 2);
});

test("logs, history diagnostics and uploads default to the same Beijing time", async (t) => {
	// 2024-01-01 00:00:00Z，默认模式必须稳定解释成北京时间，不能受手机时区影响。
	const r = await createRuntime(t);
	r.db.exec("INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES ('1704067200',1704067200,60,0,1000,0,0)");
	assert.equal(await r.uploader.uploadPpiData(), true);
	assert.equal(r.posts[0].data.datas[0].time, "2024-01-01 08:00:00");
	assert.equal(r.posts[0].data.timezone, "08:00");

	r.diagnostics.record("info", "timezone", "default-zone");
	const log = r.diagnostics.getLogs().at(-1);
	assert.match(log, /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+08:00\]/);
	r.diagnostics.flushArchiveNow();
	assert.equal(r.archived.at(-1).folderDay, log.slice(1, 11).replaceAll("-", ""));

	const { formatHistorySec } = await r.load(".cool/bluetooth/history/baseline.ts");
	assert.equal(formatHistorySec(1704067200), "1704067200(2024-01-01 08:00:00.000+08:00)");
});

test("the local timezone config can make logs and uploads follow the phone timezone", async (t) => {
	const originalTimezone = process.env.TZ;
	process.env.TZ = "America/New_York";
	t.after(() => {
		process.env.TZ = originalTimezone;
	});

	const r = await createRuntime(t);
	const timezone = await r.load(".cool/utils/timezone.ts");
	timezone.setAppTimezoneMode("system");
	r.db.exec("INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES ('1704067200',1704067200,60,0,1000,0,0)");
	assert.equal(await r.uploader.uploadPpiData(), true);
	assert.equal(r.posts[0].data.datas[0].time, "2023-12-31 19:00:00");
	assert.equal(r.posts[0].data.timezone, "-05:00");

	const { formatHistorySec } = await r.load(".cool/bluetooth/history/baseline.ts");
	assert.equal(formatHistorySec(1704067200), "1704067200(2023-12-31 19:00:00.000-05:00)");
	r.diagnostics.record("info", "timezone", "system-zone");
	assert.match(
		r.diagnostics.getLogs().at(-1),
		/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}-\d{2}:\d{2}\]/
	);
});

test("system-timezone PPI uploads split a sparse batch at a DST offset change", async (t) => {
	const originalTimezone = process.env.TZ;
	process.env.TZ = "America/New_York";
	t.after(() => {
		process.env.TZ = originalTimezone;
	});
	const r = await createRuntime(t);
	const timezone = await r.load(".cool/utils/timezone.ts");
	timezone.setAppTimezoneMode("system");
	r.db.exec("INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES ('winter',1704067200,60,0,1000,0,0)");
	r.db.exec("INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES ('summer',1719792000,61,0,1001,0,0)");

	assert.equal(await r.uploader.uploadPpiData(), true);
	assert.equal(r.posts.length, 2);
	assert.deepEqual(
		r.posts.map((post) => ({
			timezone: post.data.timezone,
			times: post.data.datas.map((x) => x.time)
		})),
		[
			{ timezone: "-05:00", times: ["2023-12-31 19:00:00"] },
			{ timezone: "-04:00", times: ["2024-06-30 20:00:00"] }
		]
	);
});

test("a buffered diagnostic file stays in the timezone used by its first log", async (t) => {
	const originalTimezone = process.env.TZ;
	process.env.TZ = "America/New_York";
	t.after(() => {
		process.env.TZ = originalTimezone;
	});
	const r = await createRuntime(t);
	const timezone = await r.load(".cool/utils/timezone.ts");
	timezone.setAppTimezoneMode("beijing");
	r.diagnostics.record("info", "timezone", "before-switch");
	const log = r.diagnostics.getLogs().at(-1);
	const day = log.slice(1, 11).replaceAll("-", "");
	const clock = log.slice(12, 20).replaceAll(":", "");
	timezone.setAppTimezoneMode("system");
	r.diagnostics.record("info", "timezone", "after-switch");
	r.diagnostics.flushArchiveNow();
	assert.equal(r.archived.length, 2);
	assert.equal(r.archived[0].folderDay, day);
	assert.match(r.archived[0].fileName, new RegExp(`^diagnostic-${clock}-\\d+\\.txt$`));
	assert.match(r.archived[0].content, /before-switch/);
	assert.equal(r.archived[0].content.includes("after-switch"), false);
	assert.match(r.archived[1].content, /after-switch/);
	assert.equal(r.archived[1].content.includes("before-switch"), false);
});

test("the local timezone mode has one validated persistence API", async (t) => {
	const r = await createRuntime(t);
	const timezone = await r.load(".cool/utils/timezone.ts");
	assert.equal(typeof timezone.setAppTimezoneMode, "function");
	assert.equal(timezone.getAppTimezoneMode(), "beijing");
	timezone.setAppTimezoneMode("system");
	assert.equal(r.storage.boom_timezone_mode, "system");
	assert.equal(timezone.getAppTimezoneMode(), "system");
	timezone.setAppTimezoneMode("beijing");
	assert.equal("boom_timezone_mode" in r.storage, false);
	assert.equal(timezone.getAppTimezoneMode(), "beijing");
});

test("backlog is bounded per request; failed batch remains retryable", async (t) => {
	const r = await createRuntime(t);
	r.seed(750);
	r.respond = (options) => {
		if (r.posts.length === 2) options.fail({ message: "offline" });
		else options.success({ statusCode: 200, data: { status: "success" } });
	};
	assert.equal(await r.uploader.uploadPpiData(), false);
	assert.equal(r.posts.length, 2);
	assert.ok(r.posts.every((p) => p.data.datas.length <= 300));
	assert.equal(
		r.db.prepare("SELECT COUNT(*) AS n FROM broadcast_data WHERE uploaded = 1").get().n,
		300
	);
	assert.equal(
		r.db.prepare("SELECT COUNT(*) AS n FROM broadcast_data WHERE uploaded = 0").get().n,
		450
	);
	r.respond = null;
	assert.equal(await r.uploader.uploadPpiData(), true);
	assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM broadcast_data WHERE uploaded = 0").get().n, 0);
});

test("upload lock covers database reads and prevents duplicate simultaneous batches", async (t) => {
	const r = await createRuntime(t);
	r.seed(30);
	await Promise.all([r.uploader.uploadPpiData(), r.uploader.uploadPpiData()]);
	assert.equal(r.posts.length, 1);
});

test("failed uploaded-flag write is reported as failure", async (t) => {
	const r = await createRuntime(t);
	r.seed(30);
	r.executeFailure = true;
	assert.equal(await r.uploader.uploadPpiData(), false);
});

test("uploadData reports failure instead of unconditional success", async (t) => {
	const r = await createRuntime(t);
	r.seed(30);
	r.respond = (options) => options.fail({ message: "offline" });
	assert.equal(await r.uploader.uploadData(), false);
});

test("upload has one automatic entry point and no count/interval gate", async (t) => {
	// 上传节奏只由触发点决定（心跳每轮 / 补录落库后 / 保活），编排层不再自己节流。
	// 老的「攒够 30 条 或 距上次 30 秒」把节奏重新变成隐式的，连常量一起删掉；
	// 「整分钟」这个触发概念也一并消失——判定与上传都不按分钟切。
	const uploader = await readFile(".cool/bluetooth/upload.ts", "utf8");
	assert.equal(uploader.includes("PPI_UPLOAD_BATCH_SIZE"), false);
	assert.equal(uploader.includes("PPI_UPLOAD_MIN_INTERVAL_MS"), false);
	assert.equal(uploader.includes("lastPpiUploadAttemptAt"), false);
	assert.equal(uploader.includes("requestPpiUpload"), false);
	// 退避仍然要有：失败批保持 uploaded=0，但不能随每次触发反复重试。
	assert.equal(uploader.includes("UPLOAD_FAILURE_BACKOFF_MS"), true);
	assert.equal(uploader.includes("private async uploadPpiIfPending()"), true);

	// 数据库层不再认识上传：编排整体搬走了。
	const manager = await readFile(".cool/bluetooth/data-manager.ts", "utf8");
	assert.equal(manager.includes("UPLOAD_PPI_URL"), false);
	assert.equal(manager.includes("uploadPpiIfPending"), false);

	// 秒级广播只落库 + 喊一声心跳，不认识「分钟」「判定」「上传」任何一个概念。
	const broadcast = await readFile(".cool/store/device/broadcast/index.ts", "utf8");
	const store = broadcast.slice(
		broadcast.indexOf("private async storeBroadcastRecordByDevice"),
		broadcast.indexOf("private getBroadcastTimestamp")
	);
	assert.equal(store.includes("requestPpiUpload"), false);
	assert.equal(store.includes("uploadPpiIfPending"), false);
	assert.equal(store.includes("uploadCompletedMinuteIfCrossed"), false);
	assert.equal(broadcast.includes("lastBroadcastMinuteSec"), false);
	assert.equal(broadcast.includes("minuteUploadBusy"), false);
	assert.equal(broadcast.includes("onMinuteCompleted"), false);
	assert.equal(store.includes('this.device.tick.poke("broadcast")'), true);
});

test("the upload timer is gone instead of being kept as an uncalled second rhythm", async (t) => {
	// 心跳每轮都调 uploadData()，已经覆盖了定时兜底要做的一切（消费积压 + 失败重试）。
	// 把定时器留着「以备不时之需」等于留了第二个节奏来源：它一旦被接回去，上传节奏就
	// 又有两个互不知情的驱动了。真出问题该修心跳，而不是并存一条旁路。
	const uploader = await readFile(".cool/bluetooth/upload.ts", "utf8");
	assert.equal(uploader.includes("startUploadTimer"), false);
	assert.equal(uploader.includes("stopUploadTimer"), false);
	assert.equal(uploader.includes("UPLOAD_RETRY_INTERVAL_MS"), false);
	assert.equal(uploader.includes("uploadTimer"), false);
	// 单批条数上限来自 SQL LIMIT（data-manager 的 PPI_UPLOAD_PAGE_SIZE）。
	// 编排层再放一个同名常量会让人以为改它能改批大小。
	assert.equal(uploader.includes("PPI_UPLOAD_MAX_RECORDS"), false);
	assert.equal(uploader.includes("PPI_UPLOAD_MAX_BATCHES"), true);
});

test("the database layer keeps only what something actually reads", async (t) => {
	// 这两个方法没有任何调用方，且 getPpiTimestampsBetween 与
	// historyCoverage.getPpiTimestamps 是同一件事的两份实现（边界一个 <= 一个 <），
	// 留着只会让「本地有没有这一秒」有两个说法。
	const manager = await readFile(".cool/bluetooth/data-manager.ts", "utf8");
	assert.equal(manager.includes("getPpiTimestampsBetween"), false);
	assert.equal(manager.includes("getLatestSleepData"), false);
	// 关库的入口没人调，上传定时器也随本轮删除，destroy() 整个失去意义。
	assert.equal(manager.includes("async destroy()"), false);

	// 心跳的运行状态只有一个读者（测试页）。state 只写不读，删掉。
	const tick = await readFile(".cool/store/device/device-tick.ts", "utf8");
	assert.equal(tick.includes("state = ref"), false);
	assert.equal(tick.includes('"ticking"'), false);
	// lastError 有读者（测试页），必须留着。
	assert.equal(tick.includes("lastError = ref"), true);
});

test("sleep UI keeps only the live server-backed flow and one precise diagnostic path", async () => {
	await assert.rejects(readFile("components/sleep-wave/index.uvue", "utf8"));
	await assert.rejects(readFile("components/sleep-wave/types.ts", "utf8"));

	const store = await readFile(".cool/store/sleep.ts", "utf8");
	assert.equal(store.includes("statusData = ref"), false);
	assert.equal(store.includes("metricData = ref"), false);
	assert.equal(store.includes("trendData = ref"), false);

	const page = await readFile("pages/health/sleep.uvue", "utf8");
	assert.equal(page.includes("selectedSleepData"), false);

	const diagnostics = await readFile(
		"pages/device/components/DataDiagnosticsPopup.uvue",
		"utf8"
	);
	assert.equal(diagnostics.includes("loadSleepRows"), false);
	assert.equal(diagnostics.includes("loadUploadQueues"), false);
	assert.equal(diagnostics.includes("v-for=\"count in [1, 2, 3]\""), false);
	assert.equal(diagnostics.includes("reuploadSleepCustom"), false);
	assert.equal(diagnostics.includes("editable: true"), true);
	assert.equal(diagnostics.includes("formatSleep"), true);
});

test("health pages read server data and only the home card uses the live broadcast", async () => {
	// 页面展示默认走接口；例外：首页四张卡实时跳动，以及身体指标页「今天」档当前数据复用同一份设备实时值。
	const metricsPage = await readFile("pages/health/metrics.uvue", "utf8");
	assert.equal(metricsPage.includes("realtime.healthCardValues"), true);
	const statusPage = await readFile("pages/health/status.uvue", "utf8");
	assert.equal(statusPage.includes("realtime."), false);
	const loadPage = await readFile("pages/health/load.uvue", "utf8");
	assert.equal(loadPage.includes("realtime."), false);
	const card = await readFile("pages/index/components/health-card.uvue", "utf8");
	assert.equal(card.includes("realtime.healthCardValues"), true);
});

test("sleep diagnostics count pending rows without loading the full upload queue", async (t) => {
	const r = await createRuntime(t);
	r.db.exec(`INSERT INTO sleep_data
		(report_timestamp,sleep_onset_time,awake_time,light_sleep_period,deep_sleep_period,other_sleep_period,heart_rate_rest,uploaded)
		VALUES (1000,60,0,30,20,10,55,0),
		(2000,60,0,30,20,10,55,1)`);
	assert.equal(await r.manager.getUnuploadedSleepDataCount(), 1);
});

test("expired credentials reject instead of leaving upload locked indefinitely", async (t) => {
	const r = await createRuntime(t);
	r.seed(30);
	r.user.token = "expired";
	r.expired = true;
	r.refreshExpired = true;
	const outcome = await Promise.race([
		r.uploader.uploadPpiData(),
		new Promise((resolve) => setTimeout(() => resolve("pending"), 30))
	]);
	assert.equal(outcome, false);
	assert.equal(r.uploader.isUploading, false);
});

test("database query failure is not treated as an empty successful upload", async (t) => {
	const r = await createRuntime(t);
	r.seed(30);
	r.queryFailure = true;
	assert.equal(await r.uploader.uploadData(), false);
	assert.equal(r.posts.length, 0);
});

test("database scan failure does not plan a fabricated empty-history repair", async (t) => {
	const r = await createRuntime(t);
	r.queryFailure = true;
	// 一轮心跳里数据库读失败就整轮抛出，不能被当成「没有待补」悄悄过去。
	const tick = new r.DeviceTick({ boundDeviceId: "device", biometric: { info: { value: null }, read() {} }, profile: { readInfo() {} } });
	await tick.runTick("timer");
	assert.equal(tick.lastError.value == "", false);
});

test("history persistence failure reports zero saved and does not start uploading", async (t) => {
	const r = await createRuntime(t);
	let released = false;
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask: () => {
			released = true;
		},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readVitalData() {
				reader.vital.latestVitalDataResponse = page(1300);
				reader.vital.vitalDataResponseSeqValue++;
				return true;
			}
		}
	};
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	r.executeFailure = true;
	const read = await reader.readVitalRangeForward(1300, 1420);
	assert.equal(read.saveOk, false);
	assert.equal(read.savedRecords, 0);
	assert.equal(read.uploadScheduled, false);
	assert.equal(r.posts.length, 0);
	assert.equal(released, true);
});

test("vital reader logs a pre-send exception with its message", async (t) => {
	const r = await createRuntime(t);
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: {
			resetDataIdentifierReassembler() {
				throw new Error("reset vital reassembler failed");
			}
		},
		protocol: {}
	};
	const reader = new r.DeviceHistoryReader(device);
	await assert.rejects(reader.readVitalRangeForward(1000, 1120, null), /reset vital reassembler failed/);
	assert.equal(
		r.logs.some((entry) => entry.items.join(" ").includes("reset vital reassembler failed")),
		true
	);
});

test("refresh failure rejects all queued requests and allows a later refresh", async (t) => {
	const r = await createRuntime(t);
	r.user.token = "old";
	r.expired = true;
	let rejectRefresh;
	r.user.refreshToken = () =>
		new Promise((resolve, reject) => {
			rejectRefresh = reject;
		});
	const first = r.request({ url: "/one" });
	const second = r.request({ url: "/two" });
	const pending = Promise.allSettled([first, second]);
	rejectRefresh(new Error("offline"));
	const settled = await Promise.race([
		pending,
		new Promise((resolve) => setTimeout(() => resolve(null), 30))
	]);
	assert.ok(settled);
	assert.deepEqual(
		settled.map((x) => x.status),
		["rejected", "rejected"]
	);
	r.user.refreshToken = async () => "renewed";
	await r.request({ url: "/three" });
	assert.equal(r.posts.length, 1);
	assert.equal(r.posts[0].header.Authorization, "renewed");
});

test("request failures name the endpoint and status instead of a bare message", async (t) => {
	const r = await createRuntime(t);
	r.respond = (options) => options.success({ statusCode: 500, data: {} });
	await assert.rejects(
		() => r.request({ url: "/devices/BOOM-0001/status" }),
		(err) => {
			// 只有一句「服务异常」时，线上根本看不出是哪个接口挂了。
			assert.equal(err.includes("GET"), true);
			assert.equal(err.includes("/devices/BOOM-0001/status"), true);
			assert.equal(err.includes("HTTP 500"), true);
			assert.equal(err.includes("服务异常"), true);
			return true;
		}
	);

	r.respond = (options) => options.fail({ errMsg: "request:fail timeout" });
	await assert.rejects(
		() => r.request({ url: "/devices/BOOM-0001/go" }),
		(err) => {
			// 网络层失败没有状态码，但同样要带出接口路径。
			assert.equal(err.includes("/devices/BOOM-0001/go"), true);
			assert.equal(err.includes("网络异常"), true);
			return true;
		}
	);
});

test("a failed upload backs off instead of re-requesting on every trigger", async (t) => {
	const r = await createRuntime(t);
	r.seed(30);
	r.respond = (options) => options.fail({ message: "offline" });
	assert.equal(await r.uploader.uploadData(), false);
	assert.equal(await r.uploader.uploadData(), false);
	assert.equal(r.posts.length, 1);
	r.respond = null;
	r.uploader.lastPpiUploadFailedAt -= 61000;
	assert.equal(await r.uploader.uploadData(), true);
});

test("a small batch uploads immediately instead of waiting for a count threshold", async (t) => {
	const r = await createRuntime(t);
	r.seed(2);
	// 上传节奏由触发点决定（整分钟 / 定时兜底 / 补录落库后），不再有「攒够 30 条」这一关：
	// 触发点认为该传了，两条也要传上去，否则这两秒会一直等到下一次触发。
	assert.equal(await r.uploader.uploadData(), true);
	assert.equal(r.posts.length, 1);
	assert.equal(r.posts[0].data.datas.length, 2);
});

test("live broadcasts arriving mid-run do not extend it to the batch cap", async (t) => {
	const r = await createRuntime(t);
	r.seed(30);
	// 实时广播每秒落库一条，比一次 HTTP 往返还快：每批都重查“当前未上传”会被新秒一直喂饱。
	let liveSec = Math.floor(Date.now() / 1000);
	const insertLive = r.db.prepare("INSERT INTO broadcast_data (id,timestamp,hr,spo2,ppi,activity,uploaded) VALUES (?, ?, 60, 0, 1000, 0, 0)");
	r.respond = (options) => {
		liveSec += 1;
		insertLive.run(String(liveSec), liveSec);
		options.success({ statusCode: 200, data: { status: "success" } });
	};
	assert.equal(await r.uploader.uploadPpiData(), true);
	assert.equal(r.posts.length, 1);
	assert.equal(r.posts[0].data.datas.length, 30);
	// 读取期间新到的实时秒留到下一轮，既不撑长本轮，也不算本轮失败。
	assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM broadcast_data WHERE uploaded = 0").get().n, 1);
});

test("per-run budget leaves a large backlog for later and releases the upload lock", async (t) => {
	const r = await createRuntime(t);
	r.seed(3600);
	assert.equal(await r.uploader.uploadPpiData(), false);
	assert.ok(r.posts.length <= 10);
	assert.equal(
		r.db.prepare("SELECT COUNT(*) AS n FROM broadcast_data WHERE uploaded = 0").get().n,
		600
	);
	assert.equal(r.uploader.isUploading, false);
	assert.equal(await r.uploader.uploadPpiData(), true);
});

test("sleep failure is preserved and contributes to uploadData result", async (t) => {
	const r = await createRuntime(t);
	r.db.exec("INSERT INTO sleep_data VALUES (1000,60,0,30,20,10,55,0)");
	r.response = { status: "error" };
	assert.equal(await r.uploader.uploadData(), false);
	assert.equal(r.db.prepare("SELECT uploaded FROM sleep_data").get().uploaded, 0);
	r.response = { status: "success" };
	assert.equal(await r.uploader.uploadData(), true);
	assert.equal(r.db.prepare("SELECT uploaded FROM sleep_data").get().uploaded, 1);
});

test("an in-flight PPI upload does not silently drop the sleep upload", async (t) => {
	const r = await createRuntime(t);
	r.seed(30);
	r.db.exec("INSERT INTO sleep_data VALUES (1000,60,0,30,20,10,55,0)");
	// PPI 挂起不返回，模拟它连发多批占用上传通道的窗口；睡眠请求立即成功。
	const pending = [];
	r.respond = (options) => {
		if (options.url.indexOf("/sleep") >= 0)
			return options.success({ statusCode: 200, data: { status: "success" } });
		pending.push(options);
	};
	const ppi = r.uploader.uploadPpiData();
	await new Promise((s) => setTimeout(s, 5));
	assert.equal(r.uploader.isUploading, true);
	// 事件读取结束时正是这个调用顺序。共用一个上传锁时，它只会打一条 info 然后
	// 返回 false，记录留在 uploaded=0——“有睡眠事件但没上传”就是这样发生的。
	assert.equal(await r.uploader.uploadSleepData(), true);
	assert.equal(r.db.prepare("SELECT uploaded FROM sleep_data").get().uploaded, 1);
	assert.equal(r.posts.filter((p) => p.url.indexOf("/sleep") >= 0).length, 1);
	for (const item of pending) item.success({ statusCode: 200, data: { status: "success" } });
	await ppi;
});

test("sleep upload sends event statistics and logs the same fields", async (t) => {
	const r = await createRuntime(t);
	r.db.exec(`INSERT INTO sleep_data
		(report_timestamp,sleep_onset_time,awake_time,light_sleep_period,deep_sleep_period,other_sleep_period,heart_rate_rest,uploaded)
		VALUES (1000,25200,1800,14400,7200,1800,55,0)`);
	assert.equal(await r.uploader.uploadSleepData(), true);
	const line = r.logs.map((x) => x.items.join(" ")).find((x) => x.includes("上传睡眠数据:"));
	assert.ok(line != null, "no sleep upload line was logged");
	for (const field of ["count=", "times=", "sleepOnsetTime=25200", "awakeTime=1800", "light=14400", "deep=7200", "other=1800", "heartRateRest=55"]) {
		assert.equal(line.includes(field), true, `sleep log missing ${field}: ${line}`);
	}
	const post = r.posts.find((item) => item.url.indexOf("/sleep") >= 0);
	// 报文里只剩路由信息 + 设备事件字段：分数类（recoverScore/sleepScore/tiredScore）
	// 和上传时刻 `time` 都是本地恒定的假数据，已删。
	// 事件的六个字段原样透传；`time` 走 App 统一时区（默认 08:00），与 PPI 报文同口径。
	assert.deepEqual(post.data, {
		address: "AA:BB",
		device: "BOOM-AABB",
		timezone: "08:00",
		datas: [
			{
				time: "1970-01-01 08:16:40",
				sleepOnsetTime: 25200,
				awakeTime: 1800,
				lightSleepPeriod: 14400,
				deepSleepPeriod: 7200,
				otherSleepPeriod: 1800,
				heartRateRest: 55
			}
		]
	});
	// 设备未连接时跳过必须报出原因，否则只剩一个 false 无法定位。
	const offline = await createRuntime(t);
	offline.db.exec(`INSERT INTO sleep_data
		(report_timestamp,sleep_onset_time,awake_time,light_sleep_period,deep_sleep_period,other_sleep_period,heart_rate_rest,uploaded)
		VALUES (1000,25200,1800,14400,7200,1800,55,0)`);
	offline.uploader.setDeviceInfo("BOOM", "");
	assert.equal(await offline.uploader.uploadSleepData(), false);
	assert.equal(
		offline.logs.some((x) => x.items.join(" ").includes("原因=设备未连接")),
		true
	);
});

test("sleep reupload sends the newest uploaded event", async (t) => {
	const r = await createRuntime(t);
	const values = [];
	for (let i = 0; i < 10; i++) values.push(`(${3000 + i},25200,1800,14400,7200,1800,55,1)`);
	values.push("(2000,25200,1800,14400,7200,1800,55,1)");
	r.db.exec(`INSERT INTO sleep_data VALUES ${values.join(",")}`);
	assert.equal(await r.uploader.reuploadSleepData(1), 1);
	const post = r.posts.find((item) => item.url.indexOf("/sleep") >= 0);
	assert.equal(post.data.datas.length, 1);
	// 取最近一条：3009 → 1970-01-01 08:50:09（App 默认时区 +08:00）。
	assert.equal(post.data.datas[0].time, "1970-01-01 08:50:09");
});

test("a pending sleep row uploads and an incomplete row cannot exist", async (t) => {
	const r = await createRuntime(t);
	// 六个统计值由设备事件整体给出，由表结构的 NOT NULL 保证：残缺行进不了库，
	// 查询侧也就不需要再拼一套「统计值齐全」的过滤条件。
	assert.throws(() => r.db.exec("INSERT INTO sleep_data (report_timestamp) VALUES (1000)"));
	r.db.exec("INSERT INTO sleep_data VALUES (2000,25200,1800,14400,7200,1800,55,0)");
	assert.equal(await r.manager.getUnuploadedSleepDataCount(), 1);
	const queued = await r.manager.getUnuploadedSleepData();
	assert.equal(queued.length, 1);
	assert.equal(queued[0].reportTimestamp, 2000);
	assert.equal(queued[0].uploaded, false);

	assert.equal(await r.uploader.uploadSleepData(), true);
	const post = r.posts.find((item) => item.url.indexOf("/sleep") >= 0);
	assert.equal(post.data.datas.length, 1);
	assert.equal(post.data.datas[0].sleepOnsetTime, 25200);
	assert.equal(
		r.db.prepare("SELECT uploaded FROM sleep_data WHERE report_timestamp=2000").get().uploaded,
		1
	);
});

test("per-frame reassembly noise cannot flush the diagnostic buffer", async (t) => {
	const r = await createRuntime(t);
	const { DataIdentifierReassembler } = await r.load(".cool/bluetooth/boom-codec.ts");
	const reassembler = new DataIdentifierReassembler();
	const before = r.logs.length;
	// 坏连接上同一类异常会按帧重复；一页生命体征就有几十帧，逐帧告警足以把
	// 1000 行缓冲区冲干净。首次必记，之后按间隔采样，连续次数写在日志里。
	for (let i = 0; i < 120; i++) reassembler.push("4000" + "aa".repeat(8)); // 非起始帧
	const orphan = r.logs.slice(before).filter((x) => x.items.join(" ").includes("收到非起始帧"));
	assert.ok(orphan.length > 0, "the first orphan frame was not reported");
	assert.ok(orphan.length <= 4, `orphan frames flooded the log: ${orphan.length}`);
	assert.equal(orphan[0].items.join(" ").includes("连续=1"), true);
});

test("diagnostic logs archive to txt in batches instead of only living in the 1000-line buffer", async (t) => {
	const r = await createRuntime(t);
	r.diagnostics.init();
	// 排空 init 那一行，计数从 0 开始。
	r.diagnostics.flushArchiveNow();
	const base = r.archived.length;
	const record = (count, tag) => {
		for (let i = 0; i < count; i++) r.diagnostics.record("info", "t", `${tag}-${i}`);
	};

	// 内存只留最近 1000 条；落盘是另一条不受上限约束的路径。
	record(499, "a");
	assert.equal(r.archived.length - base, 0, "archived before the batch was full");
	record(1, "a");
	// 写盘挂在 0ms 定时器上，不能落在触发它的那条回调里。
	assert.equal(r.archived.length - base, 0, "archived synchronously inside record");
	while (r.timers.length > 0) r.timers.shift()();
	assert.equal(r.archived.length - base, 1, "a full batch was not archived");
	const file = r.archived[base];
	assert.equal(file.content.includes("a-0"), true, "oldest line of the batch was dropped");
	assert.equal((file.content.match(/a-/g) ?? []).length, 500, "batch did not contain 500 lines");
	// 文件名只有时刻和序号：日期由 Download/BOOM/logs/<yyyyMMdd>/ 目录表达。
	assert.match(file.fileName, /^diagnostic-\d{6}-\d+\.txt$/);

	// 不足一批时手动 flush 把余量也写出去。
	record(3, "b");
	assert.equal(r.archived.length - base, 1, "a partial batch was archived without being asked");
	r.diagnostics.flushArchiveNow();
	assert.equal(r.archived.length - base, 2, "flushArchiveNow did not write the remainder");
	assert.equal((r.archived[base + 1].content.match(/b-/g) ?? []).length, 3);
	r.diagnostics.flushArchiveNow();
	assert.equal(r.archived.length - base, 2, "an empty buffer wrote an empty file");

	// 清空要把没落盘的余量先写出去，否则用户以为清掉的是屏幕上这些。
	record(2, "c");
	await r.diagnostics.clear();
	assert.equal(r.archived.length - base, 3, "clear dropped un-archived logs");
	assert.equal(r.diagnostics.getLogs().length, 0);
});

test("an idle app still archives its logs instead of holding them in memory", async (t) => {
	const r = await createRuntime(t);
	r.diagnostics.init();
	r.diagnostics.flushArchiveNow();
	const base = r.archived.length;
	// 低于下限时即使时间到了也不写碎文件。
	for (let i = 0; i < 28; i++) r.diagnostics.record("info", "t", `idle-${i}`);
	r.dateOffsetMs = 6 * 60 * 1000;
	r.diagnostics.record("info", "t", "idle-28");
	assert.equal(r.archived.length - base, 0, "a sub-threshold batch was archived");

	// 到达下限且已超时 → 落盘。只按数量触发的话，空闲期这些日志会一直留在内存里。
	r.diagnostics.record("info", "t", "idle-29");
	while (r.timers.length > 0) r.timers.shift()();
	assert.equal(r.archived.length - base, 1, "an overdue batch was never archived");
	assert.equal((r.archived[base].content.match(/idle-/g) ?? []).length, 30);

	// 落盘后计时重置：紧接着再攒够下限也不该立刻又写一个文件。
	for (let i = 0; i < 30; i++) r.diagnostics.record("info", "t", `reset-${i}`);
	assert.equal(r.archived.length - base, 1, "the interval did not reset after archiving");
	r.dateOffsetMs += 6 * 60 * 1000;
	r.diagnostics.record("info", "t", "tick");
	while (r.timers.length > 0) r.timers.shift()();
	assert.equal(r.archived.length - base, 2, "the next overdue batch was not archived");
});

test("error logs are archived to their own file and still stay in the stream", async (t) => {
	const r = await createRuntime(t);
	r.diagnostics.init();
	r.diagnostics.flushArchiveNow();
	const base = r.archived.length;

	// 攒够 5 条立刻写 error-*.txt，不等流水攒满 500 条。
	for (let i = 0; i < 5; i++) r.diagnostics.record("error", "t", `err-${i}`);
	const errorFiles = r.archived.slice(base).filter((f) => f.fileName.startsWith("error-"));
	assert.equal(errorFiles.length, 1, "errors were not archived separately");
	assert.match(errorFiles[0].fileName, /^error-\d{6}-\d+\.txt$/);
	assert.equal(errorFiles[0].content.includes("errors=5"), true);
	assert.equal(errorFiles[0].content.includes("err-4"), true);
	assert.equal(errorFiles[0].folderDay.length, 8, "error file must sit under the day folder");

	// error 行同时留在流水里，报错前后的上下文不会断。
	assert.equal(r.diagnostics.getLogs().at(-1).includes("err-4"), true);

	for (let i = 0; i < 495; i++) r.diagnostics.record("info", "t", `pad-${i}`);
	while (r.timers.length > 0) r.timers.shift()();
	const stream = r.archived.slice(base).find((f) => f.fileName.startsWith("diagnostic-"));
	assert.equal(stream.content.includes("err-4"), true, "the error line left the stream file");
});

test("broadcast ingest writes one second row carrying activity, with no sleep staging table", async (t) => {
	const source = await readFile(".cool/store/device/broadcast/index.ts", "utf8");
	const start = source.indexOf("private async storeBroadcastRecordByDevice");
	assert.ok(start > 0, "storeBroadcastRecordByDevice not found");
	const body = source.slice(start, source.indexOf("\n\tprivate ", start + 10));
	// 一秒一行：广播只落一次库，展示和上传读的是同一行，没有第二个落库调用。
	assert.equal(
		body.split("storeBroadcastSecond").length - 1,
		1,
		"broadcast ingest must write the second row exactly once"
	);
	assert.equal(body.includes("storeBroadcastPpiData"), false);
	assert.equal(source.includes("storeBroadcastSleepActivity"), false);

	// activity 随这一秒一起保存，不再进入独立的睡眠逐秒表。
	const r = await createRuntime(t);
	assert.ok(
		(await r.manager.storeBroadcastSecond({
			broadcast: makeBroadcast({ utc: 1700000000, hr: 60, spo2: 980, ppi: 500, activity: 2 }),
			rssi: -60,
			deviceId: "AA:BB"
		})) != null
	);
	assert.deepEqual(rows(r.db, "SELECT timestamp,activity FROM broadcast_data"), [
		{ timestamp: 1700000000, activity: 2 }
	]);
	assert.equal(
		r.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='sleep_status_data'").get().n,
		0
	);
});

test("ordinary API response compatibility is preserved", async (t) => {
	const r = await createRuntime(t);
	r.response = { legacy: true };
	const response = await r.request({ url: "/legacy" });
	assert.equal(response.legacy, true);
});

test("automatic history releases GATT without waiting for slow upload responses", async (t) => {
	const r = await createRuntime(t);
	let released = false;
	let pendingRequest;
	r.respond = (options) => {
		pendingRequest = options;
	};
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask: () => {
			released = true;
		},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readVitalData(query) {
				// 向更新方向读：首包就该落在窗口起点上，`accountedUntil` 从它开始推进。
				reader.vital.latestVitalDataResponse = page(query.startSec);
				reader.vital.vitalDataResponseSeqValue++;
				return true;
			},
			async continueReadVitalData() {
				return false;
			}
		}
	};
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	// 补录固定读 `[B, stableCeiling)` 一整段，不再按区间端点逐段读。
	const reading = reader.readVitalRangeForward(100000, 101200);
	const outcome = await Promise.race([
		reading,
		new Promise((resolve) => setTimeout(() => resolve(null), 30))
	]);
	try {
		assert.ok(outcome, "history is blocked by the network request");
		assert.equal(released, true);
		assert.equal(outcome.saveOk, true);
		assert.equal(outcome.uploadScheduled, true);
	} finally {
		if (pendingRequest)
			pendingRequest.success({ statusCode: 200, data: { status: "success" } });
		await reading;
	}
});

test("scheduled history upload is coalesced and eventually acknowledges saved rows", async (t) => {
	const r = await createRuntime(t);
	r.seed(300);
	let pendingRequest;
	r.respond = (options) => {
		pendingRequest = options;
	};
	r.uploader.scheduleUpload();
	r.uploader.scheduleUpload();
	assert.equal(r.timers.length, 1);
	r.timers.shift()();
	await new Promise(setImmediate);
	assert.equal(r.posts.length, 1);
	assert.equal(r.uploader.isUploading, true);
	pendingRequest.success({ statusCode: 200, data: { status: "success" } });
	await new Promise(setImmediate);
	assert.equal(r.uploader.isUploading, false);
	assert.equal(
		r.db.prepare("SELECT COUNT(*) AS n FROM broadcast_data WHERE uploaded = 1").get().n,
		300
	);
});

test("forward history starts at the older edge and stops at the newer edge", async (t) => {
	const r = await createRuntime(t);
	const queries = [];
	let cursor = 0;
	let continues = 0;
	const deliver = () => {
		reader.vital.latestVitalDataResponse = page(cursor);
		reader.vital.vitalDataResponseSeqValue++;
		cursor += 120;
		return true;
	};
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readVitalData(query) {
				queries.push(query);
				cursor = query.startSec;
				return deliver();
			},
			async continueReadVitalData() {
				continues++;
				return deliver();
			}
		}
	};
	// 窗口 [100000, 101200)：anchor 取 0x3A 的起点，让读取链路一路走到窗口右端。
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {}; // Omit native inter-command delay; keep the real read loop.
	const read = await reader.readVitalRangeForward(100000, 101200);
	assert.equal(queries[0].startSec, 100000);
	assert.equal(queries[0].direction, 1);
	assert.equal(read.pages, 10);
	assert.equal(continues, 9);
	assert.equal(read.savedRecords, 1200);
	assert.deepEqual(
		rows(r.db, "SELECT MIN(timestamp) AS first, MAX(timestamp) AS last FROM broadcast_data"),
		[{ first: 100000, last: 101199 }]
	);
});

test("onProgress fires once per page with running page and saved-second counts", async (t) => {
	const r = await createRuntime(t);
	let cursor = 0;
	const deliver = () => {
		reader.vital.latestVitalDataResponse = page(cursor);
		reader.vital.vitalDataResponseSeqValue++;
		cursor += 120;
		return true;
	};
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readVitalData(query) {
				cursor = query.startSec;
				return deliver();
			},
			async continueReadVitalData() {
				return deliver();
			}
		}
	};
	const progress = [];
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	await reader.readVitalRangeForward(100000, 101200, {
		onProgress: (pages, saved) => progress.push([pages, saved])
	});
	// 10 页，每页 120 秒：进度递增，最后一页报到 10 页 / 1200 秒。
	assert.equal(progress.length, 10);
	assert.deepEqual(progress[0], [1, 120]);
	assert.deepEqual(progress[9], [10, 1200]);
});

test("readOnly history reads persist pages but never advance the baseline", async (t) => {
	const r = await createRuntime(t);
	const queries = [];
	let cursor = 0;
	const deliver = () => {
		reader.vital.latestVitalDataResponse = page(cursor);
		reader.vital.vitalDataResponseSeqValue++;
		cursor += 120;
		return true;
	};
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readVitalData(query) {
				queries.push(query);
				cursor = query.startSec;
				return deliver();
			},
			async continueReadVitalData() {
				return deliver();
			}
		}
	};
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	// B 落在窗口左端之前：普通读取会一路记账把 B 推到窗口右端。
	const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,90000,90000)`
	);
	const before = await baseline.getBaseline();
	const read = await reader.readVitalRangeForward(100000, 101200, {
		readOnly: true,
		retainResponses: true
	});
	// 数据照常落库、整段读完，和正式读取一样。
	assert.equal(queries[0].startSec, 100000);
	assert.equal(read.pages, 10);
	assert.equal(read.savedRecords, 1200);
	assert.equal(
		r.db.prepare("SELECT MAX(timestamp) AS last FROM broadcast_data").get().last,
		101199
	);
	// 但基准一步不动——测试读数据不改正式补录状态。
	assert.equal(await baseline.getBaseline(), before);
	assert.equal(read.skippedAccounting, true);
	// 起点晚于 B 也不影响：只读模式不拿 B 当下界，窗口完全按用户给的走。
	assert.ok(100000 > before);
});

test("recent window queries from the baseline and excludes future seconds", async (t) => {
	const r = await createRuntime(t);
	const queries = [];
	let continues = 0;
	let cursor = 0;
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: {
			resetDataIdentifierReassembler() {},
			notifySeqValue: 0,
			boomTimestamp: { value: 0 }
		},
		protocol: {
			async readVitalData(value) {
				queries.push(value);
				cursor = value.startSec;
				reader.vital.latestVitalDataResponse = page(cursor);
				reader.vital.vitalDataResponseSeqValue++;
				return true;
			},
			async continueReadVitalData() {
				continues++;
				cursor += 120;
				reader.vital.latestVitalDataResponse = page(cursor);
				reader.vital.vitalDataResponseSeqValue++;
				return true;
			}
		}
	};
	const before = Math.floor(Date.now() / 1000);
	// 读取窗口就是 [B, stableCeiling)，起点直接做 0x3A 锚点——与自动路径同一条链路。
	// 窗口右端允许落在未来：稳定上界之外的秒读得到但记不了账，由 `advanceAccounted` 封顶。
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	// `B` 先落到窗口起点，否则「未来秒不记账」这条断言会因为 `B` 本来就在前面而恒真。
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,${before - 300},${before - 300})`
	);
	const read = await reader.readVitalRangeForward(before - 300, before + 60);
	const after = Math.floor(Date.now() / 1000);
	// 锚点是窗口起点本身，不做分钟对齐：对齐会把起点往后推，窄窗口会被推空。
	assert.equal(queries[0].startSec, before - 300);
	assert.equal(queries[0].direction, 1);
	assert.equal(continues, 2);
	// 未到来的秒既不落库也不记账：`B` 不会越过 `stableCeiling`。
	assert.ok(read.savedRecords > 0);
	assert.equal(
		r.db.prepare("SELECT MAX(timestamp) AS last FROM broadcast_data").get().last < after,
		true
	);
	const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
	assert.equal(
		(await baseline.getBaseline()) <= after,
		true,
		"未来的秒不能记账，`B` 必须被 stableCeiling 封住"
	);
});

test("home refresh keeps one /go request in flight and only polls silently", async () => {
	const page = await readFile("pages/index/home.uvue", "utf8");
	// 120 秒超时 + 30 秒轮询 + onMounted/onShow 双触发：不拦在途请求会同时堆叠多个。
	assert.equal(page.includes("refreshPending"), true);
	assert.equal(page.includes("if (refreshPending == true) return;"), true);
	assert.equal(page.includes("refreshPending = false;"), true);
	assert.equal(page.includes("refreshHomeData(true);"), true);
	assert.equal(page.includes("refreshHomeData(false);"), true);
	const store = await readFile(".cool/store/home.ts", "utf8");
	assert.equal(store.includes('showError: ErrorNoticeShowType = "toast"'), true);
	assert.equal(store.includes("showError"), true);
});

test("request failures without an explicit mode still surface a notice", async () => {
	const source = await readFile(".cool/service/error-notice.ts", "utf8");
	// RequestOptions.showError 声明默认 toast，实现里不能把未指定当成静默。
	assert.equal(source.includes('options.showType ?? "toast"'), true);
});

test("disconnected GATT clients are closed so stale callbacks cannot replay frames", async () => {
	const source = await readFile(
		"uni_modules/kux-bluetooth/utssdk/app-android/bluetoothManager.uts",
		"utf8"
	);
	// Android 只有 close() 会注销 BluetoothGattCallback；只 disconnect() 会让旧 client
	// 继续向当前注册的处理器投递 notify 与服务发现，同一帧被解析多次。
	assert.equal(source.includes("gatt.close()"), true);
	assert.equal(source.includes("private closeGattClient("), true);
	// 断开回调必须释放 client，而不是只通知上层。
	const stateCallback = source.slice(
		source.indexOf("(connected: boolean, gatt: BluetoothGatt) =>"),
		source.indexOf("(services: ArrayList<BluetoothGattService> | null) =>")
	);
	assert.equal(stateCallback.includes("} else {"), true);
	assert.equal(stateCallback.includes("this.closeGattClient(deviceId, gatt, epoch);"), true);
	// 连接超时的 client 也要登记，否则断开回调丢失后就再没有引用可关。
	assert.equal(source.includes("this.retireGattClient(deviceId, gatt);"), true);
	assert.equal(source.includes("private closeAllGattClients()"), true);
	// closeBLEConnection 只能 disconnect + 登记：直接 close() 会吃掉断开通知，
	// 而丢掉引用则会让这个 client 永远无法释放。
	const closeFn = source.slice(
		source.indexOf("closeBLEConnection(options: CloseBLEConnectionOptions)"),
		source.indexOf("class AcceptThread")
	);
	assert.equal(closeFn.includes("this.retireGattClient(deviceId, gatt);"), true);
	assert.equal(closeFn.includes("gatt.disconnect();"), true);
	assert.equal(closeFn.includes("gatt.close()"), false);
});

test("a sleep result event read from the device lands in sleep_data", async (t) => {
	const r = await createRuntime(t);
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			// 0x3C 头必须走真实解析：earliestSn/latestSn 为 0 会让读取直接判定“无事件数据”，
			// 根本进不到 0x3D 循环。
			async readEventData() {
				reader.handleEventData(eventHeader(1, 1), 0x3c);
				return true;
			},
			async continueReadEventData() {
				// 一页一条睡眠事件；数量不足 maxCount，读取会在本页自然收敛。
				reader.handleEventData(eventBatch(sleepResultEvent()), 0x3d);
				return true;
			}
		}
	};
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	const read = await reader.readEventDataAuto({
		// 与调度层一致：EVENT_QUERY_TYPE_BY_TIME。
		type: 1,
		startSec: 1699900000,
		endSec: 1700100000,
		maxCount: 10,
		maxPages: 5,
		// 批次要静默 EVENT_BATCH_SETTLE_MS 才算收齐，超时必须留出这段静默窗口。
		timeoutMs: 3000,
		pageDelayMs: 0,
		persistSleepData: true,
		uploadAfterSave: true
	});
	assert.equal(read.status, "DONE");
	assert.equal(read.items.length, 1);
	assert.equal(read.savedSleepRecords, 1, "睡眠事件没有被保存");
	assert.equal(read.uploadAttempted, true);
	assert.equal(read.uploadOk, true);
	// uploaded=1 是 uploadAfterSave 的正常结果：落库与上传在同一次事件读取里完成，
	// 「最近睡眠」查的就是这张表。
	assert.deepEqual(rows(r.db, "SELECT * FROM sleep_data"), [
		{
			report_timestamp: 1700000000,
			sleep_onset_time: 25200,
			awake_time: 1800,
			light_sleep_period: 14400,
			deep_sleep_period: 7200,
			other_sleep_period: 1800,
			heart_rate_rest: 55,
			uploaded: 1
		}
	]);
	assert.equal(r.posts.length, 1);
	const recent = await r.manager.getRecentSleepData(10, null);
	assert.equal(recent.length, 1);
	assert.equal(recent[0].reportTimestamp, 1700000000);
});

test("automatic event read stops at the already-read globalSn instead of exhausting pages", async (t) => {
	const r = await createRuntime(t);
	// 水位 200：本批出现 globalSn<=200 即停，后续页只会更旧。
	r.db.prepare("UPDATE vital_sync_state SET event_global_sn=200 WHERE id=1").run();
	let continueCount = 0;
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readEventData() {
				reader.handleEventData(eventHeader(1, 10), 0x3c);
				return true;
			},
			async continueReadEventData() {
				continueCount++;
				const items = [];
				for (let i = 0; i < 9; i++)
					items.push(logDataItem(9, "6009", { ts: 1700000100 + i, globalSn: 210 + i }));
				items.push(logDataItem(9, "6009", { ts: 1700000100, globalSn: 200 }));
				reader.handleEventData(eventBatch(...items), 0x3d);
				return true;
			}
		}
	};
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	const read = await reader.readEventDataAuto({
		type: 0,
		startSec: 0,
		endSec: 0,
		maxCount: 10,
		maxPages: 20,
		timeoutMs: 3000,
		pageDelayMs: 0,
		persistSleepData: true,
		uploadAfterSave: false
	});
	assert.equal(continueCount, 1, "到达已读序号后不应再发 0x3D");
	assert.equal(read.status, "DONE");
	assert.equal(read.pages, 1);
	assert.equal(read.items.length, 9, "已读的 globalSn=200 应被过滤，只保留 9 条新事件");
});

test("a manual read does not advance the stored event globalSn", async (t) => {
	const r = await createRuntime(t);
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readEventData() {
				reader.handleEventData(eventHeader(1, 3), 0x3c);
				return true;
			},
			async continueReadEventData() {
				reader.handleEventData(
					eventBatch(
						logDataItem(9, "6009", { globalSn: 3 }),
						logDataItem(9, "6009", { globalSn: 7 }),
						logDataItem(9, "6009", { globalSn: 5 })
					),
					0x3d
				);
				return true;
			}
		}
	};
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	await reader.readEventDataAuto({
		type: 0,
		startSec: 0,
		endSec: 0,
		maxCount: 10,
		maxPages: 20,
		timeoutMs: 3000,
		pageDelayMs: 0,
		persistSleepData: false
	});
	// 手动全量读不该污染增量边界。
	assert.equal(
		r.db.prepare("SELECT event_global_sn FROM vital_sync_state WHERE id=1").get().event_global_sn,
		0
	);
});

test("a successful automatic read advances the stored globalSn to the newest seen", async (t) => {
	const r = await createRuntime(t);
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readEventData() {
				reader.handleEventData(eventHeader(1, 7), 0x3c);
				return true;
			},
			async continueReadEventData() {
				// 不足 maxCount，自然收敛；序号未必有序，代码遍历取 max。
				reader.handleEventData(
					eventBatch(
						logDataItem(9, "6009", { globalSn: 3 }),
						logDataItem(9, "6009", { globalSn: 7 }),
						logDataItem(9, "6009", { globalSn: 5 })
					),
					0x3d
				);
				return true;
			}
		}
	};
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	await reader.readEventDataAuto({
		type: 0,
		startSec: 0,
		endSec: 0,
		maxCount: 10,
		maxPages: 20,
		timeoutMs: 3000,
		pageDelayMs: 0,
		persistSleepData: true,
		uploadAfterSave: false
	});
	assert.equal(
		r.db.prepare("SELECT event_global_sn FROM vital_sync_state WHERE id=1").get().event_global_sn,
		7,
		"水位应推到本次最大 globalSn"
	);
});

test("an event sequence reset clears the stored watermark and keeps reading", async (t) => {
	const r = await createRuntime(t);
	r.db.prepare("UPDATE vital_sync_state SET event_global_sn=200 WHERE id=1").run();
	let continueCount = 0;
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readEventData() {
				reader.handleEventData(eventHeader(1, 5), 0x3c);
				return true;
			},
			async continueReadEventData() {
				continueCount++;
				// 设备归零后整批序号都远小于旧水位 200：应清零并继续翻页，而不是把它当老事件停掉。
				// 第一批给满 10 条，否则不足 maxCount 会自然收敛，测不出早停有没有误触发。
				const items = [];
				const count = continueCount == 1 ? 10 : 1;
				for (let i = 0; i < count; i++)
					items.push(logDataItem(9, "6009", { globalSn: 100 - i }));
				reader.handleEventData(eventBatch(...items), 0x3d);
				return true;
			}
		}
	};
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	const read = await reader.readEventDataAuto({
		type: 0,
		startSec: 0,
		endSec: 0,
		maxCount: 10,
		maxPages: 20,
		timeoutMs: 3000,
		pageDelayMs: 0,
		persistSleepData: true,
		uploadAfterSave: false
	});
	assert.equal(continueCount, 2, "序号回退后应继续翻页读完，而不是第一页就停");
	assert.equal(read.status, "DONE");
	assert.equal(
		r.db.prepare("SELECT event_global_sn FROM vital_sync_state WHERE id=1").get().event_global_sn,
		100,
		"回退清零后按本批最大序号重建水位"
	);
});

test("clearing all data resets the stored event globalSn", async (t) => {
	const r = await createRuntime(t);
	r.db.prepare("UPDATE vital_sync_state SET event_global_sn=200 WHERE id=1").run();
	await r.manager.clearAllData();
	const row = r.db.prepare("SELECT event_global_sn FROM vital_sync_state WHERE id=1").get();
	assert.equal(row == null || row.event_global_sn == 0, true);
});

test("manual all-events read ignores the window bound and keeps reading", async (t) => {
	const r = await createRuntime(t);
	let continueCount = 0;
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readEventData() {
				reader.handleEventData(eventHeader(1, 20), 0x3c);
				return true;
			},
			async continueReadEventData() {
				continueCount++;
			if (continueCount === 1) {
				// 满 10 条：手动全量读不设水位，不应触发 sn 早停。
				const items = [];
					for (let i = 0; i < 10; i++)
						items.push(logDataItem(9, "6009", { ts: 1600000000 + i, globalSn: 300 + i }));
					reader.handleEventData(eventBatch(...items), 0x3d);
				} else {
					// 不足 maxCount，读取自然收敛。
					reader.handleEventData(
						eventBatch(logDataItem(9, "6009", { ts: 1600000050, globalSn: 400 })),
						0x3d
					);
				}
				return true;
			}
		}
	};
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	const read = await reader.readEventDataAuto({
		type: 0,
		startSec: 0,
		endSec: 0,
		maxCount: 10,
		maxPages: 20,
		timeoutMs: 3000,
		pageDelayMs: 0,
		persistSleepData: false
	});
	assert.equal(continueCount, 2, "手动全量读不设水位，应读到设备返回不足 maxCount");
	assert.equal(read.status, "DONE");
	assert.equal(read.items.length, 11);
});

test("a sleep event whose write fails is not reported as saved", async (t) => {
	const r = await createRuntime(t);
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readEventData() {
				reader.handleEventData(eventHeader(1, 1), 0x3c);
				return true;
			},
			async continueReadEventData() {
				reader.handleEventData(eventBatch(sleepResultEvent()), 0x3d);
				return true;
			}
		}
	};
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	// 落库失败时，savedSleep 必须为 0：否则日志里 saved 在涨、库里一行没有，
	// 「读到睡眠却查不到」就会被这条日志掩盖过去。
	r.executeFailure = true;
	const read = await reader.readEventDataAuto({
		type: 1,
		startSec: 1699900000,
		endSec: 1700100000,
		maxCount: 10,
		maxPages: 5,
		timeoutMs: 3000,
		pageDelayMs: 0,
		persistSleepData: true,
		uploadAfterSave: true
	});
	assert.equal(read.savedSleepRecords, 0);
	// 写入失败要留下明确的一行，而不是静默。
	assert.equal(
		r.logs.some((entry) => entry.items.join(" ").includes("睡眠数据写入失败")),
		true
	);
	assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM sleep_data").get().n, 0);
});

test("a legacy sleep_data table is dropped and rebuilt instead of migrated", async (t) => {
	const r = await createRuntime(t);
	// 复刻旧结构：自造 id、多一个 NOT NULL 无默认值的 record_count、少一整组统计值。
	r.db.exec("DROP TABLE IF EXISTS sleep_data");
	r.db.exec(`CREATE TABLE sleep_data (
    id TEXT PRIMARY KEY, report_timestamp INTEGER NOT NULL, bedtime INTEGER NOT NULL,
    sleep_time INTEGER NOT NULL, wake_time INTEGER NOT NULL, getup_time INTEGER NOT NULL,
    record_count INTEGER NOT NULL, uploaded INTEGER DEFAULT 0)`);
	r.db.exec("INSERT INTO sleep_data VALUES ('1699999999',1699999999,25200,23000,1500,0,1200,1)");
	r.db.exec("CREATE TABLE IF NOT EXISTS sleep_status_data (timestamp INTEGER PRIMARY KEY, activity INTEGER NOT NULL)");

	const btDb = (await r.load(".cool/bluetooth/database.ts")).bluetoothDatabase;
	await btDb.close();
	await btDb.open();

	// 旧结构的行拼不出上传报文，没有迁移价值：整表丢掉重建，旧行不再保留。
	assert.deepEqual(
		r.db
			.prepare("PRAGMA table_info(sleep_data)")
			.all()
			.map((row) => row.name),
		[
			"report_timestamp",
			"sleep_onset_time",
			"awake_time",
			"light_sleep_period",
			"deep_sleep_period",
			"other_sleep_period",
			"heart_rate_rest",
			"uploaded"
		]
	);
	assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM sleep_data").get().n, 0);
	assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='sleep_status_data'").get().n, 0);

	// 旧结构下 INSERT OR IGNORE 会把 NOT NULL 冲突静默吞掉：execute 返回 true、行没进去。
	const stored = await r.manager.storeSleepData({
		reportTimestamp: 1700000000,
		sleepOnsetTime: 25200,
		awakeTime: 1800,
		lightSleepPeriod: 14400,
		deepSleepPeriod: 7200,
		otherSleepPeriod: 1800,
		heartRateRest: 55
	});
	assert.equal(stored, true);
	assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM sleep_data").get().n, 1);
	assert.equal((await r.manager.getUnuploadedSleepData()).length, 1);
});

test("sleep schema cleanup drops and rebuilds a stale table", async (t) => {
	const r = await createRuntime(t);
	r.db.exec("ALTER TABLE sleep_data ADD COLUMN stale_detail TEXT");
	r.db.exec(`INSERT INTO sleep_data
		(report_timestamp,sleep_onset_time,awake_time,light_sleep_period,deep_sleep_period,other_sleep_period,heart_rate_rest,uploaded,stale_detail)
		VALUES (1700000000,25200,1800,14400,7200,1800,55,0,'old')`);
	await r.database.close();
	await r.database.open();
	// 列集合对不上就整表重建，多出来的旧列与它那批行一起消失。
	assert.equal(
		r.db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('sleep_data') WHERE name='stale_detail'").get().n,
		0
	);
	assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM sleep_data").get().n, 0);
});

test("a failed sleep insert is reported instead of counted as saved", async (t) => {
	const r = await createRuntime(t);
	r.executeFailure = true;
	// 写入失败必须能被调用方看见：否则日志里 saved 在涨、库里一行没有。
	assert.equal(
		await r.manager.storeSleepData({
			reportTimestamp: 1700000000,
			sleepOnsetTime: 25200,
			awakeTime: 1800,
			lightSleepPeriod: 14400,
			deepSleepPeriod: 7200,
			otherSleepPeriod: 1800,
			heartRateRest: 55
		}),
		false
	);
	assert.equal(
		r.logs.some((entry) => entry.items.join(" ").includes("睡眠数据写入失败")),
		true
	);
});

test("storing the same sleep event twice only counts the first as a real insert", async (t) => {
	const r = await createRuntime(t);
	const sleep = {
		reportTimestamp: 1700000000,
		sleepOnsetTime: 25200,
		awakeTime: 1800,
		lightSleepPeriod: 14400,
		deepSleepPeriod: 7200,
		otherSleepPeriod: 1800,
		heartRateRest: 55
	};
	// 第一次是真新增；第二次同主键被 INSERT OR IGNORE 忽略，不能再算 saved 触发上传。
	assert.equal(await r.manager.storeSleepData(sleep), true);
	assert.equal(await r.manager.storeSleepData(sleep), false);
	assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM sleep_data").get().n, 1);
});

test("protocol probe accepts the documented 0x33 timestamp response to a 0x34 read", async (t) => {
	const r = await createRuntime(t);
	const { DeviceProtocolProbe } = await r.load(".cool/store/device/protocol-probe.ts");
	const event = {
		boomTimestampSeqValue: 4,
		boomTimestampLastT: 0,
		boomTimestamp: { value: 0 }
	};
	let sent = 0;
	const probe = new DeviceProtocolProbe({
		event,
		protocol: {
			async readTimestamp() {
				sent++;
				return true;
			}
		}
	});
	r.sleep = async () => {
		event.boomTimestampLastT = 0x33;
		event.boomTimestamp.value = 1760000000;
		event.boomTimestampSeqValue++;
	};

	const result = await probe.check(3000);

	assert.equal(sent, 1);
	assert.equal(result.status, "OK");
	assert.equal(result.deviceTimestamp, 1760000000);
});

test("protocol probe distinguishes timeout from an invalid timestamp response", async (t) => {
	const r = await createRuntime(t);
	const { DeviceProtocolProbe } = await r.load(".cool/store/device/protocol-probe.ts");
	const timeoutEvent = {
		boomTimestampSeqValue: 0,
		boomTimestampLastT: 0,
		boomTimestamp: { value: 0 }
	};
	const timeoutProbe = new DeviceProtocolProbe({
		event: timeoutEvent,
		protocol: {
			async readTimestamp() {
				return true;
			}
		}
	});
	r.sleep = async () => {
		r.dateOffsetMs += 1000;
	};
	assert.equal((await timeoutProbe.check(3000)).status, "TIMEOUT");

	const invalidEvent = {
		boomTimestampSeqValue: 0,
		boomTimestampLastT: 0,
		boomTimestamp: { value: 0 }
	};
	const invalidProbe = new DeviceProtocolProbe({
		event: invalidEvent,
		protocol: {
			async readTimestamp() {
				return true;
			}
		}
	});
	r.sleep = async () => {
		invalidEvent.boomTimestampLastT = 0x34;
		invalidEvent.boomTimestampSeqValue++;
	};
	assert.equal((await invalidProbe.check(3000)).status, "INVALID_RESPONSE");
});

test("protocol probe converts a thrown timestamp send into SEND_FAILED", async (t) => {
	const r = await createRuntime(t);
	const { DeviceProtocolProbe } = await r.load(".cool/store/device/protocol-probe.ts");
	const probe = new DeviceProtocolProbe({
		event: {
			boomTimestampSeqValue: 0,
			boomTimestampLastT: 0,
			boomTimestamp: { value: 0 }
		},
		protocol: {
			async readTimestamp() {
				throw new Error("write failed");
			}
		}
	});

	assert.equal((await probe.check(3000)).status, "SEND_FAILED");
});

test("device health warns on the third failed connection and survives reconstruction", async (t) => {
	const r = await createRuntime(t);
	const { DeviceHealth } = await r.load(".cool/store/device/device-health.ts");
	const health = new DeviceHealth();
	health.bind("AA:BB");
	health.recordUnresponsive();
	health.recordUnresponsive();
	assert.equal(health.warningActive.value, false);
	health.recordUnresponsive();
	assert.equal(health.failureCount.value, 3);
	assert.equal(health.warningActive.value, true);
	assert.equal(health.modalPending.value, true);
	health.acknowledgeModal();
	// Android 自定义基座会把 setStorageSync 的对象恢复为 JSON 字符串。
	r.storage.boom_device_protocol_health = JSON.stringify({
		deviceId: "AA:BB",
		failureCount: 3,
		warningActive: true,
		modalAcknowledged: true
	});

	const restored = new DeviceHealth();
	restored.bind("AA:BB");
	assert.equal(restored.failureCount.value, 3);
	assert.equal(restored.warningActive.value, true);
	assert.equal(restored.modalPending.value, false);
	restored.recordHealthyConnection();
	assert.equal(restored.failureCount.value, 0);
	assert.equal(restored.warningActive.value, false);
});

test("a history timeout reports the exact pending two-minute page", async (t) => {
	const r = await createRuntime(t);
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readVitalData() {
				return true;
			},
			async continueReadVitalData() {
				return true;
			}
		}
	};
	const reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {
		r.dateOffsetMs += 1000;
	};
	const result = await reader.readVitalRangeForward(1000, 1300);

	// 首包就超时：失败区间退化成窗口的第一页（`minutes=2` → 120 秒）。
	assert.equal(result.status, "TIMEOUT");
	assert.equal(result.failedFromSec, 1000);
	assert.equal(result.failedToSec, 1120);
});

test("a page beyond the window ends the read as confirmed no-data instead of a failure", async (t) => {
	const r = await createRuntime(t);
	let reader;
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readVitalData() {
				// 设备把整个窗口都跳过去了：这在向更新方向读时是「窗口内没有记录」的
				// 正常结论，不是超时，也不能把失败区间写到窗口之外。
				reader.vital.latestVitalDataResponse = page(1400);
				reader.vital.vitalDataResponseSeqValue++;
				return true;
			},
			async continueReadVitalData() {
				return true;
			}
		}
	};
	reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {
		r.dateOffsetMs += 1000;
	};
	// `B` 先落到窗口起点，读取才有可记账的那一段。
	r.db.exec(
		"INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,1000,1000)"
	);
	const result = await reader.readVitalRangeForward(1000, 1300);

	assert.equal(result.status, "DONE");
	assert.equal(result.failedFromSec, null);
	// 整段按「设备确认无数据」记账，`B` 才有机会越过它。
	assert.equal(
		(await (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline.getBaseline()),
		1300
	);
});

test("a cycling history page reports PAGE_STALLED with an exact failed range", async (t) => {
	const r = await createRuntime(t);
	let reader;
	// 向更新方向读时「没进展」是页面不再往后走，所以重复给同一个起点。
	const starts = [1000, 1000, 1000];
	let responseIndex = 0;
	function deliver() {
		reader.vital.latestVitalDataResponse = page(starts[responseIndex]);
		responseIndex++;
		reader.vital.vitalDataResponseSeqValue++;
		return true;
	}
	const device = {
		boundDeviceId: "device",
		beginGattTask: () => true,
		endGattTask() {},
		event: { resetDataIdentifierReassembler() {} },
		protocol: {
			async readVitalData() {
				return deliver();
			},
			async continueReadVitalData() {
				return deliver();
			}
		}
	};
	reader = new r.DeviceHistoryReader(device);
	reader.sleep = async () => {};
	const result = await reader.readVitalRangeForward(1000, 1300);

	assert.equal(result.status, "PAGE_STALLED");
	assert.equal(result.saveOk, true);
	assert.match(result.message, /历史页面未向更晚时间推进/);
	assert.equal(result.failedFromSec, 1000);
	assert.equal(result.failedToSec, 1120);
});

test("a verified stalled page does not stop the connection", async (t) => {
	const r = await createRuntime(t);
	const now = Math.floor(Date.now() / 1000);
	const from = now - 900;
	const ceiling = now - 10;
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,${from},${ceiling})`
	);
	const attempted = [];
	const reader = {
		resetVitalResponseState() {},
		async readVitalRangeForward(fromSec) {
			attempted.push(fromSec);
			return {
				status: "PAGE_STALLED",
				message: "历史页面未向更晚时间推进",
				pages: 3,
				savedRecords: 0,
				saveOk: true,
				failedFromSec: fromSec,
				failedToSec: fromSec + 120
			};
		}
	};
	const probe = {
		async check() {
			return { status: "OK", latencyMs: 10, deviceTimestamp: now };
		}
	};

	const stopReason = await r.historyRepair.repairFromBaseline(reader, probe);

	assert.deepEqual(attempted, [from]);
	// 页停滞只说明这一页没读成：设备还活着，通道继续用，`B` 停在读到的位置等下一次连接。
	assert.equal(stopReason, "COMPLETE");
	// `page=` 后面是 `formatHistorySec` 的 `秒(可读时间)` 形式，正则只校验两个时间都带括号。
	assert.match(
		r.logs.map((entry) => entry.items.join(" ")).find((line) => line.includes("历史页读取失败")),
		/status=PAGE_STALLED, page=\d+\(.+\)~\d+\(.+\)/
	);
});

test("a stalled page re-anchors in the same connection and keeps reading", async (t) => {
	const r = await createRuntime(t);
	const now = Math.floor(Date.now() / 1000);
	const from = now - 900;
	const ceiling = now - 10;
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,${from},${ceiling})`
	);
	const attempted = [];
	// 第一次撞固件的480s 倒退（模拟真机：`startSec` 退回4 页），但 `B` 已经推进了 300 秒。
	// 第二次按新的 `B` 重锚就一路读完了。
	const reader = {
		resetVitalResponseState() {},
		async readVitalRangeForward(fromSec) {
			attempted.push(fromSec);
			if (attempted.length == 1) {
				const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
				await baseline.advanceAccounted(fromSec + 300, now);
				return {
					status: "PAGE_STALLED",
					message: "历史页面未向更晚时间推进",
					pages: 12,
					savedRecords: 300,
					saveOk: true,
					failedFromSec: fromSec + 240,
					failedToSec: fromSec + 360
				};
			}
			return {
				status: "DONE",
				message: "target window complete",
				pages: 20,
				savedRecords: 600,
				saveOk: true,
				failedFromSec: null,
				failedToSec: null
			};
		}
	};
	const probe = {
		async check() {
			return { status: "OK", latencyMs: 10, deviceTimestamp: now };
		}
	};

	const stopReason = await r.historyRepair.repairFromBaseline(reader, probe);

	// 第二次必须从「上一轮真正读到的位置」重新发 0x3A，而不是从原起点重来。
	assert.deepEqual(attempted, [from, from + 300]);
	assert.equal(stopReason, "COMPLETE");
	const logs = r.logs.map((entry) => entry.items.join(" "));
	assert.ok(
		logs.some((line) => line.includes("停滞后同连接重锚续读") && line.includes("第1次")),
		"the stall is retried inside the same connection"
	);
	assert.match(logs.find((line) => line.includes("补录结束")), /重锚次数=1/);
});

test("a stalled page with no progress is not retried", async (t) => {
	const r = await createRuntime(t);
	const now = Math.floor(Date.now() / 1000);
	const from = now - 900;
	const ceiling = now - 10;
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,${from},${ceiling})`
	);
	// 一页都没推进：再发一次 0x3A 也是问同一段，设备答不出就是答不出。
	const attempted = [];
	const reader = {
		resetVitalResponseState() {},
		async readVitalRangeForward(fromSec) {
			attempted.push(fromSec);
			return {
				status: "PAGE_STALLED",
				message: "历史页面未向更晚时间推进",
				pages: 0,
				savedRecords: 0,
				saveOk: true,
				failedFromSec: fromSec,
				failedToSec: fromSec + 120
			};
		}
	};
	const probe = {
		async check() {
			return { status: "OK", latencyMs: 10, deviceTimestamp: now };
		}
	};

	await r.historyRepair.repairFromBaseline(reader, probe);

	assert.deepEqual(attempted, [from]);
});

test("a successful post-timeout probe resets frames and lets the connection finish", async (t) => {
	const r = await createRuntime(t);
	const now = Math.floor(Date.now() / 1000);
	const from = now - 900;
	const ceiling = now - 10;
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,${from},${ceiling})`
	);
	const attempted = [];
	let resetCount = 0;
	const reader = {
		resetVitalResponseState() {
			resetCount++;
		},
		async readVitalRangeForward(fromSec) {
			attempted.push(fromSec);
			return {
				status: "TIMEOUT",
				message: "wait vital response timeout",
				pages: 0,
				savedRecords: 0,
				saveOk: true,
				failedFromSec: fromSec,
				failedToSec: fromSec + 120
			};
		}
	};
	const probe = {
		async check() {
			return { status: "OK", latencyMs: 10, deviceTimestamp: now };
		}
	};

	const stopReason = await r.historyRepair.repairFromBaseline(reader, probe);

	assert.deepEqual(attempted, [from]);
	assert.equal(resetCount, 1, "a successful post-timeout probe resets partial history frames");
	assert.equal(stopReason, "COMPLETE");
});

test("a failed post-timeout probe stops the connection without accounting the page", async (t) => {
	const r = await createRuntime(t);
	const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
	const now = Math.floor(Date.now() / 1000);
	const from = now - 900;
	const ceiling = now - 10;
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,${from},${ceiling})`
	);
	const attempted = [];
	const reader = {
		async readVitalRangeForward(fromSec) {
			attempted.push(fromSec);
			return {
				status: "TIMEOUT",
				message: "wait vital response timeout",
				pages: 0,
				savedRecords: 0,
				saveOk: true,
				failedFromSec: fromSec,
				failedToSec: fromSec + 120
			};
		}
	};
	const probe = {
		async check() {
			return { status: "TIMEOUT", latencyMs: 3000, deviceTimestamp: 0 };
		}
	};

	const stopReason = await r.historyRepair.repairFromBaseline(reader, probe);

	assert.deepEqual(attempted, [from]);
	assert.equal(stopReason, "DEVICE_UNRESPONSIVE");
	// 设备不回就是失败：`B` 一步都不能动，这一段留到下一次连接重读。
	assert.equal(await baseline.getBaseline(), from);
});

test("a device that never answers never advances the baseline", async (t) => {
	const r = await createRuntime(t);
	const baseline = (await r.load(".cool/bluetooth/history/baseline.ts")).historyBaseline;
	const now = Math.floor(Date.now() / 1000);
	const from = now - 130;
	const to = now - 10;
	r.db.exec(
		`INSERT OR REPLACE INTO vital_sync_state (id,baseline_sec,classified_until_sec) VALUES (1,${from},${to})`
	);
	const reader = {
		resetVitalResponseState() {},
		async readVitalRangeForward() {
			return {
				status: "TIMEOUT",
				message: "wait vital response timeout",
				pages: 0,
				savedRecords: 0,
				saveOk: true,
				failedFromSec: from,
				failedToSec: to
			};
		}
	};
	const probe = {
		async check() {
			return { status: "OK", latencyMs: 10, deviceTimestamp: now };
		}
	};

	// 反复连接、反复不回：`B` 原地不动。没有回答不等于「设备没有这一段」——把它折算成
	// 记账会让 `B` 以每次一页的速度啃掉历史，而设备里可能真有这段数据。
	for (let i = 0; i < 3; i++)
		assert.equal(await r.historyRepair.repairFromBaseline(reader, probe), "COMPLETE");
	assert.equal(await baseline.getBaseline(), from);
});

test("scheduler keeps automatic work queued when the initial protocol probe fails", async (t) => {
	const r = await createRuntime(t);
	const { DeviceGattScheduler } = await r.load(".cool/store/device/gatt-scheduler.ts");
	let restored = 0;
	let failures = 0;
	let healthy = 0;
	const device = {
		boundDeviceId: "AA:BB",
		isGattTaskBusy: () => false,
		// 探活会读回设备时间，偏了就会请求校时；这些用例只关心队列/健康计数，
		// 一律按「冷却中拒绝」处理，避免多出一条 timeSync 任务影响断言。
		broadcast: { tryEnqueueTimeSync: () => false },
		getGattTaskName: () => "",
		connection: {
			async switchToConnectMode() {
				return true;
			},
			async switchToBroadcastMode() {
				restored++;
			},
			async disconnectDevice() {}
		},
		protocolProbe: {
			async check() {
				return { status: "TIMEOUT", latencyMs: 3000, deviceTimestamp: 0 };
			}
		},
		health: {
			recordUnresponsive() {
				failures++;
			},
			recordHealthyConnection() {
				healthy++;
			}
		},
		state: { error: { value: "" } }
	};
	const scheduler = new DeviceGattScheduler(device);
	scheduler.enqueueHistoryRepair("timer");

	await scheduler.flush("timer");

	assert.equal(scheduler.queue.tasks.length, 1);
	assert.equal(failures, 1);
	assert.equal(healthy, 0);
	assert.equal(restored, 1);
});

test("scheduler clears device failures only after a fully responsive flush", async (t) => {
	const r = await createRuntime(t);
	const { DeviceGattScheduler } = await r.load(".cool/store/device/gatt-scheduler.ts");
	let healthy = 0;
	let synced = 0;
	const device = {
		boundDeviceId: "AA:BB",
		isGattTaskBusy: () => false,
		// 探活会读回设备时间，偏了就会请求校时；这些用例只关心队列/健康计数，
		// 一律按「冷却中拒绝」处理，避免多出一条 timeSync 任务影响断言。
		broadcast: { tryEnqueueTimeSync: () => false },
		getGattTaskName: () => "",
		connection: {
			async switchToConnectMode() {
				return true;
			},
			async switchToBroadcastMode() {},
			async disconnectDevice() {}
		},
		protocolProbe: {
			async check() {
				return { status: "OK", latencyMs: 10, deviceTimestamp: 1760000000 };
			}
		},
		health: {
			recordUnresponsive() {},
			recordHealthyConnection() {
				healthy++;
			}
		},
		history: {
			// 同一次连接里把 `[B, stableCeiling)` 读完即算成功；这里的桩只为让补录
			// 走完整条路径（含 `markHistorySynced`），不模拟设备行为。
			async readVitalRangeForward(fromSec, toSec) {
				await (
					await r.load(".cool/bluetooth/history/baseline.ts")
				).historyBaseline.advanceAccounted(toSec, Math.floor(Date.now() / 1000));
				return {
					status: "DONE",
					message: "target window complete",
					pages: 1,
					savedRecords: 0,
					saveOk: true
				};
			}
		},
		tick: {
			markHistorySynced() {
				synced++;
			}
		},
		state: { error: { value: "" } }
	};
	const scheduler = new DeviceGattScheduler(device);
	scheduler.enqueueHistoryRepair("timer");

	await scheduler.flush("timer");

	assert.equal(scheduler.queue.tasks.length, 0);
	assert.equal(healthy, 1);
	assert.equal(synced, 1);
});

test("device pages render the decoupled protocol-health warning", async () => {
	const component = await readFile("pages/device/components/DeviceHealthWarning.uvue", "utf8");
	const indexPage = await readFile("pages/device/index.uvue", "utf8");
	const detailPage = await readFile("pages/device/detail.uvue", "utf8");
	assert.equal(component.includes("warningActive"), true);
	assert.equal(component.includes("modalPending"), true);
	assert.equal(component.includes("acknowledgeModal"), true);
	assert.match(component, /const modalPending = computed<boolean>/);
	assert.match(component, /watch\(\s*modalPending,/);
	assert.doesNotMatch(component, /watch\(\s*\(\)\s*=>/);
	assert.equal(indexPage.includes("<DeviceHealthWarning"), true);
	assert.equal(detailPage.includes("<DeviceHealthWarning"), true);
});

test("the repair popup offers only the full-window read", async () => {
	const popup = await readFile("pages/device/components/HistoryRepairPopup.uvue", "utf8");
	const page = await readFile("pages/device/test.uvue", "utf8");
	const repair = await readFile(".cool/store/device/history/repair.ts", "utf8");
	// 「设备不回」不再是需要跨连接记住的状态：没有审计记录，也就没有「已放弃页」列表
	// 和逐页重读入口，弹窗只剩「把 `[B, 记账上限)` 读一整段」这一件事。
	assert.equal(popup.includes("已放弃历史页"), false);
	assert.equal(popup.includes("retry-abandoned"), false);
	assert.equal(popup.includes("abandoned"), false);
	assert.equal(page.includes("retryAbandoned"), false);
	assert.equal(repair.includes("abandon"), false);
});

test("event backfill enqueues a normal read and flushes itself", async (t) => {
	const r = await createRuntime(t);
	const { DeviceGattScheduler } = await r.load(".cool/store/device/gatt-scheduler.ts");
	const device = { boundDeviceId: "AA:BB" };
	const scheduler = new DeviceGattScheduler(device);
	// 兜底没有广播帧来推它：入队（以及「已有 readEvent 排队」这条回队路径）都必须自己
	// 触发一次 flush，否则任务会一直等到下一次 `eventSeq` 变化——那正是它要兜的漏。
	const flushes = [];
	scheduler.requestFlush = (reason) => {
		flushes.push(reason);
	};
	assert.equal(scheduler.enqueueEventBackfill("AA:BB", "timer"), true);
	assert.deepEqual(flushes, ["timer"]);
	assert.equal(scheduler.queue.tasks.length, 1);
	assert.equal(scheduler.queue.tasks[0].eventSeq, -1);
	assert.equal(scheduler.queue.tasks[0].priority, "normal");
	// 第二次入队命中同一个 key，不新增任务，但仍要触发 flush。
	assert.equal(scheduler.enqueueEventBackfill("AA:BB", "timer"), true);
	assert.deepEqual(flushes, ["timer", "timer"]);
	assert.equal(scheduler.queue.tasks.length, 1);
	// 没有绑定设备时不入队也不 flush。
	assert.equal(scheduler.enqueueEventBackfill("", "timer"), false);
	assert.equal(flushes.length, 2);
});

test("the heartbeat reads events about once an hour", async (t) => {
	const r = await createRuntime(t);
	const calls = [];
	const tick = new r.DeviceTick({
		boundDeviceId: "AA:BB",
		biometric: { info: { value: null }, read() {} }, profile: { readInfo() {} },
		broadcast: { getBroadcastAgeMs: () => 0 },
		presence: { canAttemptConnect: () => true, isAbsent: () => false },
		scheduler: {
			enqueueEventBackfill(deviceId, reason) {
				calls.push({ deviceId, reason });
				return true;
			}
		}
	});
	const minutes = (n) => {
		r.dateOffsetMs += n * 60 * 1000;
	};
	// 从没读过：首次心跳就投一次（App 关闭期间产生的睡眠事件没有广播来提醒）。
	tick.maybeBackfillEvents();
	assert.deepEqual(calls, [{ deviceId: "AA:BB", reason: "timer" }]);
	// 一小时内不重复投，不看上一次读成没读成。
	minutes(59);
	tick.maybeBackfillEvents();
	assert.equal(calls.length, 1);
	minutes(2);
	tick.maybeBackfillEvents();
	assert.equal(calls.length, 2);
	// 没绑定设备时不投。
	const unbound = new r.DeviceTick({
		boundDeviceId: "",
		biometric: { info: { value: null }, read() {} }, profile: { readInfo() {} },
		broadcast: { getBroadcastAgeMs: () => 0 },
		presence: { canAttemptConnect: () => true, isAbsent: () => false },
		scheduler: { enqueueEventBackfill: () => false }
	});
	unbound.maybeBackfillEvents();
	assert.equal(unbound.lastEventReadAt, 0);
});

test("a backfilled event read runs without a broadcast to push it", async (t) => {
	const r = await createRuntime(t);
	const { DeviceGattScheduler } = await r.load(".cool/store/device/gatt-scheduler.ts");
	let reads = 0;
	const device = {
		boundDeviceId: "AA:BB",
		isGattTaskBusy: () => false,
		// 探活会读回设备时间，偏了就会请求校时；这些用例只关心队列/健康计数，
		// 一律按「冷却中拒绝」处理，避免多出一条 timeSync 任务影响断言。
		broadcast: { tryEnqueueTimeSync: () => false },
		getGattTaskName: () => "",
		connection: {
			async switchToConnectMode() {
				return true;
			},
			async switchToBroadcastMode() {},
			async disconnectDevice() {}
		},
		protocolProbe: {
			async check() {
				return { status: "OK", latencyMs: 10, deviceTimestamp: 1760000000 };
			}
		},
		health: { recordUnresponsive() {}, recordHealthyConnection() {} },
		history: {
			async readEventDataAuto() {
				reads++;
				return {
					status: "DONE",
					message: "",
					pages: 1,
					items: [],
					savedSleepRecords: 0,
					saveOk: true,
					uploadAttempted: false,
					uploadOk: false
				};
			},
			formatEventAutoBrief: () => ""
		},
		state: { error: { value: "" } }
	};
	const scheduler = new DeviceGattScheduler(device);
	// 入队不在这里自动 flush（否则会与下面的显式 flush 并发）：只验证队列内容。
	scheduler.requestFlush = () => {};
	scheduler.enqueueEventBackfill("AA:BB", "timer");

	await scheduler.flush("timer");

	// 兜底任务不依赖 `eventSeq`（-1），执行完队列清空：广播那条路断了以后，它是事件读取
	// 唯一的去路。
	assert.equal(reads, 1);
	assert.equal(scheduler.queue.tasks.length, 0);
});

test("a burst of cached broadcast frames does not trigger a time sync", async (t) => {
	const r = await createRuntime(t);
	const { DeviceBroadcast } = await r.load(".cool/store/device/broadcast/index.ts");
	const syncs = [];
	const device = {
		boundDeviceId: "AA:BB",
		currentDeviceId: "",
		realtime: { value: null },
		broadcastDebug: { value: null },
		event: { boomTimestamp: { value: 0 }, lastNotifyAtValue: 0 },
		scheduler: {
			enqueueTimeSync(diffSec, broadcastUtc) {
				syncs.push({ diffSec, broadcastUtc });
			}
		},
		getDisplayDeviceName: () => "BOOM-0001"
	};
	const broadcast = new DeviceBroadcast(device);
	const ctx = {
		source: "broadcast",
		deviceId: "AA:BB",
		name: "BOOM-0001",
		rssi: -50,
		rawHex: "",
		vHex: ""
	};
	/** 一帧广播：`skewSec` 就是「设备 utc 比手机时间慢多少」。 */
	const frame = (skewSec) => {
		const nowMs = Date.now() + r.dateOffsetMs;
		return {
			utc: Math.floor(nowMs / 1000) - skewSec,
			receivedAt: nowMs,
			eventSeq: 1,
			hasNewEvent: false,
			batteryStatus: 0,
			batteryStatusLabel: "正常",
			ppgAttached: true,
			behavior: 0,
			behaviorLabel: "静止",
			activity: 0,
			activityLabel: "静止",
			hr: 60,
			hrValid: true,
			ppi: 1000,
			ppiValid: true,
			rmssd: 0,
			rmssdValid: false,
			spo2Pct: 0,
			spo2Valid: false,
			bhr: 0,
			bhrValid: false,
			stepsEveryday: 0,
			calorieKcal: 0,
			voltageMv: 3300,
			voltageV: 3.3
		};
	};

	// 扫描缓存积压：同一秒里倒出好几帧，utc 横跨 90 秒，最后一帧追上了手机时间。
	// 单帧看「diff=90s」和真偏差一模一样，据此校时就是上午那两次误判。
	for (const skewSec of [90, 60, 30]) {
		assert.equal(broadcast.handleInvalidBroadcastTime(ctx, frame(skewSec)), true);
	}
	// 缓存滞后只丢弃这几帧，一次校时都不该发。
	assert.equal(syncs.length, 0);
	// 追上来的一帧是可信的，同时把待确认的偏差清掉。
	assert.equal(broadcast.handleInvalidBroadcastTime(ctx, frame(1)), false);
	assert.equal(broadcast.timeSync.driftElapsedMs(), 0);

	// 真偏差：每一帧都在，且等再久也不会缩小 —— 要等够确认窗口才校时。
	assert.equal(broadcast.handleInvalidBroadcastTime(ctx, frame(600)), true);
	assert.equal(syncs.length, 0, "第一帧只观察，不立刻校时");
	r.dateOffsetMs += 1000;
	assert.equal(broadcast.handleInvalidBroadcastTime(ctx, frame(600)), true);
	assert.equal(syncs.length, 0, "确认窗口内继续观察");
	r.dateOffsetMs += 5000;
	assert.equal(broadcast.handleInvalidBroadcastTime(ctx, frame(600)), true);
	assert.equal(syncs.length, 1, "持续偏差才校时");
	assert.equal(syncs[0].diffSec, 600);
});

test("a time sync is only accepted when the device reads back the value we wrote", async (t) => {
	const r = await createRuntime(t);
	const { DeviceGattScheduler } = await r.load(".cool/store/device/gatt-scheduler.ts");
	/** 每次 sleep 推进虚拟时钟，超时窗口不用真等 3 秒。 */
	const advanceClock = (fn) => {
		let sleeps = 0;
		r.sleep = async () => {
			sleeps++;
			r.dateOffsetMs += 200;
			if (fn != null) fn(sleeps);
		};
	};
	/** `readBackOffsetSec` 模拟设备回显的值：0 表示写成功，负数表示回了改前的旧值。 */
	const makeDevice = (readBackOffsetSec) => {
		const calls = { ok: 0, failed: 0 };
		let sentSec = 0;
		const device = {
			beginGattTask: () => true,
			endGattTask: () => {},
			event: { boomTimestampSeqValue: 0, boomTimestamp: { value: 0 } },
			protocol: {
				async setTimestamp(sec) {
					sentSec = sec;
					return true;
				},
				async readTimestamp() {
					device.event.boomTimestamp.value = sentSec + readBackOffsetSec;
					device.event.boomTimestampSeqValue += 1;
					return true;
				}
			},
			broadcast: {
				markTimeSyncOk() {
					calls.ok++;
				},
				markBoundDeviceUnavailable() {
					calls.failed++;
				}
			}
		};
		return { scheduler: new DeviceGattScheduler(device), calls, device, sent: () => sentSec };
	};
	const timeSyncTask = () => ({
		seq: 1,
		key: "timeSync",
		kind: "timeSync",
		priority: "urgent",
		deviceId: "",
		manualName: "",
		manualRunner: null,
		manualResolve: null,
		eventSeq: 0,
		diffSec: 600,
		broadcastUtc: 0,
		historyReason: "timer"
	});

	advanceClock();
	const applied = makeDevice(0);
	await applied.scheduler.runTimeSync(timeSyncTask());
	assert.deepEqual(applied.calls, { ok: 1, failed: 0 });

	// 设备没真的改（回显旧值）：只判「有没有新帧」的旧实现会把它当成功，之后既不重试
	// 也不提示，用户看到的就是「一直在校时、时间永远对不上」。
	advanceClock();
	const stale = makeDevice(-3600);
	await stale.scheduler.runTimeSync(timeSyncTask());
	assert.deepEqual(stale.calls, { ok: 0, failed: 1 });
	assert.equal(
		r.logs.some((entry) => `${entry.items.join(" ")}`.includes("回读不一致")),
		true,
		"失败原因要写进日志，便于区分「没回帧」和「回了但没生效」"
	);

	// 写入回显和读取回显是两帧：中间夹一帧旧值也不该误判失败，等到一致的那帧为止。
	const mixed = makeDevice(-3600);
	advanceClock((sleeps) => {
		if (sleeps != 2) return;
		mixed.device.event.boomTimestamp.value = mixed.sent();
		mixed.device.event.boomTimestampSeqValue += 1;
	});
	await mixed.scheduler.runTimeSync(timeSyncTask());
	assert.deepEqual(mixed.calls, { ok: 1, failed: 0 });
});

test("wear location is read from and written to the device as a whole packet", async () => {
	const bio = await readFile(".cool/store/device/biometric.ts", "utf8");
	assert.equal(bio.includes("setWearLocation"), true);
	assert.equal(bio.includes("readWearLocation"), true);
	assert.equal(bio.includes("ppgPosition"), true);
	// 0x35 整包覆盖：必须先拿到完整结构再改一个字段，不能单发一字节。
	assert.equal(bio.includes("ensureOnce"), true);
	assert.equal(bio.includes("readOnce"), true);
	assert.equal(bio.includes("writeOnce"), true);
	// 完整结构必须落在 biometric，页面显示才有唯一数据源
	assert.equal(bio.includes("applyInfo"), true);
	assert.equal(bio.includes("info: VitalBiometric"), true);
	assert.equal(bio.includes("infoSeq"), true);
	assert.equal(bio.includes("infoReceivedAt"), true);
	assert.equal(bio.includes("validateBiometric"), true);

	const store = await readFile(".cool/store/device/index.ts", "utf8");
	assert.equal(store.includes("readonly biometric"), true);
	// 佩戴位置状态集中在 biometric.ts，Device 只做组合
	assert.equal(store.includes("currentWearLocation"), false);
	assert.equal(bio.includes("currentWearLocation"), true);
	assert.equal(bio.includes("pendingWearLocation"), true);
	assert.equal(bio.includes("queue("), true);

	// 任何 0x35/0x36 响应都要同步到 biometric，不能只更新 event 层
	const handler = await readFile(".cool/store/device/event-handler.ts", "utf8");
	assert.equal(handler.includes("biometric.applyInfo"), true);
	// 生物识别状态只允许存在 biometric.ts，event-handler 不能再留一份
	assert.equal(handler.includes("biometricInfo"), false);

	// 页面不再直接落本地，必须走 store 的读写入口。
	for (const f of [
		"pages/device/detail.uvue",
		"pages/device/index.uvue",
		"pages/device/components/PairingState.uvue"
	]) {
		const src = await readFile(f, "utf8");
		assert.equal(src.includes("saveWearLocation"), false, `${f} 仍直接写本地佩戴位置`);
	}
});

test("device phase lives in DeviceState and pages use derived checks", async () => {
	const state = await readFile(".cool/store/device/state.ts", "utf8");
	assert.equal(state.includes("isPairingFlow"), true);
	assert.equal(state.includes("isGattConnected"), true);
	assert.equal(state.includes("hasError"), true);

	const page = await readFile("pages/device/index.uvue", "utf8");
	assert.equal(page.includes("deviceStore.status"), false);
	assert.equal(page.includes("deviceStore.state.isPairingFlow"), true);
	// 已绑定设备不显示「去配对」，也不进配对页
	assert.equal(page.includes("deviceStore.state.isBound() == false"), true);
});

test("queue merges same key and keeps the latest params", async (t) => {
	const r = await createRuntime(t);
	const { GattQueue } = await r.load(".cool/store/device/gatt-scheduler.ts");
	const queue = new GattQueue();
	const first = queue.makeTask("readEvent", "normal", "readEvent:AA");
	first.eventSeq = 1;
	queue.enqueue(first);
	const second = queue.makeTask("readEvent", "normal", "readEvent:AA");
	second.eventSeq = 9;
	queue.enqueue(second);
	// 同 key 只留一个，参数用最新的（事件序号必须取最大那个）。
	assert.equal(queue.size, 1);
	const taken = queue.takeNext();
	assert.equal(taken.eventSeq, 9);
	assert.equal(queue.size, 0);
});

test("queue orders by priority, not by seq", async (t) => {
	const r = await createRuntime(t);
	const { GattQueue } = await r.load(".cool/store/device/gatt-scheduler.ts");
	const queue = new GattQueue();
	queue.enqueue(queue.makeTask("historyRepair", "tail", "historyRepair"));
	queue.enqueue(queue.makeTask("readEvent", "normal", "readEvent:AA"));
	queue.enqueue(queue.makeTask("manualCommand", "urgent", "manualCommand:3"));
	assert.equal(queue.takeNext().kind, "manualCommand");
	assert.equal(queue.takeNext().kind, "readEvent");
	assert.equal(queue.takeNext().kind, "historyRepair");
});

test("deferred key is skipped until the next round", async (t) => {
	const r = await createRuntime(t);
	const { GattQueue } = await r.load(".cool/store/device/gatt-scheduler.ts");
	const queue = new GattQueue();
	queue.enqueue(queue.makeTask("timeSync", "urgent", "timeSync"));
	queue.defer("timeSync");
	assert.equal(queue.takeNext(), null);
	queue.resetDeferred();
	assert.equal(queue.takeNext().kind, "timeSync");
});

test("readEvent key carries deviceId so devices do not overwrite each other", async (t) => {
	const r = await createRuntime(t);
	const { GattQueue } = await r.load(".cool/store/device/gatt-scheduler.ts");
	const queue = new GattQueue();
	queue.enqueue(queue.makeTask("readEvent", "normal", "readEvent:AA"));
	queue.enqueue(queue.makeTask("readEvent", "normal", "readEvent:BB"));
	assert.equal(queue.size, 2);
});
