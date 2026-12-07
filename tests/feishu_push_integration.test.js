process.env.NODE_ENV = 'test';
process.env.NO_PROXY = '127.0.0.1,localhost';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const {
    inferReceiveIdType,
    resolveFeishuConfig,
    expandRequestedTracks,
    buildTrackFeishuCard,
    findFfmpegBinary,
    computeWebhookSignature,
    pushAudioTracksToFeishu
} = require('../utils/feishu_notifier');
const { parseFeishuCliArgs, runFeishuPush } = require('../scripts/ag-feishu-push');

function createRealSilentMp3(outPath, ffmpegBin) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    if (ffmpegBin) {
        execFileSync(
            ffmpegBin,
            ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '1.2', '-c:a', 'libmp3lame', '-b:a', '64k', outPath],
            { stdio: 'ignore', windowsHide: true }
        );
        return true;
    }
    const header = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]);
    fs.writeFileSync(outPath, Buffer.concat([header, Buffer.alloc(1024, 0x55)]));
    return false;
}

function writeSampleAudioBundle(dataDir, ffmpegBin) {
    const audioDir = path.join(dataDir, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });
    const mp3s = {
        news: path.join(audioDir, 'briefing-news.mp3'),
        pulse: path.join(audioDir, 'briefing-pulse.mp3'),
        market: path.join(audioDir, 'briefing-market.mp3')
    };
    const isRealFfmpeg = createRealSilentMp3(mp3s.news, ffmpegBin);
    createRealSilentMp3(mp3s.pulse, ffmpegBin);
    createRealSilentMp3(mp3s.market, ffmpegBin);

    const bundle = {
        version: '1.0',
        updatedAt: '2026-12-08T00:00:00.000Z',
        tracks: {
            news: {
                track: 'news',
                label: '全球要闻精播',
                title: '2026年12月8日早间 · 全球要闻双主播精播',
                subtitle: '林远深度评论 & Serena 重点要闻',
                fileName: 'briefing-news.mp3',
                durationSec: 320.5,
                sizeBytes: fs.statSync(mp3s.news).size,
                sha256: '1111111111111111111111111111111111111111111111111111111111111111',
                generatedAt: '2026-12-08T00:00:00.000Z',
                chapters: [
                    { index: 1, title: '开场导视', speaker: 'Serena', speakerLabel: 'Serena · 要闻主播', startSec: 0, durationSec: 18, text: '各位听众朋友早上好，欢迎收听聚核早间播报。' },
                    { index: 2, title: '全球要闻深度综述', speaker: 'Lin_Yuan', speakerLabel: '林远 · 评论主播', startSec: 18.5, durationSec: 150, text: '聚焦全球央行利率决策与科技半导体产业链变化。' }
                ]
            },
            pulse: {
                track: 'pulse',
                label: '欧美社媒早班车',
                title: '2026-12-08 · 欧美社媒热议双主播观察',
                subtitle: '跨大西洋公共讨论精选',
                fileName: 'briefing-pulse.mp3',
                durationSec: 260.0,
                sizeBytes: fs.statSync(mp3s.pulse).size,
                sha256: '2222222222222222222222222222222222222222222222222222222222222222',
                generatedAt: '2026-12-07T23:25:00.000Z',
                chapters: [
                    { index: 1, title: '跨大西洋总览', speaker: 'Lin_Yuan', speakerLabel: '林远 · 社媒观察', startSec: 0, durationSec: 120, text: '美欧网友围绕 AI 监管与就业展开激烈讨论。' }
                ]
            },
            market: {
                track: 'market',
                label: '全球市场速览',
                title: '2026-12-08 · 全球金融市场双主播速览',
                subtitle: 'RISK-OFF（防守避险主导） (-56.3) · 林远 & Serena',
                fileName: 'briefing-market.mp3',
                durationSec: 195.4,
                sizeBytes: fs.statSync(mp3s.market).size,
                sha256: '3333333333333333333333333333333333333333333333333333333333333333',
                generatedAt: '2026-12-08T00:02:00.000Z',
                chapters: [
                    { index: 1, title: '市场开场导视', speaker: 'Serena', speakerLabel: 'Serena · 市场主播', startSec: 0, durationSec: 20, text: '今天风险偏好雷达位于防守避险区间。' },
                    { index: 2, title: '风险偏好与宏观主线', speaker: 'Lin_Yuan', speakerLabel: '林远 · 宏观评论', startSec: 20.5, durationSec: 95, text: '10年期美债站上5%，费城半导体承压。' }
                ]
            }
        }
    };
    fs.writeFileSync(path.join(dataDir, 'audio_broadcast.json'), JSON.stringify(bundle, null, 2), 'utf8');
    return { bundle, mp3s, isRealFfmpeg };
}

describe('CoreFeed 个人飞书语音播报推送与 Colab 并发等待测试', () => {
    it('1. 接收人 ID 类型推断、频道模式展开、交互卡片拼装与 CLI 参数解析', () => {
        assert.equal(inferReceiveIdType('ou_abc123'), 'open_id');
        assert.equal(inferReceiveIdType('alan.sun@key-cron.com'), 'email');
        assert.equal(inferReceiveIdType('oc_group999'), 'chat_id');
        assert.equal(inferReceiveIdType('on_union11'), 'union_id');
        assert.equal(inferReceiveIdType('u123456'), 'user_id');
        assert.equal(inferReceiveIdType('u123456', 'open_id'), 'open_id');

        assert.deepEqual(expandRequestedTracks('all'), ['news', 'pulse', 'market']);
        assert.deepEqual(expandRequestedTracks('news_market'), ['news', 'market']);
        assert.deepEqual(expandRequestedTracks('both'), ['news', 'pulse']);
        assert.deepEqual(expandRequestedTracks('pulse,market'), ['pulse', 'market']);

        const parsed = parseFeishuCliArgs(['--mode=news_market', '--audio-mode=both', '--dry-run', '--force', '--allow-failure']);
        assert.equal(parsed.mode, 'news_market');
        assert.equal(parsed.audioMode, 'both');
        assert.equal(parsed.dryRun, true);
        assert.equal(parsed.force, true);
        assert.equal(parsed.allowFailure, true);

        const cfgApp = resolveFeishuConfig({ appId: 'cli_test', appSecret: 'sec_test', receiveId: 'alan@example.com' });
        assert.equal(cfgApp.channel, 'app');
        assert.equal(cfgApp.receiveIdType, 'email');
        assert.equal(cfgApp.enabled, true);

        const card = buildTrackFeishuCard('market', {
            title: '2026-12-08 · 全球金融市场双主播速览',
            subtitle: 'RISK-OFF (-56.3)',
            durationSec: 195,
            sizeBytes: 3145728,
            generatedAt: '2026-12-08T00:00:00.000Z',
            chapters: [{ index: 1, title: '宏观主线', speakerLabel: '林远', startSec: 0, text: '高利率与半导体回调。' }]
        }, { webUrl: 'http://10.10.20.10:3120', channel: 'app' });

        assert.ok(card.header.title.content.includes('全球金融市场速览'));
        assert.ok(JSON.stringify(card).includes('http://10.10.20.10:3120/#market'));
        assert.ok(JSON.stringify(card).includes('http://10.10.20.10:3120/api/audio/market'));
    });

    it('2. 飞书开放平台自建应用全链路：token -> 交互卡片 -> Opus 语音气泡 / MP3 文件上传 -> 去重幂等与 --force 重推', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-feishu-app-'));
        const ffmpegBin = findFfmpegBinary();
        const { isRealFfmpeg } = writeSampleAudioBundle(tmpDir, ffmpegBin);

        const requests = [];
        const mockFeishu = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                const bodyBuf = Buffer.concat(chunks);
                const bodyText = bodyBuf.toString('utf8');
                const urlObj = new URL(req.url, 'http://127.0.0.1');
                requests.push({
                    method: req.method,
                    pathname: urlObj.pathname,
                    search: urlObj.search,
                    auth: req.headers.authorization || '',
                    contentType: req.headers['content-type'] || '',
                    bodyText
                });

                res.writeHead(200, { 'Content-Type': 'application/json' });
                if (urlObj.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
                    res.end(JSON.stringify({ code: 0, tenant_access_token: 't-mock-token-123', expire: 7200 }));
                } else if (urlObj.pathname === '/open-apis/im/v1/files') {
                    const isOpus = bodyText.includes('name="file_type"\r\n\r\nopus') || bodyText.includes('name="file_type"\n\nopus');
                    res.end(JSON.stringify({ code: 0, data: { file_key: isOpus ? 'file_v3_opus_key' : 'file_v3_mp3_key' } }));
                } else if (urlObj.pathname === '/open-apis/im/v1/messages') {
                    res.end(JSON.stringify({ code: 0, data: { message_id: `om_msg_${requests.length}` } }));
                } else {
                    res.writeHead(404);
                    res.end(JSON.stringify({ code: 404, msg: 'not found' }));
                }
            });
        });
        await new Promise((resolve) => mockFeishu.listen(0, '127.0.0.1', resolve));
        const apiBaseUrl = `http://127.0.0.1:${mockFeishu.address().port}/open-apis`;

        try {
            // Dry-run preview must not send HTTP requests
            const dry = await pushAudioTracksToFeishu({
                dataDir: tmpDir,
                mode: 'news_market',
                dryRun: true,
                appId: 'cli_demo',
                appSecret: 'sec_demo',
                receiveId: 'ou_personal_alan',
                apiBaseUrl
            });
            assert.equal(dry.ok, true);
            assert.equal(dry.dryRun, true);
            assert.deepEqual(dry.tracks.map(t => t.track), ['news', 'market']);
            assert.equal(requests.length, 0);

            // Real App push (audioMode='both' when ffmpeg exists, else 'file')
            const firstPush = await pushAudioTracksToFeishu({
                dataDir: tmpDir,
                mode: 'news_market',
                audioMode: isRealFfmpeg ? 'both' : 'file',
                appId: 'cli_demo',
                appSecret: 'sec_demo',
                receiveId: 'ou_personal_alan',
                apiBaseUrl
            });
            assert.equal(firstPush.ok, true);
            assert.equal(firstPush.skipped, false);
            assert.equal(firstPush.channel, 'app');
            assert.deepEqual(firstPush.pushed.map(p => p.track), ['news', 'market']);

            const msgReqs = requests.filter(r => r.pathname === '/open-apis/im/v1/messages');
            assert.ok(msgReqs.every(r => r.search === '?receive_id_type=open_id'));
            assert.ok(msgReqs.every(r => r.auth === 'Bearer t-mock-token-123'));
            const msgTypes = msgReqs.map(r => JSON.parse(r.bodyText).msg_type);
            if (isRealFfmpeg) {
                assert.deepEqual(msgTypes, ['interactive', 'audio', 'file', 'interactive', 'audio', 'file']);
            } else {
                assert.deepEqual(msgTypes, ['interactive', 'file', 'interactive', 'file']);
            }

            // Second push without --force must deduplicate cleanly (0 new HTTP calls)
            const countBefore = requests.length;
            const secondPush = await pushAudioTracksToFeishu({
                dataDir: tmpDir,
                mode: 'news_market',
                appId: 'cli_demo',
                appSecret: 'sec_demo',
                receiveId: 'ou_personal_alan',
                apiBaseUrl
            });
            assert.equal(secondPush.ok, true);
            assert.equal(secondPush.skipped, true);
            assert.equal(secondPush.reason, 'all-tracks-up-to-date');
            assert.equal(requests.length, countBefore);

            // Push with --force re-delivers market track
            const forced = await pushAudioTracksToFeishu({
                dataDir: tmpDir,
                mode: 'market',
                audioMode: 'file',
                force: true,
                appId: 'cli_demo',
                appSecret: 'sec_demo',
                receiveId: 'ou_personal_alan',
                apiBaseUrl
            });
            assert.equal(forced.ok, true);
            assert.equal(forced.pushed.length, 1);
            assert.equal(forced.pushed[0].track, 'market');
            assert.deepEqual(forced.pushed[0].sentAttachments, ['file:mp3']);
        } finally {
            await new Promise((resolve) => mockFeishu.close(resolve));
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('3. Webhook 签名回退模式、未配置静默跳过与 --allow-failure 容错验证', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-feishu-hook-'));
        writeSampleAudioBundle(tmpDir, null);

        const received = [];
        const mockHook = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ StatusCode: 0, StatusMessage: 'success' }));
            });
        });
        await new Promise((resolve) => mockHook.listen(0, '127.0.0.1', resolve));
        const webhookUrl = `http://127.0.0.1:${mockHook.address().port}/hook`;

        try {
            // Unconfigured credentials skip gracefully
            const skipped = await pushAudioTracksToFeishu({
                dataDir: tmpDir,
                mode: 'pulse',
                appId: '',
                appSecret: '',
                receiveId: '',
                webhookUrl: ''
            });
            assert.equal(skipped.ok, true);
            assert.equal(skipped.skipped, true);
            assert.equal(skipped.reason, 'feishu-not-configured');

            // Webhook fallback sends signed interactive card
            const secret = 'hook-sec-test';
            const hookRes = await pushAudioTracksToFeishu({
                dataDir: tmpDir,
                mode: 'pulse',
                appId: '',
                appSecret: '',
                receiveId: '',
                webhookUrl,
                webhookSecret: secret
            });
            assert.equal(hookRes.ok, true);
            assert.equal(hookRes.channel, 'webhook');
            assert.equal(received.length, 1);
            assert.equal(received[0].msg_type, 'interactive');
            assert.equal(received[0].sign, computeWebhookSignature(received[0].timestamp, secret));

            // --allow-failure catches broken endpoint cleanly
            const safeFail = await runFeishuPush({
                dataDir: tmpDir,
                mode: 'pulse',
                force: true,
                allowFailure: true,
                webhookUrl: 'http://127.0.0.1:1/unreachable'
            });
            assert.equal(safeFail.ok, false);
            assert.equal(safeFail.allowedFailure, true);
        } finally {
            await new Promise((resolve) => mockHook.close(resolve));
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('4. ag-generate-tts.py 并发等待护栏逻辑校验（检测兄弟 Colab 实例并等待释放）', () => {
        const pyBin = process.platform === 'win32' ? 'python' : 'python3';
        const out = execFileSync(
            pyBin,
            [
                '-c',
                `
import importlib.util, json
spec = importlib.util.spec_from_file_location("ag_generate_tts", "scripts/ag-generate-tts.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
calls = [{"logged_in": True, "paid_balance": 100.0, "active_assignments": 1}, {"logged_in": True, "paid_balance": 100.0, "active_assignments": 0}]
idx = [0]
def fake_status(timeout_sec=60):
    i = min(idx[0], len(calls) - 1)
    idx[0] += 1
    return calls[i]
mod._query_colab_status_json = fake_status
res = mod._check_colab_login_and_balance(wait_colab_sec=5, poll_interval_sec=0)
print(json.dumps({"polls": idx[0], "final_active": res["active_assignments"]}))
                `
            ],
            { cwd: path.join(__dirname, '..'), encoding: 'utf8' }
        );
        const parsed = JSON.parse(out.trim().split(/\r?\n/).pop());
        assert.equal(parsed.polls, 2);
        assert.equal(parsed.final_active, 0);
    });
});
