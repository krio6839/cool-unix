import { config } from "@/config";
import { router } from "../router";
import {
	formatAppClock,
	formatAppDay,
	formatAppIsoTime,
	getAppTimezone
} from "../utils/timezone";
//#ifdef APP-ANDROID
//@ts-ignore
import { saveLogToDownloads } from "@/uni_modules/boom-csv-saver";
//#endif

export type DiagnosticLogLevel = "debug" | "info" | "warn" | "error";

export type DiagnosticRequestContext = {
	method: string;
	url: string;
	statusCode?: number;
	code?: number;
	message?: string;
	duration?: number;
	detail?: any | null;
};

const MAX_LOGS = 1000;
/**
 * 累积多少条就自动落盘一个 txt。
 *
 * 内存只保留最近 MAX_LOGS 条，长时间运行的详细日志会被覆盖掉。落盘是另一条
 * 不受上限约束的路径：攒够一批就写进 Download/BOOM/logs，排查时按时间取文件
 * 即可，不再受“1000 行缓冲区”限制。
 *
 * 500 条约 100KB：一轮 120 秒补录（约 82 页）大致就是一个文件，既能一次看完整轮，
 * 又不会大到打不开。
 */
const ARCHIVE_FLUSH_COUNT = 500;
/**
 * 即使没攒够，每隔这么久也落盘一次（前提是已有 ARCHIVE_FLUSH_MIN_COUNT 条）。
 *
 * 只按数量触发的话，空闲期那点零散日志会一直留在内存里，进程被杀就没了；
 * 这条时间线保证“每隔一段时间存成一个文件”在空闲时也成立。
 * 下限用于避免空闲时每 5 分钟写出一个只有几行的碎文件。
 */
const ARCHIVE_FLUSH_INTERVAL_MS = 5 * 60 * 1000;
const ARCHIVE_FLUSH_MIN_COUNT = 30;
/** 落盘缓冲的上限，防止写文件持续失败时内存无限增长。 */
const ARCHIVE_BUFFER_LIMIT = 5000;
/**
 * 报错单独存一份：流水文件里 error 行会被前后几百条 info 夹住，排查时得从头翻。
 * 这里只收 level=error，攒够或超时就写 error-*.txt；error 行同时仍留在流水里，
 * 保留“报错前后发生了什么”的上下文。
 */
const ERROR_FLUSH_COUNT = 5;
/**
 * 报错稀少，可能半天只有一条，之后很久没有新日志。靠定时器兜底落盘，
 * 不能像流水那样等“下一条日志顺带检查”。
 */
const ERROR_FLUSH_DELAY_MS = 5 * 1000;
const ERROR_BUFFER_LIMIT = 500;

type DiagnosticArchiveEntry = {
	text: string;
	day: string;
	clock: string;
	timezone: string;
};

function stringify(value: any | null): string {
	if (value == null) return "";
	if (typeof value == "string") return value;
	if (typeof value == "number" || typeof value == "boolean") return `${value}`;
	// Error 的 message 是不可枚举属性，JSON.stringify 只会得到 {}，
	// 报错内容会整段丢失。UTS 的 Error 只有 name/message，没有 stack。
	if (value instanceof Error) {
		return `${value.name}: ${value.message}`;
	}

	try {
		return JSON.stringify(value);
	} catch (_e) {
		return `${value}`;
	}
}

function getCurrentRoute(): string {
	try {
		return router.path();
	} catch (_e) {
		return "";
	}
}

class Diagnostics {
	private initialized = false;
	private logs: string[] = [];
	/** 待落盘的日志。攒够一批或超时就写一个 txt 文件。 */
	private archiveBuffer: DiagnosticArchiveEntry[] = [];
	/** 待落盘的报错，单独成文件。 */
	private errorBuffer: DiagnosticArchiveEntry[] = [];
	/** 已落盘的文件数，用于文件名去重。 */
	private archiveSeq = 0;
	/** 上次落盘的时间，用于空闲期定时落盘。 */
	private lastArchiveAt = 0;
	/** 待执行的落盘定时器；0 表示没有。 */
	private archiveFlushTimer = 0;
	private errorFlushTimer = 0;

	init(): void {
		if (this.initialized) return;
		this.initialized = true;
		// 时间线从启动开始算：空转的进程不会因为“距上次落盘很久”立刻写出碎文件。
		this.lastArchiveAt = new Date().getTime();
		this.record("info", "diagnostics", "诊断日志已启动", this.getDeviceSummary());
	}

	record(
		level: DiagnosticLogLevel,
		tag: string,
		message: string,
		detail: any | null = null
	): void {
		const now = Date.now();
		const time = formatAppIsoTime(now);
		const route = getCurrentRoute();
		const detailText = stringify(detail);
		let item = `[${time}] [${level}] [${tag}] ${route}\n${message}`;
		if (detailText != "") {
			item = `${item}\n${detailText}`;
		}

		this.logs.push(item);
		if (this.logs.length > MAX_LOGS) {
			this.logs = this.logs.slice(this.logs.length - MAX_LOGS);
		}
		this.appendArchive(item, now);
		if (level == "error") {
			this.appendErrorArchive(item, now);
		}
	}

	/**
	 * 把日志追加进落盘缓冲，攒够一批就写文件。
	 *
	 * 日志的唯一去处是文件：App 内不再展示，也没有数据库副本。
	 */
	private appendArchive(text: string, timestamp: number): void {
		this.archiveBuffer.push(this.createEntry(text, timestamp));
		if (this.archiveBuffer.length > ARCHIVE_BUFFER_LIMIT) {
			this.archiveBuffer = this.archiveBuffer.slice(
				this.archiveBuffer.length - ARCHIVE_BUFFER_LIMIT
			);
		}
		this.maybeFlushArchive();
	}

	/** 报错额外进一条独立缓冲，攒够或超时写成 error-*.txt。 */
	private appendErrorArchive(text: string, timestamp: number): void {
		this.errorBuffer.push(this.createEntry(text, timestamp));
		if (this.errorBuffer.length > ERROR_BUFFER_LIMIT) {
			this.errorBuffer = this.errorBuffer.slice(
				this.errorBuffer.length - ERROR_BUFFER_LIMIT
			);
		}
		if (this.errorBuffer.length >= ERROR_FLUSH_COUNT) {
			this.flushErrorArchive();
			return;
		}
		// 报错之后可能很久没有新日志，不能像流水那样等“下一条日志顺带检查”。
		if (this.errorFlushTimer != 0) return;
		// @ts-ignore setTimeout 在 UTS 不同平台返回类型不一,这里用 number 容器
		this.errorFlushTimer = setTimeout(() => {
			this.errorFlushTimer = 0;
			this.flushErrorArchive();
		}, ERROR_FLUSH_DELAY_MS);
	}

	private createEntry(text: string, timestamp: number): DiagnosticArchiveEntry {
		return {
			text: text,
			day: formatAppDay(timestamp),
			clock: formatAppClock(timestamp),
			timezone: getAppTimezone(timestamp)
		} as DiagnosticArchiveEntry;
	}

	/**
	 * 攒够 ARCHIVE_FLUSH_COUNT 条，或距上次落盘超过 ARCHIVE_FLUSH_INTERVAL_MS
	 * 且已有 ARCHIVE_FLUSH_MIN_COUNT 条，就落盘一批。
	 *
	 * 时间条件在每条日志上顺带检查，不用另起定时器：缓冲区里有内容，说明日志正在
	 * 流动，下一条日志自然会来做这次检查。
	 */
	private maybeFlushArchive(): void {
		if (this.archiveBuffer.length == 0) return;
		if (this.archiveBuffer.length >= ARCHIVE_FLUSH_COUNT) return this.scheduleFlush();
		const overdue =
			this.archiveBuffer.length >= ARCHIVE_FLUSH_MIN_COUNT &&
			new Date().getTime() - this.lastArchiveAt >= ARCHIVE_FLUSH_INTERVAL_MS;
		if (overdue) this.scheduleFlush();
	}

	/**
	 * 写文件是同步 IO（MediaStore 事务 + 约 100KB 写入），绝不能落在触发它的那条
	 * BLE 回调里。这里只挂一个 0ms 定时器，把真正的写盘推到宏任务，回调先返回。
	 */
	private scheduleFlush(): void {
		if (this.archiveFlushTimer != 0) return;
		// @ts-ignore setTimeout 在 UTS 不同平台返回类型不一,这里用 number 容器
		this.archiveFlushTimer = setTimeout(() => {
			this.archiveFlushTimer = 0;
			this.flushArchive();
		}, 0);
	}

	/** 把缓冲里同一天、同一时区的日志写成一批文件。 */
	private flushArchive(): void {
		if (this.archiveBuffer.length == 0) return;

		try {
			this.writeEntries(this.archiveBuffer, "diagnostic", "logs");
			this.lastArchiveAt = new Date().getTime();
		} catch (_e) {
			// 落盘失败不影响内存日志，也不重试：下一次攒够会再写一个新文件。
		}

		this.archiveBuffer = [];
	}

	private flushErrorArchive(): void {
		if (this.errorFlushTimer != 0) {
			clearTimeout(this.errorFlushTimer);
			this.errorFlushTimer = 0;
		}
		if (this.errorBuffer.length == 0) return;

		try {
			this.writeEntries(this.errorBuffer, "error", "errors");
		} catch (_e) {
			// 同流水：失败就丢这一批，下一次报错会再开一个文件。
		}

		this.errorBuffer = [];
	}

	/**
	 * 按天/时区分组写文件：文件名里的日期由目录表达，跨天混在一起会错位。
	 * 前缀区分流水（diagnostic）与报错（error）。
	 */
	private writeEntries(
		entries: DiagnosticArchiveEntry[],
		prefix: string,
		label: string
	): void {
		//#ifdef APP-ANDROID
		if (entries.length == 0) return;

		let day = entries[0].day;
		let timezone = entries[0].timezone;
		let clock = entries[0].clock;
		let texts: string[] = [];

		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (entry.day != day || entry.timezone != timezone) {
				if (texts.length > 0) {
					this.writeArchiveFile(prefix, clock, day, this.formatText(texts, label));
				}
				texts = [];
				clock = entry.clock;
				day = entry.day;
				timezone = entry.timezone;
			}
			texts.push(entry.text);
		}

		if (texts.length > 0) {
			this.writeArchiveFile(prefix, clock, day, this.formatText(texts, label));
		}
		//#endif
	}

	private writeArchiveFile(
		prefix: string,
		clock: string,
		day: string,
		content: string
	): void {
		//#ifdef APP-ANDROID
		saveLogToDownloads(`${prefix}-${this.archiveStamp(clock)}.txt`, content, day);
		//#endif
	}

	/**
	 * 把尚未落盘的余量写成文件。App 切到后台时调用：进程随时可能被系统回收，
	 * 缓冲区里的日志还没进过磁盘，丢了就再也拿不回来。
	 */
	flushArchiveNow(): void {
		if (this.archiveFlushTimer != 0) {
			clearTimeout(this.archiveFlushTimer);
			this.archiveFlushTimer = 0;
		}
		this.flushArchive();
		this.flushErrorArchive();
	}

	/** 文件名用当天内的时刻，便于同一目录里按时间排序；日期已由目录表达。 */
	private archiveStamp(clock: string): string {
		this.archiveSeq = this.archiveSeq + 1;
		return `${clock}-${this.archiveSeq}`;
	}

	captureException(error: any | null, tag: string = "exception"): void {
		// message 只放首行做摘要，detail 放完整内容（含堆栈）；两边都塞全量会重复一遍。
		const text = stringify(error);
		const lines = text.split("\n");
		this.record("error", tag, lines.length > 0 ? lines[0] : text, text);
	}

	captureRequest(ctx: DiagnosticRequestContext): void {
		const message = [
			ctx.method,
			ctx.url,
			ctx.statusCode == null ? "" : `status=${ctx.statusCode}`,
			ctx.code == null ? "" : `code=${ctx.code}`,
			ctx.duration == null ? "" : `${ctx.duration}ms`,
			ctx.message ?? ""
		]
			.filter((e) => e != "")
			.join(" ");

		this.record("error", "request", message, ctx.detail == null ? null : ctx.detail);
	}

	/** 最近 MAX_LOGS 条的内存副本，只给测试与排查兜底用；页面不再读取。 */
	getLogs(): string[] {
		return this.logs;
	}

	clear(): void {
		// 清空前先把没落盘的余量写到文件：缓冲区里的内容还没进过磁盘，
		// 直接丢掉等于连同没看过的日志一起没了。
		this.flushArchiveNow();
		this.logs = [];
	}

	private formatText(pickedLogs: string[], label: string): string {
		const lines: string[] = [];

		lines.push(`${config.name} diagnostics`);
		lines.push(this.getDeviceSummary());
		lines.push(`${label}=${pickedLogs.length}`);
		lines.push("");

		pickedLogs.forEach((item) => {
			lines.push(item);
			lines.push("");
		});

		return lines.join("\n");
	}

	private getDeviceSummary(): string {
		try {
			const info = uni.getSystemInfoSync();
			return stringify({
				platform: info.platform,
				system: info.system,
				model: info.model,
				brand: info.brand,
				SDKVersion: info.SDKVersion,
				appVersion: info.appVersion
			});
		} catch (_e) {
			return stringify({ app: config.name });
		}
	}
}

export const diagnostics = new Diagnostics();

export function setupDiagnostics(): void {
	diagnostics.init();
}
