/**
 * 根据代理节点名称自动生成分组
 *
 * 分组定义从 resources/rules/*.json 读取（通过 RuleManager），
 * 地区识别交给 regions.js（关键词表在 resources/regions.json），
 * 生成后的引用安全检查交给 refs.js（悬空引用 / 循环引用）。
 *
 * 本模块只负责「分类与组装」：传入的 proxies 应已由调用方完成
 * 关键词与国内/国际过滤，此处不再重复过滤 —— 两处各过滤一遍必然分叉。
 */

const { ruleManager, ALWAYS_ON_RULE_ID } = require('../rules');
const { CN_LABEL, getRegion, isDomestic } = require('./regions');
const { sanitizeGroupRefs } = require('./refs');
const logger = require('../logger');

const log = logger.create('groups');

/** 分组共用的固定候选出口（Clash 以 proxies 首项为默认出口，故默认出口排头） */
const FIXED_OPTIONS = ['🚀 节点选择', '♻️ 自动选择', 'DIRECT'];
/** url-test 分组的测速地址 */
const TEST_URL = 'http://www.gstatic.com/generate_204';
/** 名称里没有可识别地区关键词的节点归入此组，否则它们不会被任何分组引用 */
const OTHER_LABEL = '🌐 其他地区';

/**
 * 内置分组名（节点不能与之同名）。
 *
 * 这些名字被规则 target 与其他分组引用，属于**结构的一部分**，
 * 因此不接受配置改名 —— 改了会让规则指向不存在的分组，
 * 内核直接拒绝加载整份配置。
 */
const BUILTIN_GROUP_NAMES = ['🚀 节点选择', '♻️ 自动选择', CN_LABEL, '🐟 漏网之鱼'];

/**
 * 生成代理分组配置
 *
 * 分组采用两级结构：上层 select 分组（节点选择 / 规则分组 / 漏网之鱼）的候选是
 * **地区分组**而非上百个具体节点，用户在客户端先选地区、再在地区组里选节点。
 * 地区分组未生成时（生成器关闭或无任何可识别地区）回退为直接列具体节点，
 * 否则会出现「候选为空」或「国际节点无处可选」。
 *
 * @param {Array} proxies - 已过滤的代理节点数组
 * @param {Object} options
 * @param {Array} options.userGroups - 用户分组配置（来自 config/default.json）
 * @returns {Array} 分组数组，另带 `regionNames` 属性（本次生成的地区分组名）
 */
function generateProxyGroups(proxies, options = {}) {
	const { userGroups = [] } = options;

	const activeProxies = proxies.map(p => p.name);

	// 分类节点：国内 / 国际
	const domesticProxies = new Set();
	for (const proxy of proxies) {
		if (isDomestic(proxy.name)) domesticProxies.add(proxy.name);
	}

	log.debug('节点分类', {
		total: activeProxies.length,
		domestic: domesticProxies.size,
		international: activeProxies.length - domesticProxies.size,
	});

	// 用户配置查找表
	const builtinMap = new Map(); // builtin -> config
	const ruleMap = new Map(); // ruleId -> config
	for (const ug of userGroups) {
		if (ug.builtin) builtinMap.set(ug.builtin, ug);
		else if (ug.ruleId) ruleMap.set(ug.ruleId, ug);
	}

	// ===== 地区归类（地区分组与上层分组的候选项共用）=====
	// 上层 select 分组（节点选择 / 规则分组 / 漏网之鱼）的候选默认是**地区分组**
	// 而非上百个具体节点：这是 Clash 的两级结构 —— 上层选地区，地区组内再选节点。
	const regionMap = new Map(); // 地区标签 -> 节点名列表
	const unclassified = []; // 名称里没有可识别地区关键词的节点
	for (const name of activeProxies) {
		const region = getRegion(name);
		if (!region) {
			unclassified.push(name);
			continue;
		}
		// 国内节点由「🇨🇳 中国大陆」统一承载，不再单独建组
		if (region === CN_LABEL) continue;
		if (!regionMap.has(region)) regionMap.set(region, []);
		regionMap.get(region).push(name);
	}

	const regionsCfg = builtinMap.get('regions');
	const regionsEnabled = !regionsCfg || regionsCfg.enabled !== false;
	const regionType = regionsCfg?.type || 'url-test';

	const domesticCfg = builtinMap.get('domestic');
	const domesticEnabled =
		domesticProxies.size > 0 && (!domesticCfg || domesticCfg.enabled !== false);

	// 无法识别地区的节点若不属于任何组，就彻底无法被选中（没有分组引用它们）
	if (regionsEnabled && unclassified.length) {
		regionMap.set(OTHER_LABEL, unclassified);
	}

	// 地区分组清单：中国大陆排前，其余按出现顺序。供前端「默认出口」下拉使用
	const regionNames = [];
	if (domesticEnabled) regionNames.push(CN_LABEL);
	if (regionsEnabled) regionNames.push(...regionMap.keys());

	// 只有「地区分组确实生成了」才用地区分组当候选：生成器关闭时 regionNames
	// 可能只剩「中国大陆」，用它当候选会让国际节点无处可选。
	const useRegionCandidates = regionsEnabled && regionMap.size > 0;
	const candidates = useRegionCandidates ? regionNames : activeProxies;

	// 暴露给上层的「地区分组」清单：**不含 🇨🇳 中国大陆**。
	// 中国大陆是独立的内置分组（由 domestic 开关控制），不是地区生成器的产物；
	// 混在一起会让前端把它显示成地区组，用户也会以为关掉地区分组它就会消失。
	const generatedRegionNames = regionsEnabled ? [...regionMap.keys()] : [];

	const groups = [];

	// 1. 🚀 节点选择（必须，不可禁用）
	groups.push({
		name: '🚀 节点选择',
		type: 'select',
		proxies: ['♻️ 自动选择', 'DIRECT', ...candidates],
	});

	// 2. ♻️ 自动选择（必须，不可禁用）
	//    只对非国内节点测速：国内节点走直连更合适，参与测速会让自动选择偏向国内。
	//    该分组被「🚀 节点选择」和所有规则分组引用，因此无论如何都要创建 ——
	//    一旦缺失，mihomo 会因 proxy not found 拒绝加载整份配置。
	const autoProxies = activeProxies.filter(n => !domesticProxies.has(n));
	// 无非国内节点（如订阅里全是国内节点）时退化为全部活跃节点；再没有就只能直连
	const autoTargets = autoProxies.length
		? autoProxies
		: activeProxies.length
			? activeProxies
			: ['DIRECT'];
	groups.push({
		name: '♻️ 自动选择',
		type: 'url-test',
		url: TEST_URL,
		interval: 300,
		tolerance: 50,
		proxies: autoTargets,
	});

	// 3. 🇨🇳 中国大陆（可选，仅在有国内节点时出现）
	//
	//    ⚠️ 这是「叶子组」：它被 🚀 节点选择 引用（在 candidates 里），
	//    因此**绝不能**反过来引用 节点选择 / 自动选择，否则形成
	//    `节点选择 → 中国大陆 → 节点选择` 的环，mihomo 会直接拒绝加载整份配置
	//    （报 `loop is detected in ProxyGroup`）。
	//    这也是为什么它不能用 FIXED_OPTIONS —— 那三个选项里有两个是分组。
	//    叶子组只列具体节点，与地区组（🇭🇰 香港 等）的结构保持一致。
	if (domesticEnabled) {
		// defaultProxy 可配置（默认 DIRECT）：排头即 Clash 的默认出口
		const domesticDefault = domesticCfg?.defaultProxy || 'DIRECT';
		const domesticList = ['DIRECT', ...domesticProxies].filter(
			(n, i, arr) => arr.indexOf(n) === i,
		);
		// 把配置指定的出口提到排头，其余保持原顺序
		const ordered = [domesticDefault, ...domesticList.filter(n => n !== domesticDefault)];
		groups.push({
			name: CN_LABEL,
			type: domesticCfg?.type || 'select',
			// DIRECT 本身就在列表里；defaultProxy 指向具体节点时同样保证存在
			proxies: ordered,
		});
	}

	// 4. 地区分组（可选，默认开）：按地区标签归类，只对出现过的地区建组。
	//    界面上的「🌏 地区分组」是生成器而非分组本身，其 type 决定生成出来的
	//    每个地区组是手动选择还是自动测速；地区组只装本地区节点，故没有默认出口。
	//    先收集、最后追加：客户端按数组顺序展示分组，地区组数量多且很少改动，
	//    排在常用分组（节点选择 / 规则组 / 漏网之鱼）之后更便于查找。
	const regionGroups = [];
	if (regionsEnabled) {
		for (const [label, names] of regionMap) {
			const group = { name: label, type: regionType, proxies: names };
			// 测速参数只对 url-test 有意义，select 组带上会被内核忽略但也算脏数据
			if (regionType === 'url-test') {
				group.url = TEST_URL;
				group.interval = 300;
				group.tolerance = 50;
			}
			regionGroups.push(group);
		}
		if (regionMap.size) {
			log.debug('地区分组生成', {
				regions: regionMap.size,
				type: regionType,
				list: [...regionMap.keys()],
			});
		}
	}

	// 5. 规则分组（可选，默认开）
	//    每个规则分组 = defaultProxy 排头 + 其余两个固定选项(节点选择/自动选择/DIRECT 三选二) + 所有活跃节点
	//    只有出现在配置清单里的规则分组才会生成 —— 配置页「删除」的分组不会留下孤儿规则。
	for (const rc of ruleManager.getAll()) {
		if (rc.id === ALWAYS_ON_RULE_ID) continue;

		const ruleCfg = ruleMap.get(rc.id);
		if (!ruleCfg) {
			log.debug('规则分组不在配置清单里，跳过', { id: rc.id, name: rc.name });
			continue;
		}
		if (ruleCfg.enabled === false) {
			log.debug('规则分组被用户关闭，跳过', { id: rc.id, name: rc.name });
			continue;
		}

		const defProxy = ruleCfg?.defaultProxy || '♻️ 自动选择';
		const otherOptions = FIXED_OPTIONS.filter(o => o !== defProxy);

		groups.push({
			name: ruleCfg?.name || rc.name,
			type: ruleCfg?.type || rc.type || 'select',
			proxies: [defProxy, ...otherOptions, ...candidates],
			defaultProxy: defProxy,
		});
	}

	// 5b. 自定义分组（用户自建，不在 resources/rules 里）
	//     与规则分组结构一致：默认出口排头 + 其余固定选项 + 全部候选节点。
	for (const g of userGroups) {
		if (!g || !g.custom || !g.name) continue;
		if (g.enabled === false) {
			log.debug('自定义分组被用户关闭，跳过', { name: g.name });
			continue;
		}

		const defProxy = g.defaultProxy || '♻️ 自动选择';
		const otherOptions = FIXED_OPTIONS.filter(o => o !== defProxy);

		groups.push({
			name: g.name,
			type: g.type || 'select',
			proxies: [defProxy, ...otherOptions, ...candidates],
			defaultProxy: defProxy,
		});
	}

	// 6. 🐟 漏网之鱼（必须，不可禁用）
	//    默认出口可配置（default.json 的 builtin:fallback.defaultProxy，默认「🚀 节点选择」），
	//    但其余候选项固定，且不应重复出现。
	const fallbackCfg = builtinMap.get('fallback');
	const fallbackDefault = fallbackCfg?.defaultProxy || '🚀 节点选择';
	const fallbackOptions = ['🚀 节点选择', '♻️ 自动选择', 'DIRECT'];
	groups.push({
		name: '🐟 漏网之鱼',
		type: 'select',
		proxies: [
			fallbackDefault,
			...fallbackOptions.filter(o => o !== fallbackDefault),
			...candidates.filter(c => c !== fallbackDefault && !fallbackOptions.includes(c)),
		],
		defaultProxy: fallbackDefault,
	});

	// 7. 地区分组统一追加在最后（见第 4 步说明）
	groups.push(...regionGroups);

	log.info('分组生成完成', {
		groups: groups.length,
		list: groups.map(g => `${g.name}(${g.type},${g.proxies.length})`),
	});

	const result = sanitizeGroupRefs(groups, activeProxies);
	// 挂在数组上供 converter 生成 summary。数组自带属性不会被 yaml.dump 序列化，不影响输出。
	//   regionNames          上层分组的候选（含 🇨🇳 中国大陆，前端「默认出口」下拉要用）
	//   generatedRegionNames 生成器产出的地区组（不含中国大陆，用于结果页展示）
	result.regionNames = regionNames;
	result.generatedRegionNames = generatedRegionNames;
	return result;
}

module.exports = {
	generateProxyGroups,
	isDomestic,
	getRegion,
	BUILTIN_GROUP_NAMES,
};
