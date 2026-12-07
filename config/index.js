/**
 * 聚核 CoreFeed v2.0 — 全局动态配置管理模块 (config/index.js)
 *
 * 合并优先级：
 *   1. `data/settings.json` 动态持久化配置（通过 Web UI 设置弹窗或 `POST /api/config` 修改）
 *   2. 环境变量 (`.env` / `process.env`)
 *   3. 方案 2B 默认参数（GitHub `ag-snapshot/latest.json` 60m 自动同步、每日 08:00/12:30/19:30 定时同步）
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const SETTINGS_FILE_PATH = path.join(__dirname, '..', 'data', 'settings.json');

/**
 * 加载持久化设置 (data/settings.json)
 */
function loadSavedSettings() {
    try {
        if (fs.existsSync(SETTINGS_FILE_PATH)) {
            return JSON.parse(fs.readFileSync(SETTINGS_FILE_PATH, 'utf8'));
        }
    } catch (e) {
        console.error('加载 settings.json 失败:', e.message);
    }
    return {};
}

let savedSettings = loadSavedSettings();

/**
 * 配置读取辅助函数
 */
function getConfig(key, defaultValue = null, required = false) {
    if (savedSettings[key] !== undefined && savedSettings[key] !== null && savedSettings[key] !== '') {
        return savedSettings[key];
    }

    const value = process.env[key] !== undefined && process.env[key] !== '' ? process.env[key] : defaultValue;

    if (required && !value) {
        throw new Error(`必需的环境变量 ${key} 未设置`);
    }

    return value;
}

function getNumberConfig(key, defaultValue = null, required = false) {
    const value = getConfig(key, defaultValue, required);
    const numValue = parseInt(value, 10);

    if (isNaN(numValue)) {
        if (required) {
            throw new Error(`环境变量 ${key} 必须是有效的数字`);
        }
        return defaultValue;
    }

    return numValue;
}

function getBooleanConfig(key, defaultValue = false) {
    const value = getConfig(key, defaultValue.toString());
    if (typeof value === 'boolean') return value;
    const str = String(value).toLowerCase().trim();
    return str === 'true' || str === '1' || str === 'yes';
}

function parseUpdateTimes(updateTimesStr) {
    if (!updateTimesStr) return [];
    const rawList = Array.isArray(updateTimesStr)
        ? updateTimesStr
        : (typeof updateTimesStr === 'string' ? updateTimesStr.split(',') : []);

    const timeRegex = /^([01]?[0-9]|2[0-3]):([0-5][0-9])$/;
    const times = [];
    const seen = new Set();

    for (const item of rawList) {
        const trimmed = String(item || '').trim();
        const match = trimmed.match(timeRegex);
        if (match) {
            const normalized = `${String(parseInt(match[1], 10)).padStart(2, '0')}:${match[2]}`;
            if (!seen.has(normalized)) {
                seen.add(normalized);
                times.push(normalized);
            }
        }
    }

    return times.sort();
}

function parseSources(sourcesStr) {
    if (!sourcesStr) return [];
    if (Array.isArray(sourcesStr)) return sourcesStr;
    if (typeof sourcesStr !== 'string' || sourcesStr.trim() === '') {
        return [];
    }
    return sourcesStr.split(',').map(source => source.trim()).filter(Boolean);
}

/**
 * 构建完整配置对象
 */
function buildConfig() {
    savedSettings = loadSavedSettings();

    const env = getConfig('NODE_ENV', 'development');
    const corefeedRepo = String(getConfig('COREFEED_REPO', 'alanhsun/CoreFeed')).trim().replace(/^\/+|\/+$/g, '') || 'alanhsun/CoreFeed';
    const githubBranch = String(getConfig('AG_GITHUB_BRANCH', 'ag-snapshot')).trim() || 'ag-snapshot';
    const githubRemote = String(getConfig('AG_GITHUB_REMOTE', 'origin')).trim() || 'origin';
    const defaultSnapshotUrl = `https://raw.githubusercontent.com/${corefeedRepo}/${encodeURIComponent(githubBranch)}/manifest.json`;
    const defaultPushToGithub = getBooleanConfig('GITHUB_PUSH_ENABLED', getBooleanConfig('AG_GITHUB_SYNC', true));
    const defaultClientId = getConfig('CLIENT_ID', getConfig('AG_CLIENT_ID', os.hostname() || 'antigravity-client'));

    const githubSync = {
        repo: corefeedRepo,
        enabled: getBooleanConfig('GITHUB_SYNC_ENABLED', true),
        pushEnabled: defaultPushToGithub,
        pushToGithub: defaultPushToGithub,
        snapshotUrl: getConfig('GITHUB_SNAPSHOT_URL', defaultSnapshotUrl),
        intervalMinutes: getNumberConfig('GITHUB_SYNC_INTERVAL_MINUTES', 60),
        cooldownMinutes: getNumberConfig('GITHUB_COOLDOWN_MINUTES', 30),
        clientId: defaultClientId,
        branch: githubBranch,
        remote: githubRemote,
        syncOnStartup: getBooleanConfig('GITHUB_SYNC_ON_STARTUP', true)
    };

    const baseConfig = {
        repo: corefeedRepo,
        server: {
            port: getNumberConfig('PORT', 3120),
            host: getConfig('HOST', '0.0.0.0'),
            env
        },

        // Agent 原始采集与快照同步配置 (CoreFeed v3.0；GitHub 同步项共享 githubSync 真源)
        agent: {
            enabled: getBooleanConfig('AGENT_ENABLED', true),
            jinaReaderEnabled: getBooleanConfig('JINA_READER_ENABLED', true),
            jinaApiKey: getConfig('JINA_API_KEY', ''),
            maxCuratedArticles: getNumberConfig('AGENT_MAX_CURATED_ARTICLES', 30),
            maxCandidatePool: getNumberConfig('AGENT_MAX_CANDIDATE_POOL', 110),
            maxPerSourceInPool: getNumberConfig('AGENT_MAX_PER_SOURCE_IN_POOL', 4),
            sourceConcurrency: getNumberConfig('AGENT_SOURCE_CONCURRENCY', 8),
            enableGoogleNewsFallback: getBooleanConfig('AGENT_GNEWS_PROXY_FALLBACK', true),
            freshnessHours: getNumberConfig('AGENT_FRESHNESS_HOURS', 48),
            get publishSecret() {
                const primary = String(process.env.PUBLISH_SECRET || '').trim();
                if (primary) return primary;
                return String(process.env.PUBLISH_API_KEY || '').trim();
            },
            siteUrl: getConfig('COREFEED_SITE_URL', `http://localhost:${getNumberConfig('PORT', 3120)}`),
            githubSyncEnabled: githubSync.enabled,
            githubPushEnabled: githubSync.pushEnabled,
            pushToGithub: githubSync.pushToGithub,
            githubSnapshotUrl: githubSync.snapshotUrl,
            githubSyncIntervalMinutes: githubSync.intervalMinutes,
            githubCooldownMinutes: githubSync.cooldownMinutes,
            clientId: githubSync.clientId,
            githubBranch: githubSync.branch,
            githubRemote: githubSync.remote,
            syncOnStartup: githubSync.syncOnStartup
        },

        // GitHub 快照中转同步配置 (多客户端方案 2B 统一中枢: Antigravity Clients <-> GitHub ag-snapshot -> 软路由)
        githubSync,

        // 新闻源与每日定时调度配置
        news: {
            rssSources: getConfig('RSS_SOURCES', ''),
            autoUpdateEnabled: getBooleanConfig('AUTO_UPDATE_ENABLED', true),
            updateTimes: parseUpdateTimes(getConfig('UPDATE_TIMES', getConfig('scheduleTimes', '08:00,12:30,19:30'))),
            scheduleTimes: parseUpdateTimes(getConfig('UPDATE_TIMES', getConfig('scheduleTimes', '08:00,12:30,19:30'))),
            timezone: getConfig('SCHEDULE_TIMEZONE', getConfig('timezone', 'Asia/Shanghai')),
            maxArticlesPerSource: getNumberConfig('MAX_ARTICLES_PER_SOURCE', 5),
            disabledSources: parseSources(getConfig('DISABLED_SOURCES', ''))
        },

        // 欧美社媒热议 (Western Social Pulse) 聚合配置
        socialPulse: {
            maxIssues: getNumberConfig('SOCIAL_PULSE_MAX_ISSUES', 14),
            workspaceDir: getConfig('SOCIAL_PULSE_WORKSPACE', '')
        },

        // 全球金融交易市场概况 (Gemini TradingAgents Brief) 聚合配置
        marketBrief: {
            maxIssues: getNumberConfig('MARKET_BRIEF_MAX_ISSUES', 14),
            workspaceDir: getConfig('MARKET_BRIEF_WORKSPACE', '')
        },

        // 数据存储配置
        storage: {
            dataDir: path.join(__dirname, '..', 'data'),
            audioDir: path.join(__dirname, '..', 'data', 'audio'),
            newsFile: path.join(__dirname, '..', 'data', 'news.json'),
            stateFile: path.join(__dirname, '..', 'data', 'state.json'),
            syncStateFile: path.join(__dirname, '..', 'data', 'sync_state.json'),
            summaryFile: path.join(__dirname, '..', 'data', 'summary.json'),
            socialPulseFile: path.join(__dirname, '..', 'data', 'social_pulse.json'),
            marketBriefFile: path.join(__dirname, '..', 'data', 'market_brief.json'),
            audioBroadcastFile: path.join(__dirname, '..', 'data', 'audio_broadcast.json'),
            feishuPushStateFile: path.join(__dirname, '..', 'data', 'feishu_push_state.json'),
            settingsFile: SETTINGS_FILE_PATH
        },

        // 个人飞书语音播报推送配置（首选飞书自建应用私聊发送真音频 + 摘要卡片，兼容自定义 Webhook 回退）
        feishu: {
            enabled: process.env.FEISHU_ENABLED !== undefined ? getBooleanConfig('FEISHU_ENABLED', true) : undefined,
            appId: getConfig('FEISHU_APP_ID', ''),
            appSecret: getConfig('FEISHU_APP_SECRET', ''),
            receiveId: getConfig('FEISHU_RECEIVE_ID', ''),
            receiveIdType: getConfig('FEISHU_RECEIVE_ID_TYPE', ''),
            audioMode: getConfig('FEISHU_AUDIO_MODE', 'auto'),
            webUrl: getConfig('FEISHU_COREFEED_WEB_URL', 'http://10.10.20.10:3120'),
            webhookUrl: getConfig('FEISHU_WEBHOOK_URL', ''),
            webhookSecret: getConfig('FEISHU_WEBHOOK_SECRET', ''),
            apiBaseUrl: getConfig('FEISHU_API_BASE_URL', 'https://open.feishu.cn/open-apis')
        },

        // 日志配置
        logging: {
            level: getConfig('LOG_LEVEL', env === 'production' ? 'info' : 'debug'),
            file: getBooleanConfig('LOG_TO_FILE', env === 'production'),
            console: getBooleanConfig('LOG_TO_CONSOLE', true)
        },

        // 网络配置
        network: {
            timeout: getNumberConfig('NETWORK_TIMEOUT', 25000),
            retries: getNumberConfig('NETWORK_RETRIES', 3),
            retryDelay: getNumberConfig('NETWORK_RETRY_DELAY', 1500),
            keepAlive: getBooleanConfig('NETWORK_KEEP_ALIVE', true),
            maxSockets: getNumberConfig('NETWORK_MAX_SOCKETS', 50),
            allowInsecureTls: getBooleanConfig('ALLOW_INSECURE_TLS', false)
        },

        // 网页抓取配置
        webScraping: {
            enabled: getBooleanConfig('WEB_SCRAPING_ENABLED', true),
            userAgent: getConfig(
                'WEB_SCRAPING_USER_AGENT',
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
            ),
            timeout: getNumberConfig('WEB_SCRAPING_TIMEOUT', 25000)
        },

        // Socket.IO配置
        socketio: {
            pingTimeout: getNumberConfig('SOCKETIO_PING_TIMEOUT', 60000),
            pingInterval: getNumberConfig('SOCKETIO_PING_INTERVAL', 25000),
            connectTimeout: getNumberConfig('SOCKETIO_CONNECT_TIMEOUT', 45000),
            maxHttpBufferSize: getNumberConfig('SOCKETIO_MAX_BUFFER_SIZE', 1000000)
        }
    };

    return baseConfig;
}

const config = buildConfig();

function parseBoolInput(val) {
    if (typeof val === 'boolean') return val;
    const str = String(val).toLowerCase().trim();
    return str === 'true' || str === '1' || str === 'yes';
}

const ALLOWED_DYNAMIC_SETTING_KEYS = new Set([
    'GITHUB_SYNC_ENABLED',
    'GITHUB_PUSH_ENABLED',
    'AG_GITHUB_SYNC',
    'GITHUB_SYNC_INTERVAL_MINUTES',
    'GITHUB_COOLDOWN_MINUTES',
    'CLIENT_ID',
    'AG_CLIENT_ID',
    'GITHUB_SNAPSHOT_URL',
    'AG_GITHUB_BRANCH',
    'AUTO_UPDATE_ENABLED',
    'UPDATE_TIMES',
    'SCHEDULE_TIMEZONE',
    'timezone',
    'scheduleTimes',
    'JINA_READER_ENABLED',
    'AGENT_MAX_CURATED_ARTICLES',
    'AGENT_FRESHNESS_HOURS',
    'MAX_ARTICLES_PER_SOURCE',
    'DISABLED_SOURCES',
    'RSS_SOURCES'
]);

const PRIVILEGED_DYNAMIC_SETTING_KEYS = new Set([
    'GITHUB_SNAPSHOT_URL',
    'AG_GITHUB_BRANCH'
]);

const PRIVILEGED_SETTING_INPUT_KEYS = new Set([
    'GITHUB_SNAPSHOT_URL',
    'githubSnapshotUrl',
    'AG_GITHUB_BRANCH'
]);

function hasPrivilegedSettingUpdates(updates) {
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return false;
    for (const key of PRIVILEGED_SETTING_INPUT_KEYS) {
        if (
            Object.prototype.hasOwnProperty.call(updates, key) &&
            updates[key] !== undefined &&
            updates[key] !== null
        ) {
            return true;
        }
    }
    return false;
}

function validateDynamicSnapshotUrl(rawUrl) {
    const { validateSnapshotUrl } = require('../routes/image_proxy');
    return validateSnapshotUrl(rawUrl);
}

/**
 * 动态保存设置到 data/settings.json 并刷新内存配置（严格白名单，禁止改写 PUBLISH_SECRET / *_PROXY / NODE_ENV 等敏感环境变量）
 */
config.saveDynamicSettings = function (updates = {}) {
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        const badReq = new Error('无效的配置对象');
        badReq.statusCode = 400;
        throw badReq;
    }

    const current = loadSavedSettings();
    const raw = { ...updates };
    const normalizedUpdates = {};
    const keysToClear = new Set();

    // 1. 兼容驼峰与别名键名映射至标准大写配置键
    if (raw.githubSyncEnabled !== undefined && raw.GITHUB_SYNC_ENABLED === undefined) {
        raw.GITHUB_SYNC_ENABLED = raw.githubSyncEnabled;
    }
    if (raw.githubPushEnabled !== undefined && raw.GITHUB_PUSH_ENABLED === undefined) {
        raw.GITHUB_PUSH_ENABLED = raw.githubPushEnabled;
    }
    if (raw.pushToGithub !== undefined && raw.GITHUB_PUSH_ENABLED === undefined) {
        raw.GITHUB_PUSH_ENABLED = raw.pushToGithub;
    }
    if (raw.githubSyncIntervalMinutes !== undefined && raw.GITHUB_SYNC_INTERVAL_MINUTES === undefined) {
        raw.GITHUB_SYNC_INTERVAL_MINUTES = raw.githubSyncIntervalMinutes;
    }
    if (raw.githubCooldownMinutes !== undefined && raw.GITHUB_COOLDOWN_MINUTES === undefined) {
        raw.GITHUB_COOLDOWN_MINUTES = raw.githubCooldownMinutes;
    }
    if (raw.clientId !== undefined && raw.CLIENT_ID === undefined) {
        raw.CLIENT_ID = raw.clientId;
    }
    if (raw.githubSnapshotUrl !== undefined && raw.GITHUB_SNAPSHOT_URL === undefined) {
        raw.GITHUB_SNAPSHOT_URL = raw.githubSnapshotUrl;
    }
    if (raw.autoUpdateEnabled !== undefined && raw.AUTO_UPDATE_ENABLED === undefined) {
        raw.AUTO_UPDATE_ENABLED = raw.autoUpdateEnabled;
    }
    if (raw.scheduleEnabled !== undefined && raw.AUTO_UPDATE_ENABLED === undefined) {
        raw.AUTO_UPDATE_ENABLED = raw.scheduleEnabled;
    }
    if (raw.updateTimes !== undefined && raw.UPDATE_TIMES === undefined) {
        raw.UPDATE_TIMES = raw.updateTimes;
    }
    if (raw.scheduleTimes !== undefined && raw.UPDATE_TIMES === undefined) {
        raw.UPDATE_TIMES = Array.isArray(raw.scheduleTimes)
            ? raw.scheduleTimes.join(',')
            : String(raw.scheduleTimes);
    }

    const aliasKeys = new Set([
        'githubSyncEnabled',
        'githubPushEnabled',
        'pushToGithub',
        'githubSyncIntervalMinutes',
        'githubCooldownMinutes',
        'clientId',
        'githubSnapshotUrl',
        'autoUpdateEnabled',
        'scheduleEnabled',
        'updateTimes'
    ]);

    const disallowedKeys = [];
    for (const [k, v] of Object.entries(raw)) {
        if (aliasKeys.has(k) || v === undefined || v === null) continue;
        if (!ALLOWED_DYNAMIC_SETTING_KEYS.has(k)) {
            disallowedKeys.push(k);
            continue;
        }
        normalizedUpdates[k] = v;
    }

    if (disallowedKeys.length > 0) {
        const forbiddenErr = new Error(`不允许通过动态配置修改受保护或未知的配置项: ${disallowedKeys.join(', ')}`);
        forbiddenErr.statusCode = 400;
        throw forbiddenErr;
    }

    // 2. 规范化方案 2B 与定时调度参数
    if (normalizedUpdates.GITHUB_SYNC_ENABLED !== undefined) {
        normalizedUpdates.GITHUB_SYNC_ENABLED = parseBoolInput(normalizedUpdates.GITHUB_SYNC_ENABLED);
    }
    if (normalizedUpdates.GITHUB_PUSH_ENABLED !== undefined) {
        normalizedUpdates.GITHUB_PUSH_ENABLED = parseBoolInput(normalizedUpdates.GITHUB_PUSH_ENABLED);
        normalizedUpdates.AG_GITHUB_SYNC = normalizedUpdates.GITHUB_PUSH_ENABLED;
    }
    if (normalizedUpdates.AUTO_UPDATE_ENABLED !== undefined) {
        normalizedUpdates.AUTO_UPDATE_ENABLED = parseBoolInput(normalizedUpdates.AUTO_UPDATE_ENABLED);
    }
    if (normalizedUpdates.JINA_READER_ENABLED !== undefined) {
        normalizedUpdates.JINA_READER_ENABLED = parseBoolInput(normalizedUpdates.JINA_READER_ENABLED);
    }
    if (normalizedUpdates.GITHUB_SYNC_INTERVAL_MINUTES !== undefined) {
        const interval = parseInt(normalizedUpdates.GITHUB_SYNC_INTERVAL_MINUTES, 10);
        normalizedUpdates.GITHUB_SYNC_INTERVAL_MINUTES = !isNaN(interval) && interval > 0 ? interval : 60;
    }
    if (normalizedUpdates.GITHUB_COOLDOWN_MINUTES !== undefined) {
        const cooldown = parseInt(normalizedUpdates.GITHUB_COOLDOWN_MINUTES, 10);
        normalizedUpdates.GITHUB_COOLDOWN_MINUTES = !isNaN(cooldown) && cooldown >= 0 ? cooldown : 30;
    }
    if (normalizedUpdates.CLIENT_ID !== undefined) {
        const cid = String(normalizedUpdates.CLIENT_ID).trim();
        if (cid) {
            normalizedUpdates.CLIENT_ID = cid;
            normalizedUpdates.AG_CLIENT_ID = cid;
        } else {
            delete normalizedUpdates.CLIENT_ID;
            delete normalizedUpdates.AG_CLIENT_ID;
            keysToClear.add('CLIENT_ID');
            keysToClear.add('AG_CLIENT_ID');
        }
    } else if (normalizedUpdates.AG_CLIENT_ID !== undefined) {
        const agCid = String(normalizedUpdates.AG_CLIENT_ID).trim();
        if (agCid) {
            normalizedUpdates.AG_CLIENT_ID = agCid;
        } else {
            delete normalizedUpdates.AG_CLIENT_ID;
            keysToClear.add('AG_CLIENT_ID');
        }
    }
    if (normalizedUpdates.GITHUB_SNAPSHOT_URL !== undefined) {
        const snapUrl = String(normalizedUpdates.GITHUB_SNAPSHOT_URL).trim();
        if (snapUrl) {
            validateDynamicSnapshotUrl(snapUrl);
            normalizedUpdates.GITHUB_SNAPSHOT_URL = snapUrl;
        } else {
            delete normalizedUpdates.GITHUB_SNAPSHOT_URL;
            keysToClear.add('GITHUB_SNAPSHOT_URL');
        }
    }
    if (normalizedUpdates.AG_GITHUB_BRANCH !== undefined) {
        const branch = String(normalizedUpdates.AG_GITHUB_BRANCH).trim();
        if (branch) {
            if (!/^[a-zA-Z0-9._/-]{1,128}$/.test(branch) || branch.includes('..')) {
                const branchErr = new Error('AG_GITHUB_BRANCH 必须是合法的 Git 分支名');
                branchErr.statusCode = 400;
                throw branchErr;
            }
            normalizedUpdates.AG_GITHUB_BRANCH = branch;
        } else {
            delete normalizedUpdates.AG_GITHUB_BRANCH;
            keysToClear.add('AG_GITHUB_BRANCH');
        }
    }
    if (normalizedUpdates.RSS_SOURCES !== undefined) {
        const rssVal = String(normalizedUpdates.RSS_SOURCES).trim();
        if (rssVal) {
            normalizedUpdates.RSS_SOURCES = rssVal;
        } else {
            delete normalizedUpdates.RSS_SOURCES;
            keysToClear.add('RSS_SOURCES');
        }
    }
    if (normalizedUpdates.DISABLED_SOURCES !== undefined) {
        const disabledVal = Array.isArray(normalizedUpdates.DISABLED_SOURCES)
            ? normalizedUpdates.DISABLED_SOURCES.map(s => String(s || '').trim()).filter(Boolean).join(',')
            : String(normalizedUpdates.DISABLED_SOURCES).trim();
        if (disabledVal) {
            normalizedUpdates.DISABLED_SOURCES = disabledVal;
        } else {
            delete normalizedUpdates.DISABLED_SOURCES;
            keysToClear.add('DISABLED_SOURCES');
        }
    }
    if (normalizedUpdates.SCHEDULE_TIMEZONE !== undefined) {
        const tzVal = String(normalizedUpdates.SCHEDULE_TIMEZONE).trim();
        if (tzVal) {
            normalizedUpdates.SCHEDULE_TIMEZONE = tzVal;
            normalizedUpdates.timezone = tzVal;
        } else {
            delete normalizedUpdates.SCHEDULE_TIMEZONE;
            delete normalizedUpdates.timezone;
            keysToClear.add('SCHEDULE_TIMEZONE');
            keysToClear.add('timezone');
        }
    } else if (normalizedUpdates.timezone !== undefined) {
        const tzAlias = String(normalizedUpdates.timezone).trim();
        if (tzAlias) {
            normalizedUpdates.timezone = tzAlias;
        } else {
            delete normalizedUpdates.timezone;
            keysToClear.add('timezone');
            keysToClear.add('SCHEDULE_TIMEZONE');
        }
    }
    if (normalizedUpdates.UPDATE_TIMES !== undefined) {
        const parsed = parseUpdateTimes(normalizedUpdates.UPDATE_TIMES);
        const finalTimes = parsed.length > 0
            ? parsed
            : (config.news?.updateTimes?.length ? config.news.updateTimes : ['08:00', '12:30', '19:30']);
        normalizedUpdates.UPDATE_TIMES = finalTimes.join(',');
        normalizedUpdates.scheduleTimes = finalTimes;
    }

    const merged = {
        timezone: 'Asia/Shanghai',
        ...current,
        ...normalizedUpdates,
        updatedAt: new Date().toISOString()
    };
    for (const clearKey of keysToClear) {
        delete merged[clearKey];
        delete process.env[clearKey];
    }
    const dir = path.dirname(SETTINGS_FILE_PATH);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    const tmpSettingsPath = `${SETTINGS_FILE_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpSettingsPath, JSON.stringify(merged, null, 2), 'utf8');
    fs.renameSync(tmpSettingsPath, SETTINGS_FILE_PATH);

    // 仅将白名单键同步至 process.env 以便子模块立即读取
    for (const [k, v] of Object.entries(normalizedUpdates)) {
        if (
            ALLOWED_DYNAMIC_SETTING_KEYS.has(k) &&
            k !== 'scheduleTimes' &&
            k !== 'timezone' &&
            v !== undefined &&
            v !== null &&
            v !== ''
        ) {
            process.env[k] = Array.isArray(v) ? v.join(',') : String(v);
        }
    }

    const refreshed = buildConfig();
    Object.assign(config, refreshed);
    return config;
};

config.ALLOWED_DYNAMIC_SETTING_KEYS = ALLOWED_DYNAMIC_SETTING_KEYS;
config.PRIVILEGED_DYNAMIC_SETTING_KEYS = PRIVILEGED_DYNAMIC_SETTING_KEYS;
config.hasPrivilegedSettingUpdates = hasPrivilegedSettingUpdates;

/**
 * 重新加载配置
 */
config.reload = function () {
    const envPath = path.join(__dirname, '..', '.env');
    if (fs.existsSync(envPath)) {
        try {
            const parsedEnv = require('dotenv').parse(fs.readFileSync(envPath, 'utf8'));
            for (const [k, v] of Object.entries(parsedEnv)) {
                if (v !== undefined && v !== null && String(v).trim() !== '') {
                    process.env[k] = String(v);
                } else if (process.env[k] === undefined) {
                    process.env[k] = '';
                }
            }
        } catch (_) {}
    }
    const saved = loadSavedSettings();
    for (const [k, v] of Object.entries(saved)) {
        if (
            ALLOWED_DYNAMIC_SETTING_KEYS.has(k) &&
            v !== undefined &&
            v !== null &&
            v !== '' &&
            k !== 'updatedAt' &&
            k !== 'scheduleTimes' &&
            k !== 'timezone'
        ) {
            process.env[k] = Array.isArray(v) ? v.join(',') : String(v);
        }
    }
    const refreshed = buildConfig();
    Object.assign(config, refreshed);
    return config;
};

module.exports = config;
