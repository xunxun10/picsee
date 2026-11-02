// 液化变形场（纯逻辑，不碰 DOM）
//
// 数据模型：逆映射位移场（backward warp map）。
//   S(p) 表示「屏幕上位置 p 的像素应该从原图的哪个位置取」。
//   恒等场 S(p)=p 时画面不变；所有工具只改 S，不改像素。
//   这样变形永远不会出现前向贴图（三角网格）常见的裂缝 / 空洞。
//
// 场按格点存储：格距 g 个图像像素，格点 (i,j) 对应图像坐标 (i*g, j*g)，
// 交错存放为 Float32Array [sx0, sy0, sx1, sy1, ...]。渲染时双线性 / Catmull-Rom 插值。
//
// 另有冻结蒙版 mask：0 = 可动，255 = 完全冻结；工具强度乘以 (1 - mask/255)。
//
// 对外只暴露 LiquifyField：
//   LiquifyField.CFG
//   LiquifyField.create(W, H)                    新建恒等场
//   f.applyDab(tool, opts) -> {i0,j0,i1,j1}      施加一次笔刷，返回脏矩形（格点）
//   f.sampleBilinear(px, py, out)                采样（预览 / CPU 兜底）
//   f.sampleCatmull(px, py, out)                 高质量采样（导出）
//   f.beginStroke() / f.endStroke() / f.undo() / f.redo() / f.resetAll()
//   f.markMask(...)                              冻结 / 解冻
//   f.maskAt(px, py) / f.resetMask() / f.invertMask() / f.clearMask()
//   f.cloneField()                               深拷贝（人脸等外部叠加时用）
(function (root) {
    'use strict'

    const CFG = {
        NODE_BUDGET: 2.5e6,     // 场格点上限
        GRID_MIN: 2,            // 最小格距（图像像素）
        BRUSH_MIN: 5,           // 笔刷最小半径（图像像素）
        BRUSH_MAX: 500,
        BRUSH_DEF: 100,         // 默认半径（直径 200）
        DENSITY_DEF: 0.5,
        RATE_DEF: 0.5,
        PRESSURE_DEF: 1.0,
        TWIRL_STEP: 0.06,       // 旋转：弧度 / 次
        PUCKER_STEP: 0.02,      // 收缩
        BLOAT_STEP: 0.02,       // 膨胀
        SMOOTH_BETA: 0.8,       // 平滑
        SOFT_BETA: 0.55,        // 柔化：每次落笔把位移往邻域平滑场拉的比例（再乘柔化参数）
        RECON_BETA: 0.35,       // 重建
        MAX_DISP_RATIO: 0.5,    // 最大位移，相对 max(W,H)
        STROKE_SMOOTH: 0.25,    // 笔画结束 3×3 平滑权重
        UNDO_STEPS: 30,
        TILE: 32,               // 撤销瓦片（格点）
        PROXY_MAX: 2048,
        CROP_MAX: 4096,
        CROP_MAX_PIXELS: 8.3e6,
        MAX_PIXELS: 40e6,
    }

    const TOOLS = ['forward', 'smooth', 'twirl', 'pucker', 'bloat', 'pushleft', 'reconstruct', 'freeze', 'thaw']

    function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v) }

    // ===== 撤销瓦片 =====
    // 每笔开始时清空「待提交快照」；真正修改前按瓦片惰性拷贝（COW），
    // 松手时把用到的瓦片整体压入撤销栈。比记录 dab 重放更精确。
    function makeSnapshot(f) {
        return { xy: new Map(), mask: new Map(), gw: f.gw, gh: f.gh }
    }

    function tileKey(tx, ty) { return ty * 100000 + tx }

    function snapshotRect(f, snap, i0, j0, i1, j1) {
        const T = CFG.TILE
        const tx0 = Math.floor(i0 / T), tx1 = Math.floor(i1 / T)
        const ty0 = Math.floor(j0 / T), ty1 = Math.floor(j1 / T)
        for (let ty = ty0; ty <= ty1; ty++) {
            for (let tx = tx0; tx <= tx1; tx++) {
                const key = tileKey(tx, ty)
                if (snap.xy.has(key)) continue
                const x0 = tx * T, y0 = ty * T
                const x1 = Math.min(f.gw - 1, x0 + T - 1)
                const y1 = Math.min(f.gh - 1, y0 + T - 1)
                const w = x1 - x0 + 1, h = y1 - y0 + 1
                const buf = new Float32Array(w * h * 2)
                for (let y = 0; y < h; y++) {
                    const row = (y0 + y) * f.gw + x0
                    const o = y * w * 2
                    const n = w * 2
                    buf.set(f.xy.subarray(row * 2, row * 2 + n), o)
                }
                const mbuf = new Uint8Array(w * h)
                for (let y = 0; y < h; y++) {
                    const row = (y0 + y) * f.gw + x0
                    mbuf.set(f.mask.subarray(row, row + w), y * w)
                }
                snap.xy.set(key, { tx: tx, ty: ty, w: w, h: h, data: buf })
                snap.mask.set(key, { tx: tx, ty: ty, w: w, h: h, data: mbuf })
            }
        }
    }

    function restoreSnapshot(f, snap) {
        let touched = null
        snap.xy.forEach((t) => {
            const x0 = t.tx * CFG.TILE, y0 = t.ty * CFG.TILE
            for (let y = 0; y < t.h; y++) {
                const row = (y0 + y) * f.gw + x0
                f.xy.set(t.data.subarray(y * t.w * 2, (y + 1) * t.w * 2), row * 2)
            }
            touched = growRect(touched, x0, y0, x0 + t.w - 1, y0 + t.h - 1)
        })
        snap.mask.forEach((t) => {
            const x0 = t.tx * CFG.TILE, y0 = t.ty * CFG.TILE
            for (let y = 0; y < t.h; y++) {
                const row = (y0 + y) * f.gw + x0
                f.mask.set(t.data.subarray(y * t.w, (y + 1) * t.w), row)
            }
        })
        return touched
    }

    function growRect(r, i0, j0, i1, j1) {
        if (!r) return { i0: i0, j0: j0, i1: i1, j1: j1 }
        if (i0 < r.i0) r.i0 = i0
        if (j0 < r.j0) r.j0 = j0
        if (i1 > r.i1) r.i1 = i1
        if (j1 > r.j1) r.j1 = j1
        return r
    }

    function rectUnion(a, b) {
        if (!a) return b
        if (!b) return a
        return growRect({ i0: a.i0, j0: a.j0, i1: a.i1, j1: a.j1 }, b.i0, b.j0, b.i1, b.j1)
    }

    // ===== 对外实例方法 =====
    // 给场对象挂一层便捷方法（内部仍是模块级函数），调用更简洁：
    //   f.applyDab('forward', {...})、f.sampleBilinear(...)、f.undo()
    function attach(f) {
        f.reset = function () { return resetAll(f) }
        f.resetAll = function () { return resetAll(f) }
        f.resetMask = function () { return resetMask(f) }
        f.invertMask = function () { return invertMask(f) }
        f.maskAt = function (px, py) { return maskAt(f, px, py) }
        f.sampleBilinear = function (px, py, out) { return sampleBilinear(f, px, py, out) }
        f.sampleCatmull = function (px, py, out) { return sampleCatmull(f, px, py, out) }
        f.applyDab = function (tool, opts) { return applyDab(f, tool, opts) }
        f.applyWarp = function (area, warp) { return applyWarp(f, area, warp) }
        f.beginStroke = function () { return beginStroke(f) }
        f.endStroke = function () { return endStroke(f) }
        f.undo = function () { return undo(f) }
        f.redo = function () { return redo(f) }
        f.canUndo = function () { return canUndo(f) }
        f.canRedo = function () { return canRedo(f) }
        f.clone = function () { return cloneField(f) }
        f.copyFrom = function (src) { return copyFrom(f, src) }
        f.recomputeMaxDisp = function () { return recomputeMaxDisp(f) }
        return f
    }

    // ===== 场 =====
    function create(W, H) {
        W = Math.max(1, Math.round(W))
        H = Math.max(1, Math.round(H))
        const g = Math.max(CFG.GRID_MIN, Math.ceil(Math.sqrt(W * H / CFG.NODE_BUDGET)))
        const gw = Math.floor((W - 1) / g) + 2
        const gh = Math.floor((H - 1) / g) + 2
        const f = {
            W: W, H: H, g: g, gw: gw, gh: gh,
            xy: new Float32Array(gw * gh * 2),
            mask: new Uint8Array(gw * gh),
            maxDisp: 0,
            // 撤销
            undoStack: [],
            redoStack: [],
            pending: null,
            strokeDirty: null,
            // 外部只读缓存（GL 纹理尺寸判断）
            fieldVersion: 0,
        }
        resetIdentity(f)
        return attach(f)
    }

    function resetIdentity(f) {
        let k = 0
        for (let j = 0; j < f.gh; j++) {
            const py = j * f.g
            for (let i = 0; i < f.gw; i++) {
                f.xy[k++] = i * f.g
                f.xy[k++] = py
            }
        }
        f.maxDisp = 0
    }

    function resetAll(f) {
        resetIdentity(f)
        f.mask.fill(0)
        f.undoStack.length = 0
        f.redoStack.length = 0
        f.pending = null
        f.strokeDirty = null
        f.fieldVersion++
        return { i0: 0, j0: 0, i1: f.gw - 1, j1: f.gh - 1 }
    }

    function cloneField(f) {
        const c = {
            W: f.W, H: f.H, g: f.g, gw: f.gw, gh: f.gh,
            xy: new Float32Array(f.xy),
            mask: new Uint8Array(f.mask),
            maxDisp: f.maxDisp,
            undoStack: [], redoStack: [], pending: null, strokeDirty: null,
            fieldVersion: f.fieldVersion,
        }
        return attach(c)
    }

    function identity(f) {
        let k = 0
        const n = f.gw * f.gh
        for (let j = 0; j < f.gh; j++) {
            const py = j * f.g
            for (let i = 0; i < f.gw; i++) { f.xy[k++] = i * f.g; f.xy[k++] = py }
        }
        f.maxDisp = 0
    }

    // 用另一个场的内容覆盖当前场（人脸层叠加 / 撤销恢复）
    function copyFrom(dst, src) {
        if (dst.gw !== src.gw || dst.gh !== src.gh) return null
        dst.xy.set(src.xy)
        dst.mask.set(src.mask)
        dst.maxDisp = src.maxDisp
        dst.fieldVersion++
        return { i0: 0, j0: 0, i1: dst.gw - 1, j1: dst.gh - 1 }
    }

    // ===== 采样 =====
    function sampleBilinear(f, px, py, out) {
        const x = clamp(px, 0, f.W - 1) / f.g
        const y = clamp(py, 0, f.H - 1) / f.g
        let i = Math.floor(x), j = Math.floor(y)
        if (i > f.gw - 2) i = f.gw - 2
        if (j > f.gh - 2) j = f.gh - 2
        if (i < 0) i = 0
        if (j < 0) j = 0
        const fx = x - i, fy = y - j
        const o = (j * f.gw + i) * 2
        const o2 = o + f.gw * 2
        const a0 = f.xy[o], a1 = f.xy[o + 1]
        const b0 = f.xy[o + 2], b1 = f.xy[o + 3]
        const c0 = f.xy[o2], c1 = f.xy[o2 + 1]
        const d0 = f.xy[o2 + 2], d1 = f.xy[o2 + 3]
        out[0] = (a0 + (b0 - a0) * fx) + ((c0 + (d0 - c0) * fx) - (a0 + (b0 - a0) * fx)) * fy
        out[1] = (a1 + (b1 - a1) * fx) + ((c1 + (d1 - c1) * fx) - (a1 + (b1 - a1) * fx)) * fy
        return out
    }

    function catmullW(t, out) {
        const t2 = t * t, t3 = t2 * t
        out[0] = -0.5 * t3 + t2 - 0.5 * t
        out[1] = 1.5 * t3 - 2.5 * t2 + 1
        out[2] = -1.5 * t3 + 2 * t2 + 0.5 * t
        out[3] = 0.5 * t3 - 0.5 * t2
    }

    const _cw = [0, 0, 0, 0]
    function sampleCatmull(f, px, py, out) {
        const x = clamp(px, 0, f.W - 1) / f.g
        const y = clamp(py, 0, f.H - 1) / f.g
        const i = Math.floor(x), j = Math.floor(y)
        const fx = x - i, fy = y - j
        catmullW(fx, _cw)
        let sx = 0, sy = 0
        for (let b = 0; b < 4; b++) {
            const jj = clamp(j - 1 + b, 0, f.gh - 1)
            let rowx = 0, rowy = 0
            for (let a = 0; a < 4; a++) {
                const ii = clamp(i - 1 + a, 0, f.gw - 1)
                const o = (jj * f.gw + ii) * 2
                rowx += f.xy[o] * _cw[a]
                rowy += f.xy[o + 1] * _cw[a]
            }
            const wy = b === 0 ? (-0.5 * fy * fy * fy + fy * fy - 0.5 * fy)
                : b === 1 ? (1.5 * fy * fy * fy - 2.5 * fy * fy + 1)
                    : b === 2 ? (-1.5 * fy * fy * fy + 2 * fy * fy + 0.5 * fy)
                        : (0.5 * fy * fy * fy - 0.5 * fy * fy)
            sx += rowx * wy
            sy += rowy * wy
        }
        out[0] = sx
        out[1] = sy
        return out
    }

    // ===== 冻结蒙版 =====
    function maskAt(f, px, py) {
        const i = clamp(Math.round(px / f.g), 0, f.gw - 1)
        const j = clamp(Math.round(py / f.g), 0, f.gh - 1)
        return f.mask[j * f.gw + i]
    }

    function resetMask(f) { f.mask.fill(0); return { i0: 0, j0: 0, i1: f.gw - 1, j1: f.gh - 1 } }
    function invertMask(f) {
        for (let i = 0; i < f.mask.length; i++) f.mask[i] = 255 - f.mask[i]
        return { i0: 0, j0: 0, i1: f.gw - 1, j1: f.gh - 1 }
    }

    // 冻结 / 解冻笔刷：w 为羽化权重
    function maskBounds(f, cx, cy, R) {
        if (!(R > 0)) return null
        const i0 = clamp(Math.floor((cx - R) / f.g), 0, f.gw - 1)
        const i1 = clamp(Math.ceil((cx + R) / f.g), 0, f.gw - 1)
        const j0 = clamp(Math.floor((cy - R) / f.g), 0, f.gh - 1)
        const j1 = clamp(Math.ceil((cy + R) / f.g), 0, f.gh - 1)
        if (i1 < i0 || j1 < j0) return null
        return { i0: i0, j0: j0, i1: i1, j1: j1 }
    }

    function markMask(f, cx, cy, R, strength, freeze) {
        const b = maskBounds(f, cx, cy, R)
        if (!b) return null
        const i0 = b.i0, i1 = b.i1, j0 = b.j0, j1 = b.j1
        const R2 = R * R
        // 内圈 70% 半径保持满强度，外圈 30% 平滑羽化。
        // 之前用 t*t 衰减，强度从中心往下掉得太快：涂出来的红圈只有正中间明显，
        // 外层保护也几乎为零，看起来像「只冻结了笔刷中心」。
        const tEdge = 1 - 0.7 * 0.7
        for (let j = j0; j <= j1; j++) {
            const py = j * f.g
            const dy = py - cy
            for (let i = i0; i <= i1; i++) {
                const px = i * f.g
                const dx = px - cx
                const d2 = dx * dx + dy * dy
                if (d2 >= R2) continue
                const t = 1 - d2 / R2
                let w = t / tEdge
                w = w <= 0 ? 0 : (w >= 1 ? 1 : w * w * (3 - 2 * w))
                const k = j * f.gw + i
                const v = Math.round(w * 255 * strength)
                if (freeze) {
                    if (v > f.mask[k]) f.mask[k] = v
                } else {
                    // 解冻按笔刷权重乘性衰减：重复涂抹能逐渐清零，
                    // 羽化边缘也不会像 min(255 - v, mask) 那样永远残留一截
                    f.mask[k] = Math.round(f.mask[k] * (1 - v / 255))
                }
            }
        }
        return { i0: i0, j0: j0, i1: i1, j1: j1 }
    }

    // ===== 撤销 =====
    function beginStroke(f) {
        f.pending = f.pending || makeSnapshot(f)
        f.strokeDirty = f.strokeDirty || null
    }

    function ensurePending(f) {
        if (!f.pending) f.pending = makeSnapshot(f)
        return f.pending
    }

    function snapshotArea(f, i0, j0, i1, j1) {
        if (!f.pending) return
        snapshotRect(f, f.pending, i0, j0, i1, j1)
    }

    // 快照与当前场是否真的不同（整笔没改动时不产生一个空的撤销步）
    function snapshotDiffers(f, snap) {
        let differs = false
        snap.xy.forEach((t) => {
            if (differs) return
            const x0 = t.tx * CFG.TILE, y0 = t.ty * CFG.TILE
            for (let y = 0; y < t.h && !differs; y++) {
                const row = (y0 + y) * f.gw + x0
                const a = f.xy.subarray(row * 2, row * 2 + t.w * 2)
                const b = t.data.subarray(y * t.w * 2, (y + 1) * t.w * 2)
                for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) { differs = true; break }
            }
        })
        snap.mask.forEach((t) => {
            if (differs) return
            const x0 = t.tx * CFG.TILE, y0 = t.ty * CFG.TILE
            for (let y = 0; y < t.h && !differs; y++) {
                const row = (y0 + y) * f.gw + x0
                const a = f.mask.subarray(row, row + t.w)
                const b = t.data.subarray(y * t.w, (y + 1) * t.w)
                for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) { differs = true; break }
            }
        })
        return differs
    }

    function endStroke(f) {
        const snap = f.pending
        f.pending = null
        if (!snap || !snap.xy.size || !snapshotDiffers(f, snap)) { f.strokeDirty = null; return false }
        // 更新 maxDisp（撤销后重算代价高，直接按当前场扫描一遍格点，格点量级 ~1M，可接受）
        recomputeMaxDisp(f)
        f.undoStack.push(snap)
        f.redoStack.length = 0
        while (f.undoStack.length > CFG.UNDO_STEPS) f.undoStack.shift()
        f.strokeDirty = null
        f.fieldVersion++
        return true
    }

    // 只对参考快照涉及的瓦片做快照（撤销 / 重做时用于保存「另一侧」的值）
    function snapshotLike(f, ref) {
        const s = makeSnapshot(f)
        const T = CFG.TILE
        ref.xy.forEach((t) => {
            snapshotRect(f, s, t.tx * T, t.ty * T, t.tx * T + T - 1, t.ty * T + T - 1)
        })
        return s
    }

    function undo(f) {
        if (f.pending) endStroke(f)
        if (!f.undoStack.length) return null
        const snap = f.undoStack.pop()
        f.redoStack.push(snapshotLike(f, snap))
        const touched = restoreSnapshot(f, snap)
        recomputeMaxDisp(f)
        f.fieldVersion++
        return touched
    }

    function redo(f) {
        if (!f.redoStack.length) return null
        const snap = f.redoStack.pop()
        f.undoStack.push(snapshotLike(f, snap))
        const touched = restoreSnapshot(f, snap)
        recomputeMaxDisp(f)
        f.fieldVersion++
        return touched
    }

    function canUndo(f) { return !!(f.undoStack.length || (f.pending && f.pending.xy.size)) }
    function canRedo(f) { return !!f.redoStack.length }

    function recomputeMaxDisp(f) {
        let m = 0
        for (let j = 0; j < f.gh; j++) {
            const py = j * f.g
            for (let i = 0; i < f.gw; i++) {
                const o = (j * f.gw + i) * 2
                const dx = f.xy[o] - i * f.g
                const dy = f.xy[o + 1] - py
                const d = dx * dx + dy * dy
                if (d > m) m = d
            }
        }
        f.maxDisp = Math.sqrt(m)
    }

    // ===== 工具 =====
    const _tmp = [0, 0]

    function applyDab(f, tool, opts) {
        const cx = opts.cx, cy = opts.cy, R = opts.r
        if (!(R > 0) || !isFinite(cx) || !isFinite(cy)) return null
        const amount = opts.amount == null ? 1 : opts.amount
        const dx = opts.dx || 0, dy = opts.dy || 0
        if (tool === 'freeze' || tool === 'thaw') {
            const mb = maskBounds(f, cx, cy, R)
            if (!mb) return null
            ensurePending(f)
            snapshotArea(f, mb.i0, mb.j0, mb.i1, mb.j1)
            const rect = markMask(f, cx, cy, R, amount, tool === 'freeze')
            f.fieldVersion++
            return rect
        }
        if (TOOLS.indexOf(tool) < 0) return null
        const i0 = clamp(Math.floor((cx - R) / f.g), 0, f.gw - 1)
        const i1 = clamp(Math.ceil((cx + R) / f.g), 0, f.gw - 1)
        const j0 = clamp(Math.floor((cy - R) / f.g), 0, f.gh - 1)
        const j1 = clamp(Math.ceil((cy + R) / f.g), 0, f.gh - 1)
        if (i1 < i0 || j1 < j0) return null
        ensurePending(f)
        snapshotArea(f, i0, j0, i1, j1)

        const W = f.W, H = f.H
        const maxDisp = CFG.MAX_DISP_RATIO * Math.max(W, H)
        const R2 = R * R
        const bw = i1 - i0 + 1

        // 柔化：推 / 左推 / 旋转 / 收缩 / 膨胀落笔时，先取一份「邻域平滑后的场」，
        // 再把每个格点的位移往它拉一点。效果是把笔刷中心堆出来的尖角抹圆，
        // 拉拽时不再容易出现局部凹陷 / 尖凸，连续落笔后整体轮廓也更顺。
        // 平滑场与「平滑」工具用的是同一套盒式模糊，只是半径固定得小一些、
        // 混合比例由「柔化」参数控制（0 = 完全不做，保持原来的锐利笔迹）。
        const soft = clamp(opts.soft == null ? 0 : opts.soft, 0, 1)
        const softTool = tool === 'forward' || tool === 'pushleft' || tool === 'twirl' ||
            tool === 'pucker' || tool === 'bloat'
        let blurred = null
        let softScale = 0
        if (tool === 'smooth' || (tool === 'reconstruct' && opts.mode === 'smooth')) {
            const rc = tool === 'smooth'
                ? Math.max(1, Math.min(4, Math.round(R / (f.g * 6))))
                : Math.max(1, Math.min(12, Math.round(R / (f.g * 2))))
            blurred = boxBlurRect(f, i0, j0, i1, j1, rc)
        } else if (soft > 0 && softTool) {
            // 半径跟着笔刷走（≈ 半径的 1/6，最多 6 格点）：抹平的是笔刷尺度上的
            // 折角 / 尖点，而不是整块形变，所以不会把已经推好的轮廓抹平
            const rc = Math.max(1, Math.min(6, Math.round(R / (f.g * 6))))
            blurred = boxBlurRect(f, i0, j0, i1, j1, rc)
            softScale = soft * CFG.SOFT_BETA
        }
        let rigid = null
        if (tool === 'reconstruct' && opts.mode === 'rigid') {
            rigid = fitSimilarity(f, cx, cy, R)
        }
        let localMax = 0

        for (let j = j0; j <= j1; j++) {
            const py = j * f.g
            const ddy = py - cy
            for (let i = i0; i <= i1; i++) {
                const px = i * f.g
                const ddx = px - cx
                const d2 = ddx * ddx + ddy * ddy
                if (d2 >= R2) continue
                const t = 1 - d2 / R2
                // 平滑衰减：边界处值和斜率都为 0，连续落点不会留下「串珠」状的棱
                const w = t * t * (3 - 2 * t)
                const m = 1 - f.mask[j * f.gw + i] / 255
                if (m <= 0) continue
                const a = amount * w * m
                if (a <= 0.00001) continue
                const o = (j * f.gw + i) * 2
                let sx = f.xy[o], sy = f.xy[o + 1]

                switch (tool) {
                    case 'forward':
                        // 内容沿拖动方向走 -> 逆映射反向移动
                        sx -= a * dx
                        sy -= a * dy
                        break
                    case 'pushleft':
                        // 垂直于笔迹方向推动，配合拖动可以「推瘦 / 推宽」
                        sx -= a * dy
                        sy += a * dx
                        break
                    case 'twirl': {
                        const ang = a * CFG.TWIRL_STEP * (opts.dir || 1)
                        const ca = Math.cos(ang), sa = Math.sin(ang)
                        const rx = sx - cx, ry = sy - cy
                        sx = cx + rx * ca - ry * sa
                        sy = cy + rx * sa + ry * ca
                        break
                    }
                    case 'pucker': {
                        const k = a * CFG.PUCKER_STEP
                        sx = cx + (sx - cx) * (1 + k)
                        sy = cy + (sy - cy) * (1 + k)
                        break
                    }
                    case 'bloat': {
                        const k = a * CFG.BLOAT_STEP
                        sx = cx + (sx - cx) * (1 - k)
                        sy = cy + (sy - cy) * (1 - k)
                        break
                    }
                    case 'smooth': {
                        // 场的高斯模糊：削平锯齿，不改整体形状
                        const lk = ((j - j0) * bw + (i - i0)) * 2
                        const bx = blurred[lk]
                        const by = blurred[lk + 1]
                        sx += a * CFG.SMOOTH_BETA * (bx - sx)
                        sy += a * CFG.SMOOTH_BETA * (by - sy)
                        break
                    }
                    case 'reconstruct': {
                        let tx, ty
                        if (opts.mode === 'rigid' && rigid) {
                            tx = rigid.a * px - rigid.b * py + rigid.tx
                            ty = rigid.b * px + rigid.a * py + rigid.ty
                        } else if (opts.mode === 'smooth' && blurred) {
                            const lk = ((j - j0) * bw + (i - i0)) * 2
                            tx = blurred[lk]
                            ty = blurred[lk + 1]
                        } else {
                            tx = px
                            ty = py
                        }
                        sx += a * CFG.RECON_BETA * (tx - sx)
                        sy += a * CFG.RECON_BETA * (ty - sy)
                        break
                    }
                }

                // 柔化：只作用于本笔刷内（权重 a 已经带了笔刷衰减与冻结蒙版），
                // 把位移向邻域平滑场靠拢，削掉尖角 / 孤立凸起。
                if (softScale > 0 && blurred) {
                    const lk = ((j - j0) * bw + (i - i0)) * 2
                    sx += a * softScale * (blurred[lk] - sx)
                    sy += a * softScale * (blurred[lk + 1] - sy)
                }

                // 数值护栏：位移限幅 + 坐标范围 + NaN 回退
                if (!isFinite(sx) || !isFinite(sy)) { sx = px; sy = py }
                let ox = sx - px, oy = sy - py
                const od = Math.sqrt(ox * ox + oy * oy)
                if (od > maxDisp) { const s = maxDisp / od; ox *= s; oy *= s; sx = px + ox; sy = py + oy }
                sx = clamp(sx, -W, 2 * W)
                sy = clamp(sy, -H, 2 * H)
                f.xy[o] = sx
                f.xy[o + 1] = sy
                const nd = Math.sqrt((sx - px) * (sx - px) + (sy - py) * (sy - py))
                if (nd > localMax) localMax = nd
            }
        }
        // maxDisp 在落笔过程中就要及时变大：脏矩形和源纹理外扩都依赖它
        if (localMax > f.maxDisp) f.maxDisp = localMax

        const rect = { i0: i0, j0: j0, i1: i1, j1: j1 }
        f.strokeDirty = rectUnion(f.strokeDirty, rect)
        f.fieldVersion++
        return rect
    }

    // 外部叠加（人脸滑块的椭圆权重位移）：按 area（图像坐标）遍历格点，
    // 把 warp(px, py, out) 给出的位移增量加到场上。
    // 撤销快照、冻结蒙版、限幅、脏矩形与 applyDab 保持一致，因此可以和手绘笔迹混用。
    // opts.region（图像像素）+ opts.feather：只在框选区域内生效，边界羽化到 0，
    // 多人照片里调整一张脸不会动到框外的其他人。
    function applyWarp(f, area, warp, opts) {
        if (!area || !warp) return null
        const reg = opts && opts.region
        const feather = Math.max(1, (opts && opts.feather) || 1)
        let ax0 = area.x0, ay0 = area.y0, ax1 = area.x1, ay1 = area.y1
        if (reg) {
            ax0 = Math.max(ax0, reg.x0); ay0 = Math.max(ay0, reg.y0)
            ax1 = Math.min(ax1, reg.x1); ay1 = Math.min(ay1, reg.y1)
            if (!(ax1 > ax0) || !(ay1 > ay0)) return null
        }
        const i0 = clamp(Math.floor(ax0 / f.g), 0, f.gw - 1)
        const i1 = clamp(Math.ceil(ax1 / f.g), 0, f.gw - 1)
        const j0 = clamp(Math.floor(ay0 / f.g), 0, f.gh - 1)
        const j1 = clamp(Math.ceil(ay1 / f.g), 0, f.gh - 1)
        if (i1 < i0 || j1 < j0) return null
        ensurePending(f)
        snapshotArea(f, i0, j0, i1, j1)

        const maxDisp = CFG.MAX_DISP_RATIO * Math.max(f.W, f.H)
        const d = [0, 0]
        let localMax = 0
        // 区域边界权重：距边界 feather 像素内从 0 平滑升到 1（smoothstep）
        const sw = (t) => {
            t = t < 0 ? 0 : (t > 1 ? 1 : t)
            return t * t * (3 - 2 * t)
        }
        const edgeWeight = !reg ? null : (px, py) =>
            sw((px - reg.x0) / feather) * sw((reg.x1 - px) / feather) *
            sw((py - reg.y0) / feather) * sw((reg.y1 - py) / feather)
        for (let j = j0; j <= j1; j++) {
            const py = j * f.g
            for (let i = i0; i <= i1; i++) {
                const px = i * f.g
                const k = j * f.gw + i
                const m = 1 - f.mask[k] / 255
                if (m <= 0) continue
                d[0] = 0
                d[1] = 0
                warp(px, py, d)
                if (!d[0] && !d[1]) continue
                let w = m
                if (edgeWeight) {
                    const ew = edgeWeight(px, py)
                    if (ew <= 0) continue
                    w = m * ew
                }
                const o = k * 2
                let sx = f.xy[o] + d[0] * w
                let sy = f.xy[o + 1] + d[1] * w
                if (!isFinite(sx) || !isFinite(sy)) continue
                let ox = sx - px, oy = sy - py
                const od = Math.sqrt(ox * ox + oy * oy)
                if (od > maxDisp) { const s = maxDisp / od; ox *= s; oy *= s; sx = px + ox; sy = py + oy }
                sx = clamp(sx, -f.W, 2 * f.W)
                sy = clamp(sy, -f.H, 2 * f.H)
                f.xy[o] = sx
                f.xy[o + 1] = sy
                const nd = Math.sqrt((sx - px) * (sx - px) + (sy - py) * (sy - py))
                if (nd > localMax) localMax = nd
            }
        }
        if (localMax > f.maxDisp) f.maxDisp = localMax

        const rect = { i0: i0, j0: j0, i1: i1, j1: j1 }
        f.strokeDirty = rectUnion(f.strokeDirty, rect)
        f.fieldVersion++
        return rect
    }

    // 区域盒式模糊（分离式），返回与 bbox 等大的交错数组。
    // 用滑动窗口累加，单像素只做「减一头 + 加一头」，耗时与半径无关；
    // 柔化 / 平滑每次落笔都要调用，大笔刷下比逐点求和快一个数量级。
    function boxBlurRect(f, i0, j0, i1, j1, radius) {
        const w = i1 - i0 + 1, h = j1 - j0 + 1
        const src = new Float32Array(w * h * 2)
        for (let y = 0; y < h; y++) {
            const row = (j0 + y) * f.gw + i0
            src.set(f.xy.subarray(row * 2, row * 2 + w * 2), y * w * 2)
        }
        const tmp = new Float32Array(w * h * 2)
        const out = new Float32Array(w * h * 2)
        const r = Math.max(1, radius | 0)
        const n = 2 * r + 1
        // 横向
        for (let y = 0; y < h; y++) {
            const base = y * w * 2
            let sx = 0, sy = 0
            for (let k = -r; k <= r; k++) {
                const o = base + clamp(k, 0, w - 1) * 2
                sx += src[o]; sy += src[o + 1]
            }
            for (let x = 0; x < w; x++) {
                const o = base + x * 2
                tmp[o] = sx / n; tmp[o + 1] = sy / n
                // 窗口右移：去掉左边一格，补进右边一格（越界按边缘像素算）
                const lo = base + clamp(x - r, 0, w - 1) * 2
                const hi = base + clamp(x + r + 1, 0, w - 1) * 2
                sx += src[hi] - src[lo]
                sy += src[hi + 1] - src[lo + 1]
            }
        }
        // 纵向
        for (let x = 0; x < w; x++) {
            let sx = 0, sy = 0
            for (let k = -r; k <= r; k++) {
                const o = (clamp(k, 0, h - 1) * w + x) * 2
                sx += tmp[o]; sy += tmp[o + 1]
            }
            for (let y = 0; y < h; y++) {
                const o = (y * w + x) * 2
                out[o] = sx / n; out[o + 1] = sy / n
                const lo = (clamp(y - r, 0, h - 1) * w + x) * 2
                const hi = (clamp(y + r + 1, 0, h - 1) * w + x) * 2
                sx += tmp[hi] - tmp[lo]
                sy += tmp[hi + 1] - tmp[lo + 1]
            }
        }
        return out
    }

    // 相似变换最小二乘拟合（重建「刚性」模式）：
    //   S(p) ≈ [[a,-b],[b,a]] p + [tx,ty]
    // 用带权重 w 的正规方程求解 4 个未知量。
    function fitSimilarity(f, cx, cy, R) {
        const i0 = clamp(Math.floor((cx - R) / f.g), 0, f.gw - 1)
        const i1 = clamp(Math.ceil((cx + R) / f.g), 0, f.gw - 1)
        const j0 = clamp(Math.floor((cy - R) / f.g), 0, f.gh - 1)
        const j1 = clamp(Math.ceil((cy + R) / f.g), 0, f.gh - 1)
        const R2 = R * R
        let sxx = 0, sxy = 0, s1 = 0
        let sx = 0, sy = 0                    // Σ w·px, Σ w·py
        let su = 0, sv = 0                    // Σ w·Sx, Σ w·Sy
        let sux = 0, svx = 0, suy = 0, svy = 0
        for (let j = j0; j <= j1; j++) {
            const py = j * f.g
            for (let i = i0; i <= i1; i++) {
                const px = i * f.g
                const ddx = px - cx, ddy = py - cy
                const d2 = ddx * ddx + ddy * ddy
                if (d2 >= R2) continue
                const t = 1 - d2 / R2
                const w = t * t
                if (w <= 0) continue
                const o = (j * f.gw + i) * 2
                const u = f.xy[o], v = f.xy[o + 1]
                s1 += w
                sxx += w * px * px
                sxy += w * px * py
                sx += w * px
                sy += w * py
                su += w * u
                sv += w * v
                sux += w * u * px
                svx += w * v * px
                suy += w * u * py
                svy += w * v * py
            }
        }
        if (s1 < 1e-6) return null
        // 未知量 [a, b, tx, ty]
        // u = a·px - b·py + tx
        // v = b·px + a·py + ty
        // 正规方程（按 u、v 两组各自最小二乘，共用 a,b,tx,ty）
        const M = [
            [sxx + sxy, 0, sx, -sy],
            [0, sxx + sxy, sy, sx],
            [sx, sy, s1, 0],
            [-sy, sx, 0, s1],
        ]
        const rhs = [sux + svy, -suy + svx, su, sv]
        const sol = solve4(M, rhs)
        if (!sol) return null
        return { a: sol[0], b: sol[1], tx: sol[2], ty: sol[3] }
    }

    function solve4(M, b) {
        const n = 4
        const A = M.map((row, i) => row.slice().concat([b[i]]))
        for (let c = 0; c < n; c++) {
            let p = c
            for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
            if (Math.abs(A[p][c]) < 1e-9) return null
            const t = A[c]; A[c] = A[p]; A[p] = t
            const d = A[c][c]
            for (let k = c; k <= n; k++) A[c][k] /= d
            for (let r = 0; r < n; r++) {
                if (r === c) continue
                const f2 = A[r][c]
                if (!f2) continue
                for (let k = c; k <= n; k++) A[r][k] -= f2 * A[c][k]
            }
        }
        return [A[0][4], A[1][4], A[2][4], A[3][4]]
    }

    root.LiquifyField = {
        CFG, TOOLS, create, cloneField, copyFrom, resetAll, resetIdentity,
        sampleBilinear, sampleCatmull, maskAt,
        markMask, resetMask, invertMask,
        applyDab, applyWarp, beginStroke, endStroke, undo, redo, canUndo, canRedo,
        recomputeMaxDisp, rectUnion,
    }
})(typeof self !== 'undefined' ? self : this)
