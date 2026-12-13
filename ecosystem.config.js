const fs = require('fs');
const path = require('path');

// PM2 在应用启动前就会打开 out_file / error_file，目录不存在会直接 ENOENT 退出。
// 该目录被 gitignore，全新克隆的仓库里没有，因此在读取配置时创建。
const LOG_DIR = path.join(__dirname, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

module.exports = {
	apps: [
		{
			name: 'clash-sub-converter',
			script: 'index.js',
			instances: 1,
			exec_mode: 'fork',
			watch: false,
			// max_memory_restart 必须高于「订阅正文上限 × 解析峰值倍率（约 3~5 倍）」。
			// 默认 MAX_SUB_BYTES=32MB，解析一份大 YAML 峰值可达 150MB+，
			// 200M 会让进程在转换时被 PM2 反复重启（表现为随机 502）。
			max_memory_restart: '400M',
			env: {
				NODE_ENV: 'production',

				// 部署参数由 config/.env 提供（模板：根目录 .env.example）：
				//     HOST          监听地址
				//     PORT          监听端口
				//     BASE_PATH     子路径，如 /clash
				//     TRUST_PROXY   反向代理信任策略

				// 日志级别由 src/logger/ 读取：
				//   LOG_LEVEL         写入 logs/app.log 的最低级别（默认 debug，即全量）
				//   LOG_CONSOLE_LEVEL 输出到控制台的最低级别（默认 info）
				// 排查完想减少日志量，把 LOG_LEVEL 改成 info 即可。
				LOG_LEVEL: 'debug',
				LOG_CONSOLE_LEVEL: 'info',

				// ---- 资源上限（防单个请求拖垮服务）----
				// 单次请求最多接受的订阅份数（| 分隔）
				MAX_SUB_URLS: '10',
				// 一次请求拉取全部订阅的总耗时预算（毫秒）；超出后剩余订阅直接判失败
				SUB_TOTAL_TIMEOUT_MS: '60000',
				// 单份订阅正文体积上限（字节，默认 32 × 1024 × 1024）
				MAX_SUB_BYTES: String(32 * 1024 * 1024),
				// 同时进行的转换请求数，超出返回 503 + Retry-After
				MAX_CONCURRENT_CONVERTS: '4',
			},
			// 应用自带的日志写入 logs/app.log 与 logs/error.log（见 src/logger/）。
			// PM2 自己的输出文件用别的名字，避免两个写入方交错破坏日志行。
			out_file: path.join(LOG_DIR, 'pm2-out.log'),
			error_file: path.join(LOG_DIR, 'pm2-error.log'),
			log_date_format: 'YYYY-MM-DD HH:mm:ss',
			merge_logs: true,
			autorestart: true,
			max_restarts: 10,
			restart_delay: 3000,
		},
	],
};
