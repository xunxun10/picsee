// 特殊模式：水面 / 倒影。
//
// 自动选区分两步：
//   1. 立即用颜色线索出一版（蓝 / 青色调 + 较低位置 + 明亮低饱和的反光，
//      从画面下半部分做连通填充，开运算去草叶 / 栏杆细条，盒式模糊羽化）；
//   2. 本地 SegFormer-B0 语义分割在后台跑一次，用 water / sea / river / lake /
//      swimming pool / waterfall 的概率替换颜色版，岸边、桥、倒影主体都能分干净。
// 模型不可用或完全漏检时保留颜色版，功能不受影响。
//
// 三种水质配方：
//   clear   清水：去灰 + 对比 + 净化蓝青，高光收一点，保留波光
//   murky   浑水：去朦胧多一些，降绿 / 黄饱和，蓝青轻提，避免脏绿
//   reflect 倒影：力度更轻，少压高光，保留反光和主体倒影
(function (root) {
    'use strict'

    const R = root.GradeRegion

    const RECIPES = {
        clear: {
            name: '清水', desc: '去灰 + 对比 + 净化蓝青，高光收一点，保留波光',
            clarity: 42, contrast: 14, saturation: 4, blacks: 92, whites: 94, curve: 30,
            temperature: 0, brightness: 0, local: 1.15, dehaze: 1.2, vib: 0.9,
            blueSat: 15, blueLight: -10, cyanSat: 10, cyanLight: -8,
            greenSat: -6, yellowSat: -4,
            high: -20, shadow: 8, texture: 6, nr: 0.18,
            exposure: 0, highComp: 0.25, grad: -6,
        },
        murky: {
            name: '浑水', desc: '去朦胧为主，降绿 / 黄饱和，蓝青轻提，避免脏绿',
            clarity: 40, contrast: 12, saturation: 2, blacks: 90, whites: 92, curve: 28,
            temperature: 0, brightness: 0, local: 1.1, dehaze: 1.6, vib: 0.65,
            blueSat: 10, blueLight: -6, cyanSat: 8, cyanLight: -4,
            greenSat: -12, yellowSat: -8,
            high: -16, shadow: 8, texture: 6, nr: 0.22,
            exposure: -1, highComp: 0.3, grad: -6,
        },
        reflect: {
            name: '倒影', desc: '轻去灰，少压高光，保留反光和主体倒影',
            clarity: 34, contrast: 10, saturation: 3, blacks: 94, whites: 96, curve: 24,
            temperature: 0, brightness: 0, local: 0.95, dehaze: 0.8, vib: 0.9,
            blueSat: 8, blueLight: -5, cyanSat: 6, cyanLight: -4,
            greenSat: -5, yellowSat: -3,
            high: -10, shadow: 6, texture: 6, nr: 0.14,
            exposure: 0, highComp: 0.12, grad: -3,
        },
    }

    const TYPES = [
        { key: 'auto', name: '自动', title: '自动：按水面的颜色 / 反光判断清水、浑水或倒影；可用「选区」笔刷补选 / 去除' },
        { key: 'clear', name: '清水', title: '清水：去灰 + 对比，蓝青降一点明度，绿色黄色少动，保留波光' },
        { key: 'murky', name: '浑水', title: '浑水：去朦胧为主，绿色 / 黄色降饱和，蓝青轻提，避免脏绿脏黄' },
        { key: 'reflect', name: '倒影', title: '倒影：力度更轻，少压高光，保留反光和主体倒影的质感' },
    ]

    // 统计蒙版内的平均亮度 / 饱和度、蓝青绿黄占比、高光占比、蓝色色相。
    function measure(d, filled, w, h) {
        const n = w * h
        let cnt = 0
        let sumL = 0
        let sumSat = 0
        let blueCnt = 0
        let cyanCnt = 0
        let greenCnt = 0
        let yellowCnt = 0
        let hiCnt = 0
        let sumBlueHue = 0
        let blueHueCnt = 0
        for (let k = 0; k < n; k++) {
            if (!filled[k]) continue
            const i = k * 4
            const r = d[i] / 255
            const g = d[i + 1] / 255
            const b = d[i + 2] / 255
            const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
            const mx = Math.max(r, g, b)
            const mn = Math.min(r, g, b)
            const chroma = mx - mn
            const sat = mx > 1e-4 ? chroma / mx : 0
            cnt++
            sumL += lum
            sumSat += sat
            if (lum > 0.72) hiCnt++
            let hh = 0
            if (chroma > 1e-4) {
                if (mx === r) hh = ((g - b) / chroma) % 6
                else if (mx === g) hh = (b - r) / chroma + 2
                else hh = (r - g) / chroma + 4
                hh /= 6
                if (hh < 0) hh += 1
            }
            const isGreen = hh > 0.22 && hh < 0.45
            const isYellow = hh >= 0.12 && hh <= 0.22
            if (b > r + 0.04 && b >= g - 0.01) blueCnt++
            if (g > r + 0.03 && b > r + 0.03) cyanCnt++
            if (isGreen && sat > 0.10) greenCnt++
            if (isYellow && sat > 0.10) yellowCnt++
            if (b > r + 0.02 && (hh > 0.45 && hh < 0.75)) {
                sumBlueHue += hh
                blueHueCnt++
            }
        }
        const coverage = n ? cnt / n : 0
        if (cnt < 16) {
            return {
                coverage: coverage,
                type: 'clear',
                stats: { meanL: 0, meanSat: 0, blueFrac: 0, cyanFrac: 0, greenFrac: 0, yellowFrac: 0, hiFrac: 0, blueHue: 0.60, count: cnt },
            }
        }
        const meanL = sumL / cnt
        const meanSat = sumSat / cnt
        const blueFrac = blueCnt / cnt
        const cyanFrac = cyanCnt / cnt
        const greenFrac = greenCnt / cnt
        const yellowFrac = yellowCnt / cnt
        const hiFrac = hiCnt / cnt
        const blueHue = blueHueCnt ? sumBlueHue / blueHueCnt : 0.60
        let type = 'clear'
        if (greenFrac > 0.18 || (yellowFrac > 0.10 && meanSat > 0.15)) type = 'murky'
        else if (hiFrac > 0.10) type = 'reflect'
        return {
            coverage: coverage,
            type: type,
            stats: { meanL, meanSat, blueFrac, cyanFrac, greenFrac, yellowFrac, hiFrac, blueHue, count: cnt },
        }
    }

    function detect(src) {
        const out = { canvas: null, coverage: 0, type: 'clear', stats: null }
        try {
            if (!src || !src.width || !src.height || !R) return out
            const th = R.readThumb(src, 256)
            const w = th.w
            const h = th.h
            const d = th.data
            const n = w * h
            const smooth = R.smoothstep
            const score = new Float32Array(n)
            for (let y = 0; y < h; y++) {
                const ny = y / Math.max(1, h - 1)
                // 水面通常在中下部；顶部天空即使发蓝也不参与
                const bottom = smooth(0.18, 0.55, ny)
                for (let x = 0; x < w; x++) {
                    const i = (y * w + x) * 4
                    if (d[i + 3] < 16) continue
                    const r = d[i] / 255
                    const g = d[i + 1] / 255
                    const b = d[i + 2] / 255
                    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
                    const mx = Math.max(r, g, b)
                    const mn = Math.min(r, g, b)
                    const sat = mx > 1e-4 ? (mx - mn) / mx : 0
                    const blue = smooth(0.015, 0.10, b - Math.max(r, g * 0.98))
                    const cyan = smooth(0.015, 0.09, Math.min(b, g) - r)
                    // 灰白反光 / 天空倒影：亮而低饱和，权重低一点，避免把白墙也选进来
                    const bright = smooth(0.38, 0.68, lum) * (1 - smooth(0.12, 0.36, sat))
                    // 水面底色：深色 / 灰绿色的水没有明显蓝青，也给一个较高的基础分，
                    // 否则只能选到亮的反光，暗部水面会整片漏掉。
                    const base = Math.max(0.55 + 0.45 * Math.max(blue, cyan * 0.95), bright * 0.75)
                    // 绿色植被：饱和的绿 / 黄绿是岸边草丛、树冠，扣掉大部分权重
                    const veg = smooth(0.10, 0.24, sat) * smooth(0.010, 0.06, g - Math.max(r, b))
                    // 暖色地面 / 黄草：红色明显高时也扣掉
                    const warm = smooth(0.015, 0.10, r - Math.max(g, b)) * smooth(0.12, 0.30, sat)
                    // 纹理：岸边建筑 / 桥 / 树冠的高频边缘比水面多，扣掉一部分权重
                    const il = y * w + Math.max(0, x - 1)
                    const ir = y * w + Math.min(w - 1, x + 1)
                    const iu = Math.max(0, y - 1) * w + x
                    const id = Math.min(h - 1, y + 1) * w + x
                    const lumAt = (kk) => {
                        const ii = kk * 4
                        return 0.2126 * d[ii] / 255 + 0.7152 * d[ii + 1] / 255 + 0.0722 * d[ii + 2] / 255
                    }
                    const tex = (Math.abs(lum - lumAt(il)) + Math.abs(lum - lumAt(ir)) +
                        Math.abs(lum - lumAt(iu)) + Math.abs(lum - lumAt(id))) * 0.25
                    const flat = 1 - 0.65 * smooth(0.025, 0.11, tex)
                    const sc = bottom * base * (1 - 0.95 * veg) * (1 - 0.90 * warm) * flat
                    // 越靠近水面顶部（远处岸边）门限越高：先放掉桥 / 建筑 / 树冠，
                    // 真正的近处水面分数高，仍然能连成一片。
                    const rowThr = 0.22 + 0.16 * (1 - smooth(0.50, 0.68, ny))
                    score[y * w + x] = sc >= rowThr ? sc : 0
                }
            }
            // 从下半部分（水面最可能出现的位置）的分数做种子，只保留连通区域
            const seeds = []
            for (let y = Math.round(h * 0.56); y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const k = y * w + x
                    if (score[k] >= 0.32) seeds.push(k)
                }
            }
            let filled = R.connectedFill(score, w, h, 0.20, seeds)
            // 水面再往上也不该超过画面 45% 的位置（避免把岸边的桥 / 建筑 / 天空连进来）
            const top = Math.round(h * 0.50)
            for (let y = 0; y < top; y++) {
                for (let x = 0; x < w; x++) filled[y * w + x] = 0
            }
            filled = R.openMask(filled, w, h)
            filled = R.dropSmall(filled, w, h, Math.max(12, Math.round(n * 0.004)))
            const blur = R.blurMask(filled, w, h, Math.max(1, Math.round(w / 100)))
            // 顶部（远处地平线）再叠一段竖直渐变，避免裁切线变成一条硬边
            const ramp = Math.max(2, Math.round(h * 0.035))
            for (let y = 0; y < Math.min(h, top + ramp); y++) {
                const f = smooth(top, top + ramp, y)
                for (let x = 0; x < w; x++) blur[y * w + x] *= f
            }
            const m = measure(d, filled, w, h)
            out.coverage = m.coverage
            out.type = m.type
            out.stats = m.stats
            out.canvas = R.canvasFromMask(blur, w, h)
        } catch (e) { /* 检测失败时当作没有水面，仍可用手动选区 */ }
        return out
    }

    // 模型精修：取水面相关类概率，去掉小的孤立块（蓝色衣服、反光点），
    // 保留整块湖 / 河 / 泳池。
    //
    // 重要：模型偶尔会完全漏掉水面（远距离的小河、深色 / 浑浊的水、特殊视角）。
    // 这时不能拿空蒙版把颜色法的结果盖掉，否则用户会看到「选区闪一下就消失」。
    // 所以模型没给出实质区域时返回 null，保留颜色法；模型有结果时再并上
    // 「模型弱支持 + 颜色法也认为是水」的像素，边缘 / 反光不会缺一块。
    function refine(src, base, onStatus) {
        const S = root.GradeSeg
        if (!S || !R || !S.isSupported()) return Promise.resolve(null)
        return S.analyze(src, onStatus, '水面').then((seg) => {
            if (!seg) return null
            const th = R.readThumb(src, 256)
            const w = th.w
            const h = th.h
            const n = w * h
            const p = R.resizeFloat(seg.water, seg.w, seg.h, w, h)
            // 颜色法候选：base.canvas 是羽化后的灰度蒙版，取 .r
            let hint = null
            if (base && base.canvas) {
                const bc = R.readThumb(base.canvas, 256)
                if (bc.w === w && bc.h === h) {
                    hint = new Float32Array(n)
                    for (let k = 0; k < n; k++) hint[k] = bc.data[k * 4] / 255
                }
            }
            const thr = 0.5
            let strong = 0
            let filled = new Uint8Array(n)
            for (let k = 0; k < n; k++) {
                if (p[k] >= thr) {
                    filled[k] = 1
                    strong++
                } else if (hint && hint[k] >= 0.30 && p[k] >= 0.25) {
                    filled[k] = 1
                }
            }
            // 模型几乎没认出水：保留颜色法结果，不要清空
            if (strong < Math.max(8, Math.round(n * 0.002))) return null
            filled = R.openMask(filled, w, h)
            filled = R.dropSmall(filled, w, h, Math.max(12, Math.round(n * 0.004)))
            const m = measure(th.data, filled, w, h)
            const soft = new Float32Array(n)
            for (let k = 0; k < n; k++) soft[k] = filled[k] ? Math.max(p[k], 0.4) : 0
            const blur = R.blurMask(soft, w, h, Math.max(1, Math.round(w / 100)))
            return {
                canvas: R.canvasFromMask(blur, w, h),
                coverage: m.coverage,
                type: m.type,
                stats: m.stats,
            }
        }).catch(() => null)
    }

    function recipe(key, info) {
        const base = RECIPES[key] || RECIPES.clear
        const out = Object.assign({}, base)
        // 蓝色色相微调：偏紫（> 0.68）往青移，偏绿（< 0.52）往蓝移，幅度约 2°
        const hue = info && info.stats ? info.stats.blueHue : 0.60
        if (hue > 0.68) out.blueHue = -0.02
        else if (hue > 0.01 && hue < 0.52) out.blueHue = 0.02
        else out.blueHue = 0
        return out
    }

    root.GradeWater = {
        label: '水面类型',
        minCoverage: 0.008,
        defaultType: 'clear',
        types: TYPES,
        recipes: RECIPES,
        detect: detect,
        refine: refine,
        recipe: recipe,
    }
})(typeof self !== 'undefined' ? self : this)
