// 人脸识别液化（Face-Aware Liquify）
//
// 用 MediaPipe Face Landmarker 在图片上找一张正脸，取 478 个关键点算出
// 眼睛 / 鼻子 / 嘴 / 脸型的位置与尺寸，再把这些区域换成 6 个滑块：
// 眼睛大小、眼睛高度、眼距、鼻子宽窄、嘴宽、脸型。
//
// 变形仍然写成逆映射位移场上的增量：S(p) += Δ(p)。
//   - Δ 只作用在关键部位附近的椭圆内（权重在边界处值与斜率都为 0，不会出现硬边）
//   - 每个滑块的 Δ 与滑块值成正比，所以「拖动前进 / 后退」严格可逆，不会越拖越糊
//   - 冻结蒙版（1 - mask/255）照常生效，可以和手绘笔迹、撤销栈混用
//
// 资源：res/mediapipe 内置 4 个文件，通过 main.js 注册的 picsee-asset:// 只读协议加载
// （页面是 file://，fetch / 动态 script 都读不到本地文件）。
// 只打包 SIMD 版 wasm，无 SIMD 的环境（老 ARM）直接隐藏人脸入口。
(function (root) {
    'use strict'

    // 测试页可用 window.PICSEE_MEDIAPIPE_BASE 指向本地 HTTP 目录；应用内保持只读协议
    const BASE = (root.PICSEE_MEDIAPIPE_BASE || 'picsee-asset://mediapipe')
    const MODEL_PATH = BASE + '/face_landmarker.task'
    const DETECT_MAX = 512      // 检测输入长边；再大对关键点精度没有帮助，只会更慢
    const NUM_FACES = 4         // 多人照片：一次多检出几张，再按框选区域挑一张
    const REGION_MIN = 64       // 框选区域短边小于这个值就不检测（太小了，容易误识别）
    const REGION_MIN_RATIO = 0.6 // 人脸包围盒落在框选区域内的比例下限

    // 滑块定义：值域统一 -100 ~ 100，0 为不动
    const SLIDERS = [
        { id: 'eyeSize', name: '眼睛大小', hint: '放大 / 缩小双眼' },
        { id: 'eyeHeight', name: '眼睛高度', hint: '拉高 / 压低眼睛（睁眼、眯眼）' },
        { id: 'eyeSpacing', name: '眼距', hint: '拉开 / 收拢双眼' },
        { id: 'noseWidth', name: '鼻子宽窄', hint: '放宽 / 收窄鼻翼' },
        { id: 'mouthWidth', name: '嘴宽', hint: '加宽 / 收窄嘴唇' },
        { id: 'faceShape', name: '脸型', hint: '瘦脸 / 加宽脸型' },
    ]

    let simdOk = null
    let landmarker = null
    let loading = null

    // ===== 环境检测 =====
    // 一段最小的 v128 模块：能被 validate 通过就说明有 WebAssembly SIMD。
    // 内置的 wasm 只有 SIMD 版，无 SIMD 的机器不解码这个入口。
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

    async function createLandmarker(Vision, fileset, delegate) {
        return Vision.FaceLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: MODEL_PATH, delegate: delegate },
            runningMode: 'IMAGE',
            numFaces: NUM_FACES,
            outputFaceBlendshapes: false,
            outputFacialTransformationMatrixes: false,
            minFaceDetectionConfidence: 0.5,
            minFacePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
        })
    }

    // 首次使用时才加载（14.5 MB wasm + 3.8 MB 模型，不拖慢启动）
    function ensureLandmarker(onStatus) {
        if (landmarker) return Promise.resolve(landmarker)
        if (loading) return loading
        loading = (async () => {
            if (!isSupported()) throw new Error('当前设备的 CPU 不支持 WebAssembly SIMD')
            if (onStatus) onStatus('正在加载人脸模型…')
            await loadScript(BASE + '/vision_bundle.js')
            const Vision = root.Vision
            if (!Vision || !Vision.FaceLandmarker) throw new Error('人脸模型脚本加载失败')
            const fileset = await Vision.FilesetResolver.forVisionTasks(BASE)
            let lm = null
            try {
                lm = await createLandmarker(Vision, fileset, 'GPU')
            } catch (e) {
                // 老显卡 / 驱动拿不到 WebGL2 计算上下文时退回 CPU，慢一些但能出结果
                lm = await createLandmarker(Vision, fileset, 'CPU')
            }
            landmarker = lm
            return lm
        })().catch((e) => {
            loading = null
            throw e
        })
        return loading
    }

    // ===== 关键点 -> 面部度量 =====
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
    const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
    function avg(list) {
        let x = 0, y = 0
        for (let i = 0; i < list.length; i++) { x += list[i].x; y += list[i].y }
        return { x: x / list.length, y: y / list.length }
    }

    // MediaPipe 478 点里用到的关键索引（左 / 右按被摄者，图像上左右可能相反）
    const EYE_L = [33, 133, 159, 145, 160, 144]     // 外眼角 / 内眼角 / 上下眼睑
    const EYE_R = [362, 263, 386, 374, 387, 373]
    const IRIS_L = [468, 469, 470, 471]             // 虹膜（有 refine_landmarks 时存在）
    const IRIS_R = [473, 474, 475, 476]
    const NOSE_W = [129, 358]                       // 鼻翼
    const NOSE_C = [1, 4, 2]                        // 鼻尖 / 鼻底
    const MOUTH_W = [61, 291]                       // 嘴角
    const MOUTH_C = [13, 14, 0, 17]                 // 上下唇中点
    const FACE_W = [234, 454]                       // 左右颧骨
    const FACE_V = [10, 152]                        // 额头 / 下巴
    const FACE_BOX = [10, 152, 234, 454, 127, 356, 21, 251, 109, 338]

    function pick(pts, idx) { return idx.map((i) => pts[i] || pts[0]) }

    function buildFace(pts) {
        if (!pts || pts.length < 468) return null
        const eyeLa = avg(pick(pts, EYE_L))
        const eyeRa = avg(pick(pts, EYE_R))
        // 按图像坐标排序，保证脸轴线从左眼指向右眼
        const swapped = eyeLa.x > eyeRa.x
        const eyeL = swapped ? eyeRa : eyeLa
        const eyeR = swapped ? eyeLa : eyeRa
        const eyeW = Math.max(
            dist(pts[EYE_L[0]], pts[EYE_L[1]]),
            dist(pts[EYE_R[0]], pts[EYE_R[1]]),
            dist(pts[EYE_L[0]], pts[EYE_L[5]]),
        )
        const faceW = dist(pts[FACE_W[0]], pts[FACE_W[1]])
        const faceH = dist(pts[FACE_V[0]], pts[FACE_V[1]])
        if (!(eyeW > 2) || !(faceW > 4) || !(faceH > 4)) return null

        const ang = Math.atan2(eyeR.y - eyeL.y, eyeR.x - eyeL.x)
        const cos = Math.cos(ang), sin = Math.sin(ang)

        const lip = avg(pick(pts, MOUTH_C))
        const mouthC = avg([mid(pts[61], pts[291]), lip])
        const noseC = avg(pick(pts, NOSE_C))
        const noseW = Math.max(dist(pts[NOSE_W[0]], pts[NOSE_W[1]]), faceW * 0.12)
        const mouthW = Math.max(dist(pts[MOUTH_W[0]], pts[MOUTH_W[1]]), faceW * 0.15)

        // 脸部包围盒（关键点原始坐标，用于裁剪变形区域）
        const box = pick(pts, FACE_BOX)
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
        for (const p of box) {
            if (p.x < x0) x0 = p.x
            if (p.x > x1) x1 = p.x
            if (p.y < y0) y0 = p.y
            if (p.y > y1) y1 = p.y
        }
        const center = { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }

        const face = {
            cos: cos, sin: sin,
            center: center,
            eyes: [eyeL, eyeR],
            eyeW: eyeW,
            faceW: faceW,
            faceH: faceH,
            noseC: noseC,
            noseW: noseW,
            mouthC: mouthC,
            mouthW: mouthW,
            box: { x0: x0, y0: y0, x1: x1, y1: y1 },
            points: pts,
        }
        return face
    }

    // ===== 权重 =====
    // 椭圆内：核心区（r ≤ 0.5）满强度，向外用 smoothstep 衰减到 0，
    // 边界处值与斜率都为 0，所以位移场不会有可见折痕。
    const SKIRT = 0.5
    function falloff(ru, rv) {
        const r2 = ru * ru + rv * rv
        if (r2 >= 1) return 0
        if (r2 <= SKIRT * SKIRT) return 1
        const t = (Math.sqrt(r2) - SKIRT) / (1 - SKIRT)
        return 1 - t * t * (3 - 2 * t)
    }

    function smooth(x) {
        if (x <= 0) return 0
        if (x >= 1) return 1
        return x * x * (3 - 2 * x)
    }
    // |t| 在 [0, lo] 内为 1，[hi, ∞) 为 0，中间平滑过渡
    function band(t, lo, hi) {
        const a = Math.abs(t)
        if (a <= lo) return 1
        if (a >= hi) return 0
        return 1 - smooth((a - lo) / (hi - lo))
    }

    function unionRect(list) {
        if (!list.length) return null
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
        for (const r of list) {
            if (r.x0 < x0) x0 = r.x0
            if (r.y0 < y0) y0 = r.y0
            if (r.x1 > x1) x1 = r.x1
            if (r.y1 > y1) y1 = r.y1
        }
        return { x0: x0, y0: y0, x1: x1, y1: y1 }
    }

    // ===== 滑块 -> 位移增量 =====
    // amount 为该滑块本次的变化量（-1 ~ 1）。所有公式对 amount 线性，
    // 所以拖动时把增量累加就等于「从原值直接算」，来回拖动不会积累误差。
    const _op = [0, 0]

    // 旋转椭圆的包围盒（用精确外接矩形，比按半径画圆小一圈，滑块重算更快）
    function ellipseBounds(cx, cy, su, sv, cos, sin) {
        const hx = Math.sqrt(su * su * cos * cos + sv * sv * sin * sin)
        const hy = Math.sqrt(su * su * sin * sin + sv * sv * cos * cos)
        return { x0: cx - hx, y0: cy - hy, x1: cx + hx, y1: cy + hy }
    }

    // 旋转矩形的包围盒（瘦脸用）
    function bandBounds(cx, cy, uEnd, vEnd, cos, sin) {
        const hx = Math.abs(uEnd * cos) + Math.abs(vEnd * sin)
        const hy = Math.abs(uEnd * sin) + Math.abs(vEnd * cos)
        return { x0: cx - hx, y0: cy - hy, x1: cx + hx, y1: cy + hy }
    }

    function makeWarp(face, id, amount) {
        const cos = face.cos, sin = face.sin
        const ops = []
        const rects = []

        function addEllipse(cx, cy, su, sv, fn) {
            ops.push({ cx: cx, cy: cy, su: su, sv: sv, fn: fn })
            rects.push(ellipseBounds(cx, cy, su, sv, cos, sin))
        }

        if (id === 'eyeSize' || id === 'eyeHeight' || id === 'eyeSpacing') {
            const ew = Math.max(6, face.eyeW)
            // 眼睛区域只覆盖眼睛本身（上下眼睑以内），不碰眉毛和鼻梁：
            // 区域越紧，放大时眼睑皮肤被拉扯的痕迹越少
            const su = id === 'eyeSpacing' ? ew * 0.82 : ew * 0.62
            const sv = id === 'eyeSpacing' ? ew * 0.72 : ew * 0.52
            for (let e = 0; e < face.eyes.length; e++) {
                const c = face.eyes[e]
                const dir = e === 0 ? -1 : 1
                addEllipse(c.x, c.y, su, sv, (u, v, w) => {
                    if (id === 'eyeSize') {
                        // 正向（放大）：S 向中心收 -> 采样范围变大 -> 内容变大
                        _op[0] = -0.22 * amount * u * w
                        _op[1] = -0.22 * amount * v * w
                    } else if (id === 'eyeHeight') {
                        _op[0] = 0
                        _op[1] = -0.26 * amount * v * w
                    } else {
                        // 眼距：正向 = 两眼分开。S 向脸中线收，内容就朝两侧移动
                        _op[0] = -dir * 0.05 * face.faceW * amount * w
                        _op[1] = 0
                    }
                    return _op
                })
            }
        } else if (id === 'noseWidth') {
            addEllipse(face.noseC.x, face.noseC.y, face.noseW * 0.85, face.noseW * 1.0, (u, v, w) => {
                // 正向 = 变宽（与「嘴宽」方向一致）：S 向中心收 -> 内容向两侧展开
                _op[0] = -0.32 * amount * u * w
                _op[1] = 0
                return _op
            })
        } else if (id === 'mouthWidth') {
            addEllipse(face.mouthC.x, face.mouthC.y, face.mouthW * 0.8, face.mouthW * 0.5, (u, v, w) => {
                // 正向 = 变宽：S 向中心收 -> 内容拉宽
                _op[0] = -0.34 * amount * u * w
                _op[1] = 0
                return _op
            })
        } else if (id === 'faceShape') {
            // 瘦脸：以脸的竖直中线为轴的横向缩放。
            // 横向在脸宽以内满强度、到 1.02 倍脸宽衰减到 0（脸外背景不动）；
            // 纵向覆盖额头到下巴，超越一点脸高后衰减，避免把头发一起压扁。
            const cx = face.center.x
            const cy = face.box.y0 + 0.55 * face.faceH
            const uFull = face.faceW * 0.55, uEnd = face.faceW * 1.02
            const vFull = face.faceH * 0.45, vEnd = face.faceH * 0.62
            ops.push({
                kind: 'band', cx: cx, cy: cy,
                fn: (px, py) => {
                    const dx = px - cx, dy = py - cy
                    const u = dx * cos + dy * sin
                    const v = -dx * sin + dy * cos
                    const w = band(u, uFull, uEnd) * band(v, vFull, vEnd)
                    _op[0] = w > 0 ? 0.22 * amount * u * w : 0
                    _op[1] = 0
                    return _op
                },
            })
            rects.push(bandBounds(cx, cy, uEnd, vEnd, cos, sin))
        } else {
            return null
        }

        return {
            rect: unionRect(rects),
            apply: function (px, py, out) {
                let du = 0, dv = 0
                for (let k = 0; k < ops.length; k++) {
                    const op = ops[k]
                    if (op.kind === 'band') {
                        const r = op.fn(px, py)
                        du += r[0]
                        dv += r[1]
                        continue
                    }
                    const lx = px - op.cx, ly = py - op.cy
                    const u = lx * cos + ly * sin
                    const v = -lx * sin + ly * cos
                    const w = falloff(u / op.su, v / op.sv)
                    if (w <= 0) continue
                    const d = op.fn(u, v, w)
                    du += d[0]
                    dv += d[1]
                }
                out[0] = du * cos - dv * sin
                out[1] = du * sin + dv * cos
            },
        }
    }

    // ===== 检测 =====
    // 检测输入：有框选区域时先裁剪（外扩 10% 留额头 / 下巴余量），再缩到长边 ≤ 512。
    // 区域比整图小时等于提高了采样率，小脸也能识别，而且不会去识别框外的人。
    function buildInput(src, region) {
        const W = src.width, H = src.height
        let x0 = 0, y0 = 0, x1 = W, y1 = H
        if (region) {
            const rw = Math.max(1, region.x1 - region.x0)
            const rh = Math.max(1, region.y1 - region.y0)
            if (Math.min(rw, rh) < REGION_MIN) throw new Error('框选区域太小，请重新框选')
            const pad = Math.max(8, Math.max(rw, rh) * 0.1)
            x0 = Math.max(0, region.x0 - pad)
            y0 = Math.max(0, region.y0 - pad)
            x1 = Math.min(W, region.x1 + pad)
            y1 = Math.min(H, region.y1 + pad)
        }
        const sw = Math.max(1, x1 - x0), sh = Math.max(1, y1 - y0)
        const scale = Math.min(1, DETECT_MAX / Math.max(sw, sh))
        const cw = Math.max(1, Math.round(sw * scale))
        const ch = Math.max(1, Math.round(sh * scale))
        const c = document.createElement('canvas')
        c.width = cw
        c.height = ch
        const ctx = c.getContext('2d')
        ctx.drawImage(src, x0, y0, sw, sh, 0, 0, cw, ch)
        return { canvas: c, x0: x0, y0: y0, sw: sw, sh: sh }
    }

    function boxArea(b) {
        return Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0)
    }

    // 人脸包围盒有多大比例落在框选区域内
    function intersectRatio(box, r) {
        const w = Math.min(box.x1, r.x1) - Math.max(box.x0, r.x0)
        const h = Math.min(box.y1, r.y1) - Math.max(box.y0, r.y0)
        if (w <= 0 || h <= 0) return 0
        const a = boxArea(box)
        return a > 0 ? (w * h) / a : 0
    }

    // 返回全部脸对象（按面积从大到小）；没有脸返回空数组。
    // 磨皮等功能需要多张脸，液化则只取其中一张，所以拆出这个公共入口。
    async function detectFaces(src, opts, onStatus) {
        if (typeof opts === 'function') { onStatus = opts; opts = null }
        const region = (opts && opts.region) || null
        if (!src || !src.width) throw new Error('图片尚未准备好')
        await ensureLandmarker(onStatus)
        if (onStatus) onStatus('正在识别面部…')
        const input = buildInput(src, region)
        const res = landmarker.detect(input.canvas)
        input.canvas.width = 0
        input.canvas.height = 0
        const lms = (res && res.faceLandmarks) || []
        const faces = []
        for (let i = 0; i < lms.length; i++) {
            // 检测坐标 -> 原图坐标（裁剪偏移 + 裁剪尺寸）
            const pts = lms[i].map((p) => ({
                x: input.x0 + p.x * input.sw,
                y: input.y0 + p.y * input.sh,
                z: p.z,
            }))
            const f = buildFace(pts)
            if (f) faces.push(f)
        }
        // 多人时按面积从大到小，调用方取第一张就是主脸
        faces.sort((a, b) => boxArea(b.box) - boxArea(a.box))
        return faces
    }

    // 返回脸对象；没有脸返回 null。onStatus 用于把加载进度显示到操作条上。
    // opts.region = { x0, y0, x1, y1 }（图像像素）时只在框选区域内识别并挑最匹配的一张。
    async function detect(src, opts, onStatus) {
        if (typeof opts === 'function') { onStatus = opts; opts = null }
        const region = (opts && opts.region) || null
        const faces = await detectFaces(src, opts, onStatus)
        if (!faces.length) return null
        if (!region) return faces[0]
        // 有框选：取与区域交集占比最高的一张；不足 60% 视为这张脸不在框内
        let best = null, bestScore = 0
        for (const f of faces) {
            const s = intersectRatio(f.box, region)
            if (s > bestScore) { bestScore = s; best = f }
        }
        return bestScore >= REGION_MIN_RATIO ? best : null
    }

    // 全部人脸（磨皮 / 批量美化用）：不裁剪、不挑一张，直接返回所有检出结果。
    // opts.region = { x0, y0, x1, y1 }（图像像素）时只识别框选区域（自动外扩 10%），
    // 用于整图识别不到人脸时，按用户框出的范围重试。
    async function detectAll(src, onStatus, opts) {
        return detectFaces(src, opts || null, onStatus)
    }

    function dispose() {
        try { if (landmarker && landmarker.close) landmarker.close() } catch (e) { /* 忽略 */ }
        landmarker = null
        loading = null
    }

    root.FaceLiquify = {
        SLIDERS, isSupported, detect, detectAll, makeWarp, buildFace, dispose,
        BASE: BASE,
    }
})(typeof self !== 'undefined' ? self : this)
