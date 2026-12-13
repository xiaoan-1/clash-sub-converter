/**
 * 前端基础层：命名空间、DOM 工具、请求封装、通知
 *
 * 不使用打包器，各模块按 <script> 顺序加载并挂在同一个 CP 命名空间下。
 * 本文件必须最先加载。
 */
window.CP = window.CP || {};

(function (CP) {
	'use strict';

	/** 保存防抖间隔（自定义 UA 是逐字符触发的，需要合并） */
	CP.SAVE_DEBOUNCE_MS = 400;

	/** 关键词预设 */
	CP.KW_PRESETS = [
		'流量',
		'官网',
		'套餐',
		'到期',
		'剩余',
		'应急',
		'免费',
		'测试',
		'失效',
		'过期',
		'活动',
		'优惠',
		'推荐',
		'广告',
		'回国',
		'禁止',
		'ipv6',
		'中转',
		'隧道',
		'倍率',
		'专线',
		'-----',
	];

	// ===================== DOM 工具 =====================

	CP.$ = function (id) {
		return document.getElementById(id);
	};

	CP.esc = function (s) {
		return String(s == null ? '' : s)
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;');
	};

	CP.clone = function (v) {
		return JSON.parse(JSON.stringify(v));
	};

	// ===================== 通知 =====================

	/**
	 * 顶部浮动提示。kind: 'ok' | 'err' | undefined
	 */
	CP.toast = function (msg, kind) {
		var box = CP.$('toasts');
		if (!box) return;
		var el = document.createElement('div');
		el.className = 'toast' + (kind ? ' ' + kind : '');
		el.textContent = msg;
		box.appendChild(el);
		setTimeout(
			function () {
				el.remove();
			},
			kind === 'err' ? 5000 : 2600,
		);
	};

	/** 顶栏保存状态：kind: 'ok' | 'pending' | 'err' | undefined */
	CP.setSaveState = function (kind, msg) {
		var el = CP.$('saveState');
		if (!el) return;
		el.className = 'savebar' + (kind ? ' ' + kind : '');
		el.textContent = msg;
	};

	// ===================== 请求 =====================

	/**
	 * 调用服务端接口。路径相对当前页面，子路径部署（/clash/）也能用。
	 * 非 2xx 时抛出带 data 的 Error，便于展示服务端给出的具体原因。
	 */
	CP.api = function (path, options) {
		return fetch('.' + path, options).then(function (res) {
			return res
				.json()
				.catch(function () {
					return { error: '服务端返回了非 JSON 响应（HTTP ' + res.status + '）' };
				})
				.then(function (data) {
					if (!res.ok) {
						var err = new Error(data.error || 'HTTP ' + res.status);
						err.data = data;
						throw err;
					}
					return data;
				});
		});
	};
})(window.CP);
