/**
 * 规则目标可达性探测
 *
 * 配置页里手工加一条规则时，想先确认「这个域名 / IP 到底通不通」。
 * 本服务没有节点、也没有代理出口，所以只能测本机这一条链路：
 *   DNS 解析耗时 + TCP 443 建连耗时
 * 它不代表走代理后的真实延迟，只能用来快速排除「域名写错了 / 域名已废弃」。
 *
 * 内网自用，与订阅地址的处理一致：不做 SSRF 防护，内网地址也允许探测。
 */

const dns = require('dns');
const net = require('net');

const DEFAULT_PORT = 443;
const DEFAULT_TIMEOUT_MS = 5000;

/** 能测试的规则类型（其余类型的目标不是具体主机，测了没有意义） */
const PROBEABLE_TYPES = new Set(['DOMAIN', 'DOMAIN-SUFFIX', 'IP-CIDR', 'IP-CIDR6']);

/**
 * 从规则里取出可探测的主机。
 *
 *   DOMAIN / DOMAIN-SUFFIX → 域名本身（去掉通配符 *）
 *   IP-CIDR / IP-CIDR6     → 网段里的地址部分
 *
 * DOMAIN-KEYWORD / DOMAIN-REGEX / GEOIP 之类不是具体主机，返回 null。
 *
 * @returns {string|null}
 */
function probeHostOf(type, value) {
	const v = String(value || '').trim();
	if (!v) return null;
	switch (String(type || '').toUpperCase()) {
		case 'DOMAIN':
		case 'DOMAIN-SUFFIX':
			return v.replace(/^\*\.?/, '');
		case 'IP-CIDR':
		case 'IP-CIDR6':
		case 'SRC-IP-CIDR':
			return v.split('/')[0];
		default:
			return null;
	}
}

/** 给一个异步操作加上超时（fn 返回 Promise） */
function withTimeout(fn, ms, message) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), ms);
		fn().then(
			v => {
				clearTimeout(timer);
				resolve(v);
			},
			e => {
				clearTimeout(timer);
				reject(e);
			},
		);
	});
}

/** 一次 TCP 建连（成功即 destroy，不留长连接） */
function connect(host, port, timeoutMs) {
	return new Promise((resolve, reject) => {
		const socket = net.connect({ host, port });
		socket.setTimeout(timeoutMs, () => socket.destroy(new Error('TCP 连接超时')));
		socket.once('connect', () => {
			socket.destroy();
			resolve();
		});
		socket.once('error', reject);
	});
}

/**
 * 探测一条规则目标。
 *
 * @param {string} type  规则类型
 * @param {string} value 规则的值
 * @param {{port?:number, timeoutMs?:number}} [options]
 * @returns {Promise<{
 *   supported:boolean,
 *   ok?:boolean,
 *   ms?:number,
 *   dnsMs?:number,
 *   tcpMs?:number,
 *   ip?:string,
 *   reason?:string,
 *   error?:string
 * }>}
 */
async function probe(type, value, options = {}) {
	const typeName = String(type || '').toUpperCase();
	const host = probeHostOf(typeName, value);
	if (!PROBEABLE_TYPES.has(typeName) || !host) {
		return { supported: false, reason: '该规则类型无法测试（不是具体域名或 IP）' };
	}

	const port = Number(options.port) > 0 ? Number(options.port) : DEFAULT_PORT;
	const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;

	// 1. DNS 解析（本身是 IP 时跳过）
	const dnsStart = Date.now();
	let ip = host;
	if (!net.isIP(host)) {
		try {
			const res = await withTimeout(
				() => dns.promises.lookup(host),
				timeoutMs,
				'DNS 解析超时',
			);
			ip = res.address;
		} catch (err) {
			return {
				supported: true,
				ok: false,
				dnsMs: Date.now() - dnsStart,
				error: 'DNS 解析失败：' + err.message,
			};
		}
	}
	const dnsMs = Date.now() - dnsStart;

	// 2. TCP 建连
	const tcpStart = Date.now();
	try {
		await withTimeout(
			() => connect(ip, port, timeoutMs),
			timeoutMs + 500,
			'TCP 连接超时',
		);
	} catch (err) {
		return {
			supported: true,
			ok: false,
			dnsMs,
			tcpMs: Date.now() - tcpStart,
			ip,
			error: `TCP ${port} 连接失败：${err.message}`,
		};
	}
	const tcpMs = Date.now() - tcpStart;

	return { supported: true, ok: true, dnsMs, tcpMs, ms: dnsMs + tcpMs, ip };
}

module.exports = { probe, probeHostOf, PROBEABLE_TYPES };
