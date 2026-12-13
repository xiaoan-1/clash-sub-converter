/**
 * 模块 12：密钥与凭据防泄漏检查
 *
 * 这个项目的测试数据里包含大量"格式合法"的凭据字段（因为它要交给真实
 * mihomo 内核校验，格式非法就测不出来）。风险是：将来有人图省事，把真实
 * 订阅里的节点直接粘进 fixtures —— 那样真实凭据就进了 git 历史，且极难发现。
 *
 * 本测试把「测试数据必须是明显占位的假值」固化为断言，一旦有人粘入真实
 * 数据就会失败。判定标准（满足任一即视为占位值）：
 *   - 单一字符 / 全零重复（`1111…`、`0000…`）
 *   - 模式化字符串（`pass-hk1`、`user-sg2`、`psk-x2`）
 *   - base64 解码后是可读 ASCII（`FAKE_REALITY_PUBLIC_KEY_32_BYTES`）
 *   - 服务器地址一律 `*.example.com`
 */

process.env.LOG_CONSOLE_LEVEL = 'error';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const MOCK = path.join(ROOT, 'test', 'fixtures', 'mock-sub.js');

/** 从 mock YAML 文本里抽出某个字段的全部取值 */
function fieldValues(text, field) {
	const re = new RegExp(`^\\s*(?:-\\s*)?${field}:\\s*(.+)$`, 'gm');
	return [...text.matchAll(re)].map(m => m[1].trim().replace(/^['"]|['"]$/g, ''));
}

const mock = fs.readFileSync(MOCK, 'utf8');

// ===================== fixtures 的凭据必须是占位值 =====================

test('防泄漏：mock 里的密码 / 用户名都是模式化占位串', () => {
	const values = [
		...fieldValues(mock, 'password'),
		...fieldValues(mock, 'obfs-password'),
		...fieldValues(mock, 'username'),
		...fieldValues(mock, 'auth-str'),
		...fieldValues(mock, 'psk'),
	];
	assert.ok(values.length > 20, `应抽到多个凭据字段，实际 ${values.length}`);

	for (const v of values) {
		assert.match(
			v,
			/^(pass|user|obfs|psk)-[a-z0-9]+$/,
			`凭据「${v}」不是占位格式（应为 pass-xxx / user-xxx / obfs-xxx / psk-xxx）`,
		);
	}
});

test('防泄漏：mock 里的 UUID 是重复数字', () => {
	const values = fieldValues(mock, 'uuid');
	assert.ok(values.length >= 3, `应抽到多个 uuid，实际 ${values.length}`);

	for (const v of values) {
		const groups = v.split('-');
		assert.equal(groups.length, 5, `UUID 格式异常：${v}`);
		assert.ok(
			groups.every(g => /^(.)\1*$/.test(g)),
			`UUID「${v}」不是重复数字（可能粘贴了真实凭据）`,
		);
	}
});

test('防泄漏：REALITY / WireGuard 密钥解码后是可读占位明文', () => {
	const keys = [
		...fieldValues(mock, 'private-key'),
		...fieldValues(mock, 'public-key'),
	];
	assert.ok(keys.length >= 3, `应抽到至少 3 个密钥字段，实际 ${keys.length}`);

	for (const k of keys) {
		const buf = Buffer.from(k.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
		const text = buf.toString('utf8');
		assert.ok(
			/^[\x20-\x7e]+$/.test(text) && /^[A-Z0-9_ ]+$/i.test(text),
			`密钥「${k.slice(0, 20)}…」解码后不是可读明文（${JSON.stringify(text.slice(0, 20))}），可能粘贴了真实凭据`,
		);
		assert.match(text, /FAKE|MOCK|NOT_A_REAL|PLACEHOLDER|THIS_IS/i, `明文「${text}」看不出是假值`);
	}
});

test('防泄漏：REALITY short-id 为全零或明显模式', () => {
	for (const v of fieldValues(mock, 'short-id')) {
		assert.ok(/^(0+|(.)\2*)$/.test(v), `short-id「${v}」不是占位值`);
	}
});

test('防泄漏：所有服务器地址都是 *.example.com', () => {
	const servers = fieldValues(mock, 'server');
	assert.ok(servers.length > 40, `应抽到多个 server，实际 ${servers.length}`);

	for (const s of servers) {
		// 允许 IP（10.0.0.2 这类文档保留地址）
		if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
			assert.match(
				s,
				/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/,
				`IP「${s}」不是私有/回环地址，可能是真实节点`,
			);
			continue;
		}
		assert.match(s, /^[a-z0-9-]+\.example\.com$/i, `主机名「${s}」不是 example.com 占位域名`);
	}
});

test('防泄漏：所有 SNI / servername 都是 example.com', () => {
	const values = [...fieldValues(mock, 'sni'), ...fieldValues(mock, 'servername')];
	assert.ok(values.length > 0);
	for (const v of values) {
		assert.match(v, /\.example\.com$/i, `SNI「${v}」不是 example.com 占位域名`);
	}
});

// ===================== 源码 / 文档里不能出现真实 token =====================

test('防泄漏：源码与文档里没有形如 token=<长 hex> 的凭据', () => {
	const SKIP_DIRS = new Set(['node_modules', '.git', 'logs', 'tools']);
	// 本文件自身必须包含假 token 才能验证脱敏，扫描时排除
	const SKIP_FILES = new Set(['pnpm-lock.yaml', 'package-lock.json', 'secrets.test.js']);

	function walk(dir, out = []) {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) {
				if (!SKIP_DIRS.has(e.name)) walk(p, out);
			} else if (!SKIP_FILES.has(e.name) && /\.(js|json|md|html|css|yaml|yml)$/.test(e.name)) {
				out.push(p);
			}
		}
		return out;
	}

	const files = walk(ROOT);
	const hits = [];
	for (const f of files) {
		const text = fs.readFileSync(f, 'utf8');
		// token=32位以上十六进制、或 subscribe?token=xxx
		for (const m of text.matchAll(/[?&]token=([a-f0-9]{16,})/gi)) {
			hits.push(`${path.relative(ROOT, f)}: token=${m[1].slice(0, 8)}…`);
		}
	}
	assert.deepEqual(hits, [], `发现疑似真实 token：\n${hits.join('\n')}`);
});

test('防泄漏：日志脱敏对真实形态的 token 生效', () => {
	const logger = require('../../src/logger');
	const cases = [
		'https://a.example.com/api/v1/client/subscribe?token=0123456789abcdef0123456789abcdef',
		'https://b.example.com/sub?token=deadbeefdeadbeefdeadbeefdeadbeef',
	];
	for (const raw of cases) {
		const out = logger.safeUrl(raw);
		assert.ok(!/[0-9a-f]{16,}/i.test(out), `脱敏失败，仍含长 hex：${out}`);
		assert.match(out, /token=\*{3}/, `脱敏标记缺失：${out}`);
	}
});

test('防泄漏：redactSecrets 覆盖常见凭据键名', () => {
	const fmt = require('../../src/logger/format');
	const input = [
		'token=aaaabbbbccccdddd',
		'password=hunter2',
		'"secret":"topsecret"',
		'api_key=K123456789',
	].join('&');
	const out = fmt.redactSecrets(input);
	assert.ok(!out.includes('aaaabbbbccccdddd'), 'token 未脱敏');
	assert.ok(!out.includes('hunter2'), 'password 未脱敏');
	assert.ok(!out.includes('topsecret'), 'secret 未脱敏');
	assert.ok(!out.includes('K123456789'), 'api_key 未脱敏');
});
