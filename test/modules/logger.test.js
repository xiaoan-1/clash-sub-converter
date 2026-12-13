/**
 * 模块 1：日志（logger/format.js + logger/index.js）
 *
 * format.js 是纯函数，逐一验证格式化 / 脱敏 / 错误翻译 / 提示文案；
 * index.js 的 Logger 用临时目录注入，验证级别过滤、轮转、scope、fail 字段。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fmt = require('../../src/logger/format');
const { Logger, create, reqId, formatBytes, safeUrl, countBy } = require('../../src/logger');

// ===================== timestamp =====================

test('日志格式：timestamp 形如 YYYY-MM-DD HH:mm:ss.SSS', () => {
	assert.match(fmt.timestamp(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
});

// ===================== fmtValue =====================

test('日志格式：fmtValue 处理各类值', () => {
	assert.equal(fmt.fmtValue(null), 'null');
	assert.equal(fmt.fmtValue(undefined), 'undefined');
	assert.equal(fmt.fmtValue(0), '0');
	assert.equal(fmt.fmtValue(false), 'false');
	assert.equal(fmt.fmtValue('a\nb\tc'), 'a b c', '字符串折叠空白');
	assert.equal(fmt.fmtValue([1, 'x']), '[1, x](2)');
	assert.equal(fmt.fmtValue({ a: 1 }), '{"a":1}');
});

test('日志格式：fmtValue 数组超长时标出剩余数量', () => {
	const arr = Array.from({ length: 25 }, (_, i) => i);
	const out = fmt.fmtValue(arr);
	assert.match(out, /…\+5\]\(25\)$/);
});

test('日志格式：fmtValue 长字符串截断并注明总长', () => {
	const out = fmt.fmtValue('x'.repeat(600));
	assert.match(out, /^x{400}…\(共 600 字符\)$/);
});

test('日志格式：fmtValue 循环引用不抛错', () => {
	const a = {};
	a.self = a;
	assert.equal(fmt.fmtValue(a), '[不可序列化]');
});

// ===================== stackOf =====================

test('日志格式：stackOf 压缩为单行且最多 6 帧', () => {
	const err = new Error('boom');
	const out = fmt.stackOf(err);
	assert.ok(out.includes('Error: boom'));
	assert.ok(!out.includes('\n'));
	assert.ok(out.split('<-').length <= 6);
	assert.equal(fmt.stackOf(null), undefined);
});

// ===================== redactSecrets =====================

test('脱敏：查询串里的 token / code 被抹掉', () => {
	assert.equal(
		fmt.redactSecrets('https://a.com/s?token=abc123&x=1'),
		'https://a.com/s?token=***&x=1',
	);
	assert.equal(fmt.redactSecrets('?code=zzz'), '?code=***');
});

test('脱敏：JSON / kv 形态的 password、auth 被抹掉，引号保留', () => {
	assert.equal(fmt.redactSecrets('{"password":"p@ss"}'), '{"password":"***"}');
	assert.equal(fmt.redactSecrets("password='p'"), "password='***'");
	assert.equal(fmt.redactSecrets('auth: 12345'), 'auth: ***');
});

test('脱敏：已经是 *** 的值保持不变（幂等）', () => {
	assert.equal(fmt.redactSecrets('token=***'), 'token=***');
});

test('脱敏：普通文本不受影响', () => {
	assert.equal(fmt.redactSecrets('节点 香港 01'), '节点 香港 01');
	assert.equal(fmt.redactSecrets(null), '');
});

// ===================== preview =====================

test('预览：空值 / 空白 / 二进制分别给出可读占位', () => {
	assert.equal(fmt.preview(null), '');
	assert.equal(fmt.preview(''), '(空)');
	assert.equal(fmt.preview('   \n\t '), '(空白内容)');
	assert.equal(fmt.preview('a\u0000b'), '(二进制内容，已省略)');
});

test('预览：压缩空白并脱敏 token', () => {
	assert.equal(fmt.preview('token 已失效\n\ntoken=abc'), 'token 已失效 token=***');
});

test('预览：超过 limit 时截断并加省略号', () => {
	const out = fmt.preview('y'.repeat(500), 100);
	assert.equal(out.length, 101);
	assert.ok(out.endsWith('…'));
});

// ===================== describeError =====================

test('错误翻译：裸 fetch failed 顺着 cause 拿到错误码与建议', () => {
	const inner = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
	const err = Object.assign(new Error('fetch failed'), { cause: inner });
	const d = fmt.describeError(err);
	assert.equal(d.reason, 'fetch failed');
	assert.equal(d['net-code'], 'ENOTFOUND');
	assert.match(d['net-hint'], /域名解析失败/);
	assert.match(d['net-cause'], /ENOTFOUND/);
});

test('错误翻译：收集 syscall / host / port', () => {
	const inner = Object.assign(new Error('connect ECONNREFUSED'), {
		code: 'ECONNREFUSED',
		syscall: 'connect',
		hostname: 'a.com',
		address: '1.2.3.4',
		port: 443,
	});
	const d = fmt.describeError(Object.assign(new Error('fetch failed'), { cause: inner }));
	assert.equal(d['net-detail'], 'syscall=connect host=a.com addr=1.2.3.4:443');
});

test('错误翻译：null 返回空对象，未知错误码只给 code', () => {
	assert.deepEqual(fmt.describeError(null), {});
	const d = fmt.describeError(Object.assign(new Error('x'), { code: 'EWHATEVER' }));
	assert.equal(d.code, 'EWHATEVER');
	assert.equal(d['net-hint'], undefined);
});

// ===================== safeUrl =====================

test('日志安全：safeUrl 抹掉 userinfo、凭据参数与长随机路径', () => {
	assert.equal(
		fmt.safeUrl('https://user:pw@a.com/api/v1/client/subscribe?token=abc'),
		'https://a.com/api/v1/client/subscribe?token=***',
	);
	assert.equal(
		fmt.safeUrl('https://a.com/AbCdEfGhIjKlMnOpQrStUvWx1234'),
		'https://a.com/***',
	);
	assert.equal(fmt.safeUrl(''), '(空)');
	assert.equal(fmt.safeUrl('not a url'), 'not a url');
});

test('日志安全：safeUrl 与 countBy 通过主入口导出', () => {
	assert.equal(typeof safeUrl, 'function');
	assert.deepEqual(countBy([{ t: 'ss' }, { t: 'ss' }, { t: 'vmess' }], x => x.t), {
		ss: 2,
		vmess: 1,
	});
});

// ===================== 小工具 =====================

test('工具：reqId 为 6 位十六进制', () => {
	assert.match(reqId(), /^[0-9a-f]{6}$/);
});

test('工具：timer 返回递增毫秒与可读文本', async () => {
	const t = fmt.timer();
	assert.ok(t.ms() >= 0);
	assert.match(t.text(), /^\d+ms$|^\d+\.\d{2}s$/);
	await new Promise(r => setTimeout(r, 15));
	assert.ok(t.ms() >= 10);
});

test('工具：formatBytes 分级', () => {
	assert.equal(formatBytes(512), '512B');
	assert.equal(formatBytes(2048), '2.0KB');
	assert.equal(formatBytes(5 * 1024 * 1024), '5.00MB');
	assert.equal(formatBytes(NaN), 'NaN');
});

// ===================== Logger 实例 =====================

function tmpLogger(options = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csc-log-'));
	const logger = new Logger({
		logDir: dir,
		fileLevel: fmt.LEVELS.debug,
		consoleLevel: fmt.LEVELS.error, // 测试不往 stdout 刷
		...options,
	});
	return { dir, logger, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('Logger：写入 app.log，每行带级别与 scope', () => {
	const { dir, logger, cleanup } = tmpLogger();
	try {
		logger.create('parser').info('解析完成', { n: 3, empty: undefined });

		const text = fs.readFileSync(path.join(dir, 'app.log'), 'utf-8');
		assert.match(text, /INFO {2}\[parser\] 解析完成 n=3/);
		assert.ok(!text.includes('empty='), 'undefined 字段不输出');
		assert.ok(!fs.existsSync(path.join(dir, 'error.log')), 'info 不写 error.log');
	} finally {
		logger.close();
		cleanup();
	}
});

test('Logger：warn / error 同时写 error.log', () => {
	const { dir, logger, cleanup } = tmpLogger();
	try {
		logger.create('app').warn('注意');
		logger.create('app').error('炸了');
		const errText = fs.readFileSync(path.join(dir, 'error.log'), 'utf-8');
		assert.match(errText, /WARN {2}\[app\] 注意/);
		assert.match(errText, /ERROR \[app\] 炸了/);
	} finally {
		logger.close();
		cleanup();
	}
});

test('Logger：低于 fileLevel 的日志不落盘', () => {
	const { dir, logger, cleanup } = tmpLogger({ fileLevel: fmt.LEVELS.warn });
	try {
		logger.create('app').debug('太细');
		logger.create('app').info('也不算');
		logger.create('app').warn('够了');
		const text = fs.readFileSync(path.join(dir, 'app.log'), 'utf-8');
		assert.ok(!text.includes('太细'));
		assert.ok(!text.includes('也不算'));
		assert.ok(text.includes('够了'));
	} finally {
		logger.close();
		cleanup();
	}
});

test('Logger：fail 输出错误原因、栈与网络提示', () => {
	const { dir, logger, cleanup } = tmpLogger();
	try {
		const inner = Object.assign(new Error('nope'), { code: 'ECONNREFUSED' });
		logger.create('sub').fail('拉取失败', Object.assign(new Error('fetch failed'), { cause: inner }), {
			status: 403,
		});
		const text = fs.readFileSync(path.join(dir, 'app.log'), 'utf-8');
		assert.match(text, /拉取失败/);
		assert.match(text, /err=fetch failed/);
		assert.match(text, /net-code=ECONNREFUSED/);
		assert.match(text, /status=403/);
		assert.match(text, /stack=/);
	} finally {
		logger.close();
		cleanup();
	}
});

test('Logger：超过体积上限时轮转出 .1 文件', () => {
	const { dir, logger, cleanup } = tmpLogger({ maxBytes: 200, maxFiles: 2 });
	try {
		const log = logger.create('app');
		for (let i = 0; i < 40; i++) log.info('填充内容 ' + 'x'.repeat(30));
		assert.ok(fs.existsSync(path.join(dir, 'app.log.1')), '应轮转出 app.log.1');
	} finally {
		logger.close();
		cleanup();
	}
});

test('Logger：目录不可用时降级为不写盘，不抛错', () => {
	const saver = process.stderr.write;
	process.stderr.write = () => true; // 吞掉降级提示
	try {
		// 用一个必然创建失败的路径（父级是文件）
		const file = path.join(os.tmpdir(), `csc-logfile-${Date.now()}`);
		fs.writeFileSync(file, 'x');
		const logger = new Logger({ logDir: path.join(file, 'sub') });
		assert.doesNotThrow(() => logger.create('app').info('hi'));
		assert.equal(logger.fileBroken, true);
		logger.close();
		fs.rmSync(file, { force: true });
	} finally {
		process.stderr.write = saver;
	}
});

test('Logger：默认单例 create 可调用', () => {
	assert.equal(typeof create('scope').info, 'function');
});
