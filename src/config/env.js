/**
 * 启动参数加载（config/.env）
 *
 * 读取 config/.env 并写入 process.env，已存在的环境变量不覆盖：
 *   真实环境变量  >  config/.env  >  代码内默认值
 *
 * 模板：根目录 .env.example
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

/** 启动参数文件：config/.env */
const ENV_PATH = path.join(ROOT, 'config', '.env');

/** 合法键名：字母或下划线开头，后接字母、数字、下划线 */
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 解析 .env 文本为键值对。
 *
 * 支持的写法：
 *   - 空行、`#` 开头的注释行：跳过
 *   - `KEY=VALUE`，可带 `export ` 前缀
 *   - 值两侧成对的单 / 双引号：去掉
 *   - 键名不合法或缺 `=` 的行：跳过
 *
 * @param {string} text
 * @returns {Record<string, string>}
 */
function parse(text) {
	const out = {};
	for (const raw of String(text).split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith('#')) continue;

		const body = line.startsWith('export ') ? line.slice(7).trim() : line;
		const eq = body.indexOf('=');
		if (eq <= 0) continue;

		const key = body.slice(0, eq).trim();
		if (!KEY_PATTERN.test(key)) continue;

		let value = body.slice(eq + 1).trim();
		const quote = value[0];
		if (value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)) {
			value = value.slice(1, -1);
		}
		out[key] = value;
	}
	return out;
}

/**
 * 读取并解析 config/.env。
 *
 * @returns {Record<string, string> | null} 文件不存在时为 null；其余读取错误抛出
 */
function read() {
	try {
		return parse(fs.readFileSync(ENV_PATH, 'utf8'));
	} catch (err) {
		if (err.code === 'ENOENT') return null;
		throw new Error(`读取启动参数失败：${ENV_PATH}（${err.message}）`);
	}
}

/** 最近一次 apply() 的结果 */
let summary = { path: ENV_PATH, found: false, applied: [] };

/**
 * 把 config/.env 的键值写入 process.env，已存在的变量不覆盖。
 *
 * @returns {{path:string, found:boolean, applied:string[]}}
 *   found：文件是否存在；applied：实际写入的键名
 */
function apply() {
	const entries = read();
	const applied = [];

	if (entries) {
		for (const [key, value] of Object.entries(entries)) {
			if (process.env[key] !== undefined) continue;
			process.env[key] = value;
			applied.push(key);
		}
	}

	summary = { path: ENV_PATH, found: !!entries, applied };
	return summary;
}

module.exports = {
	ENV_PATH,
	parse,
	read,
	apply,
	/** 只读快照，随 apply() 更新 */
	get summary() {
		return summary;
	},
};
