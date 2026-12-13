/**
 * 地区识别
 *
 * 关键词表在 resources/regions.json（35 个地区），改配置即可增删地区，无需改代码。
 *
 * 判定顺序很重要：**先匹配具体地区、再判断国内**。
 * 「[台湾省] 中华电信」同时含「台湾」（地区）与「电信」（国内关键词），
 * 若先判国内就会把台湾节点误判成国内节点。
 */

const fs = require('fs');
const path = require('path');

const REGIONS_PATH = path.join(__dirname, '..', '..', 'resources', 'regions.json');
const REGIONS_CONFIG = JSON.parse(fs.readFileSync(REGIONS_PATH, 'utf8'));

/** 国内分组名（同时作为 regions.json 的 domestic.label） */
const CN_LABEL = REGIONS_CONFIG.domestic.label; // '🇨🇳 中国大陆'

/**
 * 构建关键词匹配器。
 *
 * 短 ASCII 词（CN / IN / US / HK …）必须按「词边界」匹配：子串匹配会让
 * `CN` 命中 `CN2 GIA`、`IN` 命中 `KINX`，把大量国际节点误判成国内节点。
 * 中文与较长词不存在词边界问题，直接子串匹配即可。
 *
 * @param {string[]} keywords
 * @returns {(upperName:string)=>boolean} 传入已转大写的节点名
 */
function buildMatcher(keywords) {
	const ascii = [];
	const plain = [];
	for (const raw of keywords || []) {
		const kw = String(raw).toUpperCase().trim();
		if (!kw) continue;
		if (/^[A-Z0-9]+$/.test(kw) && kw.length <= 3) ascii.push(kw);
		else plain.push(kw);
	}
	// 预编译词边界正则：短词前后不能是字母或数字
	const asciiRe = ascii.length
		? new RegExp(`(^|[^A-Z0-9])(${ascii.join('|')})([^A-Z0-9]|$)`)
		: null;
	return upper => {
		if (asciiRe && asciiRe.test(upper)) return true;
		return plain.some(kw => upper.includes(kw));
	};
}

// 预计算匹配器（只构建一次，避免每次调用都展开关键词数组）
const DOMESTIC_MATCH = buildMatcher(REGIONS_CONFIG.domestic.keywords);
const REGION_MATCHERS = Object.entries(REGIONS_CONFIG.regions || {}).map(([label, keywords]) => ({
	label,
	match: buildMatcher(keywords),
}));

/**
 * 根据节点名称识别所属地区。
 *
 * @returns {string|null} 地区标签（如 '🇭🇰 香港'）、CN_LABEL，或 null（无法识别）
 */
function getRegion(name) {
	const upper = String(name || '').toUpperCase();
	if (!upper) return null;
	// 1. 先匹配具体地区：命中即视为国际节点
	for (const r of REGION_MATCHERS) {
		if (r.match(upper)) return r.label;
	}
	// 2. 再看是否国内
	if (DOMESTIC_MATCH(upper)) return CN_LABEL;
	return null;
}

/** 根据节点名称判断是否为国内节点 */
function isDomestic(name) {
	return getRegion(name) === CN_LABEL;
}

module.exports = { CN_LABEL, getRegion, isDomestic };
