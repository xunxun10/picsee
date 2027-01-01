// 人像局部塑形液化（瘦腿 / 瘦手臂）
//
// 识别：
//   - 瘦腿 / 瘦手臂不再跑自动分割模型，完全由人工涂抹驱动：直接采用涂抹到的区域，
//     不自动向外扩张；通过形态学开闭 + 圆顺平滑整理成连续光滑的区域，兼容轻微涂出或没涂满。
//   - 在蒙版上做骨架细化 + 距离变换，沿真实中线生成带局部半宽的变形链，收窄严格贴合身体轮廓；
//     位移场延伸到蒙版外并在外层面板的「间隔」缓冲内平滑衰减到 0，紧贴边缘的轮廓也随形变收拢，
//     不会缩小后原地留下边缘像素。
//
// 变形写成逆映射位移场上的增量：S(p) += Δ(p)，与滑块增量成正比、边界平滑衰减，
// 可逆，并能和手绘笔迹、人脸滑块、撤销栈混用。
(function (root) {
    'use strict'

    const BASE = (root.PICSEE_MEDIAPIPE_BASE || 'picsee-asset://mediapipe')
    const POSE_MODEL = BASE + '/pose_landmarker_lite.task'
    const ORT_SCRIPT = 'render/vendor/ort.wasm.min.js'
    const WASM_BASE = 'picsee-asset://seg/'
    const PARSE_MODEL_URL = 'picsee-asset://seg/schp-pascal7-int8.onnx'
    const PARSE_INPUT = 512
    const PROC_MAX = 512        // 部位蒙版 / 骨架处理分辨率（长边）
    const DETECT_MAX = 640      // 姿态兜底输入长边
    const REGION_MIN = 24       // 框选区域短边下限

    const MEAN = [0.485, 0.456, 0.406]
    const STD = [0.229, 0.224, 0.225]
    // SCHP Pascal-Person-Part 类别：0 背景 1 头 2 躯干 3 上臂 4 前臂 5 大腿 6 小腿
    const PART_LABELS = { leg: [5, 6], arm: [3, 4] }
    const MASK_COLORS = {
        leg: [255, 152, 0],
        arm: [20, 132, 255],
    }

    const SLIDERS = [
        { id: 'leg', name: '瘦腿', hint: '收窄大腿和小腿（正值瘦腿，负值加宽）' },
        { id: 'arm', name: '瘦手臂', hint: '收窄上臂和前臂（正值瘦手臂，负值加宽）' },
    ]

    // 各部位最大横向收窄比例（滑块 100 时边缘收窄约 24% ~ 27%）
    const K_LEG = 0.24
    const K_ARM = 0.26

    let simdOk = null
    let poseLm = null
    let poseLoading = null
    let filesetPromise = null

    let ortScriptPromise = null
    let parseSession = null
    let parseLoading = null
    let parseFailed = false
    let parseRuns = 0
    const parseCache = typeof WeakMap === 'function' ? new WeakMap() : null
    let procCanvas = null
    let procCtx = null
    let jobChain = Promise.resolve()
    function enqueue(job) {
        const p = jobChain.then(job, job)
        jobChain = p.catch(() => { /* 队列继续 */ })
        return p
    }

    // ===== 环境检测 =====
    const SIMD_PROBE = new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123,
        3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
    ])

    function isSupported() {
        if (simdOk != null) return simdOk
        try {
            simdOk = typeof WebAssembly === 'object' && !!WebAssembly.validate(SIMD_PROBE)
        } catch (e) {
            simdOk = false
        }
        return simdOk
    }

    // ===== 加载 =====
    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const s = document.createElement('script')
            s.src = src
            s.onload = () => resolve()
            s.onerror = () => reject(new Error('无法加载 ' + src))
            document.head.appendChild(s)
        })
    }

    // --- onnxruntime-web（部位分割模型）---
    function loadOrt() {
        if (root.ort) return Promise.resolve(root.ort)
        if (ortScriptPromise) return ortScriptPromise
        ortScriptPromise = new Promise((resolve, reject) => {
            const el = document.createElement('script')
            el.src = ORT_SCRIPT
            el.async = true
            el.onload = () => {
                if (root.ort) resolve(root.ort)
                else reject(new Error('onnxruntime 未初始化'))
            }
            el.onerror = () => reject(new Error('onnxruntime 加载失败'))
            document.head.appendChild(el)
        })
        ortScriptPromise.catch(() => { ortScriptPromise = null })
        return ortScriptPromise
    }

    function configureOrt(ort) {
        try {
            ort.env.wasm.wasmPaths = WASM_BASE
            ort.env.wasm.numThreads = 1
            ort.env.wasm.proxy = false
        } catch (e) { /* 忽略 */ }
    }

    function ensureParseSession(onStatus) {
        if (parseSession) return Promise.resolve(parseSession)
        if (parseFailed) return Promise.resolve(null)
        if (parseLoading) return parseLoading
        if (!isSupported()) {
            parseFailed = true
            return Promise.resolve(null)
        }
        if (typeof onStatus === 'function') onStatus('正在加载人体部位识别模型…')
        parseLoading = loadOrt()
            .then((ort) => {
                configureOrt(ort)
                return ort.InferenceSession.create(PARSE_MODEL_URL, {
                    executionProviders: ['wasm'],
                    graphOptimizationLevel: 'all',
                })
            })
            .then((s) => {
                parseSession = s
                return s
            })
            .catch((e) => {
                parseFailed = true
                parseLoading = null
                try { console.warn('[BodyLiquify] 部位分割模型加载失败：' + ((e && e.message) || e)) } catch (err) { /* 忽略 */ }
                return null
            })
        return parseLoading
    }

    function ensureProcCanvas() {
        if (!procCanvas) {
            procCanvas = document.createElement('canvas')
            procCanvas.width = PARSE_INPUT
            procCanvas.height = PARSE_INPUT
            procCtx = procCanvas.getContext('2d', { willReadFrequently: true })
        }
        return procCtx
    }

    function tensorFromProcCanvas(c) {
        const px = c.getImageData(0, 0, PARSE_INPUT, PARSE_INPUT).data
        const n = PARSE_INPUT * PARSE_INPUT
        const f = new Float32Array(3 * n)
        for (let k = 0; k < n; k++) {
            const o = k * 4
            f[k] = (px[o] / 255 - MEAN[0]) / STD[0]
            f[n + k] = (px[o + 1] / 255 - MEAN[1]) / STD[1]
            f[2 * n + k] = (px[o + 2] / 255 - MEAN[2]) / STD[2]
        }
        return f
    }

    function parseTensorFromSource(source, flipX) {
        const c = ensureProcCanvas()
        if (!c) return null
        c.imageSmoothingEnabled = true
        c.imageSmoothingQuality = 'high'
        const sw = source.width || source.naturalWidth || 1
        const sh = source.height || source.naturalHeight || 1
        if (c.resetTransform) c.resetTransform()
        if (flipX) {
            c.save()
            c.translate(PARSE_INPUT, 0)
            c.scale(-1, 1)
            c.drawImage(source, 0, 0, sw, sh, 0, 0, PARSE_INPUT, PARSE_INPUT)
            c.restore()
        } else {
            c.drawImage(source, 0, 0, sw, sh, 0, 0, PARSE_INPUT, PARSE_INPUT)
        }
        return tensorFromProcCanvas(c)
    }

    async function runParseTensor(f, onStatus, message) {
        const s = await ensureParseSession(onStatus)
        if (!s) throw new Error('部位识别模型不可用')
        if (!f) throw new Error('图片预处理失败')
        return await enqueue(async () => {
            if (typeof onStatus === 'function') onStatus(message || '正在识别人体部位…')
            // 先把状态栏画出来再开始阻塞渲染线程的 wasm 推理
            await new Promise((r) => setTimeout(r, 16))
            const ort = root.ort
            const out = await s.run({ pixel_values: new ort.Tensor('float32', f, [1, 3, PARSE_INPUT, PARSE_INPUT]) })
            parseRuns++
            const res = readParseLabels(out)
            if (!res) throw new Error('部位识别结果格式异常')
            return res
        })
    }

    function readParseLabels(out) {
        const tensor = out && (out.logits || out.output || out[Object.keys(out)[0]])
        const dims = tensor && tensor.dims
        if (!dims || dims.length !== 4) return null
        const C = dims[1], H = dims[2], W = dims[3]
        if (!(C >= 7 && H > 0 && W > 0)) return null
        const n = H * W
        const d = tensor.data
        if (!d || d.length < C * n) return null
        const labels = new Uint8Array(n)
        for (let k = 0; k < n; k++) {
            let best = 0, bv = -1e30
            for (let c = 0; c < C; c++) {
                const v = d[c * n + k]
                if (v > bv) { bv = v; best = c }
            }
            labels[k] = best
        }
        return { w: W, h: H, labels: labels }
    }

    // 识别原图（按原图 canvas 缓存原始类别图；同一张图反复切面板 / 涂抹只推理一次）
    function parseSource(source, onStatus) {
        if (!source || !source.width || !source.height) return Promise.reject(new Error('图片尚未准备好'))
        if (parseCache) {
            const hit = parseCache.get(source)
            if (hit) return hit
        }
        const task = ensureParseSession(onStatus).then(async (s) => {
            if (!s) throw new Error('部位识别模型不可用')
            const f = parseTensorFromSource(source, false)
            const res = await runParseTensor(f, onStatus, '正在识别人体部位…')
            res.srcW = source.width
            res.srcH = source.height
            return res
        }).catch((e) => {
            if (parseCache) parseCache.delete(source)
            throw e
        })
        if (parseCache) parseCache.set(source, task)
        return task
    }

    // 水平翻转补检：某些姿势 / 遮挡下模型只分出单侧肢体，
    // 翻转后另一侧会落到模型更擅长的一边；翻回原坐标后并集，补回漏掉的腿 / 手臂。
    async function inferFlippedPartMask(part, source, W, H, onStatus) {
        const f = parseTensorFromSource(source, true)
        if (!f) return null
        const res = await runParseTensor(f, onStatus, '正在补充识别另一侧…')
        const lw = res.w, lh = res.h
        const flipped = new Uint8Array(lw * lh)
        const lab = res.labels
        for (let y = 0; y < lh; y++) {
            const row = y * lw
            for (let x = 0; x < lw; x++) flipped[row + x] = lab[row + (lw - 1 - x)]
        }
        return buildPartMask({ w: lw, h: lh, labels: flipped }, part, W, H).data
    }

    // 单腿掩膜判断：逐行横向看是否有两段分离的肢体（两腿并排 / 分开时会出现两段）。
    // 只有明显是单条腿的掩膜才去补检，避免两腿连在一起的掩膜也重复推理。
    function legMaskLooksSingle(mask, w, h) {
        let rows = 0, rows2 = 0
        const minRun = Math.max(2, Math.round(w * 0.008))
        const minGap = Math.max(1, Math.round(w * 0.004))
        for (let y = 0; y < h; y++) {
            const row = y * w
            let start = -1, prevEnd = -1, runs = 0
            let any = false
            for (let x = 0; x <= w; x++) {
                const on = x < w && mask[row + x]
                if (on) {
                    if (start < 0) start = x
                    any = true
                } else if (start >= 0) {
                    const len = x - start
                    if (len >= minRun) {
                        if (prevEnd >= 0 && start - prevEnd >= minGap) runs++
                        prevEnd = x
                    }
                    start = -1
                }
            }
            if (!any) continue
            rows++
            if (runs >= 1) rows2++
        }
        return !rows || rows2 / rows < 0.4
    }

    // --- MediaPipe 姿态兜底 ---
    async function ensureVision(onStatus) {
        if (root.Vision) return root.Vision
        if (onStatus) onStatus('正在加载识别组件…')
        await loadScript(BASE + '/vision_bundle.js')
        if (!root.Vision) throw new Error('识别组件脚本加载失败')
        return root.Vision
    }

    async function ensureFileset(Vision) {
        if (filesetPromise) return filesetPromise
        filesetPromise = Vision.FilesetResolver.forVisionTasks(BASE).catch((e) => {
            filesetPromise = null
            throw e
        })
        return filesetPromise
    }

    async function createPose(Vision, fileset, delegate) {
        return Vision.PoseLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: POSE_MODEL, delegate: delegate },
            runningMode: 'IMAGE',
            numPoses: 4,
            minPoseDetectionConfidence: 0.5,
            minPosePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
        })
    }

    function ensurePose(onStatus) {
        if (poseLm) return Promise.resolve(poseLm)
        if (poseLoading) return poseLoading
        poseLoading = (async () => {
            if (!isSupported()) throw new Error('当前设备的 CPU 不支持 WebAssembly SIMD')
            if (onStatus) onStatus('正在加载姿态模型…')
            const Vision = await ensureVision(onStatus)
            if (!Vision.PoseLandmarker) throw new Error('当前识别组件不支持姿态检测')
            const fileset = await ensureFileset(Vision)
            let lm = null
            try {
                lm = await createPose(Vision, fileset, 'GPU')
            } catch (e) {
                lm = await createPose(Vision, fileset, 'CPU')
            }
            poseLm = lm
            return lm
        })().catch((e) => {
            poseLoading = null
            throw e
        })
        return poseLoading
    }

    // ===== 输入裁剪 / 缩放（姿态兜底）=====
    function buildInput(src, region, padRatio, maxDim, minRegion) {
        const W = src.width, H = src.height
        let x0 = 0, y0 = 0, x1 = W, y1 = H
        if (region) {
            const rw = Math.max(1, region.x1 - region.x0)
            const rh = Math.max(1, region.y1 - region.y0)
            if (Math.min(rw, rh) < (minRegion || REGION_MIN)) throw new Error('框选区域太小，请重新框选')
            const pad = Math.max(8, Math.max(rw, rh) * (padRatio || 0))
            x0 = Math.max(0, region.x0 - pad)
            y0 = Math.max(0, region.y0 - pad)
            x1 = Math.min(W, region.x1 + pad)
            y1 = Math.min(H, region.y1 + pad)
        }
        const sw = Math.max(1, x1 - x0), sh = Math.max(1, y1 - y0)
        const scale = Math.min(1, (maxDim || DETECT_MAX) / Math.max(sw, sh))
        const cw = Math.max(1, Math.round(sw * scale))
        const ch = Math.max(1, Math.round(sh * scale))
        const c = document.createElement('canvas')
        c.width = cw
        c.height = ch
        const ctx = c.getContext('2d')
        ctx.drawImage(src, x0, y0, sw, sh, 0, 0, cw, ch)
        return { canvas: c, x0: x0, y0: y0, sw: sw, sh: sh }
    }

    // ===== 几何小工具 =====
    function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v) }
    function smooth(x) {
        if (x <= 0) return 0
        if (x >= 1) return 1
        return x * x * (3 - 2 * x)
    }
    function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y) }
    function visible(p) {
        return !!(p && isFinite(p.x) && isFinite(p.y) && (p.visibility == null || p.visibility >= 0.2))
    }
    function boxOfPoints(pts) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i]
            if (p.x < x0) x0 = p.x
            if (p.x > x1) x1 = p.x
            if (p.y < y0) y0 = p.y
            if (p.y > y1) y1 = p.y
        }
        return { x0: x0, y0: y0, x1: x1, y1: y1 }
    }
    function overlapArea(a, b) {
        const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)
        const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0)
        return w > 0 && h > 0 ? w * h : 0
    }
    function unionBox(a, b) {
        if (!a) return b
        if (!b) return a
        return {
            x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0),
            x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1),
        }
    }

    // ===== 部位蒙版 =====
    function procSize(W, H) {
        const sc = Math.min(1, PROC_MAX / Math.max(W, H))
        return { w: Math.max(1, Math.round(W * sc)), h: Math.max(1, Math.round(H * sc)) }
    }

    function buildPartMask(parse, part, W, H) {
        const sz = procSize(W, H)
        const pw = sz.w, ph = sz.h
        const out = new Uint8Array(pw * ph)
        if (!parse || !parse.labels || parse.w < 2 || parse.h < 2) return out
        const lab = parse.labels, lw = parse.w, lh = parse.h
        const a = PART_LABELS[part][0], b = PART_LABELS[part][1]
        for (let y = 0; y < ph; y++) {
            const sy = Math.min(lh - 1, Math.floor((y + 0.5) * lh / ph))
            const row = sy * lw
            const dst = y * pw
            for (let x = 0; x < pw; x++) {
                const sx = Math.min(lw - 1, Math.floor((x + 0.5) * lw / pw))
                const v = lab[row + sx]
                if (v === a || v === b) out[dst + x] = 1
            }
        }
        return { w: pw, h: ph, data: out }
    }

    function paintToMask(canvas, pw, ph) {
        if (!canvas || !canvas.width || !canvas.height) return null
        const c = document.createElement('canvas')
        c.width = pw
        c.height = ph
        const ctx = c.getContext('2d', { willReadFrequently: true })
        ctx.imageSmoothingEnabled = false
        ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, 0, 0, pw, ph)
        const px = ctx.getImageData(0, 0, pw, ph).data
        const out = new Uint8Array(pw * ph)
        const alpha = new Float32Array(pw * ph)
        let count = 0
        for (let k = 0, n = pw * ph; k < n; k++) {
            const a = px[k * 4 + 3] / 255
            if (a > 0) alpha[k] = a
            if (px[k * 4 + 3] > 32) { out[k] = 1; count++ }
        }
        return count ? { w: pw, h: ph, data: out, alpha: alpha, count: count } : null
    }

    function countMask(mask) {
        let n = 0
        for (let i = 0; i < mask.length; i++) if (mask[i]) n++
        return n
    }

    // 二值膨胀（窗口和 > 0），O(n) 滑动窗口
    function dilateMask(mask, w, h, r) {
        if (!(r > 0)) return mask.slice()
        const tmp = new Uint8Array(w * h)
        for (let y = 0; y < h; y++) {
            const row = y * w
            let sum = 0
            for (let x = -r; x <= r; x++) if (x >= 0 && x < w && mask[row + x]) sum++
            for (let x = 0; x < w; x++) {
                tmp[row + x] = sum > 0 ? 1 : 0
                const add = x + r + 1, sub = x - r
                if (add < w && mask[row + add]) sum++
                if (sub >= 0 && mask[row + sub]) sum--
            }
        }
        const out = new Uint8Array(w * h)
        for (let x = 0; x < w; x++) {
            let sum = 0
            for (let y = -r; y <= r; y++) if (y >= 0 && y < h && tmp[y * w + x]) sum++
            for (let y = 0; y < h; y++) {
                out[y * w + x] = sum > 0 ? 1 : 0
                const add = y + r + 1, sub = y - r
                if (add < h && tmp[add * w + x]) sum++
                if (sub >= 0 && tmp[sub * w + x]) sum--
            }
        }
        return out
    }

    function keepLargeComponents(mask, w, h, minArea) {
        const n = w * h
        const seen = new Uint8Array(n)
        const out = new Uint8Array(n)
        const stack = new Int32Array(n)
        const comp = new Int32Array(n)
        for (let i = 0; i < n; i++) {
            if (!mask[i] || seen[i]) continue
            let sp = 0, cp = 0
            stack[sp++] = i
            seen[i] = 1
            while (sp > 0) {
                const idx = stack[--sp]
                comp[cp++] = idx
                const x = idx % w, y = (idx / w) | 0
                for (let dy = -1; dy <= 1; dy++) {
                    const ny = y + dy
                    if (ny < 0 || ny >= h) continue
                    for (let dx = -1; dx <= 1; dx++) {
                        if (!dx && !dy) continue
                        const nx = x + dx
                        if (nx < 0 || nx >= w) continue
                        const ni = ny * w + nx
                        if (mask[ni] && !seen[ni]) { seen[ni] = 1; stack[sp++] = ni }
                    }
                }
            }
            if (cp >= minArea) {
                for (let k = 0; k < cp; k++) out[comp[k]] = 1
            }
        }
        return out
    }

    // 浮点覆盖度（0..1）做两遍可分离盒式模糊近似高斯，用于柔化 / 圆顺蒙版边缘
    function blurCoverage(src, w, h, radius) {
        const r = Math.max(1, radius | 0)
        const n = w * h
        const a = new Float32Array(n)
        const b = new Float32Array(n)
        for (let i = 0; i < n; i++) a[i] = src[i] || 0
        const win = 2 * r + 1
        for (let pass = 0; pass < 2; pass++) {
            for (let y = 0; y < h; y++) {
                const row = y * w
                let sum = 0
                for (let x = -r; x <= r; x++) {
                    const xx = x < 0 ? 0 : (x >= w ? w - 1 : x)
                    sum += a[row + xx]
                }
                for (let x = 0; x < w; x++) {
                    b[row + x] = sum / win
                    const outX = x - r < 0 ? 0 : (x - r >= w ? w - 1 : x - r)
                    const inX = x + r + 1 < 0 ? 0 : (x + r + 1 >= w ? w - 1 : x + r + 1)
                    sum += a[row + inX] - a[row + outX]
                }
            }
            for (let x = 0; x < w; x++) {
                let sum = 0
                for (let y = -r; y <= r; y++) {
                    const yy = y < 0 ? 0 : (y >= h ? h - 1 : y)
                    sum += b[yy * w + x]
                }
                for (let y = 0; y < h; y++) {
                    a[y * w + x] = sum / win
                    const outY = y - r < 0 ? 0 : (y - r >= h ? h - 1 : y - r)
                    const inY = y + r + 1 < 0 ? 0 : (y + r + 1 >= h ? h - 1 : y + r + 1)
                    sum += b[inY * w + x] - b[outY * w + x]
                }
            }
        }
        return a
    }

    function thresholdCoverage(cov, t) {
        const out = new Uint8Array(cov.length)
        for (let i = 0; i < cov.length; i++) if (cov[i] >= t) out[i] = 1
        return out
    }

    // 二值开 / 闭运算（按倒角距离近似圆盘）：先在四周补背景边，两步都在补边后的完整画布上做，
    // 最后再裁回原尺寸。这样贴画面边缘的涂抹不会缩边，也不会向边界额外鼓出。
    function morphPair(mask, w, h, r, firstDilate) {
        if (r <= 0) return mask.slice()
        const P = r + 1
        const pw = w + 2 * P, ph = h + 2 * P, pn = pw * ph
        const pad = new Uint8Array(pn)
        for (let y = 0; y < h; y++) {
            const src = y * w, dst = (y + P) * pw + P
            for (let x = 0; x < w; x++) if (mask[src + x]) pad[dst + x] = 1
        }
        const step = (src, dilate) => {
            const out = new Uint8Array(pn)
            if (dilate) {
                const inv = new Uint8Array(pn)
                for (let i = 0; i < pn; i++) inv[i] = src[i] ? 0 : 1
                const dist = chamferDistance(inv, pw, ph)
                for (let i = 0; i < pn; i++) out[i] = (src[i] || dist[i] <= r + 0.001) ? 1 : 0
            } else {
                const dist = chamferDistance(src, pw, ph)
                for (let i = 0; i < pn; i++) out[i] = dist[i] > r + 0.001 ? 1 : 0
            }
            return out
        }
        let cur = step(pad, firstDilate)
        cur = step(cur, !firstDilate)
        const out = new Uint8Array(w * h)
        for (let y = 0; y < h; y++) {
            const src = (y + P) * pw + P, dst = y * w
            for (let x = 0; x < w; x++) out[dst + x] = cur[src + x]
        }
        return out
    }

    function openMask(mask, w, h, r) { return morphPair(mask, w, h, r, false) }
    function closeMask(mask, w, h, r) { return morphPair(mask, w, h, r, true) }

    // 把人工涂抹整理成连续光滑的区域：
    //   1) 先做开运算，削掉不小心涂出肢体外的细小凸起；
    //   2) 再做闭运算，把分段笔迹之间的缝隙和凹口补上，连成完整一块；
    //   3) 填掉内部小洞，最后用覆盖度模糊后取中值，把轮廓圆顺成光滑曲线。
    // 半径按图像尺度自适应，并受笔迹最大厚度约束，细笔迹不会被抹掉。
    function refinePaintMask(alpha, w, h, onInfo) {
        // 用覆盖度 0.5 作为中心线，避免半透明抗锯齿边向外虚胖
        const raw = thresholdCoverage(alpha, 0.5)
        const rawN = countMask(raw)
        if (!rawN) return raw
        const dist = chamferDistance(raw, w, h)
        let maxDepth = 0
        for (let i = 0; i < dist.length; i++) if (dist[i] > maxDepth) maxDepth = dist[i]
        const base = Math.min(w, h)
        let rOpen = Math.max(2, Math.min(6, Math.round(base * 0.012)))
        let rClose = Math.max(3, Math.min(9, Math.round(base * 0.018)))
        let rSmooth = Math.max(2, Math.min(6, Math.round(base * 0.012)))
        const cap = maxDepth > 1.2 ? Math.max(1, Math.floor(maxDepth - 1.2)) : 0
        rOpen = Math.min(rOpen, cap)
        rClose = Math.min(rClose, Math.max(1, cap + 1))
        rSmooth = Math.min(rSmooth, Math.max(1, Math.floor(maxDepth * 0.55)))
        let m = raw
        if (rOpen >= 1) {
            // 开运算：去掉细小溢出的凸起；很细的独立笔迹原样保留
            const comps0 = buildComponents(raw, w, h, 1)
            let thinKeep = null
            for (let ci = 0; ci < comps0.length; ci++) {
                const px = comps0[ci].pixels
                let md = 0
                for (let k = 0; k < px.length; k++) if (dist[px[k]] > md) md = dist[px[k]]
                if (md > rOpen + 1.2) continue
                if (!thinKeep) thinKeep = new Uint8Array(w * h)
                for (let k = 0; k < px.length; k++) thinKeep[px[k]] = 1
            }
            m = openMask(m, w, h, rOpen)
            if (thinKeep) for (let i = 0; i < m.length; i++) if (thinKeep[i]) m[i] = 1
        }
        if (countMask(m) > 0 && rClose >= 1) {
            // 只在有多块分开的笔迹时做闭运算：把它们之间的缝隙桥接起来；
            // 单块区域不做闭填充，避免擦除后在边缘留下未擦干净的像素。
            const baseComps = buildComponents(m, w, h, 1)
            if (baseComps.length > 1) {
                const closed = closeMask(m, w, h, rClose)
                const label = new Int32Array(w * h)
                for (let ci = 0; ci < baseComps.length; ci++) {
                    const px = baseComps[ci].pixels
                    for (let k = 0; k < px.length; k++) label[px[k]] = ci + 1
                }
                const closedComps = buildComponents(closed, w, h, 1)
                const stamp = new Int32Array(baseComps.length + 1)
                const merged = m.slice()
                let sid = 0
                let any = false
                for (let ci = 0; ci < closedComps.length; ci++) {
                    const px = closedComps[ci].pixels
                    sid++
                    let cnt = 0
                    for (let k = 0; k < px.length; k++) {
                        const l = label[px[k]]
                        if (l && stamp[l] !== sid) { stamp[l] = sid; cnt++ }
                    }
                    if (cnt < 2) continue
                    for (let k = 0; k < px.length; k++) if (!merged[px[k]]) { merged[px[k]] = 1; any = true }
                }
                if (any) m = merged
            }
        }
        if (countMask(m) === 0) m = raw
        // 填掉内部空洞（例如沿边缘涂抹围出的空隙）
        const filled = fillHoles(m, w, h)
        if (countMask(filled) > countMask(m) * 0.7) m = filled
        // 覆盖度模糊后取中值，把边界进一步圆顺
        let out = thresholdCoverage(blurCoverage(m, w, h, rSmooth), 0.5)
        if (countMask(out) < Math.max(8, rawN * 0.55)) {
            out = thresholdCoverage(blurCoverage(m, w, h, Math.max(1, rSmooth - 1)), 0.5)
            if (countMask(out) < Math.max(8, rawN * 0.4)) out = m
        }
        // 不允许平滑把区域扩到实际涂抹（或明确桥接）的范围之外，擦除后边缘不会留下多余像素
        for (let i = 0; i < out.length; i++) if (!m[i]) out[i] = 0
        if (onInfo) onInfo({ rOpen: rOpen, rClose: rClose, rSmooth: rSmooth, maxDepth: +maxDepth.toFixed(1) })
        return out
    }

    // 3×3 多数滤波平滑分割边缘，去掉细碎凸起 / 凹口，减少骨架毛刺和环
    function smoothMask(mask, w, h) {
        const tmp = new Uint8Array(w * h)
        for (let y = 0; y < h; y++) {
            const row = y * w
            for (let x = 0; x < w; x++) {
                let cnt = 0, total = 0
                for (let dy = -1; dy <= 1; dy++) {
                    const ny = y + dy
                    if (ny < 0 || ny >= h) continue
                    for (let dx = -1; dx <= 1; dx++) {
                        const nx = x + dx
                        if (nx < 0 || nx >= w) continue
                        total++
                        if (mask[ny * w + nx]) cnt++
                    }
                }
                tmp[row + x] = cnt * 2 >= total ? 1 : 0
            }
        }
        return tmp
    }

    // 填充内部空洞：避免分割出的衣服褶皱等小洞在骨架里形成闭环
    function fillHoles(mask, w, h) {
        const n = w * h
        const outside = new Uint8Array(n)
        const stack = new Int32Array(n)
        let sp = 0
        const push = (i) => {
            if (!mask[i] && !outside[i]) { outside[i] = 1; stack[sp++] = i }
        }
        for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x) }
        for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1) }
        while (sp > 0) {
            const idx = stack[--sp]
            const x = idx % w, y = (idx / w) | 0
            if (x > 0) push(idx - 1)
            if (x < w - 1) push(idx + 1)
            if (y > 0) push(idx - w)
            if (y < h - 1) push(idx + w)
        }
        const out = new Uint8Array(n)
        for (let i = 0; i < n; i++) out[i] = (!mask[i] && outside[i]) ? 0 : 1
        // 只保留原蒙版组件附近的结果：上面把整张图外部当 1 了？不，mask=1 保持，外面 outside=1 置 0，
        // 内部空洞 outside=0 且 !mask => 保持 1（填充）
        for (let i = 0; i < n; i++) {
            if (mask[i]) out[i] = 1
            else if (!outside[i]) out[i] = 1
            else out[i] = 0
        }
        return out
    }

    // ===== 骨架化 + 距离变换 =====
    // Zhang-Suen 细化：把部位蒙版压成单像素中线
    function thinMask(mask, w, h) {
        const m = mask.slice()
        let changed = true
        const kill = []
        while (changed) {
            changed = false
            for (let pass = 0; pass < 2; pass++) {
                kill.length = 0
                for (let y = 1; y < h - 1; y++) {
                    const row = y * w
                    for (let x = 1; x < w - 1; x++) {
                        const idx = row + x
                        if (!m[idx]) continue
                        const p2 = m[idx - w], p3 = m[idx - w + 1], p4 = m[idx + 1]
                        const p5 = m[idx + w + 1], p6 = m[idx + w], p7 = m[idx + w - 1]
                        const p8 = m[idx - 1], p9 = m[idx - w - 1]
                        const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9
                        if (B < 2 || B > 6) continue
                        let A = 0
                        if (!p2 && p3) A++
                        if (!p3 && p4) A++
                        if (!p4 && p5) A++
                        if (!p5 && p6) A++
                        if (!p6 && p7) A++
                        if (!p7 && p8) A++
                        if (!p8 && p9) A++
                        if (!p9 && p2) A++
                        if (A !== 1) continue
                        if (pass === 0) {
                            if (p2 * p4 * p6 || p4 * p6 * p8) continue
                        } else {
                            if (p2 * p4 * p8 || p2 * p6 * p8) continue
                        }
                        kill.push(idx)
                    }
                }
                if (kill.length) {
                    for (let k = 0; k < kill.length; k++) m[kill[k]] = 0
                    changed = true
                }
            }
        }
        return m
    }

    // 3-4 倒角距离变换：每个蒙版像素到背景的距离（近似局部半宽）
    function chamferDistance(mask, w, h) {
        const n = w * h
        const d = new Float32Array(n)
        const INF = 1e6
        const D2 = 1.41421356
        for (let i = 0; i < n; i++) d[i] = mask[i] ? INF : 0
        for (let y = 0; y < h; y++) {
            const row = y * w
            for (let x = 0; x < w; x++) {
                const idx = row + x
                if (!mask[idx]) continue
                let v = d[idx]
                if (x > 0 && d[idx - 1] + 1 < v) v = d[idx - 1] + 1
                if (y > 0) {
                    if (d[idx - w] + 1 < v) v = d[idx - w] + 1
                    if (x > 0 && d[idx - w - 1] + D2 < v) v = d[idx - w - 1] + D2
                    if (x < w - 1 && d[idx - w + 1] + D2 < v) v = d[idx - w + 1] + D2
                }
                d[idx] = v
            }
        }
        for (let y = h - 1; y >= 0; y--) {
            const row = y * w
            for (let x = w - 1; x >= 0; x--) {
                const idx = row + x
                if (!mask[idx]) continue
                let v = d[idx]
                if (x < w - 1 && d[idx + 1] + 1 < v) v = d[idx + 1] + 1
                if (y < h - 1) {
                    if (d[idx + w] + 1 < v) v = d[idx + w] + 1
                    if (x < w - 1 && d[idx + w + 1] + D2 < v) v = d[idx + w + 1] + D2
                    if (x > 0 && d[idx + w - 1] + D2 < v) v = d[idx + w - 1] + D2
                }
                d[idx] = v
            }
        }
        return d
    }

    const NB_DX = [-1, 0, 1, -1, 1, -1, 0, 1]
    const NB_DY = [-1, -1, -1, 0, 0, 1, 1, 1]
    const NB_KEY = [0, 1, 2, 3, 5, 6, 7, 8] // (dy+1)*3+(dx+1)
    const NB_OPP = [8, 7, 6, 5, 3, 2, 1, 0]

    function neighborInfo(skel, w, h, idx) {
        const x = idx % w, y = (idx / w) | 0
        const list = []
        for (let d = 0; d < 8; d++) {
            const dx = NB_DX[d], dy = NB_DY[d]
            const nx = x + dx, ny = y + dy
            if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue
            const ni = ny * w + nx
            if (!skel[ni]) continue
            // 8 邻域里斜向连接如果已有正交桥接，就不算独立邻居，
            // 避免阶梯状拐角被误判成三叉节点、把整条骨架切碎
            if (dx && dy && (skel[y * w + nx] || skel[ny * w + x])) continue
            list.push({ idx: ni, key: NB_KEY[d], opp: NB_OPP[d] })
        }
        return list
    }

    // 去掉骨架上的短毛刺（手指分叉 / 分割噪点），避免主链被切成碎片
    function pruneSpurs(skel, w, h, minSpur) {
        for (let pass = 0; pass < 3; pass++) {
            const deg = new Uint8Array(w * h)
            for (let i = 0; i < w * h; i++) {
                if (skel[i]) deg[i] = neighborInfo(skel, w, h, i).length
            }
            let changed = false
            for (let i = 0; i < w * h; i++) {
                if (!skel[i] || deg[i] !== 1) continue
                const path = [i]
                let prev = i, cur = -1
                let hitJunction = false
                while (true) {
                    const nbs = neighborInfo(skel, w, h, prev).filter((n) => n.idx !== cur)
                    if (!nbs.length) break
                    const nxt = nbs[0].idx
                    if (deg[nxt] >= 3) { hitJunction = true; break }
                    if (deg[nxt] === 1) break
                    path.push(nxt)
                    cur = prev
                    prev = nxt
                    if (path.length > minSpur * 4) break
                }
                if (hitJunction && path.length < minSpur) {
                    for (let k = 0; k < path.length; k++) skel[path[k]] = 0
                    changed = true
                }
            }
            if (!changed) break
        }
    }

    // 连通区域（部位组件）：保存像素列表，方便按框选 / 涂抹过滤
    function buildComponents(mask, w, h, minArea) {
        const n = w * h
        const seen = new Uint8Array(n)
        const stack = new Int32Array(n)
        const comps = []
        for (let i = 0; i < n; i++) {
            if (!mask[i] || seen[i]) continue
            let sp = 0
            stack[sp++] = i
            seen[i] = 1
            const pixels = []
            let x0 = w, y0 = h, x1 = -1, y1 = -1
            while (sp > 0) {
                const idx = stack[--sp]
                pixels.push(idx)
                const x = idx % w, y = (idx / w) | 0
                if (x < x0) x0 = x
                if (x > x1) x1 = x
                if (y < y0) y0 = y
                if (y > y1) y1 = y
                for (let dy = -1; dy <= 1; dy++) {
                    const ny = y + dy
                    if (ny < 0 || ny >= h) continue
                    for (let dx = -1; dx <= 1; dx++) {
                        if (!dx && !dy) continue
                        const nx = x + dx
                        if (nx < 0 || nx >= w) continue
                        const ni = ny * w + nx
                        if (mask[ni] && !seen[ni]) { seen[ni] = 1; stack[sp++] = ni }
                    }
                }
            }
            if (pixels.length >= minArea) {
                comps.push({
                    x0: x0, y0: y0, x1: x1, y1: y1,
                    area: pixels.length,
                    cx: (x0 + x1 + 1) / 2,
                    cy: (y0 + y1 + 1) / 2,
                    pixels: pixels,
                })
            }
        }
        return comps
    }

    // 沿骨架像素计算到最近端点 / 分叉点的距离（处理网格像素单位）
    function skeletonGeo(skel, w, h, deg) {
        const n = w * h
        const INF = 1e9
        const geo = new Float32Array(n)
        geo.fill(INF)
        const q = []
        for (let i = 0; i < n; i++) {
            if (skel[i] && deg[i] !== 2) { geo[i] = 0; q.push(i) }
        }
        let head = 0
        let guard = 0
        while (head < q.length && guard++ < n * 4) {
            const idx = q[head++]
            const x = idx % w, y = (idx / w) | 0
            const base = geo[idx]
            const nbs = neighborInfo(skel, w, h, idx)
            for (let k = 0; k < nbs.length; k++) {
                const ni = nbs[k].idx
                const nx = ni % w, ny = (ni / w) | 0
                const step = (nx !== x && ny !== y) ? 1.41421356 : 1
                const nd = base + step
                if (nd < geo[ni] - 1e-4) {
                    geo[ni] = nd
                    q.push(ni)
                }
            }
        }
        return geo
    }

    // 由部位蒙版生成基础位移场（单位滑块 100 时的收窄位移，按原图像素计）。
    // 对每个像素找最近的骨架像素：沿「骨架 -> 像素」方向向外取样 K * 距离，
    // 轮廓就被等比收窄；靠近端点 / 分叉点平滑收力，避免拉短手脚或撕裂关节。
    // bulgeGain > 0 时，沿骨架比较局部半径与邻域均值：明显鼓出的地方（大腿外侧 / 小腿肚）
    // 额外加大收窄位移，平直段保持原力度，避免整条腿一刀切。
    function buildField(mask, w, h, W, H, K, bulgeGain, shortEndFade) {
        const n = w * h
        const skel = thinMask(mask, w, h)
        pruneSpurs(skel, w, h, 6)
        const dist = chamferDistance(mask, w, h)
        const deg = new Uint8Array(n)
        const geo = new Float32Array(n)
        const INF = 1e9
        let skelCount = 0
        for (let i = 0; i < n; i++) {
            if (!skel[i]) continue
            deg[i] = neighborInfo(skel, w, h, i).length
            skelCount++
        }
        if (!skelCount) return null
        geo.set(skeletonGeo(skel, w, h, deg))
        // 端点附近的骨轴切向：用于只衰减沿骨轴方向的分量，横向收窄仍保持力度
        const tanX = new Float32Array(n)
        const tanY = new Float32Array(n)
        const hasTan = new Uint8Array(n)

        // 最近骨架像素：两遍倒角传播，O(n)
        const nearest = new Int32Array(n)
        nearest.fill(-1)
        const nd = new Float32Array(n)
        nd.fill(INF)
        let maxR = 1.5
        for (let i = 0; i < n; i++) {
            if (skel[i]) {
                nearest[i] = i
                nd[i] = 0
                if (dist[i] > maxR) maxR = dist[i]
            }
        }
        const D2 = 1.41421356
        const tryN = (idx, nb, step) => {
            if (nb < 0 || nb >= n || nearest[nb] < 0) return
            const cand = nd[nb] + step
            if (cand < nd[idx] - 1e-5) {
                nd[idx] = cand
                nearest[idx] = nearest[nb]
            }
        }
        for (let y = 0; y < h; y++) {
            const row = y * w
            for (let x = 0; x < w; x++) {
                const i = row + x
                if (x > 0) tryN(i, i - 1, 1)
                if (y > 0) {
                    tryN(i, i - w, 1)
                    if (x > 0) tryN(i, i - w - 1, D2)
                    if (x < w - 1) tryN(i, i - w + 1, D2)
                }
            }
        }
        for (let y = h - 1; y >= 0; y--) {
            const row = y * w
            for (let x = w - 1; x >= 0; x--) {
                const i = row + x
                if (x < w - 1) tryN(i, i + 1, 1)
                if (y < h - 1) {
                    tryN(i, i + w, 1)
                    if (x < w - 1) tryN(i, i + w + 1, D2)
                    if (x > 0) tryN(i, i + w - 1, D2)
                }
            }
        }

        // 局部突出度：骨架像素的局部半宽（到轮廓距离）与沿骨架邻域的平滑均值比较。
        // 轮廓鼓出的部位 ratio 明显 > 1，按比例放大该处的收窄位移；凹陷处不额外加力。
        const bulgeBySkel = new Float32Array(n)
        if (bulgeGain > 0) {
            const skelList = []
            const posOf = new Int32Array(n)
            posOf.fill(-1)
            for (let i = 0; i < n; i++) {
                if (!skel[i]) continue
                posOf[i] = skelList.length
                skelList.push(i)
            }
            const S = skelList.length
            const adj = new Array(S)
            for (let p = 0; p < S; p++) {
                const idx = skelList[p]
                const x = idx % w, y = (idx / w) | 0
                const nbs = neighborInfo(skel, w, h, idx)
                const arr = new Array(nbs.length)
                for (let k = 0; k < nbs.length; k++) {
                    const ni = nbs[k].idx
                    const nx = ni % w, ny = (ni / w) | 0
                    arr[k] = {
                        p: posOf[ni],
                        d: (nx !== x && ny !== y) ? 1.41421356 : 1,
                    }
                }
                adj[p] = arr
            }
            const rRaw = new Float32Array(S)
            for (let p = 0; p < S; p++) rRaw[p] = dist[skelList[p]]
            // 先做一遍骨架邻域平滑，去掉掩膜边界阶梯导致的单像素抖动
            const rLoc = new Float32Array(S)
            for (let p = 0; p < S; p++) {
                let sum = rRaw[p] * 2, ws = 2
                const nb = adj[p]
                for (let k = 0; k < nb.length; k++) { sum += rRaw[nb[k].p]; ws += 1 }
                rLoc[p] = sum / ws
            }
            // 沿骨架做高斯加权窗口平均，得到局部该有的粗细基线
            const sigma = Math.max(4, Math.min(16, maxR * 0.85))
            const win = sigma * 2.2
            const base = new Float32Array(S)
            const stamp = new Int32Array(S)
            const qPos = new Int32Array(S)
            const qDist = new Float32Array(S)
            let sid = 0
            for (let p = 0; p < S; p++) {
                sid++
                let head = 0, tail = 0
                qPos[tail] = p; qDist[tail] = 0; tail++
                stamp[p] = sid
                let sum = 0, wsum = 0
                while (head < tail) {
                    const cur = qPos[head], cd = qDist[head]
                    head++
                    const wt = Math.exp(-(cd * cd) / (2 * sigma * sigma))
                    sum += wt * rLoc[cur]
                    wsum += wt
                    if (cd >= win) continue
                    const nb = adj[cur]
                    for (let k = 0; k < nb.length; k++) {
                        const v = nb[k]
                        if (stamp[v.p] === sid) continue
                        stamp[v.p] = sid
                        qPos[tail] = v.p
                        qDist[tail] = cd + v.d
                        tail++
                    }
                }
                base[p] = sum / Math.max(1e-6, wsum)
            }
            const ratio = new Float32Array(S)
            for (let p = 0; p < S; p++) ratio[p] = rLoc[p] / Math.max(1.5, base[p])
            // 再沿骨架平滑一次，避免突出度在相邻像素间跳变导致位移场不平滑
            for (let p = 0; p < S; p++) {
                let sum = ratio[p] * 2, ws = 2
                const nb = adj[p]
                for (let k = 0; k < nb.length; k++) { sum += ratio[nb[k].p]; ws += 1 }
                const t = clamp((sum / ws - 1.04) / 0.38, 0, 1)
                bulgeBySkel[skelList[p]] = 1 + bulgeGain * smooth(t)
            }
        }

        const rx = W / w, ry = H / h
        const vx = new Float32Array(n)
        const vy = new Float32Array(n)
        // 手工涂抹兜底的形状通常很短，端点淡出要更短，否则整段涂抹都使不上力
        const fadeLen = shortEndFade
            ? Math.max(3, Math.min(8, maxR * 0.5))
            : Math.max(6, Math.max(w, h) * 0.05)
        // 单链端点（deg<=2 且 geo 很小）找到朝骨架内部的邻居作为切向；分叉点仍按原逻辑整段收力
        for (let i = 0; i < n; i++) {
            if (!skel[i] || deg[i] > 2 || geo[i] >= fadeLen) continue
            const nbs = neighborInfo(skel, w, h, i)
            if (!nbs.length) continue
            let best = -1, bg = geo[i]
            for (let k = 0; k < nbs.length; k++) {
                const g = geo[nbs[k].idx]
                if (g > bg) { bg = g; best = nbs[k].idx }
            }
            if (best < 0) continue
            const x = i % w, y = (i / w) | 0
            const nx = best % w, ny = (best / w) | 0
            let tx = nx - x, ty = ny - y
            const tl = Math.sqrt(tx * tx + ty * ty)
            if (tl <= 1e-6) continue
            tanX[i] = tx / tl
            tanY[i] = ty / tl
            hasTan[i] = 1
        }
        const reach = Math.ceil(maxR * 1.6) + 2
        // 只扫描骨架包围盒外扩 reach 的范围
        let sx0 = w, sy0 = h, sx1 = -1, sy1 = -1
        for (let y = 0; y < h; y++) {
            const row = y * w
            for (let x = 0; x < w; x++) {
                if (!skel[row + x]) continue
                if (x < sx0) sx0 = x
                if (x > sx1) sx1 = x
                if (y < sy0) sy0 = y
                if (y > sy1) sy1 = y
            }
        }
        const bx0 = Math.max(0, sx0 - reach), bx1 = Math.min(w - 1, sx1 + reach)
        const by0 = Math.max(0, sy0 - reach), by1 = Math.min(h - 1, sy1 + reach)
        let minX = w, minY = h, maxX = -1, maxY = -1
        for (let y = by0; y <= by1; y++) {
            const row = y * w
            for (let x = bx0; x <= bx1; x++) {
                const idx = row + x
                // 位移场可以自然延伸到蒙版边缘外一点，让紧贴涂抹边缘的肢体轮廓也被收进来，
                // 避免缩小后原地留下未移动的边缘像素；实际生效范围再由外层的间隔缓冲（默认 4px）
                // 严格裁剪，缓冲外的背景 / 其他肢体完全冻结不动
                const s = nearest[idx]
                if (s < 0) continue
                const sx = s % w, sy = (s / w) | 0
                const dx = x - sx, dy = y - sy
                if (!dx && !dy) continue
                const ds = Math.sqrt(dx * dx + dy * dy)
                const r = Math.max(1.5, dist[s]) * 1.02
                const a = ds / r
                if (a >= 1.56) continue
                const latW = a <= 0.95 ? 1 : 1 - smooth((a - 0.95) / 0.61)
                let mx = dx, my = dy
                if (geo[s] < 1e8) {
                    const along = smooth(geo[s] / fadeLen)
                    if (along < 1 && hasTan[s]) {
                        // 端点附近：只衰减沿骨轴方向（拉长 / 拉短）的分量，横向收窄照常生效。
                        // 否则端点一段不位移，缩小后原地会留下原轮廓宽度的边缘。
                        const tx = tanX[s], ty = tanY[s]
                        const par = (dx * tx + dy * ty) * along
                        const per = -dx * ty + dy * tx
                        mx = par * tx - per * ty
                        my = par * ty + per * tx
                    } else if (along !== 1) {
                        mx = dx * along
                        my = dy * along
                    }
                }
                const wgt = latW
                if (wgt <= 0.001) continue
                if (mx * mx + my * my < 1e-10) continue
                const bulge = bulgeGain > 0 ? bulgeBySkel[s] : 1
                const ux = K * mx * rx * wgt * bulge
                const uy = K * my * ry * wgt * bulge
                vx[idx] = ux
                vy[idx] = uy
                if (x < minX) minX = x
                if (x > maxX) maxX = x
                if (y < minY) minY = y
                if (y > maxY) maxY = y
            }
        }
        if (maxX < 0) return null
        return {
            w: w, h: h, W: W, H: H,
            vx: vx, vy: vy,
            mask: mask,
            rect: {
                x0: Math.max(0, minX * rx),
                y0: Math.max(0, minY * ry),
                x1: Math.min(W, (maxX + 1) * rx),
                y1: Math.min(H, (maxY + 1) * ry),
            },
        }
    }

    function buildMaskCanvas(mask, w, h, part) {
        const color = MASK_COLORS[part] || MASK_COLORS.leg
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const ctx = c.getContext('2d')
        const img = ctx.createImageData(w, h)
        const d = img.data
        // 标色范围直接使用平滑后的二值蒙版：整块均匀半透明、边缘实，不做羽化，
        // 也不额外描一圈亮边，避免边缘出现零散像素或亮线残留
        for (let i = 0; i < mask.length; i++) {
            if (!mask[i]) continue
            const o = i * 4
            d[o] = color[0]
            d[o + 1] = color[1]
            d[o + 2] = color[2]
            d[o + 3] = 100
        }
        ctx.putImageData(img, 0, 0)
        return c
    }

    // ===== 人工涂抹：直接使用涂到的区域 =====
    // 不再按图像颜色自动向外扩张或重新识别，只在 buildParsedPart 里对边缘做轻微平滑。

    function filterLargeComps(comps, minArea, keepTwo, keepSmall) {
        if (comps.length <= 1) return comps
        // 瘦腿只有两个组件时全部保留：两条腿即使一条偏小 / 部分可见也不丢掉
        if (keepTwo && comps.length === 2) return comps
        // 手工涂抹时用户明确涂到的区域全部保留，不按面积丢掉
        if (keepSmall) return comps
        // 其余情况清理明显偏小的碎片（分割误判的零散皮肤块），多人场景里小人物仍会保留
        let largest = 0
        for (let i = 0; i < comps.length; i++) if (comps[i].area > largest) largest = comps[i].area
        const floor = Math.max(minArea, Math.round(largest * 0.12))
        let list = comps.filter((c) => c.area >= floor)
        if (list.length > 4) {
            list = list.slice().sort((a, b) => b.area - a.area).slice(0, 4)
        }
        return list
    }

    async function buildParsedPart(part, source, W, H, region, paintCanvas, onStatus) {
        const sz = procSize(W, H)
        const pw = sz.w, ph = sz.h
        const empty = { source: 'paint', mask: null, maskCanvas: null, field: null }
        if (part === 'leg') empty.legs = []
        else empty.arms = []
        const paintMask = paintToMask(paintCanvas, pw, ph)
        if (!paintMask) return empty
        // 只依据人工涂抹，不按图像颜色做轮廓重识别；
        // 通过形态学开闭 + 圆顺平滑整理成连续光滑的区域，容忍偶尔涂出或没涂满
        const clean = refinePaintMask(paintMask.alpha, pw, ph)
        const minArea = Math.max(10, Math.round(pw * ph * 0.00025))
        let comps = buildComponents(clean, pw, ph, minArea)
        comps = filterLargeComps(comps, minArea, part === 'leg', true)
        if (!comps.length) return empty
        const finalMask = new Uint8Array(pw * ph)
        for (let i = 0; i < comps.length; i++) {
            const px = comps[i].pixels
            for (let k = 0; k < px.length; k++) finalMask[px[k]] = 1
        }
        const rx = W / pw, ry = H / ph
        comps.sort((a, b) => a.cx - b.cx)
        const limbs = comps.map((c, i) => {
            const side = comps.length === 1
                ? (c.cx * rx < W / 2 ? 'left' : 'right')
                : (i % 2 === 0 ? 'left' : 'right')
            return {
                side: side,
                source: 'paint',
                box: {
                    x0: c.x0 * rx, y0: c.y0 * ry,
                    x1: (c.x1 + 1) * rx, y1: (c.y1 + 1) * ry,
                },
                area: c.area,
            }
        })
        const K = part === 'leg' ? K_LEG : K_ARM
        // 瘦腿：明显鼓出的轮廓（大腿外侧 / 小腿肚）额外加力，最多约 +65%；瘦手臂保持均匀收窄
        const bulgeGain = part === 'leg' ? 0.65 : 0
        const field = buildField(finalMask, pw, ph, W, H, K, bulgeGain, true)
        const result = {
            source: 'paint',
            mask: { w: pw, h: ph, data: finalMask },
            maskCanvas: buildMaskCanvas(finalMask, pw, ph, part),
            field: field,
        }
        if (part === 'leg') result.legs = limbs
        else result.arms = limbs
        return result
    }

    // ===== 姿态兜底：关键点 -> 胶囊 =====
    function pickPose(poses, region, W, H) {
        if (!poses || !poses.length) return null
        let bestPts = null
        let bestScore = -1
        for (let i = 0; i < poses.length; i++) {
            const pts = poses[i]
            if (!pts || pts.length < 29) continue
            const valid = pts.filter((p) => p && isFinite(p.x) && isFinite(p.y) && p.x > -0.5 && p.x < 1.5 && p.y > -0.5 && p.y < 1.5)
            if (valid.length < 8) continue
            const box = boxOfPoints(valid.map((p) => ({ x: p.x * W, y: p.y * H })))
            const area = Math.max(1, (box.x1 - box.x0) * (box.y1 - box.y0))
            const score = region ? (overlapArea(box, region) || area * 0.01) : area
            if (score > bestScore) { bestScore = score; bestPts = pts }
        }
        if (!bestPts) return null
        return bestPts.map((p) => ({ x: p.x * W, y: p.y * H, visibility: p.visibility }))
    }

    function bodyRefWidth(pts) {
        let refW = 0
        if (visible(pts[11]) && visible(pts[12])) refW = dist(pts[11], pts[12])
        if ((!refW || refW < 4) && visible(pts[23]) && visible(pts[24])) refW = dist(pts[23], pts[24]) * 2
        return isFinite(refW) ? refW : 0
    }

    function buildPoseLegs(poses, region, W, H) {
        const pts = pickPose(poses, region, W, H)
        if (!pts) return []
        const refW = bodyRefWidth(pts)
        const legs = []
        const defs = [
            { hip: 23, knee: 25, ankle: 27, side: 'left' },
            { hip: 24, knee: 26, ankle: 28, side: 'right' },
        ]
        for (const d of defs) {
            const hip = pts[d.hip], knee = pts[d.knee], ankle = pts[d.ankle]
            if (!visible(hip) || !visible(knee) || !visible(ankle)) continue
            const thighLen = dist(hip, knee)
            const calfLen = dist(knee, ankle)
            if (!(thighLen > 10) || !(calfLen > 10)) continue
            const thighH = clamp(Math.max(thighLen * 0.19, refW * 0.20), Math.max(6, thighLen * 0.10), thighLen * 0.32)
            const calfH = clamp(Math.max(calfLen * 0.135, refW * 0.135), Math.max(5, calfLen * 0.08), calfLen * 0.24)
            if (region) {
                const samples = [hip, knee, ankle,
                    { x: (hip.x + knee.x) / 2, y: (hip.y + knee.y) / 2 },
                    { x: (knee.x + ankle.x) / 2, y: (knee.y + ankle.y) / 2 }]
                let any = false
                for (let i = 0; i < samples.length; i++) {
                    const p = samples[i]
                    if (p.x >= region.x0 && p.x <= region.x1 && p.y >= region.y0 && p.y <= region.y1) { any = true; break }
                }
                if (!any) continue
            }
            legs.push({ hip: hip, knee: knee, ankle: ankle, thighH: thighH, calfH: calfH, side: d.side, source: 'pose' })
        }
        return legs
    }

    function buildPoseArms(poses, region, W, H) {
        const pts = pickPose(poses, region, W, H)
        if (!pts) return []
        const refW = bodyRefWidth(pts)
        const arms = []
        const defs = [
            { shoulder: 11, elbow: 13, wrist: 15, side: 'left' },
            { shoulder: 12, elbow: 14, wrist: 16, side: 'right' },
        ]
        for (const d of defs) {
            const shoulder = pts[d.shoulder], elbow = pts[d.elbow], wrist = pts[d.wrist]
            if (!visible(shoulder) || !visible(elbow) || !visible(wrist)) continue
            const upperLen = dist(shoulder, elbow)
            const foreLen = dist(elbow, wrist)
            if (!(upperLen > 10) || !(foreLen > 10)) continue
            const upperH = clamp(Math.max(upperLen * 0.20, refW * 0.12), Math.max(6, upperLen * 0.10), upperLen * 0.34)
            const foreH = clamp(Math.max(foreLen * 0.17, refW * 0.095), Math.max(5, foreLen * 0.075), foreLen * 0.28)
            if (region) {
                const samples = [shoulder, elbow, wrist,
                    { x: (shoulder.x + elbow.x) / 2, y: (shoulder.y + elbow.y) / 2 },
                    { x: (elbow.x + wrist.x) / 2, y: (elbow.y + wrist.y) / 2 }]
                let any = false
                for (let i = 0; i < samples.length; i++) {
                    const p = samples[i]
                    if (p.x >= region.x0 && p.x <= region.x1 && p.y >= region.y0 && p.y <= region.y1) { any = true; break }
                }
                if (!any) continue
            }
            arms.push({ shoulder: shoulder, elbow: elbow, wrist: wrist, upperH: upperH, foreH: foreH, side: d.side, source: 'pose' })
        }
        return arms
    }

    function poseMaskCanvas(list, part, W, H) {
        // 姿态兜底也给一块彩色胶囊示意，尺寸取部位处理网格
        const sz = procSize(W, H)
        const pw = sz.w, ph = sz.h
        const sx = pw / W, sy = ph / H
        const c = document.createElement('canvas')
        c.width = pw
        c.height = ph
        const ctx = c.getContext('2d')
        const col = MASK_COLORS[part] || MASK_COLORS.leg
        ctx.fillStyle = 'rgba(' + col[0] + ',' + col[1] + ',' + col[2] + ',0.34)'
        ctx.strokeStyle = 'rgba(' + col[0] + ',' + col[1] + ',' + col[2] + ',0.9)'
        ctx.lineWidth = Math.max(1, pw / 240)
        for (let i = 0; i < list.length; i++) {
            const l = list[i]
            const segs = part === 'leg'
                ? [[l.hip, l.knee, l.thighH], [l.knee, l.ankle, l.calfH]]
                : [[l.shoulder, l.elbow, l.upperH], [l.elbow, l.wrist, l.foreH]]
            for (const s of segs) {
                const a = { x: s[0].x * sx, y: s[0].y * sy }, b = { x: s[1].x * sx, y: s[1].y * sy }
                const h = s[2] * (sx + sy) / 2
                const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1
                const nx = -dy / len, ny = dx / len
                ctx.beginPath()
                ctx.moveTo(a.x + nx * h, a.y + ny * h)
                ctx.lineTo(b.x + nx * h, b.y + ny * h)
                ctx.lineTo(b.x - nx * h, b.y - ny * h)
                ctx.lineTo(a.x - nx * h, a.y - ny * h)
                ctx.closePath()
                ctx.fill()
                ctx.stroke()
            }
        }
        return c
    }

    function detectPose(lm, src) {
        const input = buildInput(src, null, 0, DETECT_MAX, 0)
        let res = null
        try {
            res = lm.detect(input.canvas)
        } finally {
            input.canvas.width = 0
            input.canvas.height = 0
        }
        return (res && res.landmarks) || []
    }

    async function detectPoseFallback(part, src, region, onStatus) {
        const lm = await ensurePose(onStatus)
        if (onStatus) onStatus(part === 'leg' ? '正在识别腿部…' : '正在识别手臂…')
        const poses = detectPose(lm, src)
        const list = part === 'leg'
            ? buildPoseLegs(poses, region, src.width, src.height)
            : buildPoseArms(poses, region, src.width, src.height)
        const res = { source: 'pose' }
        if (part === 'leg') res.legs = list
        else res.arms = list
        res.maskCanvas = list.length ? poseMaskCanvas(list, part, src.width, src.height) : null
        return res
    }

    async function detectPart(part, src, opts, onStatus) {
        if (!src || !src.width) throw new Error('图片尚未准备好')
        const region = (opts && opts.region) || null
        const paint = (opts && opts.paint) || null
        const empty = { source: 'paint', mask: null, maskCanvas: null, field: null }
        if (part === 'leg') empty.legs = []
        else empty.arms = []
        // 瘦腿 / 瘦手臂只按人工涂抹识别，不再自动跑分割模型；没有涂抹笔迹时直接返回空结果
        if (!paint) return empty
        const psz = procSize(src.width, src.height)
        const pm = paintToMask(paint, psz.w, psz.h)
        if (!pm || !pm.count) return empty
        if (onStatus) onStatus(part === 'leg' ? '正在平滑腿部涂抹区域…' : '正在平滑手臂涂抹区域…')
        const res = await buildParsedPart(part, src, src.width, src.height, region, paint, onStatus)
        if (part === 'leg') res.legs = res.legs || []
        else res.arms = res.arms || []
        return res
    }

    // ===== 对外检测入口 =====
    // opts.region 限定识别范围；opts.paint（canvas）为人工涂抹的识别区域
    async function detectLegs(src, opts, onStatus) {
        if (typeof opts === 'function') { onStatus = opts; opts = null }
        return await detectPart('leg', src, opts, onStatus)
    }

    async function detectArms(src, opts, onStatus) {
        if (typeof opts === 'function') { onStatus = opts; opts = null }
        return await detectPart('arm', src, opts, onStatus)
    }

    async function detect(src, opts, onStatus) {
        if (typeof opts === 'function') { onStatus = opts; opts = null }
        const out = { legs: [], arms: [] }
        let okCount = 0
        let firstErr = null
        try {
            const r = await detectLegs(src, opts, onStatus)
            out.legs = r.legs || []
            out.legMaskCanvas = r.maskCanvas || null
            okCount++
        } catch (e) { if (!firstErr) firstErr = e }
        try {
            const r = await detectArms(src, opts, onStatus)
            out.arms = r.arms || []
            out.armMaskCanvas = r.maskCanvas || null
            okCount++
        } catch (e) { if (!firstErr) firstErr = e }
        if (!okCount && firstErr) throw firstErr
        return out
    }

    // ===== 部位 -> 变形 =====
    // 与 FaceLiquify.makeWarp 的接口保持一致：{ rect, apply(px, py, out) }
    // 部位链（points 带局部半宽 r）按段生成胶囊；姿态兜底仍按原来的两段胶囊处理
    function makeLimbWarp(limbs, kind, amount) {
        const segs = []
        let rect = null
        function addCapsule(a, b, h, extra) {
            const dx = b.x - a.x, dy = b.y - a.y
            const len = Math.hypot(dx, dy)
            if (!(len > 3) || !(h > 1)) return
            const ux = dx / len, uy = dy / len
            const nx = -uy, ny = ux
            const seg = { ax: a.x, ay: a.y, ux: ux, uy: uy, nx: nx, ny: ny, len: len, h: h }
            if (extra) {
                for (const k in extra) seg[k] = extra[k]
            }
            segs.push(seg)
            const pad = h * 1.56 + 2
            const bx = {
                x0: Math.min(a.x, b.x) - pad, y0: Math.min(a.y, b.y) - pad,
                x1: Math.max(a.x, b.x) + pad, y1: Math.max(a.y, b.y) + pad,
            }
            rect = unionBox(rect, bx)
        }
        for (let i = 0; i < limbs.length; i++) {
            const limb = limbs[i]
            if (limb && limb.points && limb.points.length >= 2) {
                const pts = limb.points
                const cum = [0]
                for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + dist(pts[k - 1], pts[k]))
                const total = cum[cum.length - 1]
                if (!(total > 4)) continue
                for (let k = 0; k < pts.length - 1; k++) {
                    const a = pts[k], b = pts[k + 1]
                    const h = Math.max(1.5, (a.r + b.r) * 0.5)
                    addCapsule(a, b, h, {
                        chain: true,
                        tStart: cum[k] / total,
                        tEnd: cum[k + 1] / total,
                        fadeIn: limb.taperStart ? 0.12 : 0,
                        fadeOut: limb.taperEnd ? 0.14 : 0,
                    })
                }
            } else if (limb) {
                if (kind === 'leg') {
                    addCapsule(limb.hip, limb.knee, limb.thighH, { role: 'root' })
                    addCapsule(limb.knee, limb.ankle, limb.calfH, { role: 'taper' })
                } else {
                    addCapsule(limb.shoulder, limb.elbow, limb.upperH, { role: 'root' })
                    addCapsule(limb.elbow, limb.wrist, limb.foreH, { role: 'taper' })
                }
            }
        }
        if (!segs.length || !rect) return null
        const K = (kind === 'leg' ? K_LEG : K_ARM) * amount
        return {
            rect: rect,
            apply: function (px, py, out) {
                let accX = 0, accY = 0, den = 0
                for (let i = 0; i < segs.length; i++) {
                    const s = segs[i]
                    const rx = px - s.ax, ry = py - s.ay
                    const proj = rx * s.ux + ry * s.uy
                    const ext = s.chain ? s.h * 0.9 : 0
                    if (proj < -ext || proj > s.len + ext) continue
                    const tLocal = clamp(proj / s.len, 0, 1)
                    let along = 1
                    if (s.chain) {
                        const t = s.tStart + tLocal * (s.tEnd - s.tStart)
                        if (s.fadeIn > 0 && t < s.fadeIn) along *= smooth(t / s.fadeIn)
                        if (s.fadeOut > 0 && t > 1 - s.fadeOut) along *= 1 - smooth((t - (1 - s.fadeOut)) / s.fadeOut)
                    } else if (s.role === 'root') {
                        if (proj <= 0) continue
                        const t = tLocal
                        if (t < 0.12) along = smooth(t / 0.12)
                    } else {
                        if (proj >= s.len) continue
                        const t = tLocal
                        if (t > 0.84) along = 1 - smooth((t - 0.84) / 0.16)
                    }
                    if (along <= 0) continue
                    const lat = rx * s.nx + ry * s.ny
                    const a = Math.abs(lat) / s.h
                    if (a >= 1.56) continue
                    const latW = a <= 0.95 ? 1 : 1 - smooth((a - 0.95) / 0.61)
                    const w = along * latW
                    if (w <= 0) continue
                    const ww = w * w
                    accX += lat * s.nx * ww
                    accY += lat * s.ny * ww
                    den += ww
                }
                if (den <= 0) { out[0] = 0; out[1] = 0; return }
                out[0] = K * accX / den
                out[1] = K * accY / den
            },
        }
    }

    function makeFieldWarp(field, amount) {
        const w = field.w, h = field.h, W = field.W, H = field.H
        const vx = field.vx, vy = field.vy
        const fx = w / W, fy = h / H
        return {
            rect: field.rect,
            apply: function (px, py, out) {
                const gx = px * fx - 0.5, gy = py * fy - 0.5
                if (gx <= -1 || gy <= -1 || gx >= w || gy >= h) { out[0] = 0; out[1] = 0; return }
                const x0 = Math.floor(gx), y0 = Math.floor(gy)
                const tx = gx - x0, ty = gy - y0
                let sx = 0, sy = 0
                const x1 = x0 + 1, y1 = y0 + 1
                if (x0 >= 0 && x0 < w) {
                    if (y0 >= 0 && y0 < h) {
                        const i = y0 * w + x0, k = (1 - tx) * (1 - ty)
                        sx += vx[i] * k; sy += vy[i] * k
                    }
                    if (y1 >= 0 && y1 < h) {
                        const i = y1 * w + x0, k = (1 - tx) * ty
                        sx += vx[i] * k; sy += vy[i] * k
                    }
                }
                if (x1 >= 0 && x1 < w) {
                    if (y0 >= 0 && y0 < h) {
                        const i = y0 * w + x1, k = tx * (1 - ty)
                        sx += vx[i] * k; sy += vy[i] * k
                    }
                    if (y1 >= 0 && y1 < h) {
                        const i = y1 * w + x1, k = tx * ty
                        sx += vx[i] * k; sy += vy[i] * k
                    }
                }
                out[0] = sx * amount
                out[1] = sy * amount
            },
        }
    }

    function makeWarp(shape, id, amount) {
        if (!shape || !amount) return null
        if (id === 'leg') {
            if (shape.legField) return makeFieldWarp(shape.legField, amount)
            if (!shape.legs || !shape.legs.length) return null
            return makeLimbWarp(shape.legs, 'leg', amount)
        }
        if (id === 'arm') {
            if (shape.armField) return makeFieldWarp(shape.armField, amount)
            if (!shape.arms || !shape.arms.length) return null
            return makeLimbWarp(shape.arms, 'arm', amount)
        }
        return null
    }

    function invalidate(source) {
        if (parseCache && source) parseCache.delete(source)
    }

    function debugState() {
        return {
            parseLoaded: !!parseSession,
            parseFailed: !!parseFailed,
            parseRuns: parseRuns,
            poseLoaded: !!poseLm,
        }
    }

    function dispose() {
        try { if (poseLm && poseLm.close) poseLm.close() } catch (e) { /* 忽略 */ }
        try { if (parseSession && parseSession.release) parseSession.release() } catch (e) { /* 忽略 */ }
        poseLm = null
        poseLoading = null
        filesetPromise = null
        parseSession = null
        parseLoading = null
        parseFailed = false
        parseRuns = 0
        procCanvas = null
        procCtx = null
    }

    root.BodyLiquify = {
        SLIDERS, isSupported, detect, detectLegs, detectArms, makeWarp,
        invalidate, debugState, dispose, procSize, BASE: BASE,
    }
})(typeof self !== 'undefined' ? self : this)
