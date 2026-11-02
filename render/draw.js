// 标注模块（浏览器端，独立于 renderer.js）
//
// 负责标注模式的全部交互：左上角操作条（「设置」面板里的笔画颜色 / 线条粗细 / 字号、
// 文字输入与文字颜色、回退 / 清除 / 保存 / 退出）、标注画布上的自由笔画与文字放置、
// 退出时清空标注并整屏重绘，以及参数记忆。标注数据也保存在本模块内，renderer 不再持有相关状态：
//   { type: 'line', color, width, points: [{x, y}] }
//   { type: 'rect', color, width, x1, y1, x2, y2 }      // 外接矩形的对角点
//   { type: 'ellipse', color, width, x1, y1, x2, y2 }   // 外接矩形内切椭圆
//   { type: 'segment', color, width, x1, y1, x2, y2 }   // 直线：起点到终点
//   { type: 'arrow', color, width, x1, y1, x2, y2 }     // 箭头：起点（箭尾）指向终点（箭头）
//   { type: 'text', x, y, text, color, size }            // color 为文字颜色，与笔画颜色互相独立
// 坐标为标注画布坐标，标注画布与视口等大，因此也就是视口坐标。
//
// 交互约定：
//   - 只有「按住鼠标」时才画：pointerdown 建一笔，pointerup / pointercancel /
//     lostpointercapture 立即结束；用指针捕获，拖到画布外（甚至窗口外）也能连续画完这一笔。
//   - 工具：自由绘制（默认）/ 方框 / 圆形 / 直线 / 箭头。点工具按钮切换，再点一次回到自由绘制；
//     方框与圆形是按住拖动、以外接矩形为准，按住 Shift 约束为正方形 / 正圆；
//     直线与箭头是按住拖动、从起点连到当前点，按住 Shift 约束为水平 / 垂直 / 45°，
//     随手拖出的近水平、近垂直线段会自动吸附成水平 / 垂直线（画横线用）。
//   - 只响应左键，右键留给菜单。
//   - 文字输入框有内容时，点击画面即按当前字号与「文字颜色」放置文字，放完清空输入框回到自由绘制。
//     文字颜色是输入框后面的取色器，与笔画颜色互相独立。
//   - 「回退」撤销最后一次标注（笔画 / 方框 / 圆形 / 直线 / 箭头 / 文字），可连续撤销；没有标注时按钮置灰。
//   - 退出模式会丢弃当前标注（需要保留请先「保存画面为图片」）。
//     截屏后自动打开的这个窗口例外：直接关闭窗口会把标注写回截图并更新剪贴板。
//
// 对外只暴露 Draw：
//   Draw.init({ info, render, saveScreen, viewW, viewH })
//     info       状态栏 / toast 提示回调
//     render     按当前模式整屏重绘（退出时清掉画面上的残留）
//     saveScreen 「保存画面为图片」回调（涉及保存对话框，实现留在 renderer）
//     viewW/viewH 视口尺寸
//   Draw.toggle()      开关标注（右键菜单项）
//   Draw.isActive()    是否处于标注（renderer 用它屏蔽原图拖拽平移）
//   Draw.resize()      视口尺寸变化后重设标注画布（renderer 在 render / resize 时调用）
//   Draw.paint(ctx)    把标注画到任意 2D 上下文（「保存画面」与屏幕共用同一套绘制）
//   Draw.reset()       退出标注并清空
(function (root) {
    'use strict'

    const CFG_KEY = 'picsee.draw-cfg'
    const COLOR_DEF = '#ff1a00'
    const WIDTH_MIN = 1, WIDTH_MAX = 50, WIDTH_DEF = 3
    const SIZE_MIN = 8, SIZE_MAX = 120, SIZE_DEF = 24
    const FONT_FAMILY = '"Microsoft YaHei", "Segoe UI", sans-serif'

    let hook = null
    let canvas = null
    let bar = null
    let menuItem = null
    let colorEl = null
    let widthEl = null
    let fontEl = null
    let textColorEl = null
    let textEl = null
    let undoEl = null
    let setEl = null
    let panelEl = null
    let rectEl = null
    let ellipseEl = null
    let segmentEl = null
    let arrowEl = null

    let active = false
    // 内容编辑模式下三个子模块同时保持运行，只有当前子模式接收指针事件；
    // enabled 与 active 分离，切换子模式不会清空标注
    let enabled = false
    let strokes = []
    let curStroke = null
    // 当前绘制工具：line=自由绘制（默认）、rect=方框、ellipse=圆形、segment=直线、arrow=箭头
    let tool = 'line'

    const info = (msg) => { if (hook && hook.info) hook.info(msg) }
    const viewW = () => (hook && hook.viewW ? hook.viewW() : 0)
    const viewH = () => (hook && hook.viewH ? hook.viewH() : 0)

    // ===== 样式：颜色 / 粗细 / 字号 =====
    function clampNum(v, lo, hi, def) {
        const n = Math.round(Number(v))
        return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def
    }
    // 取当前样式，顺带夹取非法输入（防止手动输入 0 或超大值）
    // 文字颜色单独一项：文字不一定要和笔画同色，例如红圈里写白色说明
    function style() {
        return {
            color: /^#[0-9a-f]{6}$/i.test(colorEl.value) ? colorEl.value : COLOR_DEF,
            textColor: /^#[0-9a-f]{6}$/i.test(textColorEl.value) ? textColorEl.value : COLOR_DEF,
            width: clampNum(widthEl.value, WIDTH_MIN, WIDTH_MAX, WIDTH_DEF),
            size: clampNum(fontEl.value, SIZE_MIN, SIZE_MAX, SIZE_DEF),
        }
    }
    // 参数写入 localStorage，下次启动直接沿用（与图标生成同一套做法）
    function saveCfg() {
        try {
            localStorage.setItem(CFG_KEY, JSON.stringify(style()))
        } catch (e) { /* localStorage 不可用则忽略 */ }
    }
    function loadCfg() {
        try {
            const o = JSON.parse(localStorage.getItem(CFG_KEY) || 'null')
            if (!o) return
            if (/^#[0-9a-f]{6}$/i.test(o.color || '')) colorEl.value = o.color
            // 旧配置没有文字颜色：沿用现在的笔画颜色，保持原来「文字与笔画同色」的效果
            if (/^#[0-9a-f]{6}$/i.test(o.textColor || '')) textColorEl.value = o.textColor
            else if (/^#[0-9a-f]{6}$/i.test(o.color || '')) textColorEl.value = o.color
            if (isFinite(o.width)) widthEl.value = o.width
            if (isFinite(o.size)) fontEl.value = o.size
        } catch (e) { /* 配置损坏则用默认值 */ }
    }

    // ===== 绘制 =====
    // 箭头头部：从箭头尖往回画两条斜边。长度随线宽变化，短箭头时按线段长度收一收，
    // 避免头比箭身还长；夹角约 26°，和常见截图标注工具的箭头接近。
    function drawArrowHead(ctx, st) {
        const dx = st.x2 - st.x1
        const dy = st.y2 - st.y1
        const len = Math.sqrt(dx * dx + dy * dy)
        if (len < 1) return
        const head = Math.min(Math.max(10, st.width * 4), len * 0.6)
        const angle = Math.atan2(dy, dx)
        const spread = Math.PI / 7
        ctx.beginPath()
        ctx.moveTo(st.x2, st.y2)
        ctx.lineTo(st.x2 - Math.cos(angle - spread) * head, st.y2 - Math.sin(angle - spread) * head)
        ctx.moveTo(st.x2, st.y2)
        ctx.lineTo(st.x2 - Math.cos(angle + spread) * head, st.y2 - Math.sin(angle + spread) * head)
        ctx.stroke()
    }

    // 画一个标注元素：line 为自由笔画，rect / ellipse 为拖出的方框 / 圆形，
    // segment / arrow 为拖出的直线 / 箭头，text 为文字。
    // 标注画布、缓存层与「保存画面」共用，保证屏幕上看到的与导出的完全一致。
    function drawAnnotation(ctx, st) {
        ctx.save()
        if (st.type === 'text') {
            ctx.fillStyle = st.color
            ctx.font = st.size + 'px ' + FONT_FAMILY
            ctx.textAlign = 'left'
            ctx.textBaseline = 'top'
            ctx.fillText(st.text, st.x, st.y)
        } else if (st.type === 'rect' || st.type === 'ellipse') {
            // 按住点与拖动到的点就是外接矩形的对角点，方向不限
            const x1 = Math.min(st.x1, st.x2), y1 = Math.min(st.y1, st.y2)
            const w = Math.abs(st.x2 - st.x1), h = Math.abs(st.y2 - st.y1)
            ctx.strokeStyle = st.color
            ctx.lineWidth = st.width
            ctx.lineJoin = 'miter'
            ctx.beginPath()
            if (st.type === 'rect') {
                ctx.rect(x1, y1, w, h)
            } else {
                // 拖出的矩形内切椭圆；按住 Shift 拖成正方形时就是正圆
                ctx.ellipse(x1 + w / 2, y1 + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2)
            }
            ctx.stroke()
        } else if (st.type === 'segment' || st.type === 'arrow') {
            // 直线 / 箭头：起点直接连到终点（Shift 已在交互时约束好方向）
            ctx.strokeStyle = st.color
            ctx.lineWidth = st.width
            ctx.lineCap = 'round'
            ctx.lineJoin = 'round'
            ctx.beginPath()
            ctx.moveTo(st.x1, st.y1)
            ctx.lineTo(st.x2, st.y2)
            ctx.stroke()
            if (st.type === 'arrow') drawArrowHead(ctx, st)
        } else {
            const pts = st.points
            ctx.strokeStyle = st.color
            ctx.lineWidth = st.width
            ctx.lineCap = 'round'
            ctx.lineJoin = 'round'
            if (pts.length === 1) {
                // 单击（没有移动）：画一个圆点，避免「点了没痕迹」
                ctx.fillStyle = st.color
                ctx.beginPath()
                ctx.arc(pts[0].x, pts[0].y, Math.max(st.width / 2, 0.5), 0, Math.PI * 2)
                ctx.fill()
            } else if (pts.length === 2) {
                ctx.beginPath()
                ctx.moveTo(pts[0].x, pts[0].y)
                ctx.lineTo(pts[1].x, pts[1].y)
                ctx.stroke()
            } else {
                // 中点二次贝塞尔：以采样点为控制点、相邻点的中点为曲线端点，
                // 把折线段变成连续圆滑的曲线，鼠标抖动不会再画成锯齿状折线。
                // 曲线只做微小内切（不偏离鼠标轨迹），首尾点保持不变。
                ctx.beginPath()
                ctx.moveTo(pts[0].x, pts[0].y)
                for (let i = 1; i < pts.length - 1; i++) {
                    const p = pts[i]
                    const q = pts[i + 1]
                    ctx.quadraticCurveTo(p.x, p.y, (p.x + q.x) / 2, (p.y + q.y) / 2)
                }
                const last = pts[pts.length - 1]
                ctx.lineTo(last.x, last.y)
                ctx.stroke()
            }
        }
        ctx.restore()
    }

    // ===== 已完成笔画的缓存层 =====
    // 绘制过程中每帧只需「贴缓存 + 重画当前这一笔」，不必把所有笔画从头重画，
    // 标注很多时也能保持跟手。
    let cache = null
    function cacheReady() {
        return !!(cache && cache.width > 0 && cache.height > 0 &&
            cache.width === canvas.width && cache.height === canvas.height)
    }
    function rebuildCache() {
        if (!cache) cache = document.createElement('canvas')
        cache.width = canvas.width
        cache.height = canvas.height
        const cctx = cache.getContext('2d')
        for (const st of strokes) {
            if (st !== curStroke) drawAnnotation(cctx, st)
        }
    }
    // 一笔画完 / 一段文字放下后立刻烘焙进缓存（当前笔画仍在画时不能烘）
    function bake(st) {
        if (!cacheReady()) return
        drawAnnotation(cache.getContext('2d'), st)
    }

    function redraw() {
        const ctx = canvas.getContext('2d')
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        if (cacheReady()) {
            ctx.drawImage(cache, 0, 0)
            if (curStroke) drawAnnotation(ctx, curStroke)
        } else {
            // 缓存尺寸对不上（理论上不会发生）：退回全量绘制，保证画面正确
            for (const st of strokes) drawAnnotation(ctx, st)
        }
        updateUndo()
    }

    // 每帧最多重绘一次：高频 pointermove / 合并事件不会重复清画布
    let framePending = false
    function scheduleDraw() {
        if (framePending) return
        framePending = true
        requestAnimationFrame(() => {
            framePending = false
            redraw()
        })
    }

    // 没有标注时「回退」置灰，避免点了没反应
    function updateUndo() {
        if (undoEl) undoEl.disabled = !strokes.length
    }

    // 供「保存画面」合成：把标注画到离屏 canvas（坐标系与标注画布一致）
    function paint(ctx) {
        for (const st of strokes) drawAnnotation(ctx, st)
    }

    // 视口尺寸变化：重设画布尺寸（会自动清空）后按当前标注重画一遍
    function resize() {
        if (!canvas) return
        canvas.width = viewW()
        canvas.height = viewH()
        rebuildCache()
        redraw()
    }

    // ===== 标注交互 =====
    function strokePoint(e) {
        const r = canvas.getBoundingClientRect()
        return { x: e.clientX - r.left, y: e.clientY - r.top }
    }

    function onPointerDown(e) {
        if (!active || !enabled) return
        // 只响应左键：右键要留给菜单，否则会顺手画出一个小点
        if (e.button !== 0) return
        const p = strokePoint(e)
        const s = style()
        const text = textEl.value.trim()
        if (text) {
            // 输入框有内容时，点击画面即把文字放到该处；文字颜色用输入框后面的取色器
            const st = { type: 'text', x: p.x, y: p.y, text, color: s.textColor, size: s.size }
            strokes.push(st)
            textEl.value = ''
            bake(st)
            redraw()
            e.preventDefault()
            return
        }
        // 自由绘制从起点记一个点（避免单击无痕迹）；方框 / 圆形 / 直线记录起点，拖动时更新终点
        if (tool === 'line') {
            curStroke = { type: 'line', color: s.color, width: s.width, points: [p] }
        } else {
            curStroke = { type: tool, color: s.color, width: s.width, x1: p.x, y1: p.y, x2: p.x, y2: p.y }
        }
        strokes.push(curStroke)
        try { canvas.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        scheduleDraw()
        e.preventDefault()
    }

    // 起点 + 终点结构的标注（方框 / 圆形 / 直线 / 箭头），文字与自由笔画没有这些字段
    function isShape(st) {
        return st.type === 'rect' || st.type === 'ellipse' || st.type === 'segment' || st.type === 'arrow'
    }

    // 方框 / 圆形：把指针位置写成外接矩形的另一个角；按住 Shift 约束成正方形 / 正圆
    function shapeTo(st, e) {
        if (st.type === 'segment' || st.type === 'arrow') {
            segmentTo(st, e)
            return
        }
        const r = canvas.getBoundingClientRect()
        let x = e.clientX - r.left
        let y = e.clientY - r.top
        if (e.shiftKey) {
            const dx = x - st.x1, dy = y - st.y1
            const d = Math.max(Math.abs(dx), Math.abs(dy))
            x = st.x1 + (dx < 0 ? -d : d)
            y = st.y1 + (dy < 0 ? -d : d)
        }
        st.x2 = x
        st.y2 = y
    }

    // 直线 / 箭头：终点跟随指针。按住 Shift 吸附到 45° 的整数倍（水平 / 垂直 / 斜线）；
    // 不按 Shift 时，近水平 / 近垂直的拖动也吸附成水平 / 垂直，方便当横线用。
    function segmentTo(st, e) {
        const r = canvas.getBoundingClientRect()
        let dx = e.clientX - r.left - st.x1
        let dy = e.clientY - r.top - st.y1
        const len = Math.sqrt(dx * dx + dy * dy)
        if (e.shiftKey) {
            const step = Math.PI / 4
            const a = Math.round(Math.atan2(dy, dx) / step) * step
            dx = Math.cos(a) * len
            dy = Math.sin(a) * len
        } else if (Math.abs(dy) <= Math.max(3, Math.abs(dx) * 0.04)) {
            dy = 0
        } else if (Math.abs(dx) <= Math.max(3, Math.abs(dy) * 0.04)) {
            dx = 0
        }
        st.x2 = st.x1 + dx
        st.y2 = st.y1 + dy
    }

    function onPointerMove(e) {
        if (!active || !enabled || !curStroke) return
        // 浏览器会把一帧内的多次移动合并成一个 pointermove；取回合并前的中间点，
        // 快速划动时轨迹才连续，不会出现大段直线（旧实现只用最后一个点）。
        let evs = [e]
        if (typeof e.getCoalescedEvents === 'function') {
            const list = e.getCoalescedEvents()
            if (list && list.length) evs = list
        }
        if (curStroke.type === 'line') {
            const r = canvas.getBoundingClientRect()
            const pts = curStroke.points
            for (const ce of evs) {
                const x = ce.clientX - r.left
                const y = ce.clientY - r.top
                const last = pts[pts.length - 1]
                // 完全重合的点没有信息量，丢掉以免出现退化的曲线段
                if (last && Math.abs(last.x - x) < 0.01 && Math.abs(last.y - y) < 0.01) continue
                pts.push({ x, y })
            }
        } else {
            // 方框 / 圆形只需要最新位置
            shapeTo(curStroke, evs[evs.length - 1])
        }
        // 每帧只重绘一次，高频采样不会重复清画布
        scheduleDraw()
    }

    function endStroke(e) {
        const st = curStroke
        if (!st) return
        curStroke = null
        // 松开处可能比最后一次 move 更远，补一次坐标，方框 / 圆形 / 直线 / 箭头才贴合指针
        if (isShape(st) && e && e.clientX !== undefined) {
            shapeTo(st, e)
        }
        // 方框 / 圆形 / 直线 / 箭头只点了一下（没有拖开）就不留空标注，否则「回退」会撤销一个看不见的东西
        const isEmptyShape = isShape(st) &&
            Math.abs(st.x2 - st.x1) < 2 && Math.abs(st.y2 - st.y1) < 2
        if (isEmptyShape) {
            const i = strokes.indexOf(st)
            if (i >= 0) strokes.splice(i, 1)
        } else {
            // 这一笔完成了：烘焙进缓存层，之后每帧只需贴缓存 + 重画正在画的一笔
            bake(st)
        }
        redraw()
        if (e && e.pointerId !== undefined) {
            try { canvas.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        }
    }

    // ===== 设置面板 =====
    // 颜色 / 线条粗细 / 文字字号平时收起，点「设置」展开；再次点「设置」或点面板外收起，
    // 这样操作条只有按钮，不会占满画面上方、也不与提示信息抢位置。
    function showPanel(on) {
        if (!panelEl || !setEl) return
        panelEl.classList.toggle('hidden', !on)
        setEl.classList.toggle('on', !!on)
    }
    function togglePanel() {
        showPanel(panelEl.classList.contains('hidden'))
    }
    function onDocPointerDown(e) {
        if (!panelEl || panelEl.classList.contains('hidden')) return
        if (panelEl.contains(e.target) || setEl.contains(e.target)) return
        showPanel(false)
    }

    // ===== 绘制工具（自由绘制 / 方框 / 圆形 / 直线 / 箭头）=====
    // 点工具按钮切到该工具，再点一次回到自由绘制；当前工具高亮，同一时间只有一个。
    function updateTools() {
        if (rectEl) rectEl.classList.toggle('on', tool === 'rect')
        if (ellipseEl) ellipseEl.classList.toggle('on', tool === 'ellipse')
        if (segmentEl) segmentEl.classList.toggle('on', tool === 'segment')
        if (arrowEl) arrowEl.classList.toggle('on', tool === 'arrow')
    }
    function chooseTool(t) {
        if (!active) return
        tool = (tool === t) ? 'line' : t
        updateTools()
    }

    // ===== 模式开关 =====
    // 操作条居中显示；窗口宽度不足时请求主进程加宽（与添加水印操作条同一套逻辑），
    // 不改变窗口高度，进入模式时窗口尺寸保持不变。
    function fitBar() {
        if (!active || !bar || !hook) return
        const prevWidth = bar.style.width
        const prevMax = bar.style.maxWidth
        bar.style.width = 'max-content'
        bar.style.maxWidth = 'none'
        const need = Math.ceil(bar.getBoundingClientRect().width) + 20
        bar.style.width = prevWidth
        bar.style.maxWidth = prevMax
        const avail = document.documentElement.clientWidth || window.innerWidth
        if (need > avail && hook.widenWindow) hook.widenWindow(need)
    }
    function start() {
        if (active) return
        active = true
        enabled = true
        tool = 'line'
        updateTools()
        canvas.style.pointerEvents = 'auto'
        bar.classList.remove('hidden')
        showPanel(false)
        // 等浏览器完成布局后再量操作条自然宽度
        if (window.requestAnimationFrame) window.requestAnimationFrame(fitBar)
        else setTimeout(fitBar, 0)
    }

    // 切换子模式时只开关指针事件，不清空标注（标注数据继续留在画布上）
    function setEnabled(on) {
        const next = !!on
        if (enabled === next) return
        if (!next && curStroke) endStroke(null)
        enabled = next
        if (canvas) canvas.style.pointerEvents = (active && enabled) ? 'auto' : 'none'
    }
    function showBar(on) {
        if (!bar) return
        bar.classList.toggle('hidden', !on)
        if (!on) showPanel(false)
    }

    // 退出：清空笔画、重置画布尺寸（彻底丢弃旧像素），再让宿主整屏重绘，
    // 避免退出后线条 / 半截笔画残留在画面上形成脏数据。
    // silent=true 时由内容编辑模式统一提示 / 重绘。
    function exit(silent) {
        if (!active) return
        active = false
        enabled = false
        curStroke = null
        strokes = []
        tool = 'line'
        updateTools()
        textEl.value = ''
        canvas.style.pointerEvents = 'none'
        resize()
        bar.classList.add('hidden')
        showPanel(false)
        if (!silent) {
            if (hook && hook.render) hook.render()
            info('已退出标注模式，标注已清除')
        }
    }

    function toggle() {
        if (active) exit()
        else start()
    }

    function clean() {
        if (!strokes.length) return
        strokes = []
        rebuildCache()
        redraw()
    }

    // 回退：撤销最后一次标注（笔画 / 方框 / 圆形 / 直线 / 箭头 / 文字），可连续回退
    function undo() {
        if (!strokes.length) return
        strokes.pop()
        rebuildCache()
        redraw()
    }

    // Ctrl+Z 撤销最后一笔。参数数字框里的 Ctrl+Z 也撤销标注；
    // 文字输入框（draw-text）保留浏览器自己的文字撤销。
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
        if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.code !== 'KeyZ') return
        if (isTextInput()) return
        e.preventDefault()
        e.stopPropagation()
        undo()
    }

    function isActive() { return active }
    // 是否有标注内容（截屏标注窗口关闭前据此判断是否需要保存并更新剪贴板）
    function hasStrokes() { return strokes.length > 0 }

    // ===== 初始化 =====
    function init(h) {
        hook = h || {}
        canvas = document.getElementById('annot-canvas')
        bar = document.getElementById('draw-bar')
        menuItem = document.querySelector('#ctxmenu .cm-item[data-cmd="drawline"]')
        colorEl = document.getElementById('draw-color')
        widthEl = document.getElementById('draw-width')
        fontEl = document.getElementById('draw-font')
        textEl = document.getElementById('draw-text')
        textColorEl = document.getElementById('draw-text-color')
        undoEl = document.getElementById('draw-undo')
        setEl = document.getElementById('draw-set')
        panelEl = document.getElementById('draw-set-panel')
        rectEl = document.getElementById('draw-rect')
        ellipseEl = document.getElementById('draw-ellipse')
        segmentEl = document.getElementById('draw-line')
        arrowEl = document.getElementById('draw-arrow')

        loadCfg()
        ;[colorEl, widthEl, fontEl, textColorEl].forEach((el) => {
            el.addEventListener('change', () => {
                const s = style()
                colorEl.value = s.color
                widthEl.value = s.width
                fontEl.value = s.size
                textColorEl.value = s.textColor
                saveCfg()
            })
        })

        canvas.addEventListener('pointerdown', onPointerDown)
        canvas.addEventListener('pointermove', onPointerMove)
        canvas.addEventListener('pointerup', endStroke)
        canvas.addEventListener('pointercancel', endStroke)
        canvas.addEventListener('lostpointercapture', () => endStroke(null))

        document.getElementById('draw-undo').addEventListener('click', undo)
        document.getElementById('draw-clear').addEventListener('click', clean)
        // 保存 / 退出按钮已移到内容编辑统一操作条（render/edit.js），这里不再绑定
        setEl.addEventListener('click', togglePanel)
        rectEl.addEventListener('click', () => chooseTool('rect'))
        ellipseEl.addEventListener('click', () => chooseTool('ellipse'))
        segmentEl.addEventListener('click', () => chooseTool('segment'))
        arrowEl.addEventListener('click', () => chooseTool('arrow'))
        document.addEventListener('pointerdown', onDocPointerDown)
        window.addEventListener('keydown', onKeyDown, true)

        updateTools()
        updateUndo()
    }

    root.Draw = { init, start, toggle, isActive, hasStrokes, resize, paint, setEnabled, showBar, exit, reset: exit }
})(typeof self !== 'undefined' ? self : this)
