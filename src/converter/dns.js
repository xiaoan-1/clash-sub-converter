/**
 * 源订阅 DNS 的清理
 *
 * 必须移除 fallback-filter.geosite：它要 GeoSite.dat，设备上没有时
 * OpenClash 的内核校验（mihomo -t）会失败，然后静默回退到下载原始订阅，
 * 表现为「填了转换地址却没转换」。该字段在 mihomo 里也已被 nameserver-policy 取代。
 * 其余 DNS 设置原样保留（与「直接用订阅链接导入」等价）。
 */

const logger = require('../logger');

const log = logger.create('converter');

/**
 * @param {Object} dns 源订阅自带的 dns 段
 * @returns {Object|null} 清理后的 dns；没有可用字段时返回 null
 */
function sanitizeClashDns(dns) {
	if (!dns || typeof dns !== 'object' || Array.isArray(dns)) return null;

	const out = { ...dns };
	const removed = [];

	const ff = out['fallback-filter'];
	if (ff && typeof ff === 'object' && !Array.isArray(ff)) {
		const next = { ...ff };
		for (const key of Object.keys(next)) {
			if (/^geosite/i.test(key)) {
				delete next[key];
				removed.push(`fallback-filter.${key}`);
			}
		}
		if (Object.keys(next).length) out['fallback-filter'] = next;
		else delete out['fallback-filter'];
	}

	for (const key of Object.keys(out)) {
		if (/^geosite/i.test(key)) {
			delete out[key];
			removed.push(key);
		}
	}

	if (removed.length) log.warn('源订阅 DNS 含依赖 GeoSite 的字段，已移除', { removed });

	return Object.keys(out).length ? out : null;
}

module.exports = { sanitizeClashDns };
