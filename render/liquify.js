// 液化（Liquify）：内容编辑的第 4 个子模式
//
// 交互层：操作条、9 个手动工具、指针 / 压感、冻结蒙版、笔迹级撤销、对比原图、
// 网格显示、参数记忆，以及「压平到内容编辑底图」。
//
// 渲染：优先 WebGL2（render/liquify-gl.js），不可用时退回主线程 CPU（render/liquify-cpu.js）。
// 场与算子见 render/liquify-field.js。
//
// 坐标约定：笔刷大小、位置全部按「原图像素」计；屏幕位置由 imgNormFromClient 换算，
// 因此同一笔在不同缩放下结果一致。
(function (root) {
    'use strict'

    const F = root.LiquifyField
    const CFG_KEY = 'picsee.liquify-cfg'

    const TOOL_DEFS = [
        { id: 'forward', name: '推', key: 'KeyW', hint: '沿拖动方向推动像素（最常用）' },
        { id: 'smooth', name: '平滑', key: 'KeyS', hint: '抹平局部的扭曲与锯齿' },
        { id: 'twirl', name: '旋转', key: 'KeyR', hint: '绕笔刷中心旋转；按住 Alt 反向' },
        { id: 'pucker', name: '收缩', key: 'KeyC', hint: '向笔刷中心收缩（放大眼白、收窄鼻子）' },
        { id: 'bloat', name: '膨胀', key: 'KeyB', hint: '向外膨胀（放大眼睛、加宽形状）' },
        { id: 'pushleft', name: '左推', key: 'KeyL', hint: '垂直笔迹方向推动（瘦脸、改嘴角）' },
        { id: 'reconstruct', name: '重建', key: 'KeyE', hint: '把笔刷内恢复到未变形（按模式）' },
        { id: 'freeze', name: '冻结', key: 'KeyF', hint: '把区域保护起来，之后的工具不影响它' },
        { id: 'thaw', name: '解冻', key: 'KeyD', hint: '解除冻结保护' },
    ]
    const TOOL_IDS = TOOL_DEFS.map((t) => t.id)
    const GLYPH = {
        forward: 'M5 19c4-1 6-3 8-6 2-3 3-6 6-8M14 5h5v5',
        smooth: 'M3 15c3-3 6 3 9 0s6-3 9 0M3 9c3-3 6 3 9 0s6-3 9 0',
        twirl: 'M12 12c0-2 2-3 3.5-1.5S16 14 13 14c-4 0-6-3-6-6 0-4 3-7 7-7',
        pucker: 'M4 4l5 5M20 4l-5 5M4 20l5-5M20 20l-5-5',
        bloat: 'M9 9L4 4M15 9l5-5M9 15l-5 5M15 15l5 5',
        pushleft: 'M19 6H9M19 12H9M19 18H9M7 4v16l-4-8z',
        reconstruct: 'M4 12a8 8 0 1 0 3-6.2M4 4v5h5',
        freeze: 'M12 3v18M4.5 7.5l15 9M19.5 7.5l-15 9M9 5l3 3 3-3M9 19l3-3 3 3',
        thaw: 'M12 6v6l4 2M12 3a9 9 0 1 0 9 9',
    }

    let hook = null
    let active = false
    let enabled = false
    let starting = false
    let session = 0

    let canvas = null       // 预览画布（WebGL2 或 2D 兜底）
    let overlay = null      // 画笔圈 / 冻结蒙版 / 网格
    let bar = null
    let statusEl = null

    let gl = null           // LiquifyGL 实例
    let cpu = null          // LiquifyCPU 实例
    let useGL = false
    let glTried = false

    let field = null
    let source = null       // 原图分辨率的源画布（内容编辑底图）
    let W = 0, H = 0
    let view = null
    let viewKey = ''

    let tool = 'forward'
    let brushSize = F.CFG.BRUSH_DEF * 2   // 直径（图像像素）
    let pressure = 100
    let density = 50
    let rate = 50
    let reconMode = 'revert'
    let showGrid = false
    let comparing = false

    let cursor = null
    let altDown = false
    let spaceDown = false
    let lastPt = null
    let stroke = null
    let panning = null

    let framePending = false
    let tickHandle = 0
    let lastTick = 0
    let pendingFieldRect = null
    let pendingScreen = null
    let pendingImage = null    // 本帧要重绘的图像空间范围（屏幕矩形在 flush 时按最新位移换算）
    let maskCanvas = null
    let maskDirty = null      // 冻结蒙版里待重绘的格点矩形
    let maskUsed = false

    let touched = false
    let saveBusy = false

    const info = (msg) => { if (hook && hook.info) hook.info(msg) }
    const el = (id) => document.getElementById(id)
    const imgEl = () => document.getElementById('img-single')

    // ===== 参数记忆 =====
    function loadCfg() {
        try {
            const o = JSON.parse(localStorage.getItem(CFG_KEY) || 'null')
            if (!o) return
            if (TOOL_IDS.includes(o.tool)) tool = o.tool
            if (o.brushSize >= F.CFG.BRUSH_MIN * 2 && o.brushSize <= F.CFG.BRUSH_MAX * 2) brushSize = o.brushSize
            if (o.pressure >= 1 && o.pressure <= 100) pressure = o.pressure
            if (o.density >= 0 && o.density <= 100) density = o.density
            if (o.rate >= 1 && o.rate <= 100) rate = o.rate
            if (['revert', 'rigid', 'smooth'].includes(o.reconMode)) reconMode = o.reconMode
            showGrid = !!o.showGrid
        } catch (e) { /* localStorage 不可用时忽略 */ }
    }

    function saveCfg() {
        try {
            localStorage.setItem(CFG_KEY, JSON.stringify({
                tool, brushSize, pressure, density, rate, reconMode, showGrid,
            }))
        } catch (e) { /* localStorage 不可用则忽略 */ }
    }

    // ===== 几何 =====
    function computeView() {
        const img = imgEl()
        if (!img || !W || !H) return null
        const cr = canvas.getBoundingClientRect()
        const r = img.getBoundingClientRect()
        if (!r.width || !r.height) return null
        const dw = img.offsetWidth, dh = img.offsetHeight
        if (!dw || !dh) return null
        return {
            W: W, H: H,
            canvasW: canvas.width, canvasH: canvas.height,
            centerX: r.left + r.width / 2 - cr.left,
            centerY: r.top + r.height / 2 - cr.top,
            scale: dw / W,
            angle: (hook && hook.angle ? hook.angle() : 0) * Math.PI / 2,
        }
    }

    function viewSignature(v) {
        return [v.W, v.H, v.canvasW, v.canvasH,
            Math.round(v.centerX * 4), Math.round(v.centerY * 4),
            v.scale.toFixed(5), v.angle.toFixed(3)].join('|')
    }

    function resizeCanvases() {
        const vw = hook && hook.viewW ? hook.viewW() : 0
        const vh = hook && hook.viewH ? hook.viewH() : 0
        if (!(vw > 0 && vh > 0)) return false
        if (canvas.width !== vw || canvas.height !== vh) {
            canvas.width = vw
            canvas.height = vh
        }
        if (overlay.width !== vw || overlay.height !== vh) {
            overlay.width = vw
            overlay.height = vh
            // 重设尺寸会清空画布，需要重画覆盖层
            pendingScreen = { full: true }
        }
        return true
    }

    // ===== 渲染 =====
    function ensureRenderer() {
        if (glTried) return
        glTried = true
        try { gl = root.LiquifyGL ? root.LiquifyGL.create(canvas) : null } catch (e) { gl = null }
        useGL = !!gl
        if (!useGL) {
            cpu = root.LiquifyCPU ? root.LiquifyCPU.create() : null
            info('当前环境不支持 WebGL2，液化预览改用 CPU 渲染（会明显变慢）')
        }
    }

    function renderFull(quality) {
        if (!active || !field || !source) return
        const v = computeView()
        if (!v) return
        view = v
        viewKey = viewSignature(v)
        let ok = false
        if (useGL) ok = gl.render(field, source, view, { quality: !!quality })
        if (!ok && cpu) cpu.preview(canvas.getContext('2d'), field, source, view, { fast: false })
        drawOverlay()
    }

    function renderDirty(rect, quality) {
        if (!active || !field || !source) return
        if (useGL) {
            if (!gl.render(field, source, view, { quality: !!quality, rect: rect })) {
                cpuFallbackPaint()
            }
        } else {
            cpuFallbackPaint()
        }
        drawOverlay()
    }

    function cpuFallbackPaint() {
        if (!cpu) cpu = root.LiquifyCPU ? root.LiquifyCPU.create() : null
        if (!cpu) return
        // 上下文丢失后不再尝试 GL，直接走 CPU
        useGL = false
        cpu.preview(canvas.getContext('2d'), field, source, view, { fast: false })
    }

    // 把图像空间的矩形换算成屏幕包围盒，并按位移外扩
    function imageRectToScreen(r) {
        const cosA = Math.cos(view.angle), sinA = Math.sin(view.angle)
        const sc = view.scale
        const cx = view.W / 2, cy = view.H / 2
        const pts = [[r.x0, r.y0], [r.x1, r.y0], [r.x0, r.y1], [r.x1, r.y1]]
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
        for (const p of pts) {
            const dx = (p[0] - cx) * sc, dy = (p[1] - cy) * sc
            const sx = view.centerX + dx * cosA - dy * sinA
            const sy = view.centerY + dx * sinA + dy * cosA
            if (sx < minX) minX = sx
            if (sx > maxX) maxX = sx
            if (sy < minY) minY = sy
            if (sy > maxY) maxY = sy
        }
        const pad = (field.maxDisp || 0) * sc + 6
        return {
            x: Math.floor(minX - pad), y: Math.floor(minY - pad),
            w: Math.ceil(maxX - minX + pad * 2), h: Math.ceil(maxY - minY + pad * 2),
        }
    }

    function growScreen(a, b) {
        if (!a) return { x: b.x, y: b.y, w: b.w, h: b.h }
        const x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y)
        const x1 = Math.max(a.x + a.w, b.x + b.w), y1 = Math.max(a.y + a.h, b.y + b.h)
        return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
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
        // 几何可能被 renderer 改过（缩放 / 平移 / 旋转）
        const v = computeView()
        if (!v) return
        const sig = viewSignature(v)
        const geomChanged = sig !== viewKey
        view = v
        viewKey = sig

        if (pendingFieldRect) {
            if (useGL && gl) gl.uploadField(field, pendingFieldRect)
            pendingFieldRect = null
        }
        if (geomChanged) {
            renderFull(false)
            pendingScreen = null
            pendingImage = null
            return
        }
        // 图像空间的脏矩形在这里才换算成屏幕矩形：这样落笔过程中 maxDisp 变大时，
        // 外扩范围会跟着变大，不会漏掉本帧早些时候的笔迹
        if (pendingImage) {
            const sr = imageRectToScreen(pendingImage)
            pendingImage = null
            if (!pendingScreen || !pendingScreen.full) {
                pendingScreen = pendingScreen ? growScreen(pendingScreen, sr) : sr
            }
        }
        if (pendingScreen) {
            const r = pendingScreen
            pendingScreen = null
            if (r.full) renderFull(false)
            else renderDirty(r, !!r.quality)
        } else {
            drawOverlay()
        }
    }

    // ===== 冻结蒙版覆盖层 =====
    function ensureMaskCanvas() {
        if (!maskCanvas) {
            maskCanvas = document.createElement('canvas')
            maskCanvas.width = field.gw
            maskCanvas.height = field.gh
            maskDirty = { i0: 0, j0: 0, i1: field.gw - 1, j1: field.gh - 1 }
        }
        if (maskCanvas.width !== field.gw || maskCanvas.height !== field.gh) {
            maskCanvas.width = field.gw
            maskCanvas.height = field.gh
            maskDirty = { i0: 0, j0: 0, i1: field.gw - 1, j1: field.gh - 1 }
        }
    }

    function rebuildMaskImage() {
        ensureMaskCanvas()
        const ctx = maskCanvas.getContext('2d')
        const img = ctx.createImageData(field.gw, field.gh)
        const d = img.data
        let any = false
        for (let k = 0, n = field.mask.length; k < n; k++) {
            const m = field.mask[k]
            if (m) any = true
            const o = k * 4
            d[o] = 255
            d[o + 1] = 64
            d[o + 2] = 64
            d[o + 3] = Math.round(m * 0.42)
        }
        ctx.putImageData(img, 0, 0)
        maskUsed = any
        maskDirty = null
    }

    function updateMaskImage(rect) {
        if (!maskCanvas) { rebuildMaskImage(); return }
        const ctx = maskCanvas.getContext('2d')
        const i0 = Math.max(0, rect.i0), i1 = Math.min(field.gw - 1, rect.i1)
        const j0 = Math.max(0, rect.j0), j1 = Math.min(field.gh - 1, rect.j1)
        const w = i1 - i0 + 1, h = j1 - j0 + 1
        if (w <= 0 || h <= 0) return
        const img = ctx.createImageData(w, h)
        const d = img.data
        let any = false
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const m = field.mask[(j0 + y) * field.gw + (i0 + x)]
                if (m) any = true
                const o = (y * w + x) * 4
                d[o] = 255
                d[o + 1] = 64
                d[o + 2] = 64
                d[o + 3] = Math.round(m * 0.42)
            }
        }
        ctx.putImageData(img, i0, j0)
        if (any) maskUsed = true
    }

    function drawOverlay() {
        if (!overlay || !field || !view) return
        const ctx = overlay.getContext('2d')
        const vw = overlay.width, vh = overlay.height
        ctx.clearRect(0, 0, vw, vh)
        if (comparing) return

        // 冻结 / 解冻只更新笔刷覆盖的格点，避免每帧重建整张蒙版图
        if (maskDirty) {
            updateMaskImage(maskDirty)
            maskDirty = null
        }
        if (maskUsed && maskCanvas) {
            const dw = W * view.scale, dh = H * view.scale
            ctx.save()
            ctx.translate(view.centerX, view.centerY)
            ctx.rotate(view.angle)
            ctx.imageSmoothingEnabled = true
            ctx.drawImage(maskCanvas, -dw / 2, -dh / 2, dw, dh)
            ctx.restore()
        }
        // 拖动中不画网格（每帧重算变形后的网格太费），松手后立即补上
        if (showGrid && !stroke) drawGrid(ctx)
        if (cursor) drawBrush(ctx, cursor.x, cursor.y)
    }

    function drawBrush(ctx, x, y) {
        const radius = Math.max(2, (brushSize / 2) * view.scale)
        ctx.save()
        ctx.beginPath()
        ctx.arc(x, y, radius, 0, Math.PI * 2)
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
        ctx.lineWidth = 3
        ctx.stroke()
        ctx.beginPath()
        ctx.arc(x, y, radius, 0, Math.PI * 2)
        ctx.strokeStyle = tool === 'freeze' ? 'rgba(255, 70, 70, 0.95)'
            : (tool === 'thaw' ? 'rgba(90, 200, 255, 0.95)' : 'rgba(255, 255, 255, 0.95)')
        ctx.lineWidth = 1
        ctx.stroke()
        // 笔刷中心的小十字，便于对准
        ctx.beginPath()
        ctx.moveTo(x - 4, y); ctx.lineTo(x + 4, y)
        ctx.moveTo(x, y - 4); ctx.lineTo(x, y + 4)
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)'
        ctx.stroke()
        ctx.restore()
    }

    // 变形后的网格：按场采样连线，只画可见区域
    function drawGrid(ctx) {
        const step = 8
        const sc = view.scale
        const cosA = Math.cos(view.angle), sinA = Math.sin(view.angle)
        const cx = W / 2, cy = H / 2
        const toScreen = (p0, p1) => {
            const dx = (p0 - cx) * sc, dy = (p1 - cy) * sc
            return [view.centerX + dx * cosA - dy * sinA, view.centerY + dx * sinA + dy * cosA]
        }
        // 可见图像范围
        const cosB = Math.cos(-view.angle), sinB = Math.sin(-view.angle)
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
        for (const c of [[0, 0], [overlay.width, 0], [0, overlay.height], [overlay.width, overlay.height]]) {
            const dx = c[0] - view.centerX, dy = c[1] - view.centerY
            const lx = dx * cosB - dy * sinB, ly = dx * sinB + dy * cosB
            const px = lx / sc + cx, py = ly / sc + cy
            if (px < minX) minX = px
            if (px > maxX) maxX = px
            if (py < minY) minY = py
            if (py > maxY) maxY = py
        }
        minX = Math.max(0, minX); maxX = Math.min(W, maxX)
        minY = Math.max(0, minY); maxY = Math.min(H, maxY)
        if (minX >= maxX || minY >= maxY) return

        const i0 = Math.max(0, Math.floor(minX / field.g))
        const i1 = Math.min(field.gw - 1, Math.ceil(maxX / field.g))
        const j0 = Math.max(0, Math.floor(minY / field.g))
        const j1 = Math.min(field.gh - 1, Math.ceil(maxY / field.g))
        const cellStep = Math.max(1, Math.round(8 / Math.max(0.4, sc * field.g / 8)))

        ctx.save()
        ctx.beginPath()
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)'
        ctx.lineWidth = 1
        for (let i = i0; i <= i1; i += step) {
            for (let j = j0; j <= j1; j += cellStep) {
                const o = (j * field.gw + i) * 2
                const s = toScreen(field.xy[o], field.xy[o + 1])
                if (j === j0) ctx.moveTo(s[0], s[1])
                else ctx.lineTo(s[0], s[1])
            }
        }
        for (let j = j0; j <= j1; j += step) {
            for (let i = i0; i <= i1; i += cellStep) {
                const o = (j * field.gw + i) * 2
                const s = toScreen(field.xy[o], field.xy[o + 1])
                if (i === i0) ctx.moveTo(s[0], s[1])
                else ctx.lineTo(s[0], s[1])
            }
        }
        ctx.stroke()
        ctx.restore()
    }

    // ===== 落笔 =====
    function brushRadius() { return Math.max(F.CFG.BRUSH_MIN, brushSize / 2) }
    function pressureAmount(ev) {
        // 鼠标没有压感：按 1.0 处理，避免力度偏软
        let p = 1
        if (ev && ev.pointerType === 'pen' && ev.pressure > 0) p = Math.min(1, ev.pressure)
        return p * (pressure / 100)
    }
    function spacingPx() {
        return Math.max(0.5, (1 - density / 100) * brushRadius() * 0.5)
    }

    function dabAt(px, py, amount, dx, dy) {
        if (!field) return null
        const toolId = tool
        const opts = {
            cx: px, cy: py, r: brushRadius(), amount: amount,
            dx: dx || 0, dy: dy || 0,
            dir: altDown ? -1 : 1,
            mode: reconMode,
        }
        const rect = field.applyDab(toolId, opts)
        if (!rect) return null
        touched = true
        pendingFieldRect = F.rectUnion(pendingFieldRect, rect)
        const R = brushRadius()
        pendingImage = F.rectUnion(pendingImage, {
            x0: px - R, y0: py - R, x1: px + R, y1: py + R,
        })
        if (toolId === 'freeze' || toolId === 'thaw') maskDirty = F.rectUnion(maskDirty, rect)
        scheduleFrame()
        return rect
    }

    function strokeDabMove(x, y, amount, ev) {
        if (!stroke) return
        const n = hook && hook.normFromClient ? hook.normFromClient(x, y) : null
        if (!n) {
            // 指针在图片外：留一条「断点」，回来时不要连成一条长直线
            stroke.last = null
            return
        }
        const px = n.nu * W, py = n.nv * H
        if (!stroke.last) {
            stroke.last = { x: px, y: py }
            dabAt(px, py, amount, 0, 0)
            return
        }
        const dx = px - stroke.last.x, dy = py - stroke.last.y
        const dist = Math.sqrt(dx * dx + dy * dy)
        const spacing = spacingPx()
        if (dist < spacing) return
        const steps = Math.floor(dist / spacing)
        const ux = dx / dist, uy = dy / dist
        const stepX = ux * spacing, stepY = uy * spacing
        let cx = stroke.last.x, cy = stroke.last.y
        for (let k = 0; k < steps; k++) {
            cx += stepX
            cy += stepY
            dabAt(cx, cy, amount, stepX, stepY)
        }
        stroke.last = { x: cx, y: cy }
        if (ev && ev.pointerType === 'pen') stroke.pen = true
    }

    // 时间驱动工具：按住不动也会持续作用
    function isTimeTool(id) {
        return id === 'twirl' || id === 'pucker' || id === 'bloat' ||
            id === 'smooth' || id === 'reconstruct'
    }

    function tick(now) {
        tickHandle = 0
        if (!active || !stroke) return
        const dt = lastTick ? Math.max(1, now - lastTick) : 16.7
        lastTick = now
        if (isTimeTool(tool) && cursor) {
            const dtScale = Math.min(3, Math.max(0.2, dt / 16.7))
            const amount = pressureAmount(stroke.ev) * (rate / 100) * dtScale
            const n = hook && hook.normFromClient ? hook.normFromClient(cursor.x, cursor.y) : null
            if (n) dabAt(n.nu * W, n.nv * H, amount, 0, 0)
        }
        tickHandle = requestAnimationFrame(tick)
    }

    function onPointerDown(e) {
        if (!active || !enabled) return
        if (e.button === 1 || (e.button === 0 && spaceDown)) {
            e.preventDefault()
            panning = { x: e.clientX, y: e.clientY }
            try { overlay.setPointerCapture(e.pointerId) } catch (er) { /* 忽略 */ }
            overlay.style.cursor = 'grabbing'
            return
        }
        if (e.button !== 0) return
        e.preventDefault()
        try { overlay.setPointerCapture(e.pointerId) } catch (er) { /* 忽略 */ }
        cursor = { x: e.clientX - overlay.getBoundingClientRect().left, y: e.clientY - overlay.getBoundingClientRect().top }
        stroke = { last: null, ev: e }
        lastTick = 0
        field.beginStroke()
        strokeDabMove(e.clientX, e.clientY, pressureAmount(e), e)
        if (isTimeTool(tool)) {
            if (!tickHandle) tickHandle = requestAnimationFrame(tick)
        }
        updateButtons()
        scheduleFrame()
    }

    function onPointerMove(e) {
        if (!active || !enabled) return
        const cr = overlay.getBoundingClientRect()
        cursor = { x: e.clientX - cr.left, y: e.clientY - cr.top }
        if (panning) {
            const dx = e.clientX - panning.x, dy = e.clientY - panning.y
            panning.x = e.clientX
            panning.y = e.clientY
            if (hook && hook.panBy) hook.panBy(dx, dy)
            return
        }
        if (stroke) {
            stroke.ev = e
            if (!isTimeTool(tool)) strokeDabMove(e.clientX, e.clientY, pressureAmount(e), e)
        }
        scheduleFrame()
    }

    function endStroke(e) {
        if (!active) return
        if (panning) {
            panning = null
            overlay.style.cursor = ''
            return
        }
        if (!stroke) return
        stroke = null
        if (tickHandle) { cancelAnimationFrame(tickHandle); tickHandle = 0 }
        if (field.endStroke()) {
            pendingScreen = null
            pendingImage = null
            pendingFieldRect = F.rectUnion(pendingFieldRect, { i0: 0, j0: 0, i1: field.gw - 1, j1: field.gh - 1 })
            if (useGL) gl.uploadField(field, null)
            pendingFieldRect = null
            renderFull(true)
        } else {
            scheduleFrame()
        }
        updateButtons()
        notifyUnsaved()
        lastTick = 0
    }

    function onWheel(e) {
        if (!active || !enabled) return
        e.preventDefault()
        e.stopPropagation()
        if (hook && hook.zoom) hook.zoom(e.deltaY < 0 ? 1 : -1)
    }

    // ===== 撤销 / 重做 / 还原 =====
    function undo() {
        if (!active || !field) return
        const r = field.undo()
        if (!r) { info('没有可撤销的液化笔迹'); return }
        afterHistory()
        info('已撤销一步')
    }

    function redo() {
        if (!active || !field) return
        const r = field.redo()
        if (!r) { info('没有可重做的液化笔迹'); return }
        afterHistory()
        info('已重做一步')
    }

    function afterHistory() {
        if (useGL) gl.uploadField(field, null)
        pendingFieldRect = null
        pendingScreen = null
        renderFull(true)
        updateButtons()
        notifyUnsaved()
    }

    function resetAll() {
        if (!active || !field) return
        field.resetAll()
        if (useGL) gl.uploadField(field, null)
        pendingFieldRect = null
        pendingScreen = null
        pendingImage = null
        maskDirty = { i0: 0, j0: 0, i1: field.gw - 1, j1: field.gh - 1 }
        maskUsed = false
        touched = false
        renderFull(true)
        updateButtons()
        notifyUnsaved()
        info('已还原全部液化效果')
    }

    // ===== 工具 / 参数 =====
    function setTool(id) {
        if (!TOOL_IDS.includes(id)) return
        tool = id
        saveCfg()
        updateToolUi()
        drawOverlay()
        const d = TOOL_DEFS.find((t) => t.id === id)
        if (d) setStatus(d.name + '：' + d.hint)
    }

    function updateToolUi() {
        if (!bar) return
        bar.querySelectorAll('.liquify-tool').forEach((b) => {
            b.classList.toggle('on', b.dataset.tool === tool)
            b.setAttribute('aria-pressed', b.dataset.tool === tool ? 'true' : 'false')
        })
        if (reconSel) reconSel.value = reconMode
        updateButtons()
    }

    let undoEl = null, redoEl = null, resetEl = null
    let reconSel = null
    function updateButtons() {
        if (undoEl) undoEl.disabled = !field || !field.canUndo()
        if (redoEl) redoEl.disabled = !field || !field.canRedo()
        if (resetEl) resetEl.disabled = !touched
    }

    function setStatus(msg) {
        if (statusEl) statusEl.textContent = msg
    }

    function syncParams() {
        const sizeEl = el('liquify-size')
        const pressureEl = el('liquify-pressure')
        const densityEl = el('liquify-density')
        const rateEl = el('liquify-rate')
        if (sizeEl) sizeEl.value = Math.round(brushSize)
        if (pressureEl) pressureEl.value = Math.round(pressure)
        if (densityEl) densityEl.value = Math.round(density)
        if (rateEl) rateEl.value = Math.round(rate)
        const gridBtn = el('liquify-grid')
        if (gridBtn) {
            gridBtn.classList.toggle('on', showGrid)
            gridBtn.setAttribute('aria-pressed', showGrid ? 'true' : 'false')
        }
    }

    // ===== 未保存提醒 =====
    let unsavedReported = false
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

    function hasUnsaved() { return !!(active && touched) }
    function markSaved() {
        if (!active) return
        touched = false
        notifyUnsaved()
    }

    // ===== 开始 / 结束 =====
    function start(baseCanvas) {
        if (active) return true
        if (starting) return false
        if (!F) { info('液化模块加载失败'); return false }
        const b = baseCanvas || (hook && hook.getBase ? hook.getBase() : null)
        if (!b || !b.width || !b.height) { info('液化：原图尚未准备好'); return false }
        W = b.width
        H = b.height
        if (W * H > F.CFG.MAX_PIXELS) {
            info('图片超过 ' + Math.round(F.CFG.MAX_PIXELS / 1e6) + ' 百万像素，暂不支持液化')
            return false
        }
        starting = true
        source = b
        field = F.create(W, H)
        active = true
        enabled = true
        touched = false
        unsavedReported = false
        comparing = false
        cursor = null
        stroke = null
        panning = null
        pendingFieldRect = null
        pendingScreen = null
        pendingImage = null
        maskDirty = { i0: 0, j0: 0, i1: field.gw - 1, j1: field.gh - 1 }
        maskUsed = false
        maskCanvas = null
        session++
        loadCfg()
        syncParams()
        setTool(tool)
        ensureRenderer()
        resizeCanvases()
        hideUnderlying(true)
        if (bar) bar.classList.remove('hidden')
        canvas.style.pointerEvents = 'none'
        overlay.style.pointerEvents = 'auto'
        overlay.style.cursor = 'crosshair'
        if (reconSel) reconSel.value = reconMode
        if (hook && hook.widenWindow && bar) {
            // 操作条比窗口宽时让主进程加宽窗口（与其它子模式一致）
            requestAnimationFrame(() => {
                if (bar.getBoundingClientRect().width + 24 > window.innerWidth) {
                    hook.widenWindow(Math.ceil(bar.getBoundingClientRect().width) + 24)
                }
            })
        }
        updateButtons()
        // 重新进入时场是新建的恒等场、底图也可能已经变了：强制重传场纹理与源纹理
        if (useGL && gl) {
            if (gl.invalidateSource) gl.invalidateSource()
            gl.uploadField(field, null)
        }
        renderFull(false)
        starting = false
        setStatus('推：沿拖动方向推动像素')
        info('液化：拖动涂抹，按住 \\ 可对比原图，Enter 保存')
        return true
    }

    function hideUnderlying(hide) {
        const img = imgEl()
        if (img) img.style.visibility = hide ? 'hidden' : ''
        const base = el('edit-base-canvas')
        if (base) base.style.visibility = hide ? 'hidden' : ''
    }

    function exit(silent) {
        if (!active) return
        active = false
        enabled = false
        session++
        if (tickHandle) { cancelAnimationFrame(tickHandle); tickHandle = 0 }
        stroke = null
        panning = null
        cursor = null
        comparing = false
        if (canvas) canvas.style.opacity = ''
        hideUnderlying(false)
        if (bar) bar.classList.add('hidden')
        if (canvas) {
            canvas.style.pointerEvents = 'none'
            if (gl && gl.clear) {
                gl.clear()
            } else {
                try {
                    const ctx = canvas.getContext('2d')
                    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height)
                } catch (e) { /* WebGL 画布没有 2d 上下文：忽略，重新进入时会整体重绘 */ }
            }
        }
        if (overlay) {
            const ctx = overlay.getContext('2d')
            if (ctx) ctx.clearRect(0, 0, overlay.width, overlay.height)
            overlay.style.pointerEvents = 'none'
            overlay.style.cursor = ''
        }
        touched = false
        unsavedReported = false
        notifyUnsaved()
        if (!silent) {
            if (hook && hook.render) hook.render()
            info('已退出液化')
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
        if (!ctx || !field || !source) return false
        if (saveBusy) return false
        saveBusy = true
        try {
            // 先把场纹理同步到最新
            if (useGL && gl) gl.uploadField(field, null)
            let out = null
            if (useGL && gl) {
                out = await gl.exportFull(field, source, (p) => {
                    if (p < 1) info('正在应用液化 ' + Math.round(p * 100) + '%')
                })
            }
            if (!out && root.LiquifyCPU) {
                if (!cpu) cpu = root.LiquifyCPU.create()
                info('正在应用液化（CPU 渲染，请稍候）')
                out = await cpu.exportFull(field, source, (p) => {
                    if (p < 1) info('正在应用液化 ' + Math.round(p * 100) + '%')
                })
            }
            if (!out) return false
            ctx.drawImage(out, 0, 0)
            touched = false
            notifyUnsaved()
            return true
        } catch (e) {
            info('液化导出失败：' + ((e && e.message) || '未知错误'))
            return false
        } finally {
            saveBusy = false
        }
    }

    function isActive() { return active }
    function isBusy() { return saveBusy }

    function setEnabled(on) {
        const next = !!on
        if (enabled === next) return
        enabled = next
        if (!next) {
            if (stroke) endStroke()
            panning = null
            cursor = null
        }
        if (overlay) {
            overlay.style.pointerEvents = (active && enabled) ? 'auto' : 'none'
            overlay.style.cursor = (active && enabled) ? 'crosshair' : ''
        }
        if (canvas) canvas.style.pointerEvents = 'none'
        scheduleFrame()
    }

    function showBar(on) {
        if (bar) bar.classList.toggle('hidden', !on)
    }

    // 图片几何变化后重算视图（由 ContentEdit.sync 调用）
    function sync() {
        if (!active) return
        resizeCanvases()
        scheduleFrame()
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
            if (!comparing) {
                comparing = true
                hideUnderlying(false)
                if (canvas) canvas.style.opacity = '0'
                drawOverlay()
            }
            return
        }
        if (isTyping(e)) return
        const cmd = e.ctrlKey || e.metaKey
        if (cmd && e.code === 'KeyZ') {
            e.preventDefault()
            if (e.shiftKey) redo()
            else undo()
            return
        }
        if (cmd && e.code === 'KeyY') { e.preventDefault(); redo(); return }
        if (cmd || e.altKey) return
        const def = TOOL_DEFS.find((t) => t.key === e.code)
        if (def) { e.preventDefault(); setTool(def.id); return }
        if (e.code === 'BracketLeft') {
            e.preventDefault()
            brushSize = Math.max(F.CFG.BRUSH_MIN * 2, brushSize * 0.9)
            syncParams(); saveCfg(); drawOverlay()
            setStatus('笔刷 ' + Math.round(brushSize) + ' px')
            return
        }
        if (e.code === 'BracketRight') {
            e.preventDefault()
            brushSize = Math.min(F.CFG.BRUSH_MAX * 2, brushSize * 1.1)
            syncParams(); saveCfg(); drawOverlay()
            setStatus('笔刷 ' + Math.round(brushSize) + ' px')
            return
        }
        if (e.code === 'Space') {
            // 空格用于临时平移：拦下 renderer 的 GIF 播放/暂停
            e.preventDefault()
            e.stopPropagation()
            spaceDown = true
            if (overlay) overlay.style.cursor = 'grab'
            return
        }
        if (e.key === 'Delete' || e.key === 'Backspace') {
            // 液化工况下删除键会删文件，这里吞掉
            e.preventDefault()
            e.stopPropagation()
        }
    }

    function onKeyUp(e) {
        if (!active) return
        if (e.key === '\\') {
            comparing = false
            if (canvas) canvas.style.opacity = ''
            if (active) hideUnderlying(true)
            drawOverlay()
            return
        }
        if (e.code === 'Space') {
            spaceDown = false
            if (overlay) overlay.style.cursor = active && enabled ? 'crosshair' : ''
        }
    }

    // ===== 初始化 =====
    function init(h) {
        hook = h || {}
        canvas = el('liquify-canvas')
        overlay = el('liquify-overlay')
        bar = el('liquify-bar')
        statusEl = el('liquify-status')
        undoEl = el('liquify-undo')
        redoEl = el('liquify-redo')
        resetEl = el('liquify-reset')
        reconSel = el('liquify-recon')
        if (!canvas || !overlay || !bar) return

        if (root.PicSeeBarDrag) root.PicSeeBarDrag.attach(bar)

        bar.querySelectorAll('.liquify-tool').forEach((b) => {
            b.addEventListener('click', () => setTool(b.dataset.tool))
            b.addEventListener('mousedown', (e) => e.preventDefault())
        })
        if (undoEl) { undoEl.addEventListener('click', undo); undoEl.addEventListener('mousedown', (e) => e.preventDefault()) }
        if (redoEl) { redoEl.addEventListener('click', redo); redoEl.addEventListener('mousedown', (e) => e.preventDefault()) }
        if (resetEl) { resetEl.addEventListener('click', resetAll); resetEl.addEventListener('mousedown', (e) => e.preventDefault()) }

        const bindNum = (id, lo, hi, apply) => {
            const node = el(id)
            if (!node) return
            const read = () => {
                const v = parseFloat(node.value)
                if (!isFinite(v)) return null
                return Math.max(lo, Math.min(hi, v))
            }
            node.addEventListener('input', () => {
                const v = read()
                if (v == null) return
                apply(v)
                saveCfg()
            })
            node.addEventListener('change', () => {
                const v = read()
                if (v == null) return
                node.value = Math.round(v)
                apply(v)
                saveCfg()
            })
        }
        bindNum('liquify-size', F.CFG.BRUSH_MIN * 2, F.CFG.BRUSH_MAX * 2, (v) => {
            brushSize = v
            drawOverlay()
            setStatus('笔刷 ' + Math.round(v) + ' px')
        })
        bindNum('liquify-pressure', 1, 100, (v) => { pressure = v })
        bindNum('liquify-density', 0, 100, (v) => { density = v })
        bindNum('liquify-rate', 1, 100, (v) => { rate = v })

        if (reconSel) {
            reconSel.addEventListener('change', () => {
                reconMode = reconSel.value
                saveCfg()
            })
        }
        const gridBtn = el('liquify-grid')
        if (gridBtn) {
            gridBtn.addEventListener('click', () => {
                showGrid = !showGrid
                saveCfg()
                syncParams()
                drawOverlay()
            })
            gridBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        const cmpBtn = el('liquify-compare')
        if (cmpBtn) {
            const on = () => {
                comparing = true
                hideUnderlying(false)
                if (canvas) canvas.style.opacity = '0'
                drawOverlay()
            }
            const off = () => {
                comparing = false
                if (canvas) canvas.style.opacity = ''
                if (active) hideUnderlying(true)
                drawOverlay()
            }
            cmpBtn.addEventListener('mousedown', (e) => { e.preventDefault(); on() })
            cmpBtn.addEventListener('mouseup', off)
            cmpBtn.addEventListener('mouseleave', off)
            cmpBtn.addEventListener('touchstart', (e) => { e.preventDefault(); on() }, { passive: false })
            cmpBtn.addEventListener('touchend', off)
        }

        overlay.addEventListener('pointerdown', onPointerDown)
        overlay.addEventListener('pointermove', onPointerMove)
        overlay.addEventListener('pointerup', endStroke)
        overlay.addEventListener('pointercancel', endStroke)
        overlay.addEventListener('pointerleave', () => {
            if (!stroke && !panning) {
                cursor = null
                scheduleFrame()
            }
        })
        overlay.addEventListener('lostpointercapture', (e) => endStroke(e))
        // 右键菜单在液化模式下不弹：右键不使用，但避免误触打断笔迹
        overlay.addEventListener('contextmenu', (e) => e.preventDefault())
        overlay.addEventListener('wheel', onWheel, { passive: false })

        window.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('keyup', onKeyUp, true)
        window.addEventListener('blur', () => {
            spaceDown = false
            altDown = false
            if (stroke) endStroke()
            panning = null
        })
        // Alt 临时反向（膨胀↔收缩、解冻↔冻结、旋转反向）
        window.addEventListener('keydown', (e) => {
            if (!active || e.key !== 'Alt') return
            if (document.querySelector('.modal:not(.hidden)')) return
            altDown = true
        })
        window.addEventListener('keyup', (e) => {
            if (e.key === 'Alt') altDown = false
        })
        // 操作条内的按键不再冒泡到全局快捷键
        bar.addEventListener('keydown', (e) => {
            e.stopPropagation()
            if (e.key === 'Escape') { e.preventDefault(); requestExit() }
            else if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
                if (hook && hook.editKey && hook.editKey(e)) return
            }
        })
        syncParams()
    }

    root.Liquify = {
        init, start, exit, requestExit, isActive, isBusy, sync, setEnabled, showBar,
        paintResults, hasUnsaved, markSaved, startWithBase: start,
    }
})(typeof self !== 'undefined' ? self : this)
