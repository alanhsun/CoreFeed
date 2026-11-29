/**
 * CoreFeed v3.0 — 全球金融交易市场概况 (Global Financial Market Brief) 视图、SVG 图表与交互模块 (public/js/modules/market_brief.js)
 *
 * 设计准则：
 *   - 严格遵循 CoreFeed Swiss Editorial 浅/深双色设计系统与严格 CSP（零内联事件、全部使用 data-action / data-market-* 事件委托）
 *   - 遵循分市场涨跌配色惯例：全球跨资产矩阵采用国际惯例「绿涨红跌」，中国 A 股与创业板专区采用本土惯例「红涨绿跌」
 *   - 遵循 WCAG 1.4.1（不单靠颜色传递信息，所有涨跌与雷达状态均搭配符号/箭头/文字标签）与无障碍语义表格/标签页规范
 */

function toFiniteNum(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
}

function fmtPrice(val) {
    const n = toFiniteNum(val);
    if (n === null) return '—';
    if (Math.abs(n) >= 100) {
        return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    if (Math.abs(n) >= 5) {
        return n.toFixed(2);
    }
    return n.toFixed(4);
}

function fmtPct(val, mult100 = true) {
    const n = toFiniteNum(val);
    if (n === null) return '—';
    const pct = mult100 ? n * 100 : n;
    const sign = pct > 0 ? '+' : '';
    return `${sign}${pct.toFixed(2)}%`;
}

function fmtPctWithArrow(val, mult100 = true) {
    const n = toFiniteNum(val);
    if (n === null) return '—';
    const pct = mult100 ? n * 100 : n;
    const arrow = pct > 0.005 ? '▲ ' : (pct < -0.005 ? '▼ ' : '');
    const sign = pct > 0 ? '+' : '';
    return `${arrow}${sign}${pct.toFixed(2)}%`;
}

function fmtYi(val, digits = 1) {
    const n = toFiniteNum(val);
    if (n === null) return '—';
    return `${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })} 亿`;
}

function fmtSignedYi(val) {
    const n = toFiniteNum(val);
    if (n === null) return '—';
    const sign = n > 0 ? '+' : '';
    return `${sign}${n.toFixed(2)} 亿`;
}

export const marketBriefMethods = {
    async fetchLatestMarket() {
        try {
            const res = await fetch('/api/market');
            const data = await res.json();
            if (data && data.success && data.marketBrief) {
                this.marketBrief = data.marketBrief;
                if (!this.selectedMarketKey || !(this.marketBrief.issues || []).some(it => it.key === this.selectedMarketKey)) {
                    this.selectedMarketKey = this.marketBrief.latestKey || (this.marketBrief.issues?.[0]?.key || '');
                }
                this.renderMarketBrief();
            }
        } catch (_) {}
    },

    getActiveMarketIssue() {
        const issues = Array.isArray(this.marketBrief?.issues) ? this.marketBrief.issues : [];
        if (issues.length === 0) return null;
        return issues.find(it => it.key === this.selectedMarketKey) ||
            issues.find(it => it.key === this.marketBrief?.latestKey) ||
            issues[0];
    },

    async selectMarketIssue(issueKey) {
        const cleanKey = String(issueKey || '').trim();
        this.selectedMarketKey = cleanKey;
        this.selectedMarketGroup = 'all';

        const issues = Array.isArray(this.marketBrief?.issues) ? this.marketBrief.issues : [];
        const target = issues.find(it => it.key === cleanKey);
        if (target && (!Array.isArray(target.assets) || target._summaryOnly)) {
            try {
                const res = await fetch(`/api/market?key=${encodeURIComponent(cleanKey)}`);
                const data = await res.json();
                if (data && data.success && data.selectedIssue) {
                    const idx = issues.findIndex(it => it.key === cleanKey);
                    if (idx !== -1) {
                        issues[idx] = data.selectedIssue;
                    }
                }
            } catch (_) {
                // Keep existing stub on network failure
            }
        }
        this.renderMarketBrief();
    },

    setMarketGroupFilter(groupKey) {
        this.selectedMarketGroup = groupKey || 'all';
        this.renderMarketBrief();
    },

    setMarketSubtab(subtabId) {
        const valid = ['cyb', 'top', 'bot', 'flow', '20d', 'concept'];
        this.selectedMarketSubtab = valid.includes(subtabId) ? subtabId : 'cyb';
        this.renderMarketBrief();
    },

    applyMarketFilters() {
        const inputEl = document.getElementById('marketSearchInput');
        const clearBtn = document.getElementById('btnClearMarketSearch');
        if (clearBtn && inputEl) {
            clearBtn.classList.toggle('hidden', !inputEl.value.trim());
        }
        this.renderMarketBrief();
    },

    clearMarketSearch() {
        if (this.marketSearchDebounceTimer) {
            clearTimeout(this.marketSearchDebounceTimer);
            this.marketSearchDebounceTimer = null;
        }
        const inputEl = document.getElementById('marketSearchInput');
        if (inputEl) {
            inputEl.value = '';
        }
        this.applyMarketFilters();
    },

    renderSafeMarketMarkdown(mdText = '') {
        const text = String(mdText || '').replace(/\r\n/g, '\n').trim();
        if (!text) {
            return `<p class="mkt-empty-note">本次市场快照暂未附带大模型宏观解读，可运行 <code>/corefeed-market</code> 生成含催化解读与下周日历的完整日报。</p>`;
        }

        const formatInline = (raw) => {
            let safe = this.escapeHtml(raw);
            safe = safe.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
            safe = safe.replace(/`([^`]+)`/g, '<code class="mkt-inline-code">$1</code>');
            return safe;
        };

        const out = [];
        let inUl = false;
        const closeUl = () => {
            if (inUl) {
                out.push('</ul>');
                inUl = false;
            }
        };

        for (const rawLine of text.split('\n')) {
            const line = rawLine.trim();
            if (!line) {
                closeUl();
                continue;
            }
            const hMatch = line.match(/^#{2,4}\s+(.+)$/);
            if (hMatch) {
                closeUl();
                out.push(`<h4 class="mkt-prose-h4">${formatInline(hMatch[1])}</h4>`);
                continue;
            }
            const liMatch = line.match(/^[-*•]\s+(.+)$/);
            if (liMatch) {
                if (!inUl) {
                    out.push('<ul class="mkt-prose-list">');
                    inUl = true;
                }
                out.push(`<li>${formatInline(liMatch[1])}</li>`);
                continue;
            }
            closeUl();
            out.push(`<p class="mkt-prose-p">${formatInline(line)}</p>`);
        }
        closeUl();
        return out.join('');
    },

    renderMarketSparkSvg(vals, isPositive) {
        if (!Array.isArray(vals) || vals.length < 2) return '';
        const nums = vals.map(toFiniteNum).filter(v => v !== null);
        if (nums.length < 2) return '';
        const W = 88;
        const H = 24;
        const lo = Math.min(...nums);
        const hi = Math.max(...nums);
        const span = Math.max(hi - lo, 1e-6);
        const pts = nums
            .map((v, i) => `${(i / (nums.length - 1) * (W - 4) + 2).toFixed(1)},${(H - 3 - (v - lo) / span * (H - 6)).toFixed(1)}`)
            .join(' ');
        const cls = isPositive ? 'mkt-spark-up' : 'mkt-spark-dn';
        return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="mkt-spark ${cls}" aria-hidden="true"><polyline fill="none" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" points="${pts}"/></svg>`;
    },

    renderChiNextCandleSvg(bars, title = '创业板指 (399006.SZ) 近 90 交易日走势') {
        if (!Array.isArray(bars) || bars.length < 5) {
            return `<div class="mkt-empty-chart">创业板指 K 线历史序列不足，等待下一次行情采集补齐。</div>`;
        }
        const W = 960;
        const H = 304;
        const padL = 18;
        const padR = 76;
        const padT = 26;
        const padB = 46;
        const ch = H - padT - padB - 36;
        const cw = W - padL - padR;
        const volTop = padT + ch + 8;
        const volH = 28;

        let hi = Math.max(...bars.map(b => Number(b[2]) || 0));
        let lo = Math.min(...bars.map(b => Number(b[3]) || 0));
        let span = Math.max(hi - lo, hi * 0.02, 1e-6);
        hi += span * 0.06;
        lo -= span * 0.06;
        span = hi - lo;

        const step = cw / bars.length;
        const barW = Math.max(2.2, Math.min(7.4, step * 0.64));
        const yOf = (p) => padT + ((hi - p) / span) * ch;
        const xOf = (i) => padL + (i + 0.5) * step;

        const closes = bars.map(b => Number(b[4]) || 0);
        const sma20 = closes.map((_, i) => i >= 19 ? closes.slice(i - 19, i + 1).reduce((a, b) => a + b, 0) / 20 : null);
        const sma50 = closes.map((_, i) => i >= 49 ? closes.slice(i - 49, i + 1).reduce((a, b) => a + b, 0) / 50 : null);
        const maxVol = Math.max(...bars.map(b => Number(b[5]) || 0), 1);

        const parts = [
            `<svg viewBox="0 0 ${W} ${H}" class="mkt-svg-chart" role="img" aria-label="${this.escapeHtml(title)}">`,
            `<rect x="0" y="0" width="${W}" height="${H}" rx="8" class="mkt-chart-bg"/>`
        ];

        for (let g = 0; g < 5; g++) {
            const fr = g / 4;
            const pv = hi - fr * span;
            const yg = padT + fr * ch;
            parts.push(`<line x1="${padL}" y1="${yg.toFixed(1)}" x2="${W - padR}" y2="${yg.toFixed(1)}" class="mkt-chart-grid"/>`);
            parts.push(`<text x="${W - padR + 8}" y="${(yg + 4).toFixed(1)}" class="mkt-chart-axis">${pv.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</text>`);
        }

        bars.forEach((b, i) => {
            const o = Number(b[1]) || 0;
            const h = Number(b[2]) || 0;
            const l = Number(b[3]) || 0;
            const c = Number(b[4]) || 0;
            const v = Number(b[5]) || 0;
            const isUp = c >= o;
            const cls = isUp ? 'mkt-candle-up' : 'mkt-candle-dn';
            const cx = xOf(i);
            const vh = v > 0 ? (v / maxVol) * volH : 0;
            if (vh > 0.5) {
                parts.push(`<rect x="${(cx - barW / 2).toFixed(1)}" y="${(volTop + volH - vh).toFixed(1)}" width="${barW.toFixed(1)}" height="${vh.toFixed(1)}" class="${cls}" fill-opacity="0.32"/>`);
            }
            const yo = yOf(o);
            const yc = yOf(c);
            const yh = yOf(h);
            const yl = yOf(l);
            parts.push(`<line x1="${cx.toFixed(1)}" y1="${yh.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yl.toFixed(1)}" class="${cls}" stroke-width="1.2"/>`);
            parts.push(`<rect x="${(cx - barW / 2).toFixed(1)}" y="${Math.min(yo, yc).toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, Math.abs(yc - yo)).toFixed(1)}" rx="0.6" class="${cls}"/>`);
        });

        [
            { vals: sma20, cls: 'mkt-line-ma20' },
            { vals: sma50, cls: 'mkt-line-ma50' }
        ].forEach(({ vals, cls }) => {
            const pts = vals
                .map((v, i) => (v !== null ? `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}` : null))
                .filter(Boolean);
            if (pts.length >= 2) {
                parts.push(`<polyline fill="none" stroke-width="1.7" class="${cls}" points="${pts.join(' ')}"/>`);
            }
        });

        const labelIndices = [...new Set([0, Math.floor(bars.length / 4), Math.floor(bars.length / 2), Math.floor(3 * bars.length / 4), bars.length - 1])].sort((a, b) => a - b);
        labelIndices.forEach((idx, pos) => {
            const isFirst = pos === 0;
            const isLast = pos === labelIndices.length - 1;
            const anchor = isFirst ? 'start' : (isLast ? 'end' : 'middle');
            const lx = isFirst ? padL : (isLast ? W - padR : xOf(idx));
            parts.push(`<text x="${lx.toFixed(1)}" y="${H - 8}" text-anchor="${anchor}" class="mkt-chart-axis">${this.escapeHtml(String(bars[idx][0] || ''))}</text>`);
        });

        parts.push(
            `<text x="${padL + 4}" y="17" class="mkt-chart-title">${this.escapeHtml(title)} · ` +
            `<tspan class="mkt-legend-ma20">━ SMA20</tspan>  <tspan class="mkt-legend-ma50">━ SMA50</tspan></text>`
        );
        parts.push('</svg>');
        return parts.join('');
    },

    renderSectorBarSvg(topRows = [], botRows = []) {
        const items = [...topRows.slice(0, 8), ...botRows.slice(0, 6).reverse()];
        if (items.length === 0) {
            return `<div class="mkt-empty-chart">暂无 A 股一级行业极值分布数据。</div>`;
        }
        const W = 960;
        const rowH = 26;
        const H = 40 + items.length * rowH + 14;
        const midX = 440;
        const maxAbs = Math.max(...items.map(r => Math.abs(Number(r.chg_1d_pct) || 0)), 5);
        const maxBar = 240;

        const parts = [
            `<svg viewBox="0 0 ${W} ${H}" class="mkt-svg-chart" role="img" aria-label="A 股一级行业单日涨跌幅极值分布（领涨 Top 8 vs 领跌 Bottom 6）">`,
            `<rect x="0" y="0" width="${W}" height="${H}" rx="8" class="mkt-chart-bg"/>`,
            `<text x="18" y="23" class="mkt-chart-title">A 股一级行业单日涨跌幅极值分布（领涨 Top 8 vs 领跌 Bottom 6 · 红涨绿跌）</text>`,
            `<line x1="${midX}" y1="34" x2="${midX}" y2="${H - 12}" class="mkt-chart-axis-line"/>`
        ];

        items.forEach((r, i) => {
            const yc = 42 + i * rowH;
            const val = Number(r.chg_1d_pct) || 0;
            const bw = (Math.abs(val) / maxAbs) * maxBar;
            const isUp = val >= 0;
            const cls = isUp ? 'mkt-candle-up' : 'mkt-candle-dn';
            const bx = isUp ? midX : midX - bw;
            const inf = Number(r.net_inflow_yi) || 0;
            const lblX = isUp ? bx + bw + 6 : bx - 6;
            const anchor = isUp ? 'start' : 'end';

            parts.push(`<text x="18" y="${yc + 14}" class="mkt-chart-label">${this.escapeHtml(r.name || '')}</text>`);
            parts.push(`<text x="162" y="${yc + 14}" class="mkt-chart-axis">净流 ${inf >= 0 ? '+' : ''}${inf.toFixed(1)}亿</text>`);
            parts.push(`<rect x="${bx.toFixed(1)}" y="${yc + 3}" width="${Math.max(2, bw).toFixed(1)}" height="15" rx="3" class="${cls}" fill-opacity="0.86"/>`);
            parts.push(`<text x="${lblX.toFixed(1)}" y="${yc + 14}" text-anchor="${anchor}" class="mkt-chart-val ${cls}">${val >= 0 ? '+' : ''}${val.toFixed(2)}%</text>`);
            if (r.leader_name) {
                parts.push(`<text x="${W - 16}" y="${yc + 14}" text-anchor="end" class="mkt-chart-sub">龙头 ${this.escapeHtml(r.leader_name)} (${fmtPct(r.leader_chg_pct, false)})</text>`);
            }
        });
        parts.push('</svg>');
        return parts.join('');
    },

    renderAshareBoardTableHtml(rows = [], caption = '行业板块明细') {
        if (!Array.isArray(rows) || rows.length === 0) {
            return `<p class="mkt-empty-note">当前无匹配的行业/概念板块数据。</p>`;
        }
        const captionId = `mkt-cap-${Math.random().toString(36).slice(2, 8)}`;
        const trs = rows.map(r => {
            const c1 = toFiniteNum(r.chg_1d_pct);
            const c5 = toFiniteNum(r.chg_5d_pct);
            const c20 = toFiniteNum(r.chg_20d_pct);
            const inf = toFiniteNum(r.net_inflow_yi);
            const c1Cls = c1 !== null ? (c1 >= 0 ? 'mkt-cn-up' : 'mkt-cn-dn') : '';
            const c5Cls = c5 !== null ? (c5 >= 0 ? 'mkt-cn-up' : 'mkt-cn-dn') : '';
            const c20Cls = c20 !== null ? (c20 >= 0 ? 'mkt-cn-up' : 'mkt-cn-dn') : '';
            const infCls = inf !== null ? (inf >= 0 ? 'mkt-cn-up' : 'mkt-cn-dn') : '';
            return `
                <tr>
                    <th scope="row" class="mkt-row-head">
                        <span class="mkt-asset-name">${this.escapeHtml(r.name || '')}</span>
                        ${r.code ? `<span class="mkt-asset-code">${this.escapeHtml(r.code)}</span>` : ''}
                    </th>
                    <td class="mkt-num ${c1Cls}"><strong>${fmtPctWithArrow(c1, false)}</strong></td>
                    <td class="mkt-num ${c5Cls}">${fmtPct(c5, false)}</td>
                    <td class="mkt-num ${c20Cls}">${fmtPct(c20, false)}</td>
                    <td class="mkt-num">${fmtYi(r.turnover_yi, 1)}</td>
                    <td class="mkt-num ${infCls}">${fmtSignedYi(inf)}</td>
                    <td class="mkt-num"><span class="mkt-cn-up">${r.up_count || 0}</span> / <span class="mkt-cn-dn">${r.down_count || 0}</span></td>
                    <td class="mkt-leader-cell">${this.escapeHtml(r.leader_name || '—')}${r.leader_name ? ` <span class="mkt-muted">(${fmtPct(r.leader_chg_pct, false)})</span>` : ''}</td>
                </tr>
            `;
        }).join('');

        return `
            <div tabindex="0" role="region" aria-labelledby="${captionId}" class="mkt-table-wrap">
                <table class="mkt-table">
                    <caption id="${captionId}" class="visually-hidden">${this.escapeHtml(caption)}</caption>
                    <thead>
                        <tr>
                            <th scope="col">板块</th>
                            <th scope="col" class="mkt-num">当日</th>
                            <th scope="col" class="mkt-num">5日</th>
                            <th scope="col" class="mkt-num">20日</th>
                            <th scope="col" class="mkt-num">成交额</th>
                            <th scope="col" class="mkt-num">主力净流</th>
                            <th scope="col" class="mkt-num">涨/跌家数</th>
                            <th scope="col">领涨龙头</th>
                        </tr>
                    </thead>
                    <tbody>${trs}</tbody>
                </table>
            </div>
        `;
    },

    renderMarketBrief() {
        const mountEl = document.getElementById('marketSection');
        const scoreBadge = document.getElementById('tabMarketScore');
        const selectEl = document.getElementById('marketIssueSelect');
        if (!mountEl) return;

        const issues = Array.isArray(this.marketBrief?.issues) ? this.marketBrief.issues : [];
        const issue = this.getActiveMarketIssue();

        if (selectEl) {
            if (issues.length === 0) {
                selectEl.innerHTML = `<option value="">暂无已同步期次</option>`;
            } else {
                selectEl.innerHTML = issues.map(iss => {
                    const sel = issue && iss.key === issue.key ? 'selected' : '';
                    const sc = toFiniteNum(iss.radar?.score);
                    const scStr = sc !== null ? ` (${sc >= 0 ? '+' : ''}${sc.toFixed(1)})` : '';
                    return `<option value="${this.escapeHtml(iss.key)}" ${sel}>${this.escapeHtml(iss.date)} · 全球市场概况${this.escapeHtml(scStr)}</option>`;
                }).join('');
            }
        }

        if (!issue) {
            if (scoreBadge) {
                scoreBadge.textContent = '';
                scoreBadge.classList.add('hidden');
            }
            mountEl.innerHTML = `
                <div class="kami-card py-14 text-center space-y-3">
                    <div class="kami-tag mx-auto">全球金融交易市场概况</div>
                    <h3 class="text-xl font-bold" style="color: var(--text-primary);">当前暂无已同步的全球金融交易市场概况</h3>
                    <p class="text-sm max-w-md mx-auto" style="color: var(--text-muted);">在 Antigravity 客户端运行 <code>/corefeed-market</code>（基于 <code>/gemini-tradingagents</code> brief）或执行 <code>npm run ag:market</code> 即可同步最新全球跨资产与 A 股全板块综述。</p>
                </div>
            `;
            return;
        }

        const radar = issue.radar || { score: 0, label: 'MIXED / ROTATION', tone: 'cut', factors: [], divergences: [], desk_candidates: [] };
        const radarScore = toFiniteNum(radar.score) ?? 0;
        const radarScoreText = `${radarScore >= 0 ? '+' : ''}${radarScore.toFixed(1)}`;
        const radarPosPct = Math.min(100, Math.max(0, ((radarScore + 100) / 200) * 100));
        const radarToneCls = radar.tone === 'go' ? 'mkt-tone-go' : (radar.tone === 'nogo' ? 'mkt-tone-nogo' : 'mkt-tone-cut');
        const radarSymbol = radar.tone === 'go' ? '▲' : (radar.tone === 'nogo' ? '▼' : '◆');

        if (scoreBadge) {
            scoreBadge.textContent = radarScoreText;
            scoreBadge.classList.remove('hidden');
            if (this.activeTab === 'market' && typeof this.scrollActiveTabIntoView === 'function') {
                this.scrollActiveTabIntoView();
            }
        }

        const assets = Array.isArray(issue.assets) ? issue.assets.filter(a => a && a.status === 'ok') : [];
        const bySym = new Map(assets.map(a => [a.symbol, a]));
        const ashare = issue.ashare || {};
        const ms = ashare.market_summary || {};
        const keyword = (document.getElementById('marketSearchInput')?.value || '').trim().toLowerCase();

        // 1. Lead Sheet & Radar Spectrum
        const hasMarketAudio = Boolean(this.audioBroadcast?.tracks?.market);
        const leadHtml = `
            <article class="kami-card mkt-lead-sheet">
                <div class="mkt-lead-eyebrow">
                    <span>全球金融交易市场概况 · ${this.escapeHtml(issue.date || '')} · ${this.escapeHtml(issue.generated || '')}</span>
                    <span class="flex flex-wrap items-center gap-2.5">
                        <span class="mkt-disclaimer-pill">仅限投研参考 · 非投资建议</span>
                        ${hasMarketAudio ? `
                            <button type="button" data-action="play-broadcast-track" data-track="market" data-chapter-idx="0" class="btn-source-link">
                                <i class="fa-solid fa-headphones text-[11px]" aria-hidden="true"></i>
                                <span>收听市场速览播报</span>
                            </button>
                        ` : ''}
                    </span>
                </div>

                <div class="mkt-lead-main">
                    <div class="mkt-lead-copy">
                        <h2 class="mkt-lead-headline">${this.escapeHtml(issue.headline || `${issue.date} 全球金融交易市场概况`)}</h2>
                        <p class="mkt-lead-sub">覆盖美股（含费城半导体 SOX 与 VIX）、中国 A 股（含创业板与全行业资金轮动）、港股中概、欧洲股指、美债利率与全球汇市、大宗商品及加密资产。</p>
                    </div>
                    <div class="mkt-radar-badge ${radarToneCls}" role="status" aria-label="全球风险偏好雷达 ${this.escapeHtml(radar.label)} ${radarScoreText}">
                        <div class="mkt-radar-badge-top">
                            <span aria-hidden="true">${radarSymbol}</span>
                            <span>${this.escapeHtml(radar.label || '')}</span>
                        </div>
                        <div class="mkt-radar-score tabular-nums">${radarScoreText} <span class="mkt-radar-denom">/ 100</span></div>
                        <div class="mkt-radar-meter" aria-hidden="true">
                            <div class="mkt-radar-mid"></div>
                            <div class="mkt-radar-marker" style="left: ${radarPosPct.toFixed(1)}%;"></div>
                        </div>
                    </div>
                </div>
            </article>
        `;

        // 2. Six Core KPI Strip
        const spx = bySym.get('^GSPC') || {};
        const ndx = bySym.get('^NDX') || {};
        const sox = bySym.get('^SOX') || {};
        const vix = bySym.get('^VIX') || {};
        const cyb = bySym.get('399006.SZ') || {};
        const tnx = bySym.get('^TNX') || {};
        const dxy = bySym.get('DX-Y.NYB') || {};
        const gc = bySym.get('GC=F') || {};
        const btc = bySym.get('BTCUSDT') || {};

        const glCls = (v) => {
            const n = toFiniteNum(v);
            if (n === null) return '';
            return n > 0 ? 'mkt-gl-up' : (n < 0 ? 'mkt-gl-dn' : '');
        };
        const cnCls = (v) => {
            const n = toFiniteNum(v);
            if (n === null) return '';
            return n > 0 ? 'mkt-cn-up' : (n < 0 ? 'mkt-cn-dn' : '');
        };

        const kpiGridHtml = `
            <section class="mkt-kpi-grid" aria-label="核心跨资产指标速览">
                <div class="mkt-kpi-card">
                    <div class="mkt-kpi-label">标普 500 / 纳指 100</div>
                    <div class="mkt-kpi-val tabular-nums">${fmtPrice(spx.close)}</div>
                    <div class="mkt-kpi-sub tabular-nums">
                        <span class="${glCls(spx.chg_1d)}">SPX ${fmtPctWithArrow(spx.chg_1d)}</span>
                        <span>· NDX ${fmtPct(ndx.chg_1d)}</span>
                    </div>
                </div>
                <div class="mkt-kpi-card">
                    <div class="mkt-kpi-label">费城半导体 (SOX)</div>
                    <div class="mkt-kpi-val tabular-nums">${fmtPrice(sox.close)}</div>
                    <div class="mkt-kpi-sub tabular-nums">
                        <span class="${glCls(sox.chg_1d)}">1D ${fmtPctWithArrow(sox.chg_1d)}</span>
                        <span class="${glCls(sox.chg_20d)}">· 20D ${fmtPct(sox.chg_20d)}</span>
                    </div>
                </div>
                <div class="mkt-kpi-card">
                    <div class="mkt-kpi-label">创业板指 (399006)</div>
                    <div class="mkt-kpi-val tabular-nums ${cnCls(cyb.chg_1d)}">${fmtPrice(cyb.close)}</div>
                    <div class="mkt-kpi-sub tabular-nums">
                        <span class="${cnCls(cyb.chg_1d)}">1D ${fmtPctWithArrow(cyb.chg_1d)}</span>
                        <span>· 成交 ${fmtYi(ms.chinext_turnover_yi, 0)}</span>
                    </div>
                </div>
                <div class="mkt-kpi-card">
                    <div class="mkt-kpi-label">A 股两市成交 / 广度</div>
                    <div class="mkt-kpi-val tabular-nums">${fmtYi(ms.hs_turnover_yi, 0)}</div>
                    <div class="mkt-kpi-sub tabular-nums">
                        <span class="mkt-cn-up">涨 ${ms.total_up || 0}</span> / <span class="mkt-cn-dn">跌 ${ms.total_down || 0}</span>
                        <span>(${toFiniteNum(ms.up_ratio_pct)?.toFixed(0) ?? 0}%)</span>
                    </div>
                </div>
                <div class="mkt-kpi-card">
                    <div class="mkt-kpi-label">10Y 美债 / 美元 DXY</div>
                    <div class="mkt-kpi-val tabular-nums">${fmtPrice(tnx.close)}%</div>
                    <div class="mkt-kpi-sub tabular-nums">
                        <span>DXY ${fmtPrice(dxy.close)}</span>
                        <span>· VIX ${fmtPrice(vix.close)}</span>
                    </div>
                </div>
                <div class="mkt-kpi-card">
                    <div class="mkt-kpi-label">黄金 / 比特币</div>
                    <div class="mkt-kpi-val tabular-nums">${fmtPrice(gc.close)}</div>
                    <div class="mkt-kpi-sub tabular-nums">
                        <span class="${glCls(gc.chg_1d)}">GC ${fmtPct(gc.chg_1d)}</span>
                        <span class="${glCls(btc.chg_20d)}">· BTC ${fmtPrice(btc.close)} (${fmtPct(btc.chg_20d)})</span>
                    </div>
                </div>
            </section>
        `;

        // 3. LLM Macro Narrative & Weekly Calendar
        const commentaryHtml = `
            <section class="kami-card mkt-panel" aria-labelledby="mktCommentaryTitle">
                <div class="mkt-panel-head">
                    <div>
                        <h3 id="mktCommentaryTitle" class="mkt-panel-title">全球宏观主线、催化解读与未来一周日历</h3>
                        <p class="mkt-panel-sub">由 Gemini TradingAgents Brief 结合实盘行情与实时宏微观催化综合撰写</p>
                    </div>
                </div>
                <div class="mkt-prose">${this.renderSafeMarketMarkdown(issue.commentary)}</div>
            </section>
        `;

        // 4. Risk Radar Factor Breakdown + Cross-Asset Divergences
        const factors = Array.isArray(radar.factors) ? radar.factors : [];
        const divergences = Array.isArray(radar.divergences) ? radar.divergences : [];
        const radarPanelHtml = `
            <section class="kami-card mkt-panel" aria-labelledby="mktRadarTitle">
                <div class="mkt-panel-head">
                    <div>
                        <h3 id="mktRadarTitle" class="mkt-panel-title">风险偏好雷达因子拆解与跨资产背离识别</h3>
                        <p class="mkt-panel-sub">确定性量化评分模型（-100 极度防守 ～ +100 全面扩张）</p>
                    </div>
                </div>
                <div class="mkt-two-col">
                    <div class="mkt-subbox">
                        <h4 class="mkt-subbox-title">量化因子得分明细（综合 ${radarScoreText} / 100）</h4>
                        <div tabindex="0" role="region" aria-label="风险偏好雷达因子表" class="mkt-table-wrap">
                            <table class="mkt-table mkt-table--compact">
                                <caption class="visually-hidden">风险偏好量化因子得分</caption>
                                <thead>
                                    <tr>
                                        <th scope="col">维度因子</th>
                                        <th scope="col" class="mkt-num">贡献分</th>
                                        <th scope="col">量化说明</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    ${factors.map(f => {
                                        const pts = toFiniteNum(f.points) ?? 0;
                                        return `
                                            <tr>
                                                <th scope="row" class="mkt-row-head">${this.escapeHtml(f.name || '')}</th>
                                                <td class="mkt-num ${pts >= 0 ? 'mkt-gl-up' : 'mkt-gl-dn'}"><strong>${pts >= 0 ? '+' : ''}${pts.toFixed(1)}</strong></td>
                                                <td class="mkt-note-cell">${this.escapeHtml(f.note || '')}</td>
                                            </tr>
                                        `;
                                    }).join('')}
                                </tbody>
                            </table>
                        </div>
                    </div>
                    <div class="mkt-subbox">
                        <h4 class="mkt-subbox-title">核心跨资产背离与结构信号</h4>
                        ${divergences.length > 0 ? `
                            <ul class="mkt-divergence-list">
                                ${divergences.map((d, idx) => `
                                    <li class="mkt-divergence-item">
                                        <span class="mkt-div-num tabular-nums">${String(idx + 1).padStart(2, '0')}</span>
                                        <span>${this.escapeHtml(d)}</span>
                                    </li>
                                `).join('')}
                            </ul>
                        ` : `<p class="mkt-empty-note">当前跨资产方向相对一致，未触发极端背离警报。</p>`}
                    </div>
                </div>
            </section>
        `;

        // 5. Six Global Cross-Asset Matrix (International Convention: Green Up / Red Down)
        const groups = [];
        const seenGroups = new Set();
        assets.forEach(a => {
            if (!seenGroups.has(a.group)) {
                seenGroups.add(a.group);
                groups.push({ key: a.group, label: a.group_zh || a.group });
            }
        });
        if (this.selectedMarketGroup !== 'all' && !seenGroups.has(this.selectedMarketGroup)) {
            this.selectedMarketGroup = 'all';
        }

        const filteredAssets = assets.filter(a => {
            if (this.selectedMarketGroup !== 'all' && a.group !== this.selectedMarketGroup) return false;
            if (keyword) {
                const hay = `${a.label || ''} ${a.symbol || ''} ${a.group_zh || ''} ${a.trend || ''}`.toLowerCase();
                if (!hay.includes(keyword)) return false;
            }
            return true;
        });

        const assetRowsHtml = filteredAssets.length === 0
            ? `<tr><td colspan="10" class="mkt-empty-cell">当前筛选条件下无匹配标的。</td></tr>`
            : filteredAssets.map(a => {
                const trendStr = String(a.trend || '');
                const trendCls = trendStr.includes('多') ? 'mkt-pill-bull' : (trendStr.includes('空') ? 'mkt-pill-bear' : 'mkt-pill-flat');
                const spark = this.renderMarketSparkSvg(a.spark, (toFiniteNum(a.chg_20d) ?? 0) >= 0);
                return `
                    <tr>
                        <th scope="row" class="mkt-row-head">
                            <span class="mkt-asset-name">${this.escapeHtml(a.label || a.symbol)}</span>
                            <span class="mkt-asset-code">${this.escapeHtml(a.symbol)} · ${this.escapeHtml(a.date || '')}</span>
                        </th>
                        <td class="mkt-num"><strong>${fmtPrice(a.close)}</strong></td>
                        <td class="mkt-num ${glCls(a.chg_1d)}"><strong>${fmtPctWithArrow(a.chg_1d)}</strong></td>
                        <td class="mkt-num ${glCls(a.chg_5d)}">${fmtPct(a.chg_5d)}</td>
                        <td class="mkt-num ${glCls(a.chg_20d)}">${fmtPct(a.chg_20d)}</td>
                        <td class="mkt-num ${glCls(a.chg_60d)}">${fmtPct(a.chg_60d)}</td>
                        <td class="mkt-num">${fmtPrice(a.rsi14)}</td>
                        <td class="mkt-num">${toFiniteNum(a.pos_52w_pct) !== null ? `${Math.round(a.pos_52w_pct)}%` : '—'}</td>
                        <td><span class="mkt-trend-pill ${trendCls}">${this.escapeHtml(trendStr)}</span></td>
                        <td class="mkt-spark-cell">${spark}</td>
                    </tr>
                `;
            }).join('');

        const matrixHtml = `
            <section class="kami-card mkt-panel" aria-labelledby="mktMatrixTitle">
                <div class="mkt-panel-head">
                    <div>
                        <div class="mkt-title-row">
                            <h3 id="mktMatrixTitle" class="mkt-panel-title">全球六大跨资产实盘全景矩阵</h3>
                            <span class="mkt-color-legend mkt-legend-global" title="全球跨资产矩阵遵循国际惯例">
                                <span class="mkt-gl-up">▲ 绿涨</span> / <span class="mkt-gl-dn">▼ 红跌</span>
                            </span>
                        </div>
                        <p class="mkt-panel-sub">共监控 ${assets.length} 个全球核心基准 · 附 RSI14、52 周分位、均线状态与近 25 日趋势线</p>
                    </div>
                </div>

                <div class="mkt-filter-bar" role="group" aria-label="按资产类别筛选">
                    <button type="button" data-market-group="all" class="btn-chip ${this.selectedMarketGroup === 'all' ? 'active' : ''}">
                        <span>全部市场</span><span class="chip-count">(${assets.length})</span>
                    </button>
                    ${groups.map(g => {
                        const cnt = assets.filter(a => a.group === g.key).length;
                        return `
                            <button type="button" data-market-group="${this.escapeHtml(g.key)}" class="btn-chip ${this.selectedMarketGroup === g.key ? 'active' : ''}">
                                <span>${this.escapeHtml(g.label)}</span><span class="chip-count">(${cnt})</span>
                            </button>
                        `;
                    }).join('')}
                </div>

                <div tabindex="0" role="region" aria-labelledby="mktMatrixTitle" class="mkt-table-wrap">
                    <table class="mkt-table">
                        <caption class="visually-hidden">全球六大跨资产实盘全景矩阵（国际惯例绿涨红跌）</caption>
                        <thead>
                            <tr>
                                <th scope="col">标的 / 日期</th>
                                <th scope="col" class="mkt-num">最新价</th>
                                <th scope="col" class="mkt-num">1D</th>
                                <th scope="col" class="mkt-num">5D</th>
                                <th scope="col" class="mkt-num">20D</th>
                                <th scope="col" class="mkt-num">60D</th>
                                <th scope="col" class="mkt-num">RSI14</th>
                                <th scope="col" class="mkt-num">52W分位</th>
                                <th scope="col">均线状态</th>
                                <th scope="col">25日走势</th>
                            </tr>
                        </thead>
                        <tbody>${assetRowsHtml}</tbody>
                    </table>
                </div>
            </section>
        `;

        // 6. China A-Share & ChiNext Deep Dive (Domestic Convention: Red Up / Green Down)
        const cybBars = Array.isArray(cyb.bars_90) ? cyb.bars_90 : [];
        const cybSvg = this.renderChiNextCandleSvg(cybBars, '创业板指 (399006.SZ) 近 90 交易日走势（A 股红涨绿跌）');
        const secSvg = this.renderSectorBarSvg(ashare.industries_primary_top || [], ashare.industries_primary_bottom || []);

        const filterRows = (rows) => {
            const arr = Array.isArray(rows) ? rows : [];
            if (!keyword) return arr;
            return arr.filter(r => `${r.name || ''} ${r.code || ''} ${r.leader_name || ''}`.toLowerCase().includes(keyword));
        };

        const idxSnapRows = filterRows(ashare.indices_snapshot || []);
        const cybStockRows = filterRows((ashare.chinext && ashare.chinext.top_turnover) || []);
        const activeSub = this.selectedMarketSubtab || 'cyb';

        const subtabs = [
            { id: 'cyb', label: '创业板权重与宽基广度' },
            { id: 'top', label: '一级行业领涨 Top 12' },
            { id: 'bot', label: '逆势领跌 Bottom 8' },
            { id: 'flow', label: '主力资金净流入 Top 10' },
            { id: '20d', label: '20日中期主线 Top 10' },
            { id: 'concept', label: '热门概念 Top 12' }
        ];

        const cybPaneHtml = `
            <div class="mkt-two-col">
                <div class="mkt-subbox">
                    <h4 class="mkt-subbox-title">A 股主要宽基指数成交与广度</h4>
                    <div tabindex="0" role="region" aria-label="A 股宽基指数成交与广度" class="mkt-table-wrap">
                        <table class="mkt-table mkt-table--compact">
                            <caption class="visually-hidden">A 股宽基指数成交与广度</caption>
                            <thead>
                                <tr>
                                    <th scope="col">指数</th>
                                    <th scope="col" class="mkt-num">点位</th>
                                    <th scope="col" class="mkt-num">单日</th>
                                    <th scope="col" class="mkt-num">成交额</th>
                                    <th scope="col" class="mkt-num">涨/跌家数</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${idxSnapRows.length === 0 ? `<tr><td colspan="5" class="mkt-empty-cell">暂无宽基数据</td></tr>` : idxSnapRows.map(r => `
                                    <tr>
                                        <th scope="row" class="mkt-row-head">
                                            <span class="mkt-asset-name">${this.escapeHtml(r.name || '')}</span>
                                            <span class="mkt-asset-code">${this.escapeHtml(r.code || '')}</span>
                                        </th>
                                        <td class="mkt-num">${fmtPrice(r.close)}</td>
                                        <td class="mkt-num ${cnCls(r.chg_1d_pct)}"><strong>${fmtPctWithArrow(r.chg_1d_pct, false)}</strong></td>
                                        <td class="mkt-num">${fmtYi(r.turnover_yi, 1)}</td>
                                        <td class="mkt-num"><span class="mkt-cn-up">${r.up || 0}</span> / <span class="mkt-cn-dn">${r.down || 0}</span></td>
                                    </tr>
                                `).join('')}
                            </tbody>
                        </table>
                    </div>
                </div>
                <div class="mkt-subbox">
                    <h4 class="mkt-subbox-title">创业板成交额 Top 10 核心股（全板块 ${(ashare.chinext && ashare.chinext.total_stocks) || 0} 家）</h4>
                    <div tabindex="0" role="region" aria-label="创业板成交额前十核心股" class="mkt-table-wrap">
                        <table class="mkt-table mkt-table--compact">
                            <caption class="visually-hidden">创业板成交额前十核心股</caption>
                            <thead>
                                <tr>
                                    <th scope="col">股票</th>
                                    <th scope="col" class="mkt-num">现价</th>
                                    <th scope="col" class="mkt-num">当日</th>
                                    <th scope="col" class="mkt-num">5日</th>
                                    <th scope="col" class="mkt-num">20日</th>
                                    <th scope="col" class="mkt-num">成交额</th>
                                    <th scope="col" class="mkt-num">主力净流</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${cybStockRows.length === 0 ? `<tr><td colspan="7" class="mkt-empty-cell">暂无创业板个股数据</td></tr>` : cybStockRows.map(r => `
                                    <tr>
                                        <th scope="row" class="mkt-row-head">
                                            <span class="mkt-asset-name">${this.escapeHtml(r.name || '')}</span>
                                            <span class="mkt-asset-code">${this.escapeHtml(r.code || '')}</span>
                                        </th>
                                        <td class="mkt-num">${fmtPrice(r.price)}</td>
                                        <td class="mkt-num ${cnCls(r.chg_1d_pct)}"><strong>${fmtPctWithArrow(r.chg_1d_pct, false)}</strong></td>
                                        <td class="mkt-num ${cnCls(r.chg_5d_pct)}">${fmtPct(r.chg_5d_pct, false)}</td>
                                        <td class="mkt-num ${cnCls(r.chg_20d_pct)}">${fmtPct(r.chg_20d_pct, false)}</td>
                                        <td class="mkt-num">${fmtYi(r.turnover_yi, 1)}</td>
                                        <td class="mkt-num ${cnCls(r.net_inflow_yi)}">${fmtSignedYi(r.net_inflow_yi)}</td>
                                    </tr>
                                `).join('')}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        `;

        const subtabContentMap = {
            cyb: cybPaneHtml,
            top: this.renderAshareBoardTableHtml(filterRows(ashare.industries_primary_top || []), 'A 股一级行业领涨 Top 12'),
            bot: this.renderAshareBoardTableHtml(filterRows(ashare.industries_primary_bottom || []), 'A 股逆势领跌 Bottom 8'),
            flow: this.renderAshareBoardTableHtml(filterRows(ashare.industries_inflow_top || []), 'A 股主力资金净流入 Top 10'),
            '20d': this.renderAshareBoardTableHtml(filterRows(ashare.industries_20d_top || []), 'A 股 20 日中期主线 Top 10'),
            concept: this.renderAshareBoardTableHtml(filterRows(ashare.concepts_top || []), 'A 股热门概念 Top 12')
        };

        const ashareHtml = `
            <section class="kami-card mkt-panel" aria-labelledby="mktAshareTitle">
                <div class="mkt-panel-head">
                    <div>
                        <div class="mkt-title-row">
                            <h3 id="mktAshareTitle" class="mkt-panel-title">中国 A 股与创业板全行业深度透视</h3>
                            <span class="mkt-color-legend mkt-legend-cn" title="A 股专区遵循本土惯例">
                                <span class="mkt-cn-up">▲ 红涨</span> / <span class="mkt-cn-dn">▼ 绿跌</span>
                            </span>
                        </div>
                        <p class="mkt-panel-sub tabular-nums">
                            截至 ${this.escapeHtml(ashare.as_of || issue.date || '')} · 沪深成交 ${fmtYi(ms.hs_turnover_yi, 1)} · 创业板占比 ${toFiniteNum(ms.chinext_turnover_share_pct)?.toFixed(1) ?? 0}% · 创业板相对沪深300 超额 ${fmtPct(ms.chinext_vs_csi300_spread_pct, false)}
                        </p>
                    </div>
                </div>

                <div class="mkt-charts-stack">
                    <div tabindex="0" role="region" aria-label="创业板指近 90 交易日 K 线走势图" class="mkt-chart-scroll">
                        ${cybSvg}
                    </div>
                    <div tabindex="0" role="region" aria-label="A 股一级行业单日涨跌幅极值分布图" class="mkt-chart-scroll">
                        ${secSvg}
                    </div>
                </div>

                <div class="mkt-subtabs-bar" role="tablist" focusgroup="tablist nomemory" aria-label="A 股板块深度视图切换">
                    ${subtabs.map(st => `
                        <button type="button"
                                role="tab"
                                id="mktSubTab-${st.id}"
                                aria-selected="${activeSub === st.id ? 'true' : 'false'}"
                                ${activeSub === st.id ? 'focusgroupstart' : ''}
                                data-market-subtab="${st.id}"
                                class="mkt-subtab-btn">
                            <span>${this.escapeHtml(st.label)}</span>
                        </button>
                    `).join('')}
                </div>

                <div class="mkt-subtab-panel" role="tabpanel" aria-labelledby="mktSubTab-${this.escapeHtml(activeSub)}">
                    ${subtabContentMap[activeSub] || cybPaneHtml}
                </div>
            </section>
        `;

        // 7. Desk High-Dislocation Candidates
        const candidates = Array.isArray(radar.desk_candidates) ? radar.desk_candidates : [];
        const deskHtml = candidates.length > 0 ? `
            <section class="kami-card mkt-panel" aria-labelledby="mktDeskTitle">
                <div class="mkt-panel-head">
                    <div>
                        <h3 id="mktDeskTitle" class="mkt-panel-title">交易台联动：高异动 / 极值深挖候选池</h3>
                        <p class="mkt-panel-sub">触发极端 RSI14、单日剧烈波动或 20 日大幅偏离的跨资产标的，可直接交由 <code>/gemini-tradingagents</code> 发起五阶段波段深挖</p>
                    </div>
                </div>
                <div class="mkt-cand-grid">
                    ${candidates.map(c => {
                        const isAshareSym = String(c.symbol || '').endsWith('.SS') || String(c.symbol || '').endsWith('.SZ');
                        const pctClsFn = isAshareSym ? cnCls : glCls;
                        return `
                            <article class="mkt-cand-card">
                                <div class="mkt-cand-top">
                                    <strong>${this.escapeHtml(c.label || c.symbol)}</strong>
                                    <span class="mkt-code-pill">${this.escapeHtml(c.symbol || '')}</span>
                                </div>
                                <div class="mkt-cand-px tabular-nums">
                                    <span>${fmtPrice(c.close)}</span>
                                    <span class="${pctClsFn(c.chg_1d)}">${fmtPctWithArrow(c.chg_1d)}</span>
                                    <span class="mkt-muted">· 20D ${fmtPct(c.chg_20d)}</span>
                                </div>
                                <div class="mkt-cand-meta">
                                    <span>${this.escapeHtml(c.group_zh || '')}</span>
                                    ${c.rsi14 !== null && c.rsi14 !== undefined ? `<span>RSI14 ${fmtPrice(c.rsi14)}</span>` : ''}
                                    ${c.trend ? `<span>${this.escapeHtml(c.trend)}</span>` : ''}
                                </div>
                                <p class="mkt-cand-why">${this.escapeHtml(c.reason || '')}</p>
                            </article>
                        `;
                    }).join('')}
                </div>
            </section>
        ` : '';

        mountEl.innerHTML = leadHtml + kpiGridHtml + commentaryHtml + radarPanelHtml + matrixHtml + ashareHtml + deskHtml;
    }
};
