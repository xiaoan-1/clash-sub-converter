/**
 * 状态与持久化
 *
 * state 是页面上唯一的数据源：
 *   fetch / nodeFilters / excludeKeywords / groups → 会写回 config/
 *   removedGroups                                  → 已删除的分组（服务端只存差异）
 *   catalog / options                              → 只读（出厂分组与选项）
 *
 * 分组清单是服务端「出厂目录 - 已删除」算出来的，新增规则文件重启后自动出现，
 * 页面不再需要任何「同步」操作。
 */
(function (CP) {
	'use strict';

	var state = {
		fetch: { userAgent: 'auto', customUserAgent: '' },
		nodeFilters: { hideDomestic: false, hideInternational: false },
		excludeKeywords: [],
		groups: [],
		removedGroups: [],
		catalog: [],
		options: { groupTypes: [], ruleTypes: [], proxyChoices: [] },
	};

	/** UA 预设（来自 /api/user-agents） */
	var uaPresets = [];

	/** 表格视图状态（分页 / 筛选 / 搜索） */
	var view = { page: 1, size: 10, search: '', filter: 'all' };

	var saveTimer = null;
	var saveInFlight = false;
	var saveQueued = false;

	/** 各页面注册的渲染函数，配置变化后统一刷新 */
	var renderers = [];

	CP.state = state;
	CP.view = view;

	CP.getUaPresets = function () {
		return uaPresets;
	};

	CP.setUaPresets = function (list) {
		uaPresets = Array.isArray(list) ? list : [];
	};

	/** 注册渲染函数（由各页面模块在初始化时调用） */
	CP.onRender = function (fn) {
		renderers.push(fn);
	};

	/** 应用服务端返回的配置 */
	CP.applyConfig = function (cfg) {
		state.fetch = cfg.fetch || { userAgent: 'auto', customUserAgent: '' };
		state.nodeFilters = cfg.nodeFilters || { hideDomestic: false, hideInternational: false };
		state.excludeKeywords = cfg.excludeKeywords || [];
		state.groups = cfg.groups || [];
		state.removedGroups = cfg.removedGroups || [];
		if (cfg.catalog) state.catalog = cfg.catalog;
		if (cfg.options) state.options = cfg.options;
	};

	/** 重新渲染全部页面 */
	CP.renderAll = function () {
		renderers.forEach(function (fn) {
			fn();
		});
	};

	/**
	 * 生成提交体。
	 *
	 * 服务端只存差异，所以这里送完整清单 + 已删除列表：
	 *   groups   每一组的当前值（服务端自己比对出厂值，相同的不落盘）
	 *   removed  被删掉的分组 key（不送的话服务端会以为它们还在）
	 */
	function buildPayload() {
		return {
			fetch: state.fetch,
			nodeFilters: state.nodeFilters,
			excludeKeywords: state.excludeKeywords,
			removed: state.removedGroups.map(function (g) {
				return g.key;
			}),
			groups: state.groups.map(function (g) {
				var item = {
					ruleId: g.ruleId,
					builtin: g.builtin,
					name: g.name,
					type: g.type,
					enabled: g.enabled,
					defaultProxy: g.defaultProxy,
				};
				if (g.custom) item.custom = true;
				// 未改过的分组不送规则：rules.json 每次整体重写，不送即等于回落内置规则
				if (g.customized) item.rules = g.rules;
				return item;
			}),
		};
	}

	/** 拉取生效配置 */
	CP.loadConfig = function () {
		return CP.api('/api/config')
			.then(function (cfg) {
				CP.applyConfig(cfg);
				CP.renderAll();
				CP.setSaveState('ok', '已同步');
			})
			.catch(function (err) {
				CP.setSaveState('err', '配置加载失败');
				CP.toast('配置加载失败：' + err.message, 'err');
			});
	};

	/** 标记有改动，防抖后写回 */
	CP.scheduleSave = function () {
		CP.setSaveState('pending', '保存中…');
		clearTimeout(saveTimer);
		saveTimer = setTimeout(function () {
			CP.saveNow();
		}, CP.SAVE_DEBOUNCE_MS);
	};

	/** 立即写回；进行中则排队（合并期间的多次修改） */
	CP.saveNow = function () {
		if (saveInFlight) {
			saveQueued = true;
			return;
		}
		saveInFlight = true;
		CP.api('/api/config', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(buildPayload()),
		})
			.then(function (res) {
				CP.applyConfig(res.config);
				CP.renderAll();
				CP.setSaveState('ok', '已保存');
			})
			.catch(function (err) {
				CP.setSaveState('err', '保存失败');
				CP.toast('保存失败：' + err.message, 'err');
			})
			.finally(function () {
				saveInFlight = false;
				if (saveQueued) {
					saveQueued = false;
					CP.saveNow();
				}
			});
	};

	/** 强制提交当前状态（用于重置分组默认值这类需要立刻生效的场合） */
	CP.pushConfig = function () {
		return CP.api('/api/config', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(buildPayload()),
		});
	};
})(window.CP);
