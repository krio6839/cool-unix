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
