/**
 * 统一日志模块
 *
 * 输出到 logs/ 下的文本文件，用于事后排查「订阅为什么少了节点 / 转换为什么报错」：
 *   logs/app.log   —— 全部级别，完整流程轨迹
 *   logs/error.log —— warn / error，只看问题
 *
 * 同时镜像到控制台，因此 `node index.js` 直接跑也能看到实时输出。
 *
 * 为什么不用现成的库（winston / pino）：
 *   本项目的日志需求有两条是通用库给不了的 ——
 *     1. 订阅地址必须在写入前脱敏（token 写在路径 / 查询串里）
 *     2. 网络错误要翻译成中文可操作提示（fetch failed → ENOTFOUND → 该查什么）
 *   引入库之后仍要写同样的钩子，却多了一棵依赖树。
 *   拆分后通用能力（轮转 / fd 复用）只占 ~200 行，纯函数在 format.js。
 *
 * 结构：
 *   logger/format.js  纯函数（格式化 / 脱敏 / 错误翻译 / 计时）
 *   logger/index.js   有状态写入器（目录、fd 复用、轮转、级别过滤）
 */

const fs = require('fs');
const path = require('path');
const fmt = require('./format');

const LOG_DIR = path.join(__dirname, '..', '..', 'logs');
const APP_LOG = path.join(LOG_DIR, 'app.log');

const { LEVELS } = fmt;

/**
 * 日志写入器。
 *
 * 封装写盘相关的可变状态：
 *   - #dirReady   日志目录是否已确认存在（避免每次写都 mkdir）
 *   - #fileBroken 写盘是否已失败降级（一旦失败就只走控制台，不再反复尝试/刷屏）
 *   - #written    各文件自上次轮转检查以来的累计写入字节数
 *   - #fds        各文件的常驻追加句柄（复用 fd 以避免每次 open/close）
 *
 * 状态放在实例上而非模块级变量：可注入自定义目录（测试用临时目录），
 * 也便于将来按子系统拆分多个日志文件。
 */
class Logger {
	/** @type {boolean} 日志目录是否已确认存在 */
	#dirReady = false;
	/** @type {boolean} 写盘是否已失败并降级为「仅控制台」 */
	#fileBroken = false;
	/** @type {Map<string, number>} 各文件自上次轮转检查以来的累计写入字节数 */
	#written = new Map();
	/** @type {Map<string, number>} 各文件的常驻追加句柄 */
	#fds = new Map();

	/**
	 * @param {Object} [options]
	 * @param {string} [options.logDir]       日志目录
	 * @param {string} [options.appLog]       全量日志文件路径
	 * @param {string} [options.errLog]       warn/error 日志文件路径
	 * @param {number} [options.fileLevel]    文件记录的最低级别（数值）
	 * @param {number} [options.consoleLevel] 控制台输出的最低级别（数值）
	 * @param {number} [options.maxBytes]     单文件体积上限
	 * @param {number} [options.maxFiles]     保留的历史文件份数
	 */
	constructor(options = {}) {
		this.logDir = options.logDir || LOG_DIR;
		this.appLog = options.appLog || path.join(this.logDir, 'app.log');
		this.errLog = options.errLog || path.join(this.logDir, 'error.log');
		this.fileLevel = options.fileLevel ?? fmt.FILE_LEVEL;
		this.consoleLevel = options.consoleLevel ?? fmt.CONSOLE_LEVEL;
		this.maxBytes = options.maxBytes ?? fmt.MAX_BYTES;
		this.maxFiles = Math.max(1, options.maxFiles ?? fmt.MAX_FILES);
	}

	/** 写盘是否已降级为「仅控制台」（供诊断 / 测试观察） */
	get fileBroken() {
		return this.#fileBroken;
	}

	#ensureDir() {
		if (this.#dirReady) return true;
		try {
			fs.mkdirSync(this.logDir, { recursive: true });
			this.#dirReady = true;
			return true;
		} catch (err) {
			this.#degrade(`无法创建日志目录 ${this.logDir}: ${err.message}`);
			return false;
		}
	}

	/** 标记写盘失败并降级（只提示一次，避免每次写都刷屏） */
	#degrade(reason) {
		if (this.#fileBroken) return;
		this.#fileBroken = true;
		process.stderr.write(`[logger] ${reason}（后续日志仅输出到控制台）\n`);
	}

	/**
	 * 打开（或复用）文件的追加句柄。
	 *
	 * 复用 fd 是关键的性能优化：appendFileSync 每次都 open + write + close，
	 * 而 writeSync 复用句柄只一次系统调用。一条 /sub 请求约 20 条日志，
	 * 用 appendFileSync 会累积成可观的同步阻塞（事件循环被卡住）。
	 */
	#fd(file) {
		const existing = this.#fds.get(file);
		if (existing !== undefined) return existing;
		const fd = fs.openSync(file, 'a');
		this.#fds.set(file, fd);
		return fd;
	}

	/** 关闭并遗忘某个文件的句柄（轮转后必须重开，否则继续写进已被改名的旧 inode） */
	#closeFd(file) {
		const fd = this.#fds.get(file);
		if (fd === undefined) return;
		try {
			fs.closeSync(fd);
		} catch {
			/* 忽略 */
		}
		this.#fds.delete(file);
	}

	/** 关闭全部句柄（进程退出时用） */
	close() {
		for (const file of [...this.#fds.keys()]) this.#closeFd(file);
	}

	/**
	 * 超过上限就轮转：file.1/.2/….N 依次后移，最旧的丢弃。
	 *
	 * 用累计写入量判断，只有到阈值时才 statSync 一次，避免每次写日志都 stat。
	 * 代价是单条日志可能把文件顶到略超上限，对日志文件来说可以接受。
	 */
	#rotate(file, incoming) {
		const tracked = this.#written.get(file) || 0;
		const next = tracked + incoming;
		if (next < this.maxBytes) {
			this.#written.set(file, next);
			return;
		}
		// 到阈值才回落到真实大小，避免长期运行后估算值与实际偏差过大
		let size;
		try {
			size = fs.statSync(file).size;
		} catch {
			this.#written.set(file, 0);
			return; // 文件还不存在
		}
		if (size < this.maxBytes) {
			this.#written.set(file, size);
			return;
		}
		// 轮转前必须先关句柄：Windows 不允许 rename 被打开的文件，
		// 且旧句柄指向的是改名后的 inode，继续写会写进 .1
		this.#closeFd(file);

		// 先删掉最旧的一份，再从后往前依次改名（从前往后会覆盖掉还没搬走的那份）
		try {
			fs.rmSync(`${file}.${this.maxFiles}`, { force: true });
		} catch {
			/* 忽略 */
		}
		for (let i = this.maxFiles - 1; i >= 1; i--) {
			try {
				fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
			} catch {
				/* 该份不存在，跳过 */
			}
		}
		try {
			fs.renameSync(file, `${file}.1`);
		} catch {
			/* 忽略 */
		}
		this.#written.set(file, 0);
	}

	#emit(file, line) {
		if (this.#fileBroken) return;
		if (!this.#ensureDir()) return;
		try {
			this.#rotate(file, Buffer.byteLength(line, 'utf-8'));
			fs.writeSync(this.#fd(file), line);
		} catch (err) {
			this.#closeFd(file);
			this.#degrade(`写入 ${file} 失败: ${err.message}`);
		}
	}

	/**
	 * 写一行日志。
	 * @param {'debug'|'info'|'warn'|'error'} level
	 * @param {string} scope
	 * @param {string} msg
	 * @param {Object} [data]
	 */
	write(level, scope, msg, data) {
		let line = `${fmt.timestamp()} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}`;

		if (data && typeof data === 'object') {
			const parts = [];
			for (const [k, v] of Object.entries(data)) {
				if (v === undefined) continue;
				parts.push(`${k}=${fmt.fmtValue(v)}`);
			}
			if (parts.length) line += ' ' + parts.join(' ');
		}
		line += '\n';

		if (LEVELS[level] >= this.fileLevel) this.#emit(this.appLog, line);
		if (LEVELS[level] >= LEVELS.warn) this.#emit(this.errLog, line);

		if (LEVELS[level] >= this.consoleLevel) {
			(level === 'error' ? process.stderr : process.stdout).write(line);
		}
	}

	/**
	 * 创建一个带 scope 的 logger。scope 会出现在每行日志的 [ ] 里，
	 * 便于 grep 单个请求（如 `[sub#3f9a1c]`）或单个模块（如 `[parser]`）。
	 *
	 * @param {string} scope
	 */
	create(scope) {
		const s = scope || 'app';
		return {
			debug: (msg, data) => this.write('debug', s, msg, data),
			info: (msg, data) => this.write('info', s, msg, data),
			warn: (msg, data) => this.write('warn', s, msg, data),
			error: (msg, data) => this.write('error', s, msg, data),
			/**
			 * 记录一个异常（含截断的调用栈与网络错误码）。catch 块统一用它，
			 * 避免各处手写 err.message / err.stack 时漏掉栈，也避免只写下一句
			 * 毫无信息量的 `fetch failed`。
			 */
			fail: (msg, err, data) => {
				const d = fmt.describeError(err);
				return this.write('error', s, msg, {
					err: d.reason,
					code: d.code,
					'net-code': d['net-code'],
					'net-hint': d['net-hint'],
					'net-cause': d['net-cause'],
					'net-detail': d['net-detail'],
					...(data || {}),
					stack: fmt.stackOf(err),
				});
			},
		};
	}
}

/** 默认单例：模块加载时即按环境变量配置好 */
const defaultLogger = new Logger();

// 进程退出时关闭常驻句柄。writeSync 是同步无缓冲的，日志本身不会丢，
// 这里只是把 fd 还回去 —— 避免被某些「泄漏的 fd 会被报错」的工具误判。
// 不用 beforeExit（事件循环清空才触发，PM2 强杀时不走），只挂 exit 兜底。
process.once('exit', () => defaultLogger.close());

module.exports = {
	// 展开 format.js 的全部纯函数，统一从 logger 入口暴露。
	...fmt,
	/** 默认单例的 create（保持既有调用方 `logger.create('scope')` 不变） */
	create: scope => defaultLogger.create(scope),
	APP_LOG,
	/** 供测试注入临时目录使用；生产代码请用上面的默认单例 */
	Logger,
	level: {
		file: fmt.FILE_LEVEL,
		console: fmt.CONSOLE_LEVEL,
		fileName: fmt.FILE_LEVEL_NAME,
		consoleName: fmt.CONSOLE_LEVEL_NAME,
	},
};
