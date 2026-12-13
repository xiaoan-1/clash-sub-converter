/**
 * 订阅地址解析
 *
 * 本服务仅限内网自用，不做 SSRF 防护 —— 内网里本来就能直接访问内网服务，
 * 在转换器上再拦一遍既拦不住谁，又会把「订阅放在 NAS / 同机另一端口」
 * 这种合法用法一起挡掉。
 *
 * 这里只做两件必要的事：
 *   1. 格式校验：非法 URL 直接给出可读原因，而不是等 fetch 抛一句模糊的 TypeError
 *   2. 协议白名单：只接受 http / https，避免 file:// 之类被当成订阅源
 */

/**
 * @param {string} raw 原始地址（可能来自查询串，尚未 decode）
 * @returns {{ok:true, url:string} | {ok:false, reason:string}}
 */
function parseSubscriptionUrl(raw) {
	const s = String(raw == null ? '' : raw).trim();
	if (!s) return { ok: false, reason: '订阅地址为空' };

	let url;
	try {
		url = new URL(s);
	} catch {
		return { ok: false, reason: '订阅地址格式非法' };
	}

	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		return { ok: false, reason: `仅支持 http / https 订阅地址（收到 ${url.protocol}）` };
	}

	return { ok: true, url: url.toString() };
}

module.exports = { parseSubscriptionUrl };
