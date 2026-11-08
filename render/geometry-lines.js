// 构图 - 手动拉线校畸（纯逻辑，不碰 DOM）
//
// 用法：用户沿画面里「本来应该是直线、但现在被镜头畸变拉弯」的边（地平线、建筑边、
// 网格线、门框等）拖一条折线，可以拖多条。把每条折线的采样点按候选径向系数 k
// 映射到校正后的坐标，再对所有点做直线拟合：能把这些线拉得最直的那个 k 就是
// 需要补上的畸变量。多条线一起拟合比单条稳定，也能互相验证。
//
// 和 geometry-warp.js / geometry-detect.js 共用同一套径向模型：
//   源图半径 s -> 校正后输出半径 r，解 r·(1 + k·r²) = s。
// k 是原始系数，界面滑块值 = k / 0.45 * 100。
//
// 局限：线必须真的跟着画面里的弯曲边走；如果用户只拖了一条弦（直线），
// 说明这条线在照片里本来就是直的，算法会返回「没有明显畸变」而不是硬给一个值。
(function (root) {
    'use strict'

    const DISTORT_MAX = 0.45
    const MIN_SPAN = 0.12        // 单条线的跨度至少占画面对角线比例
    const MIN_POINTS = 6         // 单条线的最少采样点
    const MIN_GAIN = 1.18        // 比 k=0 的残差至少小 18% 才算校出了畸变
    const MIN_VALUE = 4          // 滑块值小于这个数按无畸变处理

    function clamp(v, lo, hi) {
        return v < lo ? lo : (v > hi ? hi : v)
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

    // 单颗源图像素 -> 校正后的输出像素。valid=false 表示超出了可校正范围。
    function sourceToOutputPoint(x, y, W, H, k) {
        const cx = W * 0.5
        const cy = H * 0.5
        const dx = x - cx
        const dy = y - cy
        const s = Math.sqrt(dx * dx + dy * dy)
        if (!(s > 1e-6)) return { x: cx, y: cy, valid: true }
        const norm2 = 0.25 * (W * W + H * H)
        const r = sourceToOutputRadius(s, k, norm2)
        if (!(r > 0)) return { x: cx, y: cy, valid: false }
        return { x: cx + dx / s * r, y: cy + dy / s * r, valid: true }
    }

    // 一组点（已经除以统一尺度）到最佳拟合直线的垂直残差均值。
    // 用 PCA：协方差矩阵的最小特征值就是点到主轴的平均垂直距离平方。
    function lineResidual(px, py, n) {
        if (n < 2) return Infinity
        let mx = 0
        let my = 0
        for (let i = 0; i < n; i++) {
            mx += px[i]
            my += py[i]
        }
        mx /= n
        my /= n
        let sxx = 0
        let sxy = 0
        let syy = 0
        for (let i = 0; i < n; i++) {
            const dx = px[i] - mx
            const dy = py[i] - my
            sxx += dx * dx
            sxy += dx * dy
            syy += dy * dy
        }
        sxx /= n
        sxy /= n
        syy /= n
        const half = (sxx + syy) * 0.5
        const diff = (sxx - syy) * 0.5
        const disc = Math.sqrt(diff * diff + sxy * sxy)
        return Math.max(0, half - disc)
    }

    // 所有线在同一候选 k 下的总残差（尺度归一化后的平均值）。
    // 返回 null 表示这个 k 无法把所有点映射到画面内（负值太强时外圈会被裁掉）。
    function residualFor(lines, W, H, k) {
        const cx = W * 0.5
        const cy = H * 0.5
        const norm2 = 0.25 * (W * W + H * H)
        let outSum = 0
        let outCount = 0
        // 第一遍：映射并算平均输出半径，用于去掉整体缩放
        const mapped = []
        for (let li = 0; li < lines.length; li++) {
            const line = lines[li]
            const n = line.length
            const px = new Float32Array(n)
            const py = new Float32Array(n)
            for (let i = 0; i < n; i++) {
                const dx = line[i].x - cx
                const dy = line[i].y - cy
                const s = Math.sqrt(dx * dx + dy * dy)
                if (!(s > 1e-6)) {
                    px[i] = 0
                    py[i] = 0
                    continue
                }
                const r = sourceToOutputRadius(s, k, norm2)
                if (!(r > 0)) return null
                px[i] = dx / s * r
                py[i] = dy / s * r
                outSum += r
                outCount++
            }
            mapped.push({ px, py, n })
        }
        if (!outCount) return null
        const scale = outSum / outCount
        if (!(scale > 1e-6)) return null
        const inv = 1 / scale
        let sum = 0
        let count = 0
        for (let li = 0; li < mapped.length; li++) {
            const m = mapped[li]
            for (let i = 0; i < m.n; i++) {
                m.px[i] *= inv
                m.py[i] *= inv
            }
            sum += lineResidual(m.px, m.py, m.n)
            count += m.n
        }
        return count ? sum / mapped.length : null
    }

    function lineSpan(line, W, H) {
        let minX = Infinity
        let maxX = -Infinity
        let minY = Infinity
        let maxY = -Infinity
        let len = 0
        for (let i = 0; i < line.length; i++) {
            const p = line[i]
            if (p.x < minX) minX = p.x
            if (p.x > maxX) maxX = p.x
            if (p.y < minY) minY = p.y
            if (p.y > maxY) maxY = p.y
            if (i > 0) {
                const dx = p.x - line[i - 1].x
                const dy = p.y - line[i - 1].y
                len += Math.sqrt(dx * dx + dy * dy)
            }
        }
        const diag = Math.sqrt(W * W + H * H)
        // 用「首尾距离」和「弯折后的总长度」里较大的那个，避免用户画得很抖却判成太短
        const reach = Math.sqrt((maxX - minX) * (maxX - minX) + (maxY - minY) * (maxY - minY))
        return Math.max(reach, len) / diag
    }

    // lines: [[{x,y},...], ...]，坐标是源图像素（未旋转的校正前坐标）
    // W/H: 源图尺寸。返回 { value, k, rms, baseRms, gain, lines, points, flat, reason }
    function fit(lines, W, H, opts) {
        if (!(W > 0 && H > 0) || !lines || !lines.length) return null
        const use = []
        let points = 0
        let shortest = Infinity
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i]
            if (!line || line.length < MIN_POINTS) continue
            const span = lineSpan(line, W, H)
            if (span < MIN_SPAN) {
                shortest = Math.min(shortest, span)
                continue
            }
            use.push(line)
            points += line.length
        }
        if (!use.length) {
            return {
                value: 0, k: 0, rms: 1, baseRms: 1, gain: 1,
                lines: 0, points, flat: true,
                reason: shortest < Infinity ? 'short' : 'noline',
            }
        }

        // 负 k 时外圈会被裁掉：先按最远的点算一个安全下限，保证所有候选 k
        // 用的是同一批点，否则点越少残差越小，结果会系统性偏大。
        const cx = W * 0.5
        const cy = H * 0.5
        const norm2 = 0.25 * (W * W + H * H)
        let maxS = 0
        for (let i = 0; i < use.length; i++) {
            for (let j = 0; j < use[i].length; j++) {
                const dx = use[i][j].x - cx
                const dy = use[i][j].y - cy
                const s = Math.sqrt(dx * dx + dy * dy)
                if (s > maxS) maxS = s
            }
        }
        // 负 k 的 sMax = (2/3)·sqrt(-norm2/(3k))；令 sMax ≥ maxS 得 k ≥ -4·norm2/(27·maxS²)
        let kMin = -DISTORT_MAX
        if (maxS > 1e-6) {
            kMin = Math.max(kMin, -4 * norm2 / (27 * maxS * maxS))
        }
        const kMax = DISTORT_MAX
        if (!(kMax > kMin)) kMin = -DISTORT_MAX

        const base = residualFor(use, W, H, 0)
        // 已经笔直的线（残差接近浮点误差）不要硬拟合出一个值
        if (!(base > 0) || Math.sqrt(base) < 5e-4) {
            return { value: 0, k: 0, rms: 0, baseRms: 0, gain: 1, lines: use.length, points, flat: true, reason: 'flat' }
        }

        let bestK = 0
        let best = base
        const evalAt = (k) => {
            const r = residualFor(use, W, H, k)
            if (r !== null && r < best) {
                best = r
                bestK = k
            }
        }
        // 粗搜 + 两次细化
        for (let k = kMin; k <= kMax + 1e-9; k += 0.01) evalAt(k)
        const c1 = bestK
        for (let k = c1 - 0.012; k <= c1 + 0.012 + 1e-9; k += 0.0025) {
            evalAt(clamp(k, kMin, kMax))
        }
        const c2 = bestK
        for (let k = c2 - 0.003; k <= c2 + 0.003 + 1e-9; k += 0.0005) {
            evalAt(clamp(k, kMin, kMax))
        }

        const gain = best > 0 ? base / best : Infinity
        const value = bestK / DISTORT_MAX * 100
        const result = {
            value,
            k: bestK,
            rms: Math.sqrt(best),
            baseRms: Math.sqrt(base),
            gain,
            lines: use.length,
            points,
            flat: false,
            reason: 'ok',
        }
        if (gain < MIN_GAIN || Math.abs(value) < MIN_VALUE) {
            result.flat = true
            result.reason = 'flat'
        }
        if (opts && opts.onProgress) {
            try { opts.onProgress(1) } catch (e) { /* 忽略 */ }
        }
        return result
    }

    root.GeometryLines = {
        DISTORT_MAX,
        fit,
        sourceToOutputRadius,
        sourceToOutputPoint,
    }
})(typeof self !== 'undefined' ? self : this)
