/**
 * 分组编辑面板
 *
 * 一个分组一个面板，三段式：
 *   顶部  信息条 —— id / 名称 / 类型 / 默认出口（id 只读，其余可改）
 *   中部  添加行 —— 类型 + 值 + 测试 + 添加
 *   下部  规则列表 —— 无分页、整表滚动；每行可移动到其它分组或删除
 *
 * 编辑面板支持两种模式：
 *   编辑已有分组  保存时写回 state.groups，由 scheduleSave 提交
 *   新建自定义分组（editor.isNew）保存时 POST /api/config/groups，成功后 applyConfig
 *
 * 编辑期间数据落在 editor 上，点「保存」才写回。
 * 规则覆盖最终存到 config/rules.json（与分组结构 config/default.json 分离）。
 */
(function (CP) {
	'use strict';

	var state = CP.state;

	var editor = null;

	/** 可以在添加行直接测试的规则类型（与服务端 PROBEABLE_TYPES 对应） */
	var PROBEABLE_TYPES = ['DOMAIN', 'DOMAIN-SUFFIX', 'IP-CIDR', 'IP-CIDR6'];

	function canProbe(type) {
		return PROBEABLE_TYPES.indexOf(type) >= 0;
	}

	// ===================== 顶部信息条 =====================

	function renderHead() {
		var typeOpts = state.options.groupTypes || ['select', 'url-test', 'fallback'];
		var html = '<div class="rule-panel-head">';

		html +=
			'<div class="info-item"><label>ID</label><span class="mono">' +
			(editor.isNew ? '<em class="pending">保存后自动生成</em>' : CP.esc(editor.key)) +
			'</span></div>';

		html +=
			'<div class="info-item grow"><label>名称</label>' +
			'<input type="text" id="mName" value="' +
			CP.esc(editor.name) +
			'"' +
			(editor.locked ? ' disabled title="内置分组的名称被规则引用，不可修改"' : '') +
			'></div>';

		html +=
			'<div class="info-item"><label>类型</label><select id="mType"' +
			(editor.locked ? ' disabled' : '') +
			'>' +
			typeOpts
				.map(function (t) {
					return (
						'<option value="' +
						CP.esc(t) +
						'"' +
						(t === editor.type ? ' selected' : '') +
						'>' +
						CP.esc(t) +
						'</option>'
					);
				})
				.join('') +
			'</select></div>';

		html +=
			'<div class="info-item"><label>默认出口</label>' +
			'<input type="text" id="mProxy" list="proxyChoices" value="' +
			CP.esc(editor.defaultProxy) +
			'" placeholder="♻️ 自动选择"></div>';

		html += '</div>';
		return html;
	}

	// ===================== 添加行 =====================

	function renderAddRow() {
		var types = state.options.ruleTypes || [];
		var html = '<div class="rule-add">';

		html +=
			'<select id="mAddType">' +
			types
				.map(function (t) {
					return (
						'<option value="' +
						CP.esc(t) +
						'"' +
						(t === 'DOMAIN-SUFFIX' ? ' selected' : '') +
						'>' +
						CP.esc(t) +
						'</option>'
					);
				})
				.join('') +
			'</select>';

		html +=
			'<input type="text" id="mAddValue" placeholder="域名 / IP / 关键词，回车直接添加">';
		html += '<button class="btn btn-outline btn-sm" id="mProbe" type="button">测试</button>';
		html += '<button class="btn btn-primary btn-sm" id="mAdd" type="button">＋ 添加</button>';
		html += '</div>';

		html += '<div class="probe-box" id="mProbeBox" hidden></div>';
		return html;
	}

	function draftType() {
		var el = CP.$('mAddType');
		return el ? el.value : 'DOMAIN';
	}

	function draftValue() {
		var el = CP.$('mAddValue');
		return el ? el.value.trim() : '';
	}

	function setProbeBox(result) {
		var box = CP.$('mProbeBox');
		if (!box) return;
		if (!result) {
			box.hidden = true;
			box.className = 'probe-box';
			box.textContent = '';
			return;
		}
		box.hidden = false;
		box.className = 'probe-box ' + result.kind;
		box.textContent = result.text;
	}

	function doProbe() {
		var type = draftType();
		var value = draftValue();

		if (!canProbe(type)) {
			setProbeBox({ kind: 'err', text: '该类型不是具体域名或 IP，无法测试' });
			return;
		}
		if (!value) {
			setProbeBox({ kind: 'err', text: '请先填写要测试的值' });
			return;
		}

		var btn = CP.$('mProbe');
		if (btn) btn.disabled = true;
		setProbeBox({ kind: 'loading', text: '探测中…' });

		CP.api('/api/probe', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ type: type, value: value }),
		})
			.then(function (r) {
				if (!r.supported) {
					setProbeBox({ kind: 'err', text: r.reason || '无法测试' });
					return;
				}
				if (r.ok) {
					setProbeBox({
						kind: 'ok',
						text:
							'连通 ✓　DNS ' +
							r.dnsMs +
							'ms · TCP ' +
							r.tcpMs +
							'ms · 合计 ' +
							r.ms +
							'ms' +
							(r.ip ? '（' + r.ip + '）' : ''),
					});
				} else {
					setProbeBox({
						kind: 'err',
						text: (r.error || '连接失败') + (r.ip ? '（' + r.ip + '）' : ''),
					});
				}
			})
			.catch(function (err) {
				setProbeBox({ kind: 'err', text: '测试失败：' + err.message });
			})
			.finally(function () {
				updateProbeBtn();
			});
	}

	function addRule() {
		if (!editor) return;
		var value = draftValue();
		if (!value) {
			CP.toast('请先填写规则值');
			return;
		}

		editor.rules.push({ type: draftType(), value: value, target: '', noResolve: false });

		var input = CP.$('mAddValue');
		if (input) {
			input.value = '';
			input.focus();
		}
		setProbeBox(null);
		refreshList();

		var box = CP.$('mRules');
		if (box) box.scrollTop = box.scrollHeight;
	}

	// ===================== 规则列表 =====================

	function renderRows() {
		var rules = editor.rules || [];
		if (!rules.length) {
			return '<div class="rules-empty">还没有规则。在上方填写后点「添加」。</div>';
		}

		return rules
			.map(function (r, i) {
				var extra = '';
				if (r.target) extra += '<em> → ' + CP.esc(r.target) + '</em>';
				if (r.noResolve) extra += '<em> no-resolve</em>';

				return (
					'<div class="rule-item">' +
					'<span class="num">' +
					(i + 1) +
					'</span>' +
					'<span class="rtype">' +
					CP.esc(r.type) +
					'</span>' +
					'<span class="rval">' +
					CP.esc(r.value) +
					extra +
					'</span>' +
					'<span class="rops">' +
					'<button class="icon-btn" data-move="' +
					i +
					'" title="移动到其它分组">⇄</button>' +
					'<button class="icon-btn danger" data-remove="' +
					i +
					'" title="删除">✕</button>' +
					'</span>' +
					'</div>'
				);
			})
			.join('');
	}

	function refreshList() {
		var box = CP.$('mRules');
		if (box) box.innerHTML = renderRows();
	}

	// ===================== 移动到其它分组 =====================

	var moveMenu = null;

	function closeMoveMenu() {
		document.removeEventListener('mousedown', onDocMouseDown, true);
		if (moveMenu) {
			moveMenu.remove();
			moveMenu = null;
		}
	}

	function onDocMouseDown(e) {
		if (moveMenu && !moveMenu.contains(e.target)) closeMoveMenu();
	}

	function moveRule(ruleIdx, targetKey) {
		if (!editor) return;
		var rule = editor.rules[ruleIdx];
		if (!rule) return;

		var target = null;
		for (var i = 0; i < state.groups.length; i++) {
			if (state.groups[i].key === targetKey) {
				target = state.groups[i];
				break;
			}
		}
		if (!target) return;

		// 移动只记进草稿（editor.pendingMoves），**不改 state** ——
		// 否则点「取消」无法撤销，且目标分组的内存状态会先行改变：
		// 界面显示 13 条、服务端仍是 12 条，用户看到的是假数据。
		// 真正写入目标分组发生在 save() 里（见 applyPendingMoves）。
		editor.rules.splice(ruleIdx, 1);
		editor.pendingMoves.push({ rule: CP.clone(rule), targetKey: targetKey });

		refreshList();
		CP.toast('已标记移动到「' + target.name + '」，点「保存」后生效');
	}

	function openMoveMenu(anchor, ruleIdx) {
		closeMoveMenu();

		var targets = state.groups.filter(function (g) {
			return g.kind === 'rule' && g.key !== editor.key;
		});
		if (!targets.length) {
			CP.toast('没有其它规则分组可以移动');
			return;
		}

		moveMenu = document.createElement('div');
		moveMenu.className = 'move-menu';
		moveMenu.innerHTML = targets
			.map(function (g) {
				return (
					'<button type="button" data-target="' +
					CP.esc(g.key) +
					'">' +
					CP.esc(g.name) +
					'</button>'
				);
			})
			.join('');
		document.body.appendChild(moveMenu);

		var rect = anchor.getBoundingClientRect();
		moveMenu.style.top = rect.bottom + 4 + 'px';
		moveMenu.style.left = Math.max(8, rect.right - moveMenu.offsetWidth) + 'px';

		moveMenu.addEventListener('click', function (e) {
			var btn = e.target.closest('[data-target]');
			if (!btn) return;
			moveRule(ruleIdx, btn.getAttribute('data-target'));
			closeMoveMenu();
		});

		setTimeout(function () {
			document.addEventListener('mousedown', onDocMouseDown, true);
		}, 0);
	}

	// ===================== 面板渲染 =====================

	function editorNotice() {
		var text =
			editor.key === 'regions'
				? '“🌏 地区分组”是生成器，按订阅里的地区批量生成 🇭🇰 香港 / 🇹🇼 台湾 等分组。'
				: '它的候选由节点自动填充。';
		return '<div class="hint" style="margin-top:16px">内置分组没有固定规则：' + text + '</div>';
	}

	function bindHeader() {
		var nameEl = CP.$('mName');
		if (nameEl) {
			nameEl.addEventListener('input', function () {
				editor.name = this.value;
			});
		}
		var typeEl = CP.$('mType');
		if (typeEl) {
			typeEl.addEventListener('change', function () {
				editor.type = this.value;
			});
		}
		var proxyEl = CP.$('mProxy');
		if (proxyEl) {
			proxyEl.addEventListener('input', function () {
				editor.defaultProxy = this.value;
			});
		}
	}

	function updateProbeBtn() {
		var btn = CP.$('mProbe');
		if (btn) btn.disabled = !canProbe(draftType());
	}

	function bindAddRow() {
		var addBtn = CP.$('mAdd');
		if (addBtn) addBtn.addEventListener('click', addRule);

		var probeBtn = CP.$('mProbe');
		if (probeBtn) probeBtn.addEventListener('click', doProbe);

		var input = CP.$('mAddValue');
		if (input) {
			input.addEventListener('keydown', function (e) {
				if (e.key === 'Enter') {
					e.preventDefault();
					addRule();
				}
			});
		}

		var typeSel = CP.$('mAddType');
		if (typeSel) {
			typeSel.addEventListener('change', function () {
				setProbeBox(null);
				updateProbeBtn();
			});
		}
		updateProbeBtn();
	}

	function renderEditor() {
		if (!editor) return;

		var body = CP.$('modalBody');
		if (editor.kind === 'rule') {
			body.innerHTML =
				renderHead() +
				renderAddRow() +
				'<div class="rule-list" id="mRules">' + renderRows() + '</div>';
		} else {
			body.innerHTML = renderHead() + editorNotice();
		}

		bindHeader();
		if (editor.kind === 'rule') bindAddRow();
	}

	// ===================== 打开 / 关闭 =====================

	function open(idx) {
		var g = state.groups[idx];
		if (!g) return;

		editor = {
			idx: idx,
			isNew: false,
			custom: !!g.custom,
			locked: g.locked,
			kind: g.kind,
			key: g.key,
			name: g.name,
			type: g.type,
			defaultProxy: g.defaultProxy || '',
			rules: CP.clone(g.rules || []),
			pendingMoves: [],
		};

		CP.$('modalTitle').textContent = '编辑分组 · ' + g.name;
		// 自定义分组没有出厂默认可恢复
		CP.$('modalReset').hidden = !!g.custom;
		CP.$('modalMask')
			.querySelector('.modal')
			.classList.toggle('tall', editor.kind === 'rule');
		renderEditor();
		CP.$('modalMask').hidden = false;
		document.body.style.overflow = 'hidden';
	}

	/** 新建一个空白自定义分组（保存时才真正创建） */
	function openNew() {
		editor = {
			idx: -1,
			isNew: true,
			custom: true,
			locked: false,
			kind: 'rule',
			key: '',
			name: '',
			type: 'select',
			defaultProxy: '♻️ 自动选择',
			rules: [],
			pendingMoves: [],
		};

		CP.$('modalTitle').textContent = '新建分组';
		CP.$('modalReset').hidden = true;
		CP.$('modalMask').querySelector('.modal').classList.add('tall');
		renderEditor();
		CP.$('modalMask').hidden = false;
		document.body.style.overflow = 'hidden';

		var nameEl = CP.$('mName');
		if (nameEl) nameEl.focus();
	}

	function close() {
		closeMoveMenu();
		CP.$('modalMask').hidden = true;
		document.body.style.overflow = '';
		editor = null;
	}

	// ===================== 保存 =====================

	/** 去掉空值与重复项（同类型 + 同值 + 同出口视为重复） */
	function cleanRules(list) {
		var out = list
			.map(function (r) {
				var item = { type: r.type, value: String(r.value || '').trim() };
				if (r.target) item.target = String(r.target).trim();
				if (r.noResolve) item.noResolve = true;
				return item;
			})
			.filter(function (r) {
				return r.value;
			});

		return out.filter(function (r, i, arr) {
			return (
				arr.findIndex(function (x) {
					return (
						x.type === r.type &&
						x.value === r.value &&
						(x.target || '') === (r.target || '')
					);
				}) === i
			);
		});
	}

	/** 新建：校验名称后 POST，成功才关闭面板 */
	function saveNew() {
		var name = String(editor.name || '').trim();
		if (!name) {
			CP.toast('请填写分组名称');
			var el = CP.$('mName');
			if (el) el.focus();
			return;
		}

		CP.api('/api/config/groups', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name: name,
				type: editor.type,
				defaultProxy: editor.defaultProxy,
				rules: cleanRules(editor.rules),
			}),
		})
			.then(function (res) {
				CP.applyConfig(res.config);
				close();
				CP.renderAll();
				CP.setSaveState('ok', '已创建');
				CP.toast('已创建分组「' + name + '」', 'ok');
			})
			.catch(function (err) {
				CP.toast('创建失败：' + err.message, 'err');
			});
	}

	function save() {
		if (!editor) return;
		if (editor.isNew) return saveNew();

		var g = state.groups[editor.idx];
		if (!g) return close();

		if (editor.kind === 'rule') {
			var rules = cleanRules(editor.rules);
			g.rules = rules;
			g.ruleCount = rules.length;
			g.customized = true;
		}
		g.name = editor.name;
		g.type = editor.type;
		g.defaultProxy = editor.defaultProxy;

		// 草稿里的「移动到其它分组」此刻才真正写入目标分组
		applyPendingMoves();

		close();
		CP.renderAll();
		CP.saveNow();
	}

	/**
		 * 把 editor.pendingMoves 里记录的规则追加到各自的目标分组。
		 * 移动的目标一定存在于 state.groups（菜单就是从那里取的），
		 * 但仍容错处理：目标已不存在时静默跳过。
		 */
	function applyPendingMoves() {
		var moves = (editor && editor.pendingMoves) || [];
		if (!moves.length) return;

		var byKey = new Map();
		for (var i = 0; i < state.groups.length; i++) byKey.set(state.groups[i].key, state.groups[i]);

		for (var i = 0; i < moves.length; i++) {
			var target = byKey.get(moves[i].targetKey);
			if (!target) continue;
			target.rules = (target.rules || []).concat([moves[i].rule]);
			target.ruleCount = target.rules.length;
			target.customized = true;
		}
		editor.pendingMoves = [];
	}

	/** 恢复该分组的出厂设置与内置规则（不写 rules，后端回落内置定义） */
	function restoreDefault() {
		if (!editor) return;
		var g = state.groups[editor.idx];
		var d = state.catalog.filter(function (c) {
			return c.key === editor.key;
		})[0];
		if (!g || !d) return;
		if (!confirm('恢复「' + g.name + '」的默认设置与内置规则？')) return;

		g.name = d.name;
		g.type = d.type;
		g.enabled = d.enabled;
		g.defaultProxy = d.defaultProxy;
		g.customized = false;
		delete g.rules;

		close();
		CP.pushConfig()
			.then(function (res) {
				CP.applyConfig(res.config);
				CP.renderAll();
				CP.setSaveState('ok', '已恢复默认');
				CP.toast('分组已恢复默认', 'ok');
			})
			.catch(function (err) {
				CP.toast('恢复失败：' + err.message, 'err');
			});
	}

	// ===================== 初始化 =====================

	function init() {
		var body = CP.$('modalBody');
		if (body) {
			body.addEventListener('click', function (e) {
				if (!editor) return;

				var mv = e.target.closest('[data-move]');
				if (mv) {
					openMoveMenu(mv, Number(mv.getAttribute('data-move')));
					return;
				}

				var rm = e.target.closest('[data-remove]');
				if (rm) {
					editor.rules.splice(Number(rm.getAttribute('data-remove')), 1);
					refreshList();
				}
			});
		}

		var mask = CP.$('modalMask');
		if (mask) {
			mask.addEventListener('mousedown', function (e) {
				if (e.target === mask) close();
			});
		}
		document.addEventListener('keydown', function (e) {
			if (e.key === 'Escape' && editor) close();
		});
	}

	CP.editor = {
		init: init,
		open: open,
		openNew: openNew,
		close: close,
		save: save,
		restoreDefault: restoreDefault,
		addRule: addRule,
		/**
		 * 把草稿里的第 n 条规则移到 targetKey 指定的分组。
		 * 对外主要供菜单点击调用；单独导出便于测试直接验证「移动只改草稿」。
		 */
		moveRule: moveRule,
	};
})(window.CP);
