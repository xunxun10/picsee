// 标记绘图模块（浏览器端，独立于 renderer.js）
//
// 负责标记绘图模式的全部交互：左上角操作条（「设置」面板里的颜色 / 线条粗细 / 字号、
// 文字输入、回退 / 清除 / 保存 / 退出）、标注画布上的自由笔画与文字放置、
// 退出时清空标注并整屏重绘，以及参数记忆。标注数据也保存在本模块内，renderer 不再持有相关状态：
//   { type: 'line', color, width, points: [{x, y}] }
//   { type: 'text', x, y, text, color, size }
// 坐标为标注画布坐标，标注画布与视口等大，因此也就是视口坐标。
//
// 交互约定：
//   - 只有「按住鼠标」时才画：pointerdown 建一笔，pointerup / pointercancel /
//     lostpointercapture 立即结束；用指针捕获，拖到画布外（甚至窗口外）也能连续画完这一笔。
//   - 只响应左键，右键留给菜单。
//   - 文字输入框有内容时，点击画面即按当前颜色/字号放置文字，放完清空输入框回到自由绘制。
//   - 「回退」撤销最后一次标注（一笔线条或一段文字），可连续撤销；没有标注时按钮置灰。
//   - 退出模式会丢弃当前标注（需要保留请先「保存画面为图片」）。
//
// 对外只暴露 Draw：
//   Draw.init({ info, render, saveScreen, viewW, viewH })
//     info       状态栏 / toast 提示回调
//     render     按当前模式整屏重绘（退出时清掉画面上的残留）
//     saveScreen 「保存画面为图片」回调（涉及保存对话框，实现留在 renderer）
//     viewW/viewH 视口尺寸
//   Draw.toggle()      开关标记绘图（右键菜单项）
//   Draw.isActive()    是否处于标记绘图（renderer 用它屏蔽原图拖拽平移）
//   Draw.resize()      视口尺寸变化后重设标注画布（renderer 在 render / resize 时调用）
//   Draw.paint(ctx)    把标注画到任意 2D 上下文（「保存画面」与屏幕共用同一套绘制）
//   Draw.reset()       退出标记绘图并清空
(function (root) {
    'use strict'

    const CFG_KEY = 'picsee.draw-cfg'
    const COLOR_DEF = '#ff1a00'
    const WIDTH_MIN = 1, WIDTH_MAX = 50, WIDTH_DEF = 5
    const SIZE_MIN = 8, SIZE_MAX = 120, SIZE_DEF = 24
    const FONT_FAMILY = '"Microsoft YaHei", "Segoe UI", sans-serif'

    let hook = null
    let canvas = null
    let bar = null
    let menuItem = null
    let colorEl = null
    let widthEl = null
    let fontEl = null
    let textEl = null
    let undoEl = null
    let setEl = null
    let panelEl = null

    let active = false
    let strokes = []
    let curStroke = null

    const info = (msg) => { if (hook && hook.info) hook.info(msg) }
    const viewW = () => (hook && hook.viewW ? hook.viewW() : 0)
    const viewH = () => (hook && hook.viewH ? hook.viewH() : 0)

    // ===== 样式：颜色 / 粗细 / 字号 =====
    function clampNum(v, lo, hi, def) {
        const n = Math.round(Number(v))
        return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def
    }
    // 取当前样式，顺带夹取非法输入（防止手动输入 0 或超大值）
    function style() {
        return {
            color: /^#[0-9a-f]{6}$/i.test(colorEl.value) ? colorEl.value : COLOR_DEF,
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
            if (isFinite(o.width)) widthEl.value = o.width
            if (isFinite(o.size)) fontEl.value = o.size
        } catch (e) { /* 配置损坏则用默认值 */ }
    }

    // ===== 绘制 =====
    // 画一个标注元素：line 为自由笔画，text 为文字。标注画布与「保存画面」共用，
    // 保证屏幕上看到的与导出的完全一致。
    function drawAnnotation(ctx, st) {
        ctx.save()
        if (st.type === 'text') {
            ctx.fillStyle = st.color
            ctx.font = st.size + 'px ' + FONT_FAMILY
            ctx.textAlign = 'left'
            ctx.textBaseline = 'top'
            ctx.fillText(st.text, st.x, st.y)
        } else {
            ctx.strokeStyle = st.color
            ctx.lineWidth = st.width
            ctx.lineCap = 'round'
            ctx.lineJoin = 'round'
            ctx.beginPath()
            for (let i = 0; i < st.points.length; i++) {
                const p = st.points[i]
                if (i === 0) ctx.moveTo(p.x, p.y)
                else ctx.lineTo(p.x, p.y)
            }
            ctx.stroke()
        }
        ctx.restore()
    }

    function redraw() {
        const ctx = canvas.getContext('2d')
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        for (const st of strokes) drawAnnotation(ctx, st)
        updateUndo()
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
        redraw()
    }

    // ===== 标注交互 =====
    function strokePoint(e) {
        const r = canvas.getBoundingClientRect()
        return { x: e.clientX - r.left, y: e.clientY - r.top }
    }

    function onPointerDown(e) {
        if (!active) return
        // 只响应左键：右键要留给菜单，否则会顺手画出一个小点
        if (e.button !== 0) return
        const p = strokePoint(e)
        const s = style()
        const text = textEl.value.trim()
        if (text) {
            // 输入框有内容时，点击画面即把文字放到该处；放完清空输入框，回到自由绘制
            strokes.push({ type: 'text', x: p.x, y: p.y, text, color: s.color, size: s.size })
            textEl.value = ''
            redraw()
            e.preventDefault()
            return
        }
        // 起点即记录一个点，避免单击无痕迹
        curStroke = { type: 'line', color: s.color, width: s.width, points: [p] }
        strokes.push(curStroke)
        try { canvas.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        e.preventDefault()
    }

    function onPointerMove(e) {
        if (!active || !curStroke) return
        curStroke.points.push(strokePoint(e))
        redraw()
    }

    function endStroke(e) {
        if (!curStroke) return
        curStroke = null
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

    // ===== 模式开关 =====
    function start() {
        if (active) return
        active = true
        canvas.style.pointerEvents = 'auto'
        bar.classList.remove('hidden')
        showPanel(false)
        if (menuItem) menuItem.textContent = '退出标记绘图'
    }

    // 退出：清空笔画、重置画布尺寸（彻底丢弃旧像素），再让宿主整屏重绘，
    // 避免退出后线条 / 半截笔画残留在画面上形成脏数据。
    function exit() {
        if (!active) return
        active = false
        curStroke = null
        strokes = []
        textEl.value = ''
        canvas.style.pointerEvents = 'none'
        resize()
        bar.classList.add('hidden')
        showPanel(false)
        if (menuItem) menuItem.textContent = '标记绘图'
        if (hook && hook.render) hook.render()
        info('已退出标记绘图，标注已清除')
    }

    function toggle() {
        if (active) exit()
        else start()
    }

    function clean() {
        if (!strokes.length) return
        strokes = []
        redraw()
    }

    // 回退：撤销最后一次标注（一笔线条或一段文字），可连续回退
    function undo() {
        if (!strokes.length) return
        strokes.pop()
        redraw()
    }

    function isActive() { return active }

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
        undoEl = document.getElementById('draw-undo')
        setEl = document.getElementById('draw-set')
        panelEl = document.getElementById('draw-set-panel')

        loadCfg()
        ;[colorEl, widthEl, fontEl].forEach((el) => {
            el.addEventListener('change', () => {
                const s = style()
                colorEl.value = s.color
                widthEl.value = s.width
                fontEl.value = s.size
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
        document.getElementById('draw-save').addEventListener('click', () => {
            if (hook && hook.saveScreen) hook.saveScreen()
        })
        document.getElementById('draw-exit').addEventListener('click', exit)
        setEl.addEventListener('click', togglePanel)
        document.addEventListener('pointerdown', onDocPointerDown)

        updateUndo()
    }

    root.Draw = { init, toggle, isActive, resize, paint, reset: exit }
})(typeof self !== 'undefined' ? self : this)
