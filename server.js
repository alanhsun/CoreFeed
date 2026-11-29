/**
 * 聚核 CoreFeed v2.0 — 全球权威媒体要闻阅读与快照同步服务端主入口 (server.js)
 *
 * 架构概览：
 *   - 采编与精译（本机 Antigravity 客户端）：`ag:harvest` 纯网络搬运 56 家权威多语种外媒原始素材，由 Antigravity 客户端内置大模型
 *     全流程完成选稿裁剪、跨源合并、正文提取、全文精译、标题/导语/要点精编与《全球要闻深度综述》，通过 `ag:publish` 推送至 GitHub `ag-snapshot/latest.json`；
 *   - 软路由只读拉取（本服务）：启动自检、每日定时任务 (08:00 / 12:30 / 19:30)、每 60 分钟 ETag 轮询及网页一键同步从 GitHub 拉取最新快照；
 *   - 界面渲染：Swiss Editorial 焦点轮播 + Bento 网格 SSR 首屏直出 + Socket.IO 实时刷新 + 离线秒开全文双语阅读器。
 */
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const fs = require('fs');
const chalk = require('chalk');
const cors = require('cors');
const config = require('./config');
const logger = require('./utils/logger');
const NetworkConfig = require('./utils/network_config');
const stateManager = require('./services/state_manager');
const {
    errorHandler,
    notFoundHandler,
    setupGlobalErrorHandlers,
    createRateLimiter
} = require('./middleware/error_handler');
const { isOriginAllowed, getAllowedCorsOrigins } = require('./middleware/auth');
const { compressionMiddleware } = require('./middleware/compression');
const { serializeForScript, sanitizeHttpUrl, readJsonFile } = require('./utils/helpers');
const { renderSafeSummaryHtml } = require('./utils/editorial_formatter');

const NewsService = require('./services/news_service');
const NewsAgentService = require('./services/news_agent_service');
const { SocialPulseService } = require('./services/social_pulse_service');
const { MarketBriefService } = require('./services/market_brief_service');
const { AudioBroadcastService } = require('./services/audio_broadcast_service');
const ScheduleManager = require('./utils/schedule_manager');
const { GitHubSyncManager } = require('./utils/github_sync');
const initializeApiRoutes = require('./routes/api');
const { version: APP_VERSION } = require('./package.json');
const { getGlobalSourceMatrix } = require('./config/global_sources');

NetworkConfig.initialize();
setupGlobalErrorHandlers();

const app = express();
app.disable('x-powered-by');

const rawTrustProxy = String(process.env.TRUST_PROXY || '').trim();
if (rawTrustProxy) {
    if (/^\d+$/.test(rawTrustProxy)) {
        app.set('trust proxy', parseInt(rawTrustProxy, 10));
    } else if (rawTrustProxy.toLowerCase() === 'true') {
        app.set('trust proxy', true);
    } else if (rawTrustProxy.toLowerCase() === 'false') {
        app.set('trust proxy', false);
    } else {
        app.set('trust proxy', rawTrustProxy);
    }
}

const DEFAULT_CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: http: data:",
    "media-src 'self'",
    "connect-src 'self' ws: wss:",
    "font-src 'self' data:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'self'"
].join('; ');

app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    if (req.path !== '/api/image-proxy') {
        res.setHeader('Content-Security-Policy', DEFAULT_CONTENT_SECURITY_POLICY);
    }
    next();
});

app.use(cors((req, callback) => {
    const origin = req.header('Origin');
    if (!origin) {
        return callback(null, { origin: false });
    }
    if (isOriginAllowed(origin, req.header('Host'))) {
        return callback(null, { origin: true, methods: ['GET', 'POST', 'OPTIONS'] });
    }
    return callback(null, { origin: false });
}));

if (!fs.existsSync('./logs')) {
    fs.mkdirSync('./logs', { recursive: true });
}

const server = http.createServer(app);

const io = socketIo(server, {
    pingTimeout: config.socketio.pingTimeout,
    pingInterval: config.socketio.pingInterval,
    transports: ['websocket', 'polling'],
    allowEIO3: true,
    allowRequest: (req, callback) => {
        const origin = req.headers?.origin;
        if (!origin) {
            return callback(null, true);
        }
        if (isOriginAllowed(origin, req.headers?.host)) {
            return callback(null, true);
        }
        return callback('Cross-Origin Socket.IO connection rejected', false);
    },
    cors: {
        origin: (origin, callback) => {
            if (!origin) return callback(null, true);
            const allowedList = getAllowedCorsOrigins();
            const norm = String(origin).trim().replace(/\/+$/, '').toLowerCase();
            return callback(null, allowedList.includes(norm));
        },
        methods: ['GET', 'POST']
    },
    connectTimeout: config.socketio.connectTimeout,
    maxHttpBufferSize: config.socketio.maxHttpBufferSize
});

const publishJsonParser = express.json({ limit: '25mb' });
app.use('/api/agent/publish', publishJsonParser);
app.use('/api/agent/publish-pulse', publishJsonParser);
app.use('/api/agent/publish-market', publishJsonParser);
app.use('/api/agent/publish-audio', publishJsonParser);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

app.use((req, res, next) => {
    req.id = require('crypto').randomBytes(6).toString('hex');
    res.setHeader('X-Request-ID', req.id);
    next();
});

if (config.server.env === 'production') {
    app.use('/api', createRateLimiter({
        windowMs: 15 * 60 * 1000,
        maxRequests: 2000,
        message: 'API请求过于频繁，请稍后再试'
    }));
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(compressionMiddleware);
app.use(express.static(path.join(__dirname, 'public'), {
    maxAge: config.server.env === 'production' ? '1h' : 0,
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.css') || filePath.endsWith('.js')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        }
    }
}));

app.use('/api', (req, res, next) => {
    if (req.path === '/image-proxy' || req.path.startsWith('/audio/')) {
        return next();
    }
    res.set({
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
    });
    next();
});

// 初始化核心服务
const newsService = new NewsService(io, stateManager);
const newsAgentService = new NewsAgentService(io, stateManager, newsService);
const socialPulseService = new SocialPulseService(io, stateManager);
const marketBriefService = new MarketBriefService(io, stateManager);
const audioBroadcastService = new AudioBroadcastService(io, stateManager);
const githubSyncManager = new GitHubSyncManager(
    { newsService, newsAgentService, socialPulseService, marketBriefService, audioBroadcastService },
    io,
    stateManager
);
const scheduleManager = new ScheduleManager(newsService, io, stateManager, newsAgentService, githubSyncManager);

app.locals.stateManager = stateManager;

stateManager.on('newsData-changed', ({ value }) => {
    io.emit('news-updated', {
        success: true,
        phase: stateManager.get('collectionPhase') || 'idle',
        total: value?.length || 0,
        lastUpdated: stateManager.get('lastUpdated'),
        lastPublishedBy:
            stateManager.get('lastPublishedBy') ||
            (githubSyncManager ? githubSyncManager.getStatus().publishedBy : null) ||
            null
    });
});

stateManager.on('summaryArticle-changed', ({ value }) => {
    if (value) {
        const newsList = stateManager.get('newsData') || [];
        const safeArticle = {
            ...value,
            htmlContent: renderSafeSummaryHtml(value, newsList)
        };
        io.emit('summary-completed', {
            success: true,
            article: safeArticle
        });
    }
});

stateManager.on('socialPulse-changed', ({ value }) => {
    if (value) {
        io.emit('pulse-updated', {
            success: true,
            socialPulse: value
        });
    }
});

stateManager.on('marketBrief-changed', ({ value }) => {
    if (value) {
        io.emit('market-updated', {
            success: true,
            marketBrief: value
        });
    }
});

stateManager.on('audioBroadcast-changed', ({ value }) => {
    io.emit('audio-updated', {
        success: true,
        audioBroadcast: value || null
    });
});

stateManager.on('updateProgress-changed', ({ value }) => {
    io.emit('update-progress', value);
});

const services = {
    newsService,
    newsAgentService,
    socialPulseService,
    marketBriefService,
    audioBroadcastService,
    scheduleManager,
    githubSyncManager
};

app.get('/api/health', (req, res) => {
    const memUsage = process.memoryUsage();
    res.status(200).json({
        status: 'healthy',
        version: APP_VERSION,
        engine: `CoreFeed Global News Reader v${APP_VERSION}`,
        timestamp: new Date().toISOString(),
        uptime: Math.floor(process.uptime()),
        memory: {
            heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024),
            heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024),
            rss: Math.round(memUsage.rss / 1024 / 1024)
        }
    });
});

const apiRoutes = initializeApiRoutes(services, io, stateManager);
app.use('/api', apiRoutes);

function buildSsrSocialPulse(rawPulse) {
    if (!rawPulse || !Array.isArray(rawPulse.issues) || rawPulse.issues.length === 0) {
        return rawPulse || null;
    }
    const latestKey = rawPulse.latestKey || rawPulse.issues[0].key;
    const slimIssues = rawPulse.issues.map((iss, idx) => {
        const isLatest = iss.key === latestKey || (idx === 0 && !rawPulse.issues.some(x => x.key === latestKey));
        if (isLatest) {
            return {
                ...iss,
                clusterCount: Array.isArray(iss.clusters) ? iss.clusters.length : (Number(iss.clusterCount) || 0)
            };
        }
        return {
            key: iss.key,
            mode: iss.mode,
            date: iss.date,
            slug: iss.slug || null,
            generated_at: iss.generated_at || null,
            headline: iss.headline || '',
            clusterCount: Array.isArray(iss.clusters) ? iss.clusters.length : (Number(iss.clusterCount) || 0),
            _summaryOnly: true
        };
    });
    return {
        ...rawPulse,
        issues: slimIssues
    };
}

function buildSsrMarketBrief(rawMarket) {
    if (!rawMarket || !Array.isArray(rawMarket.issues) || rawMarket.issues.length === 0) {
        return rawMarket || null;
    }
    const latestKey = rawMarket.latestKey || rawMarket.issues[0].key;
    const slimIssues = rawMarket.issues.map((iss, idx) => {
        const isLatest = iss.key === latestKey || (idx === 0 && !rawMarket.issues.some(x => x.key === latestKey));
        if (isLatest) {
            return iss;
        }
        return {
            key: iss.key,
            date: iss.date,
            generated: iss.generated || '',
            generated_at: iss.generated_at || null,
            headline: iss.headline || '',
            assetsOkCount: Number(iss.assetsOkCount) || (Array.isArray(iss.assets) ? iss.assets.filter(a => a.status === 'ok').length : 0),
            assetsTotalCount: Number(iss.assetsTotalCount) || (Array.isArray(iss.assets) ? iss.assets.length : 0),
            radar: iss.radar ? { score: iss.radar.score, label: iss.radar.label, tone: iss.radar.tone } : null,
            _summaryOnly: true
        };
    });
    return {
        ...rawMarket,
        issues: slimIssues
    };
}

app.get('/', (req, res) => {
    const newsData = stateManager.get('newsData') || [];
    const allEnhanced = stateManager.get('allEnhancedNews') || newsData;
    const rawSummaryArticle = stateManager.get('summaryArticle') || null;
    const socialPulse = buildSsrSocialPulse(stateManager.get('socialPulse') || null);
    const marketBrief = buildSsrMarketBrief(stateManager.get('marketBrief') || null);
    const audioBroadcast = stateManager.get('audioBroadcast') || null;
    const lastUpdated = stateManager.get('lastUpdated');
    const githubSyncStatus = githubSyncManager ? githubSyncManager.getStatus() : null;
    const scheduleStatus = scheduleManager ? scheduleManager.getStatus() : null;
    const clientId = String(
        process.env.CLIENT_ID ||
        config.githubSync?.clientId ||
        config.agent?.clientId ||
        'antigravity-client'
    ).trim();
    const lastPublishedBy =
        stateManager.get('lastPublishedBy') ||
        (githubSyncStatus && githubSyncStatus.publishedBy) ||
        clientId;

    const displayNews = newsData.slice(0, config.agent.maxCuratedArticles || 30).map((item) => {
        if (!item || typeof item !== 'object') return item;
        const { fullText, content, translatedContent, translatedDescription, ...leanItem } = item;
        return leanItem;
    });
    const summaryArticle = rawSummaryArticle
        ? {
            title: rawSummaryArticle.title,
            htmlContent: renderSafeSummaryHtml(rawSummaryArticle, displayNews),
            newsCount: rawSummaryArticle.newsCount || displayNews.length,
            regions: rawSummaryArticle.regions || [],
            generatedAt: rawSummaryArticle.generatedAt,
            summary: rawSummaryArticle.summary || '',
            wordCount: rawSummaryArticle.wordCount || 0
        }
        : null;

    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.render('index', {
        assetVersion: APP_VERSION,
        news: displayNews,
        totalNews: allEnhanced.length || displayNews.length,
        displayedNews: displayNews.length,
        summaryArticle,
        socialPulse,
        marketBrief,
        audioBroadcast,
        lastUpdated,
        lastPublishedBy,
        clientId,
        githubSync: githubSyncStatus,
        schedule: scheduleStatus,
        serializeForScript,
        safeHttpUrl: sanitizeHttpUrl,
        config: {
            siteName: '聚核 CoreFeed · 全球要闻深度聚合',
            updateTimes: (config.news.updateTimes && config.news.updateTimes.length > 0)
                ? config.news.updateTimes
                : ['08:00', '12:30', '19:30'],
            autoUpdateEnabled: Boolean(config.news.autoUpdateEnabled)
        }
    });
});

app.use(notFoundHandler);
app.use(errorHandler);

io.on('connection', (socket) => {
    socket.emit('connected', {
        id: socket.id,
        version: APP_VERSION,
        isUpdating: stateManager.get('isUpdating'),
        collectionPhase: stateManager.get('collectionPhase') || 'idle',
        progress: stateManager.get('updateProgress'),
        recentLogs: newsAgentService.getRecentAgentLogs(),
        timestamp: new Date().toISOString()
    });

    socket.on('ping', () => {
        socket.emit('pong');
    });
});

let stateSaveInterval = null;

async function startServer() {
    try {
        await stateManager.loadFromFile();
        if (stateManager.get('isUpdating') !== false) {
            stateManager.set('isUpdating', false, false);
        }
        if (stateManager.get('collectionPhase') !== 'idle') {
            stateManager.set('collectionPhase', 'idle', false);
        }

        const currentNewsData = stateManager.get('newsData');
        if (!Array.isArray(currentNewsData) || currentNewsData.length === 0) {
            await newsService.loadLocalData();
        } else if (!stateManager.get('allEnhancedNews') || stateManager.get('allEnhancedNews').length === 0) {
            stateManager.set('allEnhancedNews', currentNewsData, false);
        }

        if (!stateManager.get('summaryArticle') && config.storage?.summaryFile) {
            try {
                const summaryData = await readJsonFile(config.storage.summaryFile);
                if (summaryData && summaryData.article && !stateManager.get('summaryArticle')) {
                    stateManager.set('summaryArticle', summaryData.article, false);
                }
            } catch (_) {}
        }

        if (!stateManager.get('socialPulse')) {
            const localPulse = await socialPulseService.loadLocalBundle();
            if (localPulse) {
                stateManager.updateSocialPulse(localPulse, false);
            } else if (
                process.env.NODE_ENV !== 'test' &&
                (process.env.SOCIAL_PULSE_WORKSPACE || config.socialPulse?.workspaceDir)
            ) {
                try {
                    await socialPulseService.syncFromExternalWorkspace({ emit: false });
                } catch (_) {}
            }
        }

        if (!stateManager.get('marketBrief')) {
            const localMarket = await marketBriefService.loadLocalBundle();
            if (localMarket) {
                stateManager.updateMarketBrief(localMarket, false);
            } else if (
                process.env.NODE_ENV !== 'test' &&
                (process.env.MARKET_BRIEF_WORKSPACE || config.marketBrief?.workspaceDir)
            ) {
                try {
                    await marketBriefService.syncFromExternalWorkspace({ emit: false });
                } catch (_) {}
            }
        }

        if (!stateManager.get('audioBroadcast')) {
            const localAudio = await audioBroadcastService.loadLocalBundle();
            if (localAudio) {
                stateManager.updateAudioBroadcast(localAudio, false);
            }
        }

        const finalNewsData = stateManager.get('newsData');
        logger.info('SYSTEM', '本地新闻快照加载完成', {
            count: finalNewsData?.length || 0
        });

        server.listen(config.server.port, config.server.host, () => {
            const os = require('os');
            const networkInterfaces = os.networkInterfaces();
            let networkHost = 'localhost';

            for (const interfaceName in networkInterfaces) {
                for (const iface of networkInterfaces[interfaceName]) {
                    if (iface.family === 'IPv4' && !iface.internal) {
                        networkHost = iface.address;
                        break;
                    }
                }
                if (networkHost !== 'localhost') break;
            }

            logger.startup(config.server.port, networkHost);
            const matrixCount = getGlobalSourceMatrix().filter(s => s.enabled).length;
            console.log(chalk.cyan('   - 采编模式:     Antigravity 客户端内置大模型全流程精编 (零外部 API Key)'));
            console.log(chalk.cyan(`   - 全球信源矩阵: 内置 ${matrixCount} 家国际权威外媒 + GitHub ag-snapshot 快照同步`));

            app.locals.services = services;
            scheduleManager.start();

            const githubSyncEnabled = Boolean(config.githubSync?.enabled ?? config.agent?.githubSyncEnabled ?? true);
            if (
                githubSyncEnabled &&
                (config.githubSync?.syncOnStartup ?? true) &&
                process.env.NODE_ENV !== 'test'
            ) {
                setImmediate(async () => {
                    try {
                        const syncRes = await githubSyncManager.pullAndApply({ force: false, trigger: 'startup' });
                        if (syncRes && syncRes.applied) {
                            logger.success('SYSTEM', `启动时已从 GitHub 快照分支同步最新新闻 (${syncRes.displayedCount} 条)`);
                        }
                    } catch (err) {
                        logger.debug('SYSTEM', `启动时检查 GitHub 快照跳过: ${err.message}`);
                    }
                });
            }
        });

        if (stateSaveInterval) {
            clearInterval(stateSaveInterval);
        }
        stateSaveInterval = setInterval(async () => {
            try {
                await stateManager.saveToFile(null, { onlyIfDirty: true });
            } catch (saveErr) {
                logger.error('STATE', '定时保存状态失败', saveErr.message);
            }
        }, 5 * 60 * 1000);
        if (typeof stateSaveInterval.unref === 'function') {
            stateSaveInterval.unref();
        }
    } catch (error) {
        logger.error('SERVER', '启动服务器失败', error.message);
        process.exit(1);
    }
}

let isShuttingDown = false;

async function gracefulShutdown(signal) {
    if (isShuttingDown) {
        logger.debug('SERVER', `忽略重复关闭信号 ${signal}（优雅关闭进行中）`);
        return;
    }
    isShuttingDown = true;
    logger.info('SERVER', `收到 ${signal} 信号，正在优雅关闭服务器...`);
    const forceExitTimer = setTimeout(() => {
        logger.warn('SERVER', '优雅关闭超时，强制退出进程');
        process.exit(1);
    }, 5000);
    if (typeof forceExitTimer.unref === 'function') {
        forceExitTimer.unref();
    }
    try {
        if (stateSaveInterval) {
            clearInterval(stateSaveInterval);
            stateSaveInterval = null;
        }
        await stateManager.saveToFile(null, { onlyIfDirty: true });
        if (scheduleManager) scheduleManager.stop();
        if (io) io.close();
        if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
        }
        await new Promise((resolve) => server.close(resolve));
        clearTimeout(forceExitTimer);
        process.exit(0);
    } catch (_error) {
        clearTimeout(forceExitTimer);
        process.exit(1);
    }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

if (require.main === module) {
    startServer();
}

module.exports = { app, server, io, services };
