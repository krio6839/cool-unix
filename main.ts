import { createSSRApp } from "vue";
import App from "./App.uvue";
import { diagnostics, setupDiagnostics } from "./.cool";

export function createApp() {
	setupDiagnostics();
	const app = createSSRApp(App);
	app.config.errorHandler = (err, instance, info) => {
		// UTS 的 any 不能直接取属性（err.name 会编译失败），交给 stringify 展开成
		// "name: message"；组件与阶段单独记一条，两行合起来才够定位。
		diagnostics.captureException(err, "vue");
		diagnostics.record("error", "vue", `${info} @ ${instance?.$options?.name ?? ""}`);
	};

	return {
		app
	};
}
