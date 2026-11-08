// 特殊模式：皮肤。
//
// 自动选区分两步：
//   1. 立即用肤色范围（YCbCr 的 Cb / Cr 椭圆）在 256px 缩略图上选一版，不依赖任何模型；
//   2. 后台精修：
//      - 复用液化 / 磨皮已经在用的 MediaPipe Face Landmarker，按人脸轮廓生成「面部皮肤」，
//        自动挖掉眼睛、眉毛、嘴唇，再用脸内肤色做一次自适应；
//      - 本地 SegFormer-B0 的人物概率把身体皮肤限制在人物身上，木头、米色墙面不会被选进来；
//      - 两张合起来就是「脸 + 脖子 / 手臂」的皮肤，比纯肤色判断干净很多。
// 模型或人脸识别不可用、或者两者都漏检时保留第 1 步的结果，功能不受影响。
//
// 蒙版内按「安全起点」给一套很轻的通透和 HSL：曝光只提一点点、对比和白色小加、
// 高光收、阴影 / 黑色保留，橙色降饱和 + 提亮，红色轻降；清晰度只给很低的局部对比，
// 避免把毛孔和皮肤纹理放大。眼睛 / 头发需要单独处理时，用「选区」笔刷擦掉即可。
(function (root) {
    'use strict'

    const R = root.GradeRegion

    // 数值都用界面滑块的百分比：orangeSat -10 = 橙色饱和度 -10%，high -15 = 高光 -15%。
    // 面部配方按「安全起点」的下半段给：曝光约 +0.1EV、对比 +8、压高光、提阴影，
    // 橙色降饱和 + 提亮是通透感的主力；清晰度（local）压到很低，避免毛孔和皮肤纹理
    // 被放大，纹理单独给一点点。脸部的立体感不靠全局对比，改用关键点生成的
    // dodge / burn（额头 / 鼻梁 / 颧骨提亮，下颌 / 太阳穴压暗）和眼睛提亮。
    const RECIPES = {
        face: {
            name: '面部皮肤', desc: '轻提曝光、压高光，橙色降饱和提亮，自动减淡加深塑形',
            clarity: 24, contrast: 8, saturation: 2, blacks: 90, whites: 94, curve: 20,
            temperature: 0, brightness: 8, local: 0.12, dehaze: 0.10, vib: 0.5,
            orangeSat: -7, orangeLight: 14, redSat: -4, redLight: 4,
            high: -16, shadow: 6, texture: 8, nr: 0.30,
            faceDodge: 0.07, faceBurn: 0.05, faceEye: 0.35,
        },
        body: {
            name: '身体皮肤', desc: '曝光少提，保留纹理和明暗，橙色轻降饱和',
            clarity: 26, contrast: 5, saturation: 2, blacks: 88, whites: 94, curve: 16,
            temperature: 0, brightness: 5, local: 0.16, dehaze: 0.08, vib: 0.6,
            orangeSat: -6, orangeLight: 10, redSat: -4, redLight: 3,
            high: -10, shadow: 5, texture: 8, nr: 0.24,
            faceDodge: 0.05, faceBurn: 0.03, faceEye: 0.25,
        },
    }

    const TYPES = [
        { key: 'auto', name: '自动', title: '自动：人脸 + 人物范围识别皮肤，脸部按面部配方、覆盖面积大时按身体配方；可用「选区」笔刷补选 / 去除' },
        { key: 'face', name: '面部', title: '面部皮肤：轻提曝光、压高光、橙色降饱和提亮，并按关键点自动减淡 / 加深塑形、提亮眼睛' },
        { key: 'body', name: '身体', title: '身体皮肤：曝光少提，保留纹理和明暗，橙色轻降饱和，面部立体光 / 眼睛力度更轻，适合手臂、肩膀、手背' },
    ]

    const faceCache = typeof WeakMap === 'function' ? new WeakMap() : null

    // 肤色打分：Cb / Cr 椭圆 × 饱和度 / 亮度门限。灰墙、白衣服、头发都不算。
    function colorScore(d, w, h) {
        const n = w * h
        const smooth = R.smoothstep
        const score = new Float32Array(n)
        for (let k = 0; k < n; k++) {
            const i = k * 4
            if (d[i + 3] < 16) continue
            const r = d[i] / 255
            const g = d[i + 1] / 255
            const b = d[i + 2] / 255
            const y = 0.2126 * r + 0.7152 * g + 0.0722 * b
            const cb = (b - y) * 0.564 + 0.5
            const cr = (r - y) * 0.713 + 0.5
            const mx = Math.max(r, g, b)
            const mn = Math.min(r, g, b)
            const sat = mx > 1e-4 ? (mx - mn) / mx : 0
            let m = smooth(0.30, 0.36, cb) * (1 - smooth(0.49, 0.55, cb))
            m *= smooth(0.52, 0.56, cr) * (1 - smooth(0.70, 0.75, cr))
            // 灰墙 / 白衣服饱和度太低，头发太暗；都不算皮肤
            m *= smooth(0.04, 0.10, sat) * smooth(0.12, 0.22, y)
            score[k] = m
        }
        return score
    }

    // 统计肤色区域的平均亮度 / 饱和度、橙色色相，给配方做轻微的方向修正。
    function measure(d, filled, w, h) {
        const n = w * h
        let cnt = 0
        let sumL = 0
        let sumSat = 0
        let sumHue = 0
        let hueCnt = 0
        for (let k = 0; k < n; k++) {
            if (!filled[k]) continue
            const i = k * 4
            const r = d[i] / 255
            const g = d[i + 1] / 255
            const b = d[i + 2] / 255
            const y = 0.2126 * r + 0.7152 * g + 0.0722 * b
            const mx = Math.max(r, g, b)
            const mn = Math.min(r, g, b)
            const chroma = mx - mn
            cnt++
            sumL += y
            sumSat += mx > 1e-4 ? chroma / mx : 0
            if (chroma > 1e-4) {
                let hh
                if (mx === r) hh = ((g - b) / chroma) % 6
                else if (mx === g) hh = (b - r) / chroma + 2
                else hh = (r - g) / chroma + 4
                hh /= 6
                if (hh < 0) hh += 1
                if (hh < 0.20 || hh > 0.95) {
                    sumHue += hh
                    hueCnt++
                }
            }
        }
        const coverage = n ? cnt / n : 0
        if (cnt < 12) {
            return {
                coverage: coverage,
                type: 'face',
                stats: { meanL: 0, meanSat: 0, orangeHue: 0.083, orangeFrac: 0, count: cnt },
            }
        }
        const meanL = sumL / cnt
        const meanSat = sumSat / cnt
        const orangeFrac = hueCnt / cnt
        const orangeHue = hueCnt ? sumHue / hueCnt : 0.083
        // 覆盖面积大（手臂 / 肩膀也进来了）时按身体皮肤给更稳的力度
        const type = coverage > 0.30 ? 'body' : 'face'
        return {
            coverage: coverage,
            type: type,
            stats: { meanL, meanSat, orangeHue, orangeFrac, count: cnt },
        }
    }

    function detect(src) {
        const out = { canvas: null, coverage: 0, type: 'face', stats: null }
        try {
            if (!src || !src.width || !src.height || !R) return out
            const th = R.readThumb(src, 256)
            const w = th.w
            const h = th.h
            const n = w * h
            const score = colorScore(th.data, w, h)
            let filled = new Uint8Array(n)
            for (let k = 0; k < n; k++) if (score[k] >= 0.30) filled[k] = 1
            filled = R.openMask(filled, w, h)
            filled = R.dropSmall(filled, w, h, Math.max(8, Math.round(n * 0.002)))
            const blur = R.blurMask(filled, w, h, Math.max(1, Math.round(w / 90)))
            const m = measure(th.data, filled, w, h)
            out.coverage = m.coverage
            out.type = m.type
            out.stats = m.stats
            out.canvas = R.canvasFromMask(blur, w, h)
        } catch (e) { /* 检测失败时当作没有皮肤，仍可用手动选区 */ }
        return out
    }

    // ===== 面部立体光 / 眼睛 =====
    // 用同一份人脸关键点生成一张辅助图（长边最多 512）：
    //   R = 减淡权重（额头 / 鼻梁 / 颧骨 / 下巴）
    //   G = 加深权重（下颌线 / 太阳穴 / 脸颊外缘）
    //   B = 眼睛权重（眼白轻提亮 + 虹膜 / 睫毛对比）
    // 只做很轻的局部明暗，不改色相；羽化后由 shader 和皮肤选区相乘，
    // 所以不会越过皮肤边缘。自动结果不理想时仍可用「选区」笔刷修蒙版。
    const FX_MAX = 512
    const EYE_L = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246]
    const EYE_R = [362, 382, 381, 380, 374, 373, 390, 249, 263, 466, 388, 387, 386, 385, 384, 398]

    function pointOf(pts, i, sx, sy) {
        const p = pts[i]
        return p ? { x: p.x * sx, y: p.y * sy } : null
    }

    function meanPoint(list) {
        let x = 0, y = 0, n = 0
        for (const p of list) {
            if (!p) continue
            x += p.x
            y += p.y
            n++
        }
        return n ? { x: x / n, y: y / n } : null
    }

    function distPoint(a, b) {
        return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0
    }

    function makeLayer(w, h) {
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        return { c: c, ctx: c.getContext('2d', { willReadFrequently: true }) }
    }

    // 在图层上画一个软椭圆。坐标 / 半径已经换算到辅助图分辨率。
    function softEllipse(layer, p, rx, ry, amount, angle) {
        if (!p || !(amount > 0)) return
        const ctx = layer.ctx
        ctx.save()
        ctx.translate(p.x, p.y)
        if (angle) ctx.rotate(angle)
        ctx.scale(Math.max(1, rx), Math.max(1, ry))
        const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
        g.addColorStop(0, 'rgba(255,255,255,' + amount + ')')
        g.addColorStop(0.5, 'rgba(255,255,255,' + (amount * 0.72) + ')')
        g.addColorStop(1, 'rgba(255,255,255,0)')
        ctx.fillStyle = g
        ctx.beginPath()
        ctx.arc(0, 0, 1, 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()
    }

    function layerAlpha(layer, w, h) {
        const d = layer.ctx.getImageData(0, 0, w, h).data
        const out = new Float32Array(w * h)
        for (let k = 0; k < out.length; k++) out[k] = d[k * 4 + 3] / 255
        return out
    }

    function buildFaceFx(faces, srcW, srcH) {
        try {
            if (!faces || !faces.length || !srcW || !srcH || !R) return null
            const sc = Math.min(1, FX_MAX / Math.max(srcW, srcH))
            const w = Math.max(1, Math.round(srcW * sc))
            const h = Math.max(1, Math.round(srcH * sc))
            const sx = w / srcW
            const sy = h / srcH
            const dodge = makeLayer(w, h)
            const burn = makeLayer(w, h)
            const eye = makeLayer(w, h)
            for (const f of faces) {
                const pts = f && f.points
                if (!pts || !pts.length) continue
                const P = (i) => pointOf(pts, i, sx, sy)
                const fw = Math.max(4, (f.faceW || 0) * sx)
                const fh = Math.max(4, (f.faceH || 0) * sy)
                const eyeL = meanPoint(EYE_L.map(P))
                const eyeR = meanPoint(EYE_R.map(P))
                if (!eyeL || !eyeR) continue
                const ang = Math.atan2(eyeR.y - eyeL.y, eyeR.x - eyeL.x)
                const top = P(10)
                const brow = P(8)
                const nasion = P(168)
                const noseTip = P(4)
                // 额头：发际线和眉线之间偏下，避免把高光画到头发上
                const forehead = top && brow
                    ? { x: top.x + (brow.x - top.x) * 0.55, y: top.y + (brow.y - top.y) * 0.55 }
                    : P(151)
                softEllipse(dodge, forehead, fw * 0.19, fh * 0.105, 0.55, ang)
                // 鼻梁
                if (nasion && noseTip) {
                    const nose = {
                        x: nasion.x + (noseTip.x - nasion.x) * 0.45,
                        y: nasion.y + (noseTip.y - nasion.y) * 0.45,
                    }
                    softEllipse(dodge, nose, Math.max(2, fw * 0.035), Math.max(3, distPoint(nasion, noseTip) * 0.55), 0.45, ang)
                }
                // 颧骨
                for (const i of [50, 280]) {
                    softEllipse(dodge, P(i), fw * 0.105, fh * 0.075, 0.45, ang)
                }
                // 下巴
                softEllipse(dodge, P(175) || P(152), fw * 0.075, fh * 0.045, 0.32, ang)
                // 下颌线：下巴两侧往耳根收
                for (const i of [172, 397]) {
                    softEllipse(burn, P(i), fw * 0.10, fh * 0.06, 0.35, ang)
                }
                // 太阳穴 / 发际线两侧
                for (const i of [127, 356]) {
                    softEllipse(burn, P(i), fw * 0.085, fh * 0.10, 0.25, ang)
                }
                // 脸颊外缘，让脸型稍微收一点
                for (const i of [234, 454]) {
                    softEllipse(burn, P(i), fw * 0.055, fh * 0.08, 0.18, ang)
                }
                // 眼睛：眼白提亮 + 虹膜 / 睫毛对比
                for (const ring of [EYE_L, EYE_R]) {
                    const list = ring.map(P).filter(Boolean)
                    if (list.length < 4) continue
                    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
                    for (const p of list) {
                        if (p.x < x0) x0 = p.x
                        if (p.x > x1) x1 = p.x
                        if (p.y < y0) y0 = p.y
                        if (p.y > y1) y1 = p.y
                    }
                    const c = { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }
                    const rx = Math.max(2, (x1 - x0) / 2 * 1.08)
                    const ry = Math.max(1.5, (y1 - y0) / 2 * 1.2)
                    softEllipse(eye, c, rx, ry, 1, ang)
                }
            }
            const r = Math.max(1, Math.round(Math.min(w, h) * 0.004))
            const D = R.blurMask(layerAlpha(dodge, w, h), w, h, r)
            const B = R.blurMask(layerAlpha(burn, w, h), w, h, r)
            const E = R.blurMask(layerAlpha(eye, w, h), w, h, r)
            const c = document.createElement('canvas')
            c.width = w
            c.height = h
            const ctx = c.getContext('2d')
            const img = ctx.createImageData(w, h)
            const d = img.data
            for (let k = 0, n = w * h; k < n; k++) {
                const p = k * 4
                d[p] = Math.round(Math.min(1, D[k]) * 255)
                d[p + 1] = Math.round(Math.min(1, B[k]) * 255)
                d[p + 2] = Math.round(Math.min(1, E[k]) * 255)
                d[p + 3] = 255
            }
            ctx.putImageData(img, 0, 0)
            return c
        } catch (e) { return null }
    }

    // 人脸关键点结果按原图缓存：切类型 / 反复进出皮肤模式不重复识别人脸。
    // 同时用内容指纹兜底，换图 / 应用到底稿后自动重新识别。
    function detectFaces(src, onStatus) {
        if (!root.FaceLiquify || !root.SkinMask || !root.FaceLiquify.isSupported()) {
            return Promise.resolve(null)
        }
        const key = R && R.contentKey ? R.contentKey(src) : 0
        if (faceCache) {
            const hit = faceCache.get(src)
            if (hit && hit.key === key) return hit.task
        }
        let task
        try {
            task = Promise.resolve(root.FaceLiquify.detectAll(src, (msg) => {
                if (typeof onStatus === 'function') onStatus(msg)
            })).catch(() => null)
        } catch (e) {
            task = Promise.resolve(null)
        }
        if (faceCache) faceCache.set(src, { key: key, task: task })
        return task
    }

    // 模型精修：人脸蒙版（眼睛 / 嘴唇已挖掉）+「人物身上的肤色」（脖子 / 手臂 / 手背）。
    function refine(src, base, onStatus) {
        const S = root.GradeSeg
        if (!R || !src) return Promise.resolve(null)
        const segTask = (S && S.isSupported())
            ? S.analyze(src, onStatus, '皮肤').catch(() => null)
            : Promise.resolve(null)
        const faceTask = detectFaces(src, onStatus)
        return Promise.all([segTask, faceTask]).then(([seg, faces]) => {
            if (!seg && !(faces && faces.length)) return null
            const th = R.readThumb(src, 256)
            const w = th.w
            const h = th.h
            const n = w * h
            const color = colorScore(th.data, w, h)
            const person = seg ? R.resizeFloat(seg.person, seg.w, seg.h, w, h) : null

            let face = null
            if (faces && faces.length && root.SkinMask) {
                try {
                    const m = root.SkinMask.build({
                        source: src,
                        faces: faces,
                        width: src.width,
                        height: src.height,
                        maxEdge: 256,
                    })
                    if (m && m.data && m.width > 0 && m.height > 0) {
                        const f = new Float32Array(m.data.length)
                        for (let i = 0; i < m.data.length; i++) f[i] = m.data[i] / 255
                        face = R.resizeFloat(f, m.width, m.height, w, h)
                    }
                } catch (e) { face = null }
            }

            const combined = new Float32Array(n)
            for (let k = 0; k < n; k++) {
                let body = color[k]
                if (person) {
                    // 只保留人物身上的肤色：门限做软过渡，衣服 / 背景自然被压掉
                    let g = (person[k] - 0.15) / 0.35
                    g = g <= 0 ? 0 : (g >= 1 ? 1 : g)
                    body *= g
                } else if (face) {
                    // 已经有人脸精确蒙版时，不再相信整张图的肤色（否则米色墙会混进来）
                    body = 0
                }
                const fv = face ? face[k] : 0
                combined[k] = body > fv ? body : fv
            }

            let filled = new Uint8Array(n)
            for (let k = 0; k < n; k++) if (combined[k] >= 0.25) filled[k] = 1
            filled = R.openMask(filled, w, h)
            filled = R.dropSmall(filled, w, h, Math.max(8, Math.round(n * 0.002)))
            // 模型和关键点都没给出实质结果时保留颜色法蒙版，避免选区闪一下就消失
            const m0 = measure(th.data, filled, w, h)
            if (m0.coverage < 0.0015) return null
            const m = m0
            const soft = new Float32Array(n)
            for (let k = 0; k < n; k++) soft[k] = filled[k] ? combined[k] : 0
            const blur = R.blurMask(soft, w, h, Math.max(1, Math.round(w / 90)))
            return {
                canvas: R.canvasFromMask(blur, w, h),
                // 面部立体光 / 眼睛辅助图：没有脸时是 null，不影响纯肤色 / 身体选区
                faceFx: buildFaceFx(faces, src.width, src.height),
                coverage: m.coverage,
                type: m.type,
                stats: m.stats,
            }
        }).catch(() => null)
    }

    function recipe(key, info) {
        const base = RECIPES[key] || RECIPES.face
        const out = Object.assign({}, base)
        // 橙色色相微调：偏黄（> 0.095）往红收一点，偏红（< 0.075）往黄推一点。
        // 幅度控制在约 1.5°，只修正肤色倾向，不会把皮肤推成蜡黄，也不会明显改嘴唇 / 腮红。
        const hue = info && info.stats ? info.stats.orangeHue : 0.083
        if (hue > 0.095) out.orangeHue = -0.004
        else if (hue > 0.001 && hue < 0.075) out.orangeHue = 0.004
        else out.orangeHue = 0
        return out
    }

    root.GradeSkin = {
        label: '皮肤范围',
        minCoverage: 0.004,
        defaultType: 'face',
        types: TYPES,
        recipes: RECIPES,
        detect: detect,
        refine: refine,
        recipe: recipe,
    }
})(typeof self !== 'undefined' ? self : this)
