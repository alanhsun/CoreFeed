/**
 * CoreFeed v3.0 — Zero-FOUC 主题预初始化脚本 (CSP script-src 'self' 兼容)
 */
(() => {
    let saved = null;
    try {
        saved = localStorage.getItem('corefeed_theme');
    } catch (_) {
        saved = null;
    }
    const prefersDark = Boolean(
        window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    );
    if (saved === 'dark' || (!saved && prefersDark)) {
        document.documentElement.classList.add('dark');
    }
})();
