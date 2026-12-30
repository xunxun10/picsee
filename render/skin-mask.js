// 皮肤蒙版（磨皮用）
//
// 用 MediaPipe Face Landmarker 的 478 个关键点生成「人脸皮肤」先验：
//   脸轮廓白填充 - 眼睛 / 眉毛 / 嘴唇黑填充
// 再用脸内实际肤色做一层自适应精修（CbCr 椭圆），去掉发际线、胡须、衣服，
// 最后羽化。没有脸时返回空蒙版，由用户用「补涂」笔刷自己圈。
//
// 补涂笔刷默认是「智能笔刷」：落笔时采样一次肤色，之后只把颜色接近的像素
// 加进蒙版，所以粗粗涂一片皮肤也不会把旁边的头发 / 背景带进来。
// 恢复笔刷是硬擦除，用来把痣、头发、衣领恢复成原样。
//
// 所有内部数据都是 Uint8Array（0-255），与 WebGL 的 R8 纹理直接对应，
// 预览和导出使用同一套代码，只换目标分辨率。
(function (root) {
    'use strict'

    // MediaPipe FaceMesh 478 点索引（标准脸轮廓 / 五官）
    const FACE_OVAL = [
        10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288,
        397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136,
        172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109,
    ]
    const EYE_L = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246]
    const EYE_R = [362, 382, 381, 380, 374, 373, 390, 249, 263, 466, 388, 387, 386, 385, 384, 398]
    const LIPS_OUTER = [
        61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291,
        409, 270, 269, 267, 0, 37, 39, 40, 185,
    ]
    const BROW_L = [70, 63, 105, 66, 107, 55, 65, 52, 53, 46]
    const BROW_R = [300, 293, 334, 296, 336, 285, 295, 282, 283, 276]

    // 精细度：预览 / 导出都按长边上限取蒙版，避免 4000 万像素图逐像素跑 JS。
    const MASK_MAX = 2048
    const EXPORT_MASK_MAX = 4096

    function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v) }
    function smoothstep(a, b, x) {
        if (a === b) return x < a ? 0 : 1
        const t = clamp((x - a) / (b - a), 0, 1)
        return t * t * (3 - 2 * t)
    }

    function rgbToYcc(r, g, b) {
        const y = 0.299 * r + 0.587 * g + 0.114 * b
        const cb = 0.5 - 0.168736 * r - 0.331264 * g + 0.5 * b
        const cr = 0.5 + 0.5 * r - 0.418688 * g - 0.081312 * b
        return [y, cb, cr]
    }

    function maskSize(w, h, maxEdge) {
        const s = Math.min(1, maxEdge / Math.max(1, Math.max(w, h)))
        return {
            w: Math.max(1, Math.round(w * s)),
            h: Math.max(1, Math.round(h * s)),
        }
    }

    // 把原图缩到蒙版分辨率读一次像素，供肤色精修 / 智能笔刷取样共用
    function readSource(source, w, h) {
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const ctx = c.getContext('2d', { willReadFrequently: true })
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(source, 0, 0, source.width, source.height, 0, 0, w, h)
        const img = ctx.getImageData(0, 0, w, h)
        c.width = 0
        c.height = 0
        return { data: img.data, width: w, height: h }
    }

    function tracePolygon(ctx, pts, sx, sy, idx) {
        ctx.beginPath()
        for (let k = 0; k < idx.length; k++) {
            const p = pts[idx[k]]
            if (!p) continue
            const x = p.x * sx, y = p.y * sy
            if (k === 0) ctx.moveTo(x, y)
            else ctx.lineTo(x, y)
        }
        ctx.closePath()
    }

    // 睫毛带：眼轮廓只是「睁开的眼球」那一圈，上眼睑边缘和睫毛都在它外面。
    // 蒙版分辨率有限，细睫毛会被降采样平均成皮肤色，靠局部亮度判不掉；
    // 所以直接按眼高沿轮廓向外扩一圈：上方 0.50 眼高盖住上睫毛，
    // 下方 0.30 盖住下眼睑边缘和下睫毛（比上睫毛短，又不至于占掉眼袋 / 黑眼圈）。
    const EYE_LASH_UP = 0.50
    const EYE_LASH_DOWN = 0.30

    function traceEyeBand(ctx, pts, sx, sy, idx) {
        let y0 = Infinity, y1 = -Infinity
        for (const k of idx) {
            const p = pts[k]
            if (!p) continue
            const y = p.y * sy
            if (y < y0) y0 = y
            if (y > y1) y1 = y
        }
        const eh = Math.max(1, y1 - y0)
        const up = Math.max(1.5, eh * EYE_LASH_UP)
        const down = Math.max(1, eh * EYE_LASH_DOWN)
        // 用一个匀速外扩的描边当「膨胀」：描边中心向上偏 (up-down)/2，
        // 于是上边缘正好外扩 up、下边缘外扩 down。
        ctx.save()
        ctx.translate(0, -(up - down) / 2)
        ctx.lineWidth = up + down
        ctx.lineJoin = 'round'
        ctx.lineCap = 'round'
        ctx.strokeStyle = '#fff'
        tracePolygon(ctx, pts, sx, sy, idx)
        ctx.stroke()
        ctx.restore()
    }

    // 脸轮廓 / 五官分别栅格化：五官洞必须在羽化之后挖掉，
    // 否则把整张蒙版一模糊，眼睛 / 眉毛 / 嘴唇的小洞又会被周围皮肤填满。
    // FaceMesh 的 FACE_OVAL 顶点（尤其 10 号额头顶点）常落在发际线下方，
    // 有刘海 / 碎发时额头顶部会被整块切掉；所以填充时把额头中间一段轮廓
    // 向上扩出一截（两侧太阳穴不扩，避免把头发圈进来），再用肤色精修去掉
    // 扩进来的头发，保住额头顶部皮肤。
    const FOREHEAD_EXTEND = 0.10
    function traceFaceOval(ctx, pts, sx, sy, idx) {
        let topY = Infinity, bottomY = -Infinity, minX = Infinity, maxX = -Infinity
        for (const k of idx) {
            const p = pts[k]
            if (!p) continue
            if (p.y < topY) topY = p.y
            if (p.y > bottomY) bottomY = p.y
            if (p.x < minX) minX = p.x
            if (p.x > maxX) maxX = p.x
        }
        const H = Math.max(1, bottomY - topY)
        const extra = H * FOREHEAD_EXTEND
        // 额头中心：取最上方一小段轮廓点的平均 x，避免把两侧太阳穴的头发扩进来
        let cx = 0, cn = 0
        const band = topY + H * 0.05
        for (const k of idx) {
            const p = pts[k]
            if (!p || p.y > band) continue
            cx += p.x
            cn++
        }
        if (cn) cx /= cn
        else cx = (minX + maxX) / 2
        ctx.beginPath()
        let started = false
        for (const k of idx) {
            const p = pts[k]
            if (!p) continue
            const t = clamp((bottomY - p.y) / H, 0, 1)
            // 横向按离额头中心的距离收窄：只在正上方扩出额头，太阳穴位置不动
            const u = Math.abs(p.x - cx) / Math.max(1, Math.max(cx - minX, maxX - cx))
            const uw = 1 - smoothstep(0.15, 0.62, u)
            const x = p.x * sx
            const y = (p.y - extra * t * uw) * sy
            if (!started) { ctx.moveTo(x, y); started = true }
            else ctx.lineTo(x, y)
        }
        ctx.closePath()
    }

    function rasterizeFaces(faces, srcW, srcH, w, h) {
        const sx = w / Math.max(1, srcW)
        const sy = h / Math.max(1, srcH)
        const readAlpha = (draw) => {
            const c = document.createElement('canvas')
            c.width = w
            c.height = h
            const ctx = c.getContext('2d', { willReadFrequently: true })
            draw(ctx)
            const img = ctx.getImageData(0, 0, w, h)
            c.width = 0
            c.height = 0
            const out = new Uint8Array(w * h)
            const d = img.data
            for (let i = 0, n = out.length; i < n; i++) out[i] = d[i * 4 + 3]
            return out
        }
        const skin = readAlpha((ctx) => {
            ctx.fillStyle = '#fff'
            for (const f of faces) {
                if (!f || !f.points) continue
                traceFaceOval(ctx, f.points, sx, sy, FACE_OVAL)
                ctx.fill()
            }
        })
        const holes = readAlpha((ctx) => {
            ctx.fillStyle = '#fff'
            for (const f of faces) {
                if (!f || !f.points) continue
                for (const idx of [EYE_L, EYE_R]) {
                    tracePolygon(ctx, f.points, sx, sy, idx)
                    ctx.fill()
                    traceEyeBand(ctx, f.points, sx, sy, idx)
                }
                for (const idx of [BROW_L, BROW_R, LIPS_OUTER]) {
                    tracePolygon(ctx, f.points, sx, sy, idx)
                    ctx.fill()
                }
            }
        })
        return { skin: skin, holes: holes }
    }

    // 用脸内实际肤色做一次自适应精修：保留肤色像素，去掉头发 / 胡须 / 衣服
    function refineColor(alpha, src, w, h, holes) {
        if (!src) return
        const d = src.data
        const n = alpha.length
        // 先缓存 Y / Cb / Cr，下面两遍统计和逐像素判断共用，避免反复转换
        const yMap = new Uint8Array(n)
        const cbMap = new Uint8Array(n)
        const crMap = new Uint8Array(n)
        for (let i = 0; i < n; i++) {
            const o = i * 4
            const [y, cb, cr] = rgbToYcc(d[o] / 255, d[o + 1] / 255, d[o + 2] / 255)
            yMap[i] = Math.round(clamp(y, 0, 1) * 255)
            cbMap[i] = Math.round(clamp(cb, 0, 1) * 255)
            crMap[i] = Math.round(clamp(cr, 0, 1) * 255)
        }
        let count = 0, sumY = 0, sumCb = 0, sumCr = 0
        for (let i = 0; i < n; i++) {
            if (alpha[i] < 24) continue
            if (holes && holes[i] > 8) continue
            const y = yMap[i] / 255
            if (y < 0.045) continue
            count++
            sumY += y
            sumCb += cbMap[i] / 255
            sumCr += crMap[i] / 255
        }
        if (count < 64) return
        const meanY = sumY / count
        const meanCb = sumCb / count
        const meanCr = sumCr / count
        let vCb = 0, vCr = 0
        for (let i = 0; i < n; i++) {
            if (alpha[i] < 24) continue
            if (holes && holes[i] > 8) continue
            const y = yMap[i] / 255
            if (y < 0.045) continue
            const cb = cbMap[i] / 255
            const cr = crMap[i] / 255
            vCb += (cb - meanCb) * (cb - meanCb)
            vCr += (cr - meanCr) * (cr - meanCr)
        }
        // 标准差下限防止纯色区域把阈值收得太死；上限防止把头发也算进肤色
        const sdCb = clamp(Math.sqrt(vCb / count), 0.018, 0.065)
        const sdCr = clamp(Math.sqrt(vCr / count), 0.018, 0.065)
        // 局部亮度：一根头发 / 睫毛比周围皮肤暗很多，而斑块只暗一点。
        // 用「像素亮度 / 局部亮度」把细小的深色结构挑出来，避免磨皮把发丝糊掉。
        const localY = boxBlurAlpha(yMap, w, h,
            Math.max(2, Math.round(Math.min(w, h) * 0.004)))
        // 细发丝 / 睫毛 / 眉毛这些「线状深色结构」在蒙版羽化时会被周围皮肤填平，
        // 所以单独记一份，等羽化之后再挖掉，避免磨皮把发丝糊掉。
        const structures = new Uint8Array(n)
        for (let i = 0; i < n; i++) {
            if (alpha[i] === 0) continue
            const y = yMap[i] / 255
            const cb = cbMap[i] / 255
            const cr = crMap[i] / 255
            const dcb = (cb - meanCb) / sdCb
            const dcr = (cr - meanCr) / sdCr
            const dist = Math.sqrt(dcb * dcb + dcr * dcr)
            // 椭圆外 1.8σ 开始衰减，3.6σ 视为头发 / 背景
            let score = 1 - smoothstep(1.8, 3.6, dist)
            // 比脸内平均亮度暗很多的像素视为头发 / 眉毛 / 睫毛
            const floor = Math.max(0.04, meanY * 0.45)
            score *= smoothstep(floor * 0.6, floor, y)
            // 局部对比：细发丝 / 胡茬 / 睫毛相对周围明显更暗，排除掉
            const ly = Math.max(0.03, localY[i] / 255)
            const ratioScore = smoothstep(0.60, 0.82, y / ly)
            score *= ratioScore
            if (ratioScore < 0.98) structures[i] = Math.round((1 - ratioScore) * 255)
            // 蒙版只做「选区」，不做「强度」：把软分数推成 0/1，只留一条窄过渡带。
            // 否则脸内部会留下一片 0.3~0.7 的半强度区域，磨出来一片一片的；
            // 过渡位置随后交给 1% 脸宽的羽化决定。
            score = smoothstep(0.18, 0.58, score)
            alpha[i] = Math.round(alpha[i] * score)
        }
        return structures
    }

    // 分离式滑动窗口盒模糊（alpha 单通道），O(N)
    function boxBlurAlpha(src, w, h, r) {
        if (r <= 0) return src
        const tmp = new Uint8Array(src.length)
        const out = new Uint8Array(src.length)
        const maxLen = Math.max(w, h)
        const prefix = new Float64Array(maxLen + 1)
        // 横向
        for (let y = 0; y < h; y++) {
            const row = y * w
            prefix[0] = 0
            for (let x = 0; x < w; x++) prefix[x + 1] = prefix[x] + src[row + x]
            for (let x = 0; x < w; x++) {
                const x0 = Math.max(0, x - r)
                const x1 = Math.min(w - 1, x + r)
                tmp[row + x] = (prefix[x1 + 1] - prefix[x0]) / (x1 - x0 + 1)
            }
        }
        // 纵向
        for (let x = 0; x < w; x++) {
            prefix[0] = 0
            for (let y = 0; y < h; y++) prefix[y + 1] = prefix[y] + tmp[y * w + x]
            for (let y = 0; y < h; y++) {
                const y0 = Math.max(0, y - r)
                const y1 = Math.min(h - 1, y + r)
                out[y * w + x] = (prefix[y1 + 1] - prefix[y0]) / (y1 - y0 + 1)
            }
        }
        return out
    }

    // 取一个圆里的平均肤色（毫秒级），补涂笔刷落笔时用
    function sampleColor(src, cx, cy, radius) {
        if (!src) return null
        const w = src.width, h = src.height
        const r = Math.max(1, Math.round(radius || 2))
        const x0 = Math.max(0, Math.round(cx) - r), x1 = Math.min(w - 1, Math.round(cx) + r)
        const y0 = Math.max(0, Math.round(cy) - r), y1 = Math.min(h - 1, Math.round(cy) + r)
        let n = 0, sy = 0, scb = 0, scr = 0
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const dx = x - cx, dy = y - cy
                if (dx * dx + dy * dy > r * r) continue
                const o = (y * w + x) * 4
                const [yy, cb, cr] = rgbToYcc(src.data[o] / 255, src.data[o + 1] / 255, src.data[o + 2] / 255)
                n++
                sy += yy; scb += cb; scr += cr
            }
        }
        if (!n) return null
        return { y: sy / n, cb: scb / n, cr: scr / n }
    }

    // 单个笔刷点：加 / 恢复。sx,sy 为「图像像素 -> 蒙版像素」的比例。
    function applyDab(data, w, h, src, stroke, px, py, sx, sy) {
        const r = Math.max(1, (stroke.size * (sx + sy) / 2) / 2)
        const cx = px * sx, cy = py * sy
        const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(w - 1, Math.ceil(cx + r))
        const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(h - 1, Math.ceil(cy + r))
        if (x0 > x1 || y0 > y1) return null
        let dirty = null
        const protect = stroke.mode === 'protect'
        const ref = stroke.ref
        const step = r > 70 ? 2 : 1
        const r2 = r * r
        for (let y = y0; y <= y1; y += step) {
            for (let x = x0; x <= x1; x += step) {
                const dx = x - cx, dy = y - cy
                const d2 = dx * dx + dy * dy
                if (d2 >= r2) continue
                const q = Math.sqrt(d2) / r
                const a = 1 - smoothstep(0.55, 1, q)
                if (a <= 0) continue
                let v = a
                if (!protect && ref && src) {
                    const o = (y * w + x) * 4
                    const [yy, cb, cr] = rgbToYcc(src.data[o] / 255, src.data[o + 1] / 255, src.data[o + 2] / 255)
                    const dc = Math.hypot(cb - ref.cb, cr - ref.cr)
                    // 颜色接近当前肤色才加；偏离太多（头发 / 背景）留空
                    const cs = 1 - smoothstep(0.045, 0.115, dc)
                    v *= cs
                    // 太暗的像素（睫毛、鼻孔、头发）不做智能补涂
                    if (yy < 0.035) v = 0
                }
                if (v <= 0) continue
                const idx = y * w + x
                if (protect) {
                    data[idx] = Math.round(data[idx] * (1 - v))
                } else {
                    const val = Math.round(v * 255)
                    if (val > data[idx]) data[idx] = val
                }
                if (step > 1) {
                    // 大步长时把 2x2 一起填上，避免出现网格状空洞
                    for (let oy = 0; oy < 2 && y + oy <= y1; oy++) {
                        for (let ox = 0; ox < 2 && x + ox <= x1; ox++) {
                            const ii = (y + oy) * w + (x + ox)
                            if (protect) data[ii] = data[idx]
                            else if (data[ii] < data[idx]) data[ii] = data[idx]
                        }
                    }
                }
                if (!dirty) dirty = { x0: x, y0: y, x1: x + step, y1: y + step }
                else {
                    if (x < dirty.x0) dirty.x0 = x
                    if (y < dirty.y0) dirty.y0 = y
                    if (x + step > dirty.x1) dirty.x1 = x + step
                    if (y + step > dirty.y1) dirty.y1 = y + step
                }
            }
        }
        return dirty
    }

    function applyStrokes(data, w, h, src, strokes, sx, sy) {
        if (!strokes || !strokes.length) return
        for (const s of strokes) {
            if (!s || !s.points) continue
            for (const p of s.points) applyDab(data, w, h, src, s, p.x, p.y, sx, sy)
        }
    }

    // 预览 / 导出共用的入口：
    //   source 原图 canvas；faces detectAll 结果；width/height 目标蒙版尺寸；
    //   strokes 笔迹；maxEdge 分辨率上限。
    // 返回 { data, width, height, src }，src 供智能笔刷继续取样。
    function build(opts) {
        const source = opts.source
        const srcW = source ? source.width : 1
        const srcH = source ? source.height : 1
        const size = maskSize(opts.width || srcW, opts.height || srcH, opts.maxEdge || MASK_MAX)
        const w = size.w, h = size.h
        const src = source ? readSource(source, w, h) : null
        const data = new Uint8Array(w * h)
        if (opts.faces && opts.faces.length) {
            const auto = rasterizeFaces(opts.faces, srcW, srcH, w, h)
            const structures = refineColor(auto.skin, src, w, h, auto.holes) || new Uint8Array(w * h)
            // 羽化半径按脸宽取 1%；没有脸宽时按短边取
            let faceW = 0
            for (const f of opts.faces) if (f && f.faceW > faceW) faceW = f.faceW
            const r = faceW > 0
                ? clamp(Math.round(faceW * (w / srcW) * 0.01), 2, 32)
                : clamp(Math.round(Math.min(w, h) * 0.002), 1, 12)
            const skin = boxBlurAlpha(auto.skin, w, h, r)
            // 五官洞单独软一点边，再乘回去：洞不会被羽化填满
            const holeRadius = clamp(Math.round(r * 0.35), 1, 4)
            const holes = boxBlurAlpha(auto.holes, w, h, holeRadius)
            const structural = boxBlurAlpha(structures, w, h, clamp(Math.round(r * 0.2), 1, 2))
            for (let i = 0, n = skin.length; i < n; i++) {
                data[i] = Math.round(skin[i] * (1 - holes[i] / 255) * (1 - structural[i] / 255))
            }
        }
        if (opts.strokes && opts.strokes.length) {
            applyStrokes(data, w, h, src, opts.strokes, w / srcW, h / srcH)
        }
        return { data: data, width: w, height: h, src: src }
    }

    root.SkinMask = {
        build,
        applyDab,
        applyStrokes,
        sampleColor,
        readSource,
        maskSize,
        MASK_MAX,
        EXPORT_MASK_MAX,
        FACE_OVAL,
    }
})(typeof self !== 'undefined' ? self : this)
