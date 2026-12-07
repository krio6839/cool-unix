/**
 * 把回调推迟到下一帧执行。
 *
 * uni-app x 里 BLE 回调、Promise 续体、定时器回调都不在 Vue 的 patch 队列上，
 * 直接写 ref / 调 UI 会和主线程 `flushJobs` 并发（`ConcurrentModificationException`）。
 * 统一走这里，比裸 `setTimeout(fn, 0)` 语义清楚。
 */
export function deferUi(fn: () => void): void {
	setTimeout(fn, 0);
}
