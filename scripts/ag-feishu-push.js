#!/usr/bin/env node
/**
 * 聚核 CoreFeed v3.0 — 每日双主播语音播报个人飞书推送脚本 (scripts/ag-feishu-push.js)
 *
 * 用法：
 *   node scripts/ag-feishu-push.js --mode=all
 *   node scripts/ag-feishu-push.js --mode=news_market --allow-failure
 *   node scripts/ag-feishu-push.js --tracks=pulse --allow-failure
 *   node scripts/ag-feishu-push.js --mode=market --audio-mode=both --force
 *   node scripts/ag-feishu-push.js --dry-run
 */
require('dotenv').config();
const path = require('path');
const logger = require('../utils/logger');
const { pushAudioTracksToFeishu } = require('../utils/feishu_notifier');

function parseFeishuCliArgs(argv = process.argv.slice(2)) {
    const eqVal = (a) => a.slice(a.indexOf('=') + 1);
    const opts = {
        mode: 'all',
        tracks: null,
        audioMode: undefined,
        webUrl: undefined,
        dataDir: undefined,
        stateFile: undefined,
        dryRun: false,
        force: false,
        allowFailure: false
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--mode' && argv[i + 1]) {
            opts.mode = argv[++i];
        } else if (arg.startsWith('--mode=')) {
            opts.mode = eqVal(arg);
        } else if ((arg === '--tracks' || arg === '--track') && argv[i + 1]) {
            opts.tracks = argv[++i];
        } else if (arg.startsWith('--tracks=') || arg.startsWith('--track=')) {
            opts.tracks = eqVal(arg);
        } else if (arg === '--audio-mode' && argv[i + 1]) {
            opts.audioMode = argv[++i];
        } else if (arg.startsWith('--audio-mode=')) {
            opts.audioMode = eqVal(arg);
        } else if (arg === '--web-url' && argv[i + 1]) {
            opts.webUrl = argv[++i];
        } else if (arg.startsWith('--web-url=')) {
            opts.webUrl = eqVal(arg);
        } else if (arg === '--data-dir' && argv[i + 1]) {
            opts.dataDir = path.resolve(argv[++i]);
        } else if (arg.startsWith('--data-dir=')) {
            opts.dataDir = path.resolve(eqVal(arg));
        } else if (arg === '--state-file' && argv[i + 1]) {
            opts.stateFile = path.resolve(argv[++i]);
        } else if (arg.startsWith('--state-file=')) {
            opts.stateFile = path.resolve(eqVal(arg));
        } else if (arg === '--dry-run') {
            opts.dryRun = true;
        } else if (arg === '--force') {
            opts.force = true;
        } else if (arg === '--allow-failure') {
            opts.allowFailure = true;
        }
    }
    return opts;
}

async function runFeishuPush(customOptions = {}) {
    const opts = { ...parseFeishuCliArgs([]), ...customOptions };
    try {
        return await pushAudioTracksToFeishu(opts);
    } catch (err) {
        if (opts.allowFailure) {
            logger.warn('FEISHU', `飞书语音推送异常（已启用 --allow-failure，不阻断主流程）: ${err.message}`);
            return {
                ok: false,
                allowedFailure: true,
                error: err.message
            };
        }
        throw err;
    }
}

if (require.main === module) {
    const cliOpts = parseFeishuCliArgs(process.argv.slice(2));
    runFeishuPush(cliOpts)
        .then((res) => {
            console.log(JSON.stringify(res, null, 2));
            process.exit(res && (res.ok || res.allowedFailure) ? 0 : 1);
        })
        .catch((err) => {
            logger.error('FEISHU', `飞书语音推送失败: ${err.message}`);
            process.exit(1);
        });
}

module.exports = {
    parseFeishuCliArgs,
    runFeishuPush
};
