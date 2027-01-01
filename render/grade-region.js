// 特殊模式选区（天空 / 皮肤 / 水面）共用的基础工具。
//
// 自动选区都在缩略图上做：先缩到长边 256px，避免几千万像素的图逐像素跑 JS；
// 得到的权重图再按需放大成可编辑的蒙版画布。这里只放不依赖具体方案的通用函数，
// 每个方案的判定规则分别在 grade-sky.js / grade-skin.js / grade-water.js 里。
(function (root) {
    'use strict'

    function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v) }

    function smoothstep(a, b, x) {
        if (a === b) return x < a ? 0 : 1
        const t = clamp((x - a) / (b - a), 0, 1)
        return t * t * (3 - 2 * t)
    }

    // 缩到长边 maxEdge 并读出像素。返回 { w, h, data }，data 是 RGBA Uint8ClampedArray。
    function readThumb(src, maxEdge) {
        const edge = maxEdge || 256
        const sw = src && src.width ? src.width : 1
        const sh = src && src.height ? src.height : 1
        const sc = Math.min(1, edge / Math.max(1, sw, sh))
        const w = Math.max(1, Math.round(sw * sc))
        const h = Math.max(1, Math.round(sh * sc))
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const ctx = c.getContext('2d', { willReadFrequently: true })
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(src, 0, 0, sw, sh, 0, 0, w, h)
        const data = ctx.getImageData(0, 0, w, h).data
        c.width = 0
        c.height = 0
        return { w: w, h: h, data: data }
    }

    // 把 0..1 的权重图写成画布：RGB 写权重，alpha 固定 255（不透明）。
    // 若 alpha 也写成权重，之后 drawImage 到黑色底图做 source-over 时会把颜色再乘一次
    // alpha（0.5 → 0.25），羽化渐变被压成近乎硬边、效果一下就到 100%。
    function canvasFromMask(mask, w, h) {
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const ctx = c.getContext('2d')
        const img = ctx.createImageData(w, h)
        const d = img.data
        for (let k = 0, n = w * h; k < n; k++) {
            const a = Math.round(clamp(mask[k] || 0, 0, 1) * 255)
            d[k * 4] = a
            d[k * 4 + 1] = a
            d[k * 4 + 2] = a
            d[k * 4 + 3] = 255
        }
        ctx.putImageData(img, 0, 0)
        return c
    }

    // 横 / 纵两次盒式模糊，用来羽化选区边缘。输入 / 输出都是 0..1 的 Float32Array。
    function blurMask(src, w, h, radius) {
        const r = Math.max(0, Math.round(radius || 0))
        if (!r) return Float32Array.from(src)
        const n = w * h
        const tmp = new Float32Array(n)
        const out = new Float32Array(n)
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                let acc = 0
                let cnt = 0
                for (let dx = -r; dx <= r; dx++) {
                    const xx = x + dx
                    if (xx < 0 || xx >= w) continue
                    acc += src[y * w + xx]
                    cnt++
                }
                tmp[y * w + x] = cnt ? acc / cnt : 0
            }
        }
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                let acc = 0
                let cnt = 0
                for (let dy = -r; dy <= r; dy++) {
                    const yy = y + dy
                    if (yy < 0 || yy >= h) continue
                    acc += tmp[yy * w + x]
                    cnt++
                }
                out[y * w + x] = cnt ? acc / cnt : 0
            }
        }
        return out
    }

    // 3×3 开运算：去掉顺着细缝 / 噪点漏出去的窄条，再补掉孤立的单像素洞。
    // 比逐列截断温和，树梢、建筑边缘不会留下整条竖直硬边。
    function openMask(filled, w, h) {
        const n = w * h
        const keep = new Uint8Array(n)
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const k = y * w + x
                if (!filled[k]) continue
                let cnt = 0
                for (let dx = -1; dx <= 1; dx++) {
                    const xx = x + dx
                    if (xx >= 0 && xx < w && filled[y * w + xx]) cnt++
                }
                if (cnt >= 2) keep[k] = 1
            }
        }
        const out = new Uint8Array(n)
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const k = y * w + x
                if (!keep[k]) continue
                let cnt = 0
                for (let dy = -1; dy <= 1; dy++) {
                    const yy = y + dy
                    if (yy >= 0 && yy < h && keep[yy * w + x]) cnt++
                }
                if (cnt >= 2) out[k] = 1
            }
        }
        return out
    }

    // 从 seeds 里的候选像素做 4 邻域连通填充，只保留和起点连在一起的区域。
    // score 是 0..1 的候选分数；返回 Uint8Array（1 = 选中）。
    function connectedFill(score, w, h, threshold, seeds) {
        const n = w * h
        const filled = new Uint8Array(n)
        const seen = new Uint8Array(n)
        const queue = new Int32Array(n)
        let qh = 0
        let qt = 0
        const push = (k) => {
            if (!seen[k] && score[k] >= threshold) {
                seen[k] = 1
                queue[qt++] = k
            }
        }
        for (let i = 0; i < seeds.length; i++) push(seeds[i])
        while (qh < qt) {
            const k = queue[qh++]
            filled[k] = 1
            const x = k % w
            const y = (k - x) / w
            if (x > 0) push(k - 1)
            if (x < w - 1) push(k + 1)
            if (y > 0) push(k - w)
            if (y < h - 1) push(k + w)
        }
        return filled
    }

    // 连通区域面积下限：太小的孤立块（反光、蓝衣服、橙色家具）直接丢掉。
    function dropSmall(filled, w, h, minCount) {
        const n = w * h
        const out = new Uint8Array(n)
        const seen = new Uint8Array(n)
        const queue = new Int32Array(n)
        for (let start = 0; start < n; start++) {
            if (!filled[start] || seen[start]) continue
            let qh = 0
            let qt = 0
            seen[start] = 1
            queue[qt++] = start
            while (qh < qt) {
                const k = queue[qh++]
                const x = k % w
                const y = (k - x) / w
                const nb = [x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, y > 0 ? k - w : -1, y < h - 1 ? k + w : -1]
                for (const q of nb) {
                    if (q >= 0 && filled[q] && !seen[q]) {
                        seen[q] = 1
                        queue[qt++] = q
                    }
                }
            }
            if (qt >= minCount) {
                for (let i = 0; i < qt; i++) out[queue[i]] = 1
            }
        }
        return out
    }

    // 双线性重采样 0..1 的浮点蒙版（模型输出 -> 缩略图 / 可编辑蒙版尺寸）。
    // 不走 canvas，避免半透明像素预乘导致边缘数值被压暗。
    function resizeFloat(src, sw, sh, dw, dh) {
        const out = new Float32Array(Math.max(0, dw * dh))
        if (!src || !(sw > 0 && sh > 0 && dw > 0 && dh > 0)) return out
        const xr = sw / dw
        const yr = sh / dh
        for (let y = 0; y < dh; y++) {
            let fy = (y + 0.5) * yr - 0.5
            if (fy < 0) fy = 0
            const y0 = Math.floor(fy)
            const y1 = y0 + 1 < sh ? y0 + 1 : y0
            const wy = fy - y0
            for (let x = 0; x < dw; x++) {
                let fx = (x + 0.5) * xr - 0.5
                if (fx < 0) fx = 0
                const x0 = Math.floor(fx)
                const x1 = x0 + 1 < sw ? x0 + 1 : x0
                const wx = fx - x0
                const a = src[y0 * sw + x0] * (1 - wx) + src[y0 * sw + x1] * wx
                const b = src[y1 * sw + x0] * (1 - wx) + src[y1 * sw + x1] * wx
                out[y * dw + x] = a * (1 - wy) + b * wy
            }
        }
        return out
    }

    // 画布内容指纹：避免把同一个 base canvas 复用于新图片 / 应用后的新底稿时，
    // 误用上一次的模型结果。64×64 缩略图 + FNV-1a，约 0.3 ms。
    let keyCanvas = null
    let keyCtx = null
    function contentKey(src) {
        if (!src || !src.width || !src.height) return 0
        if (!keyCanvas) {
            keyCanvas = document.createElement('canvas')
            keyCanvas.width = 64
            keyCanvas.height = 64
            keyCtx = keyCanvas.getContext('2d', { willReadFrequently: true })
        }
        if (!keyCtx) return 0
        keyCtx.imageSmoothingEnabled = true
        keyCtx.imageSmoothingQuality = 'low'
        keyCtx.drawImage(src, 0, 0, src.width, src.height, 0, 0, 64, 64)
        const d = keyCtx.getImageData(0, 0, 64, 64).data
        let h = 2166136261 >>> 0
        for (let i = 0; i < d.length; i += 4) {
            h ^= d[i]; h = Math.imul(h, 16777619)
            h ^= d[i + 1]; h = Math.imul(h, 16777619)
            h ^= d[i + 2]; h = Math.imul(h, 16777619)
        }
        return h >>> 0
    }

    // 把任意尺寸的灰度画布重采样成目标尺寸（画布 alpha 也一起缩放）。
    function resizeMaskCanvas(src, w, h) {
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const ctx = c.getContext('2d')
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(src, 0, 0, src.width, src.height, 0, 0, w, h)
        return c
    }

    // 从可编辑蒙版画布统计覆盖率。用步长采样，512px 蒙版也很快。
    function coverageOf(canvas) {
        if (!canvas || !canvas.width || !canvas.height) return 0
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        const w = canvas.width
        const h = canvas.height
        const d = ctx.getImageData(0, 0, w, h).data
        let acc = 0
        let cnt = 0
        for (let i = 0; i < d.length; i += 16) {
            acc += d[i] / 255
            cnt++
        }
        return cnt ? acc / cnt : 0
    }

    root.GradeRegion = {
        clamp: clamp,
        smoothstep: smoothstep,
        readThumb: readThumb,
        canvasFromMask: canvasFromMask,
        blurMask: blurMask,
        openMask: openMask,
        connectedFill: connectedFill,
        dropSmall: dropSmall,
        resizeFloat: resizeFloat,
        contentKey: contentKey,
        resizeMaskCanvas: resizeMaskCanvas,
        coverageOf: coverageOf,
    }
})(typeof self !== 'undefined' ? self : this)
