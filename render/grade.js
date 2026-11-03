// 内容编辑 - 调色
//
// 以内容编辑底图（原图分辨率、自然方向）为源图，WebGL2 实时预览，保存时按原图分辨率导出。
// 画布几何跟随 #img-single（缩放 / 旋转 / 平移只改它的 CSS），所以不需要自己维护视图。
//
// 控件：通透（去灰 / 去雾）、亮度、对比度、饱和度、色温，加「通透」一键、按住对比、复位；
// 另有「打光」：在画面上拖出一个光源（按下的点是光源中心，拖多远就是范围），中心可以放到
// 画面外；支持最多 4 个光源叠加，每个光源可选种类（柔光 / 均匀 / 聚光 / 丁达尔）、
// 形状（圆形 / 伞形 / 条形 / 扇形）与角度，共用光强 / 光温 / 光边；
// 以及「减弱蒙版」：在画面上涂抹，把涂过的地方平滑地淡回原图（「加强」反向擦除，
// 「均匀」把涂抹处不同减弱量之间的高低差抹成平滑过渡）。
// 通透的算法与低频半径见 render/grade-gl.js。
(function (root) {
    'use strict'

    const MAX_PIXELS = 8.2e6      // 预览位图像素上限（超出时等比缩小位图，仍按 CSS 尺寸显示）
    const MASK_MAX = 2048         // 减弱蒙版长边上限：羽化边缘不需要更高分辨率
    const MASK_BRUSH_MIN = 20     // 笔刷直径（图像像素）
    const MASK_BRUSH_MAX = 1200
    const MASK_HISTORY_MAX = 40   // 可撤销的涂抹笔数
    const EVEN_BLEND_RADIUS = 0.35 // 「均匀」的平均半径（占笔刷半径）
    const EVEN_BLEND_MIX = 0.55    // 「均匀」每个笔刷点的混合比例：越大抹得越快
    const LIGHT_MARGIN = 0.45     // 打光时覆盖层向图片四周多出的比例，用来放置画面外的光源
    const LIGHT_MAX = 4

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

    // 打光：light 用归一化坐标（左上角原点，r 相对画面宽度，中心可以落在画面外），
    // 渲染时再换成纹理 uv。shape / kind / angle 记在每个光源上，方便圆灯 + 条形轮廓光混用。
    let lights = []
    let lightMode = false
    let lightDrag = null           // 拖动已有光源：{ index, mode: 'move'|'resize', ... }
    let pendingLight = null        // 正在拖出的新光源
    let selectedLight = -1
    let lightKind = 0              // 0 柔光 1 均匀 2 聚光 3 丁达尔
    let lightShape = 0             // 0 圆形 1 伞形 2 条形 3 扇形
    let lightAngle = 0             // 形状角度（画面顺时针，度）
    let lightEdge = 40             // 光边 0..100，越大从越靠内开始柔和过渡
    let lightStrength = 45
    let lightTemp = 10
    let lightStrengthVal = null
    let lightTempVal = null
    let lightStrengthEl = null
    let lightTempEl = null
    let lightKindEl = null
    let lightShapeEl = null
    let lightEdgeEl = null
    let lightEdgeVal = null
    let lightAngleEl = null
    let lightAngleVal = null
    let lightBtn = null
    let lightRow = null

    // 减弱蒙版：mask 用左上角原点的画布坐标（长边最多 MASK_MAX），shader 里按 alpha 混回原图
    let maskCanvas = null
    let maskCtx = null
    let maskW = 0
    let maskH = 0
    let maskAlpha = null           // 蒙版透明度（= 减弱量 0..255），和画布同尺寸
    let maskImg = null             // 写回画布用的 ImageData（只改 alpha 通道）
    let maskBase = null            // 这一笔开始时的蒙版快照：新的一笔从它往上累加
    let maskCov = null             // 这一笔的笔刷覆盖（0..255，同一处取最大值，笔内不重复叠加）
    let maskPending = null         // 还没写回画布的涂抹矩形
    let maskScratchA = null        // 「均匀」用的临时缓冲（横向 / 纵向平均）
    let maskScratchB = null
    let maskMode = null            // 'weaken' | 'strengthen' | 'even' | null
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
    let maskStrength = 15        // 减弱强度 0..100：每一笔写入的减弱量（之后的新笔迹才用）
    let shiftDown = false
    let overlayPan = null
    let weakenBtn = null
    let strengthenBtn = null
    let evenBtn = null
    let maskRow = null
    let maskHint = null
    let maskViewBtn = null
    let maskUndoBtn = null
    let maskClearBtn = null
    let brushSizeEl = null
    let brushSizeVal = null
    let brushFeatherEl = null
    let brushFeatherVal = null
    let maskStrengthEl = null
    let maskStrengthVal = null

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

    function imageCssSize() {
        const img = imgEl()
        if (!img) return { w: 0, h: 0 }
        return {
            w: parseFloat(img.style.width) || img.clientWidth || 0,
            h: parseFloat(img.style.height) || img.clientHeight || 0,
        }
    }

    // 打光时把覆盖层在图片四周放大一圈，这样光源中心可以直接放到画面外；
    // 对称放大不会改变中心，所以和图片共用同一个 rotate / transform-origin。
    function syncOverlayGeometry() {
        if (!overlay) return
        const img = imgEl()
        if (!img) return
        overlay.style.transform = img.style.transform || ''
        const w = parseFloat(img.style.width) || 0
        const h = parseFloat(img.style.height) || 0
        if (lightMode && w > 0 && h > 0) {
            const mx = Math.round(w * LIGHT_MARGIN)
            const my = Math.round(h * LIGHT_MARGIN)
            overlay.style.left = ((parseFloat(img.style.left) || 0) - mx) + 'px'
            overlay.style.top = ((parseFloat(img.style.top) || 0) - my) + 'px'
            overlay.style.width = (w + mx * 2) + 'px'
            overlay.style.height = (h + my * 2) + 'px'
        } else {
            overlay.style.left = img.style.left
            overlay.style.top = img.style.top
            overlay.style.width = img.style.width
            overlay.style.height = img.style.height
        }
    }

    // 覆盖层里图片所占的矩形（覆盖层坐标）：打光时会比图片大一圈
    function overlayImageGeom() {
        const size = imageCssSize()
        const ow = overlay ? overlay.clientWidth : size.w
        const oh = overlay ? overlay.clientHeight : size.h
        return {
            iw: size.w,
            ih: size.h,
            ox: Math.max(0, (ow - size.w) / 2),
            oy: Math.max(0, (oh - size.h) / 2),
        }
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
        })
        syncOverlayGeometry()
        const hide = img.style.display === 'none'
        canvas.style.display = hide ? 'none' : 'block'
        updateOverlayState()
        scheduleFrame()
    }

    // ===== 渲染 =====
    function lightUniform(L) {
        return {
            x: L.x, y: 1 - L.y, r: L.r,
            shape: L.shape | 0,
            kind: L.kind | 0,
            angle: L.angle | 0,
        }
    }

    function uniforms() {
        // 打光位置：界面用左上角原点，纹理 uv 的 y 向上，这里顺手翻转
        const list = []
        for (const L of lights) list.push(lightUniform(L))
        if (pendingLight && pendingLight.r > 0.001) list.push(lightUniform(pendingLight))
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
            lightEdge: clamp(lightEdge, 0, 100) / 100,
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
    // 所以本地坐标里画形状，旋转后自然跟着图片转，指针位置用 normFromClient 反算。
    function addLightPath(ctx, cx, cy, r, shape, angle) {
        ctx.beginPath()
        if (shape === 1) {
            ctx.ellipse(cx, cy, r, r / 1.38, angle, 0, Math.PI * 2)
        } else if (shape === 2) {
            ctx.ellipse(cx, cy, r, r / 2.9, angle, 0, Math.PI * 2)
        } else if (shape === 3) {
            const half = 0.62
            ctx.moveTo(cx, cy)
            ctx.arc(cx, cy, r, angle - half, angle + half)
            ctx.closePath()
        } else {
            ctx.arc(cx, cy, r, 0, Math.PI * 2)
        }
    }

    function drawLight(ctx, L, ox, oy, iw, ih, mode) {
        const cx = ox + L.x * iw
        const cy = oy + L.y * ih
        const r = Math.max(1, L.r * iw)
        const angle = (L.angle | 0) * Math.PI / 180
        const pending = mode === 'pending'
        const selected = mode === 'selected'
        addLightPath(ctx, cx, cy, r, L.shape | 0, angle)
        ctx.lineWidth = pending || selected ? 2 : 1.3
        ctx.strokeStyle = pending
            ? 'rgba(255, 236, 120, 0.98)'
            : (selected ? 'rgba(255, 196, 64, 0.98)' : 'rgba(255, 255, 255, 0.82)')
        ctx.setLineDash(pending || selected ? [] : [5, 4])
        ctx.stroke()
        ctx.setLineDash([])
        // 中心点：亮起表示可以直接拖走（可以拖到画面外）
        ctx.beginPath()
        ctx.arc(cx, cy, pending || selected ? 4 : 3, 0, Math.PI * 2)
        ctx.fillStyle = pending
            ? 'rgba(255, 236, 120, 1)'
            : (selected ? 'rgba(255, 196, 64, 1)' : 'rgba(255, 255, 255, 0.9)')
        ctx.fill()
    }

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
        const geom = overlayImageGeom()
        if (lightMode && geom.iw > 0 && geom.ih > 0) {
            for (let i = 0; i < lights.length; i++) {
                drawLight(ctx, lights[i], geom.ox, geom.oy, geom.iw, geom.ih,
                    i === selectedLight ? 'selected' : 'idle')
            }
            if (pendingLight && pendingLight.r > 0.001) {
                drawLight(ctx, pendingLight, geom.ox, geom.oy, geom.iw, geom.ih, 'pending')
            }
        }

        // 减弱 / 加强 / 均匀笔刷圈：外圈是笔刷范围，内圈是羽化起点，颜色区分当前是哪种涂抹
        if (maskMode && maskCursorNorm && !spaceDown && !overlayPan) {
            const x = geom.ox + maskCursorNorm.nu * geom.iw
            const y = geom.oy + maskCursorNorm.nv * geom.ih
            const scale = W > 0 ? geom.iw / W : 1
            const r = Math.max(3, brushSize * 0.5 * scale)
            const inner = Math.max(1, r * (1 - clamp(brushFeather, 0, 100) / 100 * 0.95))
            const mode = maskStroke ? maskStroke.mode : effectiveMaskMode()
            const color = mode === 'even'
                ? 'rgba(150, 240, 140, 0.98)'
                : (mode === 'strengthen' ? 'rgba(110, 220, 255, 0.98)' : 'rgba(255, 170, 70, 0.98)')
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

    function syncLightControls() {
        if (lightKindEl) lightKindEl.value = String(lightKind)
        if (lightShapeEl) lightShapeEl.value = String(lightShape)
        if (lightEdgeEl) lightEdgeEl.value = String(lightEdge)
        if (lightEdgeVal) lightEdgeVal.textContent = String(lightEdge)
        if (lightAngleEl) lightAngleEl.value = String(lightAngle)
        if (lightAngleVal) lightAngleVal.textContent = lightAngle + '°'
        if (lightAngleEl) lightAngleEl.disabled = (lightShape === 0)
    }

    function updateLightUi() {
        if (lightBtn) {
            lightBtn.classList.toggle('on', lightMode)
            lightBtn.setAttribute('aria-pressed', lightMode ? 'true' : 'false')
        }
        syncLightControls()
        if (lightRow) lightRow.classList.toggle('hidden', !(lightMode || lights.length))
    }

    function selectLight(i) {
        selectedLight = (i >= 0 && i < lights.length) ? i : -1
        const L = lights[selectedLight]
        if (L) {
            lightKind = L.kind | 0
            lightShape = L.shape | 0
            lightAngle = L.angle | 0
        }
        updateLightUi()
        scheduleFrame()
    }

    function setLightKind(v) {
        lightKind = clamp(Math.round(v), 0, 3)
        const L = lights[selectedLight]
        if (L) { L.kind = lightKind; touched = true }
        updateLightUi()
        scheduleFrame()
        setStatus(['柔光：边缘平滑过渡', '均匀：整片亮度一致，只在外圈收边',
            '聚光：中心集中，适合眼神光 / 局部强调', '丁达尔光：放射状光束，适合窗光 / 顶光'][lightKind])
    }

    function setLightShape(v) {
        lightShape = clamp(Math.round(v), 0, 3)
        const L = lights[selectedLight]
        if (L) { L.shape = lightShape; touched = true }
        updateLightUi()
        scheduleFrame()
        setStatus(['圆形：最通用的面光', '伞形灯：横向椭圆，像撑开的柔光伞',
            '条形灯：细长灯条，适合轮廓光 / 侧逆光', '扇形光：从光源中心展开的光锥'][lightShape])
    }

    function setLightEdge(v) {
        lightEdge = clamp(Math.round(v), 0, 100)
        if (lightEdgeEl) lightEdgeEl.value = String(lightEdge)
        if (lightEdgeVal) lightEdgeVal.textContent = String(lightEdge)
        touched = hasEffect()
        scheduleFrame()
        setStatus('光边 ' + lightEdge + (lightEdge < 30 ? '：边缘较实' : (lightEdge > 75 ? '：非常柔和' : '')))
    }

    function setLightAngle(v) {
        lightAngle = clamp(Math.round(v), 0, 180)
        const L = lights[selectedLight]
        if (L) { L.angle = lightAngle; touched = true }
        updateLightUi()
        scheduleFrame()
        setStatus('光源角度 ' + lightAngle + '°')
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
        syncOverlayGeometry()
        updateLightUi()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        setStatus(lightMode
            ? '打光：拖动放置光源，中心可放到画面外；B 关闭'
            : '已关闭打光；光源效果保留，点「打光」可继续添加或调整')
    }

    function clearLights() {
        lights = []
        pendingLight = null
        lightDrag = null
        selectedLight = -1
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
        selectedLight = Math.min(selectedLight, lights.length - 1)
        pendingLight = null
        lightDrag = null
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

    // 打光用不裁切的坐标：中心可以在图片外
    function normFreeFromClient(e) {
        if (hook && hook.normFromClientFree) {
            try {
                const p = hook.normFromClientFree(e.clientX, e.clientY)
                if (p) return p
            } catch (err) { /* 忽略，退回裁切版本 */ }
        }
        return normFromClient(e)
    }

    // 指针到光源中心的距离（CSS 像素）与把指针当作半径时的归一化半径
    function lightMetrics(p, L) {
        const size = imageCssSize()
        const dx = (p.nu - L.x) * size.w
        const dy = (p.nv - L.y) * size.h
        const dist = Math.sqrt(dx * dx + dy * dy)
        const rx = p.nu - L.x
        const ry = (p.nv - L.y) * (H > 0 ? H / W : 1)
        return { dist, radius: Math.sqrt(rx * rx + ry * ry), w: size.w, h: size.h }
    }

    function hitLight(p) {
        for (let i = lights.length - 1; i >= 0; i--) {
            const L = lights[i]
            const m = lightMetrics(p, L)
            const rad = L.r * m.w
            if (m.dist <= Math.max(10, rad * 0.14)) return { index: i, mode: 'move' }
            if (rad > 12 && Math.abs(m.dist - rad) <= 10) return { index: i, mode: 'resize' }
        }
        return null
    }

    function onLightDown(e) {
        if (!active || !lightMode || e.button !== 0) return
        const p = normFreeFromClient(e)
        if (!p) return
        e.preventDefault()
        const hit = hitLight(p)
        if (hit) {
            const L = lights[hit.index]
            selectLight(hit.index)
            lightDrag = {
                index: hit.index,
                mode: hit.mode,
                grabNu: p.nu - L.x,
                grabNv: p.nv - L.y,
                moved: false,
                orig: { x: L.x, y: L.y, r: L.r },
            }
            pendingLight = null
            try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            setStatus(hit.mode === 'move' ? '拖动光源中心：可以拖到画面外' : '拖动外圈调整光照范围')
            scheduleFrame()
            return
        }
        // 点空白处：拖出一个新光源（起点是中心，拖多远就是半径）
        selectedLight = -1
        lightDrag = null
        pendingLight = {
            x: p.nu, y: p.nv, r: 0,
            shape: lightShape, kind: lightKind, angle: lightAngle,
        }
        try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        updateLightUi()
        setStatus('拖出光照范围：起点是光源中心，松手放下')
        scheduleFrame()
    }

    function onLightMove(e) {
        const p = normFreeFromClient(e)
        if (!p) return
        if (lightDrag) {
            const L = lights[lightDrag.index]
            if (!L) return
            if (lightDrag.mode === 'move') {
                L.x = p.nu - lightDrag.grabNu
                L.y = p.nv - lightDrag.grabNv
            } else {
                L.r = clamp(lightMetrics(p, L).radius, 0.008, 4.0)
            }
            lightDrag.moved = true
            touched = true
            scheduleFrame()
            return
        }
        if (!pendingLight) return
        pendingLight.r = clamp(lightMetrics(p, pendingLight).radius, 0.008, 4.0)
        scheduleFrame()
    }

    function onLightUp(e) {
        if (lightDrag) {
            try { overlay.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            const moved = !!lightDrag.moved
            if (moved) touched = true
            lightDrag = null
            updateLightUi()
            scheduleFrame()
            if (moved) setStatus('已调整光源位置 / 范围')
            return
        }
        if (!pendingLight) return
        try { overlay.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        const L = pendingLight
        pendingLight = null
        if (L && L.r >= 0.02) {
            if (lights.length >= LIGHT_MAX) {
                info('最多 ' + LIGHT_MAX + ' 个光源，先点「清除光」或撤销一个')
            } else {
                lights.push({ x: L.x, y: L.y, r: L.r, shape: L.shape, kind: L.kind, angle: L.angle })
                selectedLight = lights.length - 1
                touched = true
                selectLight(selectedLight)
                setStatus('已加光源 ' + lights.length + ' / ' + LIGHT_MAX + ' · 拖中心可移出画面')
            }
        }
        updateLightUi()
        scheduleFrame()
    }

    function cancelLightDrag() {
        if (lightDrag && lights[lightDrag.index] && lightDrag.orig) {
            const L = lights[lightDrag.index]
            L.x = lightDrag.orig.x
            L.y = lightDrag.orig.y
            L.r = lightDrag.orig.r
        }
        lightDrag = null
        pendingLight = null
        touched = hasEffect() || maskPainted
        updateLightUi()
        scheduleFrame()
    }

    // ===== 减弱蒙版 =====
    // 蒙版和底图同比例（长边最多 MASK_MAX），只存透明度 = 「回到原图的比例」。
    // 每一笔往蒙版里写入一份固定的强度（默认 15%），所以：
    //   - 同一笔里反复经过同一处不叠加（笔刷覆盖取这一笔的最大值）；
    //   - 松开再涂一笔会继续累加（15% 涂 4 笔约 60%），涂满为止；
    //   - 不同区域天然可以有不同减弱量，不再被全局滑块一刀切。
    // 「强度」滑块只影响之后的新笔迹，已经涂好的部分保持原样。
    // 笔刷内圈实心、外圈线性羽化；「加强」是同一份强度往回减（线性擦除，不是乘性）。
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
        maskAlpha = new Uint8ClampedArray(w * h)
        maskBase = new Uint8ClampedArray(w * h)
        maskCov = new Uint8Array(w * h)
        maskImg = maskCtx.createImageData(w, h)
        maskPending = null
        maskNeedsFullUpload = true
        maskDirty = null
        return true
    }

    // 把一个笔刷点写进蒙版。覆盖取「这一笔内的最大值」，所以同一笔刷过同一处只算一次；
    // 数值上等于 maskBase 加上（加强则是减去）一份 strength × 覆盖。
    function applyMaskDab(mx, my, stroke, sign) {
        if (!maskAlpha || !(stroke.rad > 0)) return null
        if (stroke.mode === 'even') return evenMaskDab(mx, my, stroke)
        if (!maskBase || !maskCov) return null
        const rad = stroke.rad
        const inner = featherInner(rad, stroke.feather)
        const soft = Math.max(1e-4, rad - inner)
        const amount = clamp(stroke.strength == null ? 1 : stroke.strength, 0, 1) * 255
        if (!(amount > 0)) return null
        const r2 = rad * rad
        const x0 = Math.max(0, Math.floor(mx - rad))
        const x1 = Math.min(maskW - 1, Math.ceil(mx + rad))
        const y0 = Math.max(0, Math.floor(my - rad))
        const y1 = Math.min(maskH - 1, Math.ceil(my + rad))
        if (x1 < x0 || y1 < y0) return null
        for (let y = y0; y <= y1; y++) {
            const dy = y + 0.5 - my
            const dy2 = dy * dy
            if (dy2 >= r2) continue
            const half = Math.sqrt(r2 - dy2)
            const sx = Math.max(x0, Math.ceil(mx - half))
            const ex = Math.min(x1, Math.floor(mx + half))
            if (ex < sx) continue
            let p = y * maskW + sx
            for (let x = sx; x <= ex; x++, p++) {
                const dx = x + 0.5 - mx
                const dist = Math.sqrt(dx * dx + dy2)
                if (dist >= rad) continue
                const cov = dist <= inner ? 255 : (((1 - (dist - inner) / soft) * 255 + 0.5) | 0)
                if (cov <= maskCov[p]) continue
                maskCov[p] = cov
                const v = maskBase[p] + sign * amount * cov / 255
                maskAlpha[p] = v < 0 ? 0 : (v > 255 ? 255 : v)
            }
        }
        return { x0, y0, x1, y1 }
    }

    // 均匀：把这一块蒙版做一次局部平均，再按笔刷覆盖混回去。
    // 不同笔数 / 不同强度留下的高低差会变成一段平滑过渡；反复涂会越来越均匀。
    // 平均半径跟着笔刷走（约 35% 笔刷半径），所以大笔刷拉得更长、小笔刷只抹平细碎的分界。
    function evenMaskDab(mx, my, stroke) {
        const rad = stroke.rad
        if (!(rad > 0) || !maskAlpha) return null
        const inner = featherInner(rad, stroke.feather)
        const soft = Math.max(1e-4, rad - inner)
        const br = Math.max(1, Math.round(rad * EVEN_BLEND_RADIUS))
        const dx0 = Math.max(0, Math.floor(mx - rad))
        const dx1 = Math.min(maskW - 1, Math.ceil(mx + rad))
        const dy0 = Math.max(0, Math.floor(my - rad))
        const dy1 = Math.min(maskH - 1, Math.ceil(my + rad))
        if (dx1 < dx0 || dy1 < dy0) return null
        const bx0 = Math.max(0, dx0 - br)
        const bx1 = Math.min(maskW - 1, dx1 + br)
        const by0 = Math.max(0, dy0 - br)
        const by1 = Math.min(maskH - 1, dy1 + br)
        const bw = bx1 - bx0 + 1
        const bh = by1 - by0 + 1
        const a = scratchBuf(0, bw * bh)
        const b = scratchBuf(1, bw * bh)
        const win = br * 2 + 1
        // 横向滑动窗口平均
        for (let y = 0; y < bh; y++) {
            const row = (by0 + y) * maskW + bx0
            let sum = 0
            for (let k = -br; k <= br; k++) sum += maskAlpha[row + clampi(k, bw)]
            for (let x = 0; x < bw; x++) {
                a[y * bw + x] = sum / win
                sum += maskAlpha[row + clampi(x + 1 + br, bw)] - maskAlpha[row + clampi(x - br, bw)]
            }
        }
        // 纵向滑动窗口平均
        for (let x = 0; x < bw; x++) {
            let sum = 0
            for (let k = -br; k <= br; k++) sum += a[clampi(k, bh) * bw + x]
            for (let y = 0; y < bh; y++) {
                b[y * bw + x] = sum / win
                sum += a[clampi(y + 1 + br, bh) * bw + x] - a[clampi(y - br, bh) * bw + x]
            }
        }
        // 只改笔刷圈内：中心按 100% 混合，羽化段逐渐变弱
        for (let y = dy0; y <= dy1; y++) {
            const dy = y + 0.5 - my
            const dy2 = dy * dy
            if (dy2 >= rad * rad) continue
            const half = Math.sqrt(rad * rad - dy2)
            const sx = Math.max(dx0, Math.ceil(mx - half))
            const ex = Math.min(dx1, Math.floor(mx + half))
            if (ex < sx) continue
            const brow = (y - by0) * bw - bx0
            let p = y * maskW + sx
            for (let x = sx; x <= ex; x++, p++) {
                const dx = x + 0.5 - mx
                const dist = Math.sqrt(dx * dx + dy2)
                if (dist >= rad) continue
                const cov = dist <= inner ? 1 : 1 - (dist - inner) / soft
                if (!(cov > 0)) continue
                const target = b[brow + x]
                const w = cov * EVEN_BLEND_MIX
                maskAlpha[p] = maskAlpha[p] + (target - maskAlpha[p]) * w
            }
        }
        return { x0: dx0, y0: dy0, x1: dx1, y1: dy1 }
    }

    function clampi(v, n) { return v < 0 ? 0 : (v >= n ? n - 1 : v) }

    function scratchBuf(which, n) {
        let buf = which === 0 ? maskScratchA : maskScratchB
        if (!buf || buf.length < n) {
            buf = new Float32Array(n)
            if (which === 0) maskScratchA = buf
            else maskScratchB = buf
        }
        return buf
    }

    // 把 maskAlpha 的一块写回画布（纹理上传仍然读画布，导出也是同一张蒙版）
    function syncMaskRect(r) {
        if (!maskCtx || !maskImg || !maskAlpha || !r) return
        const x0 = clamp(Math.floor(r.x0), 0, maskW - 1)
        const y0 = clamp(Math.floor(r.y0), 0, maskH - 1)
        const x1 = clamp(Math.ceil(r.x1), 0, maskW - 1)
        const y1 = clamp(Math.ceil(r.y1), 0, maskH - 1)
        if (x1 < x0 || y1 < y0) return
        const d = maskImg.data
        for (let y = y0; y <= y1; y++) {
            let p = y * maskW + x0
            let o = p * 4 + 3
            for (let x = x0; x <= x1; x++, p++, o += 4) d[o] = maskAlpha[p]
        }
        maskCtx.putImageData(maskImg, 0, 0, x0, y0, x1 - x0 + 1, y1 - y0 + 1)
    }

    // 一次指针事件里可能落好几个笔刷点，结束时一次性写回画布
    function flushMaskPending() {
        if (!maskPending) return
        const r = maskPending
        maskPending = null
        syncMaskRect(r)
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
        const sign = maskStroke.mode === 'strengthen' ? -1 : 1
        const r = applyMaskDab(mx, my, maskStroke, sign)
        if (!r) return
        markMaskDirty(r.x0 - 2, r.y0 - 2, r.x1 + 2, r.y1 + 2)
        if (!maskPending) {
            maskPending = { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 }
        } else {
            if (r.x0 < maskPending.x0) maskPending.x0 = r.x0
            if (r.y0 < maskPending.y0) maskPending.y0 = r.y0
            if (r.x1 > maskPending.x1) maskPending.x1 = r.x1
            if (r.y1 > maskPending.y1) maskPending.y1 = r.y1
        }
    }

    function addMaskStrokePoint(mx, my) {
        if (!maskStroke) return
        maskStroke.points.push({ x: mx, y: my })
        applyMaskPoint(mx, my)
        maskLastPoint = { x: mx, y: my }
    }

    function effectiveMaskMode() {
        if (!maskMode) return null
        // 「均匀」不参与 Shift 反向：它只是在抹平过渡，反方向没有意义
        if (!shiftDown || maskMode === 'even') return maskMode
        return maskMode === 'weaken' ? 'strengthen' : 'weaken'
    }

    // 松开 Shift 时如果正在涂抹，保持这一笔开始时的方向，避免画到一半突然反转
    function beginMaskStroke(e) {
        if (!maskCtx || !maskMode) return false
        const p = normFromClient(e)
        if (!p) return false
        const mode = effectiveMaskMode()
        if (!mode) return false
        const strength = clamp(maskStrength, 0, 100) / 100
        if (mode !== 'even' && !(strength > 0)) {
            setStatus('减弱强度是 0：先把「强度」调大再涂抹')
            return false
        }
        e.preventDefault()
        maskPointerId = e.pointerId
        maskStroke = {
            mode,
            rad: Math.max(0.75, brushSize * 0.5 * maskScale()),
            feather: brushFeather,
            strength,
            points: [],
        }
        if (mode !== 'even') {
            // 这一笔从现在这张蒙版往上累加：笔内去重，笔与笔之间叠加
            maskBase.set(maskAlpha)
            maskCov.fill(0)
        }
        maskPending = null
        maskStrokes.push(maskStroke)
        if (maskStrokes.length > MASK_HISTORY_MAX) maskStrokes.shift()
        maskLastPoint = null
        addMaskStrokePoint(p.nu * maskW, p.nv * maskH)
        flushMaskPending()
        maskPainted = true
        touched = true
        updateMaskUi()
        try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        setStatus(mode === 'weaken'
            ? '减弱：涂抹处效果变弱（Shift 反向）'
            : (mode === 'even'
                ? '均匀：把涂抹处的高低差抹成平滑过渡'
                : '加强：涂回被减弱的区域（Shift 反向）'))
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
            flushMaskPending()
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
        flushMaskPending()
        scheduleFrame()
        return true
    }

    function endMaskStroke() {
        if (!maskStroke) return
        flushMaskPending()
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
        maskPending = null
        if (maskAlpha) maskAlpha.fill(0)
        if (maskCov) maskCov.fill(0)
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
        if (!maskAlpha) return
        maskAlpha.fill(0)
        maskCov.fill(0)
        for (const s of maskStrokes) {
            // 每一笔都从「落笔之前」的蒙版往上累加，重现当时的叠加顺序
            maskBase.set(maskAlpha)
            maskCov.fill(0)
            const sign = s.mode === 'strengthen' ? -1 : 1
            for (const pt of s.points) applyMaskDab(pt.x, pt.y, s, sign)
        }
        maskPending = null
        if (maskCtx && maskCanvas) maskCtx.clearRect(0, 0, maskW, maskH)
        syncMaskRect({ x0: 0, y0: 0, x1: maskW - 1, y1: maskH - 1 })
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
        if (maskStrengthEl) maskStrengthEl.value = String(Math.round(maskStrength))
        if (maskStrengthVal) maskStrengthVal.textContent = String(Math.round(maskStrength))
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
        if (evenBtn) {
            evenBtn.classList.toggle('on', maskMode === 'even')
            evenBtn.setAttribute('aria-pressed', maskMode === 'even' ? 'true' : 'false')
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
            } else if (maskMode === 'even') {
                maskHint.textContent = '均匀：把涂抹处的高低差抹成平滑过渡'
            } else if (maskPainted) {
                maskHint.textContent = '已涂抹 ' + maskStrokes.length + ' 笔减弱蒙版'
            } else {
                maskHint.textContent = '减弱蒙版：涂抹处效果变弱，边缘自动羽化'
            }
        }
    }

    function setMaskMode(mode) {
        if (!active) return
        const next = (mode === 'weaken' || mode === 'strengthen' || mode === 'even') ? mode : null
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
        } else if (next === 'even') {
            setStatus('均匀：涂抹处把蒙版的高低差抹成平滑过渡（E 关闭）')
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

    function setMaskStrength(v) {
        const next = clamp(Math.round(v), 0, 100)
        if (next === maskStrength) return
        maskStrength = next
        if (maskStrengthEl) maskStrengthEl.value = String(next)
        if (maskStrengthVal) maskStrengthVal.textContent = String(next)
        touched = hasEffect() || maskPainted
        scheduleFrame()
        setStatus('减弱强度 ' + next + '%' + (next === 100 ? '：涂抹处完全回到原图' : ''))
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
        } else if (lightDrag || pendingLight) {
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
        if (lightDrag || pendingLight) onLightUp(e)
    }

    function onOverlayLeave() {
        if (maskStroke || overlayPan || lightDrag || pendingLight) return
        if (maskMode && maskCursorNorm) {
            maskCursorNorm = null
            scheduleOverlay()
        }
    }

    function onOverlayWheel(e) {
        if (!active || !enabled) return
        e.preventDefault()
        e.stopPropagation()
        // 滚轮增量统一成按像素（按行 / 按页的设备也适用）
        let dy = e.deltaY
        if (e.deltaMode === 1) dy *= 16
        else if (e.deltaMode === 2) dy *= 400
        // Ctrl+滚轮调笔刷大小，和液化 / 磨皮保持一致；没有蒙版笔刷时仍用于缩放。
        if ((e.ctrlKey || e.metaKey) && maskMode) {
            const k = Math.max(-2, Math.min(2, -dy / 100))
            if (k) setBrushSize(brushSize * Math.pow(1.1, k))
            return
        }
        // 普通滚轮缩放画面；调色 / 蒙版画布跟着主界面几何一起更新
        if (hook && hook.zoomAt) {
            try { hook.zoomAt(dy < 0 ? 1.1 : 1 / 1.1, e.clientX, e.clientY) } catch (err) { /* 忽略 */ }
        }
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
        updateLightUi()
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
        selectedLight = -1
        lightKind = 0
        lightShape = 0
        lightAngle = 0
        lightEdge = 40
        maskMode = null
        maskView = false
        maskStrength = 15
        maskCursorNorm = null
        maskPointerId = null
        overlayPan = null
        clearMaskPixels()
        syncUi()
        touched = false
        updateLightUi()
        updateOverlayState()
        syncOverlayGeometry()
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
        selectedLight = -1
        lightKind = 0
        lightShape = 0
        lightAngle = 0
        lightEdge = 40
        lightStrength = 45
        lightTemp = 10
        maskMode = null
        maskView = false
        maskPainted = false
        maskStrength = 15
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
        selectedLight = -1
        lights = []
        lightKind = 0
        lightShape = 0
        lightAngle = 0
        lightEdge = 40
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
        maskAlpha = null
        maskImg = null
        maskBase = null
        maskCov = null
        maskPending = null
        maskScratchA = null
        maskScratchB = null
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
        lightStrengthEl = el('grade-light-strength')
        lightStrengthVal = el('grade-light-strength-val')
        lightTempEl = el('grade-light-temp')
        lightTempVal = el('grade-light-temp-val')
        lightKindEl = el('grade-light-kind')
        lightShapeEl = el('grade-light-shape')
        lightEdgeEl = el('grade-light-edge')
        lightEdgeVal = el('grade-light-edge-val')
        lightAngleEl = el('grade-light-angle')
        lightAngleVal = el('grade-light-angle-val')
        weakenBtn = el('grade-weaken')
        strengthenBtn = el('grade-strengthen')
        evenBtn = el('grade-even')
        maskRow = el('grade-mask-row')
        maskHint = el('grade-mask-hint')
        maskViewBtn = el('grade-mask-view')
        maskUndoBtn = el('grade-mask-undo')
        maskClearBtn = el('grade-mask-clear')
        brushSizeEl = el('grade-mask-size')
        brushSizeVal = el('grade-mask-size-val')
        brushFeatherEl = el('grade-mask-feather')
        brushFeatherVal = el('grade-mask-feather-val')
        maskStrengthEl = el('grade-mask-strength')
        maskStrengthVal = el('grade-mask-strength-val')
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
        if (evenBtn) {
            evenBtn.addEventListener('click', () => setMaskMode(maskMode === 'even' ? null : 'even'))
            evenBtn.addEventListener('mousedown', (e) => e.preventDefault())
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
        if (maskStrengthEl) {
            const sync = () => setMaskStrength(parseFloat(maskStrengthEl.value) || 0)
            maskStrengthEl.addEventListener('input', sync)
            maskStrengthEl.addEventListener('change', sync)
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
        if (lightKindEl) {
            lightKindEl.addEventListener('change', () => setLightKind(parseFloat(lightKindEl.value) || 0))
        }
        if (lightShapeEl) {
            lightShapeEl.addEventListener('change', () => setLightShape(parseFloat(lightShapeEl.value) || 0))
        }
        if (lightEdgeEl) {
            const sync = () => setLightEdge(parseFloat(lightEdgeEl.value) || 0)
            lightEdgeEl.addEventListener('input', sync)
            lightEdgeEl.addEventListener('change', sync)
        }
        if (lightAngleEl) {
            const sync = () => setLightAngle(parseFloat(lightAngleEl.value) || 0)
            lightAngleEl.addEventListener('input', sync)
            lightAngleEl.addEventListener('change', sync)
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
            if (e.code === 'KeyE' && !cmd && !e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                setMaskMode(maskMode === 'even' ? null : 'even')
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
                    cancelLightDrag()
                    setStatus('已取消本次光源调整')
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
            if (lightDrag || pendingLight) cancelLightDrag()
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
            lightKind, lightShape, lightAngle, lightEdge, selectedLight,
            lights: lights.map((L) => ({ ...L })),
            pendingLight: pendingLight ? { ...pendingLight } : null,
            maskMode, maskView, maskPainted, maskStrength,
            maskStrokes: maskStrokes.length,
            maskSize: [maskW, maskH],
            brushSize, brushFeather,
            maskReady: !!(gl && gl.maskReady && gl.maskReady()),
        }
    }

    // 调试用：读取蒙版在归一化坐标处的透明度（0..255），确认叠加 / 均匀是否生效
    function maskAlphaAt(nx, ny) {
        if (!maskAlpha || !maskW || !maskH) return 0
        const x = clamp(Math.round(nx * maskW), 0, maskW - 1)
        const y = clamp(Math.round(ny * maskH), 0, maskH - 1)
        return maskAlpha[y * maskW + x]
    }

    root.Grade = {
        init, start, exit, requestExit, paintResults,
        isActive, isBusy, hasUnsaved, hasEffect,
        markSaved, markCommitted, resetCommitted,
        setEnabled, showBar, sync, debugState, maskAlphaAt,
    }
})(typeof self !== 'undefined' ? self : this)
