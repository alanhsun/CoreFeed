/**
 * CoreFeed v2.0 — Phase 1 Security & Stability Hardening Test Suite
 *
 * 覆盖验证项：
 *  1. SSR 存储型 XSS 防护（__INITIAL_STATE__ 逃逸、htmlContent 重建、javascript: 拦截、无内联 onclick 注入）
 *  2. 鉴权、CSRF、CORS、配置白名单与 PUBLISH_SECRET 空串占位修复
 *  3. /api/image-proxy 数组查询防崩溃、SSRF 全私网/IPv6/重定向跳拦截、SVG/MIME 伪装拒绝、安全头与字节上限缓存
 *  4. /api/news/more 纯只读不修改全局状态
 *  5. 原子 JSON 写入、损坏 JSON 降级读取、并发同步锁串行/合并、音频 SHA-256 mtime 缓存
 *  6. .dockerignore 对 Hermes SKILL.md 的放行契约与安全响应头
 */
process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const vm = require('node:vm');

const config = require('../config');
const pkg = require('../package.json');
const stateManager = require('../services/state_manager');
const logger = require('../utils/logger');
const {
    readJsonFile,
    writeJsonFile,
    serializeForScript,
    ByteBoundedCache
} = require('../utils/helpers');
const { renderSafeSummaryHtml } = require('../utils/editorial_formatter');
const { getExpectedPublishSecret } = require('../middleware/auth');
const { compressionMiddleware } = require('../middleware/compression');
const { errorHandler, createRateLimiter } = require('../middleware/error_handler');
const {
    createImageProxyHandler,
    isBlockedIpAddress,
    validateSnapshotUrl,
    validateSnapshotTarget
} = require('../routes/image_proxy');
const { AudioBroadcastService, computeBufferSha256 } = require('../services/audio_broadcast_service');
const { GitHubSyncManager } = require('../utils/github_sync');
const { server, services } = require('../server');

function extractSsrInitialState(html) {
    const jsonBlockMatch = html.match(/<script\s+id=["']corefeed-initial-state["']\s+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/i);
    if (jsonBlockMatch) {
        return JSON.parse(jsonBlockMatch[1]);
    }
    const legacyMatch = html.match(/window\.__INITIAL_STATE__\s*=\s*\{[\s\S]*?\n\s*\};/);
    if (legacyMatch) {
        const sandbox = { window: {} };
        vm.runInNewContext(legacyMatch[0], sandbox);
        return sandbox.window.__INITIAL_STATE__;
    }
    return null;
}

const VALID_1X1_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex'
);

function createMockRes() {
    const res = {
        statusCode: 200,
        headers: {},
        body: null,
        ended: false,
        status(code) {
            this.statusCode = code;
            return this;
        },
        setHeader(k, v) {
            this.headers[String(k).toLowerCase()] = v;
        },
        send(payload) {
            this.body = payload;
            this.ended = true;
            return this;
        },
        end(payload) {
            if (payload !== undefined) this.body = payload;
            this.ended = true;
            return this;
        }
    };
    return res;
}

describe('CoreFeed v2.0 — Phase 1 Security & Stability Hardening Suite', () => {
    let baseUrl = '';
    let tempDir = '';
    let prevNoProxy;
    let prevPublishSecret;
    let prevPublishApiKey;
    let prevHttpsProxy;
    let originalSettingsBackup = null;
    const settingsPath = config.storage.settingsFile;
    const trackedDataFiles = [
        config.storage.newsFile,
        config.storage.summaryFile,
        config.storage.stateFile,
        config.storage.syncStateFile
    ];
    const dataBackups = new Map();

    before(async () => {
        prevNoProxy = process.env.NO_PROXY;
        prevPublishSecret = process.env.PUBLISH_SECRET;
        prevPublishApiKey = process.env.PUBLISH_API_KEY;
        prevHttpsProxy = process.env.HTTPS_PROXY;
        process.env.NO_PROXY = '127.0.0.1,localhost';

        if (fs.existsSync(settingsPath)) {
            originalSettingsBackup = fs.readFileSync(settingsPath, 'utf8');
        }
        for (const f of trackedDataFiles) {
            if (f && fs.existsSync(f)) {
                dataBackups.set(f, fs.readFileSync(f));
            }
        }
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corefeed-sec-test-'));

        if (!server.listening) {
            await new Promise((resolve, reject) => {
                server.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
            });
        }
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        if (services.scheduleManager) services.scheduleManager.stop();
        if (prevNoProxy === undefined) delete process.env.NO_PROXY;
        else process.env.NO_PROXY = prevNoProxy;
        if (prevPublishSecret === undefined) delete process.env.PUBLISH_SECRET;
        else process.env.PUBLISH_SECRET = prevPublishSecret;
        if (prevPublishApiKey === undefined) delete process.env.PUBLISH_API_KEY;
        else process.env.PUBLISH_API_KEY = prevPublishApiKey;
        if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
        else process.env.HTTPS_PROXY = prevHttpsProxy;

        if (originalSettingsBackup !== null) {
            fs.writeFileSync(settingsPath, originalSettingsBackup, 'utf8');
        } else if (fs.existsSync(settingsPath)) {
            fs.unlinkSync(settingsPath);
        }
        for (const f of trackedDataFiles) {
            if (!f) continue;
            if (dataBackups.has(f)) {
                fs.writeFileSync(f, dataBackups.get(f));
            } else if (fs.existsSync(f)) {
                fs.unlinkSync(f);
            }
        }
        config.reload();

        fs.rmSync(tempDir, { recursive: true, force: true });
        if (server.listening) {
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });

    it('1. Stored XSS defense: SSR __INITIAL_STATE__ escapes </script>, summary htmlContent is always regenerated safely, and javascript:/quote URLs are neutralized', async () => {
        const maliciousNews = [
            {
                id: 'xss-1',
                title: 'Breaking </script><script>window.__xss=1</script> <img src=x onerror=alert(1)>',
                translatedTitle: '测试标题 </script><script>alert("pwn")</script>',
                summary: '摘要含 </script> 与 <svg onload=alert(1)>',
                url: "https://example.com/news/a');alert(1);//",
                urlToImage: 'javascript:alert(9)',
                region: "美国');alert(1);//",
                category: "科技');alert(2);//",
                source: { name: 'Reuters' },
                relatedSources: [
                    { name: 'EvilSrc', url: 'javascript:alert(3)', title: 'Bad' },
                    { name: 'SafeSrc', url: 'https://www.reuters.com/world/safe-1', title: 'Good' }
                ],
                publishedAt: new Date().toISOString(),
                aiCompiled: true
            },
            {
                id: 'xss-2',
                title: 'Second story',
                translatedTitle: '第二条测试新闻',
                summary: '正常导语',
                url: 'javascript:alert(4)',
                region: '欧洲',
                category: '财经',
                source: { name: 'BBC' },
                publishedAt: new Date().toISOString(),
                aiCompiled: true
            }
        ];

        const maliciousSummary = {
            title: '综述 </script><script>alert(5)</script>',
            content: '### 宏观板块\n\n第一条引用 [NEWS_1] 与危险链接引用 [NEWS_2] 与原文 `<script>alert(6)</script>`。',
            htmlContent: '<script>alert("injected")</script><img src=x onerror=alert(7)><a class="news-ref-link" href="javascript:alert(8)">fake</a>',
            regions: ['美国'],
            generatedAt: new Date().toISOString(),
            wordCount: 80
        };

        stateManager.reset();
        stateManager.updateNewsData(maliciousNews, maliciousNews, new Date().toISOString());
        stateManager.updateSummaryArticle(maliciousSummary);

        // 1a. Verify serializeForScript directly
        const serialized = serializeForScript({ t: '</script>&>\u2028\u2029' });
        assert.ok(!serialized.includes('</script>'));
        assert.ok(serialized.includes('\\u003c/script\\u003e'));
        assert.ok(serialized.includes('\\u2028'));

        // 1b. Verify SSR HTML page & strict CSP header
        const ssrRes = await fetch(`${baseUrl}/`);
        assert.equal(ssrRes.status, 200);
        const cspHeader = ssrRes.headers.get('content-security-policy') || '';
        assert.ok(cspHeader.includes("default-src 'self'"), 'GET / must include default-src self CSP');
        assert.ok(cspHeader.includes("script-src 'self'") && !cspHeader.includes("script-src 'self' 'unsafe-inline'"), 'CSP script-src must be strict self without unsafe-inline');
        assert.ok(cspHeader.includes("object-src 'none'") && cspHeader.includes("frame-ancestors 'self'"));
        const html = await ssrRes.text();

        const parsedSsrState = extractSsrInitialState(html);
        assert.ok(parsedSsrState && Array.isArray(parsedSsrState.news), 'SSR HTML must embed parseable initial state (JSON block or __INITIAL_STATE__)');
        assert.equal(parsedSsrState.news[0].id, 'xss-1');
        assert.ok(!html.includes('<script>window.__xss=1</script>'), 'SSR must escape </script><script> in news JSON');
        assert.ok(!html.includes('<script>alert("pwn")</script>'), 'SSR must escape </script><script> in translatedTitle');
        assert.ok(!html.includes('<script>alert("injected")</script>'), 'SSR must never trust raw summaryArticle.htmlContent');
        assert.ok(!html.includes('onerror=alert(7)'), 'SSR summary must strip injected img onerror');
        assert.ok(!html.includes('href="javascript:'), 'SSR must block all javascript: href URLs');
        assert.ok(!html.includes('src="javascript:'), 'SSR must block javascript: image URLs');
        assert.ok(!html.includes('onclick="app.handleCardBodyClick('), 'SSR must use delegated data-card-url instead of inline onclick');
        assert.ok(html.includes('data-card-url='), 'SSR card trigger must expose data-card-url attribute');

        // 1c. Verify /api/summary & /api/latest-data also regenerate safe htmlContent
        const sumRes = await fetch(`${baseUrl}/api/summary`);
        const sumJson = await sumRes.json();
        assert.equal(sumJson.success, true);
        assert.ok(!sumJson.article.htmlContent.includes('<script>'));
        assert.ok(!sumJson.article.htmlContent.includes('onerror='));
        assert.ok(!sumJson.article.htmlContent.includes('javascript:'));
        assert.ok(sumJson.article.htmlContent.includes('<span class="news-ref-link"'), 'Unsafe article URL citation must degrade to non-link span');

        // 1d. Verify legacy summary with htmlContent-only (no content) still strips raw tags
        const legacyOnlyHtml = renderSafeSummaryHtml({
            htmlContent: '<script>evil()</script><p>安全文本内容</p><img src=x onerror=alert(1)>'
        }, []);
        assert.ok(!legacyOnlyHtml.includes('<script>'));
        assert.ok(!legacyOnlyHtml.includes('onerror='));
        assert.ok(legacyOnlyHtml.includes('安全文本内容'));

        // 1e. Verify public/js/**/*.js uses event delegation & URL/HTML sanitizers instead of inline interpolated onclicks
        const jsDir = path.join(__dirname, '..', 'public', 'js');
        const moduleFiles = fs.readdirSync(path.join(jsDir, 'modules'))
            .filter(f => f.endsWith('.js'))
            .map(f => path.join(jsDir, 'modules', f));
        const allFrontendJs = [path.join(jsDir, 'main.js'), ...moduleFiles]
            .map(f => fs.readFileSync(f, 'utf8'))
            .join('\n');
        assert.ok(!allFrontendJs.includes('onclick="app.setRegionFilter('));
        assert.ok(!allFrontendJs.includes('onclick="app.setCategoryFilter('));
        assert.ok(!allFrontendJs.includes('onclick="app.setPulseRegionFilter('));
        assert.ok(!allFrontendJs.includes('onclick="app.setPulseLangFilter('));
        assert.ok(!allFrontendJs.includes('onclick="app.setPulseCategoryFilter('));
        assert.ok(!allFrontendJs.includes('onclick="app.handleCardBodyClick('));
        assert.ok(allFrontendJs.includes('sanitizeSummaryHtml('));
        assert.ok(allFrontendJs.includes('safeHttpUrl('));
    });

    it('2. Auth, CSRF, CORS, security headers, and dynamic config allowlist enforcement', async () => {
        delete process.env.PUBLISH_SECRET;
        delete process.env.PUBLISH_API_KEY;

        // 2a. Security headers & disabled x-powered-by
        const healthRes = await fetch(`${baseUrl}/api/health`);
        assert.equal(healthRes.status, 200);
        assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(healthRes.headers.get('x-frame-options'), 'SAMEORIGIN');
        assert.ok(healthRes.headers.get('referrer-policy'));
        assert.equal(healthRes.headers.get('x-powered-by'), null);

        // 2b. CORS blocks cross-origin reads, allows same-origin
        const crossCorsRes = await fetch(`${baseUrl}/api/status`, {
            headers: { Origin: 'https://evil.example' }
        });
        assert.equal(crossCorsRes.headers.get('access-control-allow-origin'), null);

        const sameCorsRes = await fetch(`${baseUrl}/api/status`, {
            headers: { Origin: baseUrl }
        });
        assert.equal(sameCorsRes.headers.get('access-control-allow-origin'), baseUrl);

        // 2c. Cross-origin CSRF blocked on POST /api/config & POST /api/schedule/config
        const csrfOriginRes = await fetch(`${baseUrl}/api/config`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Origin: 'https://evil.example'
            },
            body: JSON.stringify({ AUTO_UPDATE_ENABLED: false })
        });
        assert.equal(csrfOriginRes.status, 403);

        const csrfNullOriginRes = await fetch(`${baseUrl}/api/config`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Origin: 'null'
            },
            body: JSON.stringify({ AUTO_UPDATE_ENABLED: false })
        });
        assert.equal(csrfNullOriginRes.status, 403);

        const csrfSecFetchRes = await fetch(`${baseUrl}/api/schedule/config`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Sec-Fetch-Site': 'cross-site'
            },
            body: JSON.stringify({ enabled: true, updateTimes: ['08:00'] })
        });
        assert.equal(csrfSecFetchRes.status, 403);

        // 2d. Config allowlist rejects PUBLISH_SECRET, HTTPS_PROXY, NODE_ENV, and javascript: snapshot URL
        const secretInjectRes = await fetch(`${baseUrl}/api/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: baseUrl },
            body: JSON.stringify({ PUBLISH_SECRET: 'attacker-secret' })
        });
        assert.equal(secretInjectRes.status, 400);
        assert.notEqual(process.env.PUBLISH_SECRET, 'attacker-secret');

        const proxyInjectRes = await fetch(`${baseUrl}/api/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: baseUrl },
            body: JSON.stringify({ HTTPS_PROXY: 'http://evil-proxy.example:8888' })
        });
        assert.equal(proxyInjectRes.status, 400);
        assert.notEqual(process.env.HTTPS_PROXY, 'http://evil-proxy.example:8888');

        const badSnapUrlRes = await fetch(`${baseUrl}/api/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: baseUrl },
            body: JSON.stringify({ GITHUB_SNAPSHOT_URL: 'javascript:alert(1)' })
        });
        assert.equal(badSnapUrlRes.status, 400);

        // 2e. Empty PUBLISH_SECRET="" placeholder must NOT shadow PUBLISH_API_KEY
        process.env.PUBLISH_SECRET = '';
        process.env.PUBLISH_API_KEY = 'fallback-key-xyz';
        assert.equal(getExpectedPublishSecret(), 'fallback-key-xyz');

        const unauthPublish = await fetch(`${baseUrl}/api/agent/publish`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ news: [] })
        });
        assert.equal(unauthPublish.status, 401);

        // 2f. pull-github: trigger:'ui' body alone cannot bypass secret; cross-origin X-Requested-With gets 403; explicit snapshotUrl requires secret
        process.env.PUBLISH_SECRET = 'strict-pull-secret';
        delete process.env.PUBLISH_API_KEY;

        const triggerBypassRes = await fetch(`${baseUrl}/api/agent/pull-github`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ trigger: 'ui', force: true })
        });
        assert.equal(triggerBypassRes.status, 401, 'body.trigger="ui" without X-Requested-With header must NOT bypass auth');

        const crossOriginPullRes = await fetch(`${baseUrl}/api/agent/pull-github`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Origin: 'https://evil.example',
                'X-Requested-With': 'CoreFeed-WebUI'
            },
            body: JSON.stringify({ trigger: 'ui', force: true })
        });
        assert.equal(crossOriginPullRes.status, 403, 'Cross-origin pull-github with WebUI header must be rejected with 403');

        const explicitUrlPullRes = await fetch(`${baseUrl}/api/agent/pull-github`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Origin: baseUrl,
                'X-Requested-With': 'CoreFeed-WebUI'
            },
            body: JSON.stringify({ snapshotUrl: 'https://evil.example/latest.json' })
        });
        assert.equal(explicitUrlPullRes.status, 401, 'Explicit snapshotUrl must require PUBLISH_SECRET');

        // 2g. Headerless non-browser request forging X-Requested-With MUST be rejected (401) when PUBLISH_SECRET is configured
        const forgedHeaderlessPullRes = await fetch(`${baseUrl}/api/agent/pull-github`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Requested-With': 'CoreFeed-WebUI'
            },
            body: JSON.stringify({ trigger: 'ui', force: true })
        });
        assert.equal(forgedHeaderlessPullRes.status, 401, 'Headerless non-browser X-Requested-With must NOT bypass PUBLISH_SECRET');

        // 2h. Privileged sync-source config keys (GITHUB_SNAPSHOT_URL, githubSnapshotUrl, AG_GITHUB_BRANCH) require PUBLISH_SECRET when configured
        for (const privPayload of [
            { GITHUB_SNAPSHOT_URL: 'https://raw.githubusercontent.com/alanhsun/CoreFeed/ag-snapshot/manifest.json' },
            { githubSnapshotUrl: 'https://raw.githubusercontent.com/alanhsun/CoreFeed/ag-snapshot/manifest.json' },
            { AG_GITHUB_BRANCH: 'custom-branch' }
        ]) {
            const unauthPrivCfg = await fetch(`${baseUrl}/api/config`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Origin: baseUrl },
                body: JSON.stringify(privPayload)
            });
            assert.equal(unauthPrivCfg.status, 401, `Modifying privileged key without PUBLISH_SECRET must return 401: ${JSON.stringify(privPayload)}`);
        }

        // Valid PUBLISH_SECRET allows updating privileged keys, while still blocking SSRF snapshot URLs (400)
        const ssrfTargetsForConfig = [
            'http://169.254.169.254/latest/meta-data/',
            'http://10.0.0.1/manifest.json',
            'http://192.168.1.1/manifest.json',
            'http://172.17.0.1/manifest.json',
            'http://100.64.0.1/manifest.json',
            'http://sub.localhost/manifest.json',
            'http://router.local/manifest.json',
            'http://meta.internal/manifest.json',
            'http://nas.home.arpa/manifest.json',
            'http://[fc00::1]/manifest.json',
            'http://[64:ff9b::7f00:1]/manifest.json'
        ];
        for (const ssrfUrl of ssrfTargetsForConfig) {
            const cfgSsrfRes = await fetch(`${baseUrl}/api/config`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Origin: baseUrl,
                    'X-Publish-Secret': 'strict-pull-secret'
                },
                body: JSON.stringify({ GITHUB_SNAPSHOT_URL: ssrfUrl })
            });
            assert.equal(cfgSsrfRes.status, 400, `POST /api/config must block SSRF snapshot URL: ${ssrfUrl}`);
        }

        const pullSsrfRes = await fetch(`${baseUrl}/api/agent/pull-github`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Publish-Secret': 'strict-pull-secret'
            },
            body: JSON.stringify({ snapshotUrl: 'http://169.254.169.254/latest/meta-data/' })
        });
        assert.equal(pullSsrfRes.status, 400, 'POST /api/agent/pull-github must reject SSRF snapshotUrl with 400');

        // Outside test mode / ALLOW_LOCAL_SNAPSHOT_URL, localhost/127.0.0.1/::1 are also strictly blocked
        assert.throws(() => validateSnapshotUrl('http://127.0.0.1:3120/manifest.json', { allowLocal: false }), /SSRF/);
        assert.throws(() => validateSnapshotUrl('http://localhost:3120/manifest.json', { allowLocal: false }), /SSRF/);
        assert.throws(() => validateSnapshotUrl('http://[::1]:3120/manifest.json', { allowLocal: false }), /SSRF/);
        assert.doesNotThrow(() => validateSnapshotUrl('http://127.0.0.1:3120/manifest.json', { allowLocal: true }));
        assert.doesNotThrow(() => validateSnapshotUrl('https://raw.githubusercontent.com/alanhsun/CoreFeed/ag-snapshot/manifest.json', { allowLocal: false }));

        // 2i. Real browser same-origin Web UI pull (with Origin or Sec-Fetch-Site: same-origin) passes auth even when PUBLISH_SECRET is set
        const snapMock = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                version: '2.0',
                publishedAt: new Date().toISOString(),
                publishedBy: 'sec-ui-pull',
                news: [{
                    id: 'sec-ui-1',
                    title: 'UI Pull Auth Check',
                    translatedTitle: '同源浏览器一键同步测试条目',
                    summary: '验证携带 Origin 与 X-Requested-With 的同源浏览器请求可正常同步。',
                    url: 'https://www.reuters.com/world/sec-ui-1',
                    region: '国际',
                    category: '科技',
                    source: { name: 'Reuters' },
                    publishedAt: new Date().toISOString(),
                    aiCompiled: true
                }]
            }));
        });
        await new Promise((resolve) => snapMock.listen(0, '127.0.0.1', resolve));
        const prevSnapUrlEnv = process.env.GITHUB_SNAPSHOT_URL;
        try {
            process.env.GITHUB_SNAPSHOT_URL = `http://127.0.0.1:${snapMock.address().port}/ag-snapshot/latest.json`;
            const browserOriginPullRes = await fetch(`${baseUrl}/api/agent/pull-github`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Origin: baseUrl,
                    'X-Requested-With': 'CoreFeed-WebUI'
                },
                body: JSON.stringify({ force: true, trigger: 'ui', awaitAudioSync: false })
            });
            assert.equal(browserOriginPullRes.status, 200, 'Same-origin browser UI pull with Origin must succeed when PUBLISH_SECRET is set');

            const browserSecFetchPullRes = await fetch(`${baseUrl}/api/agent/pull-github`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Sec-Fetch-Site': 'same-origin',
                    'X-Requested-With': 'CoreFeed-WebUI'
                },
                body: JSON.stringify({ force: true, trigger: 'ui', awaitAudioSync: false })
            });
            assert.equal(browserSecFetchPullRes.status, 200, 'Same-origin browser UI pull with Sec-Fetch-Site: same-origin must succeed');
        } finally {
            if (prevSnapUrlEnv === undefined) delete process.env.GITHUB_SNAPSHOT_URL;
            else process.env.GITHUB_SNAPSHOT_URL = prevSnapUrlEnv;
            await new Promise((resolve) => snapMock.close(() => resolve()));
        }

        // 2j. Clearing optional saved settings (CLIENT_ID, GITHUB_SNAPSHOT_URL, RSS_SOURCES, DISABLED_SOURCES, SCHEDULE_TIMEZONE) with "" deletes them from settings.json & process.env
        const prevClientEnv = process.env.CLIENT_ID;
        const prevAgClientEnv = process.env.AG_CLIENT_ID;
        const prevRssEnv = process.env.RSS_SOURCES;
        const prevDisabledEnv = process.env.DISABLED_SOURCES;
        const prevTzEnv = process.env.SCHEDULE_TIMEZONE;
        try {
            config.saveDynamicSettings({
                CLIENT_ID: 'temp-custom-node',
                GITHUB_SNAPSHOT_URL: 'https://raw.githubusercontent.com/example/CoreFeed/ag-snapshot/manifest.json',
                RSS_SOURCES: 'CustomFeed|https://example.com/rss.xml',
                DISABLED_SOURCES: 'bbc,cnn',
                SCHEDULE_TIMEZONE: 'America/New_York'
            });
            assert.equal(config.githubSync.clientId, 'temp-custom-node');
            assert.equal(config.githubSync.snapshotUrl, 'https://raw.githubusercontent.com/example/CoreFeed/ag-snapshot/manifest.json');
            assert.equal(config.news.rssSources, 'CustomFeed|https://example.com/rss.xml');
            assert.deepEqual(config.news.disabledSources, ['bbc', 'cnn']);
            assert.equal(config.news.timezone, 'America/New_York');

            config.saveDynamicSettings({
                CLIENT_ID: '',
                GITHUB_SNAPSHOT_URL: '',
                RSS_SOURCES: '',
                DISABLED_SOURCES: '',
                SCHEDULE_TIMEZONE: ''
            });
            const savedAfterClear = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
            assert.equal(savedAfterClear.CLIENT_ID, undefined, 'Empty CLIENT_ID must be cleared from settings.json');
            assert.equal(savedAfterClear.AG_CLIENT_ID, undefined, 'Empty CLIENT_ID must also clear AG_CLIENT_ID');
            assert.equal(savedAfterClear.GITHUB_SNAPSHOT_URL, undefined, 'Empty GITHUB_SNAPSHOT_URL must be cleared from settings.json');
            assert.equal(savedAfterClear.RSS_SOURCES, undefined, 'Empty RSS_SOURCES must be cleared from settings.json');
            assert.equal(savedAfterClear.DISABLED_SOURCES, undefined, 'Empty DISABLED_SOURCES must be cleared from settings.json');
            assert.equal(savedAfterClear.SCHEDULE_TIMEZONE, undefined, 'Empty SCHEDULE_TIMEZONE must be cleared from settings.json');
            assert.equal(savedAfterClear.timezone, undefined, 'Clearing SCHEDULE_TIMEZONE must also clear timezone alias');
            assert.equal(process.env.CLIENT_ID, undefined);
            assert.equal(process.env.GITHUB_SNAPSHOT_URL, undefined);
            assert.equal(process.env.RSS_SOURCES, undefined);
            assert.equal(process.env.DISABLED_SOURCES, undefined);
            assert.equal(process.env.SCHEDULE_TIMEZONE, undefined);
            assert.equal(config.news.rssSources, '');
            assert.deepEqual(config.news.disabledSources, []);
            assert.equal(config.news.timezone, 'Asia/Shanghai');
            assert.notEqual(config.githubSync.snapshotUrl, 'https://raw.githubusercontent.com/example/CoreFeed/ag-snapshot/manifest.json');
        } finally {
            if (prevClientEnv !== undefined) process.env.CLIENT_ID = prevClientEnv;
            else delete process.env.CLIENT_ID;
            if (prevAgClientEnv !== undefined) process.env.AG_CLIENT_ID = prevAgClientEnv;
            else delete process.env.AG_CLIENT_ID;
            if (prevRssEnv !== undefined) process.env.RSS_SOURCES = prevRssEnv;
            else delete process.env.RSS_SOURCES;
            if (prevDisabledEnv !== undefined) process.env.DISABLED_SOURCES = prevDisabledEnv;
            else delete process.env.DISABLED_SOURCES;
            if (prevTzEnv !== undefined) process.env.SCHEDULE_TIMEZONE = prevTzEnv;
            else delete process.env.SCHEDULE_TIMEZONE;
        }

        delete process.env.PUBLISH_SECRET;
    });

    it('3. /api/image-proxy hardening: duplicate query params do not crash server, SSRF ranges & redirect hops blocked, SVG/MIME spoofing rejected, byte-bounded cache works', async () => {
        // 3a. Duplicate query param (?url=a&url=b) must return 400 and NOT crash server
        const dupRes = await fetch(`${baseUrl}/api/image-proxy?url=https://a.example/1.jpg&url=https://b.example/2.jpg`);
        assert.equal(dupRes.status, 400);
        const stillAlive = await fetch(`${baseUrl}/api/health`);
        assert.equal(stillAlive.status, 200);

        // 3b. Direct private / loopback / metadata / IPv6 / decimal IP SSRF targets all return 403
        const ssrfTargets = [
            'http://127.0.0.1/secret',
            'http://172.17.0.1/docker-api',
            'http://[::1]:3120/api/config',
            'http://[::ffff:127.0.0.1]/secret',
            'http://169.254.169.254/latest/meta-data/',
            'http://10.0.0.1/router',
            'http://192.168.1.1/admin',
            'http://localhost:3120/api/health',
            'http://2130706433/decimal-loopback'
        ];
        for (const target of ssrfTargets) {
            const r = await fetch(`${baseUrl}/api/image-proxy?url=${encodeURIComponent(target)}`);
            assert.equal(r.status, 403, `SSRF target must be rejected with 403: ${target}`);
        }
        assert.equal(isBlockedIpAddress('::ffff:7f00:1'), true);
        assert.equal(isBlockedIpAddress('::ffff:127.0.0.1'), true, 'IPv4-mapped loopback ::ffff:127.0.0.1 must be blocked');
        assert.equal(isBlockedIpAddress('::127.0.0.1'), true, 'IPv4-compatible ::/96 must be blocked');
        assert.equal(isBlockedIpAddress('::ffff:0:127.0.0.1'), true, 'IPv4-translated ::ffff:0:0/96 must be blocked');
        assert.equal(isBlockedIpAddress('::ffff:93.184.216.34'), false, 'Public IPv4-mapped ::ffff:93.184.216.34 must remain allowed');
        assert.equal(isBlockedIpAddress('fec0::1'), true, 'Deprecated site-local fec0::/10 must be blocked');
        assert.equal(isBlockedIpAddress('100::1'), true, 'Discard-only 100::/64 must be blocked');
        assert.equal(isBlockedIpAddress('2001:db8::1'), true, 'Documentation 2001:db8::/32 must be blocked');
        assert.equal(isBlockedIpAddress('100.64.0.1'), true);
        assert.equal(isBlockedIpAddress('64:ff9b::7f00:1'), true, 'NAT64 well-known 64:ff9b::/96 must be blocked');
        assert.equal(isBlockedIpAddress('64:ff9b:1::1'), true, 'NAT64 local 64:ff9b:1::/48 must be blocked');
        assert.equal(isBlockedIpAddress('2002:7f00:1::1'), true, '6to4 2002::/16 must be blocked');
        assert.equal(isBlockedIpAddress('2001:0:4136:e378:8000:63bf:3fff:fdd2'), true, 'Teredo 2001::/32 must be blocked');
        assert.equal(isBlockedIpAddress('2606:4700:4700::1111'), false, 'Public IPv6 must remain allowed');
        assert.equal(isBlockedIpAddress('93.184.216.34'), false);

        // 3c. Redirect hop to 127.0.0.1 blocked before second request is made
        let hopRequests = [];
        const redirectHandler = createImageProxyHandler({
            dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
            httpGet: async (url) => {
                hopRequests.push(url);
                return {
                    status: 302,
                    headers: { location: 'http://127.0.0.1:9999/internal-secret' },
                    data: Buffer.alloc(0)
                };
            }
        });
        const redirRes = createMockRes();
        await new Promise((resolve) => {
            redirectHandler({ query: { url: 'https://cdn.public-news.example/photo.jpg' } }, redirRes, () => resolve());
            setImmediate(resolve);
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(redirRes.statusCode, 403, '302 redirect to 127.0.0.1 must be blocked with 403');
        assert.equal(hopRequests.length, 1, 'Must never execute request to 127.0.0.1 redirect target');

        // 3d. SVG same-origin XSS rejected (415) & spoofed image/jpeg containing <svg> rejected (415)
        const svgHandler = createImageProxyHandler({
            dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
            httpGet: async () => ({
                status: 200,
                headers: { 'content-type': 'image/svg+xml' },
                data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>')
            })
        });
        const svgRes = createMockRes();
        svgHandler({ query: { url: 'https://cdn.public-news.example/evil.svg' } }, svgRes, () => {});
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(svgRes.statusCode, 415, 'image/svg+xml must be rejected');

        const spoofHandler = createImageProxyHandler({
            dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
            httpGet: async () => ({
                status: 200,
                headers: { 'content-type': 'image/jpeg' },
                data: Buffer.from('<svg onload=alert(1)>' + ' '.repeat(120))
            })
        });
        const spoofRes = createMockRes();
        spoofHandler({ query: { url: 'https://cdn.public-news.example/spoof.jpg' } }, spoofRes, () => {});
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(spoofRes.statusCode, 415, 'Spoofed raster MIME with SVG body must be rejected');

        // 3e. Valid raster PNG succeeds with nosniff + CSP sandbox headers, and cache HIT skips live DNS lookup
        let validDnsCalls = 0;
        let validHttpCalls = 0;
        const validHandler = createImageProxyHandler({
            dnsLookup: async () => {
                validDnsCalls++;
                return [{ address: '93.184.216.34', family: 4 }];
            },
            httpGet: async () => {
                validHttpCalls++;
                return {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                    data: VALID_1X1_PNG
                };
            }
        });
        const okRes = createMockRes();
        validHandler({ query: { url: 'https://cdn.public-news.example/ok.png' } }, okRes, () => {});
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(okRes.statusCode, 200);
        assert.equal(okRes.headers['content-type'], 'image/png');
        assert.equal(okRes.headers['x-content-type-options'], 'nosniff');
        assert.equal(okRes.headers['content-security-policy'], "sandbox; default-src 'none'");
        assert.equal(validDnsCalls, 1);
        assert.equal(validHttpCalls, 1);

        // Second request hits cache with ZERO additional live DNS lookups
        const cachedRes = createMockRes();
        validHandler({ query: { url: 'https://cdn.public-news.example/ok.png' } }, cachedRes, () => {});
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(cachedRes.statusCode, 200);
        assert.equal(validDnsCalls, 1, 'Cache HIT must skip live dns.promises.lookup()');
        assert.equal(validHttpCalls, 1, 'Cache HIT must not issue upstream HTTP request');

        // 3e-2. Smart Referer fallback: retries on HTTP 403 hotlink reject, NEVER retries on 404/500/timeout
        const refererHeadersSeen = [];
        const hotlinkHandler = createImageProxyHandler({
            dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
            httpGet: async (_url, reqCfg) => {
                refererHeadersSeen.push(reqCfg.headers?.Referer || null);
                if (reqCfg.headers?.Referer) {
                    const err = new Error('Request failed with status code 403');
                    err.response = { status: 403 };
                    throw err;
                }
                return {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                    data: VALID_1X1_PNG
                };
            }
        });
        const hotlinkRes = createMockRes();
        hotlinkHandler({ query: { url: 'https://cdn.public-news.example/hotlink.png' } }, hotlinkRes, () => {});
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(hotlinkRes.statusCode, 200, 'HTTP 403 hotlink failure should retry without Referer and succeed');
        assert.equal(refererHeadersSeen.length, 2);
        assert.ok(refererHeadersSeen[0] && !refererHeadersSeen[1]);

        for (const [label, makeErr] of [
            ['HTTP 404', () => Object.assign(new Error('Not Found'), { response: { status: 404 } })],
            ['HTTP 500', () => Object.assign(new Error('Server Error'), { response: { status: 500 } })],
            ['Timeout', () => Object.assign(new Error('timeout of 8000ms exceeded'), { code: 'ECONNABORTED' })]
        ]) {
            let calls = 0;
            const noRetryHandler = createImageProxyHandler({
                dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
                httpGet: async () => {
                    calls++;
                    throw makeErr();
                }
            });
            const failRes = createMockRes();
            noRetryHandler({ query: { url: `https://cdn.public-news.example/${encodeURIComponent(label)}.png` } }, failRes, () => {});
            await new Promise((r) => setTimeout(r, 20));
            assert.equal(failRes.statusCode, 502);
            assert.equal(calls, 1, `image-proxy must NOT retry without Referer on ${label}`);
        }

        // 3f. ByteBoundedCache strictly enforces maxBytes ceiling
        const boundedCache = new ByteBoundedCache({ maxBytes: 2048, maxItems: 10, ttl: 60000 });
        boundedCache.set('k1', { buffer: Buffer.alloc(1000) });
        boundedCache.set('k2', { buffer: Buffer.alloc(1000) });
        assert.equal(boundedCache.size(), 2);
        assert.equal(boundedCache.bytes(), 2000);
        boundedCache.set('k3', { buffer: Buffer.alloc(1000) });
        assert.ok(boundedCache.bytes() <= 2048, 'ByteBoundedCache must evict oldest entries to stay within maxBytes');
        assert.equal(boundedCache.get('k1'), null, 'Oldest entry k1 must be evicted');
        assert.ok(boundedCache.get('k3'), 'Newest entry k3 must remain cached');
    });

    it('4. Stability: /api/news/more is strictly read-only, atomic writeJsonFile + corrupt readJsonFile tolerate faults, concurrent sync coalesces, audio SHA cache works, and .dockerignore retains SKILL.md', async () => {
        // 4a. GET /api/news/more called 100 times never mutates stateManager.newsData
        const pool = Array.from({ length: 40 }, (_, i) => ({
            id: `more-${i}`,
            title: `Story ${i}`,
            translatedTitle: `测试新闻 ${i}`,
            url: `https://example.com/story/${i}`,
            region: '国际',
            category: '政经',
            source: { name: 'Reuters' },
            publishedAt: new Date().toISOString(),
            aiCompiled: true
        }));
        stateManager.updateNewsData(pool.slice(0, 10), pool, new Date().toISOString());
        assert.equal(stateManager.get('newsData').length, 10);

        for (let i = 0; i < 100; i++) {
            const res = await fetch(`${baseUrl}/api/news/more?offset=10&limit=100`);
            assert.equal(res.status, 200);
            const data = await res.json();
            assert.equal(data.success, true);
            assert.equal(data.news.length, 30, 'Should slice remaining 30 items and cap limit <= 50');
        }
        assert.equal(stateManager.get('newsData').length, 10, 'GET /api/news/more must NEVER mutate shared newsData');

        // 4b. Atomic writeJsonFile preserves original file on serialization failure & leaves no tmp files
        const atomicPath = path.join(tempDir, 'atomic.json');
        await writeJsonFile(atomicPath, { version: 1, ok: true });
        const circular = {};
        circular.self = circular;
        await assert.rejects(() => writeJsonFile(atomicPath, circular));
        const intact = await readJsonFile(atomicPath);
        assert.deepEqual(intact, { version: 1, ok: true });
        const leftoverTmps = fs.readdirSync(tempDir).filter((f) => f.endsWith('.tmp'));
        assert.equal(leftoverTmps.length, 0);

        // 4c. Corrupt JSON file degrades safely to defaultValue
        const corruptPath = path.join(tempDir, 'corrupt.json');
        fs.writeFileSync(corruptPath, '{"broken": [1, 2,', 'utf8');
        const recovered = await readJsonFile(corruptPath, { fallback: true });
        assert.deepEqual(recovered, { fallback: true });

        // 4d. Concurrent GitHubSyncManager.pullAndApply coalesces identical force pulls without lock race
        let upstreamHits = 0;
        const slowSnapServer = http.createServer((req, res) => {
            upstreamHits++;
            setTimeout(() => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    version: '2.0',
                    publishedAt: new Date().toISOString(),
                    publishedBy: 'concurrency-test',
                    news: [
                        {
                            id: 'conc-1',
                            title: 'Concurrent Sync Test',
                            translatedTitle: '并发同步测试新闻',
                            summary: '用于验证并发同步锁不会竞态解锁的测试条目。',
                            url: 'https://www.reuters.com/world/conc-1',
                            region: '国际',
                            category: '政经',
                            source: { name: 'Reuters' },
                            publishedAt: new Date().toISOString(),
                            aiCompiled: true
                        }
                    ],
                    summaryArticle: {
                        title: '并发测试综述',
                        content: '### 并发测试\n\n单飞锁测试 [NEWS_1]。'
                    }
                }));
            }, 120);
        });
        await new Promise((resolve) => slowSnapServer.listen(0, '127.0.0.1', resolve));
        const slowUrl = `http://127.0.0.1:${slowSnapServer.address().port}/ag-snapshot/latest.json`;
        try {
            const p1 = services.githubSyncManager.pullAndApply({ snapshotUrl: slowUrl, force: true, trigger: 'test-1', awaitAudioSync: false });
            const p2 = services.githubSyncManager.pullAndApply({ snapshotUrl: slowUrl, force: true, trigger: 'test-2', awaitAudioSync: false });
            const p3 = services.githubSyncManager.pullAndApply({ snapshotUrl: slowUrl, force: false, trigger: 'test-3', awaitAudioSync: false });
            const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
            assert.equal(upstreamHits, 1, 'Concurrent identical force pulls must coalesce into a single upstream fetch');
            assert.equal(r1.applied, true);
            assert.equal(r2.applied, true);
            assert.equal(r3.skipped, true);
            assert.equal(r3.reason, 'sync-in-progress');
            assert.equal(services.githubSyncManager.isSyncing, false);
        } finally {
            await new Promise((resolve) => slowSnapServer.close(() => resolve()));
        }

        // 4e. AudioBroadcastService SHA-256 mtime/size cache avoids re-reading disk on every check
        const audioSvc = new AudioBroadcastService(null, stateManager);
        const dummyMp3Path = path.join(tempDir, 'briefing-news.mp3');
        const buf1 = Buffer.alloc(512, 0x41);
        fs.writeFileSync(dummyMp3Path, buf1);
        const sha1 = computeBufferSha256(buf1);
        assert.equal(audioSvc.isLocalAudioFresh({ sha256: sha1 }, dummyMp3Path), true);
        assert.equal(audioSvc._shaCache.size, 1);
        const cachedBefore = audioSvc._shaCache.get(path.resolve(dummyMp3Path));
        assert.equal(audioSvc.isLocalAudioFresh({ sha256: sha1 }, dummyMp3Path), true);
        assert.equal(audioSvc._shaCache.get(path.resolve(dummyMp3Path)), cachedBefore, 'Second check must hit _shaCache');
        // Mutating file size invalidates cache
        const buf2 = Buffer.alloc(640, 0x42);
        fs.writeFileSync(dummyMp3Path, buf2);
        assert.equal(audioSvc.isLocalAudioFresh({ sha256: sha1 }, dummyMp3Path), false);
        assert.equal(audioSvc.isLocalAudioFresh({ sha256: computeBufferSha256(buf2) }, dummyMp3Path), true);

        // 4f. .dockerignore allows Hermes SKILL.md and /api/ai/hermes-skill/SKILL.md returns 200
        const dockerignore = fs.readFileSync(path.join(__dirname, '..', '.dockerignore'), 'utf8');
        const mdIdx = dockerignore.indexOf('*.md');
        const allowIdx = dockerignore.indexOf('!integrations/hermes-skill/corefeed-news/SKILL.md');
        assert.ok(mdIdx >= 0 && allowIdx > mdIdx, '.dockerignore must re-include SKILL.md after *.md');
        assert.ok(dockerignore.includes('config/voices'), '.dockerignore should exclude TTS voice samples');

        const skillRes = await fetch(`${baseUrl}/api/ai/hermes-skill/SKILL.md`);
        assert.equal(skillRes.status, 200);
        const skillText = await skillRes.text();
        assert.ok(skillText.includes('corefeed-news'));
    });

    it('5. Async gzip compression weak ETag, API version parity, audio Cache-Control, errorHandler/rateLimiter bounds & circular-safe logger', async () => {
        // 5a. Async compression converts strong ETag ("...") -> weak ETag (W/"...") per RFC 9110
        const compServer = http.createServer((req, res) => {
            compressionMiddleware(req, res, () => {
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.setHeader('ETag', '"strong-etag-123"');
                res.end(JSON.stringify({ payload: 'x'.repeat(2048) }));
            });
        });
        await new Promise((resolve) => compServer.listen(0, '127.0.0.1', resolve));
        try {
            const compResp = await new Promise((resolve, reject) => {
                http.get(
                    `http://127.0.0.1:${compServer.address().port}/`,
                    { headers: { 'Accept-Encoding': 'gzip' } },
                    (res) => {
                        const chunks = [];
                        res.on('data', (c) => chunks.push(c));
                        res.on('end', () => resolve({
                            statusCode: res.statusCode,
                            headers: res.headers,
                            body: Buffer.concat(chunks)
                        }));
                    }
                ).on('error', reject);
            });
            assert.equal(compResp.statusCode, 200);
            assert.equal(compResp.headers['content-encoding'], 'gzip');
            assert.equal(compResp.headers.etag, 'W/"strong-etag-123"', 'Gzipped response must convert strong ETag to weak ETag');
            const inflated = JSON.parse(zlib.gunzipSync(compResp.body).toString('utf8'));
            assert.equal(inflated.payload.length, 2048);
        } finally {
            await new Promise((resolve) => compServer.close(() => resolve()));
        }

        // 5b. /api/status and /api/latest-data report unified APP_VERSION from package.json
        const [statusRes, latestRes] = await Promise.all([
            fetch(`${baseUrl}/api/status`),
            fetch(`${baseUrl}/api/latest-data`)
        ]);
        const statusJson = await statusRes.json();
        const latestJson = await latestRes.json();
        assert.equal(statusJson.version, pkg.version, '/api/status version must match package.json');
        assert.equal(latestJson.data.meta.version, pkg.version, '/api/latest-data version must match package.json');

        // 5c. /api/audio/:track Cache-Control: immutable when ?v= present, no-cache when absent
        const audioDir = config.storage.audioDir;
        const newsMp3Path = path.join(audioDir, 'briefing-news.mp3');
        const prevMp3 = fs.existsSync(newsMp3Path) ? fs.readFileSync(newsMp3Path) : null;
        try {
            fs.mkdirSync(audioDir, { recursive: true });
            fs.writeFileSync(newsMp3Path, Buffer.alloc(128, 0x49));
            const unversionedAudio = await fetch(`${baseUrl}/api/audio/news.mp3`);
            assert.equal(unversionedAudio.status, 200);
            assert.equal(unversionedAudio.headers.get('cache-control'), 'no-cache');

            const versionedAudio = await fetch(`${baseUrl}/api/audio/news.mp3?v=abc123`);
            assert.equal(versionedAudio.status, 200);
            assert.equal(versionedAudio.headers.get('cache-control'), 'public, max-age=86400, immutable');
        } finally {
            if (prevMp3 !== null) fs.writeFileSync(newsMp3Path, prevMp3);
            else if (fs.existsSync(newsMp3Path)) fs.unlinkSync(newsMp3Path);
        }

        // 5d. errorHandler delegates to next(err) when headersSent is true; rateLimiter caps keys & uses Unix epoch seconds
        let delegatedErr = null;
        errorHandler(
            new Error('late stream error'),
            { url: '/test', method: 'GET', get: () => '' },
            { headersSent: true, status: () => { throw new Error('must not write after headersSent'); } },
            (err) => { delegatedErr = err; }
        );
        assert.ok(delegatedErr && delegatedErr.message === 'late stream error');

        const limiter = createRateLimiter({ windowMs: 60000, maxRequests: 2, maxKeys: 3 });
        const seenResetHeaders = [];
        for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3', '4.4.4.4']) {
            const headersSet = {};
            limiter(
                { ip },
                { set: (obj) => Object.assign(headersSet, obj) },
                () => {}
            );
            seenResetHeaders.push(headersSet['X-RateLimit-Reset']);
        }
        assert.ok(seenResetHeaders.every((v) => /^\d{10,}$/.test(String(v))), 'X-RateLimit-Reset must be a Unix epoch seconds string');

        // 5e. Logger normalizes LOG_LEVEL, handles circular objects safely, and respects LOG_TO_CONSOLE=false
        assert.equal(logger.normalizeLogLevel('WARN'), 'warn');
        assert.equal(logger.normalizeLogLevel('INVALID_LEVEL'), 'info');
        const circ = { name: 'node' };
        circ.self = circ;
        const formatted = logger.formatMessage('info', 'TEST', 'circular check', circ);
        assert.ok(formatted.includes('[Circular]'));

        const prevLogToConsole = process.env.LOG_TO_CONSOLE;
        try {
            process.env.LOG_TO_CONSOLE = 'false';
            assert.equal(logger.shouldLog('error'), false, 'LOG_TO_CONSOLE=false must suppress console logging');
        } finally {
            if (prevLogToConsole === undefined) delete process.env.LOG_TO_CONSOLE;
            else process.env.LOG_TO_CONSOLE = prevLogToConsole;
        }
    });

    it('6. Round-2 hardening: DNS-resolving & 302-redirect SSRF blocked in snapshot/audio fetchers, StateManager concurrent saveToFile revision guard, and compression flushHeaders/stream safety', async () => {
        // 6a. validateSnapshotTarget blocks DNS resolving to link-local / private / loopback (even in test mode for non-localhost domains)
        await assert.rejects(
            () => validateSnapshotTarget('http://169.254.169.254.nip.io/latest/meta-data/', {
                dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }]
            }),
            (err) => err.code === 'SSRF_BLOCKED' && err.statusCode === 400
        );
        await assert.rejects(
            () => validateSnapshotTarget('https://rebind.attacker.example/manifest.json', {
                dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }]
            }),
            (err) => err.code === 'SSRF_BLOCKED' && err.statusCode === 400
        );

        // 6b. GitHubSyncManager.fetchRemoteFile blocks DNS-resolving SSRF & 302 redirect to private IP before issuing second request
        let dnsBlockedHttpCalls = 0;
        const ssrfSyncMgr = new GitHubSyncManager(services, null, stateManager, {
            syncStateFile: path.join(tempDir, 'ssrf_sync_state.json'),
            dnsLookup: async (host) => {
                if (host === '169.254.169.254.nip.io') {
                    return [{ address: '169.254.169.254', family: 4 }];
                }
                return [{ address: '93.184.216.34', family: 4 }];
            },
            httpGet: async (url, reqCfg) => {
                dnsBlockedHttpCalls++;
                assert.equal(reqCfg.maxRedirects, 0, 'fetchRemoteFile must disable axios auto-redirects');
                assert.equal(typeof reqCfg.lookup, 'function', 'fetchRemoteFile must pin DNS via lookup callback');
                return {
                    status: 302,
                    headers: { location: 'http://192.168.1.1/admin-secret' },
                    data: ''
                };
            }
        });

        await assert.rejects(
            () => ssrfSyncMgr.fetchRemoteFile('http://169.254.169.254.nip.io/manifest.json', { force: true }),
            (err) => err.code === 'SSRF_BLOCKED' && err.statusCode === 400
        );
        assert.equal(dnsBlockedHttpCalls, 0, 'DNS-blocked snapshot URL must never execute HTTP request');

        await assert.rejects(
            () => ssrfSyncMgr.fetchRemoteFile('https://attacker.example/snap.json', { force: true }),
            (err) => err.code === 'SSRF_BLOCKED' && err.statusCode === 400
        );
        assert.equal(dnsBlockedHttpCalls, 1, '302 redirect to 192.168.1.1 must stop before issuing second HTTP request');

        // Real local HTTP server 302 redirecting to AWS metadata IP is also blocked end-to-end
        const redirSnapServer = http.createServer((_req, res) => {
            res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
            res.end();
        });
        await new Promise((resolve) => redirSnapServer.listen(0, '127.0.0.1', resolve));
        try {
            const realMgr = new GitHubSyncManager(services, null, stateManager, {
                syncStateFile: path.join(tempDir, 'redir_sync_state.json')
            });
            await assert.rejects(
                () => realMgr.fetchRemoteFile(`http://127.0.0.1:${redirSnapServer.address().port}/manifest.json`, { force: true }),
                (err) => err.code === 'SSRF_BLOCKED' && err.statusCode === 400
            );
        } finally {
            await new Promise((resolve) => redirSnapServer.close(() => resolve()));
        }

        // 6c. AudioBroadcastService.ensureLocalAudioFile blocks DNS-resolving SSRF & 302 redirect SSRF
        const audioTempDir = path.join(tempDir, 'audio-ssrf-test');
        let audioDnsHttpCalls = 0;
        const audioDnsSvc = new AudioBroadcastService(null, null, {
            dataDir: audioTempDir,
            dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
            httpGet: async () => {
                audioDnsHttpCalls++;
                return { status: 200, headers: {}, data: Buffer.alloc(256, 0x49) };
            }
        });
        const blockedAudioPath1 = await audioDnsSvc.ensureLocalAudioFile('news', {
            bundle: {
                tracks: {
                    news: {
                        fileName: 'briefing-news.mp3',
                        rawUrl: 'https://169.254.169.254.nip.io/briefing-news.mp3'
                    }
                }
            }
        });
        assert.equal(blockedAudioPath1, null);
        assert.equal(audioDnsHttpCalls, 0, 'Audio fetcher must never send HTTP request when DNS resolves to private IP');

        let audioRedirHttpCalls = 0;
        const audioRedirSvc = new AudioBroadcastService(null, null, {
            dataDir: audioTempDir,
            dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
            httpGet: async (_url, reqCfg) => {
                audioRedirHttpCalls++;
                assert.equal(reqCfg.maxRedirects, 0, 'Audio fetcher must disable axios auto-redirects');
                assert.equal(typeof reqCfg.lookup, 'function', 'Audio fetcher must pass pinned lookup callback');
                return {
                    status: 302,
                    headers: { location: 'http://192.168.1.1/briefing-news.mp3' },
                    data: Buffer.alloc(0)
                };
            }
        });
        const blockedAudioPath2 = await audioRedirSvc.ensureLocalAudioFile('news', {
            bundle: {
                tracks: {
                    news: {
                        fileName: 'briefing-news.mp3',
                        rawUrl: 'https://attacker-audio.example/briefing-news.mp3'
                    }
                }
            }
        });
        assert.equal(blockedAudioPath2, null);
        assert.equal(audioRedirHttpCalls, 1, 'Audio fetcher must block 302 redirect to private IP before hop 2');

        // 6d. StateManager concurrent mutation while saveToFile() is in flight preserves _dirty=true
        const raceStatePath = path.join(tempDir, 'state_race.json');
        stateManager.updateNewsData([{
            id: 'race-1',
            title: 'Race check',
            translatedTitle: '并发保存脏标记测试',
            url: 'https://example.com/race-1',
            region: '国际',
            category: '科技',
            source: { name: 'Reuters' },
            publishedAt: new Date().toISOString(),
            aiCompiled: true
        }], null, new Date().toISOString());
        stateManager.set('lastPublishedBy', 'writer-v1', false);

        const inflightSave = stateManager.saveToFile(raceStatePath);
        // Mutate state immediately while async writeJsonFile() is still pending
        stateManager.set('lastPublishedBy', 'writer-v2-concurrent', false);
        const firstSaved = await inflightSave;
        assert.equal(firstSaved, true);
        assert.equal(stateManager.isDirty(), true, 'Mutation during in-flight saveToFile() must keep _dirty=true');

        const secondSaved = await stateManager.saveToFile(raceStatePath, { onlyIfDirty: true });
        assert.equal(secondSaved, true, 'Subsequent onlyIfDirty save must persist the newer concurrent mutation');
        assert.equal(stateManager.isDirty(), false);
        const persistedRace = JSON.parse(fs.readFileSync(raceStatePath, 'utf8'));
        assert.equal(persistedRace.lastPublishedBy, 'writer-v2-concurrent');

        // 6e. compressionMiddleware: mid-gzip flushHeaders() falls back to uncompressed body (no raw 1f8b without Content-Encoding), and streaming res.end() returns res
        let streamEndReturnedRes = false;
        const compEdgeServer = http.createServer((req, res) => {
            compressionMiddleware(req, res, () => {
                if (req.url === '/flush-mid-gzip') {
                    res.setHeader('Content-Type', 'application/json; charset=utf-8');
                    const payload = JSON.stringify({ mode: 'flushed', pad: 'a'.repeat(2048) });
                    res.end(payload);
                    res.flushHeaders();
                    return;
                }
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.write('{"stream":true,"chunk1":"' + 'b'.repeat(1200) + '",');
                const endRet = res.end('"chunk2":"' + 'c'.repeat(1200) + '"}');
                streamEndReturnedRes = (endRet === res);
            });
        });
        await new Promise((resolve) => compEdgeServer.listen(0, '127.0.0.1', resolve));
        const compEdgeBase = `http://127.0.0.1:${compEdgeServer.address().port}`;
        const rawReq = (url) => new Promise((resolve, reject) => {
            http.get(url, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks)
                }));
            }).on('error', reject);
        });
        try {
            const flushResp = await rawReq(`${compEdgeBase}/flush-mid-gzip`);
            assert.equal(flushResp.statusCode, 200);
            assert.equal(flushResp.headers['content-encoding'], undefined, 'Flushed headers without gzip must not advertise Content-Encoding');
            assert.notEqual(flushResp.body[0], 0x1f, 'Must NOT emit raw gzip bytes when headers were already flushed uncompressed');
            const parsedFlushed = JSON.parse(flushResp.body.toString('utf8'));
            assert.equal(parsedFlushed.mode, 'flushed');
            assert.equal(parsedFlushed.pad.length, 2048);

            const streamResp = await rawReq(`${compEdgeBase}/stream-end`);
            assert.equal(streamResp.statusCode, 200);
            assert.equal(streamEndReturnedRes, true, 'Streaming res.end() must return res (not gzipStream)');
            assert.equal(streamResp.headers['content-encoding'], 'gzip');
            const parsedStream = JSON.parse(zlib.gunzipSync(streamResp.body).toString('utf8'));
            assert.equal(parsedStream.stream, true);
            assert.equal(parsedStream.chunk1.length, 1200);
            assert.equal(parsedStream.chunk2.length, 1200);
        } finally {
            await new Promise((resolve) => compEdgeServer.close(() => resolve()));
        }
    });
});
