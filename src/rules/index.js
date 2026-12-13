/**
 * 规则管理器：加载 resources/rules/*.json，按分组开关生成分流规则
 *
 * 每个 JSON 文件 = 一个分组 + 它的规则（1:1 关系）。
 * 规则文本的解析 / 校验 / 归一化在 spec.js（纯函数）。
 */

const fs = require('fs');
const path = require('path');
const logger = require('../logger');
const { ruleTargetOf, ruleTypeOf } = require('./spec');

const log = logger.create('rules');

const RULES_DIR = path.join(__dirname, '..', '..', 'resources', 'rules');

/**
 * 始终启用的规则分组 id。
 * 它的 target 是 DIRECT，不面向用户选择，因此：
 *   - 不参与 flag 过滤（generateRules）
 *   - 不生成 Clash 分组（proxy-groups）
 *   - 不出现在可选分组列表里（rule-groups.js 的 ruleGroupKeys）
 * 这三处判定必须一致，所以共用一个常量而不是各自硬编码字符串。
 */
const ALWAYS_ON_RULE_ID = 'common';

class RuleManager {
	constructor() {
		this.rules = new Map(); // id -> ruleConfig
		this.loadAll();
	}

	/** 从磁盘加载所有规则文件 */
	loadAll() {
		this.rules.clear();
		if (!fs.existsSync(RULES_DIR)) {
			fs.mkdirSync(RULES_DIR, { recursive: true });
			log.warn('规则目录不存在，已自动创建（此时无任何分流规则）', { dir: RULES_DIR });
			return;
		}

		// 排序：规则是 first-match，顺序直接决定分流结果。
		// readdir 的顺序由文件系统决定，不同机器 / 不同 Node 版本可能不同，
		// 不排序会让同一份配置在不同机器上产生不同的分流行为，且无法复现。
		const files = fs
			.readdirSync(RULES_DIR)
			.filter(f => f.endsWith('.json'))
			.sort();

		const failed = [];
		for (const file of files) {
			try {
				const data = JSON.parse(fs.readFileSync(path.join(RULES_DIR, file), 'utf-8'));
				if (data.id && data.name && Array.isArray(data.rules)) {
					this.rules.set(data.id, data);
				} else {
					failed.push(`${file}（缺少 id / name / rules 字段）`);
				}
			} catch (err) {
				failed.push(`${file}（${err.message}）`);
			}
		}

		if (failed.length) log.warn('部分规则文件未能加载', { failed });
		log.info('分流规则加载完成', {
			dir: RULES_DIR,
			files: files.length,
			loaded: this.rules.size,
			ids: [...this.rules.keys()],
		});
	}

	/** 所有规则配置 */
	getAll() {
		return [...this.rules.values()];
	}

	/** 按 id 取规则配置（不存在返回 null） */
	getById(id) {
		return this.rules.get(id) || null;
	}

	/**
	 * 生成 Clash 分流规则
	 *
	 * @param {Object} options
	 *   - 其余键为分组开关：key 即规则 ID（对应 resources/rules/*.json 文件名），
	 *     value 为 true 表示启用。传了任意一个开关时，未出现的分组一律视为关闭
	 *     （配置页「删除 / 禁用分组」靠这个生效）；一个都不传则全部启用。
	 *   - customRules：追加在 GEOIP 之后、MATCH 之前的自定义规则
	 *   - ruleOverrides：{ [id]: string[] } 配置页里改过的规则（替换内置规则）
	 *   - groupNames：{ [id]: string } 配置页里改过的分组名（规则出口要用新名字）
	 *   - extraGroups：[{ id, name, rules }] 用户自建的分组。它们没有资源文件，
	 *     规则完全来自 ruleOverrides（rules 通常为空），出口取 name。
	 * @returns {string[]} 规则数组，如 ['DOMAIN-SUFFIX,t.me,💬 Telegram', ...]
	 */
	generateRules(options = {}) {
		const {
			customRules = [],
			ruleOverrides = {},
			groupNames = {},
			extraGroups = [],
			...flags
		} = options;

		// 没有任何 flag 时默认全部启用；有 flag 时按 flag 过滤
		const hasFlags = Object.keys(flags).length > 0;

		// 内置定义 + 用户自建定义，统一按同一套逻辑处理
		const extra = (Array.isArray(extraGroups) ? extraGroups : [])
			.filter(g => g && g.id)
			.map(g => ({
				id: String(g.id),
				name: String(g.name || g.id),
				rules: Array.isArray(g.rules) ? g.rules : [],
			}));
		const defs = [...this.rules.values(), ...extra];

		// 已知的分组名（target）集合：用于判断规则是否已自带 target。
		// 不能靠「逗号段数 >= 3」判断 —— IP-CIDR,1.2.3.4/32,no-resolve 是 3 段但没有 target，
		// 那样会被误判为已带 target 而丢掉出口，mihomo 会拒绝加载整份配置。
		const knownTargets = new Set([
			'DIRECT',
			'REJECT',
			'PASS',
			'GLOBAL',
			...this.getAll().map(r => r.target || r.name),
			...extra.map(g => g.name),
			...Object.values(groupNames),
		]);

		const rules = [];
		const enabledIds = [];
		const disabledIds = [];

		for (const ruleConfig of defs) {
			const { id, target: ruleTarget, name, rules: defaultPatterns } = ruleConfig;

			// common 始终启用，其他按 flag 决定
			if (id !== ALWAYS_ON_RULE_ID && hasFlags && !flags[id]) {
				disabledIds.push(id);
				continue;
			}
			enabledIds.push(id);

			// 配置页改过规则就用改过的，否则用内置定义
			const patterns = Array.isArray(ruleOverrides[id]) ? ruleOverrides[id] : defaultPatterns;
			// 分组可能被改名：规则出口必须跟着改，否则内核会因 proxy not found 拒绝加载
			const target = groupNames[id] || ruleTarget || name;

			for (const rule of patterns) {
				const explicit = ruleTargetOf(rule);
				const text = knownTargets.has(explicit) ? rule : `${rule},${target}`;
				rules.push({ text, id, type: ruleTypeOf(text) });
			}
		}

		// 精确规则前置。
		//
		// 各文件按文件名顺序拼接，而 Clash 是 first-match：
		// openai.json 的 `DOMAIN,xxx.azurefd.net` 会被 microsoft.json 的
		// `DOMAIN-SUFFIX,azurefd.net` 抢先匹配（microsoft < openai），精确规则
		// 等于没写。common.json 保持最前（LAN / 私有网段必须优先直连），
		// 其余把 DOMAIN 提到 DOMAIN-SUFFIX / DOMAIN-KEYWORD / IP-CIDR 之前。
		const priority = r => (r.id === ALWAYS_ON_RULE_ID ? 0 : r.type === 'DOMAIN' ? 1 : 2);
		const ordered = [...rules].sort((a, b) => priority(a) - priority(b));
		const hoisted = ordered.filter(r => r.type === 'DOMAIN' && r.id !== ALWAYS_ON_RULE_ID);

		const out = ordered.map(r => r.text);

		// GEOIP 国内直连 + 自定义规则 + 兜底
		out.push('GEOIP,CN,DIRECT');
		out.push(...customRules, 'MATCH,🐟 漏网之鱼');

		log.debug('规则生成', {
			hasFlags,
			groups: enabledIds.length,
			disabled: disabledIds.length ? disabledIds : undefined,
			custom: customRules.length,
			'hoisted-domain': hoisted.length || undefined,
			rules: out.length,
		});

		return out;
	}
}

// 规则文件本身是「内置资源」：新增 / 修改 / 删除一律直接编辑 resources/rules/*.json，
// 服务重启后由 loadAll() 重新加载。用户在配置页做的改动存在 config/default.json
// 的 groups[].rules 里（覆盖而非改写资源），删掉配置文件即恢复出厂规则。
const ruleManager = new RuleManager();

module.exports = { ruleManager, ALWAYS_ON_RULE_ID, RULES_DIR };
