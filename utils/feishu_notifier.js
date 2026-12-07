/**
 * CoreFeed v3.0 — 个人飞书语音播报与交互卡片推送引擎 (utils/feishu_notifier.js)
 *
 * 支持双模式推送（零额外 npm 依赖，纯 Node.js + 原生 fetch/FormData）：
 *   1. 飞书开放平台自建应用机器人（首选，私聊直达个人飞书）：
 *      - 环境变量：`FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_RECEIVE_ID`（支持 open_id / email / user_id / union_id / chat_id）
 *      - 自动推送「交互摘要卡片 (`msg_type: interactive`) + 可播放音频附件」：
 *        * `FEISHU_AUDIO_MODE=auto`（默认）：本地有 ffmpeg 时转码 16kHz Opus 并发送原生语音消息 (`msg_type: audio`)，无 ffmpeg 时回退为 MP3 文件 (`msg_type: file`)；
 *        * `FEISHU_AUDIO_MODE=file`：直接上传原始 MP3 (`file_type: stream`, `msg_type: file`)，支持飞书内嵌进度条拖拽与下载；
 *        * `FEISHU_AUDIO_MODE=audio`：强制转码 Opus 语音气泡；
 *        * `FEISHU_AUDIO_MODE=both`：同时发送原生语音气泡 + 可下载 MP3 文件。
 *   2. 飞书自定义群机器人 Webhook（兼容回退）：
 *      - 环境变量：`FEISHU_WEBHOOK_URL`、可选 `FEISHU_WEBHOOK_SECRET`（HMAC-SHA256 签名）
 *      - 推送富文本交互卡片（含全章口播摘要 + CoreFeed 网页电台/音频流直链）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const config = require('../config');
const logger = require('./logger');
const { readJsonFile, writeJsonFile } = require('./helpers');
const {
    AudioBroadcastService,
    VALID_TRACK_KEYS
} = require('../services/audio_broadcast_service');

const TRACK_LABELS = {
    news: '全球要闻精播',
    pulse: '欧美社媒早班车',
    market: '全球市场速览'
};

const DEFAULT_API_BASE = 'https://open.feishu.cn/open-apis';
const DEFAULT_WEB_URL = 'http://10.10.20.10:3120';
const MAX_FEISHU_FILE_BYTES = 30 * 1024 * 1024; // 30MB Feishu IM hard limit

const TRACK_VISUALS = {
    news: {
        emoji: '🎙️',
        template: 'blue',
        hash: '#summary',
        badge: '聚核电台 · 全球要闻精播'
    },
    pulse: {
        emoji: '🌐',
        template: 'purple',
        hash: '#pulse',
        badge: '聚核电台 · 欧美社媒早班车'
    },
    market: {
        emoji: '📊',
        template: 'indigo',
        hash: '#market',
        badge: '聚核电台 · 全球金融市场速览'
    }
};

function inferReceiveIdType(receiveId, explicitType = '') {
    const cleanType = String(explicitType || '').trim().toLowerCase();
    if (['open_id', 'user_id', 'union_id', 'email', 'chat_id'].includes(cleanType)) {
        return cleanType;
    }
    const id = String(receiveId || '').trim();
    if (!id) return 'open_id';
    if (id.includes('@')) return 'email';
    if (id.startsWith('ou_')) return 'open_id';
    if (id.startsWith('oc_')) return 'chat_id';
    if (id.startsWith('on_')) return 'union_id';
    return 'user_id';
}

function resolveFeishuConfig(overrides = {}) {
    const env = process.env;
    const cfg = config.feishu || {};
    const pick = (overrideVal, envVal, cfgVal, fallback = '') => {
        if (overrideVal !== undefined && overrideVal !== null && String(overrideVal).trim() !== '') {
            return String(overrideVal).trim();
        }
        if (envVal !== undefined && envVal !== null && String(envVal).trim() !== '') {
            return String(envVal).trim();
        }
        if (cfgVal !== undefined && cfgVal !== null && String(cfgVal).trim() !== '') {
            return String(cfgVal).trim();
        }
        return fallback;
    };

    const appId = pick(overrides.appId, env.FEISHU_APP_ID, cfg.appId);
    const appSecret = pick(overrides.appSecret, env.FEISHU_APP_SECRET, cfg.appSecret);
    const receiveId = pick(
        overrides.receiveId,
        env.FEISHU_RECEIVE_ID || env.FEISHU_OPEN_ID || env.FEISHU_RECEIVE_EMAIL || env.FEISHU_USER_ID || env.FEISHU_CHAT_ID,
        cfg.receiveId
    );
    const receiveIdType = inferReceiveIdType(
        receiveId,
        pick(overrides.receiveIdType, env.FEISHU_RECEIVE_ID_TYPE, cfg.receiveIdType)
    );
    const webhookUrl = pick(overrides.webhookUrl, env.FEISHU_WEBHOOK_URL, cfg.webhookUrl);
    const webhookSecret = pick(overrides.webhookSecret, env.FEISHU_WEBHOOK_SECRET, cfg.webhookSecret);
    const rawAudioMode = pick(overrides.audioMode, env.FEISHU_AUDIO_MODE, cfg.audioMode, 'auto').toLowerCase();
    const audioMode = ['auto', 'audio', 'file', 'both', 'card_only'].includes(rawAudioMode) ? rawAudioMode : 'auto';
    const webUrl = pick(overrides.webUrl, env.FEISHU_COREFEED_WEB_URL, cfg.webUrl, DEFAULT_WEB_URL).replace(/\/+$/, '');
    const apiBaseUrl = pick(overrides.apiBaseUrl, env.FEISHU_API_BASE_URL, cfg.apiBaseUrl, DEFAULT_API_BASE).replace(/\/+$/, '');

    const rawEnabled = overrides.enabled !== undefined
        ? overrides.enabled
        : (env.FEISHU_ENABLED !== undefined ? env.FEISHU_ENABLED : cfg.enabled);
    const explicitlyDisabled = String(rawEnabled ?? '').trim().toLowerCase() === 'false' || String(rawEnabled ?? '').trim() === '0';

    const hasAppCreds = Boolean(appId && appSecret && receiveId);
    const hasWebhookCreds = Boolean(webhookUrl);
    const channel = hasAppCreds ? 'app' : (hasWebhookCreds ? 'webhook' : 'none');

    return {
        enabled: !explicitlyDisabled && channel !== 'none',
        explicitlyDisabled,
        channel,
        appId,
        appSecret,
        receiveId,
        receiveIdType,
        webhookUrl,
        webhookSecret,
        audioMode,
        webUrl,
        apiBaseUrl,
        timeoutMs: Math.max(5000, Number(overrides.timeoutMs || env.FEISHU_TIMEOUT_MS || 60000))
    };
}

function expandRequestedTracks(modeOrTracks) {
    if (Array.isArray(modeOrTracks) && modeOrTracks.length > 0) {
        const list = [];
        for (const item of modeOrTracks) {
            for (const sub of expandRequestedTracks(item)) {
                if (!list.includes(sub)) list.push(sub);
            }
        }
        return list;
    }
    const raw = String(modeOrTracks || 'all').trim().toLowerCase();
    if (!raw || raw === 'all') return [...VALID_TRACK_KEYS];
    if (raw === 'both') return ['news', 'pulse'];
    if (raw === 'news_market' || raw === 'news+market') return ['news', 'market'];
    const parts = raw.split(/[,+/\s]+/).map(s => s.trim()).filter(Boolean);
    const valid = parts.filter(p => VALID_TRACK_KEYS.includes(p));
    return valid.length > 0 ? [...new Set(valid)] : [...VALID_TRACK_KEYS];
}

function formatDurationMmSs(sec) {
    const total = Math.max(0, Math.round(Number(sec) || 0));
    const mm = String(Math.floor(total / 60)).padStart(2, '0');
    const ss = String(total % 60).padStart(2, '0');
    return `${mm}:${ss}`;
}

function formatShanghaiTime(isoStr) {
    if (!isoStr) return '';
    try {
        const dt = new Date(isoStr);
        if (isNaN(dt.getTime())) return String(isoStr);
        return new Intl.DateTimeFormat('zh-CN', {
            timeZone: 'Asia/Shanghai',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).format(dt);
    } catch (_) {
        return String(isoStr);
    }
}

function formatFileSizeMb(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '—';
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeCardLine(text, maxLen = 220) {
    const cleaned = String(text || '')
        .replace(/\r?\n+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (cleaned.length <= maxLen) return cleaned;
    return cleaned.slice(0, Math.max(1, maxLen - 1)).trim() + '…';
}

function buildTrackFeishuCard(trackKey, trackMeta, options = {}) {
    const vis = TRACK_VISUALS[trackKey] || TRACK_VISUALS.news;
    const webUrl = String(options.webUrl || DEFAULT_WEB_URL).replace(/\/+$/, '');
    const channel = options.channel || 'app';
    const title = String(trackMeta?.title || `${TRACK_LABELS[trackKey] || trackKey} 语音播报`).trim();
    const subtitle = String(trackMeta?.subtitle || '').trim();
    const durationText = formatDurationMmSs(trackMeta?.durationSec);
    const sizeText = formatFileSizeMb(trackMeta?.sizeBytes);
    const updatedText = formatShanghaiTime(trackMeta?.generatedAt || trackMeta?.editionTimestamp);
    const chapters = Array.isArray(trackMeta?.chapters) ? trackMeta.chapters : [];

    const metaLines = [
        `**节目**：${title}`,
        subtitle ? `**主题**：${sanitizeCardLine(subtitle, 140)}` : '',
        `**时长**：\`${durationText}\` ｜ **体积**：\`${sizeText}\`${updatedText ? ` ｜ **生成**：\`${updatedText}\`` : ''}`
    ].filter(Boolean);

    const elements = [
        {
            tag: 'div',
            text: {
                tag: 'lark_md',
                content: metaLines.join('\n')
            }
        },
        { tag: 'hr' }
    ];

    if (chapters.length > 0) {
        const chapterBlocks = [];
        let budget = 2600;
        for (const ch of chapters.slice(0, 6)) {
            const ts = formatDurationMmSs(ch.startSec);
            const spk = ch.speakerLabel || ch.speaker || '';
            const excerpt = sanitizeCardLine(ch.text || '', 260);
            const line = `**[${ts}] ${ch.index || ''}. ${ch.title || '章节'}**${spk ? `（${spk}）` : ''}\n${excerpt}`;
            if (budget - line.length < 0 && chapterBlocks.length > 0) break;
            chapterBlocks.push(line);
            budget -= line.length;
        }
        elements.push({
            tag: 'div',
            text: {
                tag: 'lark_md',
                content: `**📝 播报章节与文字速览**\n\n${chapterBlocks.join('\n\n')}`
            }
        });
        elements.push({ tag: 'hr' });
    }

    const pageUrl = `${webUrl}/${vis.hash}`;
    const audioStreamUrl = `${webUrl}/api/audio/${trackKey}`;
    elements.push({
        tag: 'div',
        text: {
            tag: 'lark_md',
            content: `[🎧 打开聚核网页电台](${pageUrl})　｜　[⬇️ 局域网 MP3 直链](${audioStreamUrl})`
        }
    });

    const footerNote = channel === 'app'
        ? '聚核 CoreFeed 双主播电台 · 完整可播放语音附件已随本条卡片发送'
        : '聚核 CoreFeed 双主播电台 · Webhook 模式仅支持卡片摘要，点击上方链接收听完整音频';
    elements.push({
        tag: 'note',
        elements: [{ tag: 'plain_text', content: footerNote }]
    });

    return {
        config: { wide_screen_mode: true },
        header: {
            template: vis.template,
            title: {
                tag: 'plain_text',
                content: `${vis.emoji} ${vis.badge}`
            }
        },
        elements
    };
}

function findFfmpegBinary() {
    const candidates = [];
    if (process.env.FFMPEG_BIN && String(process.env.FFMPEG_BIN).trim()) {
        candidates.push(String(process.env.FFMPEG_BIN).trim());
    }
    candidates.push(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');

    for (const cmd of candidates) {
        try {
            execFileSync(cmd, ['-version'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
            return cmd;
        } catch (_) {
            // continue probing
        }
    }

    if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
        const wingetDir = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
        if (fs.existsSync(wingetDir)) {
            try {
                for (const entry of fs.readdirSync(wingetDir)) {
                    if (!entry.toLowerCase().includes('ffmpeg')) continue;
                    const pkgRoot = path.join(wingetDir, entry);
                    const stack = [pkgRoot];
                    while (stack.length > 0) {
                        const cur = stack.pop();
                        for (const item of fs.readdirSync(cur, { withFileTypes: true })) {
                            const full = path.join(cur, item.name);
                            if (item.isFile() && item.name.toLowerCase() === 'ffmpeg.exe') {
                                return full;
                            }
                            if (item.isDirectory()) {
                                stack.push(full);
                            }
                        }
                    }
                }
            } catch (_) {
                // ignore scan errors
            }
        }
    }
    return null;
}

function transcodeMp3ToOpus(mp3Path, outOpusPath, ffmpegBin = null) {
    const bin = ffmpegBin || findFfmpegBinary();
    if (!bin) {
        throw new Error('未检测到 ffmpeg 可执行文件，无法转码 Opus 语音');
    }
    execFileSync(
        bin,
        [
            '-y',
            '-hide_banner',
            '-loglevel', 'error',
            '-i', mp3Path,
            '-c:a', 'libopus',
            '-ac', '1',
            '-ar', '16000',
            '-b:a', '24k',
            '-vbr', 'on',
            outOpusPath
        ],
        { stdio: 'pipe', timeout: 120000, windowsHide: true }
    );
    if (!fs.existsSync(outOpusPath) || fs.statSync(outOpusPath).size < 64) {
        throw new Error('ffmpeg 转码 Opus 输出为空');
    }
    return outOpusPath;
}

function computeWebhookSignature(timestampSec, secret) {
    const stringToSign = `${timestampSec}\n${secret}`;
    return crypto.createHmac('sha256', stringToSign).update('').digest('base64');
}

async function fetchJsonWithTimeout(url, init = {}, timeoutMs = 30000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...init, signal: controller.signal });
        const rawText = await res.text();
        let data = null;
        try {
            data = JSON.parse(rawText);
        } catch (_) {
            // keep raw text for error message
        }
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}: ${data?.msg || rawText.slice(0, 240)}`);
        }
        return data;
    } finally {
        clearTimeout(timer);
    }
}

async function getTenantAccessToken(cfg) {
    const url = `${cfg.apiBaseUrl}/auth/v3/tenant_access_token/internal`;
    const data = await fetchJsonWithTimeout(
        url,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
                app_id: cfg.appId,
                app_secret: cfg.appSecret
            })
        },
        cfg.timeoutMs
    );
    if (!data || data.code !== 0 || !data.tenant_access_token) {
        throw new Error(`获取飞书 tenant_access_token 失败: ${data?.msg || JSON.stringify(data)}`);
    }
    return data.tenant_access_token;
}

async function uploadFeishuFile(cfg, token, { filePath, fileName, fileType = 'stream', durationMs = null }) {
    const stat = fs.statSync(filePath);
    if (stat.size <= 0) {
        throw new Error(`待上传音频文件为空: ${filePath}`);
    }
    if (stat.size > MAX_FEISHU_FILE_BYTES) {
        throw new Error(`音频文件超出飞书 30MB 上限 (${(stat.size / 1048576).toFixed(2)} MB): ${fileName}`);
    }

    const bytes = fs.readFileSync(filePath);
    const mime = fileType === 'opus' ? 'audio/ogg' : 'audio/mpeg';
    const form = new FormData();
    form.append('file_type', fileType);
    form.append('file_name', fileName);
    if (durationMs !== null && durationMs !== undefined && Number(durationMs) > 0) {
        form.append('duration', String(Math.round(Number(durationMs))));
    }
    form.append('file', new Blob([bytes], { type: mime }), fileName);

    const url = `${cfg.apiBaseUrl}/im/v1/files`;
    const data = await fetchJsonWithTimeout(
        url,
        {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: form
        },
        Math.max(cfg.timeoutMs, 90000)
    );
    if (!data || data.code !== 0 || !data.data?.file_key) {
        throw new Error(`上传飞书文件失败 (${fileName}): ${data?.msg || JSON.stringify(data)}`);
    }
    return data.data.file_key;
}

async function sendFeishuAppMessage(cfg, token, { msgType, contentObj }) {
    const url = `${cfg.apiBaseUrl}/im/v1/messages?receive_id_type=${encodeURIComponent(cfg.receiveIdType)}`;
    const data = await fetchJsonWithTimeout(
        url,
        {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json; charset=utf-8'
            },
            body: JSON.stringify({
                receive_id: cfg.receiveId,
                msg_type: msgType,
                content: JSON.stringify(contentObj)
            })
        },
        cfg.timeoutMs
    );
    if (!data || data.code !== 0) {
        throw new Error(`发送飞书消息失败 (${msgType}): ${data?.msg || JSON.stringify(data)}`);
    }
    return data.data?.message_id || '';
}

async function sendFeishuWebhookCard(cfg, cardObj) {
    const payload = {
        msg_type: 'interactive',
        card: cardObj
    };
    if (cfg.webhookSecret) {
        const ts = String(Math.floor(Date.now() / 1000));
        payload.timestamp = ts;
        payload.sign = computeWebhookSignature(ts, cfg.webhookSecret);
    }
    const data = await fetchJsonWithTimeout(
        cfg.webhookUrl,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify(payload)
        },
        cfg.timeoutMs
    );
    const statusCode = data?.StatusCode ?? data?.code ?? 0;
    if (statusCode !== 0) {
        throw new Error(`飞书 Webhook 推送失败: ${data?.StatusMessage || data?.msg || JSON.stringify(data)}`);
    }
    return data;
}

function buildSafeAttachmentBaseName(trackKey, trackMeta) {
    const datePart = String(trackMeta?.generatedAt || trackMeta?.editionTimestamp || new Date().toISOString())
        .slice(0, 10)
        .replace(/[^0-9-]/g, '') || 'latest';
    const labelMap = {
        news: '聚核全球要闻精播',
        pulse: '聚核欧美社媒早班车',
        market: '聚核全球金融市场速览'
    };
    return `${datePart}_${labelMap[trackKey] || trackKey}`;
}

async function pushAudioTracksToFeishu(options = {}) {
    const dataDir = path.resolve(options.dataDir || config.storage?.dataDir || path.join(__dirname, '..', 'data'));
    const audioDir = path.join(dataDir, 'audio');
    const stateFile = path.resolve(options.stateFile || path.join(dataDir, 'feishu_push_state.json'));
    const dryRun = Boolean(options.dryRun);
    const force = Boolean(options.force);
    const requestedTracks = expandRequestedTracks(options.tracks || options.mode || 'all');

    const cfg = resolveFeishuConfig(options);
    const audioSvc = new AudioBroadcastService(null, null, { dataDir, audioDir });
    const bundle = await audioSvc.loadLocalBundle();

    if (!bundle || !bundle.tracks || Object.keys(bundle.tracks).length === 0) {
        return {
            ok: true,
            skipped: true,
            reason: 'no-audio-tracks',
            channel: cfg.channel,
            pushed: [],
            skippedTracks: requestedTracks
        };
    }

    const prevState = (await readJsonFile(stateFile, null)) || { tracks: {} };
    if (!prevState.tracks || typeof prevState.tracks !== 'object') {
        prevState.tracks = {};
    }

    const candidates = [];
    const skippedTracks = [];

    for (const tk of requestedTracks) {
        const meta = bundle.tracks[tk];
        if (!meta) {
            skippedTracks.push({ track: tk, reason: 'track-not-present' });
            continue;
        }
        const mp3Path = audioSvc.getTrackAudioPath(tk);
        const hasLocalMp3 = Boolean(mp3Path && fs.existsSync(mp3Path) && fs.statSync(mp3Path).size > 256);
        const fingerprint = String(meta.sha256 || meta.scriptSha256 || `${meta.title}|${meta.generatedAt}`).trim();
        const prev = prevState.tracks[tk];
        if (!force && !dryRun && prev && prev.fingerprint === fingerprint && prev.channel === cfg.channel) {
            skippedTracks.push({ track: tk, reason: 'already-pushed', fingerprint });
            continue;
        }
        candidates.push({
            track: tk,
            meta,
            mp3Path: hasLocalMp3 ? mp3Path : null,
            fingerprint
        });
    }

    if (candidates.length === 0) {
        return {
            ok: true,
            skipped: true,
            reason: 'all-tracks-up-to-date',
            channel: cfg.channel,
            pushed: [],
            skippedTracks
        };
    }

    if (dryRun) {
        const previews = candidates.map((c) => ({
            track: c.track,
            title: c.meta.title,
            durationSec: c.meta.durationSec,
            hasLocalMp3: Boolean(c.mp3Path),
            mp3Path: c.mp3Path,
            audioMode: cfg.audioMode,
            channel: cfg.channel,
            receiveIdType: cfg.channel === 'app' ? cfg.receiveIdType : null,
            card: buildTrackFeishuCard(c.track, c.meta, { webUrl: cfg.webUrl, channel: cfg.channel === 'none' ? 'app' : cfg.channel })
        }));
        return {
            ok: true,
            dryRun: true,
            channel: cfg.channel,
            configured: cfg.enabled,
            audioMode: cfg.audioMode,
            tracks: previews,
            skippedTracks
        };
    }

    if (!cfg.enabled) {
        const reason = cfg.explicitlyDisabled ? 'feishu-disabled' : 'feishu-not-configured';
        logger.info('FEISHU', `跳过飞书语音推送 (${reason})；配置 FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_RECEIVE_ID 或 FEISHU_WEBHOOK_URL 后即可自动推送`);
        return {
            ok: true,
            skipped: true,
            reason,
            channel: cfg.channel,
            pushed: [],
            skippedTracks
        };
    }

    let token = null;
    if (cfg.channel === 'app') {
        token = await getTenantAccessToken(cfg);
    }

    const ffmpegBin = cfg.channel === 'app' && ['auto', 'audio', 'both'].includes(cfg.audioMode)
        ? findFfmpegBinary()
        : null;
    const pushed = [];

    for (const c of candidates) {
        const card = buildTrackFeishuCard(c.track, c.meta, { webUrl: cfg.webUrl, channel: cfg.channel });
        const messageIds = [];
        const sentAttachments = [];

        if (cfg.channel === 'app') {
            const cardMsgId = await sendFeishuAppMessage(cfg, token, {
                msgType: 'interactive',
                contentObj: card
            });
            messageIds.push({ type: 'interactive', messageId: cardMsgId });

            if (c.mp3Path && cfg.audioMode !== 'card_only') {
                const baseName = buildSafeAttachmentBaseName(c.track, c.meta);
                const durationMs = Math.round((Number(c.meta.durationSec) || 0) * 1000);
                const wantAudio = cfg.audioMode === 'audio' || cfg.audioMode === 'both' || (cfg.audioMode === 'auto' && Boolean(ffmpegBin));
                let wantFile = cfg.audioMode === 'file' || cfg.audioMode === 'both' || (cfg.audioMode === 'auto' && !ffmpegBin);

                if (wantAudio) {
                    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-feishu-opus-'));
                    const opusPath = path.join(tmpDir, `${baseName}.opus`);
                    try {
                        transcodeMp3ToOpus(c.mp3Path, opusPath, ffmpegBin);
                        const fileKey = await uploadFeishuFile(cfg, token, {
                            filePath: opusPath,
                            fileName: `${baseName}.opus`,
                            fileType: 'opus',
                            durationMs: durationMs > 0 ? durationMs : null
                        });
                        const audioMsgId = await sendFeishuAppMessage(cfg, token, {
                            msgType: 'audio',
                            contentObj: { file_key: fileKey }
                        });
                        messageIds.push({ type: 'audio', messageId: audioMsgId, fileKey });
                        sentAttachments.push('audio:opus');
                    } catch (opusErr) {
                        if (cfg.audioMode === 'audio') {
                            throw opusErr;
                        }
                        logger.warn('FEISHU', `Opus 语音转码/上传失败，自动回退为 MP3 文件附件: ${opusErr.message}`);
                        wantFile = true;
                    } finally {
                        fs.rmSync(tmpDir, { recursive: true, force: true });
                    }
                }

                if (wantFile) {
                    const fileKey = await uploadFeishuFile(cfg, token, {
                        filePath: c.mp3Path,
                        fileName: `${baseName}.mp3`,
                        fileType: 'stream'
                    });
                    const fileMsgId = await sendFeishuAppMessage(cfg, token, {
                        msgType: 'file',
                        contentObj: { file_key: fileKey }
                    });
                    messageIds.push({ type: 'file', messageId: fileMsgId, fileKey });
                    sentAttachments.push('file:mp3');
                }
            }
        } else {
            await sendFeishuWebhookCard(cfg, card);
            messageIds.push({ type: 'webhook_interactive', messageId: 'ok' });
        }

        prevState.tracks[c.track] = {
            fingerprint: c.fingerprint,
            channel: cfg.channel,
            audioMode: cfg.audioMode,
            title: c.meta.title,
            pushedAt: new Date().toISOString(),
            sentAttachments,
            messageIds
        };
        pushed.push({
            track: c.track,
            title: c.meta.title,
            channel: cfg.channel,
            sentAttachments,
            messageIds
        });
        logger.success('FEISHU', `已推送「${TRACK_LABELS[c.track] || c.track}」至个人飞书 (${cfg.channel}${sentAttachments.length ? ' · ' + sentAttachments.join('+') : ''})`);
    }

    prevState.updatedAt = new Date().toISOString();
    await writeJsonFile(stateFile, prevState);

    return {
        ok: true,
        skipped: false,
        channel: cfg.channel,
        pushed,
        skippedTracks
    };
}

module.exports = {
    inferReceiveIdType,
    resolveFeishuConfig,
    expandRequestedTracks,
    buildTrackFeishuCard,
    findFfmpegBinary,
    transcodeMp3ToOpus,
    computeWebhookSignature,
    pushAudioTracksToFeishu
};
