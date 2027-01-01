// 特殊模式：天空。
//
// 自动选区分两步：
//   1. 立即用颜色线索出一版（蓝色主导 / 青灰 / 明亮低饱和 × 顶部位置权重，
//      从画面顶部 8% 做连通填充，开运算去细缝，羽化边缘）——进入模式就有反馈；
//   2. 本地 SegFormer-B0 语义分割在后台跑一次，用模型给的 sky 概率替换颜色版，
//      边界会沿着山脊 / 树冠 / 建筑走，而不是按高度切一条横线。
// 选区边缘做对称羽化：天空一侧从边界外沿的 0 平滑升到选区内部的 100%，
// 地面 / 山脊一侧也带一点过渡，边缘不会出现「选区外 0、选区内直接 100%」的硬切线。
// 模型不可用或完全漏检时保留第 1 步的结果，功能不受影响。
//
// 按天空区域的颜色统计分成四类，分别给出一套重点：
//   hazyBlue 灰蓝雾霾 / overcast 阴天云层 / blue 蓝天发白 / blown 天空过曝
(function (root) {
    'use strict'

    const R = root.GradeRegion

    const RECIPES = {
        hazyBlue: {
            name: '灰蓝雾霾', desc: '去朦胧为主，配合黑场；轻补冷蓝，蓝色压暗，不猛加饱和',
            clarity: 55, contrast: 8, saturation: 2, blacks: 100, whites: 88, curve: 30,
            temperature: 0, local: 1.05, dehaze: 1.9, vib: 0.55,
            blueSat: -5, blueLight: -12, exposure: -2, highComp: 0.25, blueFill: 40,
        },
        overcast: {
            name: '阴天云层', desc: '轻补一点冷蓝让灰云不发闷，重点是对比、清晰度和云层明暗',
            clarity: 42, contrast: 14, saturation: 0, blacks: 95, whites: 92, curve: 45,
            temperature: -3, local: 1.45, dehaze: 0.5, vib: 0.5,
            blueSat: 0, blueLight: 0, exposure: 0, highComp: 0.2, blueFill: 30,
        },
        blue: {
            name: '蓝天发白', desc: '蓝 / 青降明度比加饱和更有效，再轻微压天空曝光',
            clarity: 38, contrast: 8, saturation: 3, blacks: 100, whites: 90, curve: 30,
            temperature: 0, local: 1.0, dehaze: 1.0, vib: 0.6,
            blueSat: 8, blueLight: -12, exposure: -3, highComp: 0.15, blueFill: 12,
        },
        blown: {
            name: '天空过曝', desc: '先压高光 / 白场，去朦胧少量；没有细节时不硬拉',
            clarity: 24, contrast: 6, saturation: 0, blacks: 100, whites: 55, curve: 20,
            temperature: 0, local: 0.6, dehaze: 0.25, vib: 0.4,
            blueSat: 0, blueLight: -6, exposure: -4, highComp: 0.65, blueFill: 0,
        },
    }

    const TYPES = [
        { key: 'auto', name: '自动判断', title: '自动判断：根据当前照片天空的实际情况（亮度、饱和度、蓝色占比、有没有细节）自动归类，并套用对应处理；也可以点右边按钮手动指定当前照片属于哪种天空' },
        { key: 'hazyBlue', name: '灰蓝雾霾', title: '当前照片天空属于「灰蓝雾霾」：发灰发蓝、像蒙了一层雾。处理：去朦胧为主，轻补冷蓝并压蓝色明度，不猛加饱和，避免变成脏蓝' },
        { key: 'overcast', name: '阴天云层', title: '当前照片天空属于「阴天云层」：厚云发灰、层次偏平。处理：轻补冷蓝让灰云不发闷，重点增加对比、清晰度和云层明暗，白平衡略偏冷' },
        { key: 'blue', name: '蓝天发白', title: '当前照片天空属于「蓝天发白」：晴天但蓝色发白、不够通透。处理：降低蓝色 / 青色明度比猛加饱和度更有效，再轻微压暗天空曝光' },
        { key: 'blown', name: '天空过曝', title: '当前照片天空属于「天空过曝」：亮部死白、几乎没有细节。处理：先压高光 / 白场（白场只给 55），去朦胧少量；没有细节时不硬拉，否则会出灰块，只能换天或合成' },
    ]


    // 统计蒙版内的平均亮度 / 饱和度、蓝色占比、死白占比、暗通道 10% 分位，并给出天空类型。
    // d 是缩略图 RGBA，filled 是同一尺寸的二值蒙版。
    function measure(d, filled, w, h) {
        const n = w * h
        let cnt = 0
        let sumL = 0
        let sumSat = 0
        let blueCnt = 0
        let cyanCnt = 0
        let clipCnt = 0
        const dh = new Uint32Array(256)
        for (let k = 0; k < n; k++) {
            if (!filled[k]) continue
            const i = k * 4
            const r = d[i] / 255
            const g = d[i + 1] / 255
            const b = d[i + 2] / 255
            const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
            const mx = Math.max(r, g, b)
            const mn = Math.min(r, g, b)
            const sat = mx > 1e-4 ? (mx - mn) / mx : 0
            cnt++
            sumL += lum
            sumSat += sat
            if (b > r + 0.04 && b >= g - 0.01) blueCnt++
            if (g > r + 0.03 && b > r + 0.03) cyanCnt++
            if (r > 0.97 && g > 0.97 && b > 0.97) clipCnt++
            dh[Math.min(255, Math.round(mn * 255))]++
        }
        const coverage = n ? cnt / n : 0
        if (cnt < 16) {
            return {
                coverage: coverage,
                type: 'overcast',
                stats: { meanL: 0, meanSat: 0, blueFrac: 0, cyanFrac: 0, clipFrac: 0, darkCh: 0, count: cnt },
            }
        }
        let acc = 0
        let darkCh = 1
        const target = cnt * 0.10
        for (let i = 0; i < 256; i++) {
            acc += dh[i]
            if (acc >= target) {
                darkCh = i / 255
                break
            }
        }
        const meanL = sumL / cnt
        const meanSat = sumSat / cnt
        const blueFrac = blueCnt / cnt
        const cyanFrac = cyanCnt / cnt
        const clipFrac = clipCnt / cnt
        let type = 'blue'
        if (clipFrac > 0.06 || meanL > 0.93) type = 'blown'
        else if (meanSat < 0.10 || blueFrac < 0.12) type = 'overcast'
        else if (darkCh > 0.30 || meanSat < 0.22) type = 'hazyBlue'
        return {
            coverage: coverage,
            type: type,
            stats: { meanL, meanSat, blueFrac, cyanFrac, clipFrac, darkCh, count: cnt },
        }
    }

    function countOf(filled) {
        let c = 0
        for (let i = 0; i < filled.length; i++) if (filled[i]) c++
        return c
    }

    // 选区边缘羽化：对二值蒙版做横 / 纵两次盒式模糊，边界两侧都形成 0 → 100% 的渐变。
    // 选区深处仍是满权重 1，不会整体被压成半透明；半径按缩略图长边比例给。
    function featherMask(filled, w, h, radius) {
        const r = Math.max(1, Math.round(radius || 0))
        return R.blurMask(filled, w, h, r)
    }

    function detect(src) {
        const out = { canvas: null, coverage: 0, type: 'overcast', stats: null }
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
                // 天空基本在上半部分，从顶部往下权重降低
                const top = 1 - smooth(0.03, 0.60, ny)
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
                    // 蓝天：蓝明显高于红 / 绿；阴天：青灰、亮而低饱和
                    const blue = Math.min(1, Math.max(0, (b - Math.max(r, g * 0.98)) / 0.10))
                    const cyan = Math.min(1, Math.max(0, (Math.min(b, g) - r) / 0.10))
                    const bright = smooth(0.60, 0.86, lum) * (1 - smooth(0.16, 0.36, sat))
                    const col = Math.max(blue, Math.max(cyan * 0.9, bright * 0.9))
                    score[y * w + x] = col * top
                }
            }
            // 从顶部 8% 的候选像素做 4 邻域连通
            const seeds = []
            const topRows = Math.max(1, Math.round(h * 0.08))
            for (let y = 0; y < topRows; y++) {
                for (let x = 0; x < w; x++) seeds.push(y * w + x)
            }
            let filled = R.connectedFill(score, w, h, 0.32, seeds)
            filled = R.openMask(filled, w, h)
            // 羽化：横 / 纵两次盒式模糊（半径约 3px / 256px），边界两侧平滑过渡
            const soft = featherMask(filled, w, h, Math.round(w / 90))
            const m = measure(d, filled, w, h)
            out.coverage = m.coverage
            out.type = m.type
            out.stats = m.stats
            out.canvas = R.canvasFromMask(soft, w, h)
        } catch (e) { /* 检测失败时当作没有天空，模式不产生区域效果 */ }
        return out
    }

    // 模型精修：取 sky 概率，保留与顶部连通的区域（避免把水面里的天空倒影也算进来）。
    // 模型完全漏掉天空（阴天 / 窄缝 / 特殊视角）时返回 null，保留颜色法结果，
    // 不能拿空蒙版把已经显示出来的选区擦掉。
    function refine(src, base, onStatus) {
        const S = root.GradeSeg
        if (!S || !R || !S.isSupported()) return Promise.resolve(null)
        return S.analyze(src, onStatus, '天空').then((seg) => {
            if (!seg) return null
            const th = R.readThumb(src, 256)
            const w = th.w
            const h = th.h
            const n = w * h
            const p = R.resizeFloat(seg.sky, seg.w, seg.h, w, h)
            // 颜色法候选：模型弱支持、但颜色也认为是天空的像素一起补进来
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
            const score = new Float32Array(n)
            for (let k = 0; k < n; k++) {
                if (p[k] >= thr) strong++
                score[k] = (hint && hint[k] >= 0.30 && p[k] >= 0.25) ? Math.max(p[k], thr) : p[k]
            }
            if (strong < Math.max(8, Math.round(n * 0.002))) return null
            const seeds = []
            const topRows = Math.max(1, Math.round(h * 0.10))
            for (let y = 0; y < topRows; y++) {
                for (let x = 0; x < w; x++) seeds.push(y * w + x)
            }
            let filled = R.connectedFill(score, w, h, thr, seeds)
            // 天空有时只从窗口 / 山谷露出一小块，不强制与顶部连通
            if (countOf(filled) < n * 0.004) {
                const all = new Uint8Array(n)
                let c = 0
                for (let k = 0; k < n; k++) {
                    if (score[k] >= thr) { all[k] = 1; c++ }
                }
                if (c > countOf(filled)) filled = all
            }
            filled = R.openMask(filled, w, h)
            filled = R.dropSmall(filled, w, h, Math.max(16, Math.round(n * 0.006)))
            const m = measure(th.data, filled, w, h)
            // 羽化：边界两侧平滑过渡，天空间深处保持满权重
            const soft = featherMask(filled, w, h, Math.round(w / 90))
            return {
                canvas: R.canvasFromMask(soft, w, h),
                coverage: m.coverage,
                type: m.type,
                stats: m.stats,
            }
        }).catch(() => null)
    }

    function recipe(key, info) {
        const base = RECIPES[key] || RECIPES.overcast
        return base
    }

    root.GradeSky = {
        label: '当前天空',
        minCoverage: 0.012,
        defaultType: 'overcast',
        types: TYPES,
        recipes: RECIPES,
        detect: detect,
        refine: refine,
        recipe: recipe,
    }
})(typeof self !== 'undefined' ? self : this)
