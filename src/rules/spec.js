/**
 * 规则文本的解析、校验与归一化（纯函数）
 *
 * 规则文本格式：`TYPE,VALUE[,TARGET][,no-resolve]`
 *   - TARGET 省略表示「跟随所在分组」，生成时由 rule-manager 补上分组名
 *   - no-resolve 只对 IP 类规则有意义
 *
 * 这里不做任何 I/O，rule-manager / converter / api / user-config 共用。
 */

/**
 * 规则尾部的修饰段（不是出口）。这些段出现在 target 之后，
 * 识别 target 时必须跳过 —— 否则 `IP-CIDR,10.0.0.0/8,DIRECT,no-resolve`
 * 的「target」会被当成 no-resolve。
 */
const RULE_MODIFIERS = new Set(['no-resolve', 'src']);

/**
 * 取规则里显式写出的出口（target）。
 *
 * 规则格式为 `TYPE,VALUE[,TARGET][,MODIFIERS]`，所以：
 *   - 少于 3 段 → 没有 target（如 `IP-CIDR,10.0.0.0/8`）
 *   - 跳过尾部修饰段后，最后一段才是 target
 *   - MATCH / FINAL 只有两段，第二段就是 target
 *
 * 仅靠「末段」判断会把 `IP-CIDR,1.2.3.4/32,no-resolve` 误判成「已带 target」
 * 而丢掉出口，mihomo 会拒绝加载整份配置。
 *
 * @param {string} rule
 * @returns {string} 不含 target 时返回空串
 */
function ruleTargetOf(rule) {
	const parts = String(rule)
		.split(',')
		.map(p => p.trim());
	if (!parts.length) return '';
	if (/^(MATCH|FINAL)$/i.test(parts[0])) return parts[1] || '';

	let end = parts.length - 1;
	while (end >= 2 && RULE_MODIFIERS.has(parts[end])) end--;
	return end >= 2 ? parts[end] : '';
}

/** 取规则类型（第一段），如 DOMAIN / DOMAIN-SUFFIX / IP-CIDR */
function ruleTypeOf(rule) {
	return String(rule).split(',')[0].trim().toUpperCase();
}

/**
 * 允许在配置页编辑的规则类型。
 *
 * 刻意不收录 MATCH / FINAL（兜底规则由生成器固定追加，用户改了会破坏首匹配语义）
 * 与 RULE-SET（需要 provider 定义，本项目不提供）。
 */
const EDITABLE_RULE_TYPES = [
	'DOMAIN',
	'DOMAIN-SUFFIX',
	'DOMAIN-KEYWORD',
	'DOMAIN-REGEX',
	'IP-CIDR',
	'IP-CIDR6',
	'SRC-IP-CIDR',
	'DST-PORT',
	'SRC-PORT',
	'PROCESS-NAME',
	'PROCESS-PATH',
	'GEOSITE',
	'GEOIP',
];
const EDITABLE_RULE_TYPE_SET = new Set(EDITABLE_RULE_TYPES);
/** 需要 no-resolve 的规则类型（只对 IP 类有意义） */
const RESOLVE_RULE_TYPES = new Set(['IP-CIDR', 'IP-CIDR6', 'SRC-IP-CIDR', 'GEOIP']);

const DOMAIN_RE = /^[a-zA-Z0-9_.*-]+$/;
const IPV4_CIDR_RE = /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/;
const IPV6_CIDR_RE = /^[0-9a-fA-F:]+(\/\d{1,3})?$/;
const PORT_RE = /^\d{1,5}(-\d{1,5})?$/;
const GEO_RE = /^[A-Za-z0-9_!@-]+$/;

/** 校验规则的「值」部分，非法时返回原因（供 400 提示） */
function ruleValueError(type, value) {
	if (!value) return '值不能为空';
	if (value.length > 253) return '值过长';
	switch (type) {
		case 'DOMAIN':
		case 'DOMAIN-SUFFIX':
			return DOMAIN_RE.test(value) ? '' : '域名只能包含字母 / 数字 / . - _ 与 *';
		case 'DOMAIN-KEYWORD':
		case 'DOMAIN-REGEX':
		case 'PROCESS-NAME':
		case 'PROCESS-PATH':
			return /\s/.test(value) ? '不能包含空白字符' : '';
		case 'IP-CIDR':
		case 'SRC-IP-CIDR': {
			if (!IPV4_CIDR_RE.test(value)) return '请填写 IPv4 地址或 CIDR，如 1.2.3.4/32';
			const [addr, prefix] = value.split('/');
			// 每段 0~255：正则里的 \d{1,3} 会放过 999.999.999.999
			if (addr.split('.').some(n => Number(n) > 255)) {
				return 'IPv4 每段必须在 0~255 之间';
			}
			// 前缀超范围（/33 之类）内核会拒绝加载整份配置
			if (prefix !== undefined && Number(prefix) > 32) {
				return 'IPv4 前缀长度必须在 0~32 之间';
			}
			return '';
		}
		case 'IP-CIDR6': {
			if (!IPV6_CIDR_RE.test(value)) return '请填写 IPv6 地址或 CIDR';
			const [addr, prefix] = value.split('/');
			if (prefix !== undefined && Number(prefix) > 128) {
				return 'IPv6 前缀长度必须在 0~128 之间';
			}
			// 最多 8 组 16 位：缩写法（::）允许省略，只拦「组数超限」
			const groups = addr.split(':').filter(Boolean);
			if (groups.length > 8 || groups.some(g => g.length > 4)) {
				return 'IPv6 地址格式非法';
			}
			return '';
		}
		case 'DST-PORT':
		case 'SRC-PORT': {
			if (!PORT_RE.test(value)) return '请填写端口或端口区间，如 443 / 8000-9000';
			// 端口必须 1~65535；区间两端都要合法
			const [lo, hi] = value.split('-').map(Number);
			if (lo < 1 || lo > 65535 || (hi !== undefined && (hi < lo || hi > 65535))) {
				return '端口必须在 1~65535 之间（区间左小右大）';
			}
			return '';
		}
		case 'GEOSITE':
		case 'GEOIP':
			return GEO_RE.test(value) ? '' : '请填写分类名，如 cn / telegram';
		default:
			return '';
	}
}

/**
 * 把一条规则文本解析成结构化对象（配置页编辑用）。
 * @returns {{type:string,value:string,target:string,noResolve:boolean}|null}
 */
function parseRuleInput(rule) {
	const parts = String(rule)
		.split(',')
		.map(p => p.trim());
	if (parts.length < 2) return null;

	const type = parts[0].toUpperCase();
	if (!EDITABLE_RULE_TYPE_SET.has(type)) return null;

	const noResolve = parts.some((p, i) => i >= 2 && p === 'no-resolve');
	const target = ruleTargetOf(rule);
	// target 一定位于 value 之后；仅当它与 no-resolve 之类修饰段不同才视为显式出口
	const hasTarget = Boolean(target) && target !== 'no-resolve';

	return { type, value: parts[1], target: hasTarget ? target : '', noResolve };
}

/**
 * 结构化对象 → 规则文本。
 * @param {{type:string,value:string,target?:string,noResolve?:boolean}} item
 */
function composeRule(item = {}) {
	const type = String(item.type || '')
		.trim()
		.toUpperCase();
	const value = String(item.value || '').trim();
	const target = String(item.target || '').trim();
	const noResolve = Boolean(item.noResolve) && RESOLVE_RULE_TYPES.has(type);

	let text = `${type},${value}`;
	if (target) text += `,${target}`;
	if (noResolve) text += ',no-resolve';
	return text;
}

/**
 * 归一化规则列表（配置页提交 / 配置文件内容）。
 *
 * @param {Array} list 形如 [{type,value,target,noResolve}] 或规则字符串
 * @returns {string[]} 去重后的规则文本
 * @throws {Error} 任一条非法时抛出（消息带序号，前端直接展示）
 */
function normalizeRuleList(list) {
	const out = [];
	const seen = new Set();

	for (let i = 0; i < (Array.isArray(list) ? list.length : 0); i++) {
		const raw = list[i];
		let item;
		if (raw && typeof raw === 'object') {
			item = {
				type: String(raw.type || '')
					.trim()
					.toUpperCase(),
				value: String(raw.value || '').trim(),
				target: String(raw.target || '').trim(),
				noResolve: Boolean(raw.noResolve),
			};
		} else {
			item = parseRuleInput(raw);
			if (!item) throw new Error(`第 ${i + 1} 条规则格式无效：${String(raw).slice(0, 60)}`);
		}

		if (!EDITABLE_RULE_TYPE_SET.has(item.type)) {
			throw new Error(`第 ${i + 1} 条规则类型不支持：${item.type || '(空)'}`);
		}
		const err = ruleValueError(item.type, item.value);
		if (err) throw new Error(`第 ${i + 1} 条规则「${item.value}」无效：${err}`);

		const text = composeRule(item);
		if (seen.has(text)) continue;
		seen.add(text);
		out.push(text);
	}
	return out;
}

/** 规则文本数组 → 结构化对象数组（供接口返回） */
function describeRules(rules) {
	return (Array.isArray(rules) ? rules : [])
		.map(parseRuleInput)
		.filter(Boolean)
		.map(item => {
			const out = { type: item.type, value: item.value };
			if (item.target) out.target = item.target;
			if (item.noResolve) out.noResolve = true;
			return out;
		});
}

module.exports = {
	EDITABLE_RULE_TYPES,
	ruleTargetOf,
	ruleTypeOf,
	parseRuleInput,
	composeRule,
	normalizeRuleList,
	describeRules,
};
