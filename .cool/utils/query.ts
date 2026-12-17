import { ref } from "vue";
import type { DateValuePair } from "../types/common";
/** 当前时间戳（毫秒），单独抽出便于测试与统一口径 */
export function nowMs(): number {
	return Date.now();
}

/** 缓存是否仍在有效期内（严格小于 ttlMs） */
export function isFresh(fetchedAt: number, ttlMs: number, now: number = Date.now()): boolean {
	return now - fetchedAt < ttlMs;
}

/**
 * 最新请求闸门：用于可切换视图的异步请求，过期响应直接丢弃。
 * 用法：请求前 token = gate.begin(key)；响应回来先判断 gate.isLatest(key, token)。
 */
export class LatestRequestGate {
	private seq: number = 0;
	private lastKey: string = "";

	begin(key: string): number {
		this.seq += 1;
		this.lastKey = key;
		return this.seq;
	}

	isLatest(key: string, token: number): boolean {
		return this.lastKey == key && this.seq == token;
	}
}

/**
 * 通用「带缓存 + 过期丢弃 + 切换清空」的异步取数器：
 * 页面/Store 只需提供 5 个动作：load（发请求）、onData（写数据）、onReset（无缓存时清旧数据）、
 * onLoading（维护 loading）。TTL 内命中缓存不请求；过期缓存先展示再后台静默刷新；
 * 快速切换 key 时通过 LatestRequestGate 丢弃旧响应。
 */
export class CachedQuery {
	private gate: LatestRequestGate = new LatestRequestGate();
	private values: Map<string, any> = new Map<string, any>();
	private stamps: Map<string, number> = new Map<string, number>();
	private ttlMs: number;

	constructor(ttlMs: number = 60000) {
		this.ttlMs = ttlMs;
	}

	async run(
		key: string,
		load: () => Promise<any>,
		onData: (data: any) => void,
		onReset: () => void,
		onLoading: (loading: boolean) => void
	): Promise<void> {
		const token = this.gate.begin(key);
		const cached = this.values.get(key);
		const hasCached = cached != null;
		if (hasCached) {
			onData(cached);
			onLoading(false);
			const stamp = this.stamps.get(key);
			if (stamp != null && isFresh(stamp, this.ttlMs, nowMs())) {
				return;
			}
		} else {
			onReset();
			onLoading(true);
		}
		try {
			const data = await load();
			if (!this.gate.isLatest(key, token)) {
				return;
			}
			if (data != null) {
				this.values.set(key, data);
				this.stamps.set(key, nowMs());
			}
			onData(data);
			onLoading(false);
		} catch (err) {
			if (!this.gate.isLatest(key, token)) {
				return;
			}
			onLoading(false);
			if (hasCached) {
				console.error("后台刷新失败，继续展示缓存:", err);
				return;
			}
			throw err;
		}
	}

	remove(key: string): void {
		this.values.delete(key);
		this.stamps.delete(key);
	}
}

/**
 * 查询状态盒：把「数据 + loading + 清空」和 CachedQuery 绑在一起。
 * 适合单一数据的视图（趋势数组等）：store 只需 new QueryBox(ttl)，调用 box.fetch(key, loader)。
 */
export class QueryBox {
	// QueryBox 承载任意数组结果（DateValuePair[] / TimeValuePair[] 等），空数组表示尚无数据；
	// 用 any 是为了绕开 UTS 数组泛型不变性，读取方按需 as 回具体数组类型。
	data = ref<any>([] as DateValuePair[]);
	loading = ref<boolean>(false);
	private query: CachedQuery;

	constructor(ttlMs: number = 60000) {
		this.query = new CachedQuery(ttlMs);
	}

	async fetch(key: string, load: () => Promise<any>): Promise<void> {
		await this.query.run(
			key,
			load,
			(value: any) => {
				this.data.value = value;
			},
			() => {
				this.data.value = [] as DateValuePair[];
			},
			(loading: boolean) => {
				this.loading.value = loading;
			}
		);
	}

	clear(): void {
		this.data.value = [] as DateValuePair[];
		this.loading.value = false;
	}
}
