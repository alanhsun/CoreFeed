/**
 * 聚核 CoreFeed v2.0 — 外媒新闻题图防盗链与安全代理路由 (routes/image_proxy.js)
 *
 * 安全防护：
 *   1. 查询参数严格类型守卫（防数组污染触发 unhandledRejection）；
 *   2. DNS 解析 + net.BlockList 拦截全部私网/环回/链路本地/CGNAT/IPv6 ULA 及 IPv4-mapped IPv6，
 *      并通过固定解析 IP 的 lookup 回调防御 DNS 重绑定；
 *   3. 禁用自动重定向并逐跳复查目标 URL 与 DNS（最多 3 跳）；
 *   4. 严格光栅图片 Content-Type 白名单 + 文件头魔数校验（拒绝 SVG / HTML / XML，防止同源 XSS）；
 *   5. 响应强制附带 nosniff 与 CSP sandbox 头，缓存按总字节上限 (默认 64 MiB) 约束防软路由 OOM。
 */
const dns = require('dns');
const net = require('net');
const axios = require('axios');
const config = require('../config');
const logger = require('../utils/logger');
const { isSafeHttpUrl, ByteBoundedCache } = require('../utils/helpers');
const { getHttpsAgent } = require('../utils/network_config');
const asyncHandler = require('../utils/async_handler');

const MAX_REDIRECT_HOPS = 3;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MIN_IMAGE_BYTES = 32;
const HOTLINK_RETRY_HTTP_STATUSES = new Set([400, 401, 403, 406, 451]);
const HOTLINK_RETRY_NET_CODES = new Set(['ECONNRESET', 'EPIPE', 'ERR_SOCKET_CLOSED']);
let envProxyNoted = false;

const ALLOWED_IMAGE_MIME_TYPES = new Set([
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/webp',
    'image/avif',
    'image/gif',
    'image/x-icon',
    'image/vnd.microsoft.icon'
]);

const blockedIpList = new net.BlockList();
// IPv4 private / loopback / link-local / CGNAT / documentation / multicast / reserved
blockedIpList.addSubnet('0.0.0.0', 8, 'ipv4');
blockedIpList.addSubnet('10.0.0.0', 8, 'ipv4');
blockedIpList.addSubnet('100.64.0.0', 10, 'ipv4');
blockedIpList.addSubnet('127.0.0.0', 8, 'ipv4');
blockedIpList.addSubnet('169.254.0.0', 16, 'ipv4');
blockedIpList.addSubnet('172.16.0.0', 12, 'ipv4');
blockedIpList.addSubnet('192.0.0.0', 24, 'ipv4');
blockedIpList.addSubnet('192.0.2.0', 24, 'ipv4');
blockedIpList.addSubnet('192.168.0.0', 16, 'ipv4');
blockedIpList.addSubnet('198.18.0.0', 15, 'ipv4');
blockedIpList.addSubnet('198.51.100.0', 24, 'ipv4');
blockedIpList.addSubnet('203.0.113.0', 24, 'ipv4');
blockedIpList.addSubnet('224.0.0.0', 4, 'ipv4');
blockedIpList.addSubnet('240.0.0.0', 4, 'ipv4');

// IPv6 unspecified / loopback / IPv4-compatible / IPv4-translated / unique-local / link-local / deprecated site-local / discard / documentation / multicast / transition ranges (NAT64, 6to4, Teredo)
blockedIpList.addAddress('::', 'ipv6');
blockedIpList.addAddress('::1', 'ipv6');
blockedIpList.addSubnet('::', 96, 'ipv6');
blockedIpList.addSubnet('::ffff:0:0:0', 96, 'ipv6');
blockedIpList.addSubnet('100::', 64, 'ipv6');
blockedIpList.addSubnet('fc00::', 7, 'ipv6');
blockedIpList.addSubnet('fe80::', 10, 'ipv6');
blockedIpList.addSubnet('fec0::', 10, 'ipv6');
blockedIpList.addSubnet('ff00::', 8, 'ipv6');
blockedIpList.addSubnet('64:ff9b::', 96, 'ipv6');
blockedIpList.addSubnet('64:ff9b:1::', 48, 'ipv6');
blockedIpList.addSubnet('2002::', 16, 'ipv6');
blockedIpList.addSubnet('2001::', 32, 'ipv6');
blockedIpList.addSubnet('2001:db8::', 32, 'ipv6');

/**
 * 提取 IPv4-mapped IPv6 地址中的 IPv4（兼容 ::ffff:127.0.0.1、::ffff:7f00:1 及展开形式）
 */
function extractMappedIpv4(ip) {
    const lower = String(ip || '').toLowerCase();
    const dotted = lower.match(/^(?:(?:0{1,4}:){5}|::)ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (dotted && net.isIPv4(dotted[1])) {
        return dotted[1];
    }
    const hexMapped = lower.match(/^(?:(?:0{1,4}:){5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMapped) {
        const hi = parseInt(hexMapped[1], 16);
        const lo = parseInt(hexMapped[2], 16);
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        if (net.isIPv4(ipv4)) return ipv4;
    }
    return null;
}

/**
 * 判断 IP 地址是否落入私网/保留网段
 */
function isBlockedIpAddress(rawIp) {
    const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '');
    const version = net.isIP(ip);
    if (version === 4) {
        return blockedIpList.check(ip, 'ipv4');
    }
    if (version === 6) {
        const mappedV4 = extractMappedIpv4(ip);
        if (mappedV4 && blockedIpList.check(mappedV4, 'ipv4')) {
            return true;
        }
        return blockedIpList.check(ip, 'ipv6');
    }
    return true;
}

/**
 * 判断主机名是否属于明显的内网保留域名
 */
function isBlockedHostname(hostname) {
    const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!host) return true;
    if (
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host.endsWith('.home.arpa')
    ) {
        return true;
    }
    return false;
}

/**
 * 快速同步校验目标 URL 合法性、保留主机名与字面量 IP（无 DNS IO，供缓存命中快速放行与前置过滤）
 */
function validateProxyUrlStatic(rawUrl) {
    if (typeof rawUrl !== 'string' || !isSafeHttpUrl(rawUrl)) {
        const err = new Error('无效的图片地址');
        err.statusCode = 400;
        err.isValidationError = true;
        throw err;
    }

    const parsed = new URL(rawUrl.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) {
        const err = new Error('不支持的 URL 协议');
        err.statusCode = 400;
        err.isValidationError = true;
        throw err;
    }

    const bareHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (isBlockedHostname(bareHost)) {
        const err = new Error('禁止访问内网或保留主机');
        err.statusCode = 403;
        err.isValidationError = true;
        throw err;
    }

    const literalVersion = net.isIP(bareHost);
    if (literalVersion && isBlockedIpAddress(bareHost)) {
        const err = new Error('禁止访问私网或保留 IP');
        err.statusCode = 403;
        err.isValidationError = true;
        throw err;
    }

    return { parsed, bareHost, literalVersion };
}

/**
 * 严格校验自定义快照同步 URL（拦截非 http(s) 与私网/内网/元数据 SSRF 目标；
 * 仅在 NODE_ENV === 'test' 或 ALLOW_LOCAL_SNAPSHOT_URL === 'true' 时允许 localhost/127.0.0.1/::1）
 */
function validateSnapshotUrl(rawUrl, options = {}) {
    if (typeof rawUrl !== 'string' || !isSafeHttpUrl(rawUrl)) {
        const err = new Error('快照地址必须为有效的 http(s) URL');
        err.statusCode = 400;
        err.isValidationError = true;
        throw err;
    }

    const parsed = new URL(rawUrl.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) {
        const err = new Error('快照地址仅支持 http(s) 协议');
        err.statusCode = 400;
        err.isValidationError = true;
        throw err;
    }

    const bareHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
    const allowLocal = options.allowLocal !== undefined
        ? Boolean(options.allowLocal)
        : (
            process.env.NODE_ENV === 'test' ||
            String(process.env.ALLOW_LOCAL_SNAPSHOT_URL || '').trim().toLowerCase() === 'true'
        );

    const isExplicitLoopback = bareHost === 'localhost' || bareHost === '127.0.0.1' || bareHost === '::1';
    if (allowLocal && isExplicitLoopback) {
        return { parsed, bareHost };
    }

    if (isBlockedHostname(bareHost)) {
        const err = new Error(`禁止使用内网或保留主机作为快照同步源 (SSRF Blocked): ${bareHost}`);
        err.statusCode = 400;
        err.code = 'SSRF_BLOCKED';
        err.isValidationError = true;
        throw err;
    }

    const literalVersion = net.isIP(bareHost);
    if (literalVersion && isBlockedIpAddress(bareHost)) {
        const err = new Error(`禁止使用私网或保留 IP 作为快照同步源 (SSRF Blocked): ${bareHost}`);
        err.statusCode = 400;
        err.code = 'SSRF_BLOCKED';
        err.isValidationError = true;
        throw err;
    }

    return { parsed, bareHost, literalVersion, allowLocal };
}

/**
 * 构建固定解析 IP 的 Node dns.lookup 包装器（防御 DNS 重绑定，兼容 autoSelectFamily 的 all:true 查询）
 */
function createPinnedLookup(bareHost, resolvedAddressOrList) {
    const expectedHost = String(bareHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
    const records = (Array.isArray(resolvedAddressOrList) ? resolvedAddressOrList : [resolvedAddressOrList])
        .filter((rec) => rec && rec.address)
        .map((rec) => ({
            address: String(rec.address),
            family: rec.family || net.isIP(String(rec.address)) || 4
        }));

    return (hostname, opts, cb) => {
        const callback = typeof opts === 'function' ? opts : cb;
        const lookupOpts = typeof opts === 'function' ? {} : (opts || {});
        const normHost = String(hostname || '').trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
        if (normHost === expectedHost && records.length > 0) {
            if (lookupOpts.all) {
                return callback(null, records.map((r) => ({ address: r.address, family: r.family })));
            }
            const reqFamily = Number(lookupOpts.family);
            const matched = (reqFamily === 4 || reqFamily === 6)
                ? (records.find((r) => r.family === reqFamily) || records[0])
                : records[0];
            return callback(null, matched.address, matched.family);
        }
        return dns.lookup(hostname, lookupOpts, callback);
    };
}

/**
 * 异步校验快照/远端音频目标 URL 并执行 DNS 解析校验，拦截 DNS 解析至私网/元数据/保留网段的 SSRF 与 DNS 重绑定；
 * 仅在 allowLocal（NODE_ENV === 'test' 或 ALLOW_LOCAL_SNAPSHOT_URL === 'true'）时放行显式 localhost/127.0.0.1/::1 环回地址。
 */
async function validateSnapshotTarget(rawUrl, options = {}) {
    const lookupFn = options.dnsLookup || ((host) => dns.promises.lookup(host, { all: true, verbatim: true }));
    const allowLocal = options.allowLocal !== undefined
        ? Boolean(options.allowLocal)
        : (
            process.env.NODE_ENV === 'test' ||
            String(process.env.ALLOW_LOCAL_SNAPSHOT_URL || '').trim().toLowerCase() === 'true'
        );

    const { parsed, bareHost } = validateSnapshotUrl(rawUrl, { allowLocal });
    const literalVersion = net.isIP(bareHost);
    if (literalVersion) {
        const record = { address: bareHost, family: literalVersion };
        return {
            parsed,
            bareHost,
            resolvedAddress: record,
            resolvedAddresses: [record]
        };
    }

    let records;
    try {
        records = await lookupFn(bareHost);
    } catch (_) {
        const err = new Error(`快照源主机 DNS 解析失败: ${bareHost}`);
        err.statusCode = 502;
        err.isValidationError = true;
        throw err;
    }

    const normalizedRecords = (Array.isArray(records) ? records : (records ? [records] : []))
        .filter((rec) => rec && rec.address)
        .map((rec) => ({
            address: String(rec.address).trim().replace(/^\[|\]$/g, ''),
            family: rec.family || net.isIP(String(rec.address).trim().replace(/^\[|\]$/g, '')) || 4
        }));

    if (normalizedRecords.length === 0) {
        const err = new Error(`快照源主机无有效 DNS 记录: ${bareHost}`);
        err.statusCode = 502;
        err.isValidationError = true;
        throw err;
    }

    const allowLoopbackRecords = allowLocal && bareHost === 'localhost';
    for (const rec of normalizedRecords) {
        const isLoopbackRecord = rec.address === '127.0.0.1' || rec.address === '::1';
        if (allowLoopbackRecords && isLoopbackRecord) {
            continue;
        }
        if (isBlockedIpAddress(rec.address)) {
            const err = new Error(`禁止快照同步源解析至私网或保留 IP (SSRF Blocked): ${bareHost} -> ${rec.address}`);
            err.statusCode = 400;
            err.code = 'SSRF_BLOCKED';
            err.isValidationError = true;
            throw err;
        }
    }

    return {
        parsed,
        bareHost,
        resolvedAddress: normalizedRecords[0],
        resolvedAddresses: normalizedRecords
    };
}

/**
 * 判断首跳带 Referer 请求失败后是否应去掉 Referer 重试（仅针对疑似防盗链拒绝，绝不重试 404/410/5xx/超时/SSRF 拦截）
 */
function shouldRetryWithoutReferer(err) {
    if (!err || err.isValidationError) return false;
    const httpStatus = Number(err.response?.status || err.status || 0);
    if (httpStatus > 0) {
        return HOTLINK_RETRY_HTTP_STATUSES.has(httpStatus);
    }
    const code = String(err.code || '').toUpperCase();
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout/i.test(String(err.message || ''))) {
        return false;
    }
    if (HOTLINK_RETRY_NET_CODES.has(code)) {
        return true;
    }
    return false;
}

/**
 * 校验目标 URL 合法性并解析 DNS，确认全部解析结果均为公网地址
 */
async function validateProxyTarget(rawUrl, options = {}) {
    const lookupFn = options.dnsLookup || ((host) => dns.promises.lookup(host, { all: true, verbatim: true }));
    const { parsed, bareHost, literalVersion } = validateProxyUrlStatic(rawUrl);

    if (literalVersion) {
        return {
            parsed,
            bareHost,
            resolvedAddress: { address: bareHost, family: literalVersion }
        };
    }

    let records;
    try {
        records = await lookupFn(bareHost);
    } catch (_) {
        const err = new Error('目标主机 DNS 解析失败');
        err.statusCode = 502;
        err.isValidationError = true;
        throw err;
    }

    const normalizedRecords = Array.isArray(records) ? records : (records ? [records] : []);
    if (normalizedRecords.length === 0) {
        const err = new Error('目标主机无有效 DNS 记录');
        err.statusCode = 502;
        err.isValidationError = true;
        throw err;
    }

    for (const rec of normalizedRecords) {
        if (!rec || !rec.address || isBlockedIpAddress(rec.address)) {
            const err = new Error('目标域名解析至受限私网或保留 IP');
            err.statusCode = 403;
            err.isValidationError = true;
            throw err;
        }
    }

    return {
        parsed,
        bareHost,
        resolvedAddress: normalizedRecords[0]
    };
}

/**
 * 魔数嗅探：拦截伪装成光栅图片的 SVG / HTML / XML / 脚本响应
 */
function isSafeRasterBuffer(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < MIN_IMAGE_BYTES) {
        return false;
    }
    const headAscii = buffer.subarray(0, Math.min(256, buffer.length)).toString('utf8').trimStart().toLowerCase();
    if (
        headAscii.startsWith('<svg') ||
        headAscii.startsWith('<?xml') ||
        headAscii.startsWith('<!doctype') ||
        headAscii.startsWith('<html') ||
        headAscii.startsWith('<script')
    ) {
        return false;
    }

    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        buffer.length >= 8 &&
        buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
        buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
    ) {
        return true;
    }
    // GIF: GIF87a / GIF89a
    if (buffer.subarray(0, 4).toString('ascii') === 'GIF8') return true;
    // WebP: RIFF....WEBP
    if (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
        return true;
    }
    // AVIF / HEIF ISO BMFF box: ....ftyp
    if (buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') return true;
    // ICO / CUR: 00 00 01 00 or 00 00 02 00
    if (buffer[0] === 0x00 && buffer[1] === 0x00 && (buffer[2] === 0x01 || buffer[2] === 0x02) && buffer[3] === 0x00) {
        return true;
    }
    return false;
}

/**
 * 构建加固后的 /api/image-proxy 处理器（支持在测试中注入 dnsLookup / httpGet / cache）
 */
function createImageProxyHandler(options = {}) {
    const imageProxyCache = options.cache || new ByteBoundedCache({
        maxBytes: options.maxCacheBytes || 64 * 1024 * 1024,
        maxItems: options.maxCacheItems || 150,
        ttl: options.cacheTtlMs || 2 * 60 * 60 * 1000
    });
    const httpGet = options.httpGet || ((url, reqCfg) => axios.get(url, reqCfg));
    const dnsLookup = options.dnsLookup;

    const fetchWithValidatedRedirects = async (initialUrl, withReferer = true) => {
        let currentUrl = initialUrl;
        for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
            const { parsed, bareHost, resolvedAddress } = await validateProxyTarget(currentUrl, { dnsLookup });

            const headers = {
                'User-Agent': config.webScraping?.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                'Accept': 'image/avif,image/webp,image/apng,image/png,image/jpeg,image/gif,*/*;q=0.5',
                'Accept-Language': 'en-US,en;q=0.9'
            };
            if (withReferer) {
                headers.Referer = `${parsed.origin}/`;
            }

            const pinnedLookup = createPinnedLookup(bareHost, resolvedAddress);

            const envProxyActive = Boolean(
                process.env.HTTP_PROXY ||
                process.env.HTTPS_PROXY ||
                process.env.http_proxy ||
                process.env.https_proxy
            );
            const disableEnvProxy = String(process.env.IMAGE_PROXY_DISABLE_PROXY || '').trim().toLowerCase() === 'true';
            if (envProxyActive && !disableEnvProxy && !envProxyNoted) {
                envProxyNoted = true;
                logger.debug(
                    'IMAGE-PROXY',
                    '检测到出站 HTTP(S)_PROXY 环境变量；已执行前置 SSRF 校验，若需禁用代理并严格固定出站 IP 可设 IMAGE_PROXY_DISABLE_PROXY=true'
                );
            }

            const upstream = await httpGet(currentUrl, {
                responseType: 'arraybuffer',
                timeout: 8000,
                maxRedirects: 0,
                maxContentLength: MAX_IMAGE_BYTES,
                maxBodyLength: MAX_IMAGE_BYTES,
                httpsAgent: getHttpsAgent({ keepAlive: true }),
                lookup: pinnedLookup,
                ...(disableEnvProxy ? { proxy: false } : {}),
                headers,
                validateStatus: (status) => status >= 200 && status < 400
            });

            if (upstream.status >= 300 && upstream.status < 400) {
                const location = upstream.headers?.location || upstream.headers?.Location;
                if (!location || hop >= MAX_REDIRECT_HOPS) {
                    const redirErr = new Error('重定向次数超限或缺少 Location');
                    redirErr.statusCode = 502;
                    redirErr.isValidationError = true;
                    throw redirErr;
                }
                currentUrl = new URL(String(location), currentUrl).toString();
                continue;
            }

            return upstream;
        }

        const err = new Error('重定向次数超限');
        err.statusCode = 502;
        err.isValidationError = true;
        throw err;
    };

    const handler = asyncHandler(async (req, res) => {
        if (typeof req.query?.url !== 'string') {
            return res.status(400).end();
        }
        const rawUrl = req.query.url.trim();
        if (!rawUrl || rawUrl.length > 2048 || !isSafeHttpUrl(rawUrl)) {
            return res.status(400).end();
        }

        // 缓存命中前仅执行同步 URL / 主机名 / 字面量 IP 校验，零 live DNS IO
        try {
            validateProxyUrlStatic(rawUrl);
        } catch (valErr) {
            return res.status(valErr.statusCode || 400).end();
        }

        const cached = imageProxyCache.get(rawUrl);
        if (cached && cached.buffer) {
            res.setHeader('Content-Type', cached.contentType || 'image/jpeg');
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
            return res.send(cached.buffer);
        }

        let upstream;
        try {
            try {
                upstream = await fetchWithValidatedRedirects(rawUrl, true);
            } catch (firstErr) {
                if (!shouldRetryWithoutReferer(firstErr)) {
                    throw firstErr;
                }
                upstream = await fetchWithValidatedRedirects(rawUrl, false);
            }
        } catch (err) {
            if (err && err.isValidationError && (err.statusCode === 400 || err.statusCode === 403)) {
                return res.status(err.statusCode).end();
            }
            return res.status(502).end();
        }

        const rawContentType = String(upstream.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (!ALLOWED_IMAGE_MIME_TYPES.has(rawContentType)) {
            return res.status(415).end();
        }

        const buffer = Buffer.from(upstream.data || '');
        if (!isSafeRasterBuffer(buffer)) {
            return res.status(415).end();
        }

        imageProxyCache.set(rawUrl, { buffer, contentType: rawContentType });
        res.setHeader('Content-Type', rawContentType);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
        return res.send(buffer);
    });

    handler.cache = imageProxyCache;
    return handler;
}

module.exports = {
    ALLOWED_IMAGE_MIME_TYPES,
    isBlockedIpAddress,
    isBlockedHostname,
    validateProxyUrlStatic,
    validateSnapshotUrl,
    validateSnapshotTarget,
    createPinnedLookup,
    validateProxyTarget,
    shouldRetryWithoutReferer,
    isSafeRasterBuffer,
    createImageProxyHandler
};
