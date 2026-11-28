/**
 * CoreFeed v3.0 — `deploy-router.sh` 软路由一键部署与秒级热更新脚本端到端自动化测试套件
 *
 * 覆盖范围 (10 项跨平台端到端测试，同时兼容 Linux 与 Windows Git Bash/MSYS)：
 *   1. POSIX Shell 语法校验 (`sh -n` / `dash -n`)、纯 LF 换行符校验（零 `\r`，覆盖 `deploy-router.sh` / `docker-entrypoint.sh` / `.gitattributes`）与 Windows PowerShell 免转义一键 SSH 命令契约验证
 *   2. 全新安装 / `.env.example` 默认占位符被旧容器真实环境变量覆盖 + `--rebuild` 构建 `corefeed:3.0` + 只读挂载 (`:ro`) + 日志轮转 + `/api/schedule/config` 与带 `X-Publish-Secret` 的 `/api/agent/pull-github` 实时激活 + `data/settings.json` 保留自定义 `GITHUB_SNAPSHOT_URL`
 *   3. 已有 `.env` 自定义非空配置保留 + 空字段自动回填 + 特殊字符安全写入 + 旧版 `06:00,16:30` 与 `data/settings.json` 原子升级同步（保留自定义 `GITHUB_SNAPSHOT_URL`）
 *   4. 首次部署（无历史容器、`docker inspect` 返回非零退出码）容错与默认配置初始化验证
 *   5. 健康检查失败自动回滚（恢复上一版本 `server.js` 与 `public/js/main.js` 宿主代码树 + 清理损坏新文件 + `docker rename corefeed-prev corefeed` + `docker start corefeed`）
 *   6. 依赖清单 (`package-lock.json`) SHA-256 变更自动触发 `docker build`（不传 `--rebuild`），未变更时跳过重建 + 清理已删旧源码文件
 *   7. 自定义 `UPDATE_TIMES` 与 `COREFEED_REPO` 完整保留不被覆写，且 `--reset-schedule` 显式重置回默认调度
 *   8. `docker run` 失败在 `set -e` 下触发完整回滚（恢复 `.code-prev` 并重启 `corefeed-prev`）
 *   9. `docker build` 失败不破坏正在运行的旧容器与线上宿主 `server.js` / `public/js/main.js`（暂存目录构建隔离）
 *  10. `pull_github_snapshot` 在 `curl` / `wget` / `docker exec` 下安全携带 `X-Publish-Secret`（含 `PUBLISH_API_KEY` 回退），且所有本地回环探测携带 `--noproxy '*'` / `--no-proxy` 免疫宿主 `http_proxy`
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const ROOT_DIR = path.resolve(__dirname, '..');
const DEPLOY_SCRIPT = path.join(ROOT_DIR, 'deploy-router.sh');
const ENTRYPOINT_SCRIPT = path.join(ROOT_DIR, 'docker-entrypoint.sh');
const GITATTRIBUTES_PATH = path.join(ROOT_DIR, '.gitattributes');
const README_PATH = path.join(ROOT_DIR, 'README.md');
const ENV_EXAMPLE_PATH = path.join(ROOT_DIR, '.env.example');

function canExecuteShell(candidate) {
    if (!candidate) return false;
    try {
        const res = spawnSync(candidate, ['-c', ':'], { stdio: 'ignore', timeout: 5000 });
        return !res.error && res.status === 0;
    } catch (_) {
        return false;
    }
}

function resolvePosixShell() {
    if (process.platform !== 'win32') {
        if (fs.existsSync('/bin/sh') && canExecuteShell('/bin/sh')) {
            return '/bin/sh';
        }
        return 'sh';
    }

    const candidates = [];
    if (process.env.POSIX_SH) {
        candidates.push(process.env.POSIX_SH);
    }

    const programFilesDirs = [
        process.env.ProgramFiles,
        process.env['ProgramFiles(x86)'],
        'C:\\Program Files',
        'C:\\Program Files (x86)'
    ].filter(Boolean);

    for (const base of programFilesDirs) {
        candidates.push(path.join(base, 'Git', 'usr', 'bin', 'sh.exe'));
        candidates.push(path.join(base, 'Git', 'bin', 'sh.exe'));
    }

    if (process.env.LOCALAPPDATA) {
        candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'usr', 'bin', 'sh.exe'));
        candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'sh.exe'));
    }

    try {
        const whereRes = spawnSync('where', ['sh'], { encoding: 'utf8', timeout: 5000 });
        if (!whereRes.error && whereRes.status === 0 && whereRes.stdout) {
            for (const rawLine of whereRes.stdout.split(/\r?\n/)) {
                const line = rawLine.trim();
                if (line) candidates.push(line);
            }
        }
    } catch (_) {
        // Ignore if `where` is unavailable
    }

    const seen = new Set();
    for (const candidate of candidates) {
        const normalized = path.normalize(candidate);
        const key = normalized.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        if (fs.existsSync(normalized) && canExecuteShell(normalized)) {
            return normalized;
        }
    }

    throw new Error('Unable to locate a POSIX shell (sh / Git for Windows sh.exe)');
}

function resolveDashShell(posixShell) {
    if (process.platform !== 'win32') {
        return canExecuteShell('dash') ? 'dash' : null;
    }

    const candidates = [];
    if (posixShell) {
        const shDir = path.dirname(posixShell);
        candidates.push(path.join(shDir, 'dash.exe'));
        candidates.push(path.join(shDir, '..', 'usr', 'bin', 'dash.exe'));
        candidates.push(path.join(shDir, '..', 'bin', 'dash.exe'));
    }
    candidates.push('C:\\Program Files\\Git\\usr\\bin\\dash.exe');
    candidates.push('C:\\Program Files (x86)\\Git\\usr\\bin\\dash.exe');

    for (const candidate of candidates) {
        const normalized = path.resolve(candidate);
        if (fs.existsSync(normalized) && canExecuteShell(normalized)) {
            return normalized;
        }
    }
    return null;
}

function toPosixPath(filePath) {
    if (process.platform !== 'win32') return filePath;
    const normalized = path.resolve(filePath).replace(/\\/g, '/');
    const driveMatch = normalized.match(/^([A-Za-z]):\/(.*)$/);
    if (driveMatch) {
        return `/${driveMatch[1].toLowerCase()}/${driveMatch[2]}`;
    }
    return normalized;
}

function buildPosixTestEnv(posixShell, binDir, extraEnv = {}) {
    const env = { ...process.env };
    let existingPath = '';
    for (const key of Object.keys(env)) {
        if (key.toLowerCase() === 'path') {
            if (!existingPath && env[key]) existingPath = env[key];
            delete env[key];
        }
    }

    const pathEntries = [binDir];
    if (process.platform === 'win32') {
        const shDir = path.dirname(posixShell);
        const gitRoot = shDir.toLowerCase().endsWith(path.join('usr', 'bin').toLowerCase())
            ? path.resolve(shDir, '..', '..')
            : path.resolve(shDir, '..');
        for (const dir of [
            path.join(gitRoot, 'usr', 'bin'),
            path.join(gitRoot, 'mingw64', 'bin'),
            shDir,
            path.dirname(process.execPath)
        ]) {
            if (fs.existsSync(dir)) pathEntries.push(dir);
        }
    }
    if (existingPath) {
        pathEntries.push(existingPath);
    }

    env.PATH = pathEntries.join(path.delimiter);
    return { ...env, ...extraEnv };
}

function parseDotEnvFile(filePath) {
    const content = fs.readFileSync(filePath, 'utf8');
    const result = {};
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = rawLine.indexOf('=');
        if (eqIdx === -1) continue;
        const key = rawLine.slice(0, eqIdx).trim();
        const val = rawLine.slice(eqIdx + 1);
        result[key] = val;
    }
    return result;
}

function readDockerCommands(logFile) {
    return fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
}

describe('CoreFeed v3.0 — deploy-router.sh End-to-End Tests', () => {
    const posixShell = resolvePosixShell();
    const dashShell = resolveDashShell(posixShell);
    const posixDeployScript = toPosixPath(DEPLOY_SCRIPT);
    const posixEntrypointScript = toPosixPath(ENTRYPOINT_SCRIPT);

    let workspaceDir = '';
    let fixtureTarballPath = '';
    let fixtureTarballV2Path = '';
    let fixtureTarballBrokenPath = '';
    let mockServer = null;
    let mockServerPort = 0;
    let schedulePostRequests = [];
    let pullGithubRequests = [];
    let expectedPublishSecret = null;
    let mockHealthStatusCode = 200;

    async function buildFixtureTarball(name, {
        lockfileContent,
        serverJsContent = '// mock server.js\n',
        mainJsContent = '// fresh main.js\n',
        packageJsonContent = '{"name":"corefeed","version":"3.0.0"}\n',
        extraPublicFile = null,
        extraMiddlewareFile = null
    }) {
        const buildDir = path.join(workspaceDir, `tarball-build-${name}`);
        const repoFolder = path.join(buildDir, 'CoreFeed-main');
        fs.mkdirSync(path.join(repoFolder, 'scripts'), { recursive: true });
        fs.mkdirSync(path.join(repoFolder, 'public', 'js'), { recursive: true });
        fs.copyFileSync(ENV_EXAMPLE_PATH, path.join(repoFolder, '.env.example'));
        fs.writeFileSync(path.join(repoFolder, '.dockerignore'), 'node_modules\ndata\nlogs\n', 'utf8');
        fs.writeFileSync(path.join(repoFolder, 'server.js'), serverJsContent, 'utf8');
        fs.writeFileSync(path.join(repoFolder, 'package.json'), packageJsonContent, 'utf8');
        fs.writeFileSync(path.join(repoFolder, 'package-lock.json'), lockfileContent, 'utf8');
        fs.writeFileSync(path.join(repoFolder, 'public', 'js', 'main.js'), mainJsContent, 'utf8');
        if (extraPublicFile) {
            fs.writeFileSync(path.join(repoFolder, 'public', 'js', extraPublicFile), '// extra\n', 'utf8');
        }
        if (extraMiddlewareFile) {
            fs.mkdirSync(path.join(repoFolder, 'middleware'), { recursive: true });
            fs.writeFileSync(path.join(repoFolder, 'middleware', extraMiddlewareFile), '// broken middleware\n', 'utf8');
        }
        const tarballPath = path.join(workspaceDir, `${name}.tar.gz`);
        await execFileAsync('tar', ['-czf', tarballPath, '-C', buildDir, 'CoreFeed-main']);
        return tarballPath;
    }

    async function runDeployScript(args, { binDir, remoteDir, tmpDir, extraEnv = {} }) {
        return execFileAsync(posixShell, [posixDeployScript, ...args], {
            env: buildPosixTestEnv(posixShell, binDir, {
                REMOTE_DIR: toPosixPath(remoteDir),
                TMP_DIR: toPosixPath(tmpDir),
                APP_PORT: String(mockServerPort),
                WAIT_RETRIES: '3',
                WAIT_INTERVAL: '0',
                ...extraEnv
            })
        });
    }

    before(async () => {
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corefeed-deploy-test-'));

        fixtureTarballPath = await buildFixtureTarball('CoreFeed-main', {
            lockfileContent: '{"name":"corefeed","lockfileVersion":3,"packages":{"":{"version":"3.0.0"}}}\n'
        });
        fixtureTarballV2Path = await buildFixtureTarball('CoreFeed-main-v2', {
            lockfileContent: '{"name":"corefeed","lockfileVersion":3,"packages":{"":{"version":"3.0.1"}}}\n'
        });
        fixtureTarballBrokenPath = await buildFixtureTarball('CoreFeed-main-broken', {
            lockfileContent: '{"name":"corefeed","lockfileVersion":3,"packages":{"":{"version":"3.0.0"}}}\n',
            serverJsContent: '// broken v2 server.js\nthrow new Error("boom");\n',
            mainJsContent: '// broken v2 main.js\n',
            packageJsonContent: '{"name":"corefeed","version":"3.0.99-broken"}\n',
            extraPublicFile: 'broken_only_v2.js',
            extraMiddlewareFile: 'broken_middleware.js'
        });

        // Start local HTTP server to serve tarballs, /api/health, /api/schedule/config, and /api/agent/pull-github
        mockServer = http.createServer((req, res) => {
            if (req.method === 'GET' && req.url === '/CoreFeed-main.tar.gz') {
                res.writeHead(200, { 'Content-Type': 'application/gzip' });
                fs.createReadStream(fixtureTarballPath).pipe(res);
                return;
            }
            if (req.method === 'GET' && req.url === '/CoreFeed-main-v2.tar.gz') {
                res.writeHead(200, { 'Content-Type': 'application/gzip' });
                fs.createReadStream(fixtureTarballV2Path).pipe(res);
                return;
            }
            if (req.method === 'GET' && req.url === '/CoreFeed-main-broken.tar.gz') {
                res.writeHead(200, { 'Content-Type': 'application/gzip' });
                fs.createReadStream(fixtureTarballBrokenPath).pipe(res);
                return;
            }
            if (req.method === 'GET' && req.url === '/api/health') {
                res.writeHead(mockHealthStatusCode, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(
                    mockHealthStatusCode === 200
                        ? { status: 'healthy', version: '3.0.0' }
                        : { status: 'unhealthy' }
                ));
                return;
            }
            if (req.method === 'POST' && req.url === '/api/schedule/config') {
                let rawBody = '';
                req.on('data', (chunk) => {
                    rawBody += chunk.toString();
                });
                req.on('end', () => {
                    let parsed = null;
                    try {
                        parsed = JSON.parse(rawBody);
                    } catch (_) {
                        parsed = rawBody;
                    }
                    schedulePostRequests.push({
                        method: req.method,
                        url: req.url,
                        headers: req.headers,
                        body: parsed
                    });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, scheduleTimes: ['08:00', '12:30', '19:30'] }));
                });
                return;
            }
            if (req.method === 'POST' && req.url === '/api/agent/pull-github') {
                let rawBody = '';
                req.on('data', (chunk) => {
                    rawBody += chunk.toString();
                });
                req.on('end', () => {
                    let parsed = null;
                    try {
                        parsed = JSON.parse(rawBody);
                    } catch (_) {
                        parsed = rawBody;
                    }
                    pullGithubRequests.push({
                        method: req.method,
                        url: req.url,
                        headers: req.headers,
                        body: parsed
                    });
                    if (expectedPublishSecret) {
                        const provided = req.headers['x-publish-secret'] || '';
                        if (provided !== expectedPublishSecret) {
                            res.writeHead(401, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: 'Invalid PUBLISH_SECRET' }));
                            return;
                        }
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, skipped: true }));
                });
                return;
            }
            res.writeHead(404);
            res.end('Not found');
        });

        await new Promise((resolve, reject) => {
            mockServer.listen(0, '127.0.0.1', (err) => {
                if (err) return reject(err);
                mockServerPort = mockServer.address().port;
                resolve();
            });
        });
    });

    after(async () => {
        if (mockServer) {
            await new Promise((resolve) => mockServer.close(() => resolve()));
        }
        if (workspaceDir && fs.existsSync(workspaceDir)) {
            fs.rmSync(workspaceDir, { recursive: true, force: true });
        }
    });

    function createMockDocker(binDir, logFile, options = {}) {
        const inspectExitCode = options.inspectExitCode ?? 0;
        const imageExists = options.imageExists ?? true;
        const buildExitCode = options.buildExitCode ?? 0;
        const runExitCode = options.runExitCode ?? 0;
        const containerEnvLines = options.containerEnvLines ?? [
            'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            'NODE_ENV=production',
            'PUBLISH_SECRET=sec-888',
            'GITHUB_SNAPSHOT_URL=https://mirror.example.com/ag-snapshot/latest.json',
            'UPDATE_TIMES=06:00,16:30'
        ];

        const envPayloadFile = path.join(binDir, 'container_env.txt');
        fs.writeFileSync(envPayloadFile, containerEnvLines.join('\n') + '\n', 'utf8');

        const posixLogFile = toPosixPath(logFile);
        const posixEnvPayloadFile = toPosixPath(envPayloadFile);
        const dockerScriptPath = path.join(binDir, 'docker');
        const scriptContent = [
            '#!/bin/sh',
            `printf '%s\\n' "$*" >> "${posixLogFile}"`,
            'if [ "$1" = "inspect" ]; then',
            `  if [ "${inspectExitCode}" != "0" ]; then`,
            `    exit ${inspectExitCode}`,
            '  fi',
            `  cat "${posixEnvPayloadFile}"`,
            '  exit 0',
            'fi',
            'if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then',
            `  if [ "${imageExists ? '1' : '0'}" = "1" ]; then`,
            '    exit 0',
            '  else',
            '    exit 1',
            '  fi',
            'fi',
            'if [ "$1" = "build" ]; then',
            `  exit ${buildExitCode}`,
            'fi',
            'if [ "$1" = "run" ] && [ "$2" = "-d" ]; then',
            `  exit ${runExitCode}`,
            'fi',
            'exit 0',
            ''
        ].join('\n');
        fs.writeFileSync(dockerScriptPath, scriptContent, { mode: 0o755 });
    }

    it('1. POSIX syntax check (sh -n & dash -n), strict LF line endings (zero CR), and PowerShell-safe SSH contract', async () => {
        await execFileAsync(posixShell, ['-n', posixDeployScript]);
        await execFileAsync(posixShell, ['-n', posixEntrypointScript]);
        if (dashShell) {
            await execFileAsync(dashShell, ['-n', posixDeployScript]);
            await execFileAsync(dashShell, ['-n', posixEntrypointScript]);
        }

        // Strict LF line-ending check: zero '\r' (0x0d) bytes
        const deployBytes = fs.readFileSync(DEPLOY_SCRIPT);
        const entrypointBytes = fs.readFileSync(ENTRYPOINT_SCRIPT);
        const gitattributesBytes = fs.readFileSync(GITATTRIBUTES_PATH);
        assert.equal(
            deployBytes.includes(0x0d),
            false,
            'deploy-router.sh must use pure LF line endings (zero CR bytes)'
        );
        assert.equal(
            entrypointBytes.includes(0x0d),
            false,
            'docker-entrypoint.sh must use pure LF line endings (zero CR bytes)'
        );
        assert.equal(
            gitattributesBytes.includes(0x0d),
            false,
            '.gitattributes must use pure LF line endings (zero CR bytes)'
        );

        const scriptText = deployBytes.toString('utf8');
        const readmeText = fs.readFileSync(README_PATH, 'utf8');

        const expectedSshCommand = 'ssh root@<YOUR_SERVER_IP> "wget -qO /tmp/deploy-router.sh https://raw.githubusercontent.com/alanhsun/CoreFeed/main/deploy-router.sh && sh /tmp/deploy-router.sh --rebuild && rm -f /tmp/deploy-router.sh"';
        assert.ok(
            scriptText.includes(expectedSshCommand),
            'deploy-router.sh header must document the PowerShell-safe one-click SSH command'
        );
        assert.ok(
            readmeText.includes(expectedSshCommand),
            'README.md must document the PowerShell-safe one-click SSH command'
        );

        const innerRemoteCmd = expectedSshCommand.match(/"([^"]+)"/)[1];
        assert.equal(innerRemoteCmd.includes('"'), false, 'Remote SSH command must not contain nested double quotes');
        assert.equal(innerRemoteCmd.includes("'"), false, 'Remote SSH command must not contain single quotes');
        assert.equal(innerRemoteCmd.includes(','), false, 'Remote SSH command must not contain commas that break PowerShell');
        assert.equal(innerRemoteCmd.includes('$'), false, 'Remote SSH command must not contain $ variables/subshells');
        assert.equal(innerRemoteCmd.includes('\\'), false, 'Remote SSH command must not contain backslashes');
    });

    it('2. Fresh install overrides .env.example placeholders, builds corefeed:3.0 on --rebuild, mounts code :ro with log rotation, and posts /api/schedule/config', async () => {
        mockHealthStatusCode = 200;
        schedulePostRequests = [];
        pullGithubRequests = [];
        expectedPublishSecret = 'sec-888';
        const caseDir = path.join(workspaceDir, 'case2');
        const remoteDir = path.join(caseDir, 'opt-corefeed');
        const tmpDir = path.join(caseDir, 'tmp');
        const binDir = path.join(caseDir, 'bin');
        const dockerLog = path.join(caseDir, 'docker.log');
        fs.mkdirSync(binDir, { recursive: true });

        createMockDocker(binDir, dockerLog, {
            inspectExitCode: 0,
            imageExists: true,
            containerEnvLines: [
                'PUBLISH_SECRET=sec-888',
                'GITHUB_SNAPSHOT_URL=https://mirror.example.com/ag-snapshot/latest.json',
                'UPDATE_TIMES=06:00,16:30'
            ]
        });

        await runDeployScript(['--rebuild'], {
            binDir,
            remoteDir,
            tmpDir,
            extraEnv: {
                TARBALL_URL: `http://127.0.0.1:${mockServerPort}/CoreFeed-main.tar.gz`
            }
        });

        // Verify docker inspect happened BEFORE container rename/removal and build ran on --rebuild
        const dockerCommands = readDockerCommands(dockerLog);
        const inspectIdx = dockerCommands.findIndex((line) => line.startsWith('inspect corefeed'));
        const renameIdx = dockerCommands.findIndex((line) => line === 'rename corefeed corefeed-prev');
        const rmPrevIdx = dockerCommands.findIndex((line) => line === 'rm -f corefeed-prev');
        const buildIdx = dockerCommands.findIndex((line) => line.startsWith('build -t corefeed:3.0'));
        const runIdx = dockerCommands.findIndex((line) => line.startsWith('run -d --name corefeed'));

        assert.ok(inspectIdx !== -1, 'docker inspect corefeed should be executed');
        assert.ok(renameIdx !== -1, 'prior container should be renamed to corefeed-prev before starting new container');
        assert.ok(rmPrevIdx !== -1, 'corefeed-prev should be cleaned up after health check succeeds');
        assert.ok(inspectIdx < renameIdx && renameIdx < runIdx && runIdx < rmPrevIdx, 'lifecycle order must be inspect -> rename -> run -> rm prev');
        assert.ok(buildIdx !== -1, 'docker build should default to corefeed:3.0 and run when --rebuild is passed');

        // Verify hardened docker run flags: :ro code mounts, rw data/logs, package.json:ro, log rotation, corefeed:3.0
        const runCmd = dockerCommands[runIdx];
        assert.ok(runCmd.endsWith(' corefeed:3.0'), 'docker run must default to corefeed:3.0 image');
        assert.ok(runCmd.includes('--log-opt max-size=10m'), 'docker run must configure log rotation max-size=10m');
        assert.ok(runCmd.includes('--log-opt max-file=3'), 'docker run must configure log rotation max-file=3');
        assert.ok(runCmd.includes('/data:/app/data ') && !runCmd.includes('/data:/app/data:ro'), 'data volume must remain read-write');
        assert.ok(runCmd.includes('/logs:/app/logs ') && !runCmd.includes('/logs:/app/logs:ro'), 'logs volume must remain read-write');
        for (const roTarget of [
            '/public:/app/public:ro',
            '/views:/app/views:ro',
            '/services:/app/services:ro',
            '/config:/app/config:ro',
            '/routes:/app/routes:ro',
            '/middleware:/app/middleware:ro',
            '/utils:/app/utils:ro',
            '/scripts:/app/scripts:ro',
            '/integrations:/app/integrations:ro',
            '/server.js:/app/server.js:ro',
            '/package.json:/app/package.json:ro'
        ]) {
            assert.ok(runCmd.includes(roTarget), `docker run must mount ${roTarget}`);
        }
        assert.equal(fs.existsSync(path.join(remoteDir, '.code-prev')), false, '.code-prev backup directory must be removed after healthy deploy');

        // Verify .env values
        const envMap = parseDotEnvFile(path.join(remoteDir, '.env'));
        assert.equal(envMap.AI_API_KEY, undefined);
        assert.equal(envMap.AI_BASE_URL, undefined);
        assert.equal(envMap.AI_MODEL, undefined);
        assert.equal(envMap.PUBLISH_SECRET, 'sec-888');
        assert.equal(envMap.AUTO_UPDATE_ENABLED, 'true');
        assert.equal(envMap.UPDATE_TIMES, '08:00,12:30,19:30');
        assert.equal(envMap.SCHEDULE_TIMEZONE, 'Asia/Shanghai');
        assert.equal(envMap.GITHUB_SYNC_ENABLED, 'true');
        assert.equal(envMap.GITHUB_SYNC_INTERVAL_MINUTES, '60');
        assert.equal(envMap.GITHUB_SNAPSHOT_URL, 'https://mirror.example.com/ag-snapshot/latest.json');

        // Verify data/settings.json & .deps.sha256 were created/synced cleanly
        const settings = JSON.parse(fs.readFileSync(path.join(remoteDir, 'data', 'settings.json'), 'utf8'));
        assert.equal(settings.AUTO_UPDATE_ENABLED, true);
        assert.equal(settings.UPDATE_TIMES, '08:00,12:30,19:30');
        assert.deepEqual(settings.scheduleTimes, ['08:00', '12:30', '19:30']);
        assert.equal(settings.timezone, 'Asia/Shanghai');
        assert.equal(settings.GITHUB_SYNC_ENABLED, true);
        assert.equal(settings.GITHUB_SYNC_INTERVAL_MINUTES, 60);
        assert.equal(settings.GITHUB_SNAPSHOT_URL, 'https://mirror.example.com/ag-snapshot/latest.json');
        assert.ok(fs.existsSync(path.join(remoteDir, 'data', '.deps.sha256')), 'data/.deps.sha256 should be persisted after build');

        // Verify live POST /api/schedule/config & authenticated POST /api/agent/pull-github were called
        assert.equal(schedulePostRequests.length, 1);
        assert.deepEqual(schedulePostRequests[0].body, {
            enabled: true,
            updateTimes: '08:00,12:30,19:30'
        });
        assert.equal(pullGithubRequests.length, 1, 'pull_github_snapshot should succeed with X-Publish-Secret');
        assert.equal(pullGithubRequests[0].headers['x-publish-secret'], 'sec-888');
    });

    it('3. Existing .env preserves non-empty custom values, backfills empty keys with special chars, and upgrades legacy 06:00,16:30 schedule', async () => {
        mockHealthStatusCode = 200;
        schedulePostRequests = [];
        pullGithubRequests = [];
        expectedPublishSecret = 'pub-sec/key&999|xyz=1?abc';
        const caseDir = path.join(workspaceDir, 'case3');
        const remoteDir = path.join(caseDir, 'opt-corefeed');
        const tmpDir = path.join(caseDir, 'tmp');
        const binDir = path.join(caseDir, 'bin');
        const dockerLog = path.join(caseDir, 'docker.log');
        fs.mkdirSync(path.join(remoteDir, 'data'), { recursive: true });
        fs.mkdirSync(binDir, { recursive: true });

        fs.writeFileSync(
            path.join(remoteDir, '.env'),
            [
                'PORT=3120',
                'PUBLISH_SECRET=',
                'GITHUB_SNAPSHOT_URL=https://custom.mirror.example/ag-snapshot/latest.json',
                'GITHUB_SYNC_INTERVAL_MINUTES=5',
                'AUTO_UPDATE_ENABLED=false',
                'UPDATE_TIMES=06:00,16:30',
                'SCHEDULE_TIMEZONE=UTC'
            ].join('\n') + '\n',
            'utf8'
        );

        fs.writeFileSync(
            path.join(remoteDir, 'data', 'settings.json'),
            JSON.stringify({
                CLIENT_ID: 'keep-router-node-id',
                AUTO_UPDATE_ENABLED: false,
                UPDATE_TIMES: '06:00,16:30',
                scheduleTimes: ['06:00', '16:30'],
                GITHUB_SYNC_INTERVAL_MINUTES: 15,
                timezone: 'UTC'
            }, null, 2),
            'utf8'
        );

        createMockDocker(binDir, dockerLog, {
            inspectExitCode: 0,
            imageExists: true,
            containerEnvLines: [
                'GITHUB_SNAPSHOT_URL=https://container.override.example/latest.json?x=1&y=2',
                'PUBLISH_API_KEY=pub-sec/key&999|xyz=1?abc'
            ]
        });

        await runDeployScript([], {
            binDir,
            remoteDir,
            tmpDir,
            extraEnv: {
                TARBALL_URL: `http://127.0.0.1:${mockServerPort}/CoreFeed-main.tar.gz`
            }
        });

        const envMap = parseDotEnvFile(path.join(remoteDir, '.env'));
        assert.equal(envMap.GITHUB_SNAPSHOT_URL, 'https://custom.mirror.example/ag-snapshot/latest.json');
        assert.equal(envMap.GITHUB_SYNC_ENABLED, 'true');
        assert.equal(envMap.GITHUB_SYNC_INTERVAL_MINUTES, '60');
        assert.equal(envMap.PUBLISH_SECRET, 'pub-sec/key&999|xyz=1?abc');
        assert.equal(envMap.AUTO_UPDATE_ENABLED, 'true');
        assert.equal(envMap.UPDATE_TIMES, '08:00,12:30,19:30');
        assert.equal(envMap.SCHEDULE_TIMEZONE, 'Asia/Shanghai');

        const dockerCommands = readDockerCommands(dockerLog);
        assert.equal(
            dockerCommands.some((line) => line.startsWith('build -t')),
            false,
            'Hot update without --rebuild should skip docker build when image exists'
        );

        const settings = JSON.parse(fs.readFileSync(path.join(remoteDir, 'data', 'settings.json'), 'utf8'));
        assert.equal(settings.CLIENT_ID, 'keep-router-node-id');
        assert.equal(settings.AUTO_UPDATE_ENABLED, true);
        assert.equal(settings.UPDATE_TIMES, '08:00,12:30,19:30');
        assert.deepEqual(settings.scheduleTimes, ['08:00', '12:30', '19:30']);
        assert.equal(settings.SCHEDULE_TIMEZONE, 'Asia/Shanghai');
        assert.equal(settings.GITHUB_SYNC_INTERVAL_MINUTES, 60);
        assert.equal(settings.GITHUB_SNAPSHOT_URL, 'https://custom.mirror.example/ag-snapshot/latest.json');
        const straySettingsTmp = fs.readdirSync(path.join(remoteDir, 'data')).filter((f) => f.startsWith('settings.json.tmp'));
        assert.deepEqual(straySettingsTmp, [], 'Atomic settings.json write must not leave stray temp files');
        assert.equal(schedulePostRequests.length, 1);
        assert.equal(pullGithubRequests.length, 1);
        assert.equal(pullGithubRequests[0].headers['x-publish-secret'], 'pub-sec/key&999|xyz=1?abc');
    });

    it('4. First-time deployment succeeds cleanly when no prior container exists (docker inspect exits 1)', async () => {
        mockHealthStatusCode = 200;
        schedulePostRequests = [];
        pullGithubRequests = [];
        expectedPublishSecret = null;
        const caseDir = path.join(workspaceDir, 'case4');
        const remoteDir = path.join(caseDir, 'opt-corefeed');
        const tmpDir = path.join(caseDir, 'tmp');
        const binDir = path.join(caseDir, 'bin');
        const dockerLog = path.join(caseDir, 'docker.log');
        fs.mkdirSync(binDir, { recursive: true });

        createMockDocker(binDir, dockerLog, {
            inspectExitCode: 1,
            imageExists: false,
            containerEnvLines: []
        });

        await runDeployScript([], {
            binDir,
            remoteDir,
            tmpDir,
            extraEnv: {
                TARBALL_URL: `http://127.0.0.1:${mockServerPort}/CoreFeed-main.tar.gz`
            }
        });

        const envMap = parseDotEnvFile(path.join(remoteDir, '.env'));
        assert.equal(envMap.AUTO_UPDATE_ENABLED, 'true');
        assert.equal(envMap.UPDATE_TIMES, '08:00,12:30,19:30');
        assert.equal(envMap.SCHEDULE_TIMEZONE, 'Asia/Shanghai');
        assert.equal(envMap.GITHUB_SYNC_ENABLED, 'true');
        assert.equal(envMap.GITHUB_SYNC_INTERVAL_MINUTES, '60');
        assert.equal(envMap.GITHUB_SNAPSHOT_URL, 'https://raw.githubusercontent.com/alanhsun/CoreFeed/ag-snapshot/manifest.json');

        const dockerCommands = readDockerCommands(dockerLog);
        assert.ok(
            dockerCommands.some((line) => line.startsWith('build -t corefeed:3.0')),
            'docker build should run automatically with corefeed:3.0 when image does not exist yet'
        );
        assert.equal(schedulePostRequests.length, 1);
        assert.equal(pullGithubRequests.length, 1);
        assert.equal(pullGithubRequests[0].headers['x-publish-secret'], undefined);
        const settings = JSON.parse(fs.readFileSync(path.join(remoteDir, 'data', 'settings.json'), 'utf8'));
        assert.equal(settings.GITHUB_SNAPSHOT_URL, 'https://raw.githubusercontent.com/alanhsun/CoreFeed/ag-snapshot/manifest.json');
    });

    it('5. Health check failure restores previous host code tree (server.js & public/js/main.js), rolls back container, and exits non-zero', async () => {
        mockHealthStatusCode = 500;
        schedulePostRequests = [];
        pullGithubRequests = [];
        expectedPublishSecret = null;
        const caseDir = path.join(workspaceDir, 'case5');
        const remoteDir = path.join(caseDir, 'opt-corefeed');
        const tmpDir = path.join(caseDir, 'tmp');
        const binDir = path.join(caseDir, 'bin');
        const dockerLog = path.join(caseDir, 'docker.log');
        fs.mkdirSync(path.join(remoteDir, 'public', 'js'), { recursive: true });
        fs.mkdirSync(path.join(remoteDir, 'data'), { recursive: true });
        fs.mkdirSync(binDir, { recursive: true });

        // Seed existing working v1 code tree and user data prior to the broken v2 deployment
        const prevServerContent = '// v1 working server.js\n';
        const prevMainJsContent = '// v1 working main.js\n';
        const prevPackageJson = '{"name":"corefeed","version":"3.0.0-working-prev"}\n';
        fs.writeFileSync(path.join(remoteDir, 'server.js'), prevServerContent, 'utf8');
        fs.writeFileSync(path.join(remoteDir, 'public', 'js', 'main.js'), prevMainJsContent, 'utf8');
        fs.writeFileSync(path.join(remoteDir, 'package.json'), prevPackageJson, 'utf8');
        fs.writeFileSync(path.join(remoteDir, 'data', 'keep_rollback.json'), '{"keep":true}\n', 'utf8');

        createMockDocker(binDir, dockerLog, {
            inspectExitCode: 0,
            imageExists: true,
            containerEnvLines: ['PUBLISH_SECRET=sec-rollback']
        });

        let failedError = null;
        try {
            await runDeployScript([], {
                binDir,
                remoteDir,
                tmpDir,
                extraEnv: {
                    TARBALL_URL: `http://127.0.0.1:${mockServerPort}/CoreFeed-main-broken.tar.gz`,
                    WAIT_RETRIES: '2'
                }
            });
        } catch (err) {
            failedError = err;
        } finally {
            mockHealthStatusCode = 200;
        }

        assert.ok(failedError, 'deploy-router.sh must exit non-zero when health check fails');
        const dockerCommands = readDockerCommands(dockerLog);
        assert.ok(dockerCommands.includes('rename corefeed corefeed-prev'), 'Must preserve old container as corefeed-prev');
        assert.ok(dockerCommands.some((line) => line.startsWith('logs --tail 30 corefeed')), 'Must print failed container logs');
        assert.ok(dockerCommands.includes('rm -f corefeed'), 'Must remove unhealthy new container');
        assert.ok(dockerCommands.includes('rename corefeed-prev corefeed'), 'Must rename corefeed-prev back to corefeed');
        assert.ok(dockerCommands.includes('start corefeed'), 'Must restart rolled-back corefeed container');
        assert.equal(schedulePostRequests.length, 0, 'Must not post schedule config after failed startup');

        // Verify real host code-tree rollback restored previous v1 files and removed broken v2 artifacts
        assert.equal(
            fs.readFileSync(path.join(remoteDir, 'server.js'), 'utf8'),
            prevServerContent,
            'Rollback must restore previous working server.js (not leave broken v2 on disk)'
        );
        assert.equal(
            fs.readFileSync(path.join(remoteDir, 'public', 'js', 'main.js'), 'utf8'),
            prevMainJsContent,
            'Rollback must restore previous working public/js/main.js (not leave broken v2 on disk)'
        );
        assert.equal(
            fs.readFileSync(path.join(remoteDir, 'package.json'), 'utf8'),
            prevPackageJson,
            'Rollback must restore previous package.json'
        );
        assert.equal(
            fs.existsSync(path.join(remoteDir, 'public', 'js', 'broken_only_v2.js')),
            false,
            'Rollback must clean newly introduced broken v2 files in code dirs'
        );
        assert.equal(
            fs.existsSync(path.join(remoteDir, 'middleware', 'broken_middleware.js')),
            false,
            'Rollback must clean newly introduced broken v2 directories'
        );
        assert.equal(
            fs.existsSync(path.join(remoteDir, '.code-prev')),
            false,
            'Rollback must clean temporary .code-prev backup directory before exiting'
        );
        assert.equal(
            fs.existsSync(path.join(remoteDir, 'data', 'keep_rollback.json')),
            true,
            'Rollback must never delete persistent user files under data/'
        );
    });

    it('6. Lockfile SHA-256 change auto-triggers docker build without --rebuild, skips on unchanged lockfile, and cleans deleted code files', async () => {
        mockHealthStatusCode = 200;
        const caseDir = path.join(workspaceDir, 'case6');
        const remoteDir = path.join(caseDir, 'opt-corefeed');
        const tmpDir = path.join(caseDir, 'tmp');
        const binDir = path.join(caseDir, 'bin');
        const dockerLog = path.join(caseDir, 'docker.log');
        fs.mkdirSync(path.join(remoteDir, 'public', 'js'), { recursive: true });
        fs.mkdirSync(path.join(remoteDir, 'data'), { recursive: true });
        fs.mkdirSync(binDir, { recursive: true });

        // Plant a stale legacy JS file in public/js and a persistent user data file in data/
        const staleFile = path.join(remoteDir, 'public', 'js', 'obsolete_legacy.js');
        const userDataFile = path.join(remoteDir, 'data', 'keep_me.json');
        fs.writeFileSync(staleFile, '// stale\n', 'utf8');
        fs.writeFileSync(userDataFile, '{"ok":true}\n', 'utf8');

        createMockDocker(binDir, dockerLog, {
            inspectExitCode: 0,
            imageExists: true,
            containerEnvLines: []
        });

        // Run 1: establishes baseline .deps.sha256 without rebuilding (image exists)
        await runDeployScript([], {
            binDir,
            remoteDir,
            tmpDir,
            extraEnv: {
                TARBALL_URL: `http://127.0.0.1:${mockServerPort}/CoreFeed-main.tar.gz`,
                WAIT_RETRIES: '2'
            }
        });

        assert.equal(fs.existsSync(staleFile), false, 'Deleted legacy code files in public/ must be cleaned up');
        assert.equal(fs.existsSync(userDataFile), true, 'User files in data/ must NEVER be deleted');
        assert.equal(fs.existsSync(path.join(remoteDir, '.code-prev')), false, '.code-prev must be cleaned up after success');
        const hash1 = fs.readFileSync(path.join(remoteDir, 'data', '.deps.sha256'), 'utf8').trim();
        assert.ok(hash1.length >= 8);

        // Run 2: tarball v2 changes package-lock.json -> MUST auto-trigger docker build without --rebuild
        fs.writeFileSync(dockerLog, '', 'utf8');
        await runDeployScript([], {
            binDir,
            remoteDir,
            tmpDir,
            extraEnv: {
                TARBALL_URL: `http://127.0.0.1:${mockServerPort}/CoreFeed-main-v2.tar.gz`,
                WAIT_RETRIES: '2'
            }
        });

        const run2Cmds = readDockerCommands(dockerLog);
        assert.ok(
            run2Cmds.some((line) => line.startsWith('build -t corefeed:3.0')),
            'Changing package-lock.json must automatically trigger docker build with corefeed:3.0 without --rebuild'
        );
        const hash2 = fs.readFileSync(path.join(remoteDir, 'data', '.deps.sha256'), 'utf8').trim();
        assert.notEqual(hash2, hash1, 'data/.deps.sha256 must update to new lockfile hash');

        // Run 3: same v2 tarball again -> MUST skip docker build
        fs.writeFileSync(dockerLog, '', 'utf8');
        await runDeployScript([], {
            binDir,
            remoteDir,
            tmpDir,
            extraEnv: {
                TARBALL_URL: `http://127.0.0.1:${mockServerPort}/CoreFeed-main-v2.tar.gz`,
                WAIT_RETRIES: '2'
            }
        });

        const run3Cmds = readDockerCommands(dockerLog);
        assert.equal(
            run3Cmds.some((line) => line.startsWith('build -t')),
            false,
            'Unchanged lockfile on subsequent run must skip docker build'
        );
    });

    it('7. Custom UPDATE_TIMES & COREFEED_REPO are preserved across hot updates, while --reset-schedule resets defaults', async () => {
        mockHealthStatusCode = 200;
        schedulePostRequests = [];
        const caseDir = path.join(workspaceDir, 'case7');
        const remoteDir = path.join(caseDir, 'opt-corefeed');
        const tmpDir = path.join(caseDir, 'tmp');
        const binDir = path.join(caseDir, 'bin');
        const dockerLog = path.join(caseDir, 'docker.log');
        fs.mkdirSync(path.join(remoteDir, 'data'), { recursive: true });
        fs.mkdirSync(binDir, { recursive: true });

        fs.writeFileSync(
            path.join(remoteDir, '.env'),
            [
                'PORT=3120',
                'AUTO_UPDATE_ENABLED=false',
                'UPDATE_TIMES=07:30,13:00,20:00',
                'SCHEDULE_TIMEZONE=UTC'
            ].join('\n') + '\n',
            'utf8'
        );

        createMockDocker(binDir, dockerLog, {
            inspectExitCode: 0,
            imageExists: true,
            containerEnvLines: []
        });

        await runDeployScript([], {
            binDir,
            remoteDir,
            tmpDir,
            extraEnv: {
                COREFEED_REPO: 'forkuser/CoreFeed',
                TARBALL_URL: `http://127.0.0.1:${mockServerPort}/CoreFeed-main.tar.gz`,
                WAIT_RETRIES: '2'
            }
        });

        let envMap = parseDotEnvFile(path.join(remoteDir, '.env'));
        assert.equal(envMap.UPDATE_TIMES, '07:30,13:00,20:00', 'Custom UPDATE_TIMES must be preserved');
        assert.equal(envMap.AUTO_UPDATE_ENABLED, 'false', 'Custom AUTO_UPDATE_ENABLED must be preserved');
        assert.equal(envMap.SCHEDULE_TIMEZONE, 'UTC', 'Custom SCHEDULE_TIMEZONE must be preserved');
        assert.equal(envMap.COREFEED_REPO, 'forkuser/CoreFeed', 'Custom COREFEED_REPO must be persisted');
        assert.equal(envMap.GITHUB_SNAPSHOT_URL, 'https://raw.githubusercontent.com/forkuser/CoreFeed/ag-snapshot/manifest.json');
        assert.deepEqual(schedulePostRequests[0].body, {
            enabled: false,
            updateTimes: '07:30,13:00,20:00'
        });

        // Passing --reset-schedule resets schedule to 08:00,12:30,19:30 Asia/Shanghai enabled=true
        schedulePostRequests = [];
        await runDeployScript(['--reset-schedule'], {
            binDir,
            remoteDir,
            tmpDir,
            extraEnv: {
                COREFEED_REPO: 'forkuser/CoreFeed',
                TARBALL_URL: `http://127.0.0.1:${mockServerPort}/CoreFeed-main.tar.gz`,
                WAIT_RETRIES: '2'
            }
        });

        envMap = parseDotEnvFile(path.join(remoteDir, '.env'));
        assert.equal(envMap.UPDATE_TIMES, '08:00,12:30,19:30');
        assert.equal(envMap.AUTO_UPDATE_ENABLED, 'true');
        assert.equal(envMap.SCHEDULE_TIMEZONE, 'Asia/Shanghai');
        assert.deepEqual(schedulePostRequests[0].body, {
            enabled: true,
            updateTimes: '08:00,12:30,19:30'
        });
    });

    it('8. docker run failure under set -e triggers full rollback (restores .code-prev and restarts previous container)', async () => {
        mockHealthStatusCode = 200;
        schedulePostRequests = [];
        pullGithubRequests = [];
        expectedPublishSecret = null;
        const caseDir = path.join(workspaceDir, 'case8');
        const remoteDir = path.join(caseDir, 'opt-corefeed');
        const tmpDir = path.join(caseDir, 'tmp');
        const binDir = path.join(caseDir, 'bin');
        const dockerLog = path.join(caseDir, 'docker.log');
        fs.mkdirSync(path.join(remoteDir, 'public', 'js'), { recursive: true });
        fs.mkdirSync(path.join(remoteDir, 'data'), { recursive: true });
        fs.mkdirSync(binDir, { recursive: true });

        const prevServerContent = '// v1 working before docker run failure\n';
        const prevMainJsContent = '// v1 main.js before docker run failure\n';
        const prevPackageJson = '{"name":"corefeed","version":"3.0.0-run-prev"}\n';
        fs.writeFileSync(path.join(remoteDir, 'server.js'), prevServerContent, 'utf8');
        fs.writeFileSync(path.join(remoteDir, 'public', 'js', 'main.js'), prevMainJsContent, 'utf8');
        fs.writeFileSync(path.join(remoteDir, 'package.json'), prevPackageJson, 'utf8');
        fs.writeFileSync(path.join(remoteDir, 'data', 'keep_run_rollback.json'), '{"keep":true}\n', 'utf8');

        createMockDocker(binDir, dockerLog, {
            inspectExitCode: 0,
            imageExists: true,
            runExitCode: 125,
            containerEnvLines: ['PUBLISH_SECRET=sec-run-fail']
        });

        let failedError = null;
        try {
            await runDeployScript([], {
                binDir,
                remoteDir,
                tmpDir,
                extraEnv: {
                    TARBALL_URL: `http://127.0.0.1:${mockServerPort}/CoreFeed-main-broken.tar.gz`,
                    WAIT_RETRIES: '2'
                }
            });
        } catch (err) {
            failedError = err;
        }

        assert.ok(failedError, 'deploy-router.sh must exit non-zero when docker run fails');
        const dockerCommands = readDockerCommands(dockerLog);
        assert.ok(dockerCommands.includes('stop corefeed'), 'Must stop old container before switch');
        assert.ok(dockerCommands.includes('rename corefeed corefeed-prev'), 'Must rename old container to corefeed-prev');
        assert.ok(dockerCommands.some((line) => line.startsWith('run -d --name corefeed')), 'Must attempt docker run');
        assert.ok(dockerCommands.includes('rm -f corefeed'), 'Must clean up any partially created container on run failure');
        assert.ok(dockerCommands.includes('rename corefeed-prev corefeed'), 'Must rename corefeed-prev back to corefeed on run failure');
        assert.ok(dockerCommands.includes('start corefeed'), 'Must restart rolled-back container on run failure');
        assert.equal(schedulePostRequests.length, 0);
        assert.equal(pullGithubRequests.length, 0);

        assert.equal(fs.readFileSync(path.join(remoteDir, 'server.js'), 'utf8'), prevServerContent);
        assert.equal(fs.readFileSync(path.join(remoteDir, 'public', 'js', 'main.js'), 'utf8'), prevMainJsContent);
        assert.equal(fs.readFileSync(path.join(remoteDir, 'package.json'), 'utf8'), prevPackageJson);
        assert.equal(fs.existsSync(path.join(remoteDir, 'public', 'js', 'broken_only_v2.js')), false);
        assert.equal(fs.existsSync(path.join(remoteDir, 'middleware', 'broken_middleware.js')), false);
        assert.equal(fs.existsSync(path.join(remoteDir, '.code-prev')), false);
        assert.equal(fs.existsSync(path.join(remoteDir, 'data', 'keep_run_rollback.json')), true);
    });

    it('9. docker build failure builds from staging dir and leaves live server.js, code dirs, and running container 100% untouched', async () => {
        mockHealthStatusCode = 200;
        schedulePostRequests = [];
        pullGithubRequests = [];
        expectedPublishSecret = null;
        const caseDir = path.join(workspaceDir, 'case9');
        const remoteDir = path.join(caseDir, 'opt-corefeed');
        const tmpDir = path.join(caseDir, 'tmp');
        const binDir = path.join(caseDir, 'bin');
        const dockerLog = path.join(caseDir, 'docker.log');
        fs.mkdirSync(path.join(remoteDir, 'public', 'js'), { recursive: true });
        fs.mkdirSync(path.join(remoteDir, 'data'), { recursive: true });
        fs.mkdirSync(binDir, { recursive: true });

        const liveServerContent = '// live v1 server.js must remain untouched during docker build\n';
        const liveMainJsContent = '// live v1 main.js must remain untouched during docker build\n';
        fs.writeFileSync(path.join(remoteDir, 'server.js'), liveServerContent, 'utf8');
        fs.writeFileSync(path.join(remoteDir, 'public', 'js', 'main.js'), liveMainJsContent, 'utf8');

        createMockDocker(binDir, dockerLog, {
            inspectExitCode: 0,
            imageExists: true,
            buildExitCode: 1,
            containerEnvLines: ['PUBLISH_SECRET=sec-build-fail']
        });

        let failedError = null;
        try {
            await runDeployScript(['--rebuild'], {
                binDir,
                remoteDir,
                tmpDir,
                extraEnv: {
                    TARBALL_URL: `http://127.0.0.1:${mockServerPort}/CoreFeed-main-broken.tar.gz`,
                    WAIT_RETRIES: '2'
                }
            });
        } catch (err) {
            failedError = err;
        }

        assert.ok(failedError, 'deploy-router.sh must exit non-zero when docker build fails');
        const dockerCommands = readDockerCommands(dockerLog);
        const buildCmd = dockerCommands.find((line) => line.startsWith('build -t corefeed:3.0 '));
        assert.ok(buildCmd, 'docker build must be invoked');
        assert.equal(buildCmd.endsWith(' .'), false, 'docker build must target staging dir instead of live REMOTE_DIR');
        assert.equal(dockerCommands.some((line) => line.startsWith('stop ')), false, 'Must not stop running container when build fails');
        assert.equal(dockerCommands.some((line) => line.startsWith('rename ')), false, 'Must not rename running container when build fails');
        assert.equal(dockerCommands.some((line) => line.startsWith('run -d')), false, 'Must not start new container when build fails');

        assert.equal(fs.readFileSync(path.join(remoteDir, 'server.js'), 'utf8'), liveServerContent, 'Live server.js must never be overwritten before docker build succeeds');
        assert.equal(fs.readFileSync(path.join(remoteDir, 'public', 'js', 'main.js'), 'utf8'), liveMainJsContent, 'Live public/js/main.js must never be unlinked before docker build succeeds');
        assert.equal(fs.existsSync(path.join(remoteDir, 'public', 'js', 'broken_only_v2.js')), false);
        assert.equal(fs.existsSync(path.join(remoteDir, '.code-prev')), false);
        const leftoverTmp = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : [];
        assert.deepEqual(leftoverTmp, [], 'Staging directory and tarball must be cleaned up on build failure');
    });

    it('10. Localhost probes use --noproxy/--no-proxy (immune to http_proxy) and pull_github_snapshot sends X-Publish-Secret across curl, wget, and docker exec', async () => {
        mockHealthStatusCode = 200;
        const deployScriptRaw = fs.readFileSync(DEPLOY_SCRIPT, 'utf8');
        assert.ok(deployScriptRaw.includes("curl -fsS --noproxy '*' --connect-timeout 3 --max-time 5 \"$_health_url\""), 'check_health curl must pass --noproxy');
        assert.ok(deployScriptRaw.includes('wget --no-proxy -qO- -T 5 "$_health_url"'), 'check_health wget must pass --no-proxy');
        assert.ok(deployScriptRaw.includes("curl -fsS --noproxy '*' -X POST \"$_url\""), 'POST curl probes must pass --noproxy');
        assert.ok(deployScriptRaw.includes('wget --no-proxy -qO- --header="X-Requested-With: CoreFeed-WebUI"'), 'POST wget probes must pass --no-proxy');

        const localSrcDir = path.join(workspaceDir, 'tarball-build-CoreFeed-main', 'CoreFeed-main');
        const realCurlProbe = spawnSync(posixShell, ['-c', 'command -v curl'], {
            env: buildPosixTestEnv(posixShell, os.tmpdir()),
            encoding: 'utf8'
        });
        const realCurlPath = (realCurlProbe.stdout || '').trim();
        assert.ok(realCurlPath, 'curl binary must be available in test environment');

        // 10a. Real curl under poisoned http_proxy + PUBLISH_API_KEY fallback
        schedulePostRequests = [];
        pullGithubRequests = [];
        expectedPublishSecret = 'fallback-api-key-777';
        const case10aDir = path.join(workspaceDir, 'case10a');
        const remote10a = path.join(case10aDir, 'opt-corefeed');
        const tmp10a = path.join(case10aDir, 'tmp');
        const bin10a = path.join(case10aDir, 'bin');
        const dockerLog10a = path.join(case10aDir, 'docker.log');
        const curlLog10a = path.join(case10aDir, 'curl.log');
        fs.mkdirSync(path.join(remote10a, 'data'), { recursive: true });
        fs.mkdirSync(bin10a, { recursive: true });
        fs.writeFileSync(
            path.join(remote10a, '.env'),
            'PORT=3120\nPUBLISH_SECRET=\nPUBLISH_API_KEY=fallback-api-key-777\n',
            'utf8'
        );
        createMockDocker(bin10a, dockerLog10a, { inspectExitCode: 0, imageExists: true, containerEnvLines: [] });
        fs.writeFileSync(
            path.join(bin10a, 'curl'),
            [
                '#!/bin/sh',
                `printf '%s\\n' "$*" >> "${toPosixPath(curlLog10a)}"`,
                `exec "${realCurlPath}" "$@"`
            ].join('\n') + '\n',
            { mode: 0o755 }
        );

        await runDeployScript([], {
            binDir: bin10a,
            remoteDir: remote10a,
            tmpDir: tmp10a,
            extraEnv: {
                LOCAL_SRC_DIR: toPosixPath(localSrcDir),
                http_proxy: 'http://127.0.0.1:1',
                HTTP_PROXY: 'http://127.0.0.1:1',
                WAIT_RETRIES: '2'
            }
        });

        const curlLines = fs.readFileSync(curlLog10a, 'utf8').trim().split(/\r?\n/).filter(Boolean);
        assert.ok(curlLines.length >= 3, 'curl must be invoked for health, schedule, and pull-github');
        for (const line of curlLines) {
            assert.ok(line.includes('--noproxy *'), `Every localhost curl call must include --noproxy '*': ${line}`);
        }
        assert.equal(schedulePostRequests.length, 1);
        assert.equal(pullGithubRequests.length, 1);
        assert.equal(pullGithubRequests[0].headers['x-publish-secret'], 'fallback-api-key-777');

        // 10b. wget fallback for POST endpoints sends --no-proxy and X-Publish-Secret
        schedulePostRequests = [];
        pullGithubRequests = [];
        expectedPublishSecret = 'wget-secret-555';
        const case10bDir = path.join(workspaceDir, 'case10b');
        const remote10b = path.join(case10bDir, 'opt-corefeed');
        const tmp10b = path.join(case10bDir, 'tmp');
        const bin10b = path.join(case10bDir, 'bin');
        const dockerLog10b = path.join(case10bDir, 'docker.log');
        const wgetLog10b = path.join(case10bDir, 'wget.log');
        fs.mkdirSync(path.join(remote10b, 'data'), { recursive: true });
        fs.mkdirSync(bin10b, { recursive: true });
        fs.writeFileSync(
            path.join(remote10b, '.env'),
            'PORT=3120\nPUBLISH_SECRET=wget-secret-555\n',
            'utf8'
        );
        createMockDocker(bin10b, dockerLog10b, { inspectExitCode: 0, imageExists: true, containerEnvLines: [] });
        // Wrapper curl passes health check, fails POST so deploy-router.sh falls through to wget
        fs.writeFileSync(
            path.join(bin10b, 'curl'),
            [
                '#!/bin/sh',
                'case "$*" in',
                '  *"/api/health"*) exec "' + realCurlPath + '" "$@" ;;',
                '  *) exit 1 ;;',
                'esac'
            ].join('\n') + '\n',
            { mode: 0o755 }
        );
        // Mock wget records args and forwards HTTP POST using Node so mockServer verifies headers
        const nodePosix = toPosixPath(process.execPath);
        fs.writeFileSync(
            path.join(bin10b, 'wget'),
            [
                '#!/bin/sh',
                `printf '%s\\n' "$*" >> "${toPosixPath(wgetLog10b)}"`,
                `"${nodePosix}" -e '`,
                '  const http = require("http");',
                '  const args = process.argv.slice(1);',
                '  const headers = {};',
                '  let body = "";',
                '  let urlStr = "";',
                '  for (const a of args) {',
                '    if (a.startsWith("--header=")) {',
                '      const h = a.slice("--header=".length);',
                '      const idx = h.indexOf(":");',
                '      if (idx !== -1) headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim();',
                '    } else if (a.startsWith("--post-data=")) {',
                '      body = a.slice("--post-data=".length);',
                '    } else if (a.startsWith("http://")) {',
                '      urlStr = a;',
                '    }',
                '  }',
                '  const req = http.request(urlStr, { method: "POST", headers }, (res) => {',
                '    res.resume();',
                '    res.on("end", () => process.exit(res.statusCode >= 200 && res.statusCode < 300 ? 0 : 1));',
                '  });',
                '  req.on("error", () => process.exit(1));',
                '  req.end(body);',
                "' -- \"$@\""
            ].join('\n') + '\n',
            { mode: 0o755 }
        );

        await runDeployScript([], {
            binDir: bin10b,
            remoteDir: remote10b,
            tmpDir: tmp10b,
            extraEnv: {
                LOCAL_SRC_DIR: toPosixPath(localSrcDir),
                WAIT_RETRIES: '2'
            }
        });

        const wgetLines = fs.readFileSync(wgetLog10b, 'utf8').trim().split(/\r?\n/).filter(Boolean);
        assert.equal(wgetLines.length, 2, 'wget fallback must be called for schedule and pull-github');
        for (const line of wgetLines) {
            assert.ok(line.includes('--no-proxy'), `Every localhost wget call must include --no-proxy: ${line}`);
        }
        assert.equal(schedulePostRequests.length, 1);
        assert.equal(pullGithubRequests.length, 1);
        assert.equal(pullGithubRequests[0].headers['x-publish-secret'], 'wget-secret-555');

        // 10c. docker exec fallback passes secret via env var CF_PUBLISH_SECRET (never interpolated into JS code)
        schedulePostRequests = [];
        pullGithubRequests = [];
        expectedPublishSecret = null;
        const case10cDir = path.join(workspaceDir, 'case10c');
        const remote10c = path.join(case10cDir, 'opt-corefeed');
        const tmp10c = path.join(case10cDir, 'tmp');
        const bin10c = path.join(case10cDir, 'bin');
        const dockerLog10c = path.join(case10cDir, 'docker.log');
        fs.mkdirSync(path.join(remote10c, 'data'), { recursive: true });
        fs.mkdirSync(bin10c, { recursive: true });
        fs.writeFileSync(
            path.join(remote10c, '.env'),
            'PORT=3120\nPUBLISH_SECRET=exec-secret-999\n',
            'utf8'
        );
        createMockDocker(bin10c, dockerLog10c, { inspectExitCode: 0, imageExists: true, containerEnvLines: [] });
        fs.writeFileSync(
            path.join(bin10c, 'curl'),
            [
                '#!/bin/sh',
                'case "$*" in',
                '  *"/api/agent/pull-github"*) exit 1 ;;',
                '  *) exec "' + realCurlPath + '" "$@" ;;',
                'esac'
            ].join('\n') + '\n',
            { mode: 0o755 }
        );
        fs.writeFileSync(path.join(bin10c, 'wget'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

        await runDeployScript([], {
            binDir: bin10c,
            remoteDir: remote10c,
            tmpDir: tmp10c,
            extraEnv: {
                LOCAL_SRC_DIR: toPosixPath(localSrcDir),
                WAIT_RETRIES: '2'
            }
        });

        const dockerLog10cRaw = fs.readFileSync(dockerLog10c, 'utf8');
        assert.ok(
            dockerLog10cRaw.includes('exec -e CF_PUBLISH_SECRET=exec-secret-999 corefeed node -e '),
            'docker exec fallback must pass secret via -e CF_PUBLISH_SECRET env var'
        );
        const jsSnippetIdx = dockerLog10cRaw.indexOf('node -e ');
        assert.ok(jsSnippetIdx !== -1);
        const jsSnippetPart = dockerLog10cRaw.slice(jsSnippetIdx);
        assert.ok(jsSnippetPart.includes('process.env.CF_PUBLISH_SECRET'), 'docker exec JS must read process.env.CF_PUBLISH_SECRET');
        assert.equal(jsSnippetPart.includes('exec-secret-999'), false, 'docker exec JS must NEVER interpolate literal secret into code');
    });
});
