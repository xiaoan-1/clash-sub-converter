/**
 * 入口：初始化各模块、绑定 HTML 内联事件
 *
 * 无打包器，模块顺序由 config.html 的 <script> 顺序保证：
 *   core → store → nav → settings → groups → editor → app
 */
(function (CP) {
	'use strict';

	function boot() {
		CP.initNav();
		CP.settings.init();
		CP.groups.init();
		CP.editor.init();

		CP.renderEndpoints();

		CP.api('/api/user-agents')
			.then(function (res) {
				CP.setUaPresets(res.presets);
			})
			.catch(function () {
				CP.setUaPresets([]);
			})
			.then(CP.loadConfig)
			.then(CP.renderEndpoints);
	}

	// HTML 里的 onclick 需要全局可访问，集中在这里绑定
	window.copyEndpoint = CP.copyEndpoint;
	window.setFilter = CP.settings.setFilter;
	window.addKeyword = CP.settings.addKeyword;
	window.onKeywordKey = CP.settings.onKeywordKey;
	window.onUaChange = CP.settings.onUaChange;
	window.onUaCustomInput = CP.settings.onUaCustomInput;
	window.onGroupSearch = CP.groups.onSearch;
	window.onGroupFilter = CP.groups.onFilter;
	window.onPageSize = CP.groups.onPageSize;
	window.gotoPage = CP.groups.gotoPage;
	window.resetAll = CP.groups.resetAll;
	window.restoreAllGroups = function () {
		CP.groups.restoreGroups();
	};
	window.newGroup = CP.editor.openNew;
	window.closeModal = CP.editor.close;
	window.saveModal = CP.editor.save;
	window.restoreGroupDefault = CP.editor.restoreDefault;

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', boot);
	} else {
		boot();
	}
})(window.CP);
