/**
 * 模块 2：通用工具（src/utils/*）
 *
 * encoding       Base64 / JSON
 * url-check      订阅地址格式与协议
 * proxy-validator 节点必需字段校验
 * subscription-meta 订阅元信息头
 * latency        连通性探测
 */

const test = require('node:test');
const assert = require('node:assert');
const dns = require('dns');
const net = require('net');

const { base64Decode, safeJsonParse } = require('../../src/utils/encoding');
const { parseSubscriptionUrl } = require('../../src/utils/url-check');
const {
	validateProxy,
	filterValidProxies,
	REQUIRED_FIELDS,
} = require('../../src/utils/proxy-validator');
const {
	readSubHeader,
	parseUserInfo,
	mergeUserInfo,
	formatUserInfo,
	sanitizeHomeUrl,
	parseUpdateInterval,
	parseFileName,
	buildContentDisposition,
} = require('../../src/utils/subscription-meta');
const { probe, probeHostOf, PROBEABLE_TYPES } = require('../../src/utils/latency');

// ===================== encoding =====================

test('编码：标准 Base64 与 URL-safe 变体都能解', () => {
	const raw = 'vmess://hello?x=1+2/3';
	const std = Buffer.from(raw).toString('base64');
	const urlSafe = std.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
	assert.equal(base64Decode(std), raw);
	assert.equal(base64Decode(urlSafe), raw);
});

test('编码：无 padding 时自动补齐', () => {
	// 'ab' → YWI=（4 的倍数），去掉 '=' 后为 YWI
	assert.equal(base64Decode('YWI'), 'ab');
});

test('编码：safeJsonParse 失败返回 null 而非抛错', () => {
	assert.deepEqual(safeJsonParse('{"a":1}'), { a: 1 });
	assert.equal(safeJsonParse('{bad'), null);
	assert.equal(safeJsonParse(''), null);
});

// ===================== url-check =====================

test('订阅地址：白名单只放行 http / https，内网地址不拦', () => {
	assert.equal(parseSubscriptionUrl('http://10.0.0.5:8080/sub').ok, true);
	assert.equal(parseSubscriptionUrl('https://a.com/s?token=x').ok, true);

	const file = parseSubscriptionUrl('file:///etc/passwd');
	assert.equal(file.ok, false);
	assert.match(file.reason, /仅支持 http \/ https/);
});

test('订阅地址：空值与畸形串返回可读原因', () => {
	assert.match(parseSubscriptionUrl('  ').reason, /为空/);
	assert.match(parseSubscriptionUrl('not a url').reason, /格式非法/);
	assert.match(parseSubscriptionUrl(null).reason, /为空/);
});

test('订阅地址：成功时返回规范化后的 URL', () => {
	const r = parseSubscriptionUrl('https://A.com:443/x');
	assert.equal(r.ok, true);
	assert.equal(r.url, 'https://a.com/x');
});

// ===================== proxy-validator =====================

test('节点校验：必需字段缺失被拦下', () => {
	assert.equal(validateProxy({ type: 'trojan', server: 'a.com', port: 443 }).ok, false);
	assert.match(
		validateProxy({ type: 'trojan', server: 'a.com', port: 443 }).reason,
		/缺少必需字段 password/,
	);
	assert.equal(
		validateProxy({ type: 'vmess', server: 'a.com', port: 443, uuid: 'u' }).ok,
		true,
	);
});

test('节点校验：端口必须是 1~65535 的整数', () => {
	for (const port of [0, -1, 70000, 1.5, NaN, '', 'abc', null]) {
		const r = validateProxy({ type: 'http', server: 'a.com', port });
		assert.equal(r.ok, false, `port=${port} 应被拒绝`);
		assert.match(r.reason, /端口非法/);
	}
	assert.equal(validateProxy({ type: 'http', server: 'a.com', port: '8080' }).ok, true);
});

test('节点校验：type 缺失、server 含空白或斜杠被拒绝', () => {
	assert.match(validateProxy({}).reason, /缺少 type/);
	assert.match(validateProxy({ type: 'http', server: 'a b', port: 80 }).reason, /server 非法/);
	assert.match(validateProxy({ type: 'http', server: 'a/b', port: 80 }).reason, /server 非法/);
	assert.match(validateProxy(null).reason, /节点为空/);
});

test('节点校验：0 与 false 不算缺失，但空串算', () => {
	// ss 要求 cipher + password
	assert.equal(
		validateProxy({ type: 'ss', server: 'a.com', port: 80, cipher: 'aes-128-gcm', password: '' })
			.ok,
		false,
		'password 空串应视为缺失',
	);
	assert.equal(
		validateProxy({ type: 'hysteria', server: 'a.com', port: 443, auth: '' }).ok,
		true,
		'hysteria 不要求 password',
	);
	// 空串字段不算缺失的情形：required 里没有它
	assert.equal(validateProxy({ type: 'http', server: 'a.com', port: 80, password: '' }).ok, true);
});

test('节点校验：filterValidProxies 回调每个被丢弃项', () => {
	const dropped = [];
	const kept = filterValidProxies(
		[
			{ type: 'http', server: 'a.com', port: 80 },
			{ type: 'http', server: 'b.com', port: 0 },
			null,
		],
		(p, reason) => dropped.push(reason),
	);
	assert.equal(kept.length, 1);
	assert.equal(dropped.length, 2);
	assert.ok(REQUIRED_FIELDS.vmess.includes('uuid'));
});

// ===================== subscription-meta =====================

function mockHeaders(obj) {
	const map = new Map(Object.entries(obj).map(([k, v]) => [k.toLowerCase(), v]));
	return {
		get: k => map.get(String(k).toLowerCase()) || null,
		[Symbol.iterator]: () => map[Symbol.iterator](),
	};
}

test('元信息：精确头优先，其次兼容 *-name 变体', () => {
	const h = mockHeaders({ 'subscription-userinfo': 'total=1' });
	assert.equal(readSubHeader(h, 'subscription-userinfo'), 'total=1');
	assert.equal(readSubHeader(h, 'profile-web-page-url'), '');

	const prefixed = mockHeaders({ 'x-amz-meta-subscription-userinfo': 'total=2' });
	assert.equal(readSubHeader(prefixed, 'subscription-userinfo'), 'total=2');
	assert.equal(readSubHeader(null, 'x'), '');
});

test('元信息：parseUserInfo 只取四个字段，空值跳过', () => {
	assert.deepEqual(
		parseUserInfo('upload=1; download=2; total=; expire=; junk=9'),
		{ upload: 1, download: 2 },
	);
	assert.equal(parseUserInfo(''), null);
	assert.equal(parseUserInfo('nonsense'), null);
});

test('元信息：expire 毫秒时间戳换算为秒；超上限丢弃', () => {
	assert.deepEqual(parseUserInfo('expire=1794066971000'), { expire: 1794066971 });
	// 超上限 / 非纯数字（科学计数 / 负数）都忽略，全无有效字段时返回 null
	assert.equal(parseUserInfo('expire=99999999999999999'), null);
	assert.equal(parseUserInfo('total=1e5'), null);
	assert.equal(parseUserInfo('upload=-1'), null);
});

test('元信息：mergeUserInfo 累加流量、取最早到期', () => {
	assert.deepEqual(
		mergeUserInfo([
			{ upload: 1, download: 2, total: 10, expire: 200 },
			{ upload: 3, download: 4, total: 20, expire: 100 },
		]),
		{ upload: 4, download: 6, total: 30, expire: 100 },
	);
	assert.equal(mergeUserInfo([]), null);
	assert.equal(mergeUserInfo([null, null]), null);
	assert.equal(mergeUserInfo([{ upload: 5 }]).upload, 5);
});

test('元信息：formatUserInfo 只输出数值字段且顺序固定', () => {
	assert.equal(
		formatUserInfo({ expire: 1, upload: 2, download: 3, total: 4 }),
		'upload=2; download=3; total=4; expire=1',
	);
	assert.equal(formatUserInfo(null), '');
	assert.equal(formatUserInfo({}), '');
});

test('元信息：sanitizeHomeUrl 只放行 http(s)', () => {
	assert.equal(sanitizeHomeUrl('https://a.com/x'), 'https://a.com/x');
	assert.equal(sanitizeHomeUrl('javascript:alert(1)'), '');
	assert.equal(sanitizeHomeUrl('not a url'), '');
	assert.equal(sanitizeHomeUrl(''), '');
});

test('元信息：parseUpdateInterval 夹在 1~720 且取整', () => {
	assert.equal(parseUpdateInterval('24'), '24');
	assert.equal(parseUpdateInterval('0.5'), '1');
	assert.equal(parseUpdateInterval('-3'), '');
	assert.equal(parseUpdateInterval('abc'), '');
	assert.equal(parseUpdateInterval('9999'), '720');
});

test('元信息：parseFileName 取 filename*，去掉危险字符', () => {
	assert.equal(parseFileName('attachment; filename="a.yaml"'), 'a.yaml');
	assert.equal(
		parseFileName("attachment; filename*=UTF-8''%E8%90%BD%E4%BA%91.yaml"),
		'落云.yaml',
	);
	assert.equal(parseFileName('attachment; filename="../../etc/passwd"'), '....etcpasswd');
	assert.equal(parseFileName('inline'), '');
	assert.equal(parseFileName(''), '');
});

test('元信息：buildContentDisposition ASCII 直接用，非 ASCII 走 RFC 5987', () => {
	assert.equal(
		buildContentDisposition('sub.yaml'),
		'attachment; filename="sub.yaml"',
	);

	const cn = buildContentDisposition('落云.yaml');
	assert.match(cn, /filename="subscription\.yaml"/);
	assert.match(cn, /filename\*=UTF-8''/);
	assert.ok(!cn.includes('落云'), '头部里不能出现原始中文');
});

// ===================== latency =====================

test('探测：probeHostOf 从不同类型里取出主机', () => {
	assert.equal(probeHostOf('DOMAIN', 'a.com'), 'a.com');
	assert.equal(probeHostOf('DOMAIN-SUFFIX', '*.a.com'), 'a.com');
	assert.equal(probeHostOf('IP-CIDR', '1.2.3.4/24'), '1.2.3.4');
	assert.equal(probeHostOf('IP-CIDR6', '::1/128'), '::1');
	assert.equal(probeHostOf('DOMAIN-KEYWORD', 'abc'), null);
	assert.equal(probeHostOf('GEOIP', 'cn'), null);
	assert.equal(probeHostOf('DOMAIN', '  '), null);
});

test('探测：不可测类型返回 supported=false，不发起网络请求', async () => {
	const r = await probe('DOMAIN-KEYWORD', 'abc');
	assert.equal(r.supported, false);
	assert.match(r.reason, /无法测试/);
	assert.ok(PROBEABLE_TYPES.has('DOMAIN'));
});

test('探测：DNS 失败时返回 ok=false 且带原因', async () => {
	const r = await probe('DOMAIN', 'no-such-host.invalid', { timeoutMs: 2000 });
	assert.equal(r.supported, true);
	assert.equal(r.ok, false);
	assert.match(r.error, /DNS/);
});

test('探测：IP 类型跳过 DNS，直接测端口（本地监听端口必通）', async () => {
	const net = require('net');
	const server = net.createServer();
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const port = server.address().port;
	try {
		const r = await probe('IP-CIDR', `127.0.0.1/${32}`, { port });
		assert.equal(r.ok, true, JSON.stringify(r));
		assert.equal(r.dnsMs, 0, 'IP 不需要 DNS');
		assert.equal(r.ip, '127.0.0.1');
	} finally {
		await new Promise(r => server.close(r));
	}
});
