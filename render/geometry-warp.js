// 构图 - 几何变换核心（纯逻辑，不碰 DOM）
//
// 坐标空间：
//   源图 S（内容编辑底图，W×H）
//     -> 镜头校正：按归一化半径做径向拉伸 / 压缩（桶形 / 枕形）
//     -> 水平调平：整张画面绕中心旋转 angle（度）
//     -> 输出 D（与源图同尺寸 W×H；旋转 / 畸变后空出来的角为透明）
//     -> 裁切：D 上的归一化矩形 { x, y, w, h }
//
// 预览只做「镜头校正 + 旋转」的整图重绘；导出与压平走同一条反查路径：
//   输出像素 -> 逆旋转 -> 径向畸变反查 -> 源图坐标 -> 双线性采样。
// 这样旋转、畸变和裁切在预览与保存时用的是同一套几何，不会出现预览对不上的问题。
(function (root) {
    'use strict'

    // 畸变滑块 ±100 对应的径向系数上限。数值再大边缘会被拉得太夸张，
    // 也不利于自动裁切找回没有空边的画面。
    const DISTORT_MAX = 0.45
    // 自动裁切在画面边缘留出的安全距离（源图像素）：避开双线性采样在边界上的半透明。
    const EDGE_MARGIN = 1.2

    function clamp(v, lo, hi) {
        return v < lo ? lo : (v > hi ? hi : v)
    }

    function tick() {
        return new Promise((resolve) => setTimeout(resolve, 0))
    }

    // 输出像素 (x, y) 反查源图坐标。angle 是画面顺时针旋转的角度（度），
    // distort 是 -100 ~ +100 的滑块值：负值修正桶形，正值修正枕形。
    function mapToSource(x, y, W, H, angle, distort) {
        const cx = W * 0.5
        const cy = H * 0.5
        const dx = x - cx
        const dy = y - cy
        const rad = angle * Math.PI / 180
        const c = Math.cos(rad)
        const s = Math.sin(rad)
        // 逆旋转：输出坐标回到「只做镜头校正、还没旋转」的坐标系
        const rx = dx * c + dy * s
        const ry = -dx * s + dy * c
        const norm = 0.5 * Math.sqrt(W * W + H * H)
        const r2 = (rx * rx + ry * ry) / (norm * norm)
        const k = clamp(distort, -100, 100) / 100 * DISTORT_MAX
        const f = 1 + k * r2
        return { x: cx + rx * f, y: cy + ry * f }
    }

    // 双线性采样（按 alpha 预乘后插值，避免透明边缘出现黑边 / 灰边）。
    // 传入的是「连续像素坐标」：画布左上角为 0，像素 i 的中心在 i + 0.5；
    // 越界返回全透明：旋转 / 畸变后在画面外留出的角保持透明，不被边缘像素拉花。
    function sample(src, W, H, x, y, out, o) {
        if (!(x >= 0 && x <= W && y >= 0 && y <= H)) {
            out[o] = 0
            out[o + 1] = 0
            out[o + 2] = 0
            out[o + 3] = 0
            return
        }
        const xi = x - 0.5
        const yi = y - 0.5
        const x0 = Math.floor(xi)
        const y0 = Math.floor(yi)
        const fx = xi - x0
        const fy = yi - y0
        const w00 = (1 - fx) * (1 - fy)
        const w10 = fx * (1 - fy)
        const w01 = (1 - fx) * fy
        const w11 = fx * fy
        let pr = 0
        let pg = 0
        let pb = 0
        let pa = 0
        for (let j = 0; j < 2; j++) {
            const yy = y0 + j
            if (yy < 0 || yy >= H) continue
            for (let i = 0; i < 2; i++) {
                const xx = x0 + i
                if (xx < 0 || xx >= W) continue
                const so = (yy * W + xx) * 4
                const w = i === 0 ? (j === 0 ? w00 : w01) : (j === 0 ? w10 : w11)
                if (!w) continue
                const a = src[so + 3] / 255
                if (!a) continue
                const aw = a * w
                pr += src[so] * aw
                pg += src[so + 1] * aw
                pb += src[so + 2] * aw
                pa += aw
            }
        }
        if (pa <= 0) {
            out[o] = 0
            out[o + 1] = 0
            out[o + 2] = 0
            out[o + 3] = 0
            return
        }
        out[o] = pr / pa
        out[o + 1] = pg / pa
        out[o + 2] = pb / pa
        out[o + 3] = pa * 255
    }

    // 把源图按「镜头校正 + 水平调平」重绘到同尺寸画布。y0 / y1 为要处理的输出行，
    // warp() 一次算完，warpChunked() 分行处理并在行间让出主线程，导出大图时界面不冻结。
    function warpRows(src, W, H, angle, distort, out, y0, y1) {
        const rad = angle * Math.PI / 180
        const c = Math.cos(rad)
        const s = Math.sin(rad)
        const cx = W * 0.5
        const cy = H * 0.5
        const invNorm2 = 1 / (0.25 * (W * W + H * H))
        const k = clamp(distort, -100, 100) / 100 * DISTORT_MAX
        for (let y = y0; y < y1; y++) {
            const py = y + 0.5
            const dy = py - cy
            let o = y * W * 4
            for (let x = 0; x < W; x++, o += 4) {
                const px = x + 0.5
                const dx = px - cx
                const rx = dx * c + dy * s
                const ry = -dx * s + dy * c
                const f = 1 + k * (rx * rx + ry * ry) * invNorm2
                sample(src, W, H, cx + rx * f, cy + ry * f, out, o)
            }
        }
    }

    function newCanvas(W, H) {
        const c = document.createElement('canvas')
        c.width = W
        c.height = H
        return c
    }

    function readPixels(canvas) {
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (!ctx) return null
        try {
            return ctx.getImageData(0, 0, canvas.width, canvas.height)
        } catch (e) {
            return null
        }
    }

    // 同步版本：预览用（源图已经缩到 2MP 左右，一次算完足够快）
    function warp(canvas, angle, distort) {
        const W = canvas.width | 0
        const H = canvas.height | 0
        if (!(W > 0 && H > 0)) return canvas
        const img = readPixels(canvas)
        if (!img) return canvas
        const out = newCanvas(W, H)
        const octx = out.getContext('2d')
        if (!octx) return canvas
        const dst = octx.createImageData(W, H)
        warpRows(img.data, W, H, angle, distort, dst.data, 0, H)
        octx.putImageData(dst, 0, 0)
        return out
    }

    // 异步分块版本：保存 / 压平用。每块之间让出主线程，24MP 也只会卡顿一小下。
    async function warpChunked(canvas, angle, distort, opts) {
        const W = canvas.width | 0
        const H = canvas.height | 0
        if (!(W > 0 && H > 0)) return canvas
        const img = readPixels(canvas)
        if (!img) return null
        const out = newCanvas(W, H)
        const octx = out.getContext('2d')
        if (!octx) return null
        const dst = octx.createImageData(W, H)
        // 每次处理约 8 万像素：4K 图约 100 行一块，既不会太碎，也不会一口气卡住
        const rows = Math.max(16, Math.round(80000 / W))
        for (let y = 0; y < H; y += rows) {
            warpRows(img.data, W, H, angle, distort, dst.data, y, Math.min(H, y + rows))
            if (y + rows < H) {
                if (opts && opts.onProgress) {
                    try { opts.onProgress(Math.min(1, (y + rows) / H)) } catch (e) { /* 忽略 */ }
                }
                await tick()
            }
        }
        octx.putImageData(dst, 0, 0)
        return out
    }

    function fullRect() {
        return { x: 0, y: 0, w: 1, h: 1 }
    }

    function isFullRect(r) {
        return !r || (r.x <= 1e-4 && r.y <= 1e-4 && r.w >= 1 - 1e-4 && r.h >= 1 - 1e-4)
    }

    // 裁切框在给定的旋转 / 畸变下是否还完整落在源图里：沿矩形四边采样，
    // 任意一点反查后越界就说明这条边会露出空白。
    function rectFits(W, H, angle, distort, cx, cy, hw, hh) {
        const N = 48
        function inside(x, y) {
            const p = mapToSource(x, y, W, H, angle, distort)
            return p.x >= EDGE_MARGIN && p.x <= W - EDGE_MARGIN &&
                p.y >= EDGE_MARGIN && p.y <= H - EDGE_MARGIN
        }
        for (let i = 0; i <= N; i++) {
            const t = i / N
            if (!inside(cx - hw + t * hw * 2, cy - hh)) return false
            if (!inside(cx - hw + t * hw * 2, cy + hh)) return false
            if (!inside(cx - hw, cy - hh + t * hh * 2)) return false
            if (!inside(cx + hw, cy - hh + t * hh * 2)) return false
        }
        return true
    }

    // 自动裁切：在「当前比例 + 当前旋转 / 畸变」下找最大的居中矩形，
    // 保证四边都不会露出空白。aspect 为像素宽高比（宽 / 高）；不传时按整图比例。
    // bounds（归一化矩形）可选：只在当前裁切框里找，避免把用户已经框好的构图又放大回去。
    function autoCrop(W, H, angle, distort, aspect, bounds) {
        if (!(W > 0 && H > 0)) return fullRect()
        const a = aspect > 0 ? aspect : W / H
        const bx0 = clamp(bounds ? bounds.x : 0, 0, 1) * W
        const by0 = clamp(bounds ? bounds.y : 0, 0, 1) * H
        const bx1 = clamp(bounds ? bounds.x + bounds.w : 1, 0, 1) * W
        const by1 = clamp(bounds ? bounds.y + bounds.h : 1, 0, 1) * H
        const cx = (bx0 + bx1) * 0.5
        const cy = (by0 + by1) * 0.5
        // t = 1 时矩形已经贴到允许范围的一条边，再大也放不进画布 / 当前裁切框
        const maxX = Math.min(cx - bx0, (cy - by0) * a)
        const maxY = maxX / a
        let lo = 0
        let hi = 1
        for (let i = 0; i < 24; i++) {
            const mid = (lo + hi) / 2
            if (rectFits(W, H, angle, distort, cx, cy, maxX * mid, maxY * mid)) lo = mid
            else hi = mid
        }
        // 留一点余量，避免正好压在边界上出现一圈半透明；
        // 当前裁切框本身已经完整落在源图里时（lo = 1）保持不变，反复点「自动裁切」不会越裁越小。
        const t = lo >= 0.999 ? 1 : Math.max(0.01, lo * 0.995)
        const hw = maxX * t
        const hh = maxY * t
        return {
            x: (cx - hw) / W,
            y: (cy - hh) / H,
            w: (hw * 2) / W,
            h: (hh * 2) / H,
        }
    }

    function normalizeRect(r) {
        if (!r) return fullRect()
        let x0 = clamp(r.x, 0, 1)
        let y0 = clamp(r.y, 0, 1)
        let x1 = clamp(r.x + r.w, 0, 1)
        let y1 = clamp(r.y + r.h, 0, 1)
        if (x1 < x0) { const t = x0; x0 = x1; x1 = t }
        if (y1 < y0) { const t = y0; y0 = y1; y1 = t }
        const w = Math.max(1e-3, x1 - x0)
        const h = Math.max(1e-3, y1 - y0)
        return { x: x0, y: y0, w: Math.min(w, 1 - x0), h: Math.min(h, 1 - y0) }
    }

    // 按归一化裁切框裁出最终画面。整图时返回 null，交给调用方沿用原画布，
    // 避免多一次不必要的整图复制。
    function cropCanvas(canvas, rect) {
        if (!canvas) return null
        const r = normalizeRect(rect)
        if (isFullRect(r)) return null
        const W = canvas.width
        const H = canvas.height
        const x = clamp(Math.round(r.x * W), 0, W - 1)
        const y = clamp(Math.round(r.y * H), 0, H - 1)
        const w = clamp(Math.round(r.w * W), 1, W - x)
        const h = clamp(Math.round(r.h * H), 1, H - y)
        if (w >= W && h >= H) return null
        const out = newCanvas(w, h)
        const ctx = out.getContext('2d')
        if (!ctx) return null
        ctx.drawImage(canvas, x, y, w, h, 0, 0, w, h)
        return out
    }

    // 把当前的裁切框换算成「源图像素」后的宽高，用于状态栏显示与保存前提示。
    function cropPixelSize(W, H, rect) {
        const r = normalizeRect(rect)
        return {
            w: Math.max(1, Math.round(r.w * W)),
            h: Math.max(1, Math.round(r.h * H)),
        }
    }

    root.GeometryWarp = {
        DISTORT_MAX,
        mapToSource,
        warp,
        warpChunked,
        fullRect,
        isFullRect,
        normalizeRect,
        autoCrop,
        cropCanvas,
        cropPixelSize,
    }
})(typeof self !== 'undefined' ? self : this)
