/**
 * ② 过滤与拉取：节点过滤、排除关键词、拉取 UA
 */
(function (CP) {
	'use strict';

	var state = CP.state;

	// ===================== 节点过滤 =====================

	function currentFilter() {
		if (state.nodeFilters.hideDomestic) return 'hideDomestic';
		if (state.nodeFilters.hideInternational) return 'hideInternational';
		return 'all';
	}

	function renderFilter() {
		var val = currentFilter();
		document.querySelectorAll('#filterSeg .seg-btn').forEach(function (btn) {
			btn.classList.toggle('active', btn.getAttribute('data-val') === val);
		});
	}

	function setFilter(val) {
		state.nodeFilters = {
			hideDomestic: val === 'hideDomestic',
			hideInternational: val === 'hideInternational',
		};
		renderFilter();
		CP.scheduleSave();
	}

	// ===================== 排除关键词 =====================

	function renderKeywords() {
		var box = CP.$('keywordChips');
		if (!box) return;
		if (!state.excludeKeywords.length) {
			box.innerHTML =
				'<span class="faint" style="font-size:12.5px">（未设置排除关键词）</span>';
			return;
		}
		box.innerHTML = state.excludeKeywords
			.map(function (kw, i) {
				return (
					'<span class="chip">' +
					CP.esc(kw) +
					'<button type="button" title="移除" data-i="' +
					i +
					'">✕</button></span>'
				);
			})
			.join('');
	}

	function addKeyword() {
		var input = CP.$('keywordInput');
		var kw = input.value.trim();
		if (!kw) return;
		if (state.excludeKeywords.indexOf(kw) < 0) state.excludeKeywords.push(kw);
		input.value = '';
		renderKeywords();
		CP.scheduleSave();
	}

	function removeKeyword(i) {
		state.excludeKeywords.splice(i, 1);
		renderKeywords();
		CP.scheduleSave();
	}

	function addPreset(kw) {
		if (state.excludeKeywords.indexOf(kw) >= 0) return;
		state.excludeKeywords.push(kw);
		renderKeywords();
		CP.scheduleSave();
	}

	function renderPresets() {
		var box = CP.$('keywordPresets');
		if (!box) return;
		box.innerHTML = CP.KW_PRESETS.map(function (kw) {
			var on = state.excludeKeywords.indexOf(kw) >= 0;
			return (
				'<button type="button" class="preset" data-kw="' +
				CP.esc(kw) +
				'"' +
				(on ? ' style="opacity:.45"' : '') +
				'>' +
				CP.esc(kw) +
				'</button>'
			);
		}).join('');
	}

	// ===================== 拉取 UA =====================

	function renderUa() {
		var sel = CP.$('uaSelect');
		if (!sel) return;

		// 预设里本身就有 auto / custom，不再额外补；仅当配置文件缺失预设时兜底
		var opts = CP.getUaPresets().map(function (p) {
			return { id: p.id, name: p.name + (p.platform ? ' · ' + p.platform : '') };
		});
		if (
			!opts.some(function (o) {
				return o.id === 'auto';
			})
		) {
			opts.unshift({ id: 'auto', name: '透传调用方（推荐）' });
		}
		if (
			!opts.some(function (o) {
				return o.id === 'custom';
			})
		) {
			opts.push({ id: 'custom', name: '自定义 UA' });
		}

		var cur = state.fetch.userAgent || 'auto';
		if (
			!opts.some(function (o) {
				return o.id === cur;
			})
		) {
			opts.push({ id: cur, name: cur + '（未知预设）' });
		}

		sel.innerHTML = opts
			.map(function (o) {
				return (
					'<option value="' +
					CP.esc(o.id) +
					'"' +
					(o.id === cur ? ' selected' : '') +
					'>' +
					CP.esc(o.name) +
					'</option>'
				);
			})
			.join('');

		var custom = CP.$('uaCustom');
		if (custom) custom.value = state.fetch.customUserAgent || '';
		var wrap = CP.$('uaCustomWrap');
		if (wrap) wrap.hidden = cur !== 'custom';
	}

	function onUaChange() {
		state.fetch.userAgent = CP.$('uaSelect').value;
		CP.$('uaCustomWrap').hidden = state.fetch.userAgent !== 'custom';
		CP.scheduleSave();
	}

	function onUaCustomInput() {
		state.fetch.customUserAgent = CP.$('uaCustom').value.trim();
		CP.scheduleSave();
	}

	// ===================== 初始化 =====================

	function init() {
		var chips = CP.$('keywordChips');
		if (chips) {
			chips.addEventListener('click', function (e) {
				var btn = e.target.closest('button[data-i]');
				if (btn) removeKeyword(Number(btn.getAttribute('data-i')));
			});
		}
		var presets = CP.$('keywordPresets');
		if (presets) {
			presets.addEventListener('click', function (e) {
				var btn = e.target.closest('[data-kw]');
				if (btn) addPreset(btn.getAttribute('data-kw'));
			});
		}
		CP.onRender(function () {
			renderFilter();
			renderKeywords();
			renderPresets();
			renderUa();
		});
	}

	CP.settings = {
		init: init,
		setFilter: setFilter,
		addKeyword: addKeyword,
		onKeywordKey: function (e) {
			if (e.key === 'Enter') {
				e.preventDefault();
				addKeyword();
			}
		},
		onUaChange: onUaChange,
		onUaCustomInput: onUaCustomInput,
	};
})(window.CP);
