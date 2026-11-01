// 液化 CPU 兜底渲染（无 WebGL2 或上下文丢失时使用）
//
// 预览：把整图缩到长边 ≤ 1600 的代理图，按屏幕像素反算图像坐标并采样场；
//       拖动中按 0.5× 渲染再放大，松手后全分辨率重绘。
// 导出：按水平条带处理（每带只取该带 + 局部位移外扩的源像素），
//       用 setTimeout 让出主线程并回报进度，不依赖 Worker（file:// 下建不出来）。
(function (root) {
    'use strict'

    const PROXY_MAX = 1600
    const BAND = 64
    const MAX_HALO = 2048

    function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v) }

    function create() {
        let proxyCanvas = null
        let proxyCtx = null
        let proxyData = null
        let proxyW = 0, proxyH = 0
        let proxyKey = ''

        let fastCanvas = null

        function ensureProxy(srcCanvas) {
            const W = srcCanvas.width, H = srcCanvas.height
            const key = W + 'x' + H
            if (proxyData && proxyKey === key) return true
            const s = Math.min(1, PROXY_MAX / Math.max(W, H))
            proxyW = Math.max(1, Math.round(W * s))
            proxyH = Math.max(1, Math.round(H * s))
            if (!proxyCanvas) proxyCanvas = document.createElement('canvas')
            proxyCanvas.width = proxyW
            proxyCanvas.height = proxyH
            proxyCtx = proxyCanvas.getContext('2d')
            proxyCtx.clearRect(0, 0, proxyW, proxyH)
            proxyCtx.imageSmoothingEnabled = true
            proxyCtx.imageSmoothingQuality = 'high'
            proxyCtx.drawImage(srcCanvas, 0, 0, proxyW, proxyH)
            proxyData = proxyCtx.getImageData(0, 0, proxyW, proxyH).data
            proxyKey = key
            return true
        }

        function sampleImage(data, w, h, x, y, out) {
            // x/y 是连续图像坐标（像素中心在 i+0.5）：减 0.5 后 floor 才是左右两个像素
            x = clamp(x - 0.5, 0, w - 1)
            y = clamp(y - 0.5, 0, h - 1)
            let i = Math.floor(x), j = Math.floor(y)
            if (i > w - 2) i = w - 2
            if (j > h - 2) j = h - 2
            if (i < 0) i = 0
            if (j < 0) j = 0
            const fx = x - i, fy = y - j
            const o00 = (j * w + i) * 4
            const o10 = o00 + 4
            const o01 = o00 + w * 4
            const o11 = o01 + 4
            for (let k = 0; k < 4; k++) {
                const a = data[o00 + k] + (data[o10 + k] - data[o00 + k]) * fx
                const b = data[o01 + k] + (data[o11 + k] - data[o01 + k]) * fx
                out[k] = a + (b - a) * fy
            }
            return out
        }

        const _q = [0, 0]
        const _c = [0, 0, 0, 0]
        const _j1 = [0, 0], _j2 = [0, 0], _j3 = [0, 0], _j4 = [0, 0]

        // 雅可比行列式绝对值：与着色器里的 jacobian() 同一算法
        function jacobian(field, px, py) {
            const e = 0.75
            field.sampleCatmull(px - e, py, _j1)
            field.sampleCatmull(px + e, py, _j2)
            field.sampleCatmull(px, py - e, _j3)
            field.sampleCatmull(px, py + e, _j4)
            const dxx = (_j2[0] - _j1[0]) / (2 * e)
            const dxy = (_j2[1] - _j1[1]) / (2 * e)
            const dyx = (_j4[0] - _j3[0]) / (2 * e)
            const dyy = (_j4[1] - _j3[1]) / (2 * e)
            return Math.abs(dxx * dyy - dxy * dyx)
        }

        // 预览：ctx 为视口大小的 2D 上下文（#liquify-canvas 的 2d 回退）
        function preview(ctx, field, srcCanvas, view, opts) {
            if (!ctx || !field || !srcCanvas) return false
            if (!ensureProxy(srcCanvas)) return false
            const fast = !!(opts && opts.fast)
            const identity = !!(opts && opts.identity)
            const step = fast ? 2 : 1
            const vw = view.canvasW, vh = view.canvasH
            const ow = Math.max(1, Math.ceil(vw / step))
            const oh = Math.max(1, Math.ceil(vh / step))

            let outCanvas = fastCanvas
            if (!outCanvas) { outCanvas = document.createElement('canvas'); fastCanvas = outCanvas }
            if (outCanvas.width !== ow) outCanvas.width = ow
            if (outCanvas.height !== oh) outCanvas.height = oh
            const octx = outCanvas.getContext('2d')
            const img = octx.createImageData(ow, oh)
            const data = img.data

            const cosA = Math.cos(-view.angle), sinA = Math.sin(-view.angle)
            // 屏幕 → 图像：p = R(-a)·(s - c)/scale + (W/2, H/2)
            const invScale = 1 / view.scale
            const kdx = cosA * step * invScale      // 每前进 1 个输出像素，图像 x 的增量
            const kex = sinA * step * invScale      // 每前进 1 个输出像素，图像 y 的增量
            const kdy = -sinA * step * invScale     // 每下一行，图像 x 的增量
            const key = cosA * step * invScale      // 每下一行，图像 y 的增量
            const ps = proxyW / field.W
            const Wm = field.W - 1, Hm = field.H - 1
            const cx = view.centerX, cy = view.centerY

            let o = 0
            for (let sy = 0; sy < oh; sy++) {
                const scy = sy * step + 0.5
                const rx = 0.5 - cx, ry = scy - cy
                let px = (rx * cosA - ry * sinA) * invScale + view.W / 2
                let py = (rx * sinA + ry * cosA) * invScale + view.H / 2
                for (let sx = 0; sx < ow; sx++) {
                    if (px < 0 || py < 0 || px > Wm || py > Hm) {
                        o += 4
                    } else {
                        if (!identity) field.sampleBilinear(px, py, _q)
                        const qx = clamp(identity ? px : _q[0], 0, Wm) * ps
                        const qy = clamp(identity ? py : _q[1], 0, Hm) * ps
                        sampleImage(proxyData, proxyW, proxyH, qx, qy, _c)
                        data[o] = _c[0]
                        data[o + 1] = _c[1]
                        data[o + 2] = _c[2]
                        data[o + 3] = _c[3]
                        o += 4
                    }
                    px += kdx
                    py += kex
                }
            }
            octx.putImageData(img, 0, 0)
            ctx.clearRect(0, 0, vw, vh)
            ctx.imageSmoothingEnabled = fast
            ctx.drawImage(outCanvas, 0, 0, ow, oh, 0, 0, ow * step, oh * step)
            return true
        }

        // 条带内局部最大位移，决定源像素外扩
        function bandHalo(field, y0, y1) {
            const g = field.g
            const j0 = clamp(Math.floor(y0 / g) - 1, 0, field.gh - 1)
            const j1 = clamp(Math.ceil(y1 / g) + 1, 0, field.gh - 1)
            let m = 0
            for (let j = j0; j <= j1; j++) {
                const py = j * g
                for (let i = 0; i < field.gw; i++) {
                    const o = (j * field.gw + i) * 2
                    const dx = field.xy[o] - i * g
                    const dy = field.xy[o + 1] - py
                    const d = Math.sqrt(dx * dx + dy * dy)
                    if (d > m) m = d
                }
            }
            return Math.min(MAX_HALO, m + 8)
        }

        async function exportFull(field, srcCanvas, onProgress) {
            const W = field.W, H = field.H
            const sctx = srcCanvas.getContext('2d')
            const out = document.createElement('canvas')
            out.width = W
            out.height = H
            const octx = out.getContext('2d')

            const bands = Math.ceil(H / BAND)
            for (let b = 0; b < bands; b++) {
                const y0 = b * BAND
                const bh = Math.min(BAND, H - y0)
                const halo = bandHalo(field, y0, y0 + bh)
                const sy0 = Math.max(0, Math.floor(y0 - halo))
                const sy1 = Math.min(H, Math.ceil(y0 + bh + halo))
                const sh = Math.max(1, sy1 - sy0)
                const src = sctx.getImageData(0, sy0, W, sh).data
                const img = new ImageData(W, bh)
                const data = img.data

                let o = 0
                for (let yy = 0; yy < bh; yy++) {
                    const py = y0 + yy + 0.5
                    for (let x = 0; x < W; x++) {
                        const px = x + 0.5
                        // 与 GPU 导出保持一致：压缩区（|det J| < 0.35）做 2×2 / 4×4 超采样
                        const det = jacobian(field, px, py)
                        if (det < 0.35) {
                            const n = det < 0.15 ? 4 : 2
                            let r = 0, g2 = 0, b2 = 0, a = 0
                            for (let j = 0; j < n; j++) {
                                for (let i = 0; i < n; i++) {
                                    const ox = (i + 0.5) / n - 0.5
                                    const oy = (j + 0.5) / n - 0.5
                                    field.sampleCatmull(px + ox, py + oy, _q)
                                    const qx = clamp(_q[0], 0, W - 1)
                                    const qy = clamp(_q[1] - sy0, 0, sh - 1)
                                    sampleImage(src, W, sh, qx, qy, _c)
                                    r += _c[0]; g2 += _c[1]; b2 += _c[2]; a += _c[3]
                                }
                            }
                            const n2 = n * n
                            data[o] = r / n2
                            data[o + 1] = g2 / n2
                            data[o + 2] = b2 / n2
                            data[o + 3] = a / n2
                        } else {
                            field.sampleCatmull(px, py, _q)
                            const qx = clamp(_q[0], 0, W - 1)
                            const qy = clamp(_q[1] - sy0, 0, sh - 1)
                            sampleImage(src, W, sh, qx, qy, _c)
                            data[o] = _c[0]
                            data[o + 1] = _c[1]
                            data[o + 2] = _c[2]
                            data[o + 3] = _c[3]
                        }
                        o += 4
                    }
                }
                octx.putImageData(img, 0, y0)
                if (onProgress) onProgress((b + 1) / bands)
                await new Promise((r) => setTimeout(r, 0))
            }
            return out
        }

        function dispose() {
            proxyCanvas = null
            proxyData = null
            proxyKey = ''
            fastCanvas = null
        }

        return { preview, exportFull, dispose }
    }

    root.LiquifyCPU = { create: create }
})(typeof self !== 'undefined' ? self : this)
