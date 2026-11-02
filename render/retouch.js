// 人像磨皮（双曲线磨皮的自动化版本）
//
// 交互层：自动识别人脸 -> 生成皮肤蒙版 -> 实时预览 -> 只修例外（补涂 / 恢复）。
// 渲染层见 render/retouch-gl.js，蒙版生成见 render/skin-mask.js。
//
// 默认只暴露两个滑块：
//   磨皮 = 压掉「斑块层」的强度（相当于 PS 的双曲线提亮 / 压暗）
//   质感 = 毛孔层保留多少（避免磨成塑料）
// 「更多」里才是匀肤、去油光、笔刷大小。
//
// 坐标约定：笔刷大小、笔迹、视图全部按原图像素；预览半径再乘当前缩放，
// 所以同一笔在不同缩放下结果一致，导出也走同一套算法。
(function (root) {
    'use strict'

    const CFG_KEY = 'picsee.retouch-cfg'
    const DEFAULTS = { strength: 35, texture: 65, chroma: 25, oil: 0, blobScale: 1 }
    // 斑块尺度三档 -> 相对 R_LARGE(5% 脸宽) 的倍率：小 = 只压细碎不均，大 = 连大片淡色沉也匀
    const BLOB_FACTORS = [0.6, 1, 1.6]
    const PRESETS = {
        natural: { name: '自然', strength: 35, texture: 65, chroma: 25, oil: 0 },
        standard: { name: '标准', strength: 58, texture: 55, chroma: 38, oil: 12 },
        fine: { name: '精致', strength: 78, texture: 45, chroma: 52, oil: 24 },
    }
    const BRUSH_MIN = 20
    const BRUSH_MAX = 1200

    let hook = null
    let active = false
    let enabled = false
    let starting = false
    let session = 0

    let canvas = null
    let overlay = null
    let bar = null
    let statusEl = null
    let undoEl = null, redoEl = null, resetEl = null, fitEl = null
    let cmpBtn = null, splitBtn = null, maskBtn = null
    let addBtn = null, protectBtn = null, healBtn = null, scanBtn = null
    let healSizeEl = null, blobEl = null
    let strengthEl = null, textureEl = null, chromaEl = null, oilEl = null
    let strengthVal = null, textureVal = null, chromaVal = null, oilVal = null
    let sizeEl = null, moreBtn = null, moreRow = null, detectStateEl = null
    let redetectBtn = null
    let presetBtns = []

    let source = null
    let W = 0, H = 0
    let gl = null
    let glTried = false
    let glWarned = false

    let params = Object.assign({}, DEFAULTS)
    let saved = false
    let touched = false
    let unsavedReported = false

    let faces = []
    let faceW = 0
    let faceBox = null
    let faceHintUntil = 0
    let faceHintTimer = 0
    let detecting = false

    let maskData = null
    let maskW = 0, maskH = 0
    let maskSrc = null
    let maskHasAny = false
    let maskDirty = null

    let strokes = []
    let history = []
    let redoStack = []
    const HISTORY_MAX = 40
    let paramEditActive = false

    let comparing = false
    let statusBeforeCompare = ''
    let split = false
    let splitX = 0.5
    let showMask = false
    let splitDrag = false

    let brushMode = 'add'
    let brushSize = 200
    let healSize = 36
    let altDown = false
    let spaceDown = false
    let cursor = null
    let stroke = null
    let lastPoint = null
    let panning = null

    // 点修：贴着原图的一层像素补丁。磨皮始终在「原图 + 补丁」上跑，
    // 所以修补用的一直是磨皮前的数据，不会被已经磨过的像素二次处理。
    let baseSource = null
    let healOps = []
    let healCanvas = null
    let healCtx = null
    let healing = false
    let healFlash = null
    let healFlashTimer = 0
    let spotScan = false
    let spotMarks = []

    let viewC = { centerX: 0, centerY: 0, scale: 0 }
    let view = null
    let viewKey = ''
    let viewAngleKey = 0
    let wholeView = true

    let framePending = false
    let needRender = false
    let saveBusy = false
    let moreOpen = false
    // 底图里已经合并过一次磨皮：切回磨皮时把强度归零，避免在已磨过的底图上再叠一层
    let committed = false

    const info = (msg) => { if (hook && hook.info) hook.info(msg) }
    const el = (id) => document.getElementById(id)
    const imgEl = () => document.getElementById('img-single')
    const clamp = (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v))

    // ===== 参数记忆 =====
    function loadCfg() {
        params = Object.assign({}, DEFAULTS)
        try {
            const o = JSON.parse(localStorage.getItem(CFG_KEY) || 'null')
            if (!o) return
            if (o.brushSize >= BRUSH_MIN && o.brushSize <= BRUSH_MAX) brushSize = o.brushSize
            for (const k of ['strength', 'texture', 'chroma', 'oil']) {
                const v = Number(o[k])
                if (isFinite(v)) params[k] = clamp(v, 0, 100)
            }
            if (o.healSize >= 8 && o.healSize <= 400) healSize = Math.round(o.healSize)
            const b = Number(o.blobScale)
            if (b === 0 || b === 1 || b === 2) params.blobScale = b
        } catch (e) { /* localStorage 不可用时忽略 */ }
    }

    function saveCfg() {
        try {
            localStorage.setItem(CFG_KEY, JSON.stringify({
                brushSize: Math.round(brushSize),
                healSize: Math.round(healSize),
                blobScale: params.blobScale,
                strength: Math.round(params.strength),
                texture: Math.round(params.texture),
                chroma: Math.round(params.chroma),
                oil: Math.round(params.oil),
            }))
        } catch (e) { /* 忽略 */ }
    }

    // ===== 视图 / 几何 =====
    function viewAngle() { return (hook && hook.angle ? hook.angle() : 0) * Math.PI / 2 }

    function stageArea() {
        return { x: 0, y: 0, w: Math.max(64, canvas.width), h: Math.max(64, canvas.height) }
    }

    function fitRectToStage(r, maxZoom) {
        if (!canvas) return
        const a = stageArea()
        const rw = Math.max(1, r.x1 - r.x0), rh = Math.max(1, r.y1 - r.y0)
        const ang = viewAngle()
        const odd = Math.round(ang / (Math.PI / 2)) % 2 !== 0
        const dw = odd ? rh : rw, dh = odd ? rw : rh
        let sc = Math.min(a.w / dw, a.h / dh)
        sc = Math.min(sc, maxZoom || Infinity)
        if (!(sc > 0) || !isFinite(sc)) sc = 1
        viewC.scale = sc
        const rcx = (r.x0 + r.x1) / 2, rcy = (r.y0 + r.y1) / 2
        const dx = (rcx - W / 2) * sc, dy = (rcy - H / 2) * sc
        const ca = Math.cos(ang), sa = Math.sin(ang)
        viewC.centerX = a.x + a.w / 2 - (dx * ca - dy * sa)
        viewC.centerY = a.y + a.h / 2 - (dx * sa + dy * ca)
    }

    function refitView() {
        if (!active || !W) return
        if (wholeView || !faceBox) {
            fitRectToStage({ x0: 0, y0: 0, x1: W, y1: H }, 1)
        } else {
            const fw = Math.max(1, faceBox.x1 - faceBox.x0)
            const fh = Math.max(1, faceBox.y1 - faceBox.y0)
            const pad = Math.max(fw, fh) * 0.05 + 10
            fitRectToStage({
                x0: Math.max(0, faceBox.x0 - pad),
                y0: Math.max(0, faceBox.y0 - pad),
                x1: Math.min(W, faceBox.x1 + pad),
                y1: Math.min(H, faceBox.y1 + pad),
            }, 2)
        }
        viewC.scale = Math.max(0.02, viewC.scale)
    }

    function computeView() {
        if (!canvas || !W || !H || !(viewC.scale > 0)) return null
        return {
            W, H,
            canvasW: canvas.width, canvasH: canvas.height,
            centerX: viewC.centerX, centerY: viewC.centerY,
            scale: viewC.scale, angle: viewAngle(),
            faceW: faceW,
        }
    }

    function viewSignature(v) {
        return [v.W, v.H, v.canvasW, v.canvasH,
            Math.round(v.centerX * 4), Math.round(v.centerY * 4),
            v.scale.toFixed(5), v.angle.toFixed(3), Math.round(v.faceW || 0)].join('|')
    }

    function resizeCanvases() {
        const vw = hook && hook.viewW ? hook.viewW() : 0
        const vh = hook && hook.viewH ? hook.viewH() : 0
        if (!(vw > 0 && vh > 0)) return false
        let changed = false
        if (canvas.width !== vw || canvas.height !== vh) {
            canvas.width = vw; canvas.height = vh
            changed = true
        }
        if (overlay.width !== vw || overlay.height !== vh) {
            overlay.width = vw; overlay.height = vh
            changed = true
        }
        if (changed) viewKey = ''
        return changed
    }

    function imageToScreen(px, py) {
        const sc = viewC.scale
        const dx = (px - W / 2) * sc, dy = (py - H / 2) * sc
        const ang = viewAngle()
        const cosA = Math.cos(ang), sinA = Math.sin(ang)
        return [viewC.centerX + dx * cosA - dy * sinA, viewC.centerY + dx * sinA + dy * cosA]
    }

    function overlayOffset() {
        const r = overlay.getBoundingClientRect()
        return { x: r.left, y: r.top }
    }

    function screenToImage(sx, sy) {
        const ang = viewAngle()
        const dx = sx - viewC.centerX, dy = sy - viewC.centerY
        const cosB = Math.cos(-ang), sinB = Math.sin(-ang)
        const lx = dx * cosB - dy * sinB
        const ly = dx * sinB + dy * cosB
        return { x: lx / viewC.scale + W / 2, y: ly / viewC.scale + H / 2 }
    }

    function imageFromScreen(sx, sy) {
        if (!(viewC.scale > 0)) return null
        const p = screenToImage(sx, sy)
        if (p.x < 0 || p.y < 0 || p.x > W || p.y > H) return null
        return p
    }

    function imageFromClient(clientX, clientY) {
        const o = overlayOffset()
        return imageFromScreen(clientX - o.x, clientY - o.y)
    }

    function clampViewCenter() {
        if (!canvas || !(viewC.scale > 0)) return
        const cw = canvas.width, ch = canvas.height
        const halfW = (W * viewC.scale) / 2, halfH = (H * viewC.scale) / 2
        const keep = 64
        const minX = keep - halfW, maxX = cw - keep + halfW
        const minY = keep - halfH, maxY = ch - keep + halfH
        viewC.centerX = minX > maxX ? cw / 2 : Math.max(minX, Math.min(maxX, viewC.centerX))
        viewC.centerY = minY > maxY ? ch / 2 : Math.max(minY, Math.min(maxY, viewC.centerY))
    }

    function panBy(dx, dy) {
        viewC.centerX += dx
        viewC.centerY += dy
        clampViewCenter()
        needRender = true
        scheduleFrame()
    }

    function wholeFitScale() {
        if (!canvas) return 1
        const a = stageArea()
        const odd = Math.round(viewAngle() / (Math.PI / 2)) % 2 !== 0
        const dw = odd ? H : W, dh = odd ? W : H
        return Math.min(a.w / Math.max(1, dw), a.h / Math.max(1, dh), 1)
    }

    function zoomAt(clientX, clientY, factor) {
        if (!canvas || !(viewC.scale > 0)) return
        const o = overlayOffset()
        const sx = clientX - o.x, sy = clientY - o.y
        const before = screenToImage(sx, sy)
        const minSc = Math.max(0.02, wholeFitScale() * 0.4)
        viewC.scale = Math.max(minSc, Math.min(16, viewC.scale * factor))
        if (wholeView) {
            wholeView = false
            updateButtons()
        }
        const p = imageToScreen(before.x, before.y)
        viewC.centerX += sx - p[0]
        viewC.centerY += sy - p[1]
        clampViewCenter()
        needRender = true
        scheduleFrame()
    }

    // ===== 蒙版 =====
    function anyMask(data) {
        if (!data) return false
        for (let i = 0; i < data.length; i++) if (data[i] > 8) return true
        return false
    }

    function rebuildMask() {
        if (!source || !root.SkinMask) return
        const m = root.SkinMask.build({
            source: source,
            faces: faces,
            width: W,
            height: H,
            strokes: strokes,
            maxEdge: root.SkinMask.MASK_MAX,
        })
        maskData = m.data
        maskW = m.width
        maskH = m.height
        maskSrc = m.src
        maskHasAny = anyMask(maskData)
        maskDirty = null
        if (gl) gl.uploadMask(maskData, maskW, maskH, null)
        needRender = true
        updateButtons()
    }

    function mergeRect(a, b) {
        if (!b) return a
        if (!a) return { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }
        return {
            x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0),
            x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1),
        }
    }

    // ===== 渲染 =====
    function ensureRenderer() {
        if (glTried) return !!gl
        glTried = true
        if (!root.RetouchGL) return false
        try { gl = root.RetouchGL.create(canvas) } catch (e) { gl = null }
        return !!gl
    }

    function renderFull() {
        if (!active || !source || !gl) return
        const v = computeView()
        if (!v) return
        view = v
        viewKey = viewSignature(v)
        const p = {
            strength: params.strength / 100,
            texture: params.texture / 100,
            chroma: params.chroma / 100,
            oil: params.oil / 100,
            blobScale: BLOB_FACTORS[params.blobScale | 0] || 1,
            identity: comparing,
            showMask: showMask,
            split: split,
            splitX: splitX,
        }
        const ok = gl.render(source, view, p)
        if (!ok && !glWarned) {
            glWarned = true
            info('磨皮预览失败：当前显卡 / 驱动可能不支持所需的 WebGL2 特性')
        }
        drawOverlay()
    }

    function scheduleFrame() {
        if (framePending) return
        framePending = true
        requestAnimationFrame(() => {
            framePending = false
            flush()
        })
    }

    function flush() {
        if (!active) return
        if (maskDirty && gl && maskData) {
            gl.uploadMask(maskData, maskW, maskH, maskDirty)
            maskDirty = null
            needRender = true
        }
        const v = computeView()
        if (!v) return
        const sig = viewSignature(v)
        if (sig !== viewKey || needRender) {
            needRender = false
            renderFull()
        } else {
            drawOverlay()
        }
    }

    function drawOverlay() {
        if (!overlay || !view) return
        const ctx = overlay.getContext('2d')
        const vw = overlay.width, vh = overlay.height
        ctx.clearRect(0, 0, vw, vh)

        // 分屏对比线
        if (split && !comparing) {
            const x = Math.round(splitX * vw)
            ctx.save()
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
            ctx.lineWidth = 3
            ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, vh); ctx.stroke()
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)'
            ctx.lineWidth = 1
            ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, vh); ctx.stroke()
            ctx.restore()
        }

        // 识别结果提示框（短暂显示，之后不再挡画面）
        if (faces.length && performance.now() < faceHintUntil) {
            ctx.save()
            ctx.strokeStyle = 'rgba(120, 255, 160, 0.85)'
            ctx.lineWidth = 1
            ctx.setLineDash([5, 4])
            for (const f of faces) {
                const b = f.box
                if (!b) continue
                const pts = [[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]]
                    .map((q) => imageToScreen(q[0], q[1]))
                ctx.beginPath()
                ctx.moveTo(pts[0][0], pts[0][1])
                for (let i = 1; i < 4; i++) ctx.lineTo(pts[i][0], pts[i][1])
                ctx.closePath()
                ctx.stroke()
            }
            ctx.restore()
        }

        // 查斑标记
        if (spotScan && spotMarks.length) {
            ctx.save()
            ctx.strokeStyle = 'rgba(255, 82, 82, 0.95)'
            ctx.lineWidth = 3
            ctx.beginPath()
            for (const m of spotMarks) {
                const s = imageToScreen(m.x, m.y)
                const rr = Math.max(4, m.r * viewC.scale)
                ctx.moveTo(s[0] + rr, s[1])
                ctx.arc(s[0], s[1], rr, 0, Math.PI * 2)
            }
            ctx.stroke()
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)'
            ctx.lineWidth = 1
            ctx.stroke()
            ctx.restore()
        }

        // 点修后的范围提示（短暂闪一下，确认修了哪块）
        if (healFlash) {
            if (performance.now() < healFlash.until) {
                const s = imageToScreen(healFlash.cx, healFlash.cy)
                const rr = Math.max(6, healFlash.r * viewC.scale)
                ctx.save()
                ctx.strokeStyle = 'rgba(120, 180, 255, 0.95)'
                ctx.lineWidth = 3
                ctx.beginPath()
                ctx.arc(s[0], s[1], rr, 0, Math.PI * 2)
                ctx.stroke()
                ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)'
                ctx.lineWidth = 1
                ctx.stroke()
                ctx.restore()
            } else {
                healFlash = null
            }
        }

        // 笔刷圈（分屏对比时鼠标只用来拖分界线，不再显示补涂 / 恢复笔刷）
        if (cursor && !comparing && !panning && !split) {
            const radius = Math.max(2, (activeBrushSize() / 2) * viewC.scale)
            const effectiveMode = brushMode === 'heal'
                ? 'heal'
                : (altDown ? (brushMode === 'add' ? 'protect' : 'add') : brushMode)
            const color = effectiveMode === 'protect'
                ? 'rgba(255, 84, 84, 0.95)'
                : (effectiveMode === 'heal'
                    ? 'rgba(120, 180, 255, 0.95)'
                    : 'rgba(120, 255, 160, 0.95)')
            ctx.save()
            ctx.beginPath()
            ctx.arc(cursor.x, cursor.y, radius, 0, Math.PI * 2)
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
            ctx.lineWidth = 3
            ctx.stroke()
            ctx.beginPath()
            ctx.arc(cursor.x, cursor.y, radius, 0, Math.PI * 2)
            ctx.strokeStyle = color
            ctx.lineWidth = 1
            ctx.stroke()
            ctx.beginPath()
            ctx.moveTo(cursor.x - 3, cursor.y); ctx.lineTo(cursor.x + 3, cursor.y)
            ctx.moveTo(cursor.x, cursor.y - 3); ctx.lineTo(cursor.x, cursor.y + 3)
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)'
            ctx.stroke()
            ctx.restore()
        }
    }

    // ===== 对比 =====
    function setComparing(on) {
        const next = !!on && active
        if (comparing === next) return
        comparing = next
        if (cmpBtn) cmpBtn.classList.toggle('on', next)
        if (next) {
            statusBeforeCompare = statusEl ? statusEl.textContent : ''
            setStatus('对比原图：按住时显示磨皮前的样子，松开回到当前效果')
        } else {
            if (statusBeforeCompare) setStatus(statusBeforeCompare)
            statusBeforeCompare = ''
        }
        needRender = true
        scheduleFrame()
    }

    // ===== 笔刷 =====
    function setBrushMode(mode) {
        brushMode = mode === 'protect' ? 'protect' : (mode === 'heal' ? 'heal' : 'add')
        if (brushMode === 'add') {
            setStatus('补涂：在皮肤上涂，只把颜色接近的像素加进磨皮范围')
        } else if (brushMode === 'protect') {
            setStatus('恢复：涂出不想磨的地方（头发、痣、衣领、背景），这块保持原样')
        } else {
            setStatus('修复：在斑点上点一下，自动圈范围并做内容填充；[ / ] 调范围')
        }
        updateButtons()
        scheduleFrame()
    }

    function activeBrushSize() {
        return brushMode === 'heal' ? healSize : brushSize
    }

    function setBrushSize(px) {
        if (brushMode === 'heal') {
            const next = clamp(Math.round(px), 8, 400)
            if (Math.abs(next - healSize) < 0.01) return
            healSize = next
            if (healSizeEl) healSizeEl.value = next
            saveCfg()
            setStatus('修复范围 ' + next + ' px')
            scheduleFrame()
            return
        }
        const next = clamp(px, BRUSH_MIN, BRUSH_MAX)
        if (Math.abs(next - brushSize) < 0.01) return
        brushSize = next
        if (sizeEl) sizeEl.value = Math.round(brushSize)
        saveCfg()
        setStatus('笔刷 ' + Math.round(brushSize) + ' px')
        scheduleFrame()
    }

    function blendModeForStroke() {
        if (!altDown) return brushMode
        return brushMode === 'add' ? 'protect' : 'add'
    }

    function applyStrokePoint(px, py) {
        if (!stroke || !maskData || !maskSrc) return
        const sx = maskW / W, sy = maskH / H
        const r = root.SkinMask.applyDab(maskData, maskW, maskH, maskSrc, stroke, px, py, sx, sy)
        if (!r) return
        maskDirty = mergeRect(maskDirty, r)
        maskHasAny = true
        touched = true
        saved = false
        notifyUnsaved()
        needRender = true
        scheduleFrame()
    }

    function addStrokePoint(px, py) {
        if (!stroke) return
        stroke.points.push({ x: px, y: py })
        applyStrokePoint(px, py)
        lastPoint = { x: px, y: py }
    }

    function moveStroke(px, py) {
        if (!stroke) return
        if (!lastPoint) {
            addStrokePoint(px, py)
            return
        }
        const dx = px - lastPoint.x, dy = py - lastPoint.y
        const dist = Math.sqrt(dx * dx + dy * dy)
        const spacing = Math.max(1, brushSize * 0.12)
        if (dist < spacing) return
        const steps = Math.floor(dist / spacing)
        const ux = dx / dist, uy = dy / dist
        let cx = lastPoint.x, cy = lastPoint.y
        for (let k = 0; k < steps; k++) {
            cx += ux * spacing
            cy += uy * spacing
            stroke.points.push({ x: cx, y: cy })
            applyStrokePoint(cx, cy)
        }
        lastPoint = { x: cx, y: cy }
    }

    function beginStroke(clientX, clientY) {
        const p = imageFromClient(clientX, clientY)
        if (!p) return false
        const mode = blendModeForStroke()
        pushHistory()
        let ref = null
        if (mode === 'add' && maskSrc) {
            const sx = maskW / W, sy = maskH / H
            const sampleR = Math.max(2, Math.min(12, brushSize * Math.min(sx, sy) * 0.06))
            ref = root.SkinMask.sampleColor(maskSrc, p.x * sx, p.y * sy, sampleR)
        }
        stroke = { mode: mode, size: brushSize, ref: ref, points: [] }
        strokes.push(stroke)
        lastPoint = null
        addStrokePoint(p.x, p.y)
        touched = true
        saved = false
        notifyUnsaved()
        updateButtons()
        return true
    }

    function endStroke() {
        if (!stroke) return
        stroke = null
        lastPoint = null
        needRender = true
        updateButtons()
        scheduleFrame()
    }

    // ===== 点修：区域生长 + 内容填充 =====
    //
    // 永远基于「磨皮前的原图」(baseSource) 修补：
    //   预览是屏幕分辨率、而且是参数化渲染出来的像素，从它取纹理等于先缩图再修补，
    //   下次拖滑块时还会被二次处理。这里只在原图上贴小补丁，磨皮再跑在合成后的底图上。

    function canvasCtx(cv) {
        return cv.getContext('2d', { willReadFrequently: true })
    }

    function linOf(v) {
        v /= 255
        return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
    }

    // 单通道盒模糊（前缀和，O(N)）
    function boxBlurF(src, w, h, r) {
        if (r < 1) return src.slice()
        const tmp = new Float32Array(src.length)
        const out = new Float32Array(src.length)
        const pre = new Float64Array(Math.max(w, h) + 1)
        for (let y = 0; y < h; y++) {
            const row = y * w
            pre[0] = 0
            for (let x = 0; x < w; x++) pre[x + 1] = pre[x] + src[row + x]
            for (let x = 0; x < w; x++) {
                const a = Math.max(0, x - r), b = Math.min(w - 1, x + r)
                tmp[row + x] = (pre[b + 1] - pre[a]) / (b - a + 1)
            }
        }
        for (let x = 0; x < w; x++) {
            pre[0] = 0
            for (let y = 0; y < h; y++) pre[y + 1] = pre[y] + tmp[y * w + x]
            for (let y = 0; y < h; y++) {
                const a = Math.max(0, y - r), b = Math.min(h - 1, y + r)
                out[y * w + x] = (pre[b + 1] - pre[a]) / (b - a + 1)
            }
        }
        return out
    }

    function dilateHole(hole, w, h, r) {
        const src = hole.slice()
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                if (!src[y * w + x]) continue
                for (let oy = -r; oy <= r; oy++) {
                    const ny = y + oy
                    if (ny < 0 || ny >= h) continue
                    for (let ox = -r; ox <= r; ox++) {
                        const nx = x + ox
                        if (nx < 0 || nx >= w) continue
                        hole[ny * w + nx] = 1
                    }
                }
            }
        }
    }

    function asBytes(v) {
        if (!v) return null
        if (v instanceof Uint8Array) return v
        if (v instanceof ArrayBuffer) return new Uint8Array(v)
        if (v.type === 'Buffer' && Array.isArray(v.data)) return new Uint8Array(v.data)
        if (Array.isArray(v)) return new Uint8Array(v)
        return null
    }

    function ensureHealCanvas() {
        if (healCanvas || !baseSource) return
        healCanvas = document.createElement('canvas')
        healCanvas.width = W
        healCanvas.height = H
        healCtx = canvasCtx(healCanvas)
    }

    // 用「原图 + 已有点修补丁」重建底图；没有补丁就直接用原图（省一份全图内存）
    function rebuildHeal() {
        if (!baseSource) return
        if (!healOps.length) {
            healCanvas = null
            healCtx = null
            source = baseSource
            if (gl) gl.invalidateSource()
            return
        }
        ensureHealCanvas()
        if (!healCanvas) return
        healCtx.clearRect(0, 0, W, H)
        healCtx.drawImage(baseSource, 0, 0)
        for (const op of healOps) healCtx.drawImage(op.canvas, op.x, op.y)
        source = healCanvas
        if (gl) gl.invalidateSource()
    }

    // 内容填充不可用时的降级：用孔洞外圈的肤色均值填平 + 4px 羽化
    function fallbackPatch(d, rw, rh, hole) {
        let sr = 0, sg = 0, sb = 0, n = 0
        for (let i = 0; i < rw * rh; i++) {
            const o = i * 4
            const x = i % rw, y = (i / rw) | 0
            if (hole[i]) continue
            let near = false
            for (let oy = -3; oy <= 3 && !near; oy++) {
                for (let ox = -3; ox <= 3; ox++) {
                    const nx = x + ox, ny = y + oy
                    if (nx < 0 || ny < 0 || nx >= rw || ny >= rh) continue
                    if (hole[ny * rw + nx]) { near = true; break }
                }
            }
            if (!near) continue
            sr += d[o]; sg += d[o + 1]; sb += d[o + 2]; n++
        }
        if (!n) return null
        const R = sr / n, G = sg / n, B = sb / n
        const out = new Uint8ClampedArray(d)
        // 到孔洞边界的距离，用来羽化
        for (let i = 0; i < rw * rh; i++) {
            if (!hole[i]) continue
            const x = i % rw, y = (i / rw) | 0
            let dist = 4
            for (let oy = -4; oy <= 4 && dist > 0; oy++) {
                for (let ox = -4; ox <= 4; ox++) {
                    const nx = x + ox, ny = y + oy
                    if (nx < 0 || ny < 0 || nx >= rw || ny >= rh) continue
                    if (hole[ny * rw + nx]) continue
                    const dd = Math.max(Math.abs(ox), Math.abs(oy))
                    if (dd < dist) dist = dd
                }
            }
            const w = clamp(dist / 4, 0, 1)
            const o = i * 4
            out[o] = d[o] * (1 - w) + R * w
            out[o + 1] = d[o + 1] * (1 - w) + G * w
            out[o + 2] = d[o + 2] * (1 - w) + B * w
            out[o + 3] = 255
        }
        return new ImageData(out, rw, rh)
    }

    // 从点击点生长出斑点的实际范围，再用原生 PatchMatch 修补
    async function buildHealPatch(cx, cy) {
        if (!source) return null
        const ctx = canvasCtx(source)
        const seedR = Math.max(4, healSize / 2)
        const half = Math.min(400, Math.max(64, Math.round(healSize * 4)))
        const wx0 = Math.max(0, Math.floor(cx - half))
        const wy0 = Math.max(0, Math.floor(cy - half))
        const wx1 = Math.min(W, Math.ceil(cx + half))
        const wy1 = Math.min(H, Math.ceil(cy + half))
        const ww = wx1 - wx0, wh = wy1 - wy0
        if (ww < 6 || wh < 6) return null

        const img = ctx.getImageData(wx0, wy0, ww, wh)
        const d = img.data
        const n = ww * wh
        const L = new Float32Array(n)
        const CB = new Float32Array(n)
        const CR = new Float32Array(n)
        for (let i = 0; i < n; i++) {
            const o = i * 4
            const r = d[o] / 255, g = d[o + 1] / 255, b = d[o + 2] / 255
            L[i] = 0.2126 * linOf(d[o]) + 0.7152 * linOf(d[o + 1]) + 0.0722 * linOf(d[o + 2])
            CB[i] = 0.5 - 0.168736 * r - 0.331264 * g + 0.5 * b
            CR[i] = 0.5 + 0.5 * r - 0.418688 * g - 0.081312 * b
        }
        const base = boxBlurF(L, ww, wh, Math.max(1, Math.round(seedR * 0.6)))

        const sx = clamp(Math.round(cx - wx0), 0, ww - 1)
        const sy = clamp(Math.round(cy - wy0), 0, wh - 1)
        const si = sy * ww + sx
        const seedOut = Math.abs(L[si] - Math.max(base[si], 0.02)) / Math.max(base[si], 0.02)

        const hole = new Uint8Array(n)
        let count = 0
        let bx0 = ww, by0 = wh, bx1 = -1, by1 = -1
        const put = (i, px, py) => {
            hole[i] = 1
            count++
            if (px < bx0) bx0 = px
            if (px > bx1) bx1 = px
            if (py < by0) by0 = py
            if (py > by1) by1 = py
        }

        if (seedOut > 0.05) {
            const maxR = seedR * 1.8
            const maxR2 = maxR * maxR
            const seen = new Uint8Array(n)
            const stack = [si]
            seen[si] = 1
            const cbS = CB[si], crS = CR[si]
            while (stack.length) {
                const i = stack.pop()
                const px = i % ww
                const py = (i / ww) | 0
                const dx = px - sx, dy = py - sy
                if (dx * dx + dy * dy > maxR2) continue
                const bl = Math.max(base[i], 0.02)
                if (Math.abs(L[i] - bl) / bl < 0.045) continue
                const dcb = CB[i] - cbS, dcr = CR[i] - crS
                if (dcb * dcb + dcr * dcr > 0.0072) continue
                put(i, px, py)
                for (let oy = -1; oy <= 1; oy++) {
                    const ny = py + oy
                    if (ny < 0 || ny >= wh) continue
                    for (let ox = -1; ox <= 1; ox++) {
                        const nx = px + ox
                        if (nx < 0 || nx >= ww) continue
                        const j = ny * ww + nx
                        if (seen[j]) continue
                        seen[j] = 1
                        stack.push(j)
                    }
                }
            }
        }

        // 生长失败（点在全平皮肤上）或明显泄漏 -> 退回固定圆
        const full = Math.PI * seedR * seedR
        if (count < 5 || count > full * 2.6) {
            hole.fill(0)
            count = 0
            bx0 = ww; by0 = wh; bx1 = -1; by1 = -1
            const r2 = seedR * seedR
            const y0 = Math.max(0, Math.floor(sy - seedR))
            const y1 = Math.min(wh - 1, Math.ceil(sy + seedR))
            const x0 = Math.max(0, Math.floor(sx - seedR))
            const x1 = Math.min(ww - 1, Math.ceil(sx + seedR))
            for (let py = y0; py <= y1; py++) {
                for (let px = x0; px <= x1; px++) {
                    const dx = px - sx, dy = py - sy
                    if (dx * dx + dy * dy > r2) continue
                    put(py * ww + px, px, py)
                }
            }
        }
        if (!count) return null

        // 孔洞外扩 1px，盖住斑点边缘的过渡色
        dilateHole(hole, ww, wh, 1)

        // ROI 要比孔洞大一圈：PatchMatch 需要干净皮肤的候选补丁，给太少一定糊
        const holeW = bx1 - bx0 + 1, holeH = by1 - by0 + 1
        const pad = Math.max(24, Math.round(Math.max(holeW, holeH) * 1.6))
        const rx0 = Math.max(0, bx0 - pad)
        const ry0 = Math.max(0, by0 - pad)
        const rx1 = Math.min(ww, bx1 + 1 + pad)
        const ry1 = Math.min(wh, by1 + 1 + pad)
        const rw = rx1 - rx0, rh = ry1 - ry0

        const roiData = new Uint8ClampedArray(rw * rh * 4)
        const mask = new Uint8Array(rw * rh)
        for (let y = 0; y < rh; y++) {
            for (let x = 0; x < rw; x++) {
                const si2 = (y + ry0) * ww + (x + rx0)
                const di = (y * rw + x) * 4
                roiData[di] = d[si2 * 4]
                roiData[di + 1] = d[si2 * 4 + 1]
                roiData[di + 2] = d[si2 * 4 + 2]
                roiData[di + 3] = 255
                mask[y * rw + x] = hole[si2] ? 1 : 0
            }
        }
        const rgba = new Uint8Array(roiData.buffer)

        const rect = { x: wx0 + rx0, y: wy0 + ry0, w: rw, h: rh }
        const patchCv = document.createElement('canvas')
        patchCv.width = rw
        patchCv.height = rh
        const pctx = canvasCtx(patchCv)
        let fallback = false

        let ok = false
        if (hook && hook.invoke) {
            try {
                const res = await hook.invoke({
                    type: 'inpaint-run',
                    width: rw,
                    height: rh,
                    rgba: rgba,
                    mask: mask,
                    options: {
                        patch: Math.max(holeW, holeH) < 24 ? 7 : 9,
                        iterations: 6,
                        feather: 3,
                        colorAdapt: true,
                    },
                })
                if (res && res.ok) {
                    const bytes = asBytes(res.data)
                    if (bytes && bytes.length >= rw * rh * 4) {
                        pctx.putImageData(new ImageData(
                            new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, rw * rh * 4),
                            rw, rh), 0, 0)
                        ok = true
                    }
                }
            } catch (e) { ok = false }
        }

        if (!ok) {
            const fb = fallbackPatch(roiData, rw, rh, mask)
            if (!fb) return null
            pctx.putImageData(fb, 0, 0)
            fallback = true
        }

        return {
            x: rect.x, y: rect.y, w: rw, h: rh,
            canvas: patchCv,
            fallback: fallback,
        }
    }

    function showHealFlash(op) {
        healFlash = {
            cx: op.x + op.w / 2,
            cy: op.y + op.h / 2,
            r: Math.max(op.w, op.h) * 0.5,
            until: performance.now() + 340,
        }
        if (healFlashTimer) clearTimeout(healFlashTimer)
        healFlashTimer = setTimeout(() => {
            healFlashTimer = 0
            if (active) scheduleFrame()
        }, 380)
    }

    async function healAt(px, py) {
        if (!active || !enabled || healing) return
        healing = true
        const my = session
        setStatus('正在修复…')
        try {
            const op = await buildHealPatch(px, py)
            if (!active || session !== my) return
            if (!op) {
                setStatus('这里没找到斑点：可以调大「修复」范围，或用「内容填充」')
                return
            }
            pushHistory()
            healOps.push(op)
            rebuildHeal()
            touched = true
            saved = false
            notifyUnsaved()
            showHealFlash(op)
            needRender = true
            scheduleFrame()
            setStatus(op.fallback
                ? '内容填充插件不可用，已用简化方式修平这一处'
                : '已修复一处（Ctrl+Z 可撤销）')
        } catch (e) {
            setStatus('点修失败：' + ((e && e.message) || '未知错误'))
        } finally {
            healing = false
            if (active) scheduleFrame()
        }
    }

    // ===== 查斑：标出自动判定为斑点的位置 =====
    function scanSpots() {
        spotMarks = []
        if (!maskSrc || !maskData) return 0
        const w = maskSrc.width, h = maskSrc.height
        const d = maskSrc.data
        const n = w * h
        if (!n) return 0
        const L = new Float32Array(n)
        for (let i = 0; i < n; i++) {
            const o = i * 4
            L[i] = 0.2126 * linOf(d[o]) + 0.7152 * linOf(d[o + 1]) + 0.0722 * linOf(d[o + 2])
        }
        const scale = w / Math.max(1, W)
        const r = Math.max(2, Math.round(
            (faceW || Math.min(W, H) * 0.5) * 0.006 * scale))
        const base = boxBlurF(L, w, h, r)
        const seen = new Uint8Array(n)
        const sxs = W / w, sys = H / h
        const isSpot = (i) => {
            if (seen[i] || maskData[i] < 128) return false
            const bl = Math.max(base[i], 0.02)
            return Math.abs(L[i] - bl) / bl > 0.09
        }
        for (let i = 0; i < n; i++) {
            if (!isSpot(i)) continue
            let cnt = 0, sumX = 0, sumY = 0
            let minX = i % w, maxX = minX, minY = (i / w) | 0, maxY = minY
            const stack = [i]
            seen[i] = 1
            while (stack.length) {
                const j = stack.pop()
                cnt++
                const jx = j % w, jy = (j / w) | 0
                sumX += jx; sumY += jy
                if (jx < minX) minX = jx
                if (jx > maxX) maxX = jx
                if (jy < minY) minY = jy
                if (jy > maxY) maxY = jy
                for (let oy = -1; oy <= 1; oy++) {
                    const ny = jy + oy
                    if (ny < 0 || ny >= h) continue
                    for (let ox = -1; ox <= 1; ox++) {
                        const nx = jx + ox
                        if (nx < 0 || nx >= w) continue
                        const k = ny * w + nx
                        if (!isSpot(k)) continue
                        seen[k] = 1
                        stack.push(k)
                    }
                }
            }
            const bw = maxX - minX + 1, bh = maxY - minY + 1
            if (cnt >= 2 && cnt <= 1200 && bw <= r * 4 && bh <= r * 4) {
                spotMarks.push({
                    x: (sumX / cnt) * sxs,
                    y: (sumY / cnt) * sys,
                    r: Math.max(5, Math.max(bw, bh) * sxs * 0.8),
                })
                if (spotMarks.length >= 300) break
            }
        }
        return spotMarks.length
    }

    function toggleScan() {
        spotScan = !spotScan
        if (spotScan) {
            const cnt = scanSpots()
            setStatus(cnt
                ? ('标出 ' + cnt + ' 处斑点：用「修复」逐个点掉，或直接看磨皮效果')
                : '没找到明显斑点（点不明显的可以用「修复」手动点）')
        } else {
            spotMarks = []
            setStatus('已关闭斑点标记')
        }
        updateButtons()
        scheduleFrame()
    }

    // ===== 历史 =====
    function snapshot() {
        return {
            params: Object.assign({}, params),
            strokes: strokes.slice(),
            heals: healOps.slice(),
        }
    }

    function pushHistory() {
        history.push(snapshot())
        if (history.length > HISTORY_MAX) history.shift()
        redoStack.length = 0
        updateButtons()
    }

    function restoreState(s) {
        if (!s) return
        params = Object.assign({}, DEFAULTS, s.params)
        strokes = s.strokes.slice()
        healOps = (s.heals || []).slice()
        rebuildHeal()
        touched = true
        saved = false
        notifyUnsaved()
        syncUi()
        rebuildMask()
        needRender = true
        scheduleFrame()
    }

    function undo() {
        if (!active) return
        if (stroke) endStroke()
        if (!history.length) { info('没有可撤销的磨皮操作'); return }
        redoStack.push(snapshot())
        restoreState(history.pop())
        info('已撤销一步')
    }

    function redo() {
        if (!active) return
        if (stroke) endStroke()
        if (!redoStack.length) { info('没有可重做的磨皮操作'); return }
        history.push(snapshot())
        restoreState(redoStack.pop())
        info('已重做一步')
    }

    // ===== 检测 =====
    function clearFaceHintTimer() {
        if (faceHintTimer) { clearTimeout(faceHintTimer); faceHintTimer = 0 }
    }

    function showFaceHint() {
        faceHintUntil = performance.now() + 2200
        clearFaceHintTimer()
        faceHintTimer = setTimeout(() => {
            faceHintTimer = 0
            if (active) scheduleFrame()
        }, 2300)
    }

    async function detectFacesAsync() {
        if (!active || !source || detecting) return
        const my = session
        detecting = true
        setStatus('正在识别人脸…')
        let list = []
        if (!root.FaceLiquify || !root.FaceLiquify.isSupported()) {
            setStatus('当前设备不支持人脸识别：请用「补涂」涂抹皮肤')
        } else {
            try {
                list = await root.FaceLiquify.detectAll(source, (msg) => {
                    if (active && session === my) setStatus(msg)
                })
                if (!active || session !== my) return
            } catch (e) {
                if (active && session === my) {
                    setStatus('人脸识别失败：' + ((e && e.message) || '未知错误') + '，可用补涂笔刷')
                }
                list = []
            }
        }
        if (!active || session !== my) return
        detecting = false
        faces = Array.isArray(list) ? list : []
        faceW = 0
        faceBox = null
        for (const f of faces) {
            if (!f) continue
            if (f.faceW > faceW) faceW = f.faceW
            if (!faceBox) faceBox = f.box
        }
        rebuildMask()
        if (faces.length) {
            const effective = maskHasAny && (params.strength > 0 || params.chroma > 0 || params.oil > 0)
            touched = touched || effective
            saved = false
            wholeView = false
            viewKey = ''
            refitView()
            showFaceHint()
            setStatus(committed
                ? '上次磨皮已合并到底图 · 继续加效果请拖「磨皮」'
                : '已识别 ' + faces.length + ' 张人脸 · 拖「磨皮」调整强度 · 按住 \\ 对比原图')
        } else {
            wholeView = true
            viewKey = ''
            refitView()
            setStatus('未检测到人脸：用「补涂」涂抹皮肤；「恢复」把头发 / 衣领涂回原样')
        }
        if (detectStateEl) {
            detectStateEl.textContent = faces.length ? ('已识别 ' + faces.length + ' 张人脸') : '未识别到人脸'
        }
        updateButtons()
        needRender = true
        scheduleFrame()
    }

    // ===== 状态 / 按钮 =====
    function setStatus(msg) {
        if (statusEl) {
            statusEl.textContent = msg
            statusEl.title = msg
            if (active) requestAnimationFrame(updateBarMetrics)
        }
    }

    function notifyUnsaved() {
        const dirty = !!(active && touched)
        if (dirty === unsavedReported) return
        unsavedReported = dirty
        if (!hook || !hook.invoke) return
        try {
            const r = hook.invoke({ type: 'inpaint-unsaved', unsaved: dirty })
            if (r && typeof r.catch === 'function') r.catch(() => { /* 忽略 */ })
        } catch (e) { /* 忽略 */ }
    }

    function hasEffect() {
        return !!(active && maskHasAny &&
            (params.strength > 0 || params.chroma > 0 || params.oil > 0))
    }

    function currentPreset() {
        for (const id in PRESETS) {
            const p = PRESETS[id]
            if (Math.abs(p.strength - params.strength) < 0.5 &&
                Math.abs(p.texture - params.texture) < 0.5 &&
                Math.abs(p.chroma - params.chroma) < 0.5 &&
                Math.abs(p.oil - params.oil) < 0.5) return id
        }
        return ''
    }

    function syncUi() {
        const pairs = [
            [strengthEl, strengthVal, 'strength'],
            [textureEl, textureVal, 'texture'],
            [chromaEl, chromaVal, 'chroma'],
            [oilEl, oilVal, 'oil'],
        ]
        for (const [node, valNode, key] of pairs) {
            if (node) node.value = Math.round(params[key])
            if (valNode) valNode.textContent = Math.round(params[key])
        }
        if (sizeEl) sizeEl.value = Math.round(brushSize)
        if (healSizeEl) healSizeEl.value = Math.round(healSize)
        if (blobEl) blobEl.value = String((params.blobScale | 0) % 3)
        const cur = currentPreset()
        for (const b of presetBtns) b.classList.toggle('on', b.dataset.preset === cur)
        updateButtons()
    }

    function updateButtons() {
        if (undoEl) undoEl.disabled = !history.length
        if (redoEl) redoEl.disabled = !redoStack.length
        if (resetEl) resetEl.disabled = !hasEffect() && !strokes.length
        if (fitEl) {
            fitEl.classList.toggle('on', wholeView)
            fitEl.title = wholeView ? '回到面部 / 当前区域' : '缩小到整张图，检查整体效果（0）'
        }
        if (splitBtn) {
            splitBtn.classList.toggle('on', split)
            splitBtn.setAttribute('aria-pressed', split ? 'true' : 'false')
        }
        if (maskBtn) {
            maskBtn.classList.toggle('on', showMask)
            maskBtn.setAttribute('aria-pressed', showMask ? 'true' : 'false')
        }
        if (addBtn) {
            addBtn.classList.toggle('on', brushMode === 'add')
            addBtn.setAttribute('aria-pressed', brushMode === 'add' ? 'true' : 'false')
        }
        if (protectBtn) {
            protectBtn.classList.toggle('on', brushMode === 'protect')
            protectBtn.setAttribute('aria-pressed', brushMode === 'protect' ? 'true' : 'false')
        }
        if (healBtn) {
            healBtn.classList.toggle('on', brushMode === 'heal')
            healBtn.setAttribute('aria-pressed', brushMode === 'heal' ? 'true' : 'false')
        }
        if (scanBtn) {
            scanBtn.classList.toggle('on', spotScan)
            scanBtn.setAttribute('aria-pressed', spotScan ? 'true' : 'false')
        }
    }

    function applyPreset(id) {
        const p = PRESETS[id]
        if (!p) return
        pushHistory()
        params = Object.assign({}, params, {
            strength: p.strength, texture: p.texture, chroma: p.chroma, oil: p.oil,
        })
        touched = touched || maskHasAny
        saved = false
        notifyUnsaved()
        syncUi()
        saveCfg()
        needRender = true
        scheduleFrame()
        setStatus('预设：' + p.name)
    }

    function resetAll() {
        pushHistory()
        params = Object.assign({}, DEFAULTS)
        strokes = []
        touched = false
        saved = false
        rebuildMask()
        touched = maskHasAny
        notifyUnsaved()
        syncUi()
        saveCfg()
        updateButtons()
        needRender = true
        scheduleFrame()
        info(maskHasAny ? '已恢复自然预设，并清空手绘范围' : '已全部还原')
    }

    function toggleWholeView() {
        if (!active) return
        wholeView = !wholeView
        viewKey = ''
        refitView()
        updateButtons()
        needRender = true
        scheduleFrame()
    }

    // ===== 指针 =====
    function onPointerDown(e) {
        if (!active || !enabled) return
        if (e.button === 1 || (e.button === 0 && (spaceDown || panning))) {
            e.preventDefault()
            panning = { x: e.clientX, y: e.clientY }
            if (overlay) overlay.style.cursor = 'grabbing'
            try { overlay.setPointerCapture(e.pointerId) } catch (er) { /* 忽略 */ }
            return
        }
        if (e.button !== 0) return
        if (comparing) return
        e.preventDefault()
        try { overlay.setPointerCapture(e.pointerId) } catch (er) { /* 忽略 */ }

        if (split) {
            const r = overlay.getBoundingClientRect()
            const x = e.clientX - r.left
            if (Math.abs(x - splitX * overlay.width) <= 12) {
                splitDrag = true
                overlay.style.cursor = 'ew-resize'
                return
            }
            // 分屏对比时只调分界线：不画补涂 / 恢复，避免误改蒙版
            return
        }
        if (brushMode === 'heal') {
            const p = imageFromClient(e.clientX, e.clientY)
            if (p) healAt(p.x, p.y)
            return
        }
        beginStroke(e.clientX, e.clientY)
    }

    function onPointerMove(e) {
        if (!active || !enabled) return
        const cr = overlay.getBoundingClientRect()
        cursor = { x: e.clientX - cr.left, y: e.clientY - cr.top }
        if (panning) {
            const dx = e.clientX - panning.x, dy = e.clientY - panning.y
            panning.x = e.clientX
            panning.y = e.clientY
            panBy(dx, dy)
            return
        }
        if (splitDrag) {
            splitX = clamp((e.clientX - cr.left) / Math.max(1, overlay.width), 0.05, 0.95)
            needRender = true
            scheduleFrame()
            return
        }
        if (stroke) {
            const list = (e.getCoalescedEvents && e.getCoalescedEvents()) || null
            if (list && list.length > 1) {
                for (const ce of list) {
                    const p = imageFromClient(ce.clientX, ce.clientY)
                    if (p) moveStroke(p.x, p.y)
                    else lastPoint = null
                }
            } else {
                const p = imageFromClient(e.clientX, e.clientY)
                if (p) moveStroke(p.x, p.y)
                else lastPoint = null
            }
        } else if (split && overlay) {
            // 分屏模式下光标只在分界线附近变成左右拖拽
            const near = Math.abs((e.clientX - cr.left) - splitX * overlay.width) <= 12
            overlay.style.cursor = near ? 'ew-resize' : 'default'
        }
        scheduleFrame()
    }

    function onPointerLeave() {
        if (!stroke && !panning && !splitDrag) {
            cursor = null
            scheduleFrame()
        }
    }

    function onPointerUp(e) {
        if (panning) {
            panning = null
            if (overlay) {
                overlay.style.cursor = spaceDown ? 'grab' : (split ? 'default' : 'crosshair')
            }
            return
        }
        if (splitDrag) {
            splitDrag = false
            if (overlay) overlay.style.cursor = 'ew-resize'
            needRender = true
            scheduleFrame()
            return
        }
        if (stroke) endStroke()
        if (e && e.type === 'pointerup') scheduleFrame()
    }

    function onWheel(e) {
        if (!active || !enabled) return
        e.preventDefault()
        e.stopPropagation()
        if (e.ctrlKey || e.metaKey) {
            let dy = e.deltaY
            if (e.deltaMode === 1) dy *= 16
            else if (e.deltaMode === 2) dy *= 400
            const k = Math.max(-2, Math.min(2, -dy / 100))
            if (k) setBrushSize(activeBrushSize() * Math.pow(1.1, k))
            return
        }
        zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.1 : 1 / 1.1)
    }

    // ===== 键盘 =====
    function isTyping(e) {
        const ae = document.activeElement
        if (ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.isContentEditable)) return true
        return false
    }

    function onKeyDown(e) {
        if (!active || !enabled) return
        if (document.querySelector('.modal:not(.hidden)')) return
        if (e.key === '\\') {
            e.preventDefault()
            e.stopPropagation()
            setComparing(true)
            return
        }
        const cmd = e.ctrlKey || e.metaKey
        if (cmd && e.code === 'KeyZ') {
            e.preventDefault()
            e.stopPropagation()
            if (e.shiftKey) redo()
            else undo()
            return
        }
        if (cmd && e.code === 'KeyY') {
            e.preventDefault()
            e.stopPropagation()
            redo()
            return
        }
        if (isTyping(e)) return
        if (cmd || e.altKey) return
        if (e.code === 'Digit0' || e.code === 'Numpad0') {
            e.preventDefault(); e.stopPropagation()
            toggleWholeView()
            return
        }
        if (e.code === 'Digit1' || e.code === 'Numpad1') {
            e.preventDefault(); e.stopPropagation()
            applyPreset('natural')
            return
        }
        if (e.code === 'Digit2' || e.code === 'Numpad2') {
            e.preventDefault(); e.stopPropagation()
            applyPreset('standard')
            return
        }
        if (e.code === 'Digit3' || e.code === 'Numpad3') {
            e.preventDefault(); e.stopPropagation()
            applyPreset('fine')
            return
        }
        if (e.code === 'KeyM') {
            e.preventDefault(); e.stopPropagation()
            showMask = !showMask
            updateButtons()
            needRender = true
            scheduleFrame()
            setStatus(showMask ? '绿色 = 当前磨皮范围（再按 M 关闭）' : '已关闭范围预览')
            return
        }
        if (e.code === 'BracketLeft') {
            e.preventDefault(); e.stopPropagation()
            setBrushSize(activeBrushSize() * 0.9)
            return
        }
        if (e.code === 'BracketRight') {
            e.preventDefault(); e.stopPropagation()
            setBrushSize(activeBrushSize() * 1.1)
            return
        }
        if (e.code === 'KeyH') {
            e.preventDefault(); e.stopPropagation()
            setBrushMode(brushMode === 'heal' ? 'add' : 'heal')
            return
        }
        if (e.code === 'Space') {
            e.preventDefault(); e.stopPropagation()
            spaceDown = true
            if (overlay && !panning) overlay.style.cursor = 'grab'
            return
        }
        if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault(); e.stopPropagation()
        }
    }

    function onKeyUp(e) {
        if (!active) return
        if (e.key === '\\') setComparing(false)
        if (e.code === 'Space') {
            spaceDown = false
            if (overlay && !panning) overlay.style.cursor = split ? 'default' : 'crosshair'
        }
    }

    // ===== 开始 / 结束 =====
    function hideUnderlying(hide) {
        const img = imgEl()
        if (img) img.style.visibility = hide ? 'hidden' : ''
        const base = el('edit-base-canvas')
        if (base) base.style.visibility = hide ? 'hidden' : ''
    }

    function start(baseCanvas) {
        if (active) return true
        if (starting) return false
        if (!baseCanvas || !baseCanvas.width || !baseCanvas.height) {
            info('磨皮：原图尚未准备好')
            return false
        }
        if (!root.SkinMask || !root.RetouchGL) {
            info('磨皮模块加载失败')
            return false
        }
        source = baseCanvas
        baseSource = baseCanvas
        W = source.width
        H = source.height
        starting = true
        active = true
        enabled = true
        session++
        glWarned = false
        if (gl && gl.isLost && gl.isLost()) {
            try { gl.dispose() } catch (e) { /* 忽略 */ }
            gl = null
            glTried = false
        }
        faces = []
        faceW = 0
        faceBox = null
        detecting = false
        clearFaceHintTimer()
        faceHintUntil = 0
        strokes = []
        history = []
        redoStack = []
        healOps = []
        healCanvas = null
        healCtx = null
        healFlash = null
        healing = false
        spotScan = false
        spotMarks = []
        touched = false
        saved = false
        unsavedReported = false
        comparing = false
        split = false
        splitX = 0.5
        showMask = false
        brushMode = 'add'
        stroke = null
        lastPoint = null
        panning = null
        splitDrag = false
        cursor = null
        maskData = null
        maskSrc = null
        maskW = maskH = 0
        maskHasAny = false
        maskDirty = null
        wholeView = true
        moreOpen = false
        if (moreRow) moreRow.classList.add('hidden')
        if (moreBtn) {
            moreBtn.classList.remove('on')
            moreBtn.setAttribute('aria-pressed', 'false')
        }
        loadCfg()
        if (committed) {
            // 上一次切走时已经把效果合并进底图；这里只保留「质感」等无害参数，
            // 磨皮 / 匀肤 / 去油光全部归零，用户要加效果再自己拖。
            params.strength = 0
            params.chroma = 0
            params.oil = 0
        }
        syncUi()
        setBrushMode('add')
        updateButtons()
        ensureRenderer()
        if (!gl) {
            active = false
            starting = false
            info('当前环境不支持 WebGL2，磨皮暂时不可用')
            return false
        }
        resizeCanvases()
        viewC.scale = 0
        viewAngleKey = viewAngle()
        hideUnderlying(true)
        if (canvas) { canvas.style.pointerEvents = 'none' }
        if (overlay) {
            overlay.style.pointerEvents = 'auto'
            overlay.style.cursor = 'crosshair'
        }
        if (bar) bar.classList.remove('hidden')
        if (detectStateEl) detectStateEl.textContent = '正在识别…'
        gl.invalidateSource()
        rebuildMask()
        refitView()
        updateButtons()
        updateBarMetrics()
        ensureBarFits()
        needRender = true
        scheduleFrame()
        starting = false
        notifyUnsaved()
        detectFacesAsync()
        return true
    }

    function exit(silent) {
        if (!active) return
        active = false
        enabled = false
        starting = false
        session++
        detecting = false
        clearFaceHintTimer()
        if (stroke) endStroke()
        stroke = null
        lastPoint = null
        panning = null
        splitDrag = false
        cursor = null
        comparing = false
        split = false
        showMask = false
        statusBeforeCompare = ''
        if (cmpBtn) cmpBtn.classList.remove('on')
        hideUnderlying(false)
        if (bar) bar.classList.add('hidden')
        if (overlay) {
            const ctx = overlay.getContext('2d')
            if (ctx) ctx.clearRect(0, 0, overlay.width, overlay.height)
            overlay.style.pointerEvents = 'none'
            overlay.style.cursor = ''
        }
        if (canvas) {
            canvas.style.pointerEvents = 'none'
            if (gl) gl.clear()
            else {
                try {
                    const ctx = canvas.getContext('2d')
                    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height)
                } catch (e) { /* 忽略 */ }
            }
        }
        if (gl) gl.invalidateSource()
        touched = false
        saved = false
        unsavedReported = false
        notifyUnsaved()
        faces = []
        faceW = 0
        faceBox = null
        maskData = null
        maskSrc = null
        maskW = maskH = 0
        maskHasAny = false
        maskDirty = null
        strokes = []
        history = []
        redoStack = []
        viewC.scale = 0
        view = null
        viewKey = ''
        wholeView = true
        try { document.documentElement.style.removeProperty('--retouch-bar-h') } catch (e) { /* 忽略 */ }
        if (!silent) {
            if (hook && hook.render) hook.render()
            info('已退出磨皮')
        }
    }

    async function requestExit(opts) {
        if (!active) return true
        if (hasUnsaved()) {
            let ok = true
            if (hook && hook.invoke) {
                try {
                    const r = await hook.invoke({ type: 'confirm-discard-inpaint' })
                    ok = !!(r && r.ok)
                } catch (e) { ok = true }
            }
            if (!ok) return false
        }
        exit(!!(opts && opts.silent))
        return true
    }

    // ===== 导出 =====
    async function paintResults(ctx) {
        if (!ctx) return false
        if (!hasEffect()) return true
        if (saveBusy) return false
        saveBusy = true
        try {
            info('正在应用磨皮…')
            const m = root.SkinMask.build({
                source: source,
                faces: faces,
                width: W,
                height: H,
                strokes: strokes,
                maxEdge: root.SkinMask.EXPORT_MASK_MAX,
            })
            let out = null
            if (gl) {
                out = await gl.exportFull(source, m.data, m.width, m.height, {
                    strength: params.strength / 100,
                    texture: params.texture / 100,
                    chroma: params.chroma / 100,
                    oil: params.oil / 100,
                    blobScale: BLOB_FACTORS[params.blobScale | 0] || 1,
                }, faceW, (p) => {
                    if (p < 1) info('正在应用磨皮 ' + Math.round(p * 100) + '%')
                })
            }
            if (!out) {
                info('磨皮导出失败：当前显卡 / 驱动不支持离线渲染')
                return false
            }
            ctx.drawImage(out, 0, 0)
            return true
        } catch (e) {
            info('磨皮导出失败：' + ((e && e.message) || '未知错误'))
            return false
        } finally {
            saveBusy = false
        }
    }

    function markSaved() {
        if (!active) return
        touched = false
        saved = true
        notifyUnsaved()
        updateButtons()
    }

    function markCommitted() { committed = true }
    function resetCommitted() { committed = false }

    function isActive() { return active }
    function isBusy() { return saveBusy }
    function hasUnsaved() { return !!(active && touched) }

    function setEnabled(on) {
        const next = !!on
        if (enabled === next) return
        enabled = next
        if (!next) {
            if (stroke) endStroke()
            panning = null
            splitDrag = false
            cursor = null
        }
        if (overlay) overlay.style.pointerEvents = (active && enabled) ? 'auto' : 'none'
        if (overlay) {
            overlay.style.cursor = !(active && enabled) ? '' : (split ? 'default' : 'crosshair')
        }
        scheduleFrame()
    }

    function showBar(on) {
        if (bar) bar.classList.toggle('hidden', !on)
        updateBarMetrics()
    }

    function sync() {
        if (!active) return
        updateBarMetrics()
        const changed = resizeCanvases()
        const ang = viewAngle()
        const rotated = Math.abs(ang - viewAngleKey) > 1e-6
        viewAngleKey = ang
        if (changed || rotated) {
            if (rotated && !changed) {
                const sc = Math.max(1, viewC.scale || 1)
                if (wholeView || !faceBox) fitRectToStage({ x0: 0, y0: 0, x1: W, y1: H }, sc)
                else fitRectToStage(faceBox, sc)
            } else {
                refitView()
            }
            viewKey = ''
            needRender = true
        }
        scheduleFrame()
    }

    function updateBarMetrics() {
        const rootEl = document.documentElement
        if (!rootEl) return
        const vp = el('viewport')
        if (!active || !bar || !vp || bar.classList.contains('hidden')) {
            rootEl.style.removeProperty('--retouch-bar-h')
            return
        }
        const br = bar.getBoundingClientRect()
        const vr = vp.getBoundingClientRect()
        const h = Math.max(0, Math.round(br.bottom - vr.top + 12))
        if (h > 0) rootEl.style.setProperty('--retouch-bar-h', h + 'px')
    }

    function ensureBarFits() {
        if (!hook || !hook.widenWindow || !bar) { updateBarMetrics(); return }
        requestAnimationFrame(() => {
            if (!bar) return
            const w = bar.getBoundingClientRect().width
            if (w + 24 > window.innerWidth) hook.widenWindow(Math.ceil(w) + 24)
            updateBarMetrics()
        })
    }

    function toggleMore() {
        moreOpen = !moreOpen
        if (moreRow) moreRow.classList.toggle('hidden', !moreOpen)
        if (moreBtn) {
            moreBtn.classList.toggle('on', moreOpen)
            moreBtn.setAttribute('aria-pressed', moreOpen ? 'true' : 'false')
        }
        ensureBarFits()
        scheduleFrame()
    }

    // ===== 初始化 =====
    function bindRange(id, valId, key) {
        const node = el(id)
        const valNode = valId ? el(valId) : null
        if (!node) return null
        const begin = () => {
            if (!paramEditActive) {
                pushHistory()
                paramEditActive = true
            }
        }
        node.addEventListener('pointerdown', begin)
        node.addEventListener('keydown', (e) => {
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) begin()
        })
        node.addEventListener('input', () => {
            const v = parseFloat(node.value)
            if (!isFinite(v)) return
            params[key] = clamp(v, 0, 100)
            if (valNode) valNode.textContent = Math.round(params[key])
            touched = touched || maskHasAny
            saved = false
            notifyUnsaved()
            needRender = true
            scheduleFrame()
        })
        node.addEventListener('change', () => {
            paramEditActive = false
            saveCfg()
            const cur = currentPreset()
            for (const b of presetBtns) b.classList.toggle('on', b.dataset.preset === cur)
            updateButtons()
        })
        return node
    }

    function init(h) {
        hook = h || {}
        canvas = el('retouch-canvas')
        overlay = el('retouch-overlay')
        bar = el('retouch-bar')
        statusEl = el('retouch-status')
        undoEl = el('retouch-undo')
        redoEl = el('retouch-redo')
        resetEl = el('retouch-reset')
        fitEl = el('retouch-fit')
        cmpBtn = el('retouch-compare')
        splitBtn = el('retouch-split')
        maskBtn = el('retouch-mask')
        addBtn = el('retouch-add')
        protectBtn = el('retouch-protect')
        healBtn = el('retouch-heal')
        scanBtn = el('retouch-scan')
        healSizeEl = el('retouch-heal-size')
        blobEl = el('retouch-blob')
        sizeEl = el('retouch-size')
        moreBtn = el('retouch-more')
        moreRow = el('retouch-more-row')
        detectStateEl = el('retouch-detect-state')
        redetectBtn = el('retouch-redetect')
        strengthEl = bindRange('retouch-strength', 'retouch-strength-val', 'strength')
        textureEl = bindRange('retouch-texture', 'retouch-texture-val', 'texture')
        chromaEl = bindRange('retouch-chroma', 'retouch-chroma-val', 'chroma')
        oilEl = bindRange('retouch-oil', 'retouch-oil-val', 'oil')
        strengthVal = el('retouch-strength-val')
        textureVal = el('retouch-texture-val')
        chromaVal = el('retouch-chroma-val')
        oilVal = el('retouch-oil-val')
        presetBtns = Array.from(bar ? bar.querySelectorAll('[data-preset]') : [])

        if (!canvas || !overlay || !bar) return
        if (root.PicSeeBarDrag) root.PicSeeBarDrag.attach(bar)
        bar.addEventListener('pointerup', updateBarMetrics)
        bar.addEventListener('pointercancel', updateBarMetrics)

        for (const b of presetBtns) {
            b.addEventListener('click', () => applyPreset(b.dataset.preset))
            b.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (undoEl) { undoEl.addEventListener('click', undo); undoEl.addEventListener('mousedown', (e) => e.preventDefault()) }
        if (redoEl) { redoEl.addEventListener('click', redo); redoEl.addEventListener('mousedown', (e) => e.preventDefault()) }
        if (resetEl) { resetEl.addEventListener('click', resetAll); resetEl.addEventListener('mousedown', (e) => e.preventDefault()) }
        if (fitEl) { fitEl.addEventListener('click', toggleWholeView); fitEl.addEventListener('mousedown', (e) => e.preventDefault()) }
        if (splitBtn) {
            splitBtn.addEventListener('click', () => {
                split = !split
                if (split) {
                    // 进分屏先收掉进行中的笔迹；之后鼠标只用来拖分界线
                    if (stroke) endStroke()
                    cursor = null
                }
                if (overlay) overlay.style.cursor = split ? 'default' : 'crosshair'
                updateButtons()
                needRender = true
                scheduleFrame()
                if (split) setStatus('分屏对比：拖动中间竖线看前后；再点一次关闭')
            })
            splitBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (maskBtn) {
            maskBtn.addEventListener('click', () => {
                showMask = !showMask
                updateButtons()
                needRender = true
                scheduleFrame()
                setStatus(showMask ? '绿色 = 当前磨皮范围（再点一次关闭）' : '已关闭范围预览')
            })
            maskBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (addBtn) {
            addBtn.addEventListener('click', () => setBrushMode('add'))
            addBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (protectBtn) {
            protectBtn.addEventListener('click', () => setBrushMode('protect'))
            protectBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (healBtn) {
            healBtn.addEventListener('click', () => setBrushMode(brushMode === 'heal' ? 'add' : 'heal'))
            healBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (scanBtn) {
            scanBtn.addEventListener('click', toggleScan)
            scanBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (moreBtn) {
            moreBtn.addEventListener('click', toggleMore)
            moreBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (redetectBtn) {
            redetectBtn.addEventListener('click', () => detectFacesAsync())
            redetectBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (sizeEl) {
            sizeEl.addEventListener('change', () => {
                const v = parseFloat(sizeEl.value)
                if (isFinite(v)) setBrushSize(v)
                sizeEl.value = Math.round(brushSize)
            })
        }
        if (healSizeEl) {
            healSizeEl.addEventListener('change', () => {
                const v = parseFloat(healSizeEl.value)
                if (isFinite(v)) {
                    healSize = clamp(Math.round(v), 8, 400)
                    saveCfg()
                    setStatus('修复范围 ' + healSize + ' px')
                    scheduleFrame()
                }
                healSizeEl.value = Math.round(healSize)
            })
        }
        if (blobEl) {
            blobEl.addEventListener('change', () => {
                const v = parseInt(blobEl.value, 10)
                params.blobScale = (v === 0 || v === 2) ? v : 1
                saveCfg()
                needRender = true
                scheduleFrame()
                setStatus(['斑块尺度：小', '斑块尺度：中', '斑块尺度：大'][params.blobScale])
            })
        }
        if (cmpBtn) {
            cmpBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); setComparing(true) })
            cmpBtn.addEventListener('pointerup', () => setComparing(false))
            cmpBtn.addEventListener('pointerleave', () => setComparing(false))
            cmpBtn.addEventListener('pointercancel', () => setComparing(false))
            window.addEventListener('pointerup', () => { if (comparing) setComparing(false); paramEditActive = false })
            window.addEventListener('pointercancel', () => { paramEditActive = false })
            window.addEventListener('blur', () => { if (comparing) setComparing(false) })
        }

        overlay.addEventListener('pointerdown', onPointerDown)
        overlay.addEventListener('pointermove', onPointerMove)
        overlay.addEventListener('pointerup', onPointerUp)
        overlay.addEventListener('pointercancel', onPointerUp)
        overlay.addEventListener('pointerleave', onPointerLeave)
        overlay.addEventListener('lostpointercapture', onPointerUp)
        overlay.addEventListener('contextmenu', (e) => e.preventDefault())
        overlay.addEventListener('wheel', onWheel, { passive: false })

        window.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('keyup', onKeyUp, true)
        window.addEventListener('keydown', (e) => {
            if (!active || e.key !== 'Alt') return
            if (document.querySelector('.modal:not(.hidden)')) return
            altDown = true
        })
        window.addEventListener('keyup', (e) => {
            if (e.key === 'Alt') altDown = false
        })
        window.addEventListener('blur', () => {
            spaceDown = false
            altDown = false
            paramEditActive = false
            if (stroke) endStroke()
            panning = null
            splitDrag = false
            if (overlay) overlay.style.cursor = split ? 'default' : 'crosshair'
        })
        bar.addEventListener('keydown', (e) => {
            e.stopPropagation()
            if (e.key === 'Escape') { e.preventDefault(); requestExit() }
            else if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
                if (hook && hook.editKey && hook.editKey(e)) return
            }
            else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyS') {
                if (hook && hook.editKey && hook.editKey(e)) return
            }
        })
        syncUi()
    }

    function debugState() {
        return {
            active, enabled, detecting,
            W, H, faces: faces.length, faceW,
            strength: params.strength, texture: params.texture,
            chroma: params.chroma, oil: params.oil,
            strokes: strokes.length, history: history.length, redo: redoStack.length,
            maskW, maskH, maskHasAny,
            scale: viewC.scale, wholeView, comparing, split, showMask,
            brushSize, brushMode, touched, useGL: !!gl,
            healSize, heals: healOps.length, healing, spotScan, spots: spotMarks.length,
        }
    }

    root.Retouch = {
        init, start, exit, requestExit, isActive, isBusy, hasUnsaved, hasEffect,
        markSaved, markCommitted, resetCommitted, paintResults,
        sync, setEnabled, showBar, debugState,
    }
})(typeof self !== 'undefined' ? self : this)
