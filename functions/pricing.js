/**
 * pricing.js
 * Bảng giá lấy từ panel (/api/external/pricing) thay vì hardcode trong .env.
 *
 * Ba tầng, theo thứ tự ưu tiên:
 *   1. Cache trong RAM (60s)  — panel không bị hỏi lại cho mỗi lần bấm nút.
 *   2. Panel                  — nguồn thật, sửa trên /pricing là áp dụng ngay.
 *   3. configs/settings.js    — dự phòng khi panel sập.
 *
 * Tầng 3 quan trọng: panel chết KHÔNG được làm bot ngừng bán. Giá cache cũ vẫn
 * đúng hơn là không bán được gì. Chỉ Auto Badge là bắt buộc phải có panel, vì
 * panel mới là nơi chạy engine.
 *
 * Giá CTV (2026-10-21): ai là CTV do panel quyết (trang Resellers) — hỏi qua
 * /api/external/pricing/buyer/:id, cache 60s mỗi người. Món nào có giá CTV
 * (resellerPrice, resellerPricePerItem, resellerMonthlyPrice) thì CTV trả giá
 * đó, không có thì giá thường. Panel không trả lời được → lần biết gần nhất,
 * chưa biết lần nào thì coi là khách thường (giá thường).
 */

const axios = require("axios");

const TTL = 60_000;
let cache = { data: null, at: 0 };
const resellerCache = new Map(); // userId → { reseller, at }

const BASE = () => process.env.PANEL_API_URL;
const KEY = () => process.env.PANEL_API_KEY;

function isEnabled() {
    return !!BASE() && !!KEY();
}

/** Giá dự phòng dựng từ .env, dùng khi panel không với tới được. */
function _fallback(client) {
    const s = client?.configs?.settings ?? {};
    return {
        autoBadge: { enabled: false, badges: {}, overshoot: 1.1 },
        autoQuest: {
            pricePerItem: s.questPricePerItem ?? 2000,
            monthlyPrice: s.monthlyQuestPrice ?? 50000,
        },
        _stale: true,
    };
}

/**
 * @param {object} client
 * @param {boolean} [force] bỏ qua cache (dùng sau khi vừa sửa giá trên panel)
 */
async function getPricing(client, force = false) {
    if (!force && cache.data && Date.now() - cache.at < TTL) return cache.data;
    if (!isEnabled()) return _fallback(client);

    try {
        const res = await axios.get(`${BASE()}/api/external/pricing`, {
            headers: { "x-api-key": KEY() },
            timeout: 8000,
            validateStatus: () => true,
        });
        if (res.status !== 200 || !res.data?.autoBadge) throw new Error(`HTTP ${res.status}`);
        cache = { data: res.data, at: Date.now() };
        return res.data;
    } catch {
        // Cache cũ còn hơn không có gì — giá đổi rất ít khi.
        if (cache.data) return cache.data;
        return _fallback(client);
    }
}

/**
 * Game badge (tiered) cần panel đọc được tiến độ của khách — bán cho mọi tài
 * khoản, có Nitro hay không (2026-10-21), nhưng bị ẩn khi check báo
 * `tieredAvailable: false`. Panel mới không gửi `requiresNitro` nữa; panel cũ
 * gửi nó đúng bằng "là badge tiered", nên suy ra từ loại badge là đủ.
 */
const readsProgress = (badge) => (badge.kind ?? "tiered") === "tiered";

/** Giá CTV hợp lệ là số > 0; còn lại = chưa đặt. */
const resellerPriceOf = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : null);

/**
 * Các mốc đang mở bán của một badge. Giá phẳng, không phụ thuộc Nitro.
 * `reseller`: người xem là CTV → `finalPrice` là giá CTV của mốc khi có
 * (`reseller: true` trên mốc). Số tiền thật vẫn lấy từ quote của panel.
 */
async function badgeTiers(client, badgeKey, { reseller = false } = {}) {
    const pricing = await getPricing(client);
    const badge = pricing.autoBadge?.badges?.[badgeKey];
    if (!pricing.autoBadge?.enabled || !badge) return [];
    return badge.tiers
        .filter((t) => t.enabled)
        .map((t) => {
            const ctv = reseller ? resellerPriceOf(t.resellerPrice) : null;
            return {
                ...t,
                unit: badge.unit,
                badgeKey,
                kind: badge.kind ?? "tiered",
                readsProgress: readsProgress(badge),
                finalPrice: ctv ?? Math.round(t.price),
                reseller: ctv !== null,
            };
        });
}

/** Badge nào đang có ít nhất một mốc mở bán. */
async function sellableBadges(client) {
    const pricing = await getPricing(client);
    if (!pricing.autoBadge?.enabled) return [];
    return Object.entries(pricing.autoBadge.badges ?? {})
        .filter(([, b]) => b.supported && b.tiers.some((t) => t.enabled))
        .map(([key, b]) => ({
            key,
            label: b.label,
            unit: b.unit,
            kind: b.kind ?? "tiered",
            readsProgress: readsProgress(b),
        }));
}

/**
 * Giá của một hệ thống auto, lấy từ panel, tự lùi về .env khi panel không với tới.
 *
 * Luôn trả về một số dương hợp lệ: giá 0 hoặc NaN lọt xuống AutoBank là tạo QR
 * 0đ, tức bán không công. Thà dùng giá .env cũ còn hơn.
 *
 * @param {"autoQuest"} feature
 * @param {string} field
 * @param {number} fallback  giá trong configs/settings.js
 */
async function priceOf(client, feature, field, fallback) {
    try {
        const pricing = await getPricing(client);
        const value = Number(pricing?.[feature]?.[field]);
        if (Number.isFinite(value) && value > 0) return Math.round(value);
    } catch {
        // rơi xuống fallback
    }
    return fallback;
}

/** Giá một quest lẻ. */
async function questPricePerItem(client) {
    return priceOf(
        client,
        "autoQuest",
        "pricePerItem",
        client?.configs?.settings?.questPricePerItem ?? 2000,
    );
}

/** Giá gói Auto Quest tháng. */
async function questMonthlyPrice(client) {
    return priceOf(
        client,
        "autoQuest",
        "monthlyPrice",
        client?.configs?.settings?.monthlyQuestPrice ?? 50000,
    );
}

/**
 * Người mua có phải CTV đang hoạt động trên panel không. Hỏi panel, cache 60s.
 * Panel không trả lời (sập, bản cũ chưa có route) → lần biết gần nhất, hoặc
 * false: tính nhầm giá thường cho CTV còn hơn tính nhầm giá CTV cho khách.
 */
async function isReseller(userId) {
    const id = String(userId || "");
    if (!/^\d{17,20}$/.test(id) || !isEnabled()) return false;
    const hit = resellerCache.get(id);
    if (hit && Date.now() - hit.at < TTL) return hit.reseller;
    try {
        const res = await axios.get(`${BASE()}/api/external/pricing/buyer/${id}`, {
            headers: { "x-api-key": KEY() },
            timeout: 8000,
            validateStatus: () => true,
        });
        if (res.status !== 200 || typeof res.data?.reseller !== "boolean") throw new Error(`HTTP ${res.status}`);
        if (resellerCache.size > 2000) {
            for (const [k, v] of resellerCache) if (Date.now() - v.at >= TTL) resellerCache.delete(k);
        }
        resellerCache.set(id, { reseller: res.data.reseller, at: Date.now() });
        return res.data.reseller;
    } catch {
        return hit?.reseller ?? false;
    }
}

/**
 * Giá Auto Quest cho một người mua: CTV trả giá CTV khi panel có đặt, còn lại
 * giá thường. kind: "item" (một quest lẻ) | "monthly" (một tháng).
 * → { price, reseller }   reseller: true = đang tính giá CTV
 */
async function questQuote(client, userId, kind) {
    const monthly = kind === "monthly";
    const regular = monthly ? await questMonthlyPrice(client) : await questPricePerItem(client);
    if (!(await isReseller(userId))) return { price: regular, reseller: false };
    const ctv = await priceOf(client, "autoQuest", monthly ? "resellerMonthlyPrice" : "resellerPricePerItem", null);
    return ctv ? { price: ctv, reseller: true } : { price: regular, reseller: false };
}

/**
 * Tài khoản ngân hàng đích cho QR của MỌI hệ thống thu tự động (Auto Panel,
 * Auto Quest lẻ + tháng, Auto Badge, Deco Gift). Panel là nguồn (trang Pricing →
 * Payment account), trả kèm trong /api/external/pricing. Panel sập hoặc owner
 * chưa chọn tài khoản nào → lùi về BANK_* trong .env, để QR không bao giờ thiếu
 * tài khoản mà ngừng bán. Dùng chung cache getPricing (60s), nên QR và embed
 * trong cùng một lượt tạo đơn luôn cùng một tài khoản.
 *
 * @returns {Promise<{bankCode: string, bankAccount: string, bankHolder: string}>}
 */
async function paymentAccount(client) {
    const s = client?.configs?.settings ?? {};
    const env = { bankCode: s.bankCode ?? "", bankAccount: s.bankAccount ?? "", bankHolder: s.bankHolder ?? "" };
    try {
        const a = (await getPricing(client))?.paymentAccount;
        if (a && a.bankCode && a.bankAccount && a.bankHolder) {
            return {
                bankCode: String(a.bankCode),
                bankAccount: String(a.bankAccount),
                bankHolder: String(a.bankHolder),
            };
        }
    } catch {
        // rơi xuống .env
    }
    return env;
}

function invalidate() {
    cache = { data: null, at: 0 };
    resellerCache.clear();
}

module.exports = {
    isEnabled,
    getPricing,
    badgeTiers,
    sellableBadges,
    priceOf,
    questPricePerItem,
    questMonthlyPrice,
    isReseller,
    questQuote,
    paymentAccount,
    invalidate,
};
