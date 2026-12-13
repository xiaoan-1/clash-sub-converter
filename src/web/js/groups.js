/**
 * ③ 分组表格：筛选、搜索、开关、删除、分页，以及顶部的重置 / 恢复已删除
 *
 * 分组清单由服务端算出来（出厂目录 - 已删除），前端不做合并。
 * 删除只把 key 记进 state.removedGroups，保存时随请求一起送上去。
 *
 * 表格每页只渲染 view.size 行；操作按钮带 data-idx（state.groups 下标），
 * 不是当前页下标 —— 否则翻页后编辑会改错分组。
 */
(function (CP) {
	'use strict';

	var state = CP.state;
	var view = CP.view;

	// ===================== 筛选与分页 =====================

	function filteredGroups() {
		var list = state.groups.slice();
		var q = view.search.trim().toLowerCase();
		if (q) {
			list = list.filter(function (g) {
				return (
					String(g.name).toLowerCase().indexOf(q) >= 0 ||
					String(g.key).toLowerCase().indexOf(q) >= 0
				);
			});
		}
		if (view.filter === 'enabled') list = list.filter(g => g.enabled);
		else if (view.filter === 'disabled') list = list.filter(g => !g.enabled);
		else if (view.filter === 'customized') list = list.filter(g => g.customized);
		return list;
	}

	// ===================== 渲染 =====================

	function renderNavCount() {
		var enabled = state.groups.filter(function (g) {
			return g.enabled;
		}).length;
		var el = CP.$('navGroupCount');
		if (el) el.textContent = enabled + '/' + state.groups.length;
	}

	function renderRow(g) {
		var idx = state.groups.indexOf(g);
		var badges = '';
		if (g.custom) badges += '<span class="tag blue">自建</span> ';
		if (g.customized) badges += '<span class="tag green">自定义规则</span> ';
		if (!g.enabled) badges += '<span class="tag gray">已禁用</span>';

		return (
			'<tr>' +
			'<td>' +
			'<label class="switch"><input type="checkbox" data-idx="' +
			idx +
			'"' +
			(g.enabled ? ' checked' : '') +
			(g.locked ? ' disabled' : '') +
			'><span></span></label>' +
			'</td>' +
			'<td class="group-name">' +
			CP.esc(g.name) +
			(g.locked ? '<span class="lock" title="内置分组，不可改名或删除">🔒</span>' : '') +
			'<span class="key"> ' +
			CP.esc(g.key) +
			'</span>' +
			'</td>' +
			'<td><span class="tag gray">' +
			CP.esc(g.type) +
			'</span></td>' +
			'<td><span class="mono">' +
			CP.esc(g.defaultProxy || (g.type === 'select' ? '—' : '自动测速')) +
			'</span></td>' +
			'<td class="mono">' +
			(g.kind === 'rule' ? g.ruleCount : '—') +
			(g.kind === 'rule' && badges ? ' ' + badges : '') +
			'</td>' +
			'<td>' +
			'<div class="actions">' +
			'<button class="btn btn-outline btn-sm" data-edit="' +
			idx +
			'">编辑</button>' +
			(g.locked
				? ''
				: '<button class="btn btn-danger btn-sm" data-del="' + idx + '">删除</button>') +
			'</div>' +
			'</td>' +
			'</tr>'
		);
	}

	function renderPager(pages) {
		CP.$('prevPage').disabled = view.page <= 1;
		CP.$('nextPage').disabled = view.page >= pages;

		var nums = [];
		var from = Math.max(1, view.page - 2);
		var to = Math.min(pages, from + 4);
		from = Math.max(1, to - 4);
		for (var i = from; i <= to; i++) nums.push(i);

		CP.$('pageNums').innerHTML = nums
			.map(function (n) {
				return (
					'<button class="page-btn' +
					(n === view.page ? ' active' : '') +
					'" data-page="' +
					n +
					'">' +
					n +
					'</button>'
				);
			})
			.join('');
	}

	function render() {
		if (!CP.$('groupRows')) return;

		var list = filteredGroups();
		var pages = Math.max(1, Math.ceil(list.length / view.size));
		if (view.page > pages) view.page = pages;
		var start = (view.page - 1) * view.size;

		CP.$('groupRows').innerHTML = list
			.slice(start, start + view.size)
			.map(renderRow)
			.join('');
		CP.$('groupEmpty').hidden = list.length > 0;

		var enabled = state.groups.filter(function (g) {
			return g.enabled;
		}).length;
		CP.$('pagerInfo').textContent =
			'共 ' +
			state.groups.length +
			' 个分组（已启用 ' +
			enabled +
			'）' +
			(view.search || view.filter !== 'all' ? ' · 筛选出 ' + list.length + ' 个' : '');

		renderPager(pages);
		renderNavCount();
		renderRemoved();
	}

	// ===================== 表格操作 =====================

	function toggleGroup(idx, enabled) {
		var g = state.groups[idx];
		if (!g) return;
		g.enabled = enabled;
		renderNavCount();
		CP.scheduleSave();
	}

	function deleteGroup(idx) {
		var g = state.groups[idx];
		if (!g || g.locked) return;

		// 自定义分组是真删（从 custom 列表里消失）；内置分组记进 removed 以便恢复
		var tip = g.custom
			? '删除自定义分组「' + g.name + '」？\n\n该分组与它的规则会一并删除，不可恢复。'
			: '删除分组「' +
				g.name +
				'」？\n\n删除后该分组' +
				(g.kind === 'rule' ? '与它的 ' + g.ruleCount + ' 条分流规则' : '') +
				'都不会生成。\n之后可在「已删除的分组」里恢复。';
		if (!confirm(tip)) return;

		state.groups.splice(idx, 1);
		if (!g.custom) state.removedGroups.push({ key: g.key, name: g.name });
		CP.renderAll();
		CP.scheduleSave();
	}

	function gotoPage(delta) {
		view.page = Math.max(1, view.page + delta);
		render();
	}

	function goPage(n) {
		view.page = n;
		render();
	}

	function onSearch() {
		view.search = CP.$('groupSearch').value;
		view.page = 1;
		render();
	}

	function onFilter() {
		view.filter = CP.$('groupFilter').value;
		view.page = 1;
		render();
	}

	function onPageSize() {
		view.size = Number(CP.$('pageSize').value) || 10;
		view.page = 1;
		render();
	}

	// ===================== 顶部操作 =====================

	function resetAll() {
		if (!confirm('恢复默认配置？\n\n当前所有分组开关、规则修改、过滤设置都会被丢弃。')) return;
		CP.api('/api/config/reset', { method: 'POST' })
			.then(function (res) {
				CP.applyConfig(res.config);
				CP.renderAll();
				CP.setSaveState('ok', '已恢复默认');
				CP.toast('已恢复出厂配置', 'ok');
			})
			.catch(function (err) {
				CP.toast('恢复失败：' + err.message, 'err');
			});
	}

	/**
	 * 恢复已删除的分组。不传 keys 表示全部恢复。
	 * 服务端把 key 从 removed 列表里摘掉，分组就按出厂位置重新出现在清单里。
	 */
	function restoreGroups(keys) {
		CP.api('/api/config/restore', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(keys ? { keys: keys } : {}),
		})
			.then(function (res) {
				CP.applyConfig(res.config);
				CP.renderAll();
				if (res.restored && res.restored.length) {
					CP.setSaveState('ok', '已恢复');
					CP.toast('已恢复 ' + res.restored.length + ' 个分组', 'ok');
				} else {
					CP.toast('没有需要恢复的分组');
				}
			})
			.catch(function (err) {
				CP.toast('恢复失败：' + err.message, 'err');
			});
	}

	/** 已删除分组提示条：只在有删除记录时出现 */
	function renderRemoved() {
		var bar = CP.$('removedBar');
		if (!bar) return;

		var list = state.removedGroups || [];
		bar.hidden = list.length === 0;
		var chips = CP.$('removedChips');
		if (!chips) return;

		chips.innerHTML = list
			.map(function (g) {
				return (
					'<span class="removed-chip">' +
					CP.esc(g.name) +
					'<button type="button" data-restore="' +
					CP.esc(g.key) +
					'" title="恢复">↺</button>' +
					'</span>'
				);
			})
			.join('');
	}

	// ===================== 初始化 =====================

	function init() {
		var tbody = CP.$('groupRows');
		if (tbody) {
			tbody.addEventListener('change', function (e) {
				var cb = e.target.closest('input[type=checkbox][data-idx]');
				if (cb) toggleGroup(Number(cb.getAttribute('data-idx')), cb.checked);
			});
			tbody.addEventListener('click', function (e) {
				var edit = e.target.closest('[data-edit]');
				if (edit) return CP.editor.open(Number(edit.getAttribute('data-edit')));
				var del = e.target.closest('[data-del]');
				if (del) deleteGroup(Number(del.getAttribute('data-del')));
			});
		}
		var nums = CP.$('pageNums');
		if (nums) {
			nums.addEventListener('click', function (e) {
				var btn = e.target.closest('[data-page]');
				if (btn) goPage(Number(btn.getAttribute('data-page')));
			});
		}
		var chips = CP.$('removedChips');
		if (chips) {
			chips.addEventListener('click', function (e) {
				var btn = e.target.closest('[data-restore]');
				if (btn) restoreGroups([btn.getAttribute('data-restore')]);
			});
		}
		CP.onRender(render);
	}

	CP.groups = {
		init: init,
		render: render,
		resetAll: resetAll,
		restoreGroups: restoreGroups,
		onSearch: onSearch,
		onFilter: onFilter,
		onPageSize: onPageSize,
		gotoPage: gotoPage,
	};
})(window.CP);
