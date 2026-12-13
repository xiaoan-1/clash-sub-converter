const express = require('express');
const { parseSubscriptionList, extractClashDns, decodeSubscriptionContent } = require('../parser');
const { convertToClash, convertToSurge } = require('../converter');
const {
	requestSubscription,
	applySubscriptionHeaders,
	MAX_URLS,
	newDeadline,
} = require('../http/fetch');
const { parseRuleOptions } = require('../rules/aliases');
const { readConfig } = require('../config/model');
const { resolveUserAgent, sanitizeUa } = require('../http/ua-presets');
const logger = require('../logger');

const router = express.Router();

/**
 * subconverter 兼容端点 - 专供 OpenClash 的「在线订阅转换」
 *
 * OpenClash 实际发出的请求形如：
 *   /sub?target=clash&url=<订阅地址>&insert=false&config=<模板地址>
 *       &exclude=<正则>&include=<正则>&ua=<UA>
 *
 * 本服务只认这几项：
 *   target   输出格式。clash / clashr → Clash YAML；surge* → Surge 文本
 *   url      订阅地址（可能是 URL 编码过的；多份用 | 分隔）
 *   include  只启用匹配到的规则分组（正则）
 *   exclude  禁用匹配到的规则分组（正则）
 *   ua       代拉订阅时使用的 User-Agent
 *
 * 其余参数一律忽略：
 *   config    订阅转换模板。本服务自带分组 / 规则体系，不套用模板 ——
 *             但 OpenClash 要求该字段非空才会发起转换（为空时它自己下载原始订阅）
 *   insert / interval / filename / strict / upload_path / sort / emoji / udp / scv
 *             都是 subconverter 的本地生成参数，与转换结果无关
 *
 * 注意：本服务**不保存订阅地址**。订阅由 OpenClash 每次请求时带上，
 * 服务端只负责「拉取 → 解析 → 重组分组规则」。
 */
router.get('/', async (req, res) => {
	// 每次请求一个编号，同一请求的多行日志都能用 [sub#xxxxxx] 串起来
	const log = logger.create(`sub#${logger.reqId()}`);
	const timer = logger.timer();

	res.on('finish', () => {
		log.info('请求结束', {
			status: res.statusCode,
			dur: timer.text(),
		});
	});

	try {
		const { target = 'clash', url, include, exclude, ua, config: templateUrl } = req.query;

		const client = req.ip || (req.socket && req.socket.remoteAddress) || '-';

		// OpenClash 走转换时必定带 config=<模板地址>；本服务不套用模板，忽略即可
		if (templateUrl !== undefined) {
			log.debug('已忽略订阅转换模板参数', { 'config-empty': !templateUrl });
		}

		// 生效配置：UA / 过滤 / 分组 / 规则都来自配置文件
		const userCfg = readConfig();

		// 订阅地址必须由调用方传入 —— 本服务不保存订阅地址
		if (!url) {
			const subBase = (req.baseUrl || '/sub').replace(/\/sub$/, '');
			const pageUrl = `${req.protocol}://${req.get('host') || 'localhost'}${subBase}/`;
			log.warn('缺少 url 参数', { client, pageUrl });
			return res.status(400).json({
				error: '缺少 url 参数',
				hint:
					'本服务只做转换、不保存订阅。请在 OpenClash 中勾选「在线订阅转换」' +
					`并按 ${pageUrl} 的说明填写，届时会自动追加 ?url=...。`,
				configUrl: pageUrl,
			});
		}
		const urlSource = 'query';
		const urls = url
			.split('|')
			.map(u => u.trim())
			.filter(Boolean);

		// 份数上限：串行拉取下每份最多 15s，不设上限时单个请求能占用几分钟
		if (urls.length > MAX_URLS) {
			log.warn('订阅份数超过上限', { urls: urls.length, limit: MAX_URLS });
			return res.status(400).json({
				error: `订阅份数超过上限（${MAX_URLS}）`,
				hint: `请把订阅合并到 ${MAX_URLS} 个以内，或调大环境变量 MAX_SUB_URLS。`,
			});
		}

		// 拉取订阅时使用的 UA：?ua= 显式指定 > 配置 > 透传调用方（浏览器则回退预设）
		const callerUA = req.get('user-agent') || '';
		const fetchCfg = userCfg.fetch || {};
		// 连同「这个 UA 是怎么定出来的」一起带下去：订阅源因 UA 不一致作废订阅时靠它定位
		// ?ua= 来自查询串（外部可控），同样要过一遍清洗，避免控制字符进日志 / 发给订阅源
		const queryUa = sanitizeUa(ua);
		const uaResolved = queryUa
			? { ua: queryUa, source: '?ua= 显式指定' }
			: resolveUserAgent(fetchCfg, callerUA);
		const fetchOpts = {
			userAgent: uaResolved.ua,
			uaSource: uaResolved.source,
			// 所有订阅共享这一份总预算，避免「10 份 × 15s」长时间占住请求
			deadline: newDeadline(),
		};

		log.info('请求进入', {
			target,
			urls: urls.length,
			'url-source': urlSource,
			client,
			'caller-ua': callerUA || '(空)',
			mode: ua ? 'query' : fetchCfg.userAgent || 'auto',
			'send-ua': fetchOpts.userAgent,
			'ua-source': uaResolved.source,
			include: include || '-',
			exclude: exclude || '-',
		});
		log.debug('订阅地址清单', { urls: urls.map(u => logger.safeUrl(u)) });

		// 获取所有订阅内容，同时收集订阅源下发的元信息（流量 / 到期 / 官网 / 文件名）
		let allContent = '';
		const metas = [];
		const failures = [];
		const fetchTimer = logger.timer();

		for (let i = 0; i < urls.length; i++) {
			const u = urls[i];
			try {
				// 订阅地址可能被调用方 encodeURIComponent 过，这里解回原文。
				// 但畸形编码（如 %E4%B8%AD 截断）会让 decodeURIComponent 抛 URIError，
				// 直接冒泡到外层 catch 会变成 500 —— 对用户输入问题应回退原串。
				let decodedUrl = u;
				if (!u.startsWith('http')) {
					try {
						decodedUrl = decodeURIComponent(u);
					} catch {
						decodedUrl = u;
					}
				}
				log.debug(`拉取订阅 ${i + 1}/${urls.length}`, { url: logger.safeUrl(decodedUrl) });
				const result = await requestSubscription(decodedUrl, fetchOpts);
				allContent += (allContent ? '\n' : '') + result.text;
				metas.push(result);
			} catch (err) {
				// 日志/响应里隐去订阅地址中的凭据，避免泄漏 token
				const safe = logger.safeUrl(u);
				// 这里只做一条带编号的短行（requestSubscription 已打过完整诊断），
				// 但保留 status / net-code，方便没开 DEBUG 时也能直接定位
				const item = {
					url: safe,
					reason: err.failReason || err.message,
					stage: err.stage,
					status: err.status,
					code: err.status ? undefined : err.netCode,
					// 订阅源在 token 失效 / 订阅过期时会把原因写在正文里
					// （「token 已失效」「请求过于频繁」）。该正文已在 requestSubscription
					// 里脱敏 + 截断，这里带出去，用户不用翻日志就知道为什么失败。
					body: err.responseBody || undefined,
				};
				failures.push(item);
				log.warn(`拉取订阅 ${i + 1}/${urls.length} 失败`, {
					url: safe,
					host: logger.hostOf(u),
					'fail-stage': err.stage,
					status: err.status,
					'net-code': err.netCode,
					reason: item.reason,
					'response-body': item.body,
					hint: err.hint,
				});
			}
		}

		log.info('订阅拉取阶段结束', {
			total: urls.length,
			ok: metas.length,
			failed: failures.length,
			bytes: logger.formatBytes(Buffer.byteLength(allContent, 'utf-8')),
			dur: fetchTimer.text(),
		});

		if (!allContent) {
			// 常见原因：订阅源安全规则拦截（403/451）、订阅地址已失效、拉取 UA 与客户端不一致
			const hasHttpError = failures.some(f => /HTTP 4\d\d/.test(f.reason));
			const hint = hasHttpError
				? '订阅源返回了错误状态码：订阅地址可能已失效，或拉取所用 UA 被其安全规则拦截。请先在「配置界面 → 订阅拉取设置」中选择与你客户端一致的 UA。'
				: '无法连接到订阅源，请检查网络或订阅地址。';
			log.warn('全部订阅拉取失败，终止转换', {
				total: urls.length,
				'by-stage': logger.countBy(failures, f => f.stage || '其他'),
				'by-reason': logger.countBy(failures, f => f.reason),
				'by-net-code': logger.countBy(
					failures.filter(f => f.code),
					f => f.code,
				),
				'ua-used': fetchOpts.userAgent,
				'ua-source': uaResolved.source,
				failures: failures.map(
					f => `${f.url} → ${f.reason}${f.code ? `（${f.code}）` : ''}`,
				),
				hint,
			});
			return res
				.status(400)
				.json({ error: 'Failed to fetch any subscription', hint, failures });
		}

		// 多订阅必须分别解析再合并：把多份 YAML 直接拼接会产生重复根键，
		// yaml.load 会直接失败（表现为「No valid proxies found」）。
		// 解码只做一次：判格式、解析、DNS 提取共用同一个结果。
		const sourceTexts = metas.map(m => m.text);
		const decodedSources = sourceTexts.map(decodeSubscriptionContent);
		const { proxies, dropped } = parseSubscriptionList(sourceTexts, decodedSources);
		if (dropped) log.info('合并多订阅时丢弃同名节点', { dropped });

		if (proxies.length === 0) {
			log.warn('解析后没有任何有效节点，终止转换', { sources: metas.length });
			return res.status(400).json({ error: 'No valid proxies found' });
		}

		log.info('解析结果', {
			proxies: proxies.length,
			types: logger.countBy(proxies, p => p.type),
		});

		// 把订阅源下发的流量 / 到期 / 官网信息原样转发给客户端，
		// 供 Clash 面板展示订阅详情。文件名按输出格式补扩展名，
		// 避免订阅源下发无扩展名的名字时浏览器无法识别。
		const outExt = target.startsWith('surge') ? '.conf' : '.yaml';
		applySubscriptionHeaders(res, metas, { extension: outExt });
		const forwarded = [
			'subscription-userinfo',
			'profile-web-page-url',
			'profile-update-interval',
			'Content-Disposition',
		]
			.filter(h => res.getHeader(h))
			.map(h => `${h}=${res.getHeader(h)}`);
		if (forwarded.length) {
			log.info('已转发订阅信息给客户端', { headers: forwarded });
		} else {
			log.warn('订阅源未下发流量 / 到期信息（该服务端不支持），客户端订阅详情将为空白');
		}

		// 只有请求带了 include/exclude 才覆盖配置里的分组开关；
		// parseRuleOptions(undefined, undefined) 会返回「全部启用」，直接传会覆盖用户配置
		const hasRuleFilter = Boolean(include || exclude);
		const ruleOptions = hasRuleFilter ? parseRuleOptions(include, exclude) : undefined;
		log.debug('规则组开关', {
			'from-query': hasRuleFilter,
			enabled: ruleOptions
				? Object.keys(ruleOptions).filter(k => ruleOptions[k])
				: '(按配置)',
		});

		const convertTimer = logger.timer();
		let output;
		let outType;
		// 分组数取自转换器的 summary（需排除末尾 2 个系统条目）
		let groupCount;

		if (target.startsWith('surge')) {
			output = convertToSurge(proxies, { ruleOptions });
			outType = 'text/plain';
		} else {
			// 源订阅自带 Clash DNS 则透传，保证与直接导入等价
			const srcDns = sourceTexts
				.map((t, i) => extractClashDns(t, decodedSources[i]))
				.find(Boolean);
			const convertOptions = { ruleOptions };
			if (srcDns) convertOptions.dns = srcDns;
			log.debug('源订阅 DNS 透传', { dns: srcDns ? '有' : '无' });
			const result = convertToClash(proxies, convertOptions);
			output = result.yaml;
			// 分组数不含末尾两个系统条目（本地路由 / GEOIP）
			groupCount = result.groups.filter(g => g.type !== 'system').length;
			outType = 'text/yaml';
		}

		if (hasRuleFilter) {
			log.info('按 include/exclude 生成的分组', { target, groups: groupCount });
		}

		log.info('转换完成，准备响应', {
			target,
			out: logger.formatBytes(Buffer.byteLength(output, 'utf-8')),
			convertDur: convertTimer.text(),
			totalDur: timer.text(),
		});

		res.type(outType).send(output);
	} catch (err) {
		// 输入 / 配置问题 → 400，其余才是服务端故障：
		//   ALL_PROXIES_FILTERED 全部节点被过滤
		//   stage=guard          订阅地址非法（格式错误 / 非 http(s) 协议）
		//   stage=size           订阅正文超过上限
		const userError =
			err.code === 'ALL_PROXIES_FILTERED' || err.stage === 'guard' || err.stage === 'size';
		if (userError) {
			log.warn('请求被拒绝（属输入 / 配置问题）', {
				err: err.message,
				hint: err.hint,
				stage: err.stage,
				code: err.code,
			});
			// 上边的 applySubscriptionHeaders 可能已设置下载头，
			// 这里必须撤掉，否则浏览器会把错误 JSON 当成文件下载。
			res.removeHeader('Content-Disposition');
			return res.status(400).json({
				error: err.message,
				hint: err.hint,
				...(err.code === 'ALL_PROXIES_FILTERED' ? { totalNodes: err.totalNodes } : {}),
			});
		}
		log.fail('转换过程中发生未预期的错误', err);
		res.status(500).json({ error: 'Convert failed: ' + err.message });
	}
});

module.exports = router;
