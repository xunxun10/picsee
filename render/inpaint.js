// 内容识别填充模块（浏览器端，独立于 renderer.js）
//
// 交互：右键「内容识别填充」进入，直接用笔刷在画面上涂抹要移除的区域（红色半透明），
// 顶部操作条可切换「移除 / 参考」笔刷：参考区域用蓝色涂抹，涂了以后原生只从蓝色区域找纹理；
// 选择笔刷大小 / 质量后点「应用」调用原生 PatchMatch 插件，结果先预览在画面上；
// 每次应用的结果都会叠加保留（可继续涂抹其他区域，新结果以已填充的画面为纹理来源），
// 再点「保存」才会按原图分辨率写入原图目录的 inpainted 子文件夹。退出时原图不受影响。
//
// 坐标与几何：
//   - 两种笔迹保存在**原图自然方向**的同一张离屏 canvas（不随视图旋转），尺寸 = 全尺寸图片像素；
//     用纯红 / 纯蓝区分，应用时按颜色拆成孔洞遮罩与参考遮罩，避免大图额外占一份 RGBA 内存
//     屏幕坐标通过宿主注入的 normFromClient（含 90° 旋转换算）换算成归一化坐标后再乘原图尺寸，
//     因此缩放 / 平移 / 旋转都不会让遮罩错位
//   - 覆盖层 #inpaint-canvas 与视口等大，用与 #img-single 相同的中心 + 旋转把遮罩缩放贴上去
//   - RAW 通过 loadFull 取全尺寸缓存，遮罩与输出都按全尺寸计算，不会因半尺寸预览而降分辨率
//
// 只发送遮罩外接框附近的 ROI 给主进程（涂了参考区域时 ROI 同时包含参考区域）：12MP 图通常只传
// 几 MB，避免整图 RGBA 走 IPC 造成内存峰值与明显延迟；原生插件返回的 ROI 结果直接贴回预览。
//
// 对外只暴露 Inpaint：
//   Inpaint.init({ info, render, invoke, loadFull, currentFile, normFromClient, angle, viewW, viewH, widenWindow, ensureRoom })
//   Inpaint.toggle()     开关填充模式
//   Inpaint.isActive()   是否处于填充模式（renderer 用来屏蔽平移等）
//   Inpaint.sync()       drawSingle / 平移之后调用：同步覆盖层几何并重绘
//   Inpaint.apply()      执行填充（操作条「应用」与 Enter 共用）
//   Inpaint.save()       保存结果（操作条保存按钮）
//   Inpaint.exit()       退出并丢弃遮罩与结果
(function (root) {
    'use strict'

    const CFG_KEY = 'picsee.inpaint-cfg'
    const BRUSH_MIN = 4, BRUSH_MAX = 300, BRUSH_DEF = 40
    // Ctrl+滚轮每档按当前笔刷直径的比例增减（至少 1px），小笔刷微调、大笔刷快速跳档
    const BRUSH_WHEEL_RATIO = 0.1
    // 保存时的重编码质量（共享常量见 util/constants.js，与格式转换 / 旋转保存 / 水印一致）
    const { IMG_QUALITY } = PICSEE_CONST
    // 红色 = 要移除的区域（孔洞），蓝色 = 取样参考区域（仅从这里找纹理）
    const MASK_COLOR = '#ff3b30'
    const SOURCE_COLOR = '#2f7bff'
    // 画笔圈：深色外圈 + 白色内圈叠画，在明暗背景上都看得清（与编码质量无关）
    const CURSOR_RING_DARK = 'rgba(0, 0, 0, 0.85)'
    const CURSOR_RING_LIGHT = 'rgba(255, 255, 255, 0.95)'
    // 质量档位直接映射到原生插件的参数；高质量在大图上明显更慢
    const QUALITY = {
        fast: { patch: 7, iterations: 5, sigma: 14, maxLevels: 5, feather: 2 },
        normal: { patch: 9, iterations: 8, sigma: 10, maxLevels: 5, feather: 2 },
        high: { patch: 11, iterations: 12, sigma: 8, maxLevels: 5, feather: 2 },
    }
    // 与 renderer / exif.js 的 RAW 列表保持一致：RAW 保存时输出 JPG
    const RAW_EXT = ['crw', 'cr2', 'nef', 'orf', 'raf', 'rw2', 'arw', 'dng']

    let hook = null
    let active = false
    let busy = false
    let session = 0              // start / exit 竞态保护
    let file = ''
    let fullImage = null         // 全尺寸源图（HTMLImageElement）
    let maskW = 0, maskH = 0
    // 同一张全尺寸画布存两种笔迹：纯红 = 移除，纯蓝 = 参考。
    // 单画布而非两张，避免 4000 万像素图多占一份 RGBA 内存；应用时按颜色拆成两个掩码。
    let maskCanvas = null
    let maskBox = null           // 移除笔迹的外接框（原图像素），用于裁剪 ROI
    let sourceBox = null         // 参考笔迹的外接框，ROI 需要把它也包含进来
    let maskStrokes = []         // { points, width, kind: 'mask', seq }，坐标为原图像素
    let sourceStrokes = []       // { points, width, kind: 'source', seq }
    let curStroke = null
    let strokeSeq = 0            // 两种笔迹共用的绘制顺序，撤销时按最后落笔回退
    let brushMode = 'mask'       // 当前笔刷：mask = 移除（红），source = 参考（蓝）
    // 最近一次「清参考」的快照（{ strokes, seq }），让这个批量清除动作也能回退恢复
    let clearedSource = null
    // 已应用的填充结果：{ canvas, x, y, w, h, maskStrokes }，按应用顺序叠加。
    // 应用后移除笔迹立即清空，继续涂抹时这些结果保持显示，并参与下一轮 ROI 的纹理来源。
    let resultPatches = []
    let cursor = null            // 画笔圈位置（覆盖层本地坐标）
    let framePending = false

    let canvas = null
    let bar = null
    let menuItem = null
    let brushEl = null
    let qualityEl = null
    let statusEl = null
    let undoEl = null
    let clearEl = null
    let applyEl = null
    let saveEl = null
    let modeMaskEl = null
    let modeSourceEl = null
    let sourceClearEl = null

    const el = (id) => document.getElementById(id)
    const info = (msg) => { if (hook && hook.info) hook.info(msg) }

    function clampNum(v, lo, hi, def) {
        const n = Math.round(Number(v))
        return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def
    }
    function brushPx() {
        return clampNum(brushEl && brushEl.value, BRUSH_MIN, BRUSH_MAX, BRUSH_DEF)
    }
    function setStatus(text) {
        if (statusEl) statusEl.textContent = text
    }

    // ===== 路径与格式（与水印保存保持一致） =====
    function splitPath(p) {
        const s = String(p || '')
        const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
        return {
            dir: i >= 0 ? s.slice(0, i) : '',
            name: i >= 0 ? s.slice(i + 1) : s,
            sep: i >= 0 ? s.charAt(i) : '\\',
        }
    }
    function baseName(p) {
        return splitPath(p).name.replace(/\.[^.]*$/, '') || 'inpaint'
    }
    function extName(p) {
        const n = splitPath(p).name
        const i = n.lastIndexOf('.')
        return i === -1 ? '' : n.slice(i + 1).toLowerCase()
    }
    // 尽量沿用原格式；canvas 不便编码的格式统一输出 PNG，RAW 输出 JPG
    function outputExt(p) {
        const e = extName(p)
        if (e === 'jpg' || e === 'jpeg') return 'jpg'
        if (e === 'png') return 'png'
        if (e === 'webp') return 'webp'
        if (RAW_EXT.includes(e)) return 'jpg'
        return 'png'
    }
    function canvasToBytes(canvas, mime, quality) {
        return new Promise((resolve, reject) => {
            canvas.toBlob((blob) => {
                if (!blob) { reject(new Error('图片编码失败')); return }
                blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf)), reject)
            }, mime, quality)
        })
    }
    function asBytes(v) {
        if (!v) return null
        if (v instanceof Uint8Array) return v
        if (v instanceof ArrayBuffer) return new Uint8Array(v)
        if (v.type === 'Buffer' && Array.isArray(v.data)) return new Uint8Array(v.data)
        if (Array.isArray(v)) return new Uint8Array(v)
        return null
    }

    // ===== 配置记忆 =====
    function saveCfg() {
        try {
            localStorage.setItem(CFG_KEY, JSON.stringify({
                brush: brushPx(),
                quality: qualityEl.value,
            }))
        } catch (e) { /* localStorage 不可用则忽略 */ }
    }
    function loadCfg() {
        try {
            const o = JSON.parse(localStorage.getItem(CFG_KEY) || 'null')
            if (!o) return
            if (isFinite(o.brush)) brushEl.value = clampNum(o.brush, BRUSH_MIN, BRUSH_MAX, BRUSH_DEF)
            if (QUALITY[o.quality]) qualityEl.value = o.quality
        } catch (e) { /* 配置损坏则用默认值 */ }
    }

    // ===== 几何 =====
    function imageEl() {
        return document.getElementById('img-single')
    }
    // 屏幕坐标 -> 原图像素（自然方向）；指针不在图片上返回 null
    function toImage(e) {
        if (!hook || !hook.normFromClient || !maskW || !maskH) return null
        const n = hook.normFromClient(e.clientX, e.clientY)
        if (!n) return null
        return {
            x: Math.min(maskW - 0.001, Math.max(0, n.nu * maskW)),
            y: Math.min(maskH - 0.001, Math.max(0, n.nv * maskH)),
        }
    }
    // 屏幕笔刷直径 -> 原图像素直径：按图片当前显示宽度换算（offsetWidth 不受 transform 影响）
    function brushFullPx() {
        const img = imageEl()
        const dw = img ? img.offsetWidth : 0
        const screen = brushPx()
        if (!dw || !maskW) return screen
        return Math.max(1, screen * maskW / dw)
    }
    function canvasPoint(e) {
        const r = canvas.getBoundingClientRect()
        return { x: e.clientX - r.left, y: e.clientY - r.top }
    }

    // ===== 遮罩绘制 =====
    function maskCtx() {
        return maskCanvas ? maskCanvas.getContext('2d') : null
    }
    function resetMaskCanvas() {
        if (!maskCanvas) return
        maskCanvas.width = maskW
        maskCanvas.height = maskH
    }
    // 记录涂抹范围，应用时只读取这块 ROI 的遮罩，避免对整张 12MP 遮罩做 getImageData
    function expandBox(box, p, width) {
        const r = width / 2 + 2
        const x0 = Math.max(0, Math.floor(p.x - r))
        const y0 = Math.max(0, Math.floor(p.y - r))
        const x1 = Math.min(maskW - 1, Math.ceil(p.x + r))
        const y1 = Math.min(maskH - 1, Math.ceil(p.y + r))
        if (!box) return { x0, y0, x1, y1 }
        if (x0 < box.x0) box.x0 = x0
        if (y0 < box.y0) box.y0 = y0
        if (x1 > box.x1) box.x1 = x1
        if (y1 > box.y1) box.y1 = y1
        return box
    }
    function paintDot(ctx, p, width, kind) {
        // 参考笔迹画在已有内容“下面”：红色移除区域永远优先，重叠处不会被蓝色覆盖
        ctx.globalCompositeOperation = kind === 'source' ? 'destination-over' : 'source-over'
        ctx.fillStyle = strokeColor(kind)
        ctx.beginPath()
        ctx.arc(p.x, p.y, Math.max(width / 2, 0.5), 0, Math.PI * 2)
        ctx.fill()
        ctx.globalCompositeOperation = 'source-over'
    }
    function paintSegment(ctx, a, b, width, kind) {
        ctx.globalCompositeOperation = kind === 'source' ? 'destination-over' : 'source-over'
        ctx.strokeStyle = strokeColor(kind)
        ctx.lineWidth = width
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        ctx.beginPath()
        ctx.moveTo(a.x, a.y)
        ctx.lineTo(b.x, b.y)
        ctx.stroke()
        ctx.globalCompositeOperation = 'source-over'
    }
    function strokeColor(kind) {
        return kind === 'source' ? SOURCE_COLOR : MASK_COLOR
    }
    // 重画顺序：先参考（蓝）后移除（红），重叠处红色优先；
    // 参考笔迹本身按落笔顺序，撤销 / 清除后能稳定复现
    function allStrokes() {
        const bySeq = (a, b) => a.seq - b.seq
        return sourceStrokes.slice().sort(bySeq).concat(maskStrokes.slice().sort(bySeq))
    }
    // 撤销 / 清除后按笔迹全量重建，避免依赖增量绘制的中间状态
    function rebuildMask() {
        const ctx = maskCtx()
        if (!ctx) return
        ctx.clearRect(0, 0, maskW, maskH)
        maskBox = null
        sourceBox = null
        for (const st of allStrokes()) {
            if (!st.points.length) continue
            let box = st.kind === 'source' ? sourceBox : maskBox
            for (const p of st.points) box = expandBox(box, p, st.width)
            if (st.kind === 'source') sourceBox = box
            else maskBox = box
            if (st.points.length === 1) {
                paintDot(ctx, st.points[0], st.width, st.kind)
                continue
            }
            for (let i = 1; i < st.points.length; i++) {
                paintSegment(ctx, st.points[i - 1], st.points[i], st.width, st.kind)
            }
        }
    }

    // ===== 覆盖层重绘 =====
    function sync() {
        if (!active || !canvas) return
        const vw = hook.viewW ? hook.viewW() : 0
        const vh = hook.viewH ? hook.viewH() : 0
        if (vw > 0 && vh > 0 && (canvas.width !== vw || canvas.height !== vh)) {
            canvas.width = vw
            canvas.height = vh
        }
        const ctx = canvas.getContext('2d')
        ctx.clearRect(0, 0, canvas.width, canvas.height)

        const img = imageEl()
        if (!img || !maskW || !maskH) return
        const r = img.getBoundingClientRect()
        if (!r.width || !r.height) return
        const dw = img.offsetWidth
        const dh = img.offsetHeight
        if (!dw || !dh) return
        const cr = canvas.getBoundingClientRect()
        const cx = r.left + r.width / 2 - cr.left
        const cy = r.top + r.height / 2 - cr.top
        const angle = hook.angle ? hook.angle() : 0

        ctx.save()
        ctx.translate(cx, cy)
        ctx.rotate(angle * Math.PI / 2)
        ctx.imageSmoothingEnabled = true

        if (resultPatches.length) {
            // 只贴各次应用的 ROI：其余像素与原图相同，不必复制整张结果图
            const s = dw / maskW
            for (const p of resultPatches) {
                ctx.drawImage(p.canvas, -dw / 2 + p.x * s, -dh / 2 + p.y * s, p.w * s, p.h * s)
            }
        }
        // 新涂抹的笔迹（红 = 移除，蓝 = 参考）叠在已填充结果之上；应用后移除笔迹会清空
        if (maskCanvas && (maskStrokes.length || sourceStrokes.length)) {
            ctx.globalAlpha = 0.42
            ctx.drawImage(maskCanvas, -dw / 2, -dh / 2, dw, dh)
            ctx.globalAlpha = 1
        }
        ctx.restore()

        // 画笔圈：处理中不显示，避免遮挡
        if (cursor && !busy) {
            const radius = Math.max(2, brushPx() / 2)
            ctx.save()
            ctx.beginPath()
            ctx.arc(cursor.x, cursor.y, radius, 0, Math.PI * 2)
            ctx.strokeStyle = CURSOR_RING_DARK
            ctx.lineWidth = 3
            ctx.stroke()
            ctx.strokeStyle = CURSOR_RING_LIGHT
            ctx.lineWidth = 1
            ctx.stroke()
            ctx.restore()
        }
    }
    function scheduleSync() {
        if (framePending) return
        framePending = true
        requestAnimationFrame(() => {
            framePending = false
            sync()
        })
    }

    // ===== 按钮状态 =====
    function updateButtons() {
        const hasWork = !!(resultPatches.length || maskStrokes.length || sourceStrokes.length ||
            clearedSource)
        if (undoEl) undoEl.disabled = busy || !hasWork
        if (clearEl) clearEl.disabled = busy || !hasWork
        if (applyEl) {
            applyEl.disabled = busy
            applyEl.textContent = busy ? '处理中…' : '应用'
        }
        if (saveEl) saveEl.disabled = busy || !resultPatches.length
        if (brushEl) brushEl.disabled = busy
        if (qualityEl) qualityEl.disabled = busy
        if (modeMaskEl) modeMaskEl.disabled = busy
        if (modeSourceEl) modeSourceEl.disabled = busy
        // 没有蓝色参考笔迹时「清参考」置灰
        if (sourceClearEl) sourceClearEl.disabled = busy || !sourceStrokes.length
    }

    // ===== 指针交互 =====
    function onPointerDown(e) {
        if (!active || busy || e.button !== 0 || !maskCanvas) return
        const p = toImage(e)
        if (!p) return
        // 已有填充结果时继续涂抹：结果保持显示，笔迹从空白开始，只叠新笔迹
        const isSource = brushMode === 'source'
        curStroke = { points: [p], width: brushFullPx(), gap: false, kind: brushMode, seq: ++strokeSeq }
        const list = isSource ? sourceStrokes : maskStrokes
        list.push(curStroke)
        paintDot(maskCtx(), p, curStroke.width, brushMode)
        if (isSource) sourceBox = expandBox(sourceBox, p, curStroke.width)
        else maskBox = expandBox(maskBox, p, curStroke.width)
        try { canvas.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        cursor = canvasPoint(e)
        updateButtons()
        scheduleSync()
        e.preventDefault()
    }
    function addPoint(p) {
        if (!curStroke || !maskCanvas) return
        const pts = curStroke.points
        const last = pts[pts.length - 1]
        const ctx = maskCtx()
        // 中途离开过图片：从重新进入的点起新画一段，避免跨图拉出一条直线
        if (curStroke.gap) {
            paintDot(ctx, p, curStroke.width, curStroke.kind)
            curStroke.gap = false
        } else {
            paintSegment(ctx, last, p, curStroke.width, curStroke.kind)
        }
        if (curStroke.kind === 'source') sourceBox = expandBox(sourceBox, p, curStroke.width)
        else maskBox = expandBox(maskBox, p, curStroke.width)
        pts.push(p)
    }
    function onPointerMove(e) {
        if (!active) return
        cursor = canvasPoint(e)
        if (!curStroke) {
            scheduleSync()
            return
        }
        let events = [e]
        if (typeof e.getCoalescedEvents === 'function') {
            const list = e.getCoalescedEvents()
            if (list && list.length) events = list
        }
        for (const ce of events) {
            const p = toImage(ce)
            if (!p) {
                curStroke.gap = true
                continue
            }
            addPoint(p)
        }
        scheduleSync()
        e.preventDefault()
    }
    function endStroke(e) {
        if (!curStroke) return
        curStroke = null
        if (e && e.pointerId !== undefined) {
            try { canvas.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        }
        updateButtons()
        scheduleSync()
    }
    function onPointerLeave() {
        cursor = null
        scheduleSync()
    }

    // Ctrl+滚轮调笔刷大小：仅在填充模式下生效，并拦截冒泡，避免 renderer 把它当成缩放图片
    function onWheel(e) {
        if (!active || busy || !e.ctrlKey || !e.deltaY) return
        e.preventDefault()
        e.stopPropagation()
        const cur = brushPx()
        const step = Math.max(1, Math.round(cur * BRUSH_WHEEL_RATIO))
        const next = clampNum(cur + (e.deltaY < 0 ? step : -step), BRUSH_MIN, BRUSH_MAX, cur)
        if (next !== cur) {
            brushEl.value = next
            saveCfg()
        }
        // 滚轮事件同样带指针坐标，顺手把画笔圈移到指针处再重绘
        cursor = canvasPoint(e)
        scheduleSync()
    }

    // ===== 应用 =====
    async function apply() {
        if (!active || busy || !maskCanvas || !fullImage) return
        if (!maskStrokes.length || !maskBox) { info('请先涂抹要移除的区域'); return }
        const token = session
        const box = maskBox

        // ROI 外扩：给 PatchMatch 留出纹理来源；插件内部还会再按补丁尺寸补一圈。
        // 用户涂了参考区域（蓝）时，ROI 必须把参考区域也整个包进来，原生只在蓝色区域内取样。
        const margin = Math.min(320, Math.max(48, Math.round(Math.max(box.x1 - box.x0 + 1, box.y1 - box.y0 + 1) * 0.7)))
        let x0 = Math.max(0, box.x0 - margin)
        let y0 = Math.max(0, box.y0 - margin)
        let x1 = Math.min(maskW - 1, box.x1 + margin)
        let y1 = Math.min(maskH - 1, box.y1 + margin)
        const useSource = sourceStrokes.length > 0 && !!sourceBox
        if (useSource) {
            x0 = Math.min(x0, sourceBox.x0)
            y0 = Math.min(y0, sourceBox.y0)
            x1 = Math.max(x1, sourceBox.x1)
            y1 = Math.max(y1, sourceBox.y1)
        }
        const rw = x1 - x0 + 1
        const rh = y1 - y0 + 1

        busy = true
        updateButtons()
        setStatus('正在填充…')

        try {
            // 源图 ROI（全尺寸，自然方向）：原图 + 本次之前已应用的填充结果，重叠区域以新结果为准
            const src = document.createElement('canvas')
            src.width = rw
            src.height = rh
            const sctx = src.getContext('2d', { willReadFrequently: true })
            sctx.drawImage(fullImage, x0, y0, rw, rh, 0, 0, rw, rh)
            for (const p of resultPatches) {
                const ix0 = Math.max(x0, p.x), iy0 = Math.max(y0, p.y)
                const ix1 = Math.min(x0 + rw, p.x + p.w), iy1 = Math.min(y0 + rh, p.y + p.h)
                if (ix1 <= ix0 || iy1 <= iy0) continue
                sctx.drawImage(p.canvas,
                    ix0 - p.x, iy0 - p.y, ix1 - ix0, iy1 - iy0,
                    ix0 - x0, iy0 - y0, ix1 - ix0, iy1 - iy0)
            }
            const srcData = sctx.getImageData(0, 0, rw, rh).data
            const rgba = new Uint8Array(srcData.buffer, srcData.byteOffset, srcData.byteLength)

            // 一次读取 ROI，按颜色拆成两张 1 字节掩码：红 = 孔洞，蓝 = 参考区域。
            // 画布透明处 RGB 不会被背景污染，所以直接比较红蓝通道即可（AA 边缘也适用）。
            const roiData = maskCanvas.getContext('2d').getImageData(x0, y0, rw, rh).data
            const mask = new Uint8Array(rw * rh)
            const source = useSource ? new Uint8Array(rw * rh) : null
            for (let i = 0; i < mask.length; i++) {
                const r = roiData[i * 4]
                const b = roiData[i * 4 + 2]
                if (roiData[i * 4 + 3] === 0) continue
                if (r >= b) mask[i] = 1
                else if (source) source[i] = 1
            }

            const options = Object.assign({}, QUALITY[qualityEl.value] || QUALITY.normal)
            if (source) options.source = source
            const res = await hook.invoke({
                type: 'inpaint-run',
                width: rw,
                height: rh,
                rgba,
                mask,
                options,
            })
            if (!active || token !== session) return
            if (!res || !res.ok) {
                info('填充失败：' + ((res && res.err) || '未知错误'))
                setStatus('填充失败')
                return
            }
            const bytes = asBytes(res.data)
            if (!bytes || bytes.length < rw * rh * 4) {
                info('填充失败：返回数据不完整')
                setStatus('填充失败')
                return
            }

            const patch = document.createElement('canvas')
            patch.width = rw
            patch.height = rh
            const pctx = patch.getContext('2d')
            const imageData = new ImageData(
                new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, rw * rh * 4), rw, rh)
            pctx.putImageData(imageData, 0, 0)
            // 结果立即固化到已应用列表：移除笔迹和参考区域都清空，避免上一轮的红色遮罩 /
            // 蓝色参考区在下一轮里继续显示或继续参与取样。撤销这次填充时两者会一起恢复。
            // seq 记录“应用”这个动作的先后，回退时才能先撤销填充、再撤销更早画的笔迹。
            resultPatches.push({
                canvas: patch, x: x0, y: y0, w: rw, h: rh,
                maskStrokes, sourceStrokes, seq: ++strokeSeq,
            })
            const hadSource = sourceStrokes.length > 0
            maskStrokes = []
            sourceStrokes = []
            curStroke = null
            maskBox = null
            sourceBox = null
            rebuildMask()
            const ms = res.stats && isFinite(res.stats.elapsedMs) ? Math.round(res.stats.elapsedMs) : 0
            setStatus('已完成' + (ms ? '（' + ms + ' ms）' : '') +
                (hadSource ? '，参考区域已清除，可继续涂抹' : '，可保存或继续涂抹其他区域'))
            info('内容识别填充完成' + (ms ? '，用时 ' + ms + ' ms' : '') +
                (hadSource ? '；参考区域已自动清除' : ''))
        } catch (e) {
            info('填充失败：' + ((e && e.message) || e))
            setStatus('填充失败')
        } finally {
            if (active && token === session) {
                busy = false
                updateButtons()
                scheduleSync()
            }
        }
    }

    // ===== 保存 =====
    async function save() {
        if (!active || busy || !resultPatches.length) return
        const f = file || (hook && hook.currentFile ? hook.currentFile() : '')
        if (!f) { info('请先打开一张图片'); return }
        // 有还没应用的移除笔迹时先提示：保存只写入已应用的结果，避免用户以为新笔迹也被处理了
        if (maskStrokes.length) { info('还有未应用的遮罩，请先点「应用」或回退撤销'); return }
        busy = true
        updateButtons()
        setStatus('正在保存…')
        try {
            // 按原图分辨率合成：整图 + 各次应用的 ROI 结果（自然方向，用户手动旋转属于查看状态，不写进文件）
            const out = document.createElement('canvas')
            out.width = maskW
            out.height = maskH
            const ctx = out.getContext('2d')
            ctx.drawImage(fullImage, 0, 0)
            for (const p of resultPatches) ctx.drawImage(p.canvas, p.x, p.y)

            const ext = outputExt(f)
            const mime = ext === 'jpg' ? 'image/jpeg' : (ext === 'webp' ? 'image/webp' : 'image/png')
            const bytes = await canvasToBytes(out, mime, IMG_QUALITY.ULTRA)

            const p = splitPath(f)
            const outPath = p.dir + p.sep + 'inpainted' + p.sep + baseName(f) + '.' + ext
            const r = await hook.invoke({ type: 'save-format-bin', path: outPath, bytes })
            if (!r || !r.ok) {
                info('保存失败：' + ((r && r.err) || '写入文件出错'))
                setStatus('保存失败')
                return
            }
            setStatus('已保存：inpainted' + p.sep + baseName(f) + '.' + ext)
            info('内容识别填充结果已保存：inpainted' + p.sep + baseName(f) + '.' + ext)
        } finally {
            busy = false
            updateButtons()
        }
    }

    // ===== 撤销 / 清除 =====
    function undo() {
        if (!active || busy) return
        const lastMask = maskStrokes[maskStrokes.length - 1]
        const lastSource = sourceStrokes[sourceStrokes.length - 1]
        const patch = resultPatches[resultPatches.length - 1]
        const lastStrokeSeq = Math.max(lastMask ? lastMask.seq : -1, lastSource ? lastSource.seq : -1)
        // 「应用」和「清参考」也是动作，按 seq 和笔迹一起排序，回退时严格按操作先后执行
        const lastActionSeq = Math.max(lastStrokeSeq,
            clearedSource ? clearedSource.seq : -1,
            patch ? patch.seq : -1)
        if (clearedSource && clearedSource.seq === lastActionSeq) {
            sourceStrokes = clearedSource.strokes
            for (const st of sourceStrokes) st.seq = ++strokeSeq
            clearedSource = null
            rebuildMask()
            setStatus('已恢复参考区域')
            updateButtons()
            scheduleSync()
            return
        }
        if (patch && patch.seq === lastActionSeq) {
            resultPatches.pop()
            maskStrokes = patch.maskStrokes || []
            sourceStrokes = patch.sourceStrokes || []
            // 还原出来的笔迹现在是最新可见状态：按原来的落笔顺序重排 seq，
            // 下一次回退先逐笔撤销它们，而不是越过它们去撤销更早的填充
            const restored = maskStrokes.concat(sourceStrokes).sort((a, b) => a.seq - b.seq)
            for (const st of restored) st.seq = ++strokeSeq
            rebuildMask()
            setStatus(maskStrokes.length || sourceStrokes.length
                ? '已撤销上一次填充，可调整遮罩 / 参考区域后重新应用'
                : '涂抹要移除的区域')
            updateButtons()
            scheduleSync()
            return
        }
        if (!lastMask && !lastSource) return
        // 再按落笔先后撤销还没应用的笔迹（红 / 蓝混在一起）
        if (lastSource && (!lastMask || lastSource.seq > lastMask.seq)) sourceStrokes.pop()
        else maskStrokes.pop()
        if (!maskStrokes.length && !sourceStrokes.length && !resultPatches.length && !clearedSource) {
            setStatus('涂抹要移除的区域')
        }
        rebuildMask()
        updateButtons()
        scheduleSync()
    }
    function clear() {
        if (!active || busy) return
        maskStrokes = []
        sourceStrokes = []
        clearedSource = null
        curStroke = null
        resultPatches = []
        maskBox = null
        sourceBox = null
        if (maskCanvas) maskCtx().clearRect(0, 0, maskW, maskH)
        setStatus(brushMode === 'source' ? '涂抹参考区域（仅从这里取样）' : '涂抹要移除的区域')
        updateButtons()
        scheduleSync()
    }
    // 只清除蓝色参考区域，保留红色遮罩与已应用结果；之后恢复自动取样
    function clearSource() {
        if (!active || busy || !sourceStrokes.length) return
        clearedSource = { strokes: sourceStrokes, seq: ++strokeSeq }
        sourceStrokes = []
        rebuildMask()
        setStatus('参考区域已清除，恢复自动取样')
        info('已清除参考区域，之后将自动从周围取样')
        updateButtons()
        scheduleSync()
    }

    // ===== 模式开关 =====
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
        const p = (need > avail && hook.widenWindow) ? hook.widenWindow(need) : null
        const room = () => { if (active && bar && hook.ensureRoom) hook.ensureRoom(bar) }
        if (p && p.then) p.then(room, room)
        else room()
    }

    // 切换笔刷：mask = 移除（红），source = 参考（蓝）
    function setBrushMode(mode) {
        brushMode = mode === 'source' ? 'source' : 'mask'
        if (modeMaskEl) {
            modeMaskEl.classList.toggle('active', brushMode === 'mask')
            modeMaskEl.setAttribute('aria-pressed', brushMode === 'mask' ? 'true' : 'false')
        }
        if (modeSourceEl) {
            modeSourceEl.classList.toggle('active', brushMode === 'source')
            modeSourceEl.setAttribute('aria-pressed', brushMode === 'source' ? 'true' : 'false')
        }
        if (active && !busy) {
            setStatus(brushMode === 'source' ? '涂抹参考区域（仅从这里取样）' : '涂抹要移除的区域')
        }
        scheduleSync()
    }

    async function start() {
        if (active) return
        const f = hook && hook.currentFile ? hook.currentFile() : ''
        if (!f) { info('请先打开一张图片'); return }
        active = true
        busy = false
        file = f
        const token = ++session
        maskStrokes = []
        sourceStrokes = []
        clearedSource = null
        strokeSeq = 0
        setBrushMode('mask')
        curStroke = null
        resultPatches = []
        cursor = null
        maskBox = null
        sourceBox = null
        fullImage = null
        maskCanvas = null
        maskW = 0
        maskH = 0

        if (menuItem) menuItem.textContent = '退出内容识别填充'
        bar.classList.remove('hidden')
        canvas.style.pointerEvents = 'auto'
        canvas.style.cursor = 'crosshair'
        setStatus('正在加载原图…')
        updateButtons()
        if (window.requestAnimationFrame) requestAnimationFrame(fitBar)
        else setTimeout(fitBar, 0)

        try {
            const img = await hook.loadFull(f)
            if (!active || token !== session) return
            const w = img.naturalWidth || img.width
            const h = img.naturalHeight || img.height
            if (!w || !h) throw new Error('图片无法解码')
            if (w * h > 40000000) throw new Error('图片超过 4000 万像素，暂不支持内容识别填充')
            fullImage = img
            maskW = w
            maskH = h
            maskCanvas = document.createElement('canvas')
            resetMaskCanvas()
            setStatus('涂抹要移除的区域')
            sync()
        } catch (e) {
            if (token === session) {
                info('内容识别填充：' + ((e && e.message) || '原图加载失败'))
                exit()
            }
        }
    }

    // silent=true：由调用方（翻页 / 打开新图）负责后续重绘，不弹提示也不主动 render
    function exit(silent) {
        if (!active) return
        active = false
        busy = false
        session++
        fullImage = null
        maskCanvas = null
        maskStrokes = []
        sourceStrokes = []
        clearedSource = null
        strokeSeq = 0
        setBrushMode('mask')
        curStroke = null
        resultPatches = []
        cursor = null
        maskBox = null
        sourceBox = null
        maskW = 0
        maskH = 0
        if (canvas) {
            canvas.style.pointerEvents = 'none'
            canvas.style.cursor = ''
            const ctx = canvas.getContext('2d')
            ctx.clearRect(0, 0, canvas.width, canvas.height)
        }
        if (bar) bar.classList.add('hidden')
        if (menuItem) menuItem.textContent = '内容识别填充'
        if (!silent) {
            if (hook && hook.render) hook.render()
            info('已退出内容识别填充，原图未修改')
        }
    }

    function toggle() {
        if (active) exit()
        else start()
    }
    function isActive() { return active }

    // ===== 初始化 =====
    function init(h) {
        hook = h || {}
        canvas = el('inpaint-canvas')
        bar = el('inpaint-bar')
        menuItem = document.querySelector('#ctxmenu .cm-item[data-cmd="inpaint"]')
        brushEl = el('inpaint-brush')
        qualityEl = el('inpaint-quality')
        statusEl = el('inpaint-status')
        undoEl = el('inpaint-undo')
        clearEl = el('inpaint-clear')
        applyEl = el('inpaint-apply')
        saveEl = el('inpaint-save')
        modeMaskEl = el('inpaint-mode-mask')
        modeSourceEl = el('inpaint-mode-source')
        sourceClearEl = el('inpaint-source-clear')

        loadCfg()
        brushEl.addEventListener('change', () => {
            brushEl.value = brushPx()
            saveCfg()
            scheduleSync()
        })
        brushEl.addEventListener('input', scheduleSync)
        qualityEl.addEventListener('change', saveCfg)
        undoEl.addEventListener('click', undo)
        clearEl.addEventListener('click', clear)
        applyEl.addEventListener('click', apply)
        saveEl.addEventListener('click', save)
        modeMaskEl.addEventListener('click', () => setBrushMode('mask'))
        modeSourceEl.addEventListener('click', () => setBrushMode('source'))
        sourceClearEl.addEventListener('click', clearSource)
        el('inpaint-exit').addEventListener('click', () => exit())

        canvas.addEventListener('pointerdown', onPointerDown)
        canvas.addEventListener('pointermove', onPointerMove)
        canvas.addEventListener('pointerup', endStroke)
        canvas.addEventListener('pointercancel', endStroke)
        canvas.addEventListener('pointerleave', onPointerLeave)
        canvas.addEventListener('lostpointercapture', () => endStroke(null))
        // passive:false 才能 preventDefault，阻止 Ctrl+滚轮触发页面缩放
        canvas.addEventListener('wheel', onWheel, { passive: false })

        // 操作条里的输入不触发全局快捷键；Esc 退出，Enter 应用
        bar.addEventListener('keydown', (e) => {
            e.stopPropagation()
            if (e.key === 'Escape') { e.preventDefault(); exit() }
            else if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                apply()
            }
        })

        setBrushMode('mask')
        updateButtons()
    }

    root.Inpaint = { init, toggle, isActive, sync, apply, save, exit }
})(typeof self !== 'undefined' ? self : this)
