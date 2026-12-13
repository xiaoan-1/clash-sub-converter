/**
 * 模块 3：订阅解析（src/parser/*）
 *
 * utils          共用工具（URL / SS userinfo / IPv6）
 * 各协议解析器    字段映射与可选项
 * index          格式识别（YAML / URI 列表 / Base64）、合并去重、DNS 提取
 */

process.env.LOG_CONSOLE_LEVEL = 'error';

const test = require('node:test');
const assert = require('node:assert');

const {
	safeDecodeURIComponent,
	parseSsUserInfo,
	parseNodeUrl,
	normalizeHost,
} = require('../../src/parser/utils');
const { parseVmess } = require('../../src/parser/vmess');
const { parseShadowsocks, parseShadowsocksR } = require('../../src/parser/ss');
const { parseTrojan } = require('../../src/parser/trojan');
const { parseVless } = require('../../src/parser/vless');
const { parseHysteria, parseHysteria2 } = require('../../src/parser/hysteria');
const { parseAnyTLS } = require('../../src/parser/anytls');
const { parseTUIC } = require('../../src/parser/tuic');
const { parseSnell } = require('../../src/parser/snell');
const { parseSocks, parseHttp } = require('../../src/parser/socks-http');
const { parseWireGuard } = require('../../src/parser/wireguard');
const { parseShadowQUIC } = require('../../src/parser/shadowquic');
const {
	parseSubscription,
	parseSubscriptionList,
	extractClashDns,
	decodeSubscriptionContent,
} = require('../../src/parser/index');

const b64 = s => Buffer.from(s).toString('base64');

// ===================== utils =====================

test('解析工具：safeDecodeURIComponent 遇到裸 % 不抛错', () => {
	assert.equal(safeDecodeURIComponent('100%稳定'), '100%稳定');
	assert.equal(safeDecodeURIComponent('%E5%8F%B0%E6%B9%BE'), '台湾');
});

test('解析工具：normalizeHost 去掉 IPv6 方括号', () => {
	assert.equal(normalizeHost('[2001:db8::1]'), '2001:db8::1');
	assert.equal(normalizeHost('a.com'), 'a.com');
	assert.equal(normalizeHost(''), '');
});

test('解析工具：parseNodeUrl 解出名称、主机与 userinfo', () => {
	// trojan 的密码放在 userinfo（无冒号时 URL 归入 username）
	const r = parseNodeUrl('trojan://p%40ss@a.com:443#%E5%8F%B0%E6%B9%BE');
	assert.equal(r.server, 'a.com');
	assert.equal(r.username, 'p@ss');
	assert.equal(r.name, '台湾');
});

test('解析工具：parseNodeUrl 畸形 URL 或无主机返回 null，缺名称时回落 host:port', () => {
	assert.equal(parseNodeUrl('trojan://pw@:443'), null);
	assert.equal(parseNodeUrl('not a url'), null);
	assert.equal(parseNodeUrl('trojan://pw@a.com:443').name, 'a.com:443');
});

test('解析工具：parseSsUserInfo 支持明文与 base64，密码可含冒号', () => {
	assert.deepEqual(parseSsUserInfo('aes-256-gcm:pa:ss'), {
		method: 'aes-256-gcm',
		password: 'pa:ss',
	});
	assert.deepEqual(parseSsUserInfo(b64('chacha20-ietf-poly1305:pw')), {
		method: 'chacha20-ietf-poly1305',
		password: 'pw',
	});
	assert.equal(parseSsUserInfo('garbage'), null);
});

// ===================== vmess =====================

test('VMess：ws + tls + alpn 完整映射', () => {
	const json = {
		ps: '香港 01',
		add: 'a.com',
		port: '443',
		id: 'uuid-1',
		aid: '0',
		net: 'ws',
		path: '/ws',
		host: 'cdn.a.com',
		tls: 'tls',
		sni: 'sni.a.com',
		alpn: 'h2,http/1.1',
		allowInsecure: '1',
	};
	const p = parseVmess('vmess://' + b64(JSON.stringify(json)));
	assert.equal(p.type, 'vmess');
	assert.equal(p.name, '香港 01');
	assert.equal(p.server, 'a.com');
	assert.equal(p.port, 443);
	assert.equal(p.uuid, 'uuid-1');
	assert.equal(p.alterId, 0);
	assert.equal(p.network, 'ws');
	assert.deepEqual(p['ws-opts'], { path: '/ws', headers: { Host: 'cdn.a.com' } });
	assert.equal(p.tls, true);
	assert.equal(p.sni, 'sni.a.com');
	assert.deepEqual(p.alpn, ['h2', 'http/1.1']);
	assert.equal(p['skip-cert-verify'], true);
});

test('VMess：grpc / h2 传输层与缺字段返回 null', () => {
	const grpc = parseVmess(
		'vmess://' + b64(JSON.stringify({ add: 'a.com', port: 443, id: 'u', net: 'grpc', path: 'svc' })),
	);
	assert.deepEqual(grpc['grpc-opts'], { 'grpc-service-name': 'svc' });

	assert.equal(parseVmess('vmess://' + b64('{"add":"a.com"}')), null, '缺 port');
	assert.equal(parseVmess('vmess://' + b64('{"port":443}')), null, '缺 add');
	assert.equal(parseVmess('vmess://not-base64-json'), null);
});

// ===================== ss / ssr =====================

test('SS：SIP002 明文 userinfo', () => {
	const p = parseShadowsocks('ss://aes-256-gcm:pw@a.com:8388#%E9%A6%99%E6%B8%AF');
	assert.equal(p.name, '香港');
	assert.equal(p.cipher, 'aes-256-gcm');
	assert.equal(p.password, 'pw');
	assert.equal(p.port, 8388);
});

test('SS：整段 base64 的旧格式也能解', () => {
	const p = parseShadowsocks('ss://' + b64('aes-128-gcm:pw@b.com:443'));
	assert.equal(p.server, 'b.com');
	assert.equal(p.port, 443);
	assert.equal(p.name, 'b.com:443');
});

test('SS：密码含冒号不被截断', () => {
	const p = parseShadowsocks('ss://aes-256-gcm:pa:ss:word@c.com:443');
	assert.equal(p.password, 'pa:ss:word');
});

test('SS：无效链接返回 null', () => {
	assert.equal(parseShadowsocks('ss://' + b64('no-at-sign')), null);
	assert.equal(parseShadowsocks('ss://x@a.com:0'), null);
});

test('SSR：解析主段与 base64 参数', () => {
	const main = `a.com:443:origin:aes-256-cfb:plain:${b64('pw')}`;
	const query = 'remarks=' + b64('日本') + '&obfsparam=' + b64('obfs.a.com');
	const p = parseShadowsocksR('ssr://' + b64(main + '/?' + query));
	assert.equal(p.type, 'ssr');
	assert.equal(p.name, '日本');
	assert.equal(p.server, 'a.com');
	assert.equal(p.port, 443);
	assert.equal(p.password, 'pw');
	assert.equal(p.protocol, 'origin');
	assert.equal(p.obfs, 'plain');
	assert.equal(p['obfs-param'], 'obfs.a.com');
});

// ===================== trojan / vless =====================

test('Trojan：sni / ws 传输层 / skip-cert', () => {
	const p = parseTrojan(
		'trojan://pw@a.com:443?sni=s.a.com&allowInsecure=1&type=ws&path=/p&host=h.com#T',
	);
	assert.equal(p.type, 'trojan');
	assert.equal(p.password, 'pw');
	assert.equal(p.sni, 's.a.com');
	assert.equal(p['skip-cert-verify'], true);
	assert.deepEqual(p['ws-opts'], { path: '/p', headers: { Host: 'h.com' } });
});

test('Trojan：peer 作为 sni 的别名，grpc 服务名', () => {
	const p = parseTrojan('trojan://pw@a.com:443?peer=peer.a.com&type=grpc&serviceName=svc');
	assert.equal(p.sni, 'peer.a.com');
	assert.deepEqual(p['grpc-opts'], { 'grpc-service-name': 'svc' });
});

test('VLESS：servername 而非 sni，reality-opts 与 flow', () => {
	const p = parseVless(
		'vless://uuid@a.com:443?security=reality&pbk=PK&sid=ab&flow=xtls-rprx-vision&sni=s.a.com&fp=chrome&alpn=h2,http/1.1#V',
	);
	assert.equal(p.uuid, 'uuid');
	assert.equal(p.tls, true);
	assert.equal(p.servername, 's.a.com');
	assert.equal(p.flow, 'xtls-rprx-vision');
	assert.equal(p['client-fingerprint'], 'chrome');
	assert.deepEqual(p.alpn, ['h2', 'http/1.1']);
	assert.deepEqual(p['reality-opts'], { 'public-key': 'PK', 'short-id': 'ab' });
	assert.equal(p.alterId, undefined, 'VLESS 不应有 alterId');
});

// ===================== hysteria / anytls / tuic =====================

test('Hysteria2：password 与带宽默认值', () => {
	const p = parseHysteria2('hysteria2://pw@a.com:443?sni=s.a.com&insecure=1#H2');
	assert.equal(p.type, 'hysteria2');
	assert.equal(p.password, 'pw');
	assert.equal(p.up, '20 Mbps');
	assert.equal(p.down, '50 Mbps');
	assert.equal(p.sni, 's.a.com');
	assert.equal(p['skip-cert-verify'], true);
});

test('Hysteria1：auth-str / auth / userinfo 三种认证来源', () => {
	assert.equal(parseHysteria('hysteria://a.com:443?auth-str=pw')['auth-str'], 'pw');
	assert.equal(parseHysteria('hysteria://a.com:443?auth=QUJD').auth, 'QUJD');
	assert.equal(parseHysteria('hysteria://user@a.com:443')['auth-str'], 'user');
});

test('AnyTLS：password 来自 userinfo', () => {
	const p = parseAnyTLS('anytls://pw@a.com:443?peer=s.a.com#A');
	assert.equal(p.type, 'anytls');
	assert.equal(p.password, 'pw');
	assert.equal(p.sni, 's.a.com');
});

test('TUIC：V5 uuid+password，V4 单 token', () => {
	const v5 = parseTUIC('tuic://uuid-1:pw@a.com:443?congestion_control=bbr&udp_relay_mode=native');
	assert.equal(v5.uuid, 'uuid-1');
	assert.equal(v5.password, 'pw');
	assert.equal(v5['congestion-controller'], 'bbr');
	assert.equal(v5['udp-relay-mode'], 'native');

	const v4 = parseTUIC('tuic://only-token@a.com:443');
	assert.equal(v4.token, 'only-token');
	assert.equal(v4.uuid, undefined);
});

// ===================== snell / socks / http / wg / shadowquic =====================

test('Snell：psk + obfs 选项 + version', () => {
	const p = parseSnell('snell://psk@a.com:443?version=3&obfs=http&obfs-host=o.com#S');
	assert.equal(p.psk, 'psk');
	assert.equal(p.version, 3);
	assert.deepEqual(p['obfs-opts'], { mode: 'http', host: 'o.com' });
});

test('SOCKS5：用户名密码与 tls', () => {
	const p = parseSocks('socks5://u:p@a.com:1080?tls=1#S5');
	assert.equal(p.type, 'socks5');
	assert.equal(p.username, 'u');
	assert.equal(p.password, 'p');
	assert.equal(p.tls, true);
});

test('HTTP：https 前缀默认 TLS，缺端口时补默认端口', () => {
	const https = parseHttp('https://a.com#H');
	assert.equal(https.port, 443);
	assert.equal(https.tls, true);

	const http = parseHttp('http://a.com#H');
	assert.equal(http.port, 80);
	assert.equal(http.tls, undefined);
});

test('WireGuard：私钥、公钥、ip、mtu、dns、reserved', () => {
	const p = parseWireGuard(
		'wireguard://priv@a.com:51820?publicKey=pub&ip=10.0.0.2/32&mtu=1420&dns=1.1.1.1,8.8.8.8&reserved=1,2,3#W',
	);
	assert.equal(p['private-key'], 'priv');
	assert.equal(p['public-key'], 'pub');
	assert.equal(p.ip, '10.0.0.2/32');
	assert.equal(p.mtu, 1420);
	assert.deepEqual(p.dns, ['1.1.1.1', '8.8.8.8']);
	assert.deepEqual(p.reserved, [1, 2, 3]);
});

test('ShadowQUIC：用户名密码与 quic-versions', () => {
	const p = parseShadowQUIC('shadowquic://u:p@a.com:443?quic-versions=v1,v2&sni=s.a.com#SQ');
	assert.equal(p.username, 'u');
	assert.equal(p.password, 'p');
	assert.deepEqual(p['quic-versions'], ['v1', 'v2']);
	assert.equal(p.sni, 's.a.com');
});

// ===================== index：格式识别 =====================

const YAML_SUB = [
	'proxies:',
	'  - name: "🇭🇰 香港 01"',
	'    type: vmess',
	'    server: 1.2.3.4',
	'    port: 443',
	'    uuid: uuid-1',
	'  - name: "🇯🇵 日本 01"',
	'    type: trojan',
	'    server: 5.6.7.8',
	'    port: 443',
	'    password: pw',
	'dns:',
	'  enable: true',
	'  nameserver: [223.5.5.5]',
].join('\n');

const URI_SUB = [
	'trojan://pw@a.com:443#%E9%A6%99%E6%B8%AF',
	'vless://uuid@b.com:443?type=ws&path=%2Fws#%E6%97%A5%E6%9C%AC',
].join('\n');

test('解析入口：Clash YAML 优先，端口字符串转数字', () => {
	const list = parseSubscription(YAML_SUB);
	assert.equal(list.length, 2);
	assert.equal(list[0].name, '🇭🇰 香港 01');
	assert.equal(list[0].port, 443);
	assert.equal(list[1].type, 'trojan');
});

test('解析入口：URI 列表逐行解析', () => {
	const list = parseSubscription(URI_SUB);
	assert.equal(list.length, 2);
	assert.equal(list[0].name, '香港');
	assert.equal(list[1].name, '日本');
	assert.equal(list[1].network, 'ws');
});

test('解析入口：Base64 包装内容只在解码结果可解析时采用', () => {
	const encoded = b64(URI_SUB);
	assert.equal(decodeSubscriptionContent(encoded), URI_SUB);
	// 明文不是 base64（解码结果不可解析）时原样返回
	assert.equal(decodeSubscriptionContent(URI_SUB), URI_SUB);
});

test('解析入口：Base64 的 YAML 也能识别', () => {
	const list = parseSubscription(b64(YAML_SUB));
	assert.equal(list.length, 2);
});

test('解析入口：未知 scheme 与缺字段节点被丢弃', () => {
	const text = [
		'foo://bar@a.com:443#unknown',
		'trojan://pw@a.com:443#good',
		'trojan://pw@a.com#missing-port',
	].join('\n');
	const list = parseSubscription(text);
	assert.equal(list.length, 1);
	assert.equal(list[0].name, 'good');
});

test('解析入口：不支持类型的 YAML 节点被过滤', () => {
	const yamlText = [
		'proxies:',
		'  - name: good',
		'    type: trojan',
		'    server: a.com',
		'    port: 443',
		'    password: pw',
		'  - name: weird',
		'    type: quantum',
		'    server: b.com',
		'    port: 443',
	].join('\n');
	const list = parseSubscription(yamlText);
	assert.equal(list.length, 1);
	assert.equal(list[0].name, 'good');
});

test('解析入口：合并多份订阅时同名节点只保留先出现的', () => {
	const a = 'trojan://pw@a.com:443#同名';
	const b = 'trojan://pw@b.com:443#同名\ntrojan://pw@c.com:443#另一个';
	const { proxies, dropped } = parseSubscriptionList([a, b]);
	assert.equal(dropped, 1);
	assert.equal(proxies.length, 2);
	assert.equal(proxies[0].server, 'a.com');
	assert.equal(proxies[1].server, 'c.com');
});

test('解析入口：空订阅源被跳过', () => {
	const { proxies, dropped } = parseSubscriptionList(['', '   ', URI_SUB]);
	assert.equal(proxies.length, 2);
	assert.equal(dropped, 0);
});

test('解析入口：extractClashDns 只对含 dns 对象的 YAML 返回', () => {
	assert.deepEqual(extractClashDns(YAML_SUB).nameserver, ['223.5.5.5']);
	assert.equal(extractClashDns(URI_SUB), null);
	assert.equal(extractClashDns('dns: not-an-object'), null);
});
