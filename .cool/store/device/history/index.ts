/**
 * 历史链路门面：组合 VitalReader / EventReader，暴露 UI ref 和 RangeReader。
 *
 * 读取逻辑在 vital.ts / event.ts，睡眠落库在 sleep.ts，日志在 log.ts，补录编排在 repair.ts。
 */
import { ref } from "vue";
import type {
	EventDataHeaderResponse,
	LogDataItem,
	VitalDataQueryResponse
} from "../../../bluetooth";
import type { Device } from "../index";
import { VitalReader } from "./vital";
import { EventReader } from "./event";

export type HistoryReadStatus =
	"DONE" | "STOPPED" | "LIMIT" | "TIMEOUT" | "PAGE_STALLED" | "SEND_FAILED";

export type HistoryReadProgress = {
	phase: string;
	page: number;
	message: string;
};

export type VitalAutoReadOptions = {
	startSec: number;
	direction: number;
	minutes: number;
	maxPages?: number;
	pageDelayMs?: number;
	timeoutMs?: number;
	/** 自动持久化补录不需要把所有已落库页面继续留在内存；手动导出默认保留。 */
	retainResponses?: boolean;
	shouldStop?: () => boolean;
	onProgress?: (progress: HistoryReadProgress) => void;
	persistPage?: (response: VitalDataQueryResponse) => Promise<boolean>;
};

export type VitalAutoReadResult = {
	status: HistoryReadStatus;
	message: string;
	pages: number;
	responses: VitalDataQueryResponse[];
	done: boolean;
	stoppedByLimit: boolean;
	savedRecords: number;
	saveOk: boolean;
	/**
	 * 本轮被跳过的记账。窗口左端晚于 `B` 时为 `true`：数据照常落库，`B` 一步不动。
	 * 见 `readVitalRange` 里的记账前提。
	 */
	skippedAccounting: boolean;
	/** 本轮是否喊了心跳去排上传；不等待上传结果。 */
	uploadScheduled: boolean;
	failedFromSec: number | null;
	failedToSec: number | null;
};

/**
 * 手动读取的可选项。生产调用（`repairFromBaseline`）传 `null`，行为等同于正式链路的默认：
 * 不保留页面、不接受外部停止、日志标签是「基准补录」。测试页靠这三个开关把手动读取接到
 * 同一条链路上，而不是另开一条旁路。
 */
export type VitalRangeReadOptions = {
	/** 保留本次解析的每一页供导出；自动补录不需要，长读取期间留在内存里是浪费。 */
	retainResponses?: boolean;
	/** 外部停止信号（测试页的「停止当前读取」），与内部结束条件取或。 */
	shouldStop?: (() => boolean) | null;
	/** 日志标签；`null` 时用「基准补录」。 */
	label?: string;
	/**
	 * 0x3A 的读取方向：`0`=向更早（从窗口右端往回翻页）、`1`=向更新。缺省 `1`。
	 *
	 * 窗口始终写作 `[fromSec, toSec)`，方向只决定从哪一端开始翻，翻页结束条件随之取反。
	 * `0` 翻的正是 `B` 已确认过的那一段，所以那一轮一律不记账，见 `readVitalRange`。
	 */
	direction?: number;
	/** 每页分钟数（`0x3A`/`0x3B` 都只接受 2 或 5）。缺省 2。 */
	minutes?: number;
	/**
	 * 只读观测：`true` 时逐页落库照常但一步都不推进 `B`（纯协议测试）；
	 * `false`/缺省时按记账规则推进 `B`（正式补录、挂钩 B 的测试读取）。
	 */
	readOnly?: boolean;
	/**
	 * 每解析一页报一次进度，供测试页刷新"读取中"UI。参数是已读页数与已落库秒数。
	 * 自动补录不传——高频回调只为界面服务，不进生产链路。
	 */
	onProgress?: ((pages: number, saved: number) => void) | null;
};

/**
 * 历史补录编排只依赖读取层公开的「一段顺序读取」能力：窗口两端由 `B` 与 `stableCeiling`
 * 给出，不需要先在本地推出一张待补区间清单。
 *
 * `options` **必须显式传**，不需要就传 `null`。UTS 里实现接口的方法算覆盖，覆盖方法不许声明
 * 默认值；接口上的 `options?` 也不会被生成成默认值，写成可选一样会报「No value passed」。
 */
export interface RangeReader {
	resetVitalResponseState(): void;
	readVitalRangeForward(
		fromSec: number,
		toSec: number,
		options: VitalRangeReadOptions | null
	): Promise<VitalAutoReadResult>;
}

export type EventAutoReadOptions = {
	type: number;
	startSec: number;
	endSec: number;
	maxCount: number;
	maxPages?: number;
	pageDelayMs?: number;
	timeoutMs?: number;
	persistSleepData?: boolean;
	uploadAfterSave?: boolean;
	shouldStop?: () => boolean;
	onProgress?: (progress: HistoryReadProgress) => void;
	onHeader?: (header: EventDataHeaderResponse) => void;
	onBatch?: (items: LogDataItem[], page: number) => void;
};

export type EventAutoReadResult = {
	status: HistoryReadStatus;
	message: string;
	header: EventDataHeaderResponse | null;
	pages: number;
	items: LogDataItem[];
	done: boolean;
	stoppedByLimit: boolean;
	savedSleepRecords: number;
	saveOk: boolean;
	uploadAttempted: boolean;
	uploadOk: boolean;
};

export class DeviceHistoryReader implements RangeReader {
	readonly device: Device;
	readonly vital: VitalReader;
	readonly event: EventReader;

	/* ===== UI 快照：页面读这三个 ref ===== */
	vitalDataResponse = ref<VitalDataQueryResponse | null>(null);
	eventDataHeader = ref<EventDataHeaderResponse | null>(null);
	eventDataList = ref<LogDataItem[]>([]);

	private displaySuspended: boolean = false;

	constructor(device: Device) {
		this.device = device;
		this.vital = new VitalReader(this);
		this.event = new EventReader(this);
	}

	isDisplaySuspended(): boolean {
		return this.displaySuspended;
	}

	setDisplaySuspended(suspended: boolean): void {
		this.displaySuspended = suspended;
		if (suspended == false) {
			this.publishSnapshot();
		}
	}

	private publishSnapshot(): void {
		if (this.vital.latestVitalDataResponse != null) {
			this.vitalDataResponse.value = this.vital.latestVitalDataResponse;
		}
		if (this.event.latestEventDataHeader != null) {
			this.eventDataHeader.value = this.event.latestEventDataHeader;
		}
		this.eventDataList.value = this.event.eventDataListRaw.slice();
	}

	/* ===== notify 入口：解析后转给对应 reader ===== */

	resetVitalResponseState(): void {
		this.vital.resetVitalResponseState();
	}

	handleVitalData(vHex: string, t: number): void {
		this.vital.handleVitalData(vHex, t);
	}

	handleEventData(vHex: string, t: number): void {
		this.event.handleEventData(vHex, t);
	}

	/* ===== 读取入口 ===== */

	async readVitalRangeForward(
		fromSec: number,
		toSec: number,
		options: VitalRangeReadOptions | null
	): Promise<VitalAutoReadResult> {
		return await this.vital.readVitalRangeForward(fromSec, toSec, options);
	}

	async readEventDataAuto(options: EventAutoReadOptions): Promise<EventAutoReadResult> {
		return await this.event.readEventDataAuto(options);
	}
}
