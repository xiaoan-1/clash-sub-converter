/**
 * 顶部导航与页面地址
 *
 * 三个页面用同一个 state，切换只改 DOM class 与 URL hash。
 */
(function (CP) {
	'use strict';

	var PAGES = ['intro', 'settings', 'groups'];

	function switchPage(name) {
		if (PAGES.indexOf(name) < 0) name = 'intro';

		document.querySelectorAll('.nav-btn').forEach(function (btn) {
			btn.classList.toggle('active', btn.getAttribute('data-page') === name);
		});
		document.querySelectorAll('.page').forEach(function (p) {
			p.classList.toggle('active', p.id === 'page-' + name);
		});
		if (history.replaceState) history.replaceState(null, '', '#' + name);
	}

	function initNav() {
		CP.$('nav').addEventListener('click', function (e) {
			var btn = e.target.closest('.nav-btn');
			if (btn) switchPage(btn.getAttribute('data-page'));
		});
		var hash = (location.hash || '').replace('#', '');
		if (PAGES.indexOf(hash) >= 0) switchPage(hash);
	}

	/**
	 * 订阅转换地址：由当前页面地址推出服务根路径。
	 *   http://host/        → http://host/sub
	 *   http://host/clash/  → http://host/clash/sub
	 */
	function subEndpointUrl() {
		var base = location.pathname.replace(/\/+$/, ''); // '' 或 '/clash'
		return location.origin + base + '/sub';
	}

	function copyEndpoint() {
		var url = subEndpointUrl();
		var done = function () {
			CP.toast('已复制：' + url, 'ok');
		};
		if (navigator.clipboard && navigator.clipboard.writeText) {
			navigator.clipboard
				.writeText(url)
				.then(done)
				.catch(function () {
					window.prompt('手动复制：', url);
				});
		} else {
			window.prompt('手动复制：', url);
		}
	}

	/** 填充页面上的地址示例与「默认出口」候选列表 */
	function renderEndpoints() {
		var base = subEndpointUrl();
		var el = CP.$('subEndpoint');
		if (el) el.textContent = base;
		var example = CP.$('exampleUrl');
		if (example) {
			example.textContent =
				base +
				'?target=clash&url=https%3A%2F%2Fexample.com%2Fapi%2Fv1%2Fclient%2Fsubscribe%3Ftoken%3Dxxx';
		}

		var dl = CP.$('proxyChoices');
		if (dl) {
			dl.innerHTML = (CP.state.options.proxyChoices || [])
				.map(function (p) {
					return '<option value="' + CP.esc(p) + '"></option>';
				})
				.join('');
		}
	}

	CP.switchPage = switchPage;
	CP.copyEndpoint = copyEndpoint;
	CP.initNav = initNav;
	CP.renderEndpoints = renderEndpoints;
})(window.CP);
