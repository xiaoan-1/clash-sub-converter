/**
 * 配置文件读写（单份配置）
 *
 *   resources/default.json  出厂基线 —— 随仓库提交，部署人员可编辑，不写入
 *   config/default.json     实际生效的配置 —— 配置页保存写这里（已 gitignore）
 *
 * 读取优先 config/default.json；它不存在（首次部署 / 刚重置过）时用基线。
 * 写入只落在 config/，因此升级时替换 resources/ 不会覆盖用户改动。
 *
 * 本模块只负责 I/O 与缓存，配置语义（分组清单 / 规则覆盖）在 user-config.js。
 */

const fs = require('fs');
const path = require('path');
const logger = require('../logger');

const log = logger.create('config');

const ROOT = path.join(__dirname, '..', '..');
const BASELINE_CONFIG_PATH = path.join(ROOT, 'resources', 'default.json');

/** 生效配置路径；CONFIG_PATH 可指向别处（测试 / 只读镜像等场景） */
const CONFIG_PATH = process.env.CONFIG_PATH
	? path.resolve(process.env.CONFIG_PATH)
	: path.join(ROOT, 'config', 'default.json');

/**
 * 规则覆盖路径：用户改过的分组规则单独一份，与分组结构（default.json）分离。
 *
 * 拆开的好处：分组开关 / 名称这类「结构」和几十上百行「规则内容」互不干扰，
 * 删掉 default.json 恢复分组结构时规则也能一起干净地回退。
 * 默认与 CONFIG_PATH 同目录，便于整体备份 / 删除。
 */
const RULES_PATH = process.env.RULES_PATH
	? path.resolve(process.env.RULES_PATH)
	: path.join(path.dirname(CONFIG_PATH), 'rules.json');

/** 空配置形态（文件缺失 / 损坏时的兜底） */
function emptyConfig() {
	return { fetch: {}, nodeFilters: {}, excludeKeywords: [], groups: [] };
}

/**
 * 带 mtimeNs + size 失效的 JSON 缓存。
 *
 * 用 bigint 纳秒时间戳：mtimeMs 是浮点数，同一秒内的两次修改可能得到相同值，
 * 会表现为「改了文件却没生效」。size 一并比对，覆盖「同一纳秒内改文件」这种极端情况。
 */
function createCache() {
	return { mtimeNs: null, size: null, file: null, data: null };
}

const baselineCache = createCache();
const currentCache = createCache();
const rulesCache = createCache();

function readJson(file, cache) {
	let stat;
	try {
		stat = fs.statSync(file, { bigint: true });
	} catch (err) {
		if (err.code !== 'ENOENT') log.fail('配置文件读取失败', err, { path: file });
		return null;
	}

	if (
		cache.data &&
		cache.file === file &&
		cache.mtimeNs === stat.mtimeNs &&
		cache.size === stat.size
	) {
		return cache.data;
	}

	try {
		const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
		cache.file = file;
		cache.mtimeNs = stat.mtimeNs;
		cache.size = stat.size;
		cache.data = data;
		return data;
	} catch (err) {
		log.fail('配置文件解析失败', err, { path: file });
		return null;
	}
}

/** 出厂基线 */
function loadBaseline() {
	return readJson(BASELINE_CONFIG_PATH, baselineCache) || emptyConfig();
}

/** 生效配置的原始 JSON：优先 config/，缺失时用基线 */
function loadCurrent() {
	const data = readJson(CONFIG_PATH, currentCache);
	if (data) return data;
	currentCache.data = null;
	return loadBaseline();
}

/** 原子写入：先写临时文件再 rename，避免进程中断留下半截 JSON */
function writeConfigFile(file, data) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf-8');
		fs.renameSync(tmp, file);
	} catch (err) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* 忽略 */
		}
		throw err;
	}
}

/** 写入生效配置并作废缓存（下次读取重新解析） */
function writeCurrent(data) {
	writeConfigFile(CONFIG_PATH, data);
	currentCache.data = null;
}

/** 删除生效配置（恢复出厂） */
function removeCurrent() {
	fs.rmSync(CONFIG_PATH, { force: true });
	currentCache.data = null;
}

// ===================== 规则覆盖（独立文件） =====================

/**
 * 读取规则覆盖：`{ [ruleId]: string[] }`。
 * 只存与内置规则不同的分组，因此文件通常很小甚至不存在。
 */
function loadRuleOverrides() {
	const data = readJson(RULES_PATH, rulesCache);
	return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

/** 写入规则覆盖 */
function writeRuleOverrides(data) {
	writeConfigFile(RULES_PATH, data);
	rulesCache.data = null;
}

/** 删除规则覆盖（没有自定义规则时不留空文件） */
function removeRuleOverrides() {
	fs.rmSync(RULES_PATH, { force: true });
	rulesCache.data = null;
}

module.exports = {
	BASELINE_CONFIG_PATH,
	CONFIG_PATH,
	RULES_PATH,
	loadBaseline,
	loadCurrent,
	writeCurrent,
	removeCurrent,
	loadRuleOverrides,
	writeRuleOverrides,
	removeRuleOverrides,
};
