/**
 * 聚核 CoreFeed v2.0 — 双主播语音播报 (Qwen3-TTS 1.7B) 元数据管理与跨网段音频缓存服务
 *
 * 核心职责：
 *   1. 标准化 `news`（全球要闻双主播精播）与 `pulse`（欧美社媒早班车双主播观察）双音轨元数据及章节时间轴
 *   2. 管理本地 `data/audio_broadcast.json` 与 `data/audio/briefing-{news,pulse}.mp3` 原子读写与 SHA-256 校验
 *   3. 在自托管服务端（软路由 / Docker）从 GitHub `ag-snapshot` 分支（含多镜像回退）自动拉取并缓存 MP3 音频文件，
 *      以便前端 `<audio>` 通过本机 `/api/audio/:track` 获得原生 HTTP Range (`206 Partial Content`) 拖拽定位体验
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const config = require('../config');
const logger = require('../utils/logger');
const { readJsonFile, writeJsonFile } = require('../utils/helpers');
const { getHttpsAgent } = require('../utils/network_config');
const { validateSnapshotTarget, createPinnedLookup } = require('../routes/image_proxy');

const MAX_AUDIO_REDIRECT_HOPS = 3;

const VALID_TRACK_KEYS = ['news', 'pulse', 'market'];
const TRACK_SNAPSHOT_FILENAMES = {
    news: 'briefing-news.mp3',
    pulse: 'briefing-pulse.mp3',
    market: 'briefing-market.mp3'
};
const TRACK_DEFAULT_LABELS = {
    news: '全球要闻播报',
    pulse: '欧美社媒早班车',
    market: '全球市场速览'
};

function computeBufferSha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function computeFileSha256(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
}

function resolveSnapshotRawDirUrl(customSnapshotUrl = null) {
    const defaultRepo = String(process.env.COREFEED_REPO || config.repo || 'alanhsun/CoreFeed').trim().replace(/^\/+|\/+$/g, '') || 'alanhsun/CoreFeed';
    const defaultBranch = String(process.env.AG_GITHUB_BRANCH || config.githubSync?.branch || 'ag-snapshot').trim() || 'ag-snapshot';
    let snapUrl = String(
        customSnapshotUrl ||
        process.env.GITHUB_SNAPSHOT_URL ||
        config.githubSync?.snapshotUrl ||
        config.agent?.githubSnapshotUrl ||
        `https://raw.githubusercontent.com/${defaultRepo}/${encodeURIComponent(defaultBranch)}/manifest.json`
    ).trim();
    if (!snapUrl) return '';

    // 兼容 ghfast.top 等前缀代理，先还原底层 GitHub raw URL 以便后续统一构造多镜像候选
    const proxyUnwrap = snapUrl.match(/^https:\/\/ghfast\.top\/(https:\/\/.+)$/i);
    if (proxyUnwrap) {
        snapUrl = proxyUnwrap[1];
    }

    // 兼容 GitHub Contents API (https://api.github.com/repos/<owner>/<repo>/contents/<path>?ref=<branch>)
    // 统一映射回 canonical raw.githubusercontent.com 目录，防止丢失 ?ref= 分支导致 404
    const apiMatch = snapUrl.match(
        /^https:\/\/api\.github\.com\/repos\/([^/?#]+)\/([^/?#]+)\/contents\/([^?#]*)(?:\?([^#]*))?$/i
    );
    if (apiMatch) {
        const [, owner, repo, relPath, qs = ''] = apiMatch;
        const params = new URLSearchParams(qs);
        const branch = (params.get('ref') || 'ag-snapshot').trim();
        const dirPart = relPath.includes('/') ? relPath.replace(/\/[^/]+$/, '') : '';
        return dirPart
            ? `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(branch)}/${dirPart}`
            : `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(branch)}`;
    }

    return snapUrl.replace(/\/[^/?#]+(?:\?.*)?$/, '');
}

function buildAudioMirrorCandidates(rawFileUrl) {
    const cleanUrl = String(rawFileUrl || '').trim();
    if (!cleanUrl) return [];
    const candidates = [];

    const ghRawMatch = cleanUrl.match(
        /^https:\/\/raw\.githubusercontent\.com\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/([^?#]+)$/
    );
    if (ghRawMatch) {
        const [, owner, repo, branch, filePath] = ghRawMatch;
        const decodedBranch = decodeURIComponent(branch);
        candidates.push({
            url: `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}?ref=${encodeURIComponent(decodedBranch)}`,
            headers: { Accept: 'application/vnd.github.v3.raw' }
        });
        candidates.push({ url: `https://ghfast.top/${cleanUrl}`, headers: {} });
        candidates.push({ url: cleanUrl, headers: {} });
        candidates.push({
            url: `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${encodeURIComponent(decodedBranch)}/${filePath}`,
            headers: {}
        });
    } else {
        candidates.push({ url: cleanUrl, headers: {} });
    }
    return candidates;
}

function normalizeChapter(rawCh, idx) {
    if (!rawCh || typeof rawCh !== 'object') return null;
    const title = String(rawCh.title || `第 ${idx + 1} 节`).trim();
    const text = String(rawCh.text || '').trim();
    if (!title && !text) return null;

    const speaker = String(rawCh.speaker || 'Serena').trim();
    const defaultSpeakerLabel = speaker === 'Lin_Yuan'
        ? '林远 · 深度评论'
        : (speaker === 'Uncle_Fu' ? '傅老师 · 深度评论' : `${speaker} · 要闻主播`);
    const startSec = Math.max(0, Number(Number(rawCh.startSec || 0).toFixed(2)) || 0);
    const durationSec = Math.max(0, Number(Number(rawCh.durationSec || 0).toFixed(2)) || 0);

    return {
        index: Number(rawCh.index) || idx + 1,
        id: String(rawCh.id || `ch-${idx + 1}`).trim(),
        title,
        speaker,
        speakerLabel: String(rawCh.speakerLabel || defaultSpeakerLabel).trim(),
        startSec,
        durationSec,
        text
    };
}

function normalizeVoiceEntry(v) {
    if (!v || typeof v !== 'object') return null;
    const id = String(v.id || '').trim();
    const name = String(v.name || id).trim();
    if (!id && !name) return null;
    return {
        id: id || name,
        name: name || id,
        role: String(v.role || '').trim()
    };
}

function normalizeAudioTrack(rawTrack, trackKey, options = {}) {
    if (!rawTrack || typeof rawTrack !== 'object') return null;
    const key = VALID_TRACK_KEYS.includes(trackKey)
        ? trackKey
        : (VALID_TRACK_KEYS.includes(rawTrack.track) ? rawTrack.track : null);
    if (!key) return null;

    const durationSec = Number(rawTrack.durationSec || 0);
    const sizeBytes = Math.max(0, parseInt(rawTrack.sizeBytes, 10) || 0);
    const title = String(rawTrack.title || '').trim();
    if (!title || (durationSec <= 0 && sizeBytes <= 0)) {
        return null;
    }

    const fileName = TRACK_SNAPSHOT_FILENAMES[key];
    const sha256 = String(rawTrack.sha256 || '').trim().toLowerCase();
    const generatedAt = String(rawTrack.generatedAt || options.updatedAt || new Date().toISOString()).trim();
    const versionToken = sha256 ? sha256.slice(0, 10) : String(new Date(generatedAt).getTime() || Date.now());
    const rawDirUrl = resolveSnapshotRawDirUrl(options.snapshotUrl);

    const chapters = Array.isArray(rawTrack.chapters)
        ? rawTrack.chapters.map((c, i) => normalizeChapter(c, i)).filter(Boolean)
        : [];
    const voices = Array.isArray(rawTrack.voices) && rawTrack.voices.length > 0
        ? rawTrack.voices.map(normalizeVoiceEntry).filter(Boolean)
        : [
            { id: 'Lin_Yuan', name: '林远', role: '深度综述评论' },
            { id: 'Serena', name: 'Serena', role: '重点要闻主播' }
        ];

    return {
        track: key,
        label: String(rawTrack.label || TRACK_DEFAULT_LABELS[key]).trim(),
        title,
        subtitle: String(rawTrack.subtitle || '林远 & Serena 双主播交替播报').trim(),
        issueKey: rawTrack.issueKey ? String(rawTrack.issueKey).trim() : null,
        editionId: rawTrack.editionId ? String(rawTrack.editionId).trim() : null,
        editionTimestamp: rawTrack.editionTimestamp ? String(rawTrack.editionTimestamp).trim() : null,
        scriptSha256: rawTrack.scriptSha256 ? String(rawTrack.scriptSha256).trim().toLowerCase() : null,
        generatedAt,
        fileName,
        audioUrl: `/api/audio/${key}.mp3?v=${encodeURIComponent(versionToken)}`,
        rawUrl: String(rawTrack.rawUrl || (rawDirUrl ? `${rawDirUrl}/${fileName}` : '')).trim(),
        sha256,
        format: String(rawTrack.format || 'mp3').toLowerCase(),
        mimeType: String(rawTrack.mimeType || 'audio/mpeg').trim(),
        sampleRate: parseInt(rawTrack.sampleRate, 10) || 24000,
        bitrateKbps: parseInt(rawTrack.bitrateKbps, 10) || 80,
        sizeBytes,
        durationSec: Number(durationSec.toFixed(2)),
        model: String(rawTrack.model || 'Qwen3-TTS-12Hz-1.7B-CustomVoice (BF16)').trim(),
        voices,
        chapters
    };
}

function normalizeAudioBroadcastBundle(rawInput, options = {}) {
    if (!rawInput || typeof rawInput !== 'object') return null;

    const rawTracksObj = (rawInput.tracks && typeof rawInput.tracks === 'object')
        ? rawInput.tracks
        : (VALID_TRACK_KEYS.includes(rawInput.track) ? { [rawInput.track]: rawInput } : {});

    const trackOpts = {
        ...options,
        updatedAt: options.updatedAt || rawInput.updatedAt || null
    };
    const tracks = {};
    for (const key of VALID_TRACK_KEYS) {
        if (rawTracksObj[key]) {
            const norm = normalizeAudioTrack(rawTracksObj[key], key, trackOpts);
            if (norm) {
                tracks[key] = norm;
            }
        }
    }

    const availableKeys = Object.keys(tracks);
    if (availableKeys.length === 0) {
        return null;
    }

    const latestMs = availableKeys.reduce((acc, k) => {
        const ms = new Date(tracks[k].generatedAt || 0).getTime() || 0;
        return ms > acc ? ms : acc;
    }, 0);

    const updatedAt = String(
        options.updatedAt ||
        rawInput.updatedAt ||
        (latestMs > 0 ? new Date(latestMs).toISOString() : new Date().toISOString())
    ).trim();

    const defaultTrack = tracks.news ? 'news' : availableKeys[0];

    return {
        version: '1.0',
        updatedAt,
        defaultTrack,
        trackCount: availableKeys.length,
        tracks
    };
}

class AudioBroadcastService {
    constructor(io = null, stateManager = null, options = {}) {
        this.io = io;
        this.stateManager = stateManager;
        this.dataDir = options.dataDir ? path.resolve(options.dataDir) : null;
        this.audioDir = options.audioDir ? path.resolve(options.audioDir) : null;
        this.dnsLookup = options.dnsLookup || null;
        this.httpGet = options.httpGet || null;
        this._inflightDownloads = new Map();
        this._shaCache = new Map();
    }

    getMetadataPath() {
        if (this.dataDir) {
            return path.join(this.dataDir, 'audio_broadcast.json');
        }
        return config.storage?.audioBroadcastFile ||
            path.join(config.storage?.dataDir || path.join(__dirname, '..', 'data'), 'audio_broadcast.json');
    }

    getAudioDir() {
        if (this.audioDir) return this.audioDir;
        if (this.dataDir) return path.join(this.dataDir, 'audio');
        return config.storage?.audioDir ||
            path.join(config.storage?.dataDir || path.join(__dirname, '..', 'data'), 'audio');
    }

    getTrackAudioPath(trackKey) {
        const cleanKey = String(trackKey || '').replace(/\.mp3$/i, '').trim().toLowerCase();
        if (!VALID_TRACK_KEYS.includes(cleanKey)) return null;
        return path.join(this.getAudioDir(), TRACK_SNAPSHOT_FILENAMES[cleanKey]);
    }

    async loadLocalBundle(options = {}) {
        const saved = await readJsonFile(this.getMetadataPath(), null);
        return normalizeAudioBroadcastBundle(saved, options);
    }

    async saveBundle(bundleInput, options = {}) {
        const normalized = normalizeAudioBroadcastBundle(bundleInput, options);
        if (!normalized) return null;

        await writeJsonFile(this.getMetadataPath(), normalized);

        if (this.stateManager) {
            if (typeof this.stateManager.updateAudioBroadcast === 'function') {
                this.stateManager.updateAudioBroadcast(normalized, options.emit !== false);
            } else {
                this.stateManager.set('audioBroadcast', normalized, options.emit !== false);
            }
        }
        return normalized;
    }

    /**
     * 将单条新合成音轨无损合入本地 `data/audio_broadcast.json`（保留另一条音轨）
     */
    async mergeTrack(trackKey, trackPayload, audioBuffer = null, options = {}) {
        const cleanKey = String(trackKey || '').replace(/\.mp3$/i, '').trim().toLowerCase();
        if (!VALID_TRACK_KEYS.includes(cleanKey)) {
            throw new Error(`不支持的语音播报音轨类型: ${trackKey}`);
        }

        const existing = (this.stateManager && this.stateManager.get('audioBroadcast')) ||
            (await this.loadLocalBundle(options)) ||
            { tracks: {} };

        const audioPath = this.getTrackAudioPath(cleanKey);
        fs.mkdirSync(path.dirname(audioPath), { recursive: true });

        let finalSha = String(trackPayload?.sha256 || '').trim().toLowerCase();
        let finalSize = parseInt(trackPayload?.sizeBytes, 10) || 0;

        if (Buffer.isBuffer(audioBuffer) && audioBuffer.length > 0) {
            const tmpPath = `${audioPath}.tmp.${process.pid}.${Date.now()}`;
            fs.writeFileSync(tmpPath, audioBuffer);
            fs.renameSync(tmpPath, audioPath);
            finalSha = computeBufferSha256(audioBuffer);
            finalSize = audioBuffer.length;
            this._recordFileSha(audioPath, finalSha);
        } else if (fs.existsSync(audioPath)) {
            const stat = fs.statSync(audioPath);
            finalSize = stat.size;
            if (!finalSha) {
                finalSha = this.getCachedFileSha256(audioPath, stat) || '';
            }
        }

        const mergedRaw = {
            version: '1.0',
            updatedAt: new Date().toISOString(),
            tracks: {
                ...(existing.tracks || {}),
                [cleanKey]: {
                    ...trackPayload,
                    track: cleanKey,
                    sha256: finalSha,
                    sizeBytes: finalSize || trackPayload?.sizeBytes || 0
                }
            }
        };

        return await this.saveBundle(mergedRaw, options);
    }

    _recordFileSha(localFilePath, sha256) {
        if (!localFilePath || !sha256) return;
        try {
            const absPath = path.resolve(localFilePath);
            const stat = fs.statSync(absPath);
            this._shaCache.set(absPath, {
                mtimeMs: stat.mtimeMs,
                size: stat.size,
                sha256: String(sha256).toLowerCase()
            });
        } catch (_) {}
    }

    getCachedFileSha256(localFilePath, existingStat = null) {
        if (!localFilePath) return null;
        try {
            const absPath = path.resolve(localFilePath);
            const stat = existingStat || fs.statSync(absPath);
            const cached = this._shaCache.get(absPath);
            if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
                return cached.sha256;
            }
            const sha256 = computeFileSha256(absPath);
            if (sha256) {
                this._shaCache.set(absPath, {
                    mtimeMs: stat.mtimeMs,
                    size: stat.size,
                    sha256
                });
            }
            return sha256;
        } catch (_) {
            return null;
        }
    }

    isLocalAudioFresh(trackMeta, localFilePath) {
        if (!trackMeta || !localFilePath || !fs.existsSync(localFilePath)) {
            return false;
        }
        try {
            const stat = fs.statSync(localFilePath);
            if (stat.size < 128) return false;
            if (trackMeta.sha256) {
                const diskSha = this.getCachedFileSha256(localFilePath, stat);
                return diskSha === trackMeta.sha256.toLowerCase();
            }
            if (trackMeta.sizeBytes > 0) {
                return stat.size === trackMeta.sizeBytes;
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    /**
     * 确保指定音轨的 MP3 已缓存在本地 `data/audio/briefing-<track>.mp3`；
     * 若在软路由端本地缺失或哈希已过期，则自动从远端快照同目录拉取并原子落盘。
     */
    async ensureLocalAudioFile(trackKey, options = {}) {
        const cleanKey = String(trackKey || '').replace(/\.mp3$/i, '').trim().toLowerCase();
        if (!VALID_TRACK_KEYS.includes(cleanKey)) return null;

        const bundle = options.bundle ||
            (this.stateManager && this.stateManager.get('audioBroadcast')) ||
            (await this.loadLocalBundle(options));
        const trackMeta = bundle?.tracks?.[cleanKey] || null;
        const localPath = this.getTrackAudioPath(cleanKey);

        if (!trackMeta) {
            return (localPath && fs.existsSync(localPath)) ? localPath : null;
        }

        if (this.isLocalAudioFresh(trackMeta, localPath)) {
            return localPath;
        }

        if (this._inflightDownloads.has(cleanKey)) {
            return await this._inflightDownloads.get(cleanKey);
        }

        const dlPromise = (async () => {
            const rawDirUrl = resolveSnapshotRawDirUrl(options.snapshotUrl);
            const primaryRawUrl = (options.snapshotUrl && rawDirUrl)
                ? `${rawDirUrl}/${trackMeta.fileName || TRACK_SNAPSHOT_FILENAMES[cleanKey]}`
                : (trackMeta.rawUrl || (rawDirUrl ? `${rawDirUrl}/${TRACK_SNAPSHOT_FILENAMES[cleanKey]}` : ''));

            if (!primaryRawUrl) {
                return fs.existsSync(localPath) ? localPath : null;
            }

            const candidates = buildAudioMirrorCandidates(primaryRawUrl);
            const httpGet = options.httpGet || this.httpGet || ((url, reqCfg) => axios.get(url, reqCfg));
            const dnsLookup = options.dnsLookup || this.dnsLookup || undefined;
            let lastErr = null;
            for (const cand of candidates) {
                const sep = cand.url.includes('?') ? '&' : '?';
                let currentUrl = `${cand.url}${sep}_t=${Date.now()}`;

                try {
                    let resp = null;
                    for (let hop = 0; hop <= MAX_AUDIO_REDIRECT_HOPS; hop++) {
                        const targetCheck = await validateSnapshotTarget(currentUrl, {
                            allowLocal: options.allowLocal,
                            dnsLookup
                        });
                        const pinnedLookup = createPinnedLookup(
                            targetCheck.bareHost,
                            targetCheck.resolvedAddresses || targetCheck.resolvedAddress
                        );
                        const bareReqHost = targetCheck.bareHost.replace(/^\[|\]$/g, '').toLowerCase();
                        const isLocalHost = bareReqHost === '127.0.0.1' || bareReqHost === 'localhost' || bareReqHost === '::1';

                        resp = await httpGet(currentUrl, {
                            responseType: 'arraybuffer',
                            timeout: 30000,
                            maxRedirects: 0,
                            maxContentLength: 40 * 1024 * 1024,
                            httpsAgent: getHttpsAgent({ keepAlive: true }),
                            lookup: pinnedLookup,
                            validateStatus: (status) => status >= 200 && status < 400,
                            headers: {
                                'Cache-Control': 'no-cache',
                                'User-Agent': 'CoreFeed-Audio-Sync/2.0',
                                ...cand.headers
                            },
                            ...(isLocalHost ? { proxy: false } : {})
                        });

                        if (resp.status >= 300 && resp.status < 400) {
                            const location = resp.headers?.location || resp.headers?.Location;
                            if (!location || hop >= MAX_AUDIO_REDIRECT_HOPS) {
                                throw new Error(`远端音频重定向次数超限或缺少 Location (${currentUrl})`);
                            }
                            currentUrl = new URL(String(location), currentUrl).toString();
                            continue;
                        }
                        break;
                    }

                    const buf = Buffer.from(resp.data);
                    if (!buf || buf.length < 128) {
                        throw new Error(`远端音频返回字节过小 (${buf ? buf.length : 0}B)`);
                    }
                    const actualSha = computeBufferSha256(buf);
                    if (trackMeta.sha256) {
                        if (actualSha !== trackMeta.sha256.toLowerCase()) {
                            throw new Error(`远端音频 SHA-256 不匹配 (expected=${trackMeta.sha256.slice(0, 8)}, got=${actualSha.slice(0, 8)})`);
                        }
                    }

                    fs.mkdirSync(path.dirname(localPath), { recursive: true });
                    const tmpPath = `${localPath}.tmp.${process.pid}.${Date.now()}`;
                    fs.writeFileSync(tmpPath, buf);
                    fs.renameSync(tmpPath, localPath);
                    this._recordFileSha(localPath, actualSha);
                    logger.info('AUDIO-SYNC', `已同步缓存播报音频 ${cleanKey} (${Math.round(buf.length / 1024)} KiB)`);
                    return localPath;
                } catch (err) {
                    lastErr = err;
                }
            }

            if (lastErr) {
                logger.warn('AUDIO-SYNC', `拉取远端音频 ${cleanKey} 暂未成功: ${lastErr.message}`);
            }
            return fs.existsSync(localPath) ? localPath : null;
        })();

        this._inflightDownloads.set(cleanKey, dlPromise);
        try {
            return await dlPromise;
        } finally {
            this._inflightDownloads.delete(cleanKey);
        }
    }

    async syncRemoteAudioFiles(bundle, options = {}) {
        const tracks = bundle?.tracks || {};
        const keys = Object.keys(tracks);
        const synced = {};
        await Promise.all(keys.map(async (key) => {
            const p = await this.ensureLocalAudioFile(key, { ...options, bundle });
            synced[key] = Boolean(p && fs.existsSync(p));
        }));
        return synced;
    }
}

module.exports = {
    VALID_TRACK_KEYS,
    TRACK_SNAPSHOT_FILENAMES,
    AudioBroadcastService,
    normalizeAudioTrack,
    normalizeAudioBroadcastBundle,
    computeBufferSha256,
    computeFileSha256,
    resolveSnapshotRawDirUrl
};
