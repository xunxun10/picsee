// 内容编辑 - 调色
//
// 以内容编辑底图（原图分辨率、自然方向）为源图，WebGL2 实时预览，保存时按原图分辨率导出。
// 画布几何跟随 #img-single（缩放 / 旋转 / 平移只改它的 CSS），所以不需要自己维护视图。
//
// 控件：通透（去灰 / 去雾）、亮度、对比度、饱和度、色温，加「通透」一键、按住对比、复位；
// 另有「打光」：在画面上拖出一个圆形光域（按下的点是光源中心，拖多远就是范围），
// 支持最多 4 个光源叠加，每个光源共用「光强 / 光温」；
// 以及「减弱蒙版」：在画面上涂抹，把涂过的地方平滑地淡回原图（「加强」反向擦除）。
// 通透的算法与低频半径见 render/grade-gl.js。
(function (root) {
    'use strict'

    const MAX_PIXELS = 8.2e6      // 预览位图像素上限（超出时等比缩小位图，仍按 CSS 尺寸显示）
    const MASK_MAX = 2048         // 减弱蒙版长边上限：羽化边缘不需要更高分辨率
    const MASK_BRUSH_MIN = 20     // 笔刷直径（图像像素）
    const MASK_BRUSH_MAX = 1200
    const MASK_HISTORY_MAX = 40   // 可撤销的涂抹笔数

    let hook = null
    let active = false
    let enabled = false
    let committed = false
    let touched = false
    let busy = false

    let canvas = null
    let overlay = null
    let bar = null
    let statusEl = null
    let cmpBtn = null

    let source = null
    let W = 0
    let H = 0
    let gl = null
    let levels = { black: 0, white: 1 }

    let params = { clarity: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0 }
    let ranges = {}
    let vals = {}

    // 打光：light 用归一化坐标（左上角原点，r 相对画面宽度），渲染时再换成纹理 uv
    let lights = []
    let lightMode = false
    let lightDrag = null
    let pendingLight = null
    let lightStrength = 45
    let lightTemp = 10
    let lightStrengthVal = null
    let lightTempVal = null
    let lightStrengthEl = null
    let lightTempEl = null
    let lightBtn = null
    let lightRow = null
    let lightHint = null

    // 减弱蒙版：mask 用左上角原点的画布坐标（长边最多 MASK_MAX），shader 里按 alpha 混回原图
    let maskCanvas = null
    let maskCtx = null
    let maskW = 0
    let maskH = 0
    let maskMode = null            // 'weaken' | 'strengthen' | null
    let maskView = false
    let maskPainted = false
    let maskStrokes = []
    let maskStroke = null
    let maskLastPoint = null
    let maskPointerId = null
    let maskCursorNorm = null
    let maskDirty = null
    let maskNeedsFullUpload = false
    let brushSize = 300
    let brushFeather = 70
    let shiftDown = false
    let overlayPan = null
    let weakenBtn = null
    let strengthenBtn = null
    let maskRow = null
    let maskHint = null
    let maskViewBtn = null
    let maskUndoBtn = null
    let maskClearBtn = null
    let brushSizeEl = null
    let brushSizeVal = null
    let brushFeatherEl = null
    let brushFeatherVal = null

    let comparing = false
    let spaceDown = false
    let cmpDown = false
    let needRender = false
    let raf = 0
    let overlayRaf = 0

    const el = (id) => document.getElementById(id)
    const info = (msg) => { if (hook && hook.info) hook.info(msg) }
    const clamp = (v, a, b) => v < a ? a : (v > b ? b : v)

    function imgEl() { return el('img-single') }

    function hasEffect() {
        return !!(params.clarity || params.brightness || params.contrast ||
            params.saturation || params.temperature ||
            (lights.length && lightStrength > 0))
    }

    // ===== 画布几何 =====
    function hideUnderlying(hide) {
        const img = imgEl()
        if (img) img.style.visibility = hide ? 'hidden' : ''
        const base = el('edit-base-canvas')
        if (base) base.style.visibility = hide ? 'hidden' : ''
    }

    // 覆盖层覆盖整张图片：打光 / 减弱蒙版在这里接收拖动，平时也用它
    // 支持「空格 + 拖动」平移，避免编辑时误触底下的翻页、拖拽逻辑。
    function updateOverlayState() {
        if (!overlay) return
        const hidden = !canvas || canvas.style.display === 'none'
        overlay.style.display = hidden ? 'none' : 'block'
        overlay.style.pointerEvents = (!hidden && enabled) ? 'auto' : 'none'
        if (hidden) overlay.style.cursor = ''
        else if (spaceDown) overlay.style.cursor = 'grab'
        else if (maskMode) overlay.style.cursor = 'none'
        else if (lightMode) overlay.style.cursor = 'crosshair'
        else overlay.style.cursor = ''
    }

    function sync() {
        if (!active || !canvas) return
        const img = imgEl()
        if (!img) return
        ;['left', 'top', 'width', 'height', 'transform'].forEach((k) => {
            canvas.style[k] = img.style[k]
            if (overlay) overlay.style[k] = img.style[k]
        })
        const hide = img.style.display === 'none'
        canvas.style.display = hide ? 'none' : 'block'
        updateOverlayState()
        scheduleFrame()
    }

    // ===== 渲染 =====
    function uniforms() {
        // 打光位置：界面用左上角原点，纹理 uv 的 y 向上，这里顺手翻转
        const list = []
        for (const L of lights) list.push({ x: L.x, y: 1 - L.y, r: L.r })
        if (pendingLight && pendingLight.r > 0.001) {
            list.push({ x: pendingLight.x, y: 1 - pendingLight.y, r: pendingLight.r })
        }
        return {
            clarity: clamp(params.clarity, 0, 100) / 100,
            bright: clamp(params.brightness, -100, 100) / 100,
            contrast: clamp(params.contrast, -100, 100) / 100,
            sat: clamp(params.saturation, -100, 100) / 100,
            temp: clamp(params.temperature, -100, 100) / 100,
            black: levels.black,
            white: levels.white,
            compare: (comparing || spaceDown || cmpDown) ? 1 : 0,
            lights: list,
            lightStrength: clamp(lightStrength, 0, 100) / 100,
            lightTemp: clamp(lightTemp, -100, 100) / 100,
            maskOn: !!maskPainted,
            maskView: !!maskView,
        }
    }

    function flush() {
        raf = 0
        if (!active || !gl || !canvas) return
        const w = canvas.clientWidth
        const h = canvas.clientHeight
        if (!(w > 0 && h > 0)) return
        flushMaskUpload()
        const dpr = window.devicePixelRatio || 1
        let bw = Math.max(1, Math.round(w * dpr))
        let bh = Math.max(1, Math.round(h * dpr))
        const over = Math.sqrt(MAX_PIXELS / (bw * bh))
        if (over < 1) {
            bw = Math.max(1, Math.round(bw * over))
            bh = Math.max(1, Math.round(bh * over))
        }
        try {
            gl.render(bw, bh, uniforms())
        } catch (e) { /* 绘制失败时保留上一帧 */ }
        drawOverlay()
    }

    function scheduleFrame() {
        needRender = true
        if (raf) return
        raf = requestAnimationFrame(flush)
    }

    // 只重画笔刷圈 / 光源范围：移动鼠标但没落笔时不必重跑整条调色 shader
    function scheduleOverlay() {
        if (overlayRaf) return
        overlayRaf = requestAnimationFrame(() => {
            overlayRaf = 0
            drawOverlay()
        })
    }

    function refreshCompare() {
        if (cmpBtn) cmpBtn.classList.toggle('on', !!(comparing || spaceDown || cmpDown))
        scheduleFrame()
    }

    // ===== 打光 =====
    // 打光范围画在跟随图片的覆盖层上：画布与 #img-single 同一套 CSS 变换，
    // 所以本地坐标里画圆，旋转后自然跟着图片转，指针位置用 normFromClient 反算。
    function drawOverlay() {
        if (!active || !overlay || overlay.style.display === 'none') return
        const w = overlay.clientWidth
        const h = overlay.clientHeight
        if (!(w > 0 && h > 0)) return
        const dpr = window.devicePixelRatio || 1
        let bw = Math.max(1, Math.round(w * dpr))
        let bh = Math.max(1, Math.round(h * dpr))
        const over = Math.sqrt(MAX_PIXELS / (bw * bh))
        if (over < 1) {
            bw = Math.max(1, Math.round(bw * over))
            bh = Math.max(1, Math.round(bh * over))
        }
        if (overlay.width !== bw) overlay.width = bw
        if (overlay.height !== bh) overlay.height = bh
        const ctx = overlay.getContext('2d')
        if (!ctx) return
        ctx.setTransform(bw / w, 0, 0, bh / h, 0, 0)
        ctx.clearRect(0, 0, w, h)
        if (lightMode) {
            const circle = (L, activeOne) => {
                const cx = L.x * w
                const cy = L.y * h
                const r = Math.max(1, L.r * w)
                ctx.beginPath()
                ctx.arc(cx, cy, r, 0, Math.PI * 2)
                ctx.lineWidth = activeOne ? 2 : 1.4
                ctx.strokeStyle = activeOne ? 'rgba(255, 196, 64, 0.98)' : 'rgba(255, 255, 255, 0.78)'
                ctx.setLineDash(activeOne ? [] : [5, 4])
                ctx.stroke()
                ctx.setLineDash([])
                if (activeOne) {
                    ctx.beginPath()
                    ctx.arc(cx, cy, 3, 0, Math.PI * 2)
                    ctx.fillStyle = 'rgba(255, 196, 64, 0.98)'
                    ctx.fill()
                }
            }
            for (const L of lights) circle(L, false)
            if (pendingLight && pendingLight.r > 0.001) circle(pendingLight, true)
        }

        // 减弱 / 加强笔刷圈：外圈是笔刷范围，内圈是羽化起点，换色表示当前是减弱还是加强
        if (maskMode && maskCursorNorm && !spaceDown && !overlayPan) {
            const x = maskCursorNorm.nu * w
            const y = maskCursorNorm.nv * h
            const scale = W > 0 ? w / W : 1
            const r = Math.max(3, brushSize * 0.5 * scale)
            const inner = Math.max(1, r * (1 - clamp(brushFeather, 0, 100) / 100 * 0.95))
            const erase = (maskStroke ? maskStroke.mode : effectiveMaskMode()) === 'strengthen'
            const color = erase ? 'rgba(110, 220, 255, 0.98)' : 'rgba(255, 170, 70, 0.98)'
            ctx.beginPath()
            ctx.arc(x, y, r, 0, Math.PI * 2)
            ctx.lineWidth = 3
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
            ctx.stroke()
            ctx.beginPath()
            ctx.arc(x, y, r, 0, Math.PI * 2)
            ctx.lineWidth = 1.4
            ctx.strokeStyle = color
            ctx.stroke()
            if (inner > 1 && inner < r - 0.5) {
                ctx.beginPath()
                ctx.arc(x, y, inner, 0, Math.PI * 2)
                ctx.lineWidth = 1
                ctx.setLineDash([3, 3])
                ctx.strokeStyle = color.replace('0.98', '0.55')
                ctx.stroke()
                ctx.setLineDash([])
            }
            ctx.beginPath()
            ctx.arc(x, y, 2, 0, Math.PI * 2)
            ctx.fillStyle = color
            ctx.fill()
        }
    }

    function updateLightUi() {
        if (lightBtn) {
            lightBtn.classList.toggle('on', lightMode)
            lightBtn.setAttribute('aria-pressed', lightMode ? 'true' : 'false')
        }
        if (lightRow) lightRow.classList.toggle('hidden', !(lightMode || lights.length))
        if (lightHint) {
            lightHint.textContent = lights.length
                ? ('已放 ' + lights.length + ' 个光源：在画面上再拖一个可叠加，最多 4 个')
                : '打光：在画面上拖动，按下的点是光源中心，拖多远就是光照范围；松手放下一个光源'
        }
    }

    function setLightMode(on) {
        if (!active) return
        const next = !!on
        if (next && maskMode) {
            if (maskStroke) endMaskStroke()
            maskMode = null
            maskLastPoint = null
            maskCursorNorm = null
            updateMaskUi()
        }
        lightMode = next
        lightDrag = null
        pendingLight = null
        updateOverlayState()
        updateLightUi()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        setStatus(lightMode
            ? '打光：在画面上拖动（起点 = 光源中心，距离 = 光照范围），松手放下；B 关闭'
            : '已关闭打光；光源效果保留，点「打光」可继续添加或调整')
    }

    function clearLights() {
        lights = []
        pendingLight = null
        lightDrag = null
        touched = hasEffect()
        updateLightUi()
        if (!lightMode && lightRow) lightRow.classList.add('hidden')
        updateBarMetrics()
        scheduleFrame()
        setStatus('已清除全部光源')
    }

    function undoLight() {
        if (!lights.length) return
        lights.pop()
        touched = hasEffect()
        updateLightUi()
        if (!lightMode && !lights.length && lightRow) lightRow.classList.add('hidden')
        updateBarMetrics()
        scheduleFrame()
        setStatus(lights.length ? ('已撤销一个光源，还剩 ' + lights.length + ' 个') : '已撤销最后一个光源')
    }

    function normFromClient(e) {
        if (!hook || !hook.normFromClient) return null
        try { return hook.normFromClient(e.clientX, e.clientY) } catch (err) { return null }
    }

    function onLightDown(e) {
        if (!active || !lightMode || e.button !== 0) return
        const p = normFromClient(e)
        if (!p) return
        e.preventDefault()
        lightDrag = { x: p.nu, y: p.nv }
        pendingLight = { x: p.nu, y: p.nv, r: 0 }
        try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        setStatus('拖出光照范围：起点是光源中心，松手放下')
        scheduleFrame()
    }

    function onLightMove(e) {
        if (!lightDrag || !pendingLight) return
        const p = normFromClient(e)
        if (!p) return
        // 半径按画面宽度归一化；y 方向按宽高比折算，保证在画面上是正圆
        const dx = p.nu - lightDrag.x
        const dy = (p.nv - lightDrag.y) * (H > 0 ? H / W : 1)
        pendingLight.r = clamp(Math.sqrt(dx * dx + dy * dy), 0.008, 2.0)
        scheduleFrame()
    }

    function onLightUp(e) {
        if (!lightDrag) return
        try { overlay.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        const L = pendingLight
        lightDrag = null
        pendingLight = null
        if (L && L.r >= 0.02) {
            if (lights.length >= 4) {
                info('最多 4 个光源，先点「清除光」或调整现有光源')
            } else {
                lights.push({ x: L.x, y: L.y, r: L.r })
                touched = true
                setStatus('已加一个光源（共 ' + lights.length + ' 个）；可调光强 / 光温，或继续拖一个叠加')
            }
        }
        updateLightUi()
        scheduleFrame()
    }

    // ===== 减弱蒙版 =====
    // 蒙版和底图同比例（长边最多 MASK_MAX），画布只存透明度：
    // 涂过的地方 alpha 高，shader 用它把调色 / 打光结果混回原图，效果就变弱。
    // 笔刷用径向渐变做羽化，内圈实心、外圈透明；「加强」用 destination-out 擦掉蒙版。
    function maskScale() {
        return W > 0 && maskW > 0 ? maskW / W : 1
    }

    function featherInner(rad, feather) {
        // 羽化 0 也保留一点软边，避免出现生硬锯齿；羽化 100 几乎从中心开始衰减
        const f = clamp(feather == null ? brushFeather : feather, 0, 100) / 100
        return Math.max(0.05, 1 - f * 0.95) * rad
    }

    function ensureMaskCanvas() {
        if (!(W > 0 && H > 0)) return false
        let w = W
        let h = H
        const long = Math.max(W, H)
        if (long > MASK_MAX) {
            const s = MASK_MAX / long
            w = Math.max(1, Math.round(W * s))
            h = Math.max(1, Math.round(H * s))
        }
        if (maskCanvas && maskCtx && maskW === w && maskH === h) return true
        maskCanvas = document.createElement('canvas')
        maskCanvas.width = w
        maskCanvas.height = h
        maskW = w
        maskH = h
        maskCtx = maskCanvas.getContext('2d', { willReadFrequently: true })
        if (!maskCtx) {
            maskCanvas = null
            maskW = 0
            maskH = 0
            return false
        }
        maskCtx.clearRect(0, 0, w, h)
        maskNeedsFullUpload = true
        maskDirty = null
        return true
    }

    function dabMask(x, y, rad, feather, erase) {
        if (!maskCtx || !(rad > 0)) return
        const inner = featherInner(rad, feather)
        const g = maskCtx.createRadialGradient(x, y, inner, x, y, rad)
        g.addColorStop(0, 'rgba(255, 255, 255, 1)')
        g.addColorStop(1, 'rgba(255, 255, 255, 0)')
        maskCtx.globalCompositeOperation = erase ? 'destination-out' : 'source-over'
        maskCtx.fillStyle = g
        maskCtx.beginPath()
        maskCtx.arc(x, y, rad, 0, Math.PI * 2)
        maskCtx.fill()
        maskCtx.globalCompositeOperation = 'source-over'
    }

    function markMaskDirty(x0, y0, x1, y1) {
        if (!maskDirty) {
            maskDirty = { x0, y0, x1, y1 }
            return
        }
        if (x0 < maskDirty.x0) maskDirty.x0 = x0
        if (y0 < maskDirty.y0) maskDirty.y0 = y0
        if (x1 > maskDirty.x1) maskDirty.x1 = x1
        if (y1 > maskDirty.y1) maskDirty.y1 = y1
    }

    function applyMaskPoint(mx, my) {
        if (!maskStroke) return
        const rad = maskStroke.rad
        dabMask(mx, my, rad, maskStroke.feather, maskStroke.mode === 'strengthen')
        markMaskDirty(mx - rad - 2, my - rad - 2, mx + rad + 2, my + rad + 2)
    }

    function addMaskStrokePoint(mx, my) {
        if (!maskStroke) return
        maskStroke.points.push({ x: mx, y: my })
        applyMaskPoint(mx, my)
        maskLastPoint = { x: mx, y: my }
    }

    function effectiveMaskMode() {
        if (!maskMode) return null
        if (!shiftDown) return maskMode
        return maskMode === 'weaken' ? 'strengthen' : 'weaken'
    }

    // 松开 Shift 时如果正在涂抹，保持这一笔开始时的方向，避免画到一半突然反转
    function beginMaskStroke(e) {
        if (!maskCtx || !maskMode) return false
        const p = normFromClient(e)
        if (!p) return false
        const mode = effectiveMaskMode()
        if (!mode) return false
        e.preventDefault()
        maskPointerId = e.pointerId
        maskStroke = {
            mode,
            rad: Math.max(0.75, brushSize * 0.5 * maskScale()),
            feather: brushFeather,
            points: [],
        }
        maskStrokes.push(maskStroke)
        if (maskStrokes.length > MASK_HISTORY_MAX) maskStrokes.shift()
        maskLastPoint = null
        addMaskStrokePoint(p.nu * maskW, p.nv * maskH)
        maskPainted = true
        touched = true
        updateMaskUi()
        try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        setStatus(mode === 'weaken'
            ? '减弱：涂抹处效果变弱（Shift 反向）'
            : '加强：涂回被减弱的区域（Shift 反向）')
        scheduleFrame()
        return true
    }

    function moveMaskStroke(e) {
        if (!maskStroke) return false
        const p = normFromClient(e)
        if (!p) {
            // 拖出图片范围时断开这一段的连线，重新进入后继续画
            maskLastPoint = null
            scheduleFrame()
            return false
        }
        const mx = p.nu * maskW
        const my = p.nv * maskH
        if (!maskLastPoint) {
            addMaskStrokePoint(mx, my)
            return true
        }
        const dx = mx - maskLastPoint.x
        const dy = my - maskLastPoint.y
        const dist = Math.sqrt(dx * dx + dy * dy)
        const spacing = Math.max(1, maskStroke.rad * 0.12)
        if (dist < spacing) return true
        const steps = Math.floor(dist / spacing)
        const ux = dx / dist
        const uy = dy / dist
        let cx = maskLastPoint.x
        let cy = maskLastPoint.y
        for (let k = 0; k < steps; k++) {
            cx += ux * spacing
            cy += uy * spacing
            maskStroke.points.push({ x: cx, y: cy })
            applyMaskPoint(cx, cy)
        }
        maskLastPoint = { x: cx, y: cy }
        scheduleFrame()
        return true
    }

    function endMaskStroke() {
        if (!maskStroke) return
        maskStroke = null
        maskLastPoint = null
        if (maskPointerId != null) {
            try { overlay.releasePointerCapture(maskPointerId) } catch (err) { /* 忽略 */ }
            maskPointerId = null
        }
        maskPainted = maskStrokes.length > 0
        updateMaskUi()
        scheduleFrame()
    }

    function clearMaskPixels() {
        maskStrokes = []
        maskStroke = null
        maskLastPoint = null
        maskPainted = false
        if (maskCtx && maskCanvas) maskCtx.clearRect(0, 0, maskW, maskH)
        maskDirty = null
        maskNeedsFullUpload = true
    }

    function clearMask() {
        if (!active) return
        if (maskStroke) endMaskStroke()
        clearMaskPixels()
        touched = hasEffect()
        updateMaskUi()
        updateBarMetrics()
        scheduleFrame()
        setStatus('已清空减弱蒙版；调色与光源保持不变')
    }

    function rebuildMask() {
        if (!maskCtx || !maskCanvas) return
        maskCtx.clearRect(0, 0, maskW, maskH)
        for (const s of maskStrokes) {
            for (const pt of s.points) dabMask(pt.x, pt.y, s.rad, s.feather, s.mode === 'strengthen')
        }
        maskPainted = maskStrokes.length > 0
        maskDirty = null
        maskNeedsFullUpload = true
    }

    function undoMask() {
        if (maskStroke) endMaskStroke()
        if (!maskStrokes.length) {
            info('没有可撤销的减弱蒙版涂抹')
            return
        }
        maskStrokes.pop()
        rebuildMask()
        touched = hasEffect() || maskPainted
        updateMaskUi()
        scheduleFrame()
        setStatus(maskPainted
            ? ('已撤销一笔涂抹，还剩 ' + maskStrokes.length + ' 笔')
            : '已撤销最后一笔涂抹')
    }

    function flushMaskUpload() {
        if (!gl || !maskCanvas) return
        // WebGL 上下文恢复后纹理会丢，重新整张上传
        if (!maskNeedsFullUpload && gl.maskReady && !gl.maskReady()) maskNeedsFullUpload = true
        if (maskNeedsFullUpload) {
            let ok = false
            try { ok = gl.uploadMask(maskCanvas) } catch (e) { ok = false }
            if (ok) {
                maskNeedsFullUpload = false
                maskDirty = null
            }
            return
        }
        if (maskDirty) {
            let ok = false
            try { ok = gl.updateMask(maskCanvas, maskDirty) } catch (e) { ok = false }
            if (ok) maskDirty = null
        }
    }

    function syncMaskUi() {
        if (brushSizeEl) brushSizeEl.value = String(Math.round(brushSize))
        if (brushSizeVal) brushSizeVal.textContent = String(Math.round(brushSize))
        if (brushFeatherEl) brushFeatherEl.value = String(Math.round(brushFeather))
        if (brushFeatherVal) brushFeatherVal.textContent = String(Math.round(brushFeather))
        updateMaskUi()
    }

    function updateMaskUi() {
        if (weakenBtn) {
            weakenBtn.classList.toggle('on', maskMode === 'weaken')
            weakenBtn.setAttribute('aria-pressed', maskMode === 'weaken' ? 'true' : 'false')
        }
        if (strengthenBtn) {
            strengthenBtn.classList.toggle('on', maskMode === 'strengthen')
            strengthenBtn.setAttribute('aria-pressed', maskMode === 'strengthen' ? 'true' : 'false')
        }
        if (maskViewBtn) {
            maskViewBtn.classList.toggle('on', maskView)
            maskViewBtn.setAttribute('aria-pressed', maskView ? 'true' : 'false')
        }
        if (maskUndoBtn) maskUndoBtn.disabled = !maskStrokes.length
        if (maskRow) maskRow.classList.toggle('hidden', !(maskMode || maskPainted || maskView))
        if (maskHint) {
            if (maskMode === 'weaken') {
                maskHint.textContent = '减弱：涂抹处效果变弱（边缘已羽化）'
            } else if (maskMode === 'strengthen') {
                maskHint.textContent = '加强：涂回被减弱的区域'
            } else if (maskPainted) {
                maskHint.textContent = '已涂抹 ' + maskStrokes.length + ' 笔减弱蒙版'
            } else {
                maskHint.textContent = '减弱蒙版：涂抹处效果变弱，边缘自动羽化'
            }
        }
    }

    function setMaskMode(mode) {
        if (!active) return
        const next = (mode === 'weaken' || mode === 'strengthen') ? mode : null
        if (maskStroke) endMaskStroke()
        if (next && lightMode) setLightMode(false)
        maskMode = next
        if (next) {
            maskLastPoint = null
        }
        maskCursorNorm = null
        updateMaskUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        if (next === 'weaken') {
            setStatus('减弱：在画面上涂抹，涂到处效果变弱（M 关闭）')
        } else if (next === 'strengthen') {
            setStatus('加强：涂回被减弱的区域（Shift 反向）')
        } else {
            setStatus(maskPainted ? '已退出蒙版涂抹；结果保留，按 M 继续' : '已关闭减弱蒙版')
        }
    }

    function setMaskView(on) {
        if (!active) return
        maskView = !!on
        updateMaskUi()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        setStatus(maskView
            ? (maskPainted ? '查看蒙版：红色 = 减弱范围（V 关闭）' : '查看蒙版：还没有涂抹减弱蒙版')
            : '已关闭蒙版查看')
    }

    function setBrushSize(v) {
        const next = clamp(Math.round(v), MASK_BRUSH_MIN, MASK_BRUSH_MAX)
        if (next === brushSize) return
        brushSize = next
        if (brushSizeEl) brushSizeEl.value = String(next)
        if (brushSizeVal) brushSizeVal.textContent = String(next)
        scheduleFrame()
        setStatus('笔刷 ' + next + ' px')
    }

    function setBrushFeather(v) {
        const next = clamp(Math.round(v), 0, 100)
        if (next === brushFeather) return
        brushFeather = next
        if (brushFeatherEl) brushFeatherEl.value = String(next)
        if (brushFeatherVal) brushFeatherVal.textContent = String(next)
        scheduleFrame()
        setStatus('羽化 ' + next)
    }

    // ===== 覆盖层指针（打光 / 减弱蒙版 / 空格拖动） =====
    function onOverlayDown(e) {
        if (!active || !enabled || e.button !== 0) return
        if (spaceDown) {
            overlayPan = { x: e.clientX, y: e.clientY }
            e.preventDefault()
            try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            overlay.style.cursor = 'grabbing'
            return
        }
        if (maskMode) {
            beginMaskStroke(e)
            return
        }
        if (lightMode) onLightDown(e)
    }

    function onOverlayMove(e) {
        if (!active || !enabled) return
        if (maskMode) {
            const p = normFromClient(e)
            maskCursorNorm = p ? { nu: p.nu, nv: p.nv } : null
            if (e.shiftKey !== shiftDown) shiftDown = e.shiftKey
        }
        if (overlayPan) {
            const dx = e.clientX - overlayPan.x
            const dy = e.clientY - overlayPan.y
            overlayPan.x = e.clientX
            overlayPan.y = e.clientY
            if (hook && hook.panBy) {
                try { hook.panBy(dx, dy) } catch (err) { /* 忽略 */ }
            }
            scheduleFrame()
        } else if (maskStroke) {
            moveMaskStroke(e)
        } else if (lightDrag) {
            onLightMove(e)
        } else if (maskMode) {
            scheduleOverlay()
        }
    }

    function onOverlayUp(e) {
        if (overlayPan) {
            overlayPan = null
            try { overlay.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            updateOverlayState()
            scheduleOverlay()
            return
        }
        if (maskStroke) {
            endMaskStroke()
            try { overlay.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            return
        }
        if (lightDrag) onLightUp(e)
    }

    function onOverlayLeave() {
        if (maskStroke || overlayPan || lightDrag) return
        if (maskMode && maskCursorNorm) {
            maskCursorNorm = null
            scheduleOverlay()
        }
    }

    function onOverlayWheel(e) {
        if (!active || !enabled) return
        // Ctrl+滚轮留给主界面缩放（覆盖层会跟着 ContentEdit.sync 更新几何）
        if (e.ctrlKey || e.metaKey) return
        e.preventDefault()
        e.stopPropagation()
        if (maskMode) setBrushSize(brushSize * (e.deltaY < 0 ? 1.1 : 1 / 1.1))
    }

    // ===== 参数 / 界面 =====
    function setParam(key, v) {
        const lim = (key === 'clarity') ? [0, 100] : [-100, 100]
        params[key] = clamp(Math.round(v), lim[0], lim[1])
        const node = ranges[key]
        if (node && parseFloat(node.value) !== params[key]) node.value = String(params[key])
        const vn = vals[key]
        if (vn) vn.textContent = (key === 'clarity' ? String(params[key]) : (params[key] > 0 ? '+' : '') + params[key])
        touched = hasEffect()
        scheduleFrame()
    }

    function syncUi() {
        Object.keys(ranges).forEach((k) => {
            const node = ranges[k]
            if (node) node.value = String(params[k])
            const vn = vals[k]
            if (vn) vn.textContent = (k === 'clarity' ? String(params[k]) : (params[k] > 0 ? '+' : '') + params[k])
        })
        if (lightStrengthEl) lightStrengthEl.value = String(lightStrength)
        if (lightStrengthVal) lightStrengthVal.textContent = String(lightStrength)
        if (lightTempEl) lightTempEl.value = String(lightTemp)
        if (lightTempVal) lightTempVal.textContent = (lightTemp > 0 ? '+' : '') + lightTemp
        syncMaskUi()
    }

    function setStatus(msg) {
        if (statusEl) statusEl.textContent = msg
    }

    function applyAuto() {
        if (!active) return
        params.clarity = 45
        params.contrast = 6
        params.saturation = 8
        params.brightness = 0
        params.temperature = 0
        syncUi()
        touched = true
        scheduleFrame()
        setStatus('已应用「通透」：压掉灰雾、找回黑白场，滑块可继续微调')
    }

    function resetAll() {
        if (!active) return
        params = { clarity: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0 }
        lights = []
        pendingLight = null
        lightDrag = null
        lightMode = false
        maskMode = null
        maskView = false
        maskCursorNorm = null
        maskPointerId = null
        overlayPan = null
        clearMaskPixels()
        syncUi()
        touched = false
        updateLightUi()
        updateOverlayState()
        updateBarMetrics()
        scheduleFrame()
        setStatus('已复位：调色、光源与蒙版全部归零')
    }

    function bindRange(id, key) {
        const node = el(id)
        if (!node) return
        ranges[key] = node
        node.addEventListener('input', () => {
            setParam(key, parseFloat(node.value))
        })
        node.addEventListener('change', () => {
            setParam(key, parseFloat(node.value))
        })
    }

    // ===== 操作条位置 / 尺寸 =====
    function updateBarMetrics() {
        const rootEl = document.documentElement
        if (!rootEl) return
        const vp = el('viewport')
        if (!active || !bar || !vp || bar.classList.contains('hidden')) {
            rootEl.style.removeProperty('--grade-bar-h')
            return
        }
        const br = bar.getBoundingClientRect()
        const vr = vp.getBoundingClientRect()
        const h = Math.max(0, Math.round(br.bottom - vr.top + 12))
        if (h > 0) rootEl.style.setProperty('--grade-bar-h', h + 'px')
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

    // ===== 启停 =====
    function ensureRenderer() {
        if (gl && gl.isLost && gl.isLost()) {
            try { gl.dispose() } catch (e) { /* 忽略 */ }
            gl = null
        }
        if (gl) return true
        if (!root.GradeGL) return false
        try { gl = root.GradeGL.create(canvas) } catch (e) { gl = null }
        return !!gl
    }

    function start(baseCanvas) {
        if (active) return true
        if (!baseCanvas || !baseCanvas.width || !baseCanvas.height) {
            info('调色：原图尚未准备好')
            return false
        }
        if (!canvas || !bar) return false
        if (!ensureRenderer()) {
            info('当前环境不支持 WebGL2，调色暂时不可用')
            return false
        }
        source = baseCanvas
        W = source.width
        H = source.height
        active = true
        enabled = true
        comparing = false
        spaceDown = false
        cmpDown = false
        touched = false
        params = { clarity: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0 }
        lights = []
        lightMode = false
        lightDrag = null
        pendingLight = null
        lightStrength = 45
        lightTemp = 10
        maskMode = null
        maskView = false
        maskPainted = false
        maskStrokes = []
        maskStroke = null
        maskLastPoint = null
        maskPointerId = null
        maskCursorNorm = null
        maskDirty = null
        maskNeedsFullUpload = false
        shiftDown = false
        overlayPan = null
        ensureMaskCanvas()
        syncUi()
        updateLightUi()
        levels = { black: 0, white: 1 }
        try {
            levels = (gl.computeLevels ? gl.computeLevels(source) : root.GradeGL.computeLevels(source))
        } catch (e) { /* 用默认 0 / 1 */ }
        let ok = false
        try { ok = gl.uploadSource(source) } catch (e) { ok = false }
        if (!ok) {
            active = false
            enabled = false
            info('调色：底图读取失败')
            return false
        }
        // 一开始传一张空白蒙版：没有涂抹时 shader 也能安全采样
        maskNeedsFullUpload = true
        flushMaskUpload()
        hideUnderlying(true)
        if (canvas) canvas.style.pointerEvents = 'none'
        if (bar) bar.classList.remove('hidden')
        if (cmpBtn) cmpBtn.classList.remove('on')
        sync()
        scheduleFrame()
        updateBarMetrics()
        ensureBarFits()
        setStatus('调色：先点「通透」去灰，或直接拖滑块微调')
        return true
    }

    function exit(silent) {
        if (!active) return
        active = false
        enabled = false
        comparing = false
        spaceDown = false
        cmpDown = false
        lightMode = false
        lightDrag = null
        pendingLight = null
        lights = []
        maskMode = null
        maskView = false
        maskPainted = false
        maskStrokes = []
        maskStroke = null
        maskLastPoint = null
        maskPointerId = null
        maskCursorNorm = null
        maskDirty = null
        maskNeedsFullUpload = false
        shiftDown = false
        overlayPan = null
        maskCanvas = null
        maskCtx = null
        maskW = 0
        maskH = 0
        updateMaskUi()
        if (raf) { try { cancelAnimationFrame(raf) } catch (e) { /* 忽略 */ } raf = 0 }
        if (overlayRaf) { try { cancelAnimationFrame(overlayRaf) } catch (e) { /* 忽略 */ } overlayRaf = 0 }
        if (gl) {
            try { gl.clear() } catch (e) { /* 忽略 */ }
            if (gl.dropMask) { try { gl.dropMask() } catch (e) { /* 忽略 */ } }
        }
        if (canvas) {
            canvas.style.display = 'none'
            canvas.style.pointerEvents = 'none'
        }
        if (overlay) {
            overlay.style.display = 'none'
            overlay.style.pointerEvents = 'none'
            overlay.style.cursor = ''
            const octx = overlay.getContext('2d')
            if (octx) octx.clearRect(0, 0, overlay.width, overlay.height)
        }
        hideUnderlying(false)
        if (bar) bar.classList.add('hidden')
        if (cmpBtn) cmpBtn.classList.remove('on')
        if (lightBtn) {
            lightBtn.classList.remove('on')
            lightBtn.setAttribute('aria-pressed', 'false')
        }
        if (lightRow) lightRow.classList.add('hidden')
        source = null
        W = 0
        H = 0
        touched = false
        try { document.documentElement.style.removeProperty('--grade-bar-h') } catch (e) { /* 忽略 */ }
        if (!silent) {
            if (hook && hook.render) hook.render()
            info('已退出调色')
        }
    }

    async function requestExit(opts) {
        if (!active) return true
        if (touched) {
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
        if (!active) return true
        if (!hasEffect()) return true
        if (busy) return false
        busy = true
        try {
            info('正在应用调色…')
            // 让提示先画出来，再做整图导出
            await new Promise((r) => setTimeout(r, 0))
            flushMaskUpload()
            const p = uniforms()
            p.compare = 0
            p.maskView = 0
            const out = gl ? gl.exportFull(p) : null
            if (!out) {
                info('调色导出失败：当前显卡 / 驱动不支持离线渲染')
                return false
            }
            // 调色结果覆盖整张图（导出的 alpha 保留原图透明区域），用 copy 避免
            // 半透明边缘与底图重复叠加后变实
            ctx.save()
            ctx.globalCompositeOperation = 'copy'
            ctx.drawImage(out, 0, 0)
            ctx.restore()
            return true
        } catch (e) {
            info('调色导出失败：' + ((e && e.message) || '未知错误'))
            return false
        } finally {
            busy = false
        }
    }

    function markSaved() {
        if (!active) return
        touched = false
    }
    function markCommitted() { committed = true }
    function resetCommitted() { committed = false }

    function isActive() { return active }
    function isBusy() { return busy }
    function hasUnsaved() { return !!(active && touched) }

    // 普通画布不接收指针；打光 / 减弱蒙版共用覆盖层，在对应模式开启时接收拖动
    function setEnabled(on) {
        enabled = !!on
        updateOverlayState()
    }
    function showBar(on) {
        if (bar) bar.classList.toggle('hidden', !on)
        updateBarMetrics()
    }

    // ===== 初始化 =====
    function isTextInput() {
        const ae = document.activeElement
        if (!ae) return false
        if (ae.isContentEditable) return true
        const tag = ae.tagName
        if (tag === 'TEXTAREA' || tag === 'SELECT') return true
        if (tag === 'INPUT') {
            const t = (ae.type || 'text').toLowerCase()
            return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file'].includes(t)
        }
        return false
    }

    function init(h) {
        hook = h || {}
        canvas = el('grade-canvas')
        overlay = el('grade-overlay')
        bar = el('grade-bar')
        statusEl = el('grade-status')
        cmpBtn = el('grade-compare')
        lightBtn = el('grade-light')
        lightRow = el('grade-light-row')
        lightHint = el('grade-light-hint')
        lightStrengthEl = el('grade-light-strength')
        lightStrengthVal = el('grade-light-strength-val')
        lightTempEl = el('grade-light-temp')
        lightTempVal = el('grade-light-temp-val')
        weakenBtn = el('grade-weaken')
        strengthenBtn = el('grade-strengthen')
        maskRow = el('grade-mask-row')
        maskHint = el('grade-mask-hint')
        maskViewBtn = el('grade-mask-view')
        maskUndoBtn = el('grade-mask-undo')
        maskClearBtn = el('grade-mask-clear')
        brushSizeEl = el('grade-mask-size')
        brushSizeVal = el('grade-mask-size-val')
        brushFeatherEl = el('grade-mask-feather')
        brushFeatherVal = el('grade-mask-feather-val')
        vals.clarity = el('grade-clarity-val')
        vals.brightness = el('grade-brightness-val')
        vals.contrast = el('grade-contrast-val')
        vals.saturation = el('grade-saturation-val')
        vals.temperature = el('grade-temperature-val')
        bindRange('grade-clarity', 'clarity')
        bindRange('grade-brightness', 'brightness')
        bindRange('grade-contrast', 'contrast')
        bindRange('grade-saturation', 'saturation')
        bindRange('grade-temperature', 'temperature')
        if (!canvas || !bar) return

        if (root.PicSeeBarDrag) root.PicSeeBarDrag.attach(bar)
        bar.addEventListener('pointerup', updateBarMetrics)
        bar.addEventListener('pointercancel', updateBarMetrics)

        const autoBtn = el('grade-auto')
        if (autoBtn) {
            autoBtn.addEventListener('click', applyAuto)
            autoBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        const resetBtn = el('grade-reset')
        if (resetBtn) {
            resetBtn.addEventListener('click', resetAll)
            resetBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (lightBtn) {
            lightBtn.addEventListener('click', () => setLightMode(!lightMode))
            lightBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        const lightClearBtn = el('grade-light-clear')
        if (lightClearBtn) {
            lightClearBtn.addEventListener('click', clearLights)
            lightClearBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        const lightUndoBtn = el('grade-light-undo')
        if (lightUndoBtn) {
            lightUndoBtn.addEventListener('click', undoLight)
            lightUndoBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (weakenBtn) {
            weakenBtn.addEventListener('click', () => setMaskMode(maskMode === 'weaken' ? null : 'weaken'))
            weakenBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (strengthenBtn) {
            strengthenBtn.addEventListener('click', () => setMaskMode(maskMode === 'strengthen' ? null : 'strengthen'))
            strengthenBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (maskViewBtn) {
            maskViewBtn.addEventListener('click', () => setMaskView(!maskView))
            maskViewBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (maskUndoBtn) {
            maskUndoBtn.addEventListener('click', undoMask)
            maskUndoBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (maskClearBtn) {
            maskClearBtn.addEventListener('click', clearMask)
            maskClearBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (brushSizeEl) {
            const sync = () => setBrushSize(parseFloat(brushSizeEl.value) || brushSize)
            brushSizeEl.addEventListener('input', sync)
            brushSizeEl.addEventListener('change', sync)
        }
        if (brushFeatherEl) {
            const sync = () => setBrushFeather(parseFloat(brushFeatherEl.value) || 0)
            brushFeatherEl.addEventListener('input', sync)
            brushFeatherEl.addEventListener('change', sync)
        }
        if (lightStrengthEl) {
            lightStrengthEl.addEventListener('input', () => {
                lightStrength = clamp(Math.round(parseFloat(lightStrengthEl.value) || 0), 0, 100)
                if (lightStrengthVal) lightStrengthVal.textContent = String(lightStrength)
                touched = hasEffect()
                scheduleFrame()
            })
        }
        if (lightTempEl) {
            lightTempEl.addEventListener('input', () => {
                lightTemp = clamp(Math.round(parseFloat(lightTempEl.value) || 0), -100, 100)
                if (lightTempVal) lightTempVal.textContent = (lightTemp > 0 ? '+' : '') + lightTemp
                touched = hasEffect()
                scheduleFrame()
            })
        }
        if (overlay) {
            overlay.addEventListener('pointerdown', onOverlayDown)
            overlay.addEventListener('pointermove', onOverlayMove)
            overlay.addEventListener('pointerup', onOverlayUp)
            overlay.addEventListener('pointercancel', onOverlayUp)
            overlay.addEventListener('lostpointercapture', onOverlayUp)
            overlay.addEventListener('pointerleave', onOverlayLeave)
            overlay.addEventListener('wheel', onOverlayWheel, { passive: false })
            overlay.addEventListener('contextmenu', (e) => e.preventDefault())
        }
        if (cmpBtn) {
            cmpBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); cmpDown = true; refreshCompare() })
            cmpBtn.addEventListener('pointerup', () => { cmpDown = false; refreshCompare() })
            cmpBtn.addEventListener('pointerleave', () => { cmpDown = false; refreshCompare() })
            cmpBtn.addEventListener('pointercancel', () => { cmpDown = false; refreshCompare() })
            window.addEventListener('pointerup', () => { cmpDown = false; refreshCompare() })
        }

        // 打光 / 减弱蒙版快捷键；Esc 先关当前工具、取消拖动，再交给内容编辑退出。
        // 反向修饰统一用 Shift（Shift+M 直接切到「加强」，涂抹时按住 Shift 临时反向）。
        window.addEventListener('keydown', (e) => {
            if (!active) return
            if (document.querySelector('.modal:not(.hidden)')) return
            if (e.key === 'Shift') {
                if (!shiftDown) {
                    shiftDown = true
                    if (maskMode) scheduleFrame()
                }
                return
            }
            if (isTextInput()) return
            const cmd = e.ctrlKey || e.metaKey
            if (cmd && !e.shiftKey && e.code === 'KeyZ' && maskStrokes.length) {
                e.preventDefault()
                e.stopPropagation()
                undoMask()
                return
            }
            if (e.code === 'KeyB' && !cmd && !e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                setLightMode(!lightMode)
                return
            }
            if (e.code === 'KeyM' && !cmd && !e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                const want = e.shiftKey ? 'strengthen' : 'weaken'
                setMaskMode(maskMode === want ? null : want)
                return
            }
            if (e.code === 'KeyV' && !cmd && !e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                setMaskView(!maskView)
                return
            }
            if (maskMode && (e.code === 'BracketLeft' || e.code === 'BracketRight')) {
                e.preventDefault()
                e.stopPropagation()
                setBrushSize(brushSize * (e.code === 'BracketLeft' ? 0.9 : 1.1))
                return
            }
            if (e.key === 'Escape') {
                if (lightDrag || pendingLight) {
                    e.preventDefault()
                    e.stopPropagation()
                    lightDrag = null
                    pendingLight = null
                    scheduleFrame()
                    setStatus('已取消本次拖动')
                    return
                }
                if (overlayPan) {
                    e.preventDefault()
                    e.stopPropagation()
                    overlayPan = null
                    updateOverlayState()
                    scheduleOverlay()
                    setStatus('已结束平移')
                    return
                }
                if (maskStroke) {
                    e.preventDefault()
                    e.stopPropagation()
                    endMaskStroke()
                    setStatus('已结束本次涂抹')
                    return
                }
                if (lightMode) {
                    e.preventDefault()
                    e.stopPropagation()
                    setLightMode(false)
                    return
                }
                if (maskMode) {
                    e.preventDefault()
                    e.stopPropagation()
                    setMaskMode(null)
                    return
                }
                if (maskView) {
                    e.preventDefault()
                    e.stopPropagation()
                    setMaskView(false)
                }
            }
        }, true)

        // 空格按住看原图，与磨皮 / 液化一致；不抢输入框里的空格
        window.addEventListener('keydown', (e) => {
            if (!active || e.code !== 'Space' || e.ctrlKey || e.metaKey) return
            if (document.querySelector('.modal:not(.hidden)')) return
            if (isTextInput()) return
            e.preventDefault()
            e.stopPropagation()
            if (!spaceDown) {
                spaceDown = true
                updateOverlayState()
                refreshCompare()
                setStatus('正在显示调色前的原图（按住空格拖动可平移，松开恢复）')
            }
        }, true)
        window.addEventListener('keyup', (e) => {
            if (e.key === 'Shift') {
                shiftDown = false
                if (active && maskMode) scheduleFrame()
                return
            }
            if (e.code !== 'Space' || !spaceDown) return
            e.preventDefault()
            e.stopPropagation()
            spaceDown = false
            updateOverlayState()
            refreshCompare()
            setStatus('调色可随时点「通透」一键去灰')
        }, true)
        window.addEventListener('blur', () => {
            spaceDown = false
            cmpDown = false
            shiftDown = false
            lightDrag = null
            pendingLight = null
            overlayPan = null
            if (maskStroke) endMaskStroke()
            maskCursorNorm = null
            updateOverlayState()
            refreshCompare()
        })

        // 操作条里的按键转给内容编辑，保证 Enter 保存 / Esc 退出不受焦点影响
        bar.addEventListener('keydown', (e) => {
            e.stopPropagation()
            if (hook && hook.editKey && hook.editKey(e)) return
        })

        syncUi()
    }

    function debugState() {
        return {
            active, enabled, committed, touched, busy,
            W, H, params: { ...params }, levels: { ...levels },
            useGL: !!gl, comparing: comparing || spaceDown || cmpDown,
            lightMode, lightStrength, lightTemp,
            lights: lights.map((L) => ({ ...L })),
            pendingLight: pendingLight ? { ...pendingLight } : null,
            maskMode, maskView, maskPainted,
            maskStrokes: maskStrokes.length,
            maskSize: [maskW, maskH],
            brushSize, brushFeather,
            maskReady: !!(gl && gl.maskReady && gl.maskReady()),
        }
    }

    root.Grade = {
        init, start, exit, requestExit, paintResults,
        isActive, isBusy, hasUnsaved, hasEffect,
        markSaved, markCommitted, resetCommitted,
        setEnabled, showBar, sync, debugState,
    }
})(typeof self !== 'undefined' ? self : this)
