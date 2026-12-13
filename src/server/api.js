/**
 * 配置接口
 *
 * 本服务只做订阅转换，配置项就是「转换时怎么过滤节点 / 怎么分组 / 怎么分流」。
 * 不保存订阅地址、不代管订阅内容 —— 订阅地址每次由 OpenClash 通过 /sub?url= 传入。
 */

const express = require('express');
const { listPresets } = require('../http/ua-presets');
const {
	catalog,
	readConfig,
	saveConfig,
	resetConfig,
	restoreGroups,
	createCustomGroup,
	GROUP_TYPES,
} = require('../config/model');
const { EDITABLE_RULE_TYPES } = require('../rules/spec');
const { probe } = require('../utils/latency');
const logger = require('../logger');

const log = logger.create('api');

const router = express.Router();

/** 默认出口下拉的候选（具体节点名随订阅变化，用户可以自己填） */
const PROXY_CHOICES = ['♻️ 自动选择', '🚀 节点选择', 'DIRECT', '🇨🇳 中国大陆', '🐟 漏网之鱼'];

/** 前端渲染用的静态选项 */
function options() {
	return {
		groupTypes: GROUP_TYPES,
		ruleTypes: EDITABLE_RULE_TYPES,
		proxyChoices: PROXY_CHOICES,
	};
}

/** 目录（出厂分组）不含规则明细：规则随生效配置一起返回，这里只给恢复默认需要的字段 */
function catalogBrief() {
	return catalog().map(g => ({
		key: g.key,
		kind: g.kind,
		ruleId: g.ruleId,
		builtin: g.builtin,
		name: g.name,
		type: g.type,
		enabled: g.enabled,
		defaultProxy: g.defaultProxy,
		locked: g.locked,
		ruleCount: g.rules.length,
	}));
}

/**
 * GET /api/config
 * 返回生效配置 + 出厂分组目录 + 静态选项。
 */
router.get('/config', (req, res) => {
	const config = readConfig();
	log.debug('GET /api/config', {
		groups: config.groups.length,
		customized: config.groups.filter(g => g.customized).length,
	});
	res.json({ ...config, catalog: catalogBrief(), options: options() });
});

/**
 * POST /api/config
 * 整体写回配置（分组清单是权威列表：不在其中的分组不会生成）。
 */
router.post('/config', (req, res) => {
	try {
		const body = req.body;
		if (!body || !Array.isArray(body.groups)) {
			log.warn('POST /api/config 配置格式无效', {
				hasBody: !!body,
				keys: body ? Object.keys(body) : null,
			});
			return res.status(400).json({ error: '无效的配置格式（缺少 groups）' });
		}
		const saved = saveConfig(body);
		res.json({ success: true, config: saved });
	} catch (err) {
		// 规则校验 / 分组名校验失败属输入问题
		if (/^(第 \d+ 条规则|分组名)/.test(err.message)) {
			log.warn('POST /api/config 校验失败', { err: err.message });
			return res.status(400).json({ error: err.message });
		}
		log.fail('POST /api/config 保存失败', err);
		res.status(500).json({ error: '保存失败: ' + err.message });
	}
});

/** POST /api/config/reset —— 恢复出厂配置（删除 config/default.json） */
router.post('/config/reset', (req, res) => {
	try {
		const config = resetConfig();
		res.json({ success: true, config });
	} catch (err) {
		log.fail('POST /api/config/reset 失败', err);
		res.status(500).json({ error: '重置失败: ' + err.message });
	}
});

/**
 * POST /api/config/groups
 * 新建一个自定义分组（分配 id 后返回新配置）。
 * body: { name, type?, defaultProxy?, enabled?, rules? }
 */
router.post('/config/groups', (req, res) => {
	try {
		const { id, config } = createCustomGroup(req.body || {});
		log.info('已新建自定义分组', { id, name: req.body && req.body.name });
		res.json({ success: true, id, config });
	} catch (err) {
		if (/^(分组名|分组名称)/.test(err.message)) {
			log.warn('POST /api/config/groups 校验失败', { err: err.message });
			return res.status(400).json({ error: err.message });
		}
		log.fail('POST /api/config/groups 失败', err);
		res.status(500).json({ error: '新建分组失败: ' + err.message });
	}
});

/**
 * POST /api/config/restore
 * 恢复已删除的分组（回到出厂目录里的位置与默认值）。
 * body: { keys?: string[] } —— 省略表示全部恢复。
 */
router.post('/config/restore', (req, res) => {
	try {
		const keys = req.body && Array.isArray(req.body.keys) ? req.body.keys : undefined;
		const { restored, config } = restoreGroups(keys);
		res.json({ success: true, restored, config });
	} catch (err) {
		log.fail('POST /api/config/restore 失败', err);
		res.status(500).json({ error: '恢复失败: ' + err.message });
	}
});

/**
 * GET /api/user-agents
 * 返回可选客户端 UA 预设（拉取订阅时使用）
 */
router.get('/user-agents', (req, res) => {
	res.json({ presets: listPresets() });
});

/**
 * POST /api/probe
 * 测试一条规则目标是否可达（DNS 解析 + TCP 443 建连耗时）。
 * 仅用于配置页手工加规则时确认域名没写错，不代表走代理后的真实延迟。
 */
router.post('/probe', (req, res) => {
	const { type, value } = req.body || {};
	if (!type || !value) {
		return res.status(400).json({ error: '缺少 type 或 value' });
	}
	probe(type, value)
		.then(result => res.json(result))
		.catch(err => {
			log.warn('规则探测失败', { type, value, err: err.message });
			res.status(500).json({ error: '探测失败：' + err.message });
		});
});

module.exports = router;
