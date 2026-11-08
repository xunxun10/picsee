// 构图 - 镜头畸变自动估计（不碰界面，可在 Node 里单独测试）
//
// 思路：画面里「本来应该是直线」的边缘（建筑、地平线、网格）在桶形 / 枕形畸变下会弯。
//   1. 缩到 640px 左右，Sobel 求梯度，按梯度强度取边缘点（含法线方向）；
//   2. 对候选畸变系数 k，把边缘点按「源图 -> 校正后画面」的映射投到输出坐标，
//      梯度方向按局部雅可比一起变换；
//   3. 用 Hough 变换统计这些点能组成多少条直线：线条越直，同一个 (θ, ρ) 分箱里
//      的点越集中，得分越高；取得分最高的 k。
//
// 和 geometry-warp.js 共用同一套径向模型：输出半径 r 采样源图半径 r·(1 + k·r²)，
// 所以这里做的是它的反函数（源图半径 -> 输出半径）。k 是原始系数，
// 换算成界面滑块值是 k / 0.45 * 100。
//
// 局限：靠画面里的直线，建筑 / 网格 / 地平线效果最好；人像、花草等没有直线的照片
// 会返回 flat + reason:'noline'（界面提示手动调），不会瞎给一个值。
// 估计值小于约 5（滑块值）时也按无畸变处理。
(function (root) {
    'use strict'

    const DISTORT_MAX = 0.45
    const SAMPLE_MAX = 640      // 检测用的最长边
    const MAX_POINTS = 9000     // 参与 Hough 的边缘点上限
    const RHO_STEP = 2          // Hough 的 ρ 分箱（像素）
    const MIN_POINTS = 600      // 边缘点太少就不做判断
    const MIN_GAIN = 1.04       // 比 k=0 的得分至少要高这么多才算检测到畸变
    const MAX_K = 0.2           // 自动检测的搜索范围（界面滑块约 ±44）
    // 只保留所有候选 k 都能映射进画面的源图区域（归一化半径）。
    // 否则负 k 会把外圈裁掉，参与打分的点变少，检测结果会系统性偏大。
    const SAFE_RADIUS = 0.8

    function clamp(v, lo, hi) {
        return v < lo ? lo : (v > hi ? hi : v)
    }

    // 灰度 + Sobel，取梯度较强的边缘点。返回 { x, y, gx, gy, mag } 的平行数组
    function edgePoints(data, W, H, opts) {
        const n = W * H
        const gray = new Float32Array(n)
        for (let i = 0, o = 0; i < n; i++, o += 4) {
            gray[i] = data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114
        }

        // 先粗算梯度强度，用直方图取一个阈值（取最强的约 10% 边缘）
        const mag = new Float32Array(n)
        const hist = new Uint32Array(1024)
        let maxMag = 0
        for (let y = 1; y < H - 1; y++) {
            const r0 = (y - 1) * W
            const r1 = y * W
            const r2 = (y + 1) * W
            for (let x = 1; x < W - 1; x++) {
                const gx =
                    gray[r0 + x + 1] + 2 * gray[r1 + x + 1] + gray[r2 + x + 1] -
                    gray[r0 + x - 1] - 2 * gray[r1 + x - 1] - gray[r2 + x - 1]
                const gy =
                    gray[r2 + x - 1] + 2 * gray[r2 + x] + gray[r2 + x + 1] -
                    gray[r0 + x - 1] - 2 * gray[r0 + x] - gray[r0 + x + 1]
                const m = Math.sqrt(gx * gx + gy * gy)
                const i = r1 + x
                mag[i] = m
                if (m > maxMag) maxMag = m
                const b = m >= 1023 ? 1023 : m | 0
                hist[b]++
            }
        }
        if (maxMag < 24) return null

        let need = Math.round((W - 2) * (H - 2) * 0.09)
        let cut = 1019
        for (let b = 1023; b >= 0 && need > 0; b--) {
            need -= hist[b]
            cut = b
        }
        const threshold = Math.max(30, cut)

        const xs = []
        const ys = []
        const gxs = []
        const gys = []
        const mags = []
        for (let y = 1; y < H - 1 && xs.length < MAX_POINTS; y++) {
            const r0 = (y - 1) * W
            const r1 = y * W
            const r2 = (y + 1) * W
            for (let x = 1; x < W - 1; x++) {
                const i = r1 + x
                const m = mag[i]
                if (m < threshold) continue
                // 3x3 局部极大：把粗边缘压成细线，Hough 的峰更尖
                if (m < mag[i - 1] || m < mag[i + 1] || m < mag[i - W] || m < mag[i + W]) continue
                const gx =
                    gray[r0 + x + 1] + 2 * gray[r1 + x + 1] + gray[r2 + x + 1] -
                    gray[r0 + x - 1] - 2 * gray[r1 + x - 1] - gray[r2 + x - 1]
                const gy =
                    gray[r2 + x - 1] + 2 * gray[r2 + x] + gray[r2 + x + 1] -
                    gray[r0 + x - 1] - 2 * gray[r0 + x] - gray[r0 + x + 1]
                xs.push(x)
                ys.push(y)
                gxs.push(gx)
                gys.push(gy)
                mags.push(m)
            }
        }
        if (xs.length < MIN_POINTS) return null
        return { xs, ys, gxs, gys, mags, W, H }
    }

    // 源图半径 s -> 校正后输出半径 r，解 r·(1 + k·r²) = s。
    // 返回 -1 表示这颗源图像素在输出画面之外（被校正后的边缘裁掉了）。
    function sourceToOutputRadius(s, k, norm2) {
        if (!k) return s
        const kk = k / norm2
        // r 的最大值：d/dr [r(1+kk r²)] = 1 + 3kk r² = 0
        let rMax = Infinity
        let sMax = Infinity
        if (kk < 0) {
            rMax = Math.sqrt(-1 / (3 * kk))
            sMax = rMax * (1 + kk * rMax * rMax)
            if (s > sMax) return -1
        }
        let r = s
        for (let i = 0; i < 6; i++) {
            const rr = r * r
            const f = r * (1 + kk * rr) - s
            const df = 1 + 3 * kk * rr
            if (df <= 1e-6) break
            const next = r - f / df
            if (!isFinite(next)) break
            r = next
            if (r < 0) r = 0
        }
        if (r > rMax) r = rMax
        return r
    }

    // 固定尺度的 Hough 打分：k 越大 / 越小，所有点会整体缩放；先把平均半径归一化，
    // 否则「把画面压缩」本身就能让点挤进更少的分箱，得分虚高。
    function scoreFor(pts, k) {
        const { xs, ys, gxs, gys, W, H } = pts
        const n = xs.length
        const cx = W * 0.5
        const cy = H * 0.5
        const norm2 = 0.25 * (W * W + H * H)
        const ox = new Float32Array(n)
        const oy = new Float32Array(n)
        const theta = new Float32Array(n)
        let srcSum = 0
        let outSum = 0
        let count = 0
        for (let i = 0; i < n; i++) {
            const dx = xs[i] + 0.5 - cx
            const dy = ys[i] + 0.5 - cy
            const s = Math.sqrt(dx * dx + dy * dy)
            if (!s) continue
            const r = sourceToOutputRadius(s, k, norm2)
            if (!(r > 0)) continue
            // 径向 / 切向单位向量
            const ux = dx / s
            const uy = dy / s
            const tx = -uy
            const ty = ux
            // 梯度分解后按局部雅可比的逆转置缩放（径向 vs 切向）
            const gr = (gxs[i] * ux + gys[i] * uy) * (1 + 3 * (k / norm2) * r * r)
            const gt = (gxs[i] * tx + gys[i] * ty) * (1 + (k / norm2) * r * r)
            const gx = gr * ux + gt * tx
            const gy = gr * uy + gt * ty
            const ox0 = cx + dx / s * r
            const oy0 = cy + dy / s * r
            ox[count] = ox0
            oy[count] = oy0
            theta[count] = Math.atan2(gy, gx)
            srcSum += s
            outSum += r
            count++
        }
        if (count < MIN_POINTS * 0.5) return { score: 0, lines: 0, count }
        const scale = outSum > 0 ? srcSum / outSum : 1
        const diag = Math.sqrt(W * W + H * H)
        const half = diag * 0.5
        const rhoBins = Math.max(8, Math.ceil(diag / RHO_STEP) + 2)
        const acc = new Uint32Array(180 * rhoBins)
        const cos = scoreFor.cos || (scoreFor.cos = new Float32Array(360))
        const sin = scoreFor.sin || (scoreFor.sin = new Float32Array(360))
        if (!scoreFor.ready) {
            for (let i = 0; i < 360; i++) {
                const a = i * Math.PI / 180
                cos[i] = Math.cos(a)
                sin[i] = Math.sin(a)
            }
            scoreFor.ready = true
        }
        for (let i = 0; i < count; i++) {
            // 去掉整体缩放：以画面中心为原点
            const x = (ox[i] - cx) * scale
            const y = (oy[i] - cy) * scale
            let deg = theta[i] * 180 / Math.PI
            deg = ((deg % 180) + 180) % 180
            const ti = Math.round(deg) % 180
            let rho = x * cos[ti] + y * sin[ti]
            let ri = Math.round((rho + half) / RHO_STEP) + 1
            if (ri < 0) ri = 0
            else if (ri >= rhoBins) ri = rhoBins - 1
            acc[ti * rhoBins + ri]++
        }
        // 只统计「局部极大」的分箱：真正落在一条直线上的点会挤进同一个 (θ, ρ)，
        // 形成尖峰；弯曲的边缘 / 杂乱纹理只会摊成很多小格子，不参与得分。
        // 这样照片里没有足够直线时不会因为「画面被整体压缩」而虚高。
        const peakCut = Math.max(8, Math.round(count * 0.004))
        let score = 0
        let lines = 0
        for (let t = 0; t < 180; t++) {
            for (let r = 1; r < rhoBins - 1; r++) {
                const i = t * rhoBins + r
                const c = acc[i]
                if (c < peakCut) continue
                const left = t === 0 ? acc[(179) * rhoBins + r] : acc[i - rhoBins]
                const right = t === 179 ? acc[r] : acc[i + rhoBins]
                if (c < acc[i - 1] || c < acc[i + 1] || c < left || c < right) continue
                score += c * c
                lines++
            }
        }
        return { score: score / count, lines, count }
    }

    function detectFromImageData(img, opts) {
        const W = img.width | 0
        const H = img.height | 0
        if (!(W >= 32 && H >= 32)) return null
        let pts = edgePoints(img.data, W, H)
        if (!pts) return { value: 0, gain: 1, lines: 0, points: 0, flat: true, reason: 'noline' }
        // 只保留中心圆内的边缘点，保证每个候选 k 用的是同一批点
        {
            const cx = W * 0.5
            const cy = H * 0.5
            const norm = 0.5 * Math.sqrt(W * W + H * H)
            const lim = SAFE_RADIUS * norm
            const xs = []
            const ys = []
            const gxs = []
            const gys = []
            const mags = []
            for (let i = 0; i < pts.xs.length; i++) {
                const dx = pts.xs[i] + 0.5 - cx
                const dy = pts.ys[i] + 0.5 - cy
                if (dx * dx + dy * dy > lim * lim) continue
                xs.push(pts.xs[i]); ys.push(pts.ys[i])
                gxs.push(pts.gxs[i]); gys.push(pts.gys[i]); mags.push(pts.mags[i])
            }
            if (xs.length < MIN_POINTS) {
                return { value: 0, gain: 1, lines: 0, points: xs.length, flat: true, reason: 'noline' }
            }
            pts = { xs, ys, gxs, gys, mags, W, H }
        }
        const onProgress = opts && opts.onProgress
        const base = scoreFor(pts, 0)
        if (!base || base.score <= 0) {
            return { value: 0, gain: 1, lines: 0, points: pts.xs.length, flat: true, reason: 'noline' }
        }

        let best = { k: 0, score: base.score, lines: base.lines, count: base.count }
        const evalK = (k) => {
            const r = scoreFor(pts, k)
            if (r && r.score > best.score) best = { k, score: r.score, lines: r.lines, count: r.count }
        }
        // 粗搜：步长 0.04；再在最好点附近细化到 0.005
        for (let k = -MAX_K; k <= MAX_K + 1e-9; k += 0.04) {
            evalK(k)
        }
        const coarse = best.k
        for (let k = coarse - 0.05; k <= coarse + 0.05 + 1e-9; k += 0.01) {
            evalK(clamp(k, -MAX_K, MAX_K))
        }
        const mid = best.k
        for (let k = mid - 0.012; k <= mid + 0.012 + 1e-9; k += 0.003) {
            evalK(clamp(k, -MAX_K, MAX_K))
        }
        if (onProgress) {
            try { onProgress(1) } catch (e) { /* 忽略 */ }
        }
        const gain = base.score > 0 ? best.score / base.score : 1
        const value = best.k / DISTORT_MAX * 100
        // 没有足够的直线（< 4 条）时不要瞎给值：人像 / 花草 / 纯纹理照片会落到这里
        if (best.lines < 4) {
            return { value: 0, gain, lines: best.lines, points: best.count, flat: true, reason: 'noline' }
        }
        if (gain < MIN_GAIN || Math.abs(value) < 5) {
            return { value: 0, gain, lines: best.lines, points: best.count, flat: true, reason: 'flat' }
        }
        return { value, gain, lines: best.lines, points: best.count, flat: false, reason: 'ok' }
    }

    // 浏览器入口：把画布缩到 SAMPLE_MAX 再检测
    function detect(canvas, opts) {
        if (!canvas || !canvas.width || !canvas.height) return null
        const sw = canvas.width
        const sh = canvas.height
        const scale = Math.min(1, SAMPLE_MAX / Math.max(sw, sh))
        const w = Math.max(32, Math.round(sw * scale))
        const h = Math.max(32, Math.round(sh * scale))
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const ctx = c.getContext('2d', { willReadFrequently: true })
        if (!ctx) return null
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(canvas, 0, 0, w, h)
        let img = null
        try {
            img = ctx.getImageData(0, 0, w, h)
        } catch (e) {
            return null
        }
        return detectFromImageData(img, opts)
    }

    root.GeometryDetect = { detect, detectFromImageData, DISTORT_MAX, _edgePoints: edgePoints, _scoreFor: scoreFor }
})(typeof self !== 'undefined' ? self : this)
