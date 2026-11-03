// 液化（Liquify）：内容编辑的第 4 个子模式
//
// 交互层：操作条、9 个手动工具 + 抓手、指针 / 压感、冻结蒙版、笔迹级撤销、丢弃本轮、对比原图、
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
        { id: 'twirl', name: '旋转', key: 'KeyR', hint: '绕笔刷中心旋转；按住 Shift 反向' },
        { id: 'pucker', name: '收缩', key: 'KeyC', hint: '向笔刷中心收缩（放大眼白、收窄鼻子）' },
        { id: 'bloat', name: '膨胀', key: 'KeyB', hint: '向外膨胀（放大眼睛、加宽形状）' },
        { id: 'pushleft', name: '左推', key: 'KeyL', hint: '垂直笔迹方向推动（瘦脸、改嘴角）' },
        { id: 'reconstruct', name: '重建', key: 'KeyE', hint: '把笔刷内恢复到未变形（按模式）' },
        { id: 'freeze', name: '冻结', key: 'KeyF', hint: '把区域保护起来，之后的工具不影响它' },
        { id: 'thaw', name: '解冻', key: 'KeyD', hint: '解除冻结保护' },
        { id: 'hand', name: '抓手', key: 'KeyH', hint: '按住拖动平移画面；再点一次 / 按 H / Esc 回到上一个工具' },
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
    let regionBtn = null
    let fitBtn = null
    let cmpBtn = null
    let wholeView = false   // 当前是否缩到整张图看整体效果

    // 框选区域（图像像素）与视图：液化自己维护缩放 / 平移，
    // 框选后把区域放大到窗口里，退出液化也不会改变原来的浏览视图。
    let region = null       // { x0, y0, x1, y1 }，null 表示还没确认区域
    let selecting = false   // 正在框选（此时不涂抹）
    let selRect = null      // 正在拖 / 待确认的矩形（图像像素）
    let selStart = null
    let prevRegion = null   // 取消框选时恢复
    const viewC = { centerX: 0, centerY: 0, scale: 0 }
    let viewAngleKey = 0    // 上次同步时的旋转角（转 90° 后要重新把区域摆进可用区域）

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
    let lastBrushTool = 'forward'   // 进入抓手前的笔刷工具：再点一次抓手 / 按 H / Esc 取消时回到它
    let brushSize = F.CFG.BRUSH_DEF * 2   // 直径（图像像素）
    let pressure = 100
    let soft = 30            // 柔化：落笔时把变形场往邻域平滑场靠拢的比例，越大越圆滑
    let density = 50
    let rate = 50
    let reconMode = 'revert'
    let showGrid = false
    let comparing = false

    // 「本轮」= 当前这次框选确认之后做的修改。
    // 确认选框时拍一份场与滑块值的底片；「丢弃本轮」把场整体恢复到底片、
    // 并回到框选阶段，之前几轮（换选区前）的调整保留。
    let roundId = 0
    let roundBase = null    // { xy, mask, maxDisp, touched, face, region, maskUsed }
    let resetBusy = false

    let cursor = null
    let altDown = false      // 按住 Alt：临时抓手，左键拖动平移画面
    let shiftDown = false    // 按住 Shift：旋转工具临时反向
    let spaceDown = false
    let cmpBtnDown = false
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

    // 人脸识别液化
    let face = null             // 识别结果（关键点度量）
    let faceStroke = false      // 一次滑块拖动合并为一步撤销
    let faceStrokeDelta = null  // 本次滑块笔迹累计的滑块增量（id -> 滑块单位），撤销时按它还原显示
    let faceBusy = false
    let supportFace = false
    const faceValues = {}       // 滑块 id -> -100..100
    const faceInputs = {}       // 滑块 id -> input 元素
    const faceVals = {}         // 滑块 id -> 数值文本元素
    let faceBtn = null, faceResetBtn = null, faceHint = null, faceSlidersEl = null
    let faceToggle = null, faceRow = null, faceCloseBtn = null
    let facePanelOpen = false   // 「人脸优化」展开状态（展开即人脸模式：自动识别并锁住手动工具）

    const info = (msg) => { if (hook && hook.info) hook.info(msg) }
    const el = (id) => document.getElementById(id)
    const imgEl = () => document.getElementById('img-single')

    // ===== 参数记忆 =====
    function loadCfg() {
        try {
            const o = JSON.parse(localStorage.getItem(CFG_KEY) || 'null')
            if (!o) return
            // 工具不记忆：每次进入都从「推」开始（旧配置里的 tool 字段忽略）
            if (o.brushSize >= F.CFG.BRUSH_MIN * 2 && o.brushSize <= F.CFG.BRUSH_MAX * 2) brushSize = o.brushSize
            if (o.pressure >= 1 && o.pressure <= 100) pressure = o.pressure
            if (o.soft >= 0 && o.soft <= 100) soft = o.soft
            if (o.density >= 0 && o.density <= 100) density = o.density
            if (o.rate >= 1 && o.rate <= 100) rate = o.rate
            if (['revert', 'rigid', 'smooth'].includes(o.reconMode)) reconMode = o.reconMode
            showGrid = !!o.showGrid
        } catch (e) { /* localStorage 不可用时忽略 */ }
    }

    function saveCfg() {
        try {
            localStorage.setItem(CFG_KEY, JSON.stringify({
                brushSize, pressure, soft, density, rate, reconMode, showGrid,
            }))
        } catch (e) { /* localStorage 不可用则忽略 */ }
    }

    // ===== 几何 =====
    // 视图由液化自己维护：centerX / centerY 是「图像中心」在画布上的位置，scale 是屏幕像素 / 图像像素。
    function viewAngle() { return (hook && hook.angle ? hook.angle() : 0) * Math.PI / 2 }

    // 图片可用区域 = 整个视口：和普通浏览 / 标注 / 水印 / 填充一样，图片在视口里居中，
    // 半透明的操作条浮在图片上。不要再从操作条底部开始算，否则图片会被整体压到操作条
    // 下方，顶部按钮所在的那一条就只剩空白背景（也浪费了一块可用高度）。
    function stageArea() {
        return {
            x: 0, y: 0,
            w: Math.max(64, canvas.width),
            h: Math.max(64, canvas.height),
        }
    }

    // 操作条底部（画布坐标）：只用于顶部提示条 / toast 避让，不影响图片摆放
    function barBottom() {
        if (!canvas || !bar) return 0
        const br = bar.getBoundingClientRect()
        if (!br.height) return 0
        return Math.max(0, br.bottom - canvas.getBoundingClientRect().top)
    }

    // 把图像里的矩形（按当前旋转）完整摆进可用区域，最多放大到 maxZoom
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
        // 区域中心对准可用区域中心
        const rcx = (r.x0 + r.x1) / 2, rcy = (r.y0 + r.y1) / 2
        const dx = (rcx - W / 2) * sc, dy = (rcy - H / 2) * sc
        const ca = Math.cos(ang), sa = Math.sin(ang)
        viewC.centerX = a.x + a.w / 2 - (dx * ca - dy * sa)
        viewC.centerY = a.y + a.h / 2 - (dx * sa + dy * ca)
    }

    function refitView() {
        if (!active || !W) return
        if (selecting || !region) fitRectToStage({ x0: 0, y0: 0, x1: W, y1: H }, 1)
        else fitRectToStage(region, 8)
    }

    function computeView() {
        if (!canvas || !W || !H || !(viewC.scale > 0)) return null
        return {
            W: W, H: H,
            canvasW: canvas.width, canvasH: canvas.height,
            centerX: viewC.centerX,
            centerY: viewC.centerY,
            scale: viewC.scale,
            angle: viewAngle(),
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
        let changed = false
        if (canvas.width !== vw || canvas.height !== vh) {
            canvas.width = vw
            canvas.height = vh
            changed = true
        }
        if (overlay.width !== vw || overlay.height !== vh) {
            overlay.width = vw
            overlay.height = vh
            // 重设尺寸会清空画布，需要重画覆盖层
            pendingScreen = { full: true }
            changed = true
        }
        return changed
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
        if (useGL) ok = gl.render(field, source, view, {
            quality: !!quality, live: !!stroke, identity: comparing,
            pad: stroke ? brushSize + 48 : 24,
        })
        if (!ok && cpu) cpu.preview(canvas.getContext('2d'), field, source, view, { fast: false, identity: comparing })
        drawOverlay()
    }

    function renderDirty(rect, quality) {
        if (!active || !field || !source) return
        if (useGL) {
            if (!gl.render(field, source, view, {
                quality: !!quality, rect: rect, live: !!stroke, identity: comparing,
                pad: stroke ? brushSize + 48 : 24,
            })) {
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
        cpu.preview(canvas.getContext('2d'), field, source, view, { fast: false, identity: comparing })
    }

    // 图像坐标矩形并集（x0/y0/x1/y1）。
    // 注意不能直接用 LiquifyField.rectUnion：那个按格点下标 i0/j0/i1/j1 合并，
    // 一帧里落了两笔以上就会把图像矩形并成 undefined（脏矩形变 NaN，画面整帧不刷新）。
    function unionImageRect(a, b) {
        if (!a) return b
        if (!b) return a
        return {
            x0: Math.min(a.x0, b.x0),
            y0: Math.min(a.y0, b.y0),
            x1: Math.max(a.x1, b.x1),
            y1: Math.max(a.y1, b.y1),
        }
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
        // 上一帧之后积攒的指针采样在这里落笔：本帧画到的就是鼠标最新位置
        if (stroke) drainStrokeSamples()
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

    // ===== 对比原图 =====
    // 按住「对比」按钮或空格键：把位移场当成恒等场渲染，看到的就是未液化（未调整）的原图，
    // 松开立刻回到当前效果。只重绘一次全屏，不碰场数据，所以对比后撤销栈 / 滑块值都不变。
    let statusBeforeCompare = ''
    function setComparing(on) {
        const next = !!on && active
        if (comparing === next) return
        comparing = next
        if (cmpBtn) cmpBtn.classList.toggle('on', next)
        if (next) {
            statusBeforeCompare = statusEl ? statusEl.textContent : ''
            setStatus('对比原图：按住时显示液化前的样子（缩放仍可用），松开回到当前效果')
        } else {
            if (statusBeforeCompare) setStatus(statusBeforeCompare)
            statusBeforeCompare = ''
        }
        if (active) renderFull(true)     // 内部会重画覆盖层
    }

    // 两个来源都能触发「看原图」：空格、对比按钮。任何一个还按着就保持原图
    function refreshCompare() {
        setComparing(spaceDown || cmpBtnDown)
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
        if (showGrid && !stroke && !selecting) drawGrid(ctx)
        // 五官示意只在未调整时显示：一旦滑块动过，画面已经变形，标记位置会误导
        if (face && !faceTouched()) drawFaceMarks(ctx)
        if (selecting) {
            drawSelection(ctx)
            const hasSel = selRect && (selRect.x1 - selRect.x0) > 0.5 && (selRect.y1 - selRect.y0) > 0.5
            if (!hasSel) drawStageHint(ctx, tool === 'hand'
                ? '抓手：拖动平移画面；再按 H / 点抓手 / 按 W 等工具键取消'
                : '拖出要液化的区域，松手即开始（按 Enter 处理整张图）')
        } else if (region) drawRegionBorder(ctx)
        // 人脸模式只调滑块、抓手只平移：都不显示笔刷圈，避免误以为还能涂抹
        if (cursor && !selecting && !faceMode() && tool !== 'hand') drawBrush(ctx, cursor.x, cursor.y)
    }

    // 框选阶段的顶部提示条
    function drawStageHint(ctx, text) {
        const a = stageArea()
        ctx.save()
        ctx.font = '13px system-ui, sans-serif'
        const tw = ctx.measureText(text).width
        const pad = 14
        const w = Math.min(a.w - 24, tw + pad * 2)
        const h = 30
        const x = a.x + (a.w - w) / 2
        // 提示条跟着操作条走（图片在操作条下面也能看见），但别被拖出视口
        const y = Math.max(10, Math.min(barBottom() + 10, a.h - h - 10))
        ctx.beginPath()
        if (ctx.roundRect) ctx.roundRect(x, y, w, h, 8)
        else ctx.rect(x, y, w, h)
        ctx.fillStyle = 'rgba(0, 0, 0, 0.55)'
        ctx.fill()
        ctx.fillStyle = 'rgba(255, 255, 255, 0.96)'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(text, x + w / 2, y + h / 2 + 0.5, w - pad)
        ctx.restore()
    }

    function faceTouched() {
        const FL = root.FaceLiquify
        if (!FL) return false
        for (const d of FL.SLIDERS) if (faceValues[d.id]) return true
        return false
    }

    // 人脸关键部位示意：虚线椭圆标出眼睛 / 鼻子 / 嘴，便于确认识别结果
    function drawFaceMarks(ctx) {
        const sc = view.scale
        const ang = view.angle + Math.atan2(face.sin, face.cos)
        const ell = (c, rx, ry) => {
            const p = imageToScreen(c.x, c.y)
            ctx.beginPath()
            ctx.ellipse(p[0], p[1], Math.max(3, rx * sc), Math.max(2, ry * sc), ang, 0, Math.PI * 2)
            ctx.stroke()
        }
        ctx.save()
        ctx.strokeStyle = 'rgba(255, 196, 64, 0.9)'
        ctx.lineWidth = 1
        ctx.setLineDash([4, 3])
        for (const e of face.eyes) ell(e, face.eyeW * 0.55, face.eyeW * 0.34)
        ell(face.noseC, face.noseW * 0.45, face.noseW * 0.55)
        ell(face.mouthC, face.mouthW * 0.5, face.mouthW * 0.24)
        ctx.restore()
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

    // 图像坐标 -> 覆盖层坐标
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

    // 覆盖层坐标 -> 图像坐标（不裁剪）
    function screenToImage(sx, sy) {
        const ang = viewAngle()
        const dx = sx - viewC.centerX, dy = sy - viewC.centerY
        const cosB = Math.cos(-ang), sinB = Math.sin(-ang)
        const lx = dx * cosB - dy * sinB
        const ly = dx * sinB + dy * cosB
        return { x: lx / viewC.scale + W / 2, y: ly / viewC.scale + H / 2 }
    }

    // 指针位置 -> 图像坐标；图片外返回 null（与原来 imgNormFromClient 的行为一致）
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

    // 框选用：超出图片时夹到图片边缘，拖到画布外也能框到边
    function clampToImage(clientX, clientY) {
        const o = overlayOffset()
        const p = screenToImage(clientX - o.x, clientY - o.y)
        return {
            x: Math.max(0, Math.min(W, p.x)),
            y: Math.max(0, Math.min(H, p.y)),
        }
    }

    // 框选中的矩形：四角压暗 + 虚线框 + 尺寸标签
    function drawSelection(ctx) {
        if (!selRect) return
        if (selRect.x1 - selRect.x0 < 1 || selRect.y1 - selRect.y0 < 1) return
        const vw = overlay.width, vh = overlay.height
        const corners = [
            [selRect.x0, selRect.y0], [selRect.x1, selRect.y0],
            [selRect.x1, selRect.y1], [selRect.x0, selRect.y1],
        ].map((p) => imageToScreen(p[0], p[1]))
        const path = () => {
            ctx.beginPath()
            ctx.moveTo(corners[0][0], corners[0][1])
            for (let i = 1; i < 4; i++) ctx.lineTo(corners[i][0], corners[i][1])
            ctx.closePath()
        }
        // 区域外压暗：整块画布 + 区域路径，evenodd 挖空
        ctx.save()
        ctx.beginPath()
        ctx.rect(0, 0, vw, vh)
        ctx.moveTo(corners[0][0], corners[0][1])
        for (let i = 1; i < 4; i++) ctx.lineTo(corners[i][0], corners[i][1])
        ctx.closePath()
        ctx.fillStyle = 'rgba(0, 0, 0, 0.42)'
        ctx.fill('evenodd')

        path()
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)'
        ctx.lineWidth = 3
        ctx.stroke()
        path()
        ctx.strokeStyle = '#fff'
        ctx.lineWidth = 1
        ctx.setLineDash([6, 4])
        ctx.stroke()
        ctx.setLineDash([])

        // 尺寸标签
        const w = Math.round(selRect.x1 - selRect.x0), h = Math.round(selRect.y1 - selRect.y0)
        if (w > 0 && h > 0) {
            let minX = Infinity, minY = Infinity, maxY = -Infinity
            for (const c of corners) {
                if (c[0] < minX) minX = c[0]
                if (c[1] < minY) minY = c[1]
                if (c[1] > maxY) maxY = c[1]
            }
            const text = w + ' × ' + h
            ctx.font = '12px system-ui, sans-serif'
            const tw = ctx.measureText(text).width
            const bx = Math.max(4, minX)
            const by = maxY + 8 + 16 > vh ? maxY - 24 : maxY + 8
            ctx.fillStyle = 'rgba(0, 0, 0, 0.62)'
            ctx.fillRect(bx, by, tw + 10, 18)
            ctx.fillStyle = '#fff'
            ctx.textBaseline = 'middle'
            ctx.fillText(text, bx + 5, by + 9)
        }
        ctx.restore()
    }

    // 已确认的区域边框：缩小查看时提示液化范围（放大到铺满窗口时基本在画面外）
    function drawRegionBorder(ctx) {
        if (!region || selecting) return
        // 整图就不画边框了（会贴在图片边缘上，像多了一圈虚线）
        if (region.x0 <= 0 && region.y0 <= 0 && region.x1 >= W && region.y1 >= H) return
        const p = [
            [region.x0, region.y0], [region.x1, region.y0],
            [region.x1, region.y1], [region.x0, region.y1],
        ].map((q) => imageToScreen(q[0], q[1]))
        ctx.save()
        ctx.beginPath()
        ctx.moveTo(p[0][0], p[0][1])
        for (let i = 1; i < 4; i++) ctx.lineTo(p[i][0], p[i][1])
        ctx.closePath()
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)'
        ctx.lineWidth = 1
        ctx.setLineDash([8, 6])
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
        // 落点间距按笔刷半径的比例：默认密度 50 ≈ 0.09R，推起来更连贯（原来的 0.25R 会有明显的串珠感）
        return Math.max(0.75, brushRadius() * Math.max(0.03, (1 - density / 100) * 0.18))
    }

    function inRegion(px, py) {
        if (!region) return true
        return px >= region.x0 && px <= region.x1 && py >= region.y0 && py <= region.y1
    }

    function dabAt(px, py, amount, dx, dy) {
        if (!field) return null
        // 只在框选区域内落笔，区域外保持原样
        if (!inRegion(px, py)) return null
        const toolId = tool
        const opts = {
            cx: px, cy: py, r: brushRadius(), amount: amount,
            dx: dx || 0, dy: dy || 0,
            dir: shiftDown ? -1 : 1,
            mode: reconMode,
            soft: soft / 100,
        }
        const rect = field.applyDab(toolId, opts)
        if (!rect) return null
        touched = true
        pendingFieldRect = F.rectUnion(pendingFieldRect, rect)
        const R = brushRadius()
        pendingImage = unionImageRect(pendingImage, {
            x0: px - R, y0: py - R, x1: px + R, y1: py + R,
        })
        if (toolId === 'freeze' || toolId === 'thaw') maskDirty = F.rectUnion(maskDirty, rect)
        scheduleFrame()
        return rect
    }

    // 一笔中的一个指针采样：换算到图像坐标后落点。
    // 沿路径按「密度」间距补点，最后再在指针当前位置补一笔（位移用剩下的一小段），
    // 这样画面始终贴着鼠标，不会因为要等攒够一个间距而落后半拍。
    function strokeDabMove(x, y, amount, pen) {
        if (!stroke) return
        const n = imageFromClient(x, y)
        if (!n) {
            // 指针在图片外：留一条「断点」，回来时不要连成一条长直线
            stroke.last = null
            return
        }
        const px = n.x, py = n.y
        if (!stroke.last) {
            stroke.last = { x: px, y: py }
            dabAt(px, py, amount, 0, 0)
            return
        }
        const dx = px - stroke.last.x, dy = py - stroke.last.y
        const dist = Math.sqrt(dx * dx + dy * dy)
        if (dist < 0.75) return
        const spacing = spacingPx()
        const ux = dx / dist, uy = dy / dist
        let cx = stroke.last.x, cy = stroke.last.y
        if (dist >= spacing) {
            const steps = Math.floor(dist / spacing)
            for (let k = 0; k < steps; k++) {
                cx += ux * spacing
                cy += uy * spacing
                dabAt(cx, cy, amount, ux * spacing, uy * spacing)
            }
        }
        // 末尾不足一个间距的这一小段也落一笔在指针当前位置
        const rx = px - cx, ry = py - cy
        if (rx * rx + ry * ry > 1e-6) dabAt(px, py, amount, rx, ry)
        stroke.last = { x: px, y: py }
        if (pen) stroke.pen = true
    }

    // 指针移动先只入队，真正落笔放到下一帧（flush）里做：
    // 高频指针 / 高回报率鼠标不会把主线程堵在事件回调里，渲染时用的又一定是最新位置。
    function queueStrokeSample(x, y, amount, pen) {
        if (!stroke) return
        if (!stroke.samples) stroke.samples = []
        stroke.samples.push({ x: x, y: y, amount: amount, pen: pen })
        if (stroke.samples.length > 256) stroke.samples.shift()
    }

    function drainStrokeSamples() {
        if (!stroke || !stroke.samples || !stroke.samples.length) return
        const list = stroke.samples
        stroke.samples = []
        for (let i = 0; i < list.length; i++) {
            const s = list[i]
            strokeDabMove(s.x, s.y, s.amount, s.pen)
        }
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
            const n = imageFromScreen(cursor.x, cursor.y)
            if (n) dabAt(n.x, n.y, amount, 0, 0)
        }
        tickHandle = requestAnimationFrame(tick)
    }

    // 画布光标：抓手 / 临时抓手（空格 / Alt）/ 框选 / 人脸模式互相切换时统一在这里决定
    function syncCursor() {
        if (!overlay) return
        if (!active || !enabled) { overlay.style.cursor = ''; return }
        if (panning) { overlay.style.cursor = 'grabbing'; return }
        // 按住空格 / Alt 临时当抓手：左键拖动平移画面（按住空格时同时看原图，松手回到当前工具）
        if (spaceDown || altDown) { overlay.style.cursor = 'grab'; return }
        // 抓手选中后左键始终平移（框选阶段也一样）；要框选 / 涂抹按 W / S 等工具键切回画笔
        if (tool === 'hand') { overlay.style.cursor = 'grab'; return }
        if (faceMode()) { overlay.style.cursor = ''; return }
        if (selecting) { overlay.style.cursor = 'crosshair'; return }
        overlay.style.cursor = 'crosshair'
    }

    function onPointerDown(e) {
        if (!active || !enabled) return
        // 指针事件自带修饰键状态，比等待 keydown 更可靠（Alt+点击有时先到指针事件）
        altDown = !!e.altKey
        shiftDown = !!e.shiftKey
        if (e.button === 1 || (e.button === 0 && (altDown || spaceDown || tool === 'hand'))) {
            e.preventDefault()
            panning = { x: e.clientX, y: e.clientY }
            try { overlay.setPointerCapture(e.pointerId) } catch (er) { /* 忽略 */ }
            syncCursor()
            return
        }
        if (e.button !== 0) return
        e.preventDefault()
        try { overlay.setPointerCapture(e.pointerId) } catch (er) { /* 忽略 */ }
        if (selecting) {
            // 框选：拖出矩形，松手后自动进入液化（不用再按 Enter）
            const p = clampToImage(e.clientX, e.clientY)
            selStart = p
            selRect = { x0: p.x, y0: p.y, x1: p.x, y1: p.y }
            cursor = null
            setStatus('拖出区域后松手即开始液化，Esc 取消')
            scheduleFrame()
            return
        }
        if (faceMode()) {
            // 人脸模式（面板展开）只允许调滑块，画布上不落笔；平移 / 缩放仍然可用
            setStatus('人脸模式：拖动下方滑块微调五官；点「收起」回到手动液化')
            return
        }
        if (comparing) {
            // 正按住「对比」看原图：此时落笔看不到效果，先不响应
            return
        }
        cursor = { x: e.clientX - overlay.getBoundingClientRect().left, y: e.clientY - overlay.getBoundingClientRect().top }
        stroke = { last: null, ev: e, samples: [] }
        lastTick = 0
        field.beginStroke()
        strokeDabMove(e.clientX, e.clientY, pressureAmount(e), e.pointerType === 'pen')
        if (isTimeTool(tool)) {
            if (!tickHandle) tickHandle = requestAnimationFrame(tick)
        }
        updateButtons()
        scheduleFrame()
    }

    function onPointerMove(e) {
        if (!active || !enabled) return
        // 反向修饰键以指针事件为准：按下 Shift 后才落笔 / 拖动中也实时生效
        shiftDown = !!e.shiftKey
        const cr = overlay.getBoundingClientRect()
        cursor = (selecting || faceMode()) ? null : { x: e.clientX - cr.left, y: e.clientY - cr.top }
        if (panning) {
            const dx = e.clientX - panning.x, dy = e.clientY - panning.y
            panning.x = e.clientX
            panning.y = e.clientY
            panBy(dx, dy)
            return
        }
        if (selecting) {
            if (selStart) {
                const p = clampToImage(e.clientX, e.clientY)
                selRect = {
                    x0: Math.min(selStart.x, p.x), y0: Math.min(selStart.y, p.y),
                    x1: Math.max(selStart.x, p.x), y1: Math.max(selStart.y, p.y),
                }
                scheduleFrame()
            }
            return
        }
        if (stroke) {
            stroke.ev = e
            if (!isTimeTool(tool)) {
                // 快速拖动时一个 pointermove 里可能有多个采样点：全部入队，下一帧按顺序落笔
                const list = (e.getCoalescedEvents && e.getCoalescedEvents()) || null
                if (list && list.length > 1) {
                    for (const ce of list) {
                        stroke.ev = ce
                        queueStrokeSample(ce.clientX, ce.clientY, pressureAmount(ce), ce.pointerType === 'pen')
                    }
                    stroke.ev = e
                } else {
                    queueStrokeSample(e.clientX, e.clientY, pressureAmount(e), e.pointerType === 'pen')
                }
            }
        }
        scheduleFrame()
    }

    function endStroke(e) {
        if (!active) return
        if (panning) {
            panning = null
            syncCursor()
            return
        }
        if (selecting) {
            selStart = null
            const r = selRect
            const valid = r && (r.x1 - r.x0) >= 8 && (r.y1 - r.y0) >= 8
            // 拖框松手就直接进入液化，不用再按 Enter 确认。
            // 只在 pointerup 时自动确认：pointercancel / 失焦 / 丢捕获都只当作取消这次拖动。
            if (valid && e && e.type === 'pointerup') {
                confirmSelection()
                return
            }
            if (!valid) selRect = null
            if (e && e.type === 'pointerup') {
                setStatus('拖出要液化的区域，松手即开始（不框选则按 Enter 处理整张图）')
            }
            scheduleFrame()
            return
        }
        if (!stroke) return
        // 松手前先把还没处理完的采样落掉，否则最后一段笔迹会丢
        drainStrokeSamples()
        stroke = null
        if (tickHandle) { cancelAnimationFrame(tickHandle); tickHandle = 0 }
        if (field.endStroke()) {
            tagRoundStep()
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

    // 统一的笔刷大小设置（键盘 [ ] 与 Ctrl + 滚轮共用）
    function setBrushSize(px) {
        const lo = F.CFG.BRUSH_MIN * 2, hi = F.CFG.BRUSH_MAX * 2
        const next = Math.max(lo, Math.min(hi, px))
        if (Math.abs(next - brushSize) < 0.01) return false
        brushSize = next
        syncParams()
        saveCfg()
        drawOverlay()
        setStatus('笔刷 ' + Math.round(brushSize) + ' px')
        return true
    }

    // ===== 视图：平移 / 缩放（液化自己的视图，不改变 renderer 的浏览视图）=====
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
        scheduleFrame()
    }

    function wholeFitScale() {
        if (!canvas) return 1
        const a = stageArea()
        const odd = Math.round(viewAngle() / (Math.PI / 2)) % 2 !== 0
        const dw = odd ? H : W, dh = odd ? W : H
        return Math.min(a.w / Math.max(1, dw), a.h / Math.max(1, dh), 1)
    }

    // 以指针为中心缩放：指针下的那个图像点在缩放前后保持不动
    function zoomAt(clientX, clientY, factor) {
        if (!canvas || !(viewC.scale > 0)) return
        const o = overlayOffset()
        const sx = clientX - o.x, sy = clientY - o.y
        const before = screenToImage(sx, sy)
        const minSc = Math.max(0.02, wholeFitScale() * 0.4)
        viewC.scale = Math.max(minSc, Math.min(16, viewC.scale * factor))
        if (wholeView) {
            wholeView = false
            updateFitBtn()
            const d = TOOL_DEFS.find((t) => t.id === tool)
            if (d) setStatus(d.name + '：' + d.hint)
        }
        const p = imageToScreen(before.x, before.y)
        viewC.centerX += sx - p[0]
        viewC.centerY += sy - p[1]
        clampViewCenter()
        scheduleFrame()
    }

    function onWheel(e) {
        if (!active || !enabled) return
        e.preventDefault()
        e.stopPropagation()
        // Ctrl + 滚轮：调整笔刷大小（向上变大）；其它情况缩放视图，不会翻页。
        // 说明：Chromium 里触摸板双指捏合也会带 ctrlKey，macOS 上捏合会改笔刷大小而不是缩放画布；
        // 本项目以 Windows / ARM Linux 为主，这一取舍可接受。
        if (e.ctrlKey || e.metaKey) {
            let dy = e.deltaY
            if (e.deltaMode === 1) dy *= 16      // 按行
            else if (e.deltaMode === 2) dy *= 400 // 按页
            // 一格滚轮（deltaY = 100）≈ 10%，触摸板的小增量也能平滑变化
            const k = Math.max(-2, Math.min(2, -dy / 100))
            if (k) setBrushSize(brushSize * Math.pow(1.1, k))
            return
        }
        zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.1 : 1 / 1.1)
    }

    // ===== 撤销 / 重做 / 还原 =====
    function undo() {
        if (!active || !field) return
        if (faceStroke) commitFaceStroke()
        const top = field.undoStack[field.undoStack.length - 1]
        const op = top && top.__face
        const roundMark = top && top.__round
        const r = field.undo()
        if (!r) { info('没有可撤销的液化笔迹'); return }
        if (op || roundMark) {
            // 这一步是人脸滑块 / 本轮改动：撤销后把标记挪到重做栈刚压入的快照上
            const moved = field.redoStack[field.redoStack.length - 1]
            if (moved) {
                if (op) moved.__face = op
                if (roundMark) moved.__round = roundMark
            }
            if (op) shiftFaceValues(op, -1)
        }
        rebaseRoundIfClean()
        afterHistory()
        info(op ? '已撤销一步人脸调整（滑块数值同步回退）' : '已撤销一步')
    }

    function redo() {
        if (!active || !field) return
        if (faceStroke) commitFaceStroke()
        const top = field.redoStack[field.redoStack.length - 1]
        const op = top && top.__face
        const roundMark = top && top.__round
        const r = field.redo()
        if (!r) { info('没有可重做的液化笔迹'); return }
        if (op || roundMark) {
            const moved = field.undoStack[field.undoStack.length - 1]
            if (moved) {
                if (op) moved.__face = op
                if (roundMark) moved.__round = roundMark
            }
            if (op) shiftFaceValues(op, 1)
        }
        rebaseRoundIfClean()
        afterHistory()
        info(op ? '已重做一步人脸调整（滑块数值同步恢复）' : '已重做一步')
    }

    // 撤销 / 重做一步人脸笔迹：滑块值按增量回退，保持显示与实际变形一致。
    // sign = -1 撤销、+1 重做；增量为 0 的项跳过。
    function shiftFaceValues(delta, sign) {
        if (!delta) return
        let changed = false
        for (const id in delta) {
            const d = delta[id]
            if (!d) continue
            const prev = faceValues[id] || 0
            const next = Math.round(prev + sign * d)
            if (next !== prev) { faceValues[id] = next; changed = true }
        }
        if (changed) syncFaceInputs()
    }

    function afterHistory() {
        if (useGL) gl.uploadField(field, null)
        pendingFieldRect = null
        pendingScreen = null
        renderFull(true)
        updateButtons()
        notifyUnsaved()
    }

    // ===== 本轮底片 / 丢弃本轮 =====
    // 确认选框时拍一份底片：记下这一轮开始时的场、蒙版、滑块值、选框和「是否已有改动」。
    // 「丢弃本轮」用它整体恢复，比逐步撤销更可靠（撤销栈只有 30 步）。
    function captureRoundBase() {
        if (!field) return
        roundId++
        roundBase = {
            xy: new Float32Array(field.xy),
            mask: new Uint8Array(field.mask),
            maxDisp: field.maxDisp,
            touched: touched,
            face: Object.assign({}, faceValues),
            maskUsed: maskUsed,
            // 本轮确认后的选框：丢弃后仍留在这块区域里，而不是退回上一轮 / 框选阶段
            region: region ? { x0: region.x0, y0: region.y0, x1: region.x1, y1: region.y1 } : null,
        }
        updateButtons()
    }

    // 撤销 / 重做动到了本轮之前的笔迹时，把底片挪到当前状态：
    // 底片只代表「本轮开始时」，前几轮的改动被撤销后不能再被「丢弃本轮」带回来。
    function rebaseRoundIfClean() {
        if (!roundBase || !field || roundDirty()) return
        roundBase.xy.set(field.xy)
        roundBase.mask.set(field.mask)
        roundBase.maxDisp = field.maxDisp
        roundBase.touched = touched
        roundBase.maskUsed = maskUsed
        for (const id in faceValues) roundBase.face[id] = faceValues[id] || 0
    }

    // 给刚压入撤销栈的这一步打上轮次标记，丢弃本轮时据此弹出本轮产生的撤销步
    function tagRoundStep() {
        if (!roundBase || !field) return
        const snap = field.undoStack[field.undoStack.length - 1]
        if (snap) snap.__round = roundId
    }

    // 本轮是否有还没撤销的改动：撤销栈顶是本轮的步（或滑块正在拖动）
    function roundDirty() {
        if (!roundBase || !field) return false
        if (faceStroke) return true
        const top = field.undoStack[field.undoStack.length - 1]
        return !!(top && top.__round === roundId)
    }

    // 丢弃本轮：场 / 冻结蒙版 / 人脸滑块整体回到本轮框选确认时的样子。
    // 选区、缩放和已识别的人脸都保留，留在同一块区域里接着调；之前几轮的调整不受影响。
    function discardRound() {
        if (!active || !field || selecting || !roundBase) return
        if (!roundDirty()) { info('本轮还没有液化改动，无需丢弃'); return }
        // 拖动 / 滑块拖到一半：直接取消未结束的笔迹，稍后整体回写底片
        if (faceStroke) { faceStroke = false; faceStrokeDelta = null }
        if (stroke) {
            stroke = null
            if (tickHandle) { cancelAnimationFrame(tickHandle); tickHandle = 0 }
        }
        field.xy.set(roundBase.xy)
        field.mask.set(roundBase.mask)
        field.maxDisp = roundBase.maxDisp
        field.fieldVersion++
        field.pending = null
        field.strokeDirty = null
        // 本轮压入的撤销步作废（之前轮次的撤销历史继续有效）
        while (field.undoStack.length && field.undoStack[field.undoStack.length - 1].__round === roundId) field.undoStack.pop()
        field.redoStack.length = 0
        // 人脸滑块数值恢复到底片；已识别的人脸保留，可以直接接着调
        for (const id in faceValues) faceValues[id] = roundBase.face[id] || 0
        syncFaceInputs()
        touched = roundBase.touched
        maskDirty = { i0: 0, j0: 0, i1: field.gw - 1, j1: field.gh - 1 }
        maskUsed = roundBase.maskUsed
        // 留在本轮选框里：只恢复画面，不退回框选阶段，也不缩小到整图
        region = roundBase.region || region
        prevRegion = region
        selecting = false
        wholeView = false
        selRect = null
        selStart = null
        cursor = null
        syncCursor()
        refitView()
        pendingScreen = { full: true }
        pendingImage = null
        pendingFieldRect = null
        if (useGL && gl) gl.uploadField(field, null)
        // 底片保留：在同一选区里继续改坏后还能再丢弃一次
        updateRegionBtn()
        updateButtons()
        const d = TOOL_DEFS.find((t) => t.id === tool)
        if (d) setStatus(d.name + '：' + d.hint)
        scheduleFrame()
        notifyUnsaved()
        info('已丢弃本轮液化，回到本轮框选时的状态；之前轮次的调整保留')
    }

    // 全部还原会清空所有轮次的调整：先确认一次，避免误点
    async function resetAll() {
        if (!active || !field || resetBusy) return
        if (!touched) { info('还没有液化改动，无需还原'); return }
        resetBusy = true
        let ok = true
        try {
            if (hook && hook.invoke) {
                const r = await hook.invoke({ type: 'confirm-liquify-reset' })
                ok = !!(r && r.ok)
            } else {
                ok = window.confirm('全部还原会清空所有液化变形与冻结蒙版（包括前面几轮的调整），确定吗？')
            }
        } catch (e) {
            ok = true
        } finally {
            resetBusy = false
        }
        if (!ok || !active || !field) return
        // 滑块拖动到一半点「全部还原」：取消这次未结束的笔迹，避免之后松手又压一步空撤销
        faceStroke = false
        faceStrokeDelta = null
        field.resetAll()
        if (useGL) gl.uploadField(field, null)
        pendingFieldRect = null
        pendingScreen = null
        pendingImage = null
        maskDirty = { i0: 0, j0: 0, i1: field.gw - 1, j1: field.gh - 1 }
        maskUsed = false
        touched = false
        resetFaceValues(false)
        // 全部还原后本轮底片也失效（之后要丢弃只能重新框选一轮）
        roundBase = null
        roundId++
        renderFull(true)
        updateButtons()
        notifyUnsaved()
        info('已还原全部液化效果')
    }

    // ===== 人脸识别液化 =====
    // 识别一次后得到 6 个滑块；每次滑块变化只把「变化量」对应的位移增量加到场里，
    // 所以来回拖动严格可逆，也不会破坏此前手绘的笔迹。
    function buildFaceSliders() {
        const FL = root.FaceLiquify
        if (!FL || !faceSlidersEl || faceSlidersEl.dataset.built) return
        faceSlidersEl.dataset.built = '1'
        const frag = document.createDocumentFragment()
        for (const d of FL.SLIDERS) {
            const label = document.createElement('label')
            label.className = 'liquify-face-slider'
            label.title = d.name + '：' + d.hint + '（范围 −100 ~ +100，双击归零）'
            label.appendChild(document.createTextNode(d.name))
            const input = document.createElement('input')
            input.type = 'range'
            input.min = '-100'
            input.max = '100'
            input.step = '1'
            input.value = '0'
            input.title = d.name + '：' + d.hint + '（范围 −100 ~ +100）'
            label.appendChild(input)
            // 当前数值：拖动时实时更新，正数带 +，零显示 0，避免只有轨道看不出改了多少
            const val = document.createElement('output')
            val.className = 'liquify-face-val'
            val.textContent = '0'
            label.appendChild(val)
            frag.appendChild(label)
            faceInputs[d.id] = input
            faceVals[d.id] = val
            faceValues[d.id] = 0
            input.addEventListener('input', () => onFaceSlider(d.id, parseFloat(input.value) || 0))
            input.addEventListener('change', commitFaceStroke)
            input.addEventListener('pointerup', commitFaceStroke)
            input.addEventListener('blur', commitFaceStroke)
            input.addEventListener('dblclick', () => setFaceSlider(d.id, 0))
            // 拖动滑块时不要触发操作条的拖动 / 焦点抢走
            input.addEventListener('pointerdown', (e) => e.stopPropagation())
        }
        faceSlidersEl.appendChild(frag)
    }

    // 滑块的数值文案：0 显示 0，其余带符号（+35 / -20），三位数也不会撑动布局
    function faceValText(v) {
        const n = Math.round(v || 0)
        if (!n) return '0'
        return (n > 0 ? '+' : '-') + Math.abs(n)
    }

    function setFaceVal(id, v) {
        const node = faceVals[id]
        if (node) node.textContent = faceValText(v)
    }

    function syncFaceInputs() {
        const FL = root.FaceLiquify
        if (!FL) return
        for (const d of FL.SLIDERS) {
            const input = faceInputs[d.id]
            if (!input) continue
            const v = faceValues[d.id] || 0
            input.value = String(v)
            setFaceVal(d.id, v)
            if (input.parentNode) input.parentNode.classList.toggle('changed', !!v)
        }
    }

    function updateFaceUi() {
        if (!faceSlidersEl) return
        const show = !!face
        faceSlidersEl.classList.toggle('hidden', !show)
        if (faceHint) {
            faceHint.classList.toggle('hidden', show)
            faceHint.textContent = !supportFace ? '当前设备不支持人脸识别（缺少 WebAssembly SIMD）'
                : (faceBusy ? '正在识别人脸…'
                    : (facePanelOpen ? '没有识别到人脸：可点「重新识别」，或点「收起」回到手动液化'
                        : '展开人脸优化后会自动识别人脸'))
        }
        if (faceResetBtn) faceResetBtn.classList.toggle('hidden', !show)
        if (faceBtn) {
            // 按钮只有图标（名称见 title / aria-label）：识别中置灰并让图标轻微呼吸，
            // 文字状态放到提示行与状态栏，按钮宽度不会因为文案变化而跳动
            faceBtn.disabled = faceBusy || !supportFace
            faceBtn.classList.toggle('busy', !!faceBusy)
            faceBtn.title = !supportFace
                ? '当前设备不支持人脸识别（缺少 WebAssembly SIMD）'
                : (faceBusy
                    ? '正在识别人脸…'
                    : (face
                        ? '重新识别人脸：按当前框选区域再识别一次（已有的人脸调整会先撤销，手绘笔迹不受影响）'
                        : '识别人脸：按当前框选区域识别（展开「人脸优化」时会自动识别；模型只在第一次时加载）'))
            faceBtn.setAttribute('aria-label', faceBusy ? '正在识别人脸' : (face ? '重新识别人脸' : '识别人脸'))
        }
        if (faceToggle) {
            faceToggle.classList.toggle('has-face', !!face)
            faceToggle.classList.toggle('on', facePanelOpen)
            faceToggle.setAttribute('aria-expanded', facePanelOpen ? 'true' : 'false')
            faceToggle.title = !supportFace
                ? '人脸优化：当前设备不支持人脸识别（缺少 WebAssembly SIMD）'
                : (facePanelOpen ? '收起人脸优化，回到手动液化（滑块值与已识别人脸都保留）'
                    : '人脸优化：展开后自动识别人脸；人脸模式下只能调滑块，收起后回到手动工具')
        }
        updateFaceLock()
    }

    // 人脸模式（面板展开）锁住手动液化操作：第 2 行笔刷参数整行隐藏（原位换成
    // 人脸滑块那一行），9 个笔刷工具按钮置灰（抓手仍可用）；画布上不再落笔、也不显示笔刷圈。
    // 平移 / 缩放 / 对比 / 全图仍然可用；不支持人脸的设备不进入人脸模式、不锁工具。
    function faceMode() {
        return !!(facePanelOpen && supportFace)
    }

    function updateFaceLock() {
        if (!bar) return
        const locked = faceMode()
        bar.querySelectorAll('.liquify-tool').forEach((b) => {
            // 抓手只平移、不改像素，人脸模式下仍然可用
            b.disabled = locked && b.dataset.tool !== 'hand'
        })
        // 第 2 行笔刷参数在脸模式下没有意义：整行收起，把位置让给第 3 行的人脸滑块
        const paramsRow = el('liquify-params-row')
        if (paramsRow) paramsRow.classList.toggle('hidden', locked)
        for (const id of ['liquify-size', 'liquify-pressure', 'liquify-soft', 'liquify-density', 'liquify-rate', 'liquify-recon']) {
            const n = el(id)
            if (n) n.disabled = locked
        }
    }

    // ===== 人脸优化：二级面板 =====
    // 展开即进入「人脸模式」：自动识别一次（已识别过则直接显示滑块），
    // 期间锁住手动液化操作；收起后回到手动工具。
    // 展开会改变操作条高度：提示条 / toast 要跟着避让（图片本身按整个视口居中，不移动）。
    function toggleFacePanel(open) {
        if (!faceRow || !faceToggle) return
        const next = open == null ? !facePanelOpen : !!open
        if (next === facePanelOpen) return
        facePanelOpen = next
        faceRow.classList.toggle('hidden', !next)
        if (faceCloseBtn) faceCloseBtn.blur()
        if (next && supportFace) {
            // 进入人脸模式：清掉笔刷圈，鼠标指针也不再是十字（画布不落笔）
            cursor = null
        }
        syncCursor()
        updateFaceUi()
        if (next) {
            if (!supportFace) {
                setStatus('当前设备不支持人脸识别（缺少 WebAssembly SIMD）；点「收起」回到手动液化')
            } else if (face) {
                setStatus('人脸模式：拖动下方滑块微调五官；点「收起」回到手动液化')
            } else {
                setStatus('正在识别人脸…')
                // 进入人脸模式就自动识别，不用再点「识别人脸」
                detectFace(true)
            }
        } else if (selecting) {
            setStatus('拖出要液化的区域，松手即开始（按 Enter 处理整张图）')
        } else {
            const d = TOOL_DEFS.find((t) => t.id === tool)
            if (d) setStatus(d.name + '：' + d.hint)
        }
        requestAnimationFrame(() => {
            if (!active) return
            ensureBarFits()
            relayoutForBar()
            updateBarMetrics()
            drawOverlay()
        })
    }

    // 操作条高度变化（展开 / 收起人脸面板、换行、拖动）只影响提示条与 toast 的避让位置；
    // 图片按整个视口居中，不跟着操作条移动，也就不会把用户自己的缩放 / 平移重置掉。
    function relayoutForBar() {
        if (!active) return
        pendingScreen = { full: true }
        scheduleFrame()
    }

    // 把操作条底部（相对视口顶部 + 12px 间距）写到 CSS 变量 `--liq-bar-h`：
    // toast 直接用它做 top，展开人脸面板、拖动操作条或窗口变化后都不会压住操作条。
    function updateBarMetrics() {
        const rootEl = document.documentElement
        if (!rootEl) return
        const vp = el('viewport')
        if (!active || !bar || !vp || bar.classList.contains('hidden')) {
            rootEl.style.removeProperty('--liq-bar-h')
            return
        }
        const br = bar.getBoundingClientRect()
        const vr = vp.getBoundingClientRect()
        const h = Math.max(0, Math.round(br.bottom - vr.top + 12))
        if (h > 0) rootEl.style.setProperty('--liq-bar-h', h + 'px')
    }

    function beginFaceStroke() {
        if (!field) return false
        if (!faceStroke) {
            field.beginStroke()
            faceStroke = true
            faceStrokeDelta = {}
        }
        return true
    }

    // 一次滑块操作结束：压一步撤销 + 高质量重绘
    // 这一步同时记下「滑块改了多少」，撤销 / 重做时按它把数值回退，
    // 避免撤销后滑块全变 0、看不出画面上还留着哪些调整
    function commitFaceStroke() {
        if (!faceStroke) return
        faceStroke = false
        const delta = faceStrokeDelta
        faceStrokeDelta = null
        if (!active || !field) return
        if (!field.endStroke()) return
        tagRoundStep()
        if (delta) {
            const snap = field.undoStack[field.undoStack.length - 1]
            if (snap) snap.__face = delta
        }
        pendingScreen = null
        pendingImage = null
        pendingFieldRect = F.rectUnion(pendingFieldRect, { i0: 0, j0: 0, i1: field.gw - 1, j1: field.gh - 1 })
        if (useGL && gl) gl.uploadField(field, null)
        pendingFieldRect = null
        renderFull(true)
        updateButtons()
        notifyUnsaved()
        lastTick = 0
    }

    // 人脸变形只作用在当前框选区域内；区域等于整图时不限（也就没有羽化）
    function faceRegionLimit() {
        if (!region) return null
        if (region.x0 <= 0 && region.y0 <= 0 && region.x1 >= W && region.y1 >= H) return null
        return region
    }

    // 区域边界羽化宽度：按区域短边 5% 估，夹在 8–24px，避免边界出现一条直边
    function faceFeather(r) {
        const m = Math.min(r.x1 - r.x0, r.y1 - r.y0)
        return Math.max(8, Math.min(24, Math.round(m * 0.05)))
    }

    function applyFaceWarp(id, amount) {
        const FL = root.FaceLiquify
        if (!FL || !face || !field || !amount) return
        const warp = FL.makeWarp(face, id, amount)
        if (!warp || !warp.rect) return
        const lim = faceRegionLimit()
        const rect = field.applyWarp(warp.rect, warp.apply,
            lim ? { region: lim, feather: faceFeather(lim) } : null)
        if (!rect) return
        // 记进本次笔迹的增量账本（滑块单位），供撤销 / 重做时同步滑块数值
        if (faceStrokeDelta) faceStrokeDelta[id] = (faceStrokeDelta[id] || 0) + amount * 100
        touched = true
        pendingFieldRect = F.rectUnion(pendingFieldRect, rect)
        // 重绘范围也要夹到区域内（区域外的像素本来就不会变）
        let ix0 = warp.rect.x0, iy0 = warp.rect.y0, ix1 = warp.rect.x1, iy1 = warp.rect.y1
        if (lim) {
            ix0 = Math.max(ix0, lim.x0); iy0 = Math.max(iy0, lim.y0)
            ix1 = Math.min(ix1, lim.x1); iy1 = Math.min(iy1, lim.y1)
        }
        if (ix1 > ix0 && iy1 > iy0) {
            pendingImage = unionImageRect(pendingImage, { x0: ix0, y0: iy0, x1: ix1, y1: iy1 })
        }
        scheduleFrame()
    }

    function onFaceSlider(id, next) {
        if (!active || !field || !face) return
        const prev = faceValues[id] || 0
        if (next === prev) return
        if (!beginFaceStroke()) return
        applyFaceWarp(id, (next - prev) / 100)
        faceValues[id] = next
        setFaceVal(id, next)
        if (faceInputs[id] && faceInputs[id].parentNode) {
            faceInputs[id].parentNode.classList.toggle('changed', !!next)
        }
        updateButtons()
    }

    function setFaceSlider(id, next) {
        if (!face) return
        onFaceSlider(id, next)
        commitFaceStroke()
    }

    // 把 6 个滑块归零。apply=true 时把当前值反向叠加回场，等于撤销人脸调整。
    function resetFaceValues(apply) {
        const FL = root.FaceLiquify
        if (!FL) return
        if (apply && face && field) {
            let any = false
            for (const d of FL.SLIDERS) if (faceValues[d.id]) { any = true; break }
            if (any) {
                beginFaceStroke()
                for (const d of FL.SLIDERS) {
                    const v = faceValues[d.id] || 0
                    if (!v) continue
                    applyFaceWarp(d.id, -v / 100)
                    faceValues[d.id] = 0
                }
                commitFaceStroke()
            }
        } else {
            for (const d of FL.SLIDERS) faceValues[d.id] = 0
        }
        syncFaceInputs()
    }

    // auto=true 表示由「进入人脸模式」自动触发：不弹提示 toast，只更新状态栏
    async function detectFace(auto) {
        const FL = root.FaceLiquify
        if (!active || faceBusy || !FL || !source) return
        const quiet = auto === true
        faceBusy = true
        updateFaceUi()
        const mySession = session
        // 框选阶段按整图识别（识别到脸会顺手把脸的范围填成框选）；
        // 已确认区域时只在框选区域内识别，多人照片不会改到框外的人。
        const regAtCall = selecting ? null : faceRegionLimit()
        try {
            const f = await FL.detect(source, regAtCall ? { region: regAtCall } : null,
                (msg) => setStatus(msg))
            if (!active || mySession !== session) return
            if (!f) {
                if (regAtCall) {
                    setStatus('框选区域内没有检测到人脸：请框住人脸后再识别')
                    if (!quiet) info('人脸识别：框选区域内没有检测到人脸（不会退回整图识别）')
                } else {
                    setStatus('没有检测到人脸：请换一张脸部足够大的正脸照片')
                    if (!quiet) info('人脸识别：没有找到可用的人脸')
                }
                return
            }
            // 重新识别时先把上一轮的人脸调整撤回，否则滑块归零但画面还留着旧变形
            if (face) {
                resetFaceValues(true)
                // 关键点已经换成新脸，旧数值没法再对应到新脸上：这一步撤销时不回放滑块值
                const snap = field && field.undoStack[field.undoStack.length - 1]
                if (snap) delete snap.__face
            }
            face = f
            resetFaceValues(false)
            const panelOpen = facePanelOpen
            if (panelOpen && selecting && selectFaceRegion(f)) {
                // 框选阶段识别到人脸：直接按脸的范围开始液化，并展开（保持）人脸滑块
                confirmSelection({ quiet: quiet })
                setStatus('已识别到人脸：拖动滑块微调五官（双击归零）；点「收起」回到手动液化')
                if (!quiet) info('人脸识别成功：已按人脸框选区域进入液化')
            } else {
                if (panelOpen) setStatus('已识别到人脸：拖动滑块微调五官（双击归零）；点「收起」回到手动液化')
                if (!quiet) {
                    info(regAtCall
                        ? '人脸识别成功：只调整框选区域内的这张脸，框外像素不变'
                        : '人脸识别成功：6 个滑块可微调五官，双击滑块归零')
                    if (region && !faceInRegion(f)) {
                        info('提示：识别到的人脸有一部分在框选区域外，超出部分不会被调整')
                    }
                }
            }
            ensureBarFits()
            updateBarMetrics()
            relayoutForBar()
            drawOverlay()
        } catch (e) {
            const msg = (e && e.message) || '未知错误'
            setStatus('人脸识别失败：' + msg)
            if (!quiet) info('人脸识别失败：' + msg)
        } finally {
            faceBusy = false
            updateFaceUi()
        }
    }

    // ===== 工具 / 参数 =====
    function setTool(id) {
        if (!TOOL_IDS.includes(id)) return
        // 人脸模式下只能切到抓手（平移看画面），其余工具仍然锁住
        if (faceMode() && id !== 'hand') return
        // 抓手是临时模式：再点一次抓手 / 再按 H 就回到进入抓手前的笔刷工具
        const togglingOff = id === 'hand' && tool === 'hand'
        let next = id
        if (id === 'hand') {
            if (togglingOff) next = lastBrushTool
            else if (tool !== 'hand') lastBrushTool = tool
        }
        // 落笔中途切换工具（含用键盘切到抓手）：先把当前笔迹收尾，避免用新工具继续同一笔
        if (stroke) endStroke()
        tool = next
        saveCfg()
        updateToolUi()
        syncCursor()
        drawOverlay()
        const d = TOOL_DEFS.find((t) => t.id === next)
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

    let undoEl = null, redoEl = null, resetEl = null, discardEl = null
    let reconSel = null
    function updateButtons() {
        if (undoEl) undoEl.disabled = !field || !field.canUndo()
        if (redoEl) redoEl.disabled = !field || !field.canRedo()
        if (resetEl) resetEl.disabled = !touched
        if (discardEl) discardEl.disabled = selecting || !roundDirty()
        updateFitBtn()
    }

    function setStatus(msg) {
        if (statusEl) {
            statusEl.textContent = msg
            statusEl.title = msg
        }
    }

    // 操作条比窗口宽时让主进程加宽窗口（与其它子模式一致）
    function ensureBarFits() {
        if (!hook || !hook.widenWindow || !bar) { updateBarMetrics(); return }
        requestAnimationFrame(() => {
            if (!bar) return
            const w = bar.getBoundingClientRect().width
            if (w + 24 > window.innerWidth) hook.widenWindow(Math.ceil(w) + 24)
            updateBarMetrics()
        })
    }

    function syncParams() {
        const sizeEl = el('liquify-size')
        const pressureEl = el('liquify-pressure')
        const softEl = el('liquify-soft')
        const densityEl = el('liquify-density')
        const rateEl = el('liquify-rate')
        if (sizeEl) sizeEl.value = Math.round(brushSize)
        if (pressureEl) pressureEl.value = Math.round(pressure)
        if (softEl) softEl.value = Math.round(soft)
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
    // 本轮是否真的改变了像素（跟「有没有未保存改动」区分开）：
    // 保存后 touched 会被清零，但场里仍然有变形，切到别的子模式时还得压平到底图。
    function hasEffect() { return !!(active && field && field.maxDisp > 1e-4) }
    function markSaved() {
        if (!active) return
        touched = false
        notifyUnsaved()
    }

    // ===== 框选区域 =====
    function setBtnIcon(btn, id) {
        if (!btn) return
        const use = btn.querySelector('use')
        if (use) use.setAttribute('href', id)
    }

    function updateRegionBtn() {
        if (!regionBtn) return
        if (selecting) {
            regionBtn.classList.add('primary')
            regionBtn.title = '开始液化：处理整张图（也可以直接用鼠标拖出区域，松手即开始）；Esc 取消'
            regionBtn.setAttribute('aria-label', '开始液化')
            setBtnIcon(regionBtn, '#ico-liq-whole')
        } else {
            regionBtn.classList.remove('primary')
            regionBtn.title = '应用并重新框选需要液化的区域：已做的液化会保留，只限制之后的新笔迹；确认后自动放大到该区域'
            regionBtn.setAttribute('aria-label', '应用并重新框选')
            setBtnIcon(regionBtn, '#ico-liq-region')
        }
    }

    // ===== 全图 / 回到区域 =====
    // 框选确认后视图会放大到区域里；涂完需要退一步看整体时点「全图」：
    // 整张图适配到可用区域（框选虚线框仍保留），再点一次「回到区域」放大回去。
    function setWholeView(on) {
        if (!active || selecting || !region) return
        const next = !!on
        if (next === wholeView) return
        wholeView = next
        if (wholeView) fitRectToStage({ x0: 0, y0: 0, x1: W, y1: H }, 1)
        else refitView()
        pendingScreen = { full: true }
        scheduleFrame()
        updateFitBtn()
        const d = TOOL_DEFS.find((t) => t.id === tool)
        if (wholeView) {
            const rw = Math.round(region.x1 - region.x0), rh = Math.round(region.y1 - region.y0)
            const whole = !(region.x0 <= 0 && region.y0 <= 0 && region.x1 >= W && region.y1 >= H)
            setStatus('全图查看' + (whole ? '：只有框选 ' + rw + '×' + rh + ' 内的像素被改动' : '：整张图都是液化区域'))
            info(whole ? '已缩小到整张图，方便检查整体效果；再点「回到区域」放大回去' : '已缩小到整张图')
        } else if (d) {
            setStatus(d.name + '：' + d.hint)
        }
    }

    function toggleWholeView() { setWholeView(!wholeView) }

    function updateFitBtn() {
        if (!fitBtn) return
        // 区域就是整张图时（不框选直接按 Enter），「全图」没有意义，直接禁用
        const wholeRegion = !!region && region.x0 <= 0 && region.y0 <= 0 && region.x1 >= W && region.y1 >= H
        fitBtn.disabled = selecting || !region || wholeRegion
        fitBtn.classList.toggle('on', wholeView)
        fitBtn.setAttribute('aria-pressed', wholeView ? 'true' : 'false')
        setBtnIcon(fitBtn, wholeView ? '#ico-liq-zoom-in' : '#ico-liq-fit')
        fitBtn.setAttribute('aria-label', wholeView ? '回到区域' : '全图')
        fitBtn.title = wholeView
            ? '放大回本次框选的区域（0）'
            : (wholeRegion ? '当前液化区域就是整张图' : '缩小到整张图，检查整体效果（0）')
    }

    function beginSelect() {
        if (!active) return
        if (stroke) endStroke()
        prevRegion = region
        selecting = true
        wholeView = false
        selRect = null
        selStart = null
        cursor = null
        syncCursor()
        refitView()
        pendingScreen = { full: true }
        scheduleFrame()
        updateRegionBtn()
        updateButtons()
        setStatus('拖出要液化的区域，松手即开始（按 Enter 处理整张图）')
    }

    function confirmSelection(opts) {
        if (!active || !selecting) return
        const quiet = !!(opts && opts.quiet)
        const oldRegion = region            // 框选期间 region 仍是上一次的区域
        let r = selRect
        if (!r || (r.x1 - r.x0) < 8 || (r.y1 - r.y0) < 8) {
            // 只点开「应用并重新框选」又直接确认：保留原区域，不意外退回整图
            r = prevRegion || { x0: 0, y0: 0, x1: W, y1: H }
        }
        region = {
            x0: Math.max(0, Math.min(W, r.x0)),
            y0: Math.max(0, Math.min(H, r.y0)),
            x1: Math.max(0, Math.min(W, r.x1)),
            y1: Math.max(0, Math.min(H, r.y1)),
        }
        if (region.x1 - region.x0 < 8 || region.y1 - region.y0 < 8) {
            region = { x0: 0, y0: 0, x1: W, y1: H }
        }
        // 拍下本轮开始时的底片（供「丢弃本轮」整体恢复）；放到人脸处理之后，
        // 底片里的滑块值才是本轮真正开始时的值
        selecting = false
        selRect = null
        selStart = null
        cursor = null
        syncCursor()
        wholeView = false
        refitView()
        pendingScreen = { full: true }
        scheduleFrame()
        updateRegionBtn()
        updateButtons()
        const d = TOOL_DEFS.find((t) => t.id === tool)
        const rw = Math.round(region.x1 - region.x0), rh = Math.round(region.y1 - region.y0)
        setStatus(d ? d.name + '：' + d.hint : '')
        if (!quiet) info('液化区域 ' + rw + '×' + rh + ' 像素，已放大到适合窗口；点「应用并重新框选」可以换一块（已做的液化保留），点「全图」可以缩小看整体效果')
        // 换了区域：旧区域识别到的人脸可能已经不再对应，清空人脸数据与滑块值。
        // 已经写进场里的变形保留（和手绘笔迹一样），下次在新区里重新识别即可。
        // 脸还完整落在新区里就保留（第一次确认、以及刚按脸框选的场景），避免重复识别。
        if (face && !sameRegion(oldRegion, region) && !faceInRegion(face)) {
            face = null
            resetFaceValues(false)
            updateFaceUi()
            info('已换区域，请重新识别人脸')
            // 人脸模式下换了区域：自动在新区里重新识别一次，省得再点按钮
            if (facePanelOpen && supportFace) detectFace(true)
        }
        captureRoundBase()
    }

    function sameRegion(a, b) {
        if (!a || !b) return false
        return Math.abs(a.x0 - b.x0) < 0.5 && Math.abs(a.y0 - b.y0) < 0.5 &&
            Math.abs(a.x1 - b.x1) < 0.5 && Math.abs(a.y1 - b.y1) < 0.5
    }

    function cancelSelect() {
        if (!active || !selecting) return
        // 第一次进来还没确认过区域：Esc 就按退出液化处理
        if (!prevRegion) { requestExit(); return }
        region = prevRegion
        selecting = false
        selRect = null
        selStart = null
        syncCursor()
        refitView()
        pendingScreen = { full: true }
        scheduleFrame()
        updateRegionBtn()
        updateButtons()
        const d = TOOL_DEFS.find((t) => t.id === tool)
        if (d) setStatus(d.name + '：' + d.hint)
    }

    // 人脸框是否完整落在当前框选区域内
    function faceInRegion(f) {
        if (!region || !f || !f.box) return true
        const b = f.box
        return b.x0 >= region.x0 && b.x1 <= region.x1 && b.y0 >= region.y0 && b.y1 <= region.y1
    }

    // 人脸识别成功后，如果还在框选阶段，直接用脸的范围做默认框选
    function selectFaceRegion(f) {
        if (!selecting || !f || !f.box) return false
        const b = f.box
        const pad = Math.max(b.x1 - b.x0, b.y1 - b.y0) * 0.35 + 16
        selRect = {
            x0: Math.max(0, b.x0 - pad), y0: Math.max(0, b.y0 - pad),
            x1: Math.min(W, b.x1 + pad), y1: Math.min(H, b.y1 + pad),
        }
        scheduleFrame()
        setStatus('已按人脸框选区域，松手 / 按 Enter 开始（也可以直接拖出别的区域）')
        return true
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
        spaceDown = false
        cmpBtnDown = false
        altDown = false
        shiftDown = false
        statusBeforeCompare = ''
        if (cmpBtn) cmpBtn.classList.remove('on')
        cursor = null
        stroke = null
        panning = null
        pendingFieldRect = null
        pendingScreen = null
        pendingImage = null
        maskDirty = { i0: 0, j0: 0, i1: field.gw - 1, j1: field.gh - 1 }
        maskUsed = false
        maskCanvas = null
        roundBase = null
        roundId++
        face = null
        faceStroke = false
        facePanelOpen = false
        if (faceRow) faceRow.classList.add('hidden')
        session++
        // 每次进入都先框选区域：区域只对本次有效
        region = null
        prevRegion = null
        selecting = true
        wholeView = false
        selRect = null
        selStart = null
        viewC.scale = 0
        viewAngleKey = viewAngle()
        // 每次进入都从「推」开始（笔刷大小 / 压力等参数仍然记住）
        tool = 'forward'
        loadCfg()
        resetFaceValues(false)
        updateFaceUi()
        syncParams()
        setTool(tool)
        ensureRenderer()
        resizeCanvases()
        hideUnderlying(true)
        if (bar) bar.classList.remove('hidden')
        canvas.style.pointerEvents = 'none'
        overlay.style.pointerEvents = 'auto'
        syncCursor()
        if (reconSel) reconSel.value = reconMode
        if (hook && hook.widenWindow && bar) {
            // 操作条比窗口宽时让主进程加宽窗口（与其它子模式一致）
            ensureBarFits()
        }
        updateBarMetrics()
        refitView()
        updateRegionBtn()
        updateButtons()
        // 重新进入时场是新建的恒等场、底图也可能已经变了：强制重传场纹理与源纹理
        if (useGL && gl) {
            if (gl.invalidateSource) gl.invalidateSource()
            gl.uploadField(field, null)
        }
        renderFull(false)
        starting = false
        setStatus('拖出要液化的区域，松手即开始（按 Enter 处理整张图）')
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
        roundBase = null
        roundId++
        if (tickHandle) { cancelAnimationFrame(tickHandle); tickHandle = 0 }
        stroke = null
        panning = null
        cursor = null
        comparing = false
        spaceDown = false
        cmpBtnDown = false
        altDown = false
        shiftDown = false
        statusBeforeCompare = ''
        if (cmpBtn) cmpBtn.classList.remove('on')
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
        face = null
        faceStroke = false
        facePanelOpen = false
        if (faceRow) faceRow.classList.add('hidden')
        selecting = false
        selRect = null
        selStart = null
        region = null
        prevRegion = null
        wholeView = false
        viewC.scale = 0
        resetFaceValues(false)
        updateFaceUi()
        try { document.documentElement.style.removeProperty('--liq-bar-h') } catch (e) { /* 忽略 */ }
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

    // 调试 / 自动化测试用：只读当前框选与视图状态
    function debugState() {
        return {
            active: active,
            selecting: selecting,
            region: region ? { x0: region.x0, y0: region.y0, x1: region.x1, y1: region.y1 } : null,
            selRect: selRect ? { x0: selRect.x0, y0: selRect.y0, x1: selRect.x1, y1: selRect.y1 } : null,
            scale: viewC.scale, centerX: viewC.centerX, centerY: viewC.centerY,
            tool: tool, brushSize: brushSize,
            wholeView: wholeView,
            face: !!face, facePanel: facePanelOpen, faceMode: faceMode(),
            touched: !!touched,
            cursor: cursor ? { x: cursor.x, y: cursor.y } : null,
            faceBox: face ? { x0: face.box.x0, y0: face.box.y0, x1: face.box.x1, y1: face.box.y1 } : null,
            W: W, H: H, useGL: useGL,
            comparing: comparing,
            maxDisp: field ? field.maxDisp : 0,
            round: !!roundBase,
            roundDirty: roundDirty(),
            angle: hook && hook.angle ? hook.angle() : 0,
            stage: canvas ? stageArea() : null,
            canvas: canvas ? { w: canvas.width, h: canvas.height } : null,
        }
    }

    function setEnabled(on) {
        const next = !!on
        if (enabled === next) return
        enabled = next
        if (!next) {
            if (stroke) endStroke()
            panning = null
            cursor = null
        }
        if (overlay) overlay.style.pointerEvents = (active && enabled) ? 'auto' : 'none'
        syncCursor()
        if (canvas) canvas.style.pointerEvents = 'none'
        scheduleFrame()
    }

    function showBar(on) {
        if (bar) bar.classList.toggle('hidden', !on)
    }

    // 图片几何变化后重算视图（由 ContentEdit.sync 调用）
    function sync() {
        if (!active) return
        updateBarMetrics()
        const changed = resizeCanvases()
        const ang = viewAngle()
        const rotated = Math.abs(ang - viewAngleKey) > 1e-6
        viewAngleKey = ang
        if (changed || rotated) {
            if (rotated && !changed) {
                // 转 90°：先保持当前比例，区域放不下了才缩小（避免转完被操作条挡住）
                const sc = Math.max(1, viewC.scale || 1)
                if (selecting || !region) fitRectToStage({ x0: 0, y0: 0, x1: W, y1: H }, sc)
                else fitRectToStage(region, sc)
            } else {
                // 窗口大小变了：重新把当前区域摆进可用区域
                refitView()
            }
            pendingScreen = { full: true }
        }
        scheduleFrame()
    }

    // ===== 键盘 =====
    function isTyping(e) {
        const ae = document.activeElement
        if (ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.isContentEditable)) return true
        return false
    }

    // 文本类输入框里的 Ctrl+Z 仍交给浏览器撤销文字；
    // 数字框（笔刷参数）里的 Ctrl+Z 必须撤销液化动作，而不是改数字。
    function isTextInput() {
        const ae = document.activeElement
        if (!ae) return false
        if (ae.isContentEditable || ae.tagName === 'TEXTAREA') return true
        if (ae.tagName !== 'INPUT') return false
        const t = (ae.type || 'text').toLowerCase()
        return t === 'text' || t === 'search' || t === 'url' ||
            t === 'email' || t === 'password' || t === 'tel'
    }

    function onKeyDown(e) {
        if (!active || !enabled) return
        if (document.querySelector('.modal:not(.hidden)')) return
        if (selecting) {
            if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                cancelSelect()
                return
            }
            if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                e.stopPropagation()
                confirmSelection()
                return
            }
        }
        if (e.key === 'Escape' && tool === 'hand') {
            // 抓手是临时模式：Esc 先退出抓手（回到上一个笔刷工具），再按一次才退出液化
            e.preventDefault()
            e.stopPropagation()
            setTool('hand')
            return
        }
        // 数字参数框里也可能有焦点：Ctrl+Z / Ctrl+Y 先按动作撤销处理，
        // 文本类输入框仍保留浏览器自己的文字撤销。
        const cmd = e.ctrlKey || e.metaKey
        if (cmd && e.code === 'KeyZ') {
            if (isTextInput()) return
            e.preventDefault()
            e.stopPropagation()
            if (e.shiftKey) redo()
            else undo()
            return
        }
        if (cmd && e.code === 'KeyY') {
            if (isTextInput()) return
            e.preventDefault()
            e.stopPropagation()
            redo()
            return
        }
        // 空格看原图不受焦点影响：拖过滑杆 / 改过数字后焦点还在参数框里，
        // 空格会被当成「正在输入」而失效。这里先处理空格并顺手释放焦点，
        // 之后 W / S / R 等工具键也能直接用。文本类输入框和下拉框仍保留自己的空格。
        if (e.code === 'Space' && !cmd && !e.altKey) {
            if (isTextInput()) return
            const ae = document.activeElement
            if (ae && ae.tagName === 'SELECT') return
            e.preventDefault()
            e.stopPropagation()
            if (ae && ae !== document.body && typeof ae.blur === 'function') ae.blur()
            spaceDown = true
            refreshCompare()
            syncCursor()
            return
        }
        if (isTyping(e)) return
        if (cmd || e.altKey) return
        if (e.code === 'Digit0' || e.code === 'Numpad0') {
            e.preventDefault()
            toggleWholeView()
            return
        }
        const def = TOOL_DEFS.find((t) => t.key === e.code)
        if (def) { e.preventDefault(); setTool(def.id); return }
        if (e.code === 'BracketLeft') {
            e.preventDefault()
            if (!faceMode()) setBrushSize(brushSize * 0.9)
            return
        }
        if (e.code === 'BracketRight') {
            e.preventDefault()
            if (!faceMode()) setBrushSize(brushSize * 1.1)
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
        if (e.code === 'Space') {
            spaceDown = false
            refreshCompare()
            syncCursor()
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
        discardEl = el('liquify-discard')
        regionBtn = el('liquify-region')
        fitBtn = el('liquify-fit')
        reconSel = el('liquify-recon')
        if (!canvas || !overlay || !bar) return

        if (root.PicSeeBarDrag) root.PicSeeBarDrag.attach(bar)
        // 操作条可以拖动：松手后重新量一次底部位置，toast 跟着走
        bar.addEventListener('pointerup', updateBarMetrics)
        bar.addEventListener('pointercancel', updateBarMetrics)

        // 人脸识别液化：只有带 SIMD 的 wasm 能跑，不支持时面板里给出说明并禁用识别
        faceBtn = el('liquify-face')
        faceResetBtn = el('liquify-face-reset')
        faceHint = el('liquify-face-hint')
        faceSlidersEl = el('liquify-face-sliders')
        faceToggle = el('liquify-face-toggle')
        faceRow = el('liquify-face-row')
        faceCloseBtn = el('liquify-face-close')
        supportFace = !!(root.FaceLiquify && root.FaceLiquify.isSupported())
        if (supportFace) buildFaceSliders()
        if (faceToggle) {
            faceToggle.addEventListener('click', () => toggleFacePanel())
            faceToggle.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (faceCloseBtn) {
            faceCloseBtn.addEventListener('click', () => toggleFacePanel(false))
            faceCloseBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (faceBtn) {
            faceBtn.addEventListener('click', () => detectFace(false))
            faceBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (faceResetBtn) {
            faceResetBtn.addEventListener('click', () => {
                if (!face) return
                resetFaceValues(true)
                info('人脸滑块已归零')
            })
            faceResetBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        updateFaceUi()

        bar.querySelectorAll('.liquify-tool').forEach((b) => {
            b.addEventListener('click', () => setTool(b.dataset.tool))
            b.addEventListener('mousedown', (e) => e.preventDefault())
        })
        if (undoEl) { undoEl.addEventListener('click', undo); undoEl.addEventListener('mousedown', (e) => e.preventDefault()) }
        if (redoEl) { redoEl.addEventListener('click', redo); redoEl.addEventListener('mousedown', (e) => e.preventDefault()) }
        if (resetEl) { resetEl.addEventListener('click', resetAll); resetEl.addEventListener('mousedown', (e) => e.preventDefault()) }
        if (discardEl) { discardEl.addEventListener('click', discardRound); discardEl.addEventListener('mousedown', (e) => e.preventDefault()) }
        if (regionBtn) {
            regionBtn.addEventListener('click', () => { if (selecting) confirmSelection(); else beginSelect() })
            regionBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (fitBtn) {
            fitBtn.addEventListener('click', () => { toggleWholeView(); fitBtn.blur() })
            fitBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }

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
        bindNum('liquify-soft', 0, 100, (v) => { soft = v })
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
        cmpBtn = el('liquify-compare')
        if (cmpBtn) {
            // 按住看原图；按下后指针可能滑出按钮或在窗外松手，所以 window 上也兜一层
            cmpBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); cmpBtnDown = true; refreshCompare() })
            cmpBtn.addEventListener('pointerup', () => { cmpBtnDown = false; refreshCompare() })
            cmpBtn.addEventListener('pointerleave', () => { cmpBtnDown = false; refreshCompare() })
            cmpBtn.addEventListener('pointercancel', () => { cmpBtnDown = false; refreshCompare() })
            window.addEventListener('pointerup', () => { cmpBtnDown = false; refreshCompare() })
            window.addEventListener('blur', () => {
                spaceDown = false
                cmpBtnDown = false
                refreshCompare()
            })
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
        // 滑块拖动可能在滑轨外松手：全局兜底压一步撤销
        window.addEventListener('pointerup', () => { if (faceStroke) commitFaceStroke() })
        window.addEventListener('blur', () => {
            spaceDown = false
            cmpBtnDown = false
            refreshCompare()
            altDown = false
            shiftDown = false
            if (stroke) endStroke()
            if (faceStroke) commitFaceStroke()
            panning = null
            syncCursor()
        })
        // Alt 临时抓手（左键拖动平移），Shift 临时反向（旋转工具反向）。
        // Alt 的 keydown 顺手 preventDefault，避免 Windows 上激活窗口菜单。
        window.addEventListener('keydown', (e) => {
            if (!active) return
            if (document.querySelector('.modal:not(.hidden)')) return
            if (e.key === 'Alt') {
                e.preventDefault()
                if (!altDown) { altDown = true; syncCursor() }
            } else if (e.key === 'Shift') {
                shiftDown = true
            }
        })
        window.addEventListener('keyup', (e) => {
            if (e.key === 'Alt') {
                altDown = false
                syncCursor()
            } else if (e.key === 'Shift') {
                shiftDown = false
            }
        })
        // 操作条内的按键不再冒泡到全局快捷键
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
        syncParams()
    }

    root.Liquify = {
        init, start, exit, requestExit, isActive, isBusy, sync, setEnabled, showBar,
        paintResults, hasUnsaved, hasEffect, markSaved, startWithBase: start,
        debugState,
    }
})(typeof self !== 'undefined' ? self : this)
