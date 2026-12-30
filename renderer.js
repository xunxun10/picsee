// 渲染进程：看图软件全部前端逻辑
(function () {
    'use strict'

    // ============ 常量 ============
    // 图像重编码质量（共享档位见 util/constants.js，格式转换、旋转保存、水印、
    // 内容识别填充共用同一档，避免前后端各写一份数值导致行为漂移）。
    const { IMG_QUALITY } = PICSEE_CONST

    // 微信压缩（compressionWx）阈值，独立变量便于按需调整。
    // 微信压缩策略（目标 ≤500KB）：
    //   WX_WIDTH_HIGH：主宽度档 1440。
    //   WX_WIDTH_LOW：主档仍超体积时的应急宽度档 1080。
    //   WX_TARGET_BYTES：目标体积上限（500KB）。
    //   WX_QUALITY：常规压缩质量。
    //   WX_QUALITY_STEPS：宽度 1080 后仍超体积，回到宽度 1440 依次尝试的更低质量档，取首个达标体积
    //   降档顺序：宽度1440 → 宽度1080 → 宽度1440·质83 → 宽度1440·质80
    const WX_WIDTH_HIGH = 1440   // 主宽度档（微信常见被压档）
    const WX_WIDTH_LOW = 1080    // 超阈值时的应急宽度档
    const WX_TARGET_BYTES = 500 * 1024
    const WX_QUALITY = 85
    const WX_QUALITY_STEPS = [0.83, 0.80]
    // 尺寸缩小后的补偿：轻微锐化（缩小会损失细节/锐度，值越大越锐，0 关闭）+
    // 轻微对比度增强（弥补缩小带来的发灰，值越大越明显，0 关闭）
    const WX_SHARPEN_AMOUNT = 0.6
    const WX_CONTRAST_AMOUNT = 0.08

    // ============ 全局状态 ============
    const State = {
        files: [],          // 当前文件夹图片路径列表
        curIndex: -1,       // 当前索引
        firstIndex: -1,     // 打开时的索引
        mode: 'NOT_OVERFLOW',
        curTimes: 1.0,      // 放大倍数
        curAngle: 0,        // 旋转角度 0-3
        overHeight: 0,      // 漫画模式滚动偏移
        tmpNormal: false,   // 临时进入原图模式
        hasImage: false,
        selecting: false,   // 是否区域选择(截屏)
        chooseLarge: null,  // 筛选模式放大展示单张的序号(null=并排对比)
        chooseZoom: 1,      // 筛选模式并排对比时的放大倍数(1=贴合原大小)
        chooseCenter: null, // 放大后置于画面正中的归一化坐标 {nu,nv}(0~1)
        choosePan: { x: 0, y: 0 }, // 放大后的拖动平移量(像素)
        normalCenter: null, // 原图模式画面中心对应的图片归一化坐标 {nu,nv}；null=图片正中
        frameZoom: 1.0,     // 相框模式相对适屏的缩放倍数：1=适应窗口，>1=放大后可拖动
        frameCenter: null,  // 相框模式放大后画面锚点对应的图片归一化坐标 {nu,nv}；null=图片正中
        dialogOpening: false, // 打开对话框是否正在显示（防止重复弹出）
        shotPath: null,     // 截屏标注窗口对应的截图文件；关闭时把未保存的标注写回该文件并更新剪贴板
    }

    const API = window.electronAPI
    const VIEWPORT = document.getElementById('viewport')
    const imgSingle = document.getElementById('img-single')
    imgSingle.draggable = false // 禁用原生拖拽，避免放大拖动平移时误触 document 的 drop 处理
    const gifCanvas = document.getElementById('gif-canvas')
    const gifCtx = gifCanvas.getContext('2d')
    // 标注画布由 render/draw.js 管理（尺寸、清空、绘制都在模块内），renderer 不再直接持有
    const cartoonStage = document.getElementById('stage-cartoon')
    const chooseStage = document.getElementById('stage-choose')
    const chooseRestore = document.getElementById('choose-restore')
    const selMask = document.getElementById('sel-mask')
    const selCanvas = document.getElementById('sel-canvas')
    const selRectEl = document.getElementById('sel-rect')
    const focusBorders = document.getElementById('focus-borders')
    const toolbar = document.getElementById('toolbar')
    const toastEl = document.getElementById('toast')
    // 相框 / 原图模式比对 edited.src 原图用的覆盖层（与内容编辑里是同一个画布）
    const compareCanvas = document.getElementById('edit-compare-canvas')

    const margin = 5 // 相框模式预留边距

    // 当前图像元信息（自然尺寸等）
    let natW = 0, natH = 0

    // 原图模式平移偏移（拖拽/方向键累积，渲染 drawSingle 与平移 applyPan 共用）
    let panX = 0, panY = 0

    let toastTimer = null

    // ============ 工具函数 ============
    function fileUrl(p) {
        return 'file:///' + encodeURI(p.replace(/\\/g, '/')).replace(/#/g, '%23')
    }
    function fileBase(p) {
        const arr = String(p).replace(/\\/g, '/').split('/')
        return arr[arr.length - 1]
    }
    function getExt(p) {
        const b = fileBase(p)
        const i = b.lastIndexOf('.')
        return i === -1 ? '' : b.slice(i + 1).toLowerCase()
    }
    function fmtSize(s) {
        if (s >= 1024 * 1024 * 1024) return (s / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
        if (s >= 1024 * 1024) return (s / (1024 * 1024)).toFixed(2) + ' MB'
        if (s >= 1024) return (s / 1024).toFixed(2) + ' KB'
        return s + ' B'
    }
    function info(msg) {
        toastEl.textContent = msg
        // 顶部提示超宽时会省略，对完整内容挂 title，悬停即可看全文
        toastEl.title = msg || ''
        toastEl.classList.remove('hidden')
        clearTimeout(toastTimer)
        toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 1500)
        // 同时写入状态栏首栏，对齐原程序 Info() 写入状态栏的行为
        const stInfo = document.getElementById('st-info')
        if (stInfo) stInfo.textContent = msg
    }
    const fmtAngle = (a) => ((a % 4) + 4) % 4

    // ============ RAW 支持 ============
    // RAW 无法被浏览器解码，主进程会先解码出 raw.cache/<原名>.jpg（如 xx.CR2.jpg）供显示
    // （优先 LibRaw 插件解码，失败才用内嵌预览兜底）；这里按同一规则推导显示路径，避免异步查询。
    // 该缓存像素已由解码阶段按 EXIF 朝向摆正，故渲染端对 RAW 不再旋转
    // （完整旋转方案见 util/raw-rotate.js 顶部说明）。
    const RAW_EXT = ['crw', 'cr2', 'nef', 'orf', 'raf', 'rw2', 'arw', 'dng']
    function isRaw(p) { return RAW_EXT.includes(getExt(p || '')) }
    function displayPath(p) {
        if (!p || !isRaw(p)) return p
        const s = String(p)
        const i = s.lastIndexOf('\\')
        const dir = i === -1 ? '' : s.slice(0, i)
        // 缓存名保留原始文件名（含原后缀）：xx.CR2 -> raw.cache/xx.CR2.jpg，与主进程一致
        return dir + '\\raw.cache\\' + fileBase(p) + '.jpg'
    }
    // 显示用 URL：RAW 走缓存 JPG；v 非空时附加查询串，强制浏览器重新读取（覆盖保存后重开用）。
    // 没显式给 v 时用这张图的版本号：覆盖保存后浏览器会按 URL 缓存 file:// 图片，
    // 同路径再加载会拿到旧像素，版本号能让本进程里之后的所有加载都读到新文件。
    const fileVersions = new Map()
    let fileVersionTick = 0
    function bumpFileVersion(p) {
        if (!p) return 0
        const v = Date.now() + '-' + (++fileVersionTick)
        fileVersions.set(normalizePath(p), v)
        return v
    }
    function fileVersionOf(p) {
        return (p && fileVersions.get(normalizePath(p))) || 0
    }
    function srcUrl(p, v) {
        const u = fileUrl(displayPath(p))
        const ver = v || fileVersionOf(p)
        return ver ? u + '?v=' + ver : u
    }

    // ============ 应用日志 ============
    // 后台解码等日志走专用 app-log 频道收集到内存缓冲，通过右键菜单「应用日志」弹窗查看，不进状态栏
    const appLogLines = []
    const APP_LOG_MAX = 500
    function pushAppLog(msg) {
        const d = new Date()
        const pad = (n) => String(n).padStart(2, '0')
        const ts = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0')
        appLogLines.push('[' + ts + '] ' + String(msg))
        if (appLogLines.length > APP_LOG_MAX) appLogLines.splice(0, appLogLines.length - APP_LOG_MAX)
        refreshAppLogIfOpen()
    }
    function refreshAppLogIfOpen() {
        const dlg = document.getElementById('dlg-applog')
        const el = document.getElementById('applog-text')
        if (!dlg || !el || dlg.classList.contains('hidden')) return
        el.textContent = appLogLines.length ? appLogLines.join('\n') : '（暂无应用日志）'
        const box = dlg.querySelector('.applog-body')
        if (box) box.scrollTop = box.scrollHeight
    }
    function showAppLog() {
        const dlg = document.getElementById('dlg-applog')
        if (!dlg) { info('应用日志弹窗不可用'); return }
        const el = document.getElementById('applog-text')
        if (el) el.textContent = appLogLines.length ? appLogLines.join('\n') : '（暂无应用日志）'
        dlg.classList.remove('hidden')
        const box = dlg.querySelector('.applog-body')
        if (box) box.scrollTop = box.scrollHeight
    }

    // ============ 视图区尺寸 ============
    function viewW() { return VIEWPORT.clientWidth }
    function viewH() { return VIEWPORT.clientHeight }

    // ============ 图片加载 ============
    function currentFile() {
        return (State.curIndex >= 0 && State.files.length > 0) ? State.files[State.curIndex] : null
    }

    // 预加载图片至 img 并获取自然尺寸
    function loadImage(el, src) {
        return new Promise((resolve, reject) => {
            el.onload = () => resolve()
            el.onerror = () => reject(new Error('无法解析该图片(格式不受支持)'))
            el.src = src
        })
    }

    // ============ 渲染：相框/原图模式（单张） ============
    // 相框模式的适屏倍率：按旋转后的显示方向取整幅图刚好放下的比例，小图不自动放大。
    // 返回的是「图片像素 -> 屏幕像素」的绝对倍率；相框模式的用户缩放再乘在它上面。
    function singleFitScale() {
        const angle = fmtAngle(State.curAngle)
        const effNw = (angle % 2) ? natH : natW
        const effNh = (angle % 2) ? natW : natH
        if (!(effNw > 0) || !(effNh > 0)) return 1
        const availW = viewW() - margin * 2
        const availH = viewH() - margin * 2
        return Math.min(availW / effNw, availH / effNh, 1)
    }

    function drawSingle() {
        const file = currentFile()
        if (!file) { showPlaceholder(); return }
        // 隐藏其余模式
        chooseStage.style.display = 'none'
        cartoonStage.style.display = 'none'
        const angle = fmtAngle(State.curAngle)

        // NORMAL 用绝对倍率；相框模式用「适屏倍率 × 用户缩放」，
        // 这样窗口尺寸变化、旋转后仍能保持整幅图刚好放下，Ctrl+滚轮放大后也能保留缩放
        let f = State.curTimes
        if (State.mode === 'NOT_OVERFLOW') f = singleFitScale() * State.frameZoom
        State.curTimes = f
        const w = natW * f
        const h = natH * f

        // 位置（中心 + 平移）：相框模式放大后和原图模式都把锚点指向的图片内容点
        // 对准视口中心 + 平移；相框模式未放大时锚点为 null，固定视口居中（见 singleCenter）
        const cpos = singleCenter(w, h)
        // 单图模式不使用 90% 限幅，否则原图模式放大到超过窗口 90% 后无法继续变大
        imgSingle.style.maxWidth = 'none'
        imgSingle.style.maxHeight = 'none'
        imgSingle.style.left = (cpos.x - w / 2) + 'px'
        imgSingle.style.top = (cpos.y - h / 2) + 'px'
        imgSingle.style.width = w + 'px'
        imgSingle.style.height = h + 'px'
        imgSingle.style.transform = 'rotate(' + (angle * 90) + 'deg)'

        // 焦点边框
        if (State.mode === 'NOT_OVERFLOW') {
            // 传未旋转的 w/h，由 showFocusBorder 内部按 angle 交换宽高。
            // 若传 effNw/effNh（已按 angle 交换过）会再被交换一次，等于换回原方向，
            // 表现为旋转后边框不跟随图片（90°/270° 时宽高不变）。
            showFocusBorder(cpos.x, cpos.y, w, h, angle)
        } else {
            focusBorders.classList.add('hidden')
        }
        // GIF 自绘画布跟随同一套几何（缩放/旋转）
        gifSyncGeom()
        // 水印画布同样跟随图片几何，并重绘水印
        Watermark.sync()
        // 内容识别填充的遮罩 / 结果覆盖层也跟随图片几何
        Inpaint.sync()
        // 内容编辑底图（已压平的标注 / 填充）同样跟随图片几何
        ContentEdit.sync()
        // 单图浏览时的 edited.src 比对层同样跟随缩放 / 旋转 / 平移
        layoutBrowseCompare()
    }

    function showFocusBorder(cx, cy, w, h, angle) {
        let bw, bh
        if (angle % 2) { bw = h; bh = w } else { bw = w; bh = h }
        focusBorders.style.left = (cx - bw / 2) + 'px'
        focusBorders.style.top = (cy - bh / 2) + 'px'
        focusBorders.style.width = bw + 'px'
        focusBorders.style.height = bh + 'px'
        focusBorders.classList.remove('hidden')
    }

    // #img-single 的显示中心：相框模式（放大后）和原图模式都把锚点指向的内容点
    // 对准视口中心 + 平移 panX/panY；相框模式未放大时锚点为 null，固定视口居中。
    // 旋转会改变内容点相对元素中心的屏幕偏移，按 90° 步进正向换算
    // （CSS rotate 正角为顺时针、屏幕 y 向下：(lx,ly) -> (-ly,lx)）。
    // drawSingle 与 applyPan 共用，保证渲染与拖拽平移用同一套定位
    function singleCenter(w, h) {
        if (State.mode !== 'NORMAL' && State.mode !== 'NOT_OVERFLOW') {
            return { x: viewW() / 2, y: viewH() / 2 }
        }
        const anchor = State.mode === 'NORMAL' ? State.normalCenter : State.frameCenter
        const c = anchor || { nu: 0.5, nv: 0.5 }
        const lx = (c.nu - 0.5) * w
        const ly = (c.nv - 0.5) * h
        const ang = fmtAngle(State.curAngle)
        let ox = lx, oy = ly
        if (ang === 1) { ox = -ly; oy = lx }
        else if (ang === 2) { ox = -lx; oy = -ly }
        else if (ang === 3) { ox = ly; oy = -lx }
        return { x: viewW() / 2 - ox + panX, y: viewH() / 2 - oy + panY }
    }

    // 屏幕坐标 -> 图片归一化坐标 {nu,nv}；默认点击不在图片上（或图片未由 #img-single 显示）返回 null。
    // 用 imgSingle 的实际渲染矩形（getBoundingClientRect 已含旋转与平移）求相对元素中心的偏移，
    // 再按角度逆旋转回未旋转的图片坐标，与 singleCenter 的正向换算互逆
    // allowOutside = true 时不裁剪到图片范围，用于把光源中心放到画面外
    function imgNormCore(x, y, allowOutside) {
        if (!State.hasImage || !natW || !natH) return null
        if (State.mode !== 'NORMAL' && State.mode !== 'NOT_OVERFLOW') return null
        const r = imgSingle.getBoundingClientRect()
        if (!r.width || !r.height) return null
        const dx = x - (r.left + r.width / 2)
        const dy = y - (r.top + r.height / 2)
        const w = natW * State.curTimes
        const h = natH * State.curTimes
        const ang = fmtAngle(State.curAngle)
        let lx = dx, ly = dy
        if (ang === 1) { lx = dy; ly = -dx }
        else if (ang === 2) { lx = -dx; ly = -dy }
        else if (ang === 3) { lx = -dy; ly = dx }
        if (!allowOutside && (Math.abs(lx) > w / 2 || Math.abs(ly) > h / 2)) return null
        return { nu: lx / w + 0.5, nv: ly / h + 0.5 }
    }

    function imgNormFromClient(x, y) {
        return imgNormCore(x, y, false)
    }

    // 调色打光用：允许指针落在图片外，光源中心可以放到画外
    function imgNormFromClientFree(x, y) {
        return imgNormCore(x, y, true)
    }

    // 无图片（或未选择图片）时显示默认索引图：按视口等比缩放贴合，避免四周留白过大
    function showPlaceholder() {
        // 没有可操作的图片时退出内容编辑，避免画布停留在占位图上
        if (ContentEdit.isActive()) ContentEdit.exit(true)
        chooseStage.style.display = 'none'
        cartoonStage.style.display = 'none'
        focusBorders.classList.add('hidden')
        gifDetach()
        imgSingle.style.display = 'block'
        imgSingle.style.left = '50%'
        imgSingle.style.top = '50%'
        imgSingle.style.transform = 'translate(-50%,-50%)'
        imgSingle.style.width = 'auto'
        imgSingle.style.height = 'auto'
        // 用像素级上限约束，配合 50%+translate 实现居中且贴合视口（仅缩小不放大）
        imgSingle.style.maxWidth = Math.max(40, viewW() - 10) + 'px'
        imgSingle.style.maxHeight = Math.max(40, viewH() - 10) + 'px'
        if (imgSingle.getAttribute('src') !== 'res/index.jpg') {
            imgSingle.src = 'res/index.jpg'
        }
        natW = 0
        natH = 0
        State.hasImage = false
        syncPanCursor()
    }

    function hasAnyImage() { return State.files.length > 0 }

    // ============ 漫画模式 ============
    // 对应原版 DisplayCartoonModel：当前图及后续图按统一宽度纵向连排，
    // overHeight 为滚动偏移（向下滚动时为负，内容整体上移，超出视口部分被裁剪）。
    // 原版每帧同步裁剪绘制；这里改为复用固定 <img> 元素 + 视口裁剪：
    // 滚动时只更新 top，不重建 DOM、不重设已加载的 src，避免加载空窗导致的大片空白与跳变。
    const cartoonEls = []   // 复用的 <img> 元素池（按需增长，通常 4 个）
    let cartoonSlots = []   // 当前槽位对应的元素，顺序与显示序列一致
    const CARTOON_GAP = 5   // 图片之间的间距（对应原版 poorM）
    const CARTOON_DEFAULT_ZOOM = 0.8   // 漫画模式默认显示宽度（占窗口宽度的比例）

    function acquireCartoonEl(path, taken) {
        // 优先复用已在显示同一路径的元素，避免重设 src 造成闪烁
        let el = cartoonEls.find(e => e.dataset.path === path && !taken.includes(e))
        if (!el) {
            el = cartoonEls.find(e => !taken.includes(e))
            if (!el) {
                el = document.createElement('img')
                el.className = 'cartoon-img'
                el.draggable = false // 禁用原生拖拽，避免漫画模式上下拖动滚动时误触 document 的 drop 处理
                cartoonStage.appendChild(el)
                cartoonEls.push(el)
            }
        }
        return el
    }

    function drawCartoon() {
        if (!hasAnyImage()) { showPlaceholder(); return }
        chooseStage.style.display = 'none'
        imgSingle.style.display = 'none'
        focusBorders.classList.add('hidden')
        cartoonStage.style.display = 'block'
        const n = State.files.length
        // 显示当前及后续图片（最多3张，越界回绕）
        const showIdx = []
        for (let i = State.curIndex; i < State.curIndex + 3; i++) showIdx.push(((i % n) + n) % n)
        cartoonSlots = []
        for (let k = 0; k < showIdx.length; k++) {
            const path = State.files[showIdx[k]]
            const el = acquireCartoonEl(path, cartoonSlots)
            if (el.dataset.path !== path) {
                el.dataset.path = path
                el.dataset.loaded = ''
                el.style.display = 'none'
                loadImageFrom(el, path).then(() => {
                    if (el.dataset.path === path) { el.dataset.loaded = '1'; layoutCartoon() }
                }).catch(() => {
                    if (el.dataset.path === path) layoutCartoon() // 失败也要重排，避免卡在旧布局
                })
            }
            cartoonSlots.push(el)
        }
        layoutCartoon()
        preloadCartoonPrev()
    }

    function loadImageFrom(el, path, cb) {
        return new Promise((resolve, reject) => {
            const done = () => { if (el.naturalWidth) resolve() }
            el.onload = () => { if (cb) cb(); resolve() }
            el.onerror = () => reject(new Error('bad'))
            el.src = srcUrl(path)
        })
    }

    function layoutCartoon() {
        const zoom = cartoonZoom()
        // 缩放控制「显示区域宽度」：始终以窗口宽度为基准，最大铺满窗口，
        // 图片按比例整幅宽度显示，不会被左右裁掉。
        const availW = Math.max(1, viewW() * zoom)
        const left = (viewW() - availW) / 2
        let y = 0                      // 静态连排位置；滚动偏移交给舞台 transform，不反复改布局
        for (let k = 0; k < cartoonSlots.length; k++) {
            const im = cartoonSlots[k]
            const w = im.naturalWidth, h = im.naturalHeight
            // 未加载完成（或加载失败）时本张及后续都不定位，加载完成后再统一重排
            if (im.dataset.loaded !== '1' || !w || !h) { im.style.display = 'none'; break }
            const dispH = h * availW / w
            im.style.display = 'block'
            im.style.width = availW + 'px'
            im.style.height = dispH + 'px'
            im.style.left = left + 'px'
            im.style.top = y + 'px'
            if (k === 0) curPicHeight = dispH
            y += dispH + CARTOON_GAP
        }
        applyCartoonScroll()
    }

    // 漫画模式缩放倍数：沿用 State.curTimes（状态栏 / 标题栏显示的倍率），
    // 1 = 图片宽度铺满窗口；0.8 为默认宽度；不允许超过 1，保证图片始终完整显示。
    function cartoonZoom() {
        const z = Number(State.curTimes)
        return Number.isFinite(z) && z > 0 ? Math.max(0.1, Math.min(1, z)) : CARTOON_DEFAULT_ZOOM
    }

    // 滚动只平移整个舞台（合成器动画），不触发布局，保证顺滑
    function applyCartoonScroll() {
        cartoonStage.style.transform = 'translateY(' + Math.round(State.overHeight) + 'px)'
    }

    let curPicHeight = 0   // 当前图显示高度（滚动越界翻页判定用）

    // 某元素在漫画模式下的显示高度（与 layoutCartoon 同一套换算）
    function cartoonDispHeight(el) {
        if (!el) return 0
        const w = el.naturalWidth, h = el.naturalHeight
        if (!w || !h) return 0
        return h * Math.max(1, viewW() * cartoonZoom()) / w
    }

    function cartoonHeightByPath(path) {
        const el = cartoonEls.find(e => e.dataset.path === path && e.dataset.loaded === '1')
        return cartoonDispHeight(el)
    }

    // 预载上一张（不参与布局），上翻时能同步取到它的显示高度，保证翻页后滚动仍然连续
    function preloadCartoonPrev() {
        const n = State.files.length
        if (n < 2) return
        const path = State.files[((State.curIndex - 1) % n + n) % n]
        const el = acquireCartoonEl(path, cartoonSlots)
        el.style.display = 'none'   // 仅作预载，不显示（避免沿用上次定位残留）
        if (el.dataset.path === path) return
        el.dataset.path = path
        el.dataset.loaded = ''
        loadImageFrom(el, path).then(() => {
            if (el.dataset.path === path) el.dataset.loaded = '1'
        }).catch(() => {})
    }

    // ============ 漫画模式平滑滚动 ============
    // 滚轮/方向键只累积目标偏移，由 requestAnimationFrame 逐帧缓动逼近，
    // 把每格滚轮的瞬时大步长变成连续滑动；越界翻页判定移入动画帧，仍走 goStep 统一入口
    let cartoonTarget = 0     // 滚动目标（与 overHeight 同语义）
    let cartoonRAF = 0
    const CARTOON_EASE = 0.3  // 每帧逼近比例

    function cartoonScrollBy(delta) {
        if (!delta) return
        cartoonTarget += delta
        if (!cartoonRAF) cartoonRAF = requestAnimationFrame(cartoonScrollStep)
    }

    function cartoonScrollStep() {
        cartoonRAF = 0
        if (State.mode !== 'CARTOON') return
        const diff = cartoonTarget - State.overHeight
        if (Math.abs(diff) >= 1) {
            State.overHeight += diff * CARTOON_EASE
            if (Math.abs(cartoonTarget - State.overHeight) < 1) State.overHeight = cartoonTarget
        }
        // 越界翻页：向下越过当前图底部、向上越过当前图顶部（判定与原版一致）。
        // 判定放在平移之前，避免越界那一帧先平移到阈值外再翻页造成闪动
        if (curPicHeight > 0 && State.overHeight + curPicHeight < 0) { cartoonFlipNext(); return }
        if (State.overHeight >= 0) { cartoonFlipPre(); return }
        applyCartoonScroll()
        if (State.overHeight !== cartoonTarget) cartoonRAF = requestAnimationFrame(cartoonScrollStep)
    }

    // 越界翻页：原版是连续滚动（对应原版 OnMouseWheel 的 scrollOneTime - GetPrePicHeight()），
    // 翻页后必须把滚动偏移换成新图的残留位置，不能归零——归零会让画面瞬间跳到新图顶部，
    // 而且新偏移正好落在上翻阈值（>= 0）上，后续每来一次滚动事件都会再翻一张，
    // 表现为“突然跳到某张图”。
    function cartoonFlipNext() {
        const nextH = cartoonDispHeight(cartoonSlots[1])            // 下翻后的当前图高度
        let off = Math.min(-1, State.overHeight + curPicHeight + CARTOON_GAP)
        if (nextH > 0) off = Math.max(off, -nextH + 1)              // 残留不能超过新图高度
        curPicHeight = 0                                            // 新图高度未定时不做越界判定
        requestNav(1, off)
    }

    function cartoonFlipPre() {
        const n = State.files.length
        const path = n > 1 ? State.files[((State.curIndex - 1) % n + n) % n] : ''
        const preH = cartoonHeightByPath(path)                      // 上翻后的当前图高度（预载取得）
        let off = -1
        if (preH > 0) {
            off = Math.min(-1, Math.max(State.overHeight - CARTOON_GAP - preH, -preH + 1))
        }
        curPicHeight = 0
        requestNav(-1, off)
    }

    // 翻页/切模式/开图重置偏移后同步动画状态，避免残留目标把画面拉走
    function cartoonSyncScroll() {
        cartoonTarget = State.overHeight
        if (cartoonRAF) { cancelAnimationFrame(cartoonRAF); cartoonRAF = 0 }
    }

    // ============ 筛选模式 ============
    // 还原并排对比的放大/平移状态（回到贴合原大小）
    function resetChooseZoom() {
        State.chooseZoom = 1
        State.chooseCenter = null
        State.choosePan = { x: 0, y: 0 }
    }

    // 按当前放大倍数与平移量摆放单张对比图（zoom<=1 时交给 CSS 居中贴合）
    // 注意：left/top 相对各自的 .choose-div，中心与贴合尺寸都必须按「框」尺寸算，不能用整个视口宽度
    function layoutChooseImg(im) {
        const box = im.parentElement
        if (!box) return
        const W = box.clientWidth, H = box.clientHeight
        const nw = im.naturalWidth, nh = im.naturalHeight
        if (!nw || !nh || !W || !H) return
        if (State.chooseZoom <= 1) {
            im.style.width = ''
            im.style.height = ''
            im.style.maxWidth = '100%'
            im.style.maxHeight = '100%'
            im.style.left = '50%'
            im.style.top = '50%'
            im.style.transform = 'translate(-50%,-50%)'
            return
        }
        // 贴合尺寸（仅缩小不放大），再乘以放大倍数
        const s = Math.min(1, W / nw, H / nh)
        const dispW = nw * s * State.chooseZoom
        const dispH = nh * s * State.chooseZoom
        const c = State.chooseCenter || { nu: 0.5, nv: 0.5 }
        im.style.maxWidth = 'none'
        im.style.maxHeight = 'none'
        im.style.transform = 'none'
        im.style.width = dispW + 'px'
        im.style.height = dispH + 'px'
        im.style.left = (W / 2 - c.nu * dispW + State.choosePan.x) + 'px'
        im.style.top = (H / 2 - c.nv * dispH + State.choosePan.y) + 'px'
    }

    // 重排当前并排对比的两张图（缩放/拖动时调用，不重建 DOM）
    function layoutChooseImgs() {
        if (State.mode !== 'CHOOSE' || State.chooseLarge !== null) return
        const zoomed = State.chooseZoom > 1
        chooseStage.querySelectorAll('.choose-div').forEach(box => {
            box.classList.toggle('choose-zoomed', zoomed)
            const im = box.querySelector('img')
            if (im) layoutChooseImg(im)
        })
        syncChooseRestoreBtn()
    }

    // 「还原大小」按钮仅在筛选模式放大后出现
    function syncChooseRestoreBtn() {
        const show = State.mode === 'CHOOSE' && State.chooseLarge === null && State.chooseZoom > 1 && hasAnyImage()
        chooseRestore.classList.toggle('hidden', !show)
    }

    // 单击：两张图同时再放大一倍，并把点击位置置于画面正中
    function zoomChoose(box, clientX, clientY) {
        if (State.mode !== 'CHOOSE' || State.chooseLarge !== null) return
        const im = box.querySelector('img')
        if (!im || !im.naturalWidth) return
        // 用图片当前实际渲染矩形反推点击处的归一化坐标（放大后再点可重新定位）
        const r = im.getBoundingClientRect()
        if (!r.width || !r.height) return
        const nu = (clientX - r.left) / r.width
        const nv = (clientY - r.top) / r.height
        State.chooseCenter = { nu: Math.max(0, Math.min(1, nu)), nv: Math.max(0, Math.min(1, nv)) }
        // 每次单击在当前倍数基础上再放大一倍（2x → 4x → 8x …）
        State.chooseZoom = State.chooseZoom > 1 ? State.chooseZoom * 2 : 2
        State.choosePan = { x: 0, y: 0 }
        layoutChooseImgs()
        info('已放大' + State.chooseZoom + '倍：点击处居中，可拖动平移；双击放大单张')
    }

    // 并排对比中每张图右上角的删除按钮（效果等同 Ctrl+点击该图）
    // leftShift：左侧那张左移，避开画面中央的「还原大小」按钮与提示
    function chooseDelBtn(sel, leftShift) {
        const btn = document.createElement('div')
        btn.className = 'choose-del' + (leftShift ? ' choose-del-shift' : '')
        btn.textContent = '删除'
        // 阻止冒泡，避免被舞台的单击/双击/拖动逻辑误判
        btn.addEventListener('mousedown', (e) => e.stopPropagation())
        btn.addEventListener('dblclick', (e) => e.stopPropagation())
        btn.addEventListener('click', (e) => {
            e.stopPropagation()
            delChoose(sel)
        })
        return btn
    }

    function drawChoose() {
        if (!hasAnyImage()) { showPlaceholder(); return }
        imgSingle.style.display = 'none'
        cartoonStage.style.display = 'none'
        chooseStage.style.display = 'block'
        focusBorders.classList.add('hidden')
        chooseStage.innerHTML = ''
        const num = 2
        const idx = []
        for (let i = 0; i < num; i++) idx.push((State.curIndex + i) % State.files.length)
        State.chooseIdx = idx

        // 双击放大展示单张（再次双击还原为并排对比）
        if (State.chooseLarge !== null) {
            const sel = Math.max(0, Math.min(num - 1, State.chooseLarge))
            const box = document.createElement('div')
            box.className = 'choose-div choose-large'
            box.dataset.sel = String(sel)
            box.style.width = viewW() + 'px'
            box.style.left = '0px'
            const im = document.createElement('img')
            im.draggable = false
            im.style.maxWidth = '100%'
            im.style.maxHeight = '100%'
            im.style.position = 'absolute'
            im.style.top = '50%'
            im.style.left = '50%'
            im.style.transform = 'translate(-50%,-50%)'
            im.src = srcUrl(State.files[idx[sel]])
            box.appendChild(im)
            const lbl = document.createElement('div')
            lbl.className = 'choose-info'
            lbl.textContent = '第 ' + (sel + 1) + ' 张（双击还原对比）'
            box.appendChild(lbl)
            box.appendChild(chooseDelBtn(sel))
            chooseStage.appendChild(box)
            syncChooseRestoreBtn()
            return
        }

        const gap = 5
        const availW = viewW() - gap * (num - 1)
        const partW = availW / num
        const zoomed = State.chooseZoom > 1
        for (let i = 0; i < num; i++) {
            const box = document.createElement('div')
            box.className = 'choose-div'
            box.dataset.sel = String(i)
            box.style.width = partW + 'px'
            box.style.left = (i * (partW + gap)) + 'px'
            const im = document.createElement('img')
            im.draggable = false
            im.style.position = 'absolute'
            im.style.top = '50%'
            im.style.left = '50%'
            im.style.maxWidth = '100%'
            im.style.maxHeight = '100%'
            im.style.transform = 'translate(-50%,-50%)'
            im.src = srcUrl(State.files[idx[i]])
            im.addEventListener('load', () => layoutChooseImg(im))
            box.appendChild(im)
            const lbl = document.createElement('div')
            lbl.className = 'choose-info'
            lbl.textContent = '第 ' + (i + 1) + ' 张：' + fileBase(State.files[idx[i]]) +
                (zoomed ? '\n拖动平移 / 双击放大单张' : '\n单击放大2倍 / 双击放大单张 / Ctrl+点击或右上角删除')
            box.appendChild(lbl)
            box.appendChild(chooseDelBtn(i, i === 0))
            chooseStage.appendChild(box)
        }
        if (zoomed) layoutChooseImgs()
        syncChooseRestoreBtn()
        info(zoomed ? '可拖动平移画面；双击放大单张；点「还原大小」复位' : '单击放大2倍对比；双击放大单张；Ctrl+点击或右上角「删除」')
    }

    // ============ 主渲染入口 ============
    function render() {
        if (!currentFile()) {
            stopBrowseCompare()
            if (State.mode === 'CARTOON' || State.mode === 'CHOOSE') showPlaceholder()
            else { imgSingle.style.display = 'block'; drawSingle() }
            syncGif()
            updateStatus()
            syncChooseRestoreBtn()
            syncPanCursor()
            return
        }
        // 离开单图模式 / 进入内容编辑时结束浏览比对，避免覆盖层留在画面上
        if ((State.mode !== 'NOT_OVERFLOW' && State.mode !== 'NORMAL') || ContentEdit.isActive()) {
            stopBrowseCompare()
        }
        imgSingle.style.display = State.mode === 'NOT_OVERFLOW' || State.mode === 'NORMAL' ? 'block' : 'none'
        switch (State.mode) {
            case 'NOT_OVERFLOW':
            case 'NORMAL':
                drawSingle()
                break
            case 'CARTOON':
                drawCartoon()
                break
            case 'CHOOSE':
                drawChoose()
                break
        }
        syncGif()
        updateStatus()
        // updateStatus 会清空临时提示；比对中把提示补回来
        if (cmpBrowsing) setSt('st-info', BROWSE_COMPARE_HINT)
        updateTitle()
        syncChooseRestoreBtn()
        syncPanCursor()
    }

    // 与占位显示一致：都按视口贴合显示默认索引图
    function showIndexPic() { showPlaceholder() }

    // ============ 打开图片 ============
    async function openFile(p, reload) {
        // 内容编辑绑定的是某一张具体图片，换图 / 换目录时先退出；
        // 有未保存的填充结果时先确认，取消就留在当前图
        if (ContentEdit.isActive() && !(await ContentEdit.requestExit({ silent: true }))) return false
        const res = await API.Invoke({ type: 'scan-folder', path: p })
        if (!res || !res.files) { info('该文件夹无图片'); return false }
        // 传入的是具体文件（拖入/双击）且父目录扫不出任何图片：真实原因是文件本身格式不支持
        if (res.files.length === 0) {
            info(getExt(p) ? '不支持的图片格式: ' + fileBase(p) : '该文件夹无图片')
            return false
        }
        if (res.curIndex < 0) info('不支持的图片格式: ' + fileBase(p))
        State.files = res.files
        State.curIndex = res.curIndex >= 0 ? res.curIndex : 0
        State.firstIndex = State.curIndex
        // 打开新文件夹时清空翻页队列，避免残留请求作用到新序列
        navBusy = false
        pendingNav = 0
        State.curTimes = State.mode === 'CARTOON' ? CARTOON_DEFAULT_ZOOM : 1.0
        State.overHeight = 0
        State.normalCenter = null
        State.frameZoom = 1.0
        State.frameCenter = null
        panX = 0; panY = 0
        cartoonSyncScroll()
        State.chooseLarge = null
        resetChooseZoom()
        gif.paused = false   // 换图后重新播放
        try {
            // 覆盖保存后重新打开时换个版本号，避免浏览器按同 URL 命中旧缓存
            if (reload) bumpFileVersion(p)
            await loadImage(imgSingle, srcUrl(currentFile()))
            natW = imgSingle.naturalWidth
            natH = imgSingle.naturalHeight
            State.hasImage = true
        } catch (e) {
            natW = natH = 0
            State.hasImage = false
            info('无法显示: ' + fileBase(currentFile()))
        }
        resetAngle()
        chooseStage.style.display = 'none'
        render()
        return true
    }

    // 依拍摄方向自动摆正（对应原 SetAngleWithExif）。
    // 拍照朝向（EXIF Orientation）统一交给浏览器：styles.css 里 #img-single 用默认的
    // image-orientation: from-image，Chromium 绘制时直接把带旋转标记的 JPG 摆正，
    // 且 naturalWidth/Height 返回摆正后的尺寸，与 canvas drawImage（始终按朝向绘制）
    // 是同一套朝向，所以这里不能再按 EXIF 角度做一次 transform，否则会重复旋转
    // （6/8 朝向会歪 180°，表现为照片上下颠倒）。
    // 因此 State.curAngle 的语义是“用户手动旋转的 90° 整数倍”（绘制时 transform: rotate(curAngle*90deg)），
    // 换图/重载时必须清零，否则上一张的手动旋转会带到新图上（原程序每张图也重新取值）。
    // RAW 无需特殊处理：缓存像素已在解码阶段按 EXIF 朝向摆正，且缓存 JPG 不携带朝向标记
    // （完整旋转方案见 util/raw-rotate.js 顶部说明）。
    function resetAngle() {
        State.curAngle = 0
    }

    function loadAndApply() {
        // 换图后底图 / 遮罩都会失效，先退出内容编辑（静默，随后的 render 会重绘）
        if (ContentEdit.isActive()) ContentEdit.exit(true)
        const f = currentFile()
        if (!f) { showIndexPic(); State.hasImage = false; return Promise.resolve() }
        chooseStage.style.display = 'none'
        // 漫画模式翻页时舞台保持可见（goStep 已立即 render），imgSingle 仅作后台预载
        if (State.mode !== 'CARTOON') {
            imgSingle.style.display = 'block'
            cartoonStage.style.display = 'none'
        }
        State.chooseLarge = null
        resetChooseZoom()
        gif.paused = false   // 换图后重新播放
        resetAngle()
        // 换图后的原图模式视角：继承上一张的平移量与画面中心锚点（连续翻页查看同一区域不跳位），
        // 其它模式复位，新图从图片正中开始展示
        if (State.mode !== 'NORMAL') {
            panX = 0; panY = 0
            State.normalCenter = null
            // 相框模式每张图都从「适应窗口」开始，不继承上一张的放大与拖动
            State.frameZoom = 1.0
            State.frameCenter = null
        }
        return loadImage(imgSingle, srcUrl(f)).then(async () => {
            natW = imgSingle.naturalWidth
            natH = imgSingle.naturalHeight
            State.hasImage = true
            State.curTimes = State.curTimes || 1.0
            render()
        }).catch(() => {
            natW = natH = 0
            State.hasImage = false
            showUnsupported(f)
        })
    }

    // RAW 的缓存 JPG 在后台线程生成，就绪后主进程推送 raw-cache-ready，
    // 若正是当前显示的文件则刷新重载（相框/原图重新加载，漫画/筛选重建舞台）
    function rawCacheRefresh(cachePath) {
        const f = currentFile()
        if (!f || !isRaw(f)) return
        if (normalizePath(displayPath(f)) !== normalizePath(cachePath)) return
        if (State.mode === 'CARTOON' || State.mode === 'CHOOSE') render()
        else loadAndApply()
    }

    function normalizePath(p) {
        return String(p || '').replace(/\\/g, '/').toLowerCase()
    }

    function showUnsupported(f) {
        chooseStage.style.display = 'none'
        cartoonStage.style.display = 'none'
        focusBorders.classList.add('hidden')
        gifDetach()
        imgSingle.style.display = 'block'
        imgSingle.style.transform = ''
        imgSingle.style.width = 'auto'
        imgSingle.style.height = 'auto'
        imgSingle.style.left = '50%'
        imgSingle.style.top = '50%'
        // 未能解码显示时用文字提示
        imgSingle.style.cssText = ''
        const prev = imgSingle.getAttribute('data-err')
        if (prev !== f) {
            imgSingle.style.cssText = 'position:absolute;max-width:80%;max-height:80%;'
            imgSingle.style.transform = 'translate(-50%,-50%)'
            imgSingle.style.left = '50%'
            imgSingle.style.top = '50%'
        }
        State.hasImage = false
        zoom_dummy = true
        syncPanCursor()
    }

    // 供状态刷新
    function updateStatus() {
        if (!hasAnyImage()) {
            setSt('st-times', '')
            setSt('st-order', '0/0')
            setSt('st-size', '')
            setSt('st-filesize', '')
            setSt('st-exif', '无拍摄信息')
            return
        }
        // 已浏览到图片时清空残留的临时提示（如打开前的“请选择图片”），避免一直显示。
        // 水印子模式下状态栏要保留日期来源提示，刷新视图时不能清掉。
        if (ContentEdit.currentSub() !== 'watermark') setSt('st-info', '')
        setSt('st-times', State.curTimes.toFixed(2) + 'x')
        let passed = State.curIndex - State.firstIndex + 1
        if (passed <= 0) passed += State.files.length
        setSt('st-order', passed + '/' + State.files.length)
        setSt('st-size', natW + ' × ' + natH)
        API.Invoke({ type: 'file-size', path: currentFile() }).then(s => {
            if (s) setSt('st-filesize', fmtSize(s))
        })
        readExif()
    }

    function setSt(id, v) {
        const el = document.getElementById(id)
        if (el) el.textContent = v
    }
    let lastExifKey = ''
    // 没有拍摄信息时，状态栏改为显示日期，取值规则与水印一致：
    // EXIF 拍摄时间 → 文件名 → 文件修改时间（见 util/image-date.js）。
    // 非 EXIF 来源属于推测，标注出来便于用户判断是否可信。
    const DATE_SOURCE_TEXT = { exif: 'EXIF', name: '文件名', mtime: '修改时间' }
    function dateStatusText(d) {
        if (!d || !d.ok || !d.date) return '无拍摄信息'
        const src = DATE_SOURCE_TEXT[d.source] || '文件'
        return '日期：' + d.date + '（' + src + (d.guessed ? '推测' : '') + '）'
    }
    function readExif() {
        const f = currentFile()
        if (!f) return
        const key = f + '@' + (Date.now() / 1000 >> 0)
        if (key === lastExifKey) return
        lastExifKey = key
        API.Invoke({ type: 'exif-info', path: f }).then(ei => {
            if (!currentFile() || currentFile() !== f) return
            if (ei && ei.ok && ei.text) {
                setSt('st-exif', ei.text)
                return
            }
            // 无拍摄信息：按水印的日期规则补一个日期，仍取不到则保持「无拍摄信息」
            return API.Invoke({ type: 'image-date', path: f }).then(d => {
                if (!currentFile() || currentFile() !== f) return
                setSt('st-exif', dateStatusText(d))
            })
        }).catch(() => {})
    }

    function updateTitle() {
        const f = currentFile()
        const name = f ? fileBase(f) : '图片浏览器'
        const times = f ? (State.curTimes.toFixed(1) + 'x') : ''
        API.CallSys({ type: 'set-window-title', title: name + (times ? ' ' + times : '') + ' - PicSee' })
    }

    // ============ 导航 ============
    // 翻页统一入口：加载中不再叠加请求，只记住最新方向，本次加载完成后再走一步。
    // 这样快速滚动/连按方向键时不会堆积大量图片加载，也不会重复触发打开操作。
    let navBusy = false
    let pendingNav = 0
    let pendingNavOffset                        // 漫画滚动越界翻页携带的连续滚动残留（undefined 表示普通翻页）
    async function goStep(dir, cartoonOffset) {
        // 翻页会丢弃内容编辑里尚未保存的结果：先确认，取消就停在当前图
        if (ContentEdit.isActive() && !(await ContentEdit.requestExit({ silent: true }))) return false
        // 漫画模式越界翻页沿用残留偏移，保持滚动连续；其它情况一律归零
        State.overHeight = cartoonOffset === undefined ? 0 : cartoonOffset
        cartoonSyncScroll()
        if (dir < 0) prevStep()
        else nextStep()
        // 转满一周回到起始图片时提醒（对应原 JumpToNext/JumpToPre 返回 false 的“浏览结束”）
        if (State.curIndex === State.firstIndex) info('浏览结束，已回到起始图片')
        // 漫画模式：立即重排舞台保证滚动连续；imgSingle 转后台预载，供切回其它模式直接显示
        if (State.mode === 'CARTOON') {
            render()
            loadAndApply()
            return Promise.resolve()
        }
        return loadAndApply()
    }
    function requestNav(dir, cartoonOffset) {
        if (!hasAnyImage()) { info('请选择图片'); openImageDialog(); return }
        pendingNav = dir
        pendingNavOffset = cartoonOffset
        drainNav()
    }
    function drainNav() {
        if (navBusy || pendingNav === 0) return
        const dir = pendingNav
        const offset = pendingNavOffset
        pendingNav = 0
        pendingNavOffset = undefined
        navBusy = true
        const done = () => {
            navBusy = false
            if (pendingNav !== 0) drainNav()
        }
        Promise.resolve(goStep(dir, offset)).then(done, done)
    }
    function toPre() { requestNav(-1) }
    function toNext() { requestNav(1) }

    function nextStep() {
        if (State.curIndex === State.files.length - 1) State.curIndex = 0
        else State.curIndex++
    }
    function prevStep() {
        if (State.curIndex === 0) State.curIndex = State.files.length - 1
        else State.curIndex--
    }
    // 漫画模式下翻页同样走统一入口，避免滚动越界时连续翻页
    function cartoonNext() { requestNav(1) }
    function cartoonPre() { requestNav(-1) }

    // ============ 放大/缩小/旋转/还原 ============
    // 以指针为中心缩放：放大 / 缩小各一格滚轮约 10%。
    // px/py 为客户端坐标；工具栏按钮没有指针位置时传 undefined，按视口中心处理。
    // 相框模式：frameZoom 是相对适屏的倍数，放大后把指针下的内容点设为锚点，
    // 并让该点停在指针处；缩回适屏以内时恢复居中（相框模式应完整显示整幅图）。
    // 原图模式：curTimes 仍是绝对倍率，同样保持指针下的内容点不动。
    function enlarge(px, py) { zoomAt(1.1, px, py) }
    function narrow(px, py) { zoomAt(1 / 1.1, px, py) }

    // 漫画模式缩放：控制显示区域宽度（图片始终完整显示），
    // 纵向按指针处的内容位置补偿滚动偏移，缩放时画面不会向上/向下跳。
    function cartoonZoomAt(factor, px, py) {
        if (!State.hasImage || State.mode !== 'CARTOON') return
        const z0 = cartoonZoom()
        const z = Math.max(0.1, Math.min(1, z0 * factor))
        if (Math.abs(z - z0) < 1e-6) return
        const vr = VIEWPORT.getBoundingClientRect()
        const oldH = curPicHeight
        // 纵向锚点：指针落在当前图上的位置（没有指针时用视口中心）
        const anchorY = Number.isFinite(py) ? py - vr.top : viewH() / 2
        const v = oldH > 0 ? Math.max(0, Math.min(1, (anchorY - State.overHeight) / oldH)) : 0
        State.curTimes = z
        layoutCartoon()
        // 保持指针处的内容点不动：图片变高/变矮后同步修正滚动偏移
        const newH = curPicHeight
        if (oldH > 0 && newH > 0) {
            const next = State.overHeight + v * oldH - v * newH
            State.overHeight = Math.max(-newH + 1, Math.min(-1, next))
            applyCartoonScroll()
        }
        cartoonSyncScroll()
        updateStatus()
        updateTitle()
    }

    function zoomAt(factor, px, py) {
        if (State.mode === 'CHOOSE') return
        if (State.mode === 'CARTOON') { cartoonZoomAt(factor, px, py); return }
        if (!State.hasImage || !natW || !natH) return
        const vr = VIEWPORT.getBoundingClientRect()
        if (!Number.isFinite(px) || !Number.isFinite(py)) {
            px = vr.left + viewW() / 2
            py = vr.top + viewH() / 2
        }
        // 缩放前指针下的图片内容点：缩放后把这个点固定在指针处
        const n = imgNormFromClient(px, py)
        const panToPointer = () => {
            panX = (px - vr.left) - viewW() / 2
            panY = (py - vr.top) - viewH() / 2
        }

        if (State.mode === 'NOT_OVERFLOW') {
            // 实际倍率上限 20 倍：相框模式按适屏倍率换算成相对倍率
            const fit = singleFitScale()
            const maxZoom = Math.max(1, 20 / Math.max(fit, 0.0001))
            const z = Math.min(maxZoom, Math.max(0.05, State.frameZoom * factor))
            if (z === State.frameZoom) return
            State.frameZoom = z
            if (z <= 1 + 1e-6) {
                // 整幅图能完整放下，恢复相框模式的居中展示
                State.frameZoom = 1
                State.frameCenter = null
                panX = 0; panY = 0
            } else if (n) {
                State.frameCenter = n
                panToPointer()
            }
            render()
            return
        }

        // 原图模式保持原有的绝对倍率语义（最小 0.05，不额外限制上限）
        const s = Math.max(0.05, State.curTimes * factor)
        if (!(s > 0) || s === State.curTimes) return
        State.curTimes = s
        if (n) {
            State.normalCenter = n
            panToPointer()
        }
        render()
    }
    // 内容编辑期间锁定画面朝向：所有编辑（框选 / 笔刷 / 导出）都按进入编辑时的角度处理，
    // 旋转与「还原角度及缩放」不再响应；退出内容编辑后恢复正常。
    function turnRight() {
        if (ContentEdit.isActive()) return
        State.curAngle++
        render()
    }
    function turnLeft() {
        if (ContentEdit.isActive()) return
        State.curAngle--
        render()
    }
    function initPara() {
        if (ContentEdit.isActive()) return
        State.curTimes = State.mode === 'CARTOON' ? CARTOON_DEFAULT_ZOOM : 1.0
        State.curAngle = 0
        State.normalCenter = null   // 还原视角：画面中心回到图片正中
        State.frameZoom = 1.0       // 相框模式回到适应窗口
        State.frameCenter = null
        panX = 0; panY = 0
        render()
    }

    // ============ 删除 ============
    // 删除统一走主进程：优先回收站，回收站不可用时移动到同目录的 _del 目录
    async function delCurFile() {
        if (!hasAnyImage()) return
        const f = currentFile()
        const r = await API.Invoke({ type: 'delete-file', path: f })
        if (!r || !r.ok) { info((r && r.err) || '删除失败'); return }
        const msg = deleteResultText(r) + fileBase(f)
        State.files.splice(State.curIndex, 1)
        if (State.files.length === 0) {
            State.curIndex = -1; State.hasImage = false; showIndexPic(); render()
            info(msg)   // 放在 render 之后：状态栏刷新会清空 st-info
            return
        }
        if (State.curIndex > State.files.length - 1) State.curIndex = State.files.length - 1
        if (State.firstIndex >= 0) State.firstIndex = Math.max(0, Math.min(State.firstIndex, State.files.length - 1))
        await loadAndApply()
        info(msg)
    }

    // 删除结果提示：区分回收站与 _del 目录
    function deleteResultText(r) {
        return r.via === 'trash' ? '已删除并进入回收站: ' : '回收站不可用，已移动到 _del 目录: '
    }

    // ============ 复制/移动 ============
    async function copyCurFile() {
        const f = currentFile()
        if (!f) { info('请先打开一张图片'); return }
        const r = await API.Invoke({ type: 'copy-file', path: f })
        if (!r.ok) { info(r.err); return }
        await API.Invoke({ type: 'clipboard-put-files', files: [f] })
        info('图片已复制到_copied目录,并放入剪贴板')
    }
    async function moveCurFile() {
        const f = currentFile()
        if (!f) { info('请先打开一张图片'); return }
        const r = await API.Invoke({ type: 'move-file', path: f })
        if (!r.ok) { info(r.err || '移动失败'); return }
        info('已移动文件到 ' + r.dst)
        // 文件已被移动到 _moved，原路径已不存在，直接从浏览序列中移除（不能再按原路径删除）
        State.files.splice(State.curIndex, 1)
        State.chooseLarge = null
        resetChooseZoom()
        if (State.files.length === 0) {
            State.curIndex = -1
            State.hasImage = false
            showIndexPic()
            render()
            return
        }
        if (State.curIndex > State.files.length - 1) State.curIndex = State.files.length - 1
        if (State.firstIndex >= 0) State.firstIndex = Math.min(State.firstIndex, State.files.length - 1)
        loadAndApply()
    }

    // ============ 标记 ============
    const MARK_KEY = 'picsee.mark'
    function markCur() { if (currentFile()) { localStorage.setItem(MARK_KEY, currentFile()); info('标记成功') } }
    function goMark() {
        const p = localStorage.getItem(MARK_KEY)
        if (!p) { info('未设置标记'); return }
        API.Invoke({ type: 'exist', path: p }).then(ex => {
            if (!ex) { info('标记已失效！该图片不存在！'); return }
            State.curTimes = 1.0; State.curAngle = 0
            State.normalCenter = null
            State.frameZoom = 1.0
            State.frameCenter = null
            panX = 0; panY = 0
            // 需重新扫描
            API.Invoke({ type: 'scan-folder', path: p }).then(res => {
                if (res && res.files.length) {
                    State.files = res.files
                    State.curIndex = res.curIndex >= 0 ? res.curIndex : 0
                    State.firstIndex = State.curIndex
                    loadAndApply()
                }
            })
        })
    }

    // ============ 标注 ============
    // 具体实现见 render/draw.js（操作条、颜色/粗细/字号、笔画与文字、参数记忆都在该模块内），
    // 这里只注入宿主回调：提示、整屏重绘、导出当前画面与视口尺寸。
    Draw.init({
        info,
        render,
        saveScreen,
        viewW,
        viewH,
        // 操作条比窗口还宽时加宽窗口
        widenWindow: (width) => API.Invoke({ type: 'widen-window', width }),
    })
    // 标注画布与视口等大，尺寸变化时交给模块重设（各重绘点仍按这个名字调用）
    const resizeAnnot = () => Draw.resize()

    // ============ 添加水印 ============
    // 具体实现见 render/watermark.js（操作条、文字/日期/位置/不透明度/颜色、拖动定位、
    // 参数记忆与保存都在该模块内），这里只注入宿主回调。
    Watermark.init({
        info,
        invoke: API.Invoke,
        loadFull: loadFullImage,
        currentFile,
        normFromClient: imgNormFromClient,
        // 操作条内的 Enter / Esc 交给内容编辑统一处理（保存 / 退出）
        editKey: (e) => ContentEdit.editKey(e),
        // 水印操作条比窗口还宽时，让主进程把窗口加宽到能完整显示
        widenWindow: (width) => API.Invoke({ type: 'widen-window', width }),
    })

    // ============ 内容识别填充 ============
    // 具体实现见 render/inpaint.js（遮罩笔刷、应用/保存/撤销都在该模块内），
    // 这里只注入宿主回调：原图加载、坐标换算、主进程调用与操作条加宽窗口。
    Inpaint.init({
        info,
        render,
        invoke: API.Invoke,
        // 内容编辑里填充以「已压平的底图」为基线，而不是磁盘上的原图
        loadFull: loadFullForEdit,
        // 按住空格对比处理前时，判断 fullImage 是否就是宿主底图本身（是的话要先复制再回填）
        getBaseCanvas: () => (ContentEdit && ContentEdit.getBaseCanvas ? ContentEdit.getBaseCanvas() : null),
        currentFile,
        normFromClient: imgNormFromClient,
        angle: () => fmtAngle(State.curAngle),
        viewW,
        viewH,
        // 操作条内的 Enter / Esc 交给内容编辑统一处理（保存 / 退出）
        editKey: (e) => ContentEdit.editKey(e),
        widenWindow: (width) => API.Invoke({ type: 'widen-window', width }),
        // 填充里普通滚轮缩放、空格 / 中键拖动平移：只改主界面平移量，覆盖层和底图跟着走
        panBy: (dx, dy) => {
            panX += dx
            panY += dy
            applyPan()
        },
        zoomAt: (factor, px, py) => zoomAt(factor, px, py),
        // 覆盖保存后重读文件（显示与全尺寸基线），见 reloadInpaintFile
        reloadFile: reloadInpaintFile,
        // 高清 / 放大换整张底图时同步内容编辑的底图，否则屏幕上还是旧画面
        replaceBase: (canvas) => ContentEdit.replaceBase(canvas),
    })

    // ============ 液化 ============
    // 具体实现见 render/liquify.js（框选区域、9 个手动工具、场、撤销、覆盖层都在模块内）。
    // 液化自己维护缩放 / 平移视图（框选后放大到窗口里），这里只注入坐标无关的宿主回调。
    // 源图由内容编辑在启动时直接传入已压平的底图，所以这里不需要 loadFull。
    Liquify.init({
        info,
        render,
        invoke: API.Invoke,
        currentFile,
        angle: () => fmtAngle(State.curAngle),
        viewW,
        viewH,
        // 操作条内的 Enter / Esc 交给内容编辑统一处理（保存 / 退出）
        editKey: (e) => ContentEdit.editKey(e),
        widenWindow: (width) => API.Invoke({ type: 'widen-window', width }),
    })

    // ============ 磨皮 ============
    // 自动识别人脸 + 自适应肤色生成蒙版，WebGL2 实时预览；保存时按原图分辨率导出。
    // 同样以内容编辑底图为源图，笔刷 / 滑块都按原图像素计。
    Retouch.init({
        info,
        render,
        invoke: API.Invoke,
        currentFile,
        angle: () => fmtAngle(State.curAngle),
        viewW,
        viewH,
        editKey: (e) => ContentEdit.editKey(e),
        widenWindow: (width) => API.Invoke({ type: 'widen-window', width }),
    })

    // ============ 调色 ============
    // 通透（去灰 / 去雾）+ 亮度 / 对比度 / 饱和度 / 色温，WebGL2 实时预览，保存按原图分辨率导出。
    Grade.init({
        info,
        render,
        invoke: API.Invoke,
        normFromClient: imgNormFromClient,
        // 打光时光源中心可以放到画面外
        normFromClientFree: imgNormFromClientFree,
        editKey: (e) => ContentEdit.editKey(e),
        widenWindow: (width) => API.Invoke({ type: 'widen-window', width }),
        // 蒙版涂抹时按住空格拖动平移：只改主界面的平移量，画布 / 底图 / 覆盖层统一跟着走
        panBy: (dx, dy) => {
            panX += dx
            panY += dy
            applyPan()
        },
        // 调色覆盖层上的普通滚轮缩放画面（Ctrl+滚轮留给笔刷大小）
        zoomAt: (factor, px, py) => zoomAt(factor, px, py),
    })

    // ============ 构图 ============
    // 镜头畸变 / 水平调平 / 裁切画面：以内容编辑底图为源图，预览按屏幕尺寸重绘，
    // 切换子模式时把畸变和调平压进底图，裁切框留到统一保存时再裁。
    // 具体实现见 render/geometry.js，几何反查与重采样见 render/geometry-warp.js。
    Geometry.init({
        info,
        render,
        invoke: API.Invoke,
        // 当前文件：预览按输出格式决定空边显示（JPEG 变黑、PNG / WebP 透明）
        currentFile,
        normFromClient: imgNormFromClient,
        normFromClientFree: imgNormFromClientFree,
        editKey: (e) => ContentEdit.editKey(e),
        widenWindow: (width) => API.Invoke({ type: 'widen-window', width }),
        panBy: (dx, dy) => {
            panX += dx
            panY += dy
            applyPan()
        },
        zoomAt: (factor, px, py) => zoomAt(factor, px, py),
        // 当前浏览朝向（0~3 个 90°）：裁切比例 / 状态尺寸要按屏幕方向换算
        angle: () => fmtAngle(State.curAngle),
    })

    // ============ 内容编辑 ============
    // 把标注 / 水印 / 填充 / 液化整合为一个模式：左侧图标切换子模式，切换时把当前子模式
    // 已产生的效果压平到底图，统一保存 / 退出放在顶部操作条（见 render/edit.js）。
    ContentEdit.init({
        info,
        render,
        currentFile,
        canUse: () => State.mode !== 'CARTOON' && State.mode !== 'CHOOSE',
        // 底图按原图分辨率加载（RAW 用全尺寸解码缓存）
        loadBase: () => loadFullImage(currentFile()),
        // 把标注按当前缩放 / 旋转反向映射到底图（自然方向），保存与切换共用
        paintDrawToBase: (ctx, bw, bh) => paintDrawToCanvas(ctx, bw, bh),
        // 比对 edited.src 原图：返回可直接加载的 URL（RAW 优先走全尺寸解码缓存，失败回退显示缓存）
        compareSource: async () => {
            const p = await findEditCompareSource()
            if (!p) return null
            let shown = p
            if (isRaw(p)) {
                try {
                    const full = await API.Invoke({ type: 'raw-full-path', path: p })
                    if (full) shown = full
                } catch (e) { /* 回退显示缓存 */ }
            }
            if (shown === p) {
                try {
                    const d = await API.Invoke({ type: 'display-path', path: p })
                    if (d) shown = d
                } catch (e) { /* 普通图片直接用原路径 */ }
            }
            return { url: fileUrl(shown), name: fileBase(p) }
        },
        save: saveContentEdit,
        // 保存已覆盖原图：退出内容编辑时重新读盘，显示磁盘上的新内容
        onExit: reloadAfterContentEdit,
        // 进入内容编辑后由编辑模块自己接管比对，先收起浏览模式的比对层
        onStart: () => stopBrowseCompare(),
    })

    // ============ 保存画面 ============
    // 保存完成后的附加动作：open=在当前窗口重新打开保存结果、
    // clip=图片与文件同时放入剪贴板并在新窗口打开截图进入标注（对应原 OnSaveScreen / OnCutScreenCut）
    let pendingAfterSave = null
    // 保存时若要给用户额外说明（如透明画面被改存为 PNG），在此暂存并在保存完成后提示
    let pendingSaveNote = ''
    // 默认文件名用当前日期时间（如 20260912_153045.jpg），避免固定名称反复覆盖。
    // 截图默认存 JPG：整屏截图没有透明区域，JPG 体积远小于 PNG，画质按 ULTRA 档基本无损。
    function shotName(ext) {
        const d = new Date()
        const p = (n) => String(n).padStart(2, '0')
        return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' +
            p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.' + (ext || 'jpg')
    }
    // 保存格式：默认沿用原图（照片 / RAW 仍存 jpg，体积正常），PNG 保持无损；
    // 其余格式（GIF / BMP 等）默认 PNG，避免把动图或未知格式伪装成静态 jpg
    function defaultSaveExt(file) {
        const e = file ? getExt(file) : ''
        return (e === 'jpg' || e === 'jpeg' || isRaw(file)) ? 'jpg' : 'png'
    }
    // 画面里是否有透明像素：JPEG 不支持透明（透明区域会变黑），只能存 PNG。
    // 照片等本身不透明的格式直接跳过全图像素扫描，避免保存大图时白等。
    function canvasHasAlpha(c) {
        const e = currentFile() ? getExt(currentFile()) : ''
        if (e !== 'png' && e !== 'webp' && e !== 'gif' && e !== 'avif' && e !== 'ico') return false
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
        for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true
        return false
    }
    // ============ 内容编辑统一保存 ============
    // 结果写回原图位置：保存前把原图备份到同目录的 edited.src 子文件夹（扩展名改变时原图移入、
    // 结果写到同目录同名的新扩展名文件）；当前图片本身就在 edited.src（或旧版 edited）里时
    // 直接覆盖原文件。
    // 备份目录放的是「编辑前的原图」，所以用 .src 后缀和编辑结果区分。
    const EDIT_BACKUP_DIR = 'edited.src'
    // 旧版本用的 edited：仍识别为备份目录，避免在老备份里再套一层 edited.src。
    const EDIT_BACKUP_DIR_LEGACY = 'edited'
    // 与保存画面不同，这里不弹保存对话框：和原来的水印 / 填充保存保持一致，一次点按直接落盘。
    function splitPathParts(p) {
        const s = String(p || '')
        const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
        return {
            dir: i >= 0 ? s.slice(0, i) : '',
            name: i >= 0 ? s.slice(i + 1) : s,
            sep: i >= 0 ? s.charAt(i) : '\\',
        }
    }
    function baseNameNoExt(p) {
        return splitPathParts(p).name.replace(/\.[^.]*$/, '') || 'edited'
    }
    // 两个扩展名是否算同一种输出格式（jpg / jpeg 只是写法不同，原地覆盖时不能改名）
    function sameOutputExt(file, ext) {
        const a = getExt(file)
        const b = String(ext || '').toLowerCase()
        if (a === b) return true
        const j = (x) => x === 'jpg' || x === 'jpeg'
        return j(a) && j(b)
    }
    // 内容编辑保存的目标与备份计划：
    //   - 扩展名不变：结果写回原路径，原图复制到子目录备份（已有备份时保留最早的原图）
    //   - 扩展名改变：原图移入子目录备份，结果写到同目录同名的新扩展名文件
    //   - 当前文件本来就在备份子目录里：直接覆盖自身，不再套一层
    function editSavePlan(file, ext, backupName) {
        const sp = splitPathParts(file)
        const dirName = sp.dir ? splitPathParts(sp.dir).name.toLowerCase() : ''
        const backupNames = [backupName, EDIT_BACKUP_DIR_LEGACY].map((n) => String(n).toLowerCase())
        const inBackup = !!sp.dir && backupNames.indexOf(dirName) >= 0
        const sameExt = sameOutputExt(file, ext)
        return {
            outPath: sameExt ? file : sp.dir + sp.sep + baseNameNoExt(file) + '.' + ext,
            sameExt,
            inBackup,
            backupName,
            backupFrom: inBackup ? '' : file,
            backupDir: inBackup ? '' : sp.dir + sp.sep + backupName,
        }
    }
    // 比对用：找当前图片对应的 edited.src 原图备份。
    //   - 一般情况：同目录 edited.src/<同名文件>，旧版备份目录 edited 也兼容
    //   - 保存时改过扩展名（RAW -> JPG 等）：备份里保留的是原文件名，按同 basename 查找
    //   - 当前文件本身就在备份目录里：没有更早的原图可比对
    async function findEditCompareSource() {
        const f = currentFile()
        if (!f) return ''
        const sp = splitPathParts(f)
        if (!sp.dir) return ''
        const dirName = splitPathParts(sp.dir).name.toLowerCase()
        if (dirName === EDIT_BACKUP_DIR || dirName === EDIT_BACKUP_DIR_LEGACY) return ''
        const dirs = [EDIT_BACKUP_DIR, EDIT_BACKUP_DIR_LEGACY]
        for (const d of dirs) {
            const p = sp.dir + sp.sep + d + sp.sep + sp.name
            if (await API.Invoke({ type: 'exist', path: p })) return p
        }
        const base = baseNameNoExt(f).toLowerCase()
        for (const d of dirs) {
            const probe = sp.dir + sp.sep + d + sp.sep + '.compare-probe'
            const res = await API.Invoke({ type: 'scan-folder', path: probe })
            const files = (res && res.files) || []
            for (const p of files) {
                if (baseNameNoExt(p).toLowerCase() === base) return p
            }
        }
        return ''
    }

    // ===== 相框 / 原图模式：按住空格查看 edited.src 里的编辑前原图 =====
    // 和内容编辑里的比对共用 #edit-compare-canvas 覆盖层：只做一层显示，
    // 几何直接复制 #img-single（含缩放 / 旋转 / 平移），松开空格立即回到当前画面。
    let cmpBrowsing = false
    let cmpWant = false       // 当前是否希望显示比对（按住空格为 true，松开 / 失焦为 false）
    let cmpImg = null
    let cmpKey = ''
    let cmpBusy = false
    const BROWSE_COMPARE_HINT = '正在查看 edited.src 编辑前原图（松开空格返回）'

    function loadCompareImage(url) {
        return new Promise((resolve, reject) => {
            const im = new Image()
            im.onload = () => resolve(im)
            im.onerror = () => reject(new Error('原图读取失败'))
            im.src = url
        })
    }

    // 按当前显示分辨率画原图；比例不一致（保存时裁切过等）时留边，不拉伸
    function drawBrowseCompare() {
        if (!cmpBrowsing || !cmpImg || !compareCanvas) return false
        const w = natW, h = natH
        const iw = cmpImg.naturalWidth || 0
        const ih = cmpImg.naturalHeight || 0
        if (!(w > 0) || !(h > 0) || !iw || !ih) return false
        if (compareCanvas.width !== w || compareCanvas.height !== h) {
            compareCanvas.width = w
            compareCanvas.height = h
        }
        const ctx = compareCanvas.getContext('2d')
        ctx.clearRect(0, 0, w, h)
        const s = Math.min(w / iw, h / ih)
        const dw = iw * s
        const dh = ih * s
        ctx.imageSmoothingEnabled = true
        try {
            ctx.drawImage(cmpImg, (w - dw) / 2, (h - dh) / 2, dw, dh)
        } catch (e) {
            return false
        }
        return true
    }

    // 显示 / 隐藏时都走这里：位置尺寸复制 #img-single，关掉时直接隐藏
    function layoutBrowseCompare() {
        if (!compareCanvas) return
        // 内容编辑会自己控制这个画布（比对 edited.src 原图），这里不能抢
        if (ContentEdit.isActive()) return
        // 换图后旧的比对层已经不对应当前文件，直接结束，避免盖着上一张原图
        if (cmpBrowsing && cmpKey !== currentFile()) { stopBrowseCompare(); return }
        if (!cmpBrowsing) { compareCanvas.style.display = 'none'; return }
        ;['left', 'top', 'width', 'height', 'transform'].forEach((k) => {
            compareCanvas.style[k] = imgSingle.style[k]
        })
        if (!drawBrowseCompare()) { compareCanvas.style.display = 'none'; return }
        compareCanvas.style.display = 'block'
    }

    function stopBrowseCompare(clearInfo) {
        const was = cmpBrowsing
        cmpBrowsing = false
        cmpWant = false
        // 只有自己正显示时才隐藏，避免误关内容编辑里的比对层
        if (was && compareCanvas) compareCanvas.style.display = 'none'
        // 状态栏里的比对提示只在自己开启时清，避免误清别人的临时提示
        if (was && clearInfo !== false) setSt('st-info', '')
    }

    async function toggleBrowseCompare(force) {
        const want = force === undefined ? !cmpBrowsing : !!force
        cmpWant = want
        if (want === cmpBrowsing) return true
        if (!want) { stopBrowseCompare(); return true }
        if (!currentFile() || !natW || !natH) { cmpWant = false; return false }
        if (cmpBusy) return false
        const key = currentFile()
        // 同一张图缓存在内存里，重复开关不重复读盘
        if (!cmpImg || cmpKey !== key) {
            cmpBusy = true
            try {
                const p = await findEditCompareSource()
                if (!p) {
                    info('还没有 edited.src 原图备份：先保存一次内容编辑，才会保留编辑前的原图')
                    cmpWant = false
                    return false
                }
                // RAW 不能直接给浏览器：走 raw.cache 的显示缓存
                let shown = p
                try {
                    const d = await API.Invoke({ type: 'display-path', path: p })
                    if (d) shown = d
                } catch (e) { /* 普通图片直接用原路径 */ }
                cmpImg = await loadCompareImage(fileUrl(shown))
                cmpKey = key
            } catch (e) {
                cmpImg = null
                cmpKey = ''
                cmpWant = false
                info('比对原图加载失败：' + ((e && e.message) || '文件读取出错'))
                return false
            } finally {
                cmpBusy = false
            }
        }
        // 异步加载期间可能已经翻页 / 切换模式 / 松开空格
        if (currentFile() !== key || (State.mode !== 'NOT_OVERFLOW' && State.mode !== 'NORMAL') || !cmpWant) {
            cmpWant = false
            return false
        }
        cmpBrowsing = true
        if (!drawBrowseCompare()) {
            cmpBrowsing = false
            cmpWant = false
            if (compareCanvas) compareCanvas.style.display = 'none'
            info('比对原图尺寸异常，暂时无法显示')
            return false
        }
        layoutBrowseCompare()
        setSt('st-info', BROWSE_COMPARE_HINT)
        return true
    }

    // 空格：相框 / 原图模式下无修饰键、不在输入框 / 下拉框 / 弹框里时按住查看比对
    function isBrowseCompareKey(e) {
        if (!e || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false
        if (e.isComposing || e.keyCode === 229) return false
        return e.code === 'Space' || e.key === ' '
    }

    // 松开空格只看按键本身：按住空格后再碰 Shift 之类的修饰键也应立即恢复画面
    function isCompareKeyCode(e) {
        if (!e || e.isComposing || e.keyCode === 229) return false
        return e.code === 'Space' || e.key === ' '
    }

    // 旋转保存的目标计划：直接写回原图，不做子目录备份。
    //   - 扩展名不变：原地覆盖（旋转只是重排像素，沿用原图压缩参数，损失可忽略）
    //   - 扩展名改变（RAW / BMP / GIF / WebP 等）：原文件留在原处，结果写成同目录同名的新扩展名，
    //     不删除也不移动用户原来的文件
    function rotateSavePlan(file, ext) {
        const sp = splitPathParts(file)
        const sameExt = sameOutputExt(file, ext)
        return {
            outPath: sameExt ? file : sp.dir + sp.sep + baseNameNoExt(file) + '.' + ext,
            sameExt,
        }
    }
    // 保存后文件换了路径（RAW -> JPG 等）时，把浏览列表里的当前项同步换成新文件。
    // keepOld=true 表示原文件还在磁盘上（旋转保存换扩展名时保留原文件），把它留在列表里，
    // 新文件插到它后面并把当前位置移过去。
    function adoptSavedFile(oldPath, newPath, keepOld) {
        if (!oldPath || !newPath) return
        if (normalizePath(oldPath) === normalizePath(newPath)) return
        for (let i = 0; i < State.files.length; i++) {
            if (normalizePath(State.files[i]) !== normalizePath(oldPath)) continue
            if (keepOld) {
                // 目标文件本来就在列表里（例如同名 .png 已存在）：直接移过去，不重复插入
                let dup = -1
                for (let k = 0; k < State.files.length; k++) {
                    if (k !== i && normalizePath(State.files[k]) === normalizePath(newPath)) { dup = k; break }
                }
                if (dup >= 0) {
                    if (State.curIndex === i) State.curIndex = dup
                } else {
                    State.files.splice(i + 1, 0, newPath)
                    if (State.curIndex === i) State.curIndex = i + 1
                }
            } else {
                State.files[i] = newPath
            }
            return
        }
    }
    // 覆盖保存后重新读盘并刷新当前画面（浏览器会按 URL 缓存 file:// 图片，必须换版本号）
    async function reloadSingleFile(p) {
        if (!p) return
        const cur = currentFile()
        if (!cur || normalizePath(cur) !== normalizePath(p)) return
        bumpFileVersion(p)
        resetAngle()
        try {
            await loadImage(imgSingle, srcUrl(p))
            // 读盘期间可能已经翻到别的图片（退出编辑同时按了方向键等），
            // 或者又重新进入了内容编辑，此时不要覆盖当前画面
            if (ContentEdit.isActive()) return
            const now = currentFile()
            if (!now || normalizePath(now) !== normalizePath(p)) return
            natW = imgSingle.naturalWidth
            natH = imgSingle.naturalHeight
            State.hasImage = !!(natW && natH)
            render()
        } catch (e) {
            info('重新载入保存结果失败：' + fileBase(p))
        }
    }
    // 内容编辑保存后先不重载（画面还在显示编辑中的合成结果），退出时再换成磁盘上的新文件
    let lastEditSavedPath = ''
    function reloadAfterContentEdit() {
        const p = lastEditSavedPath
        lastEditSavedPath = ''
        if (!p) return
        if (ContentEdit.isActive()) return
        // 已经切到别的图片时不要用旧结果覆盖当前画面
        if (!currentFile() || normalizePath(currentFile()) !== normalizePath(p)) return
        return reloadSingleFile(p)
    }
    // 保存结果的原图备份提示（主进程返回实际备份路径时带上文件名）
    function backupSavedNote(plan, r) {
        if (!plan || !plan.backupDir) return ''
        const name = r && r.backup ? plan.backupName + '/' + fileBase(r.backup) : plan.backupName + '/'
        return '（原图已备份到 ' + name + '）'
    }
    // 与添加水印一致的输出格式：尽量沿用原图，RAW 输出 JPG，其它不便按原格式编码的输出 PNG
    function contentOutputExt(p) {
        const e = getExt(p)
        if (e === 'jpg' || e === 'jpeg') return 'jpg'
        if (e === 'png') return 'png'
        if (e === 'webp') return 'webp'
        if (isRaw(p)) return 'jpg'
        return 'png'
    }
    function canvasToBytes(c, mime) {
        return new Promise((resolve) => {
            if (c.toBlob) {
                c.toBlob((blob) => {
                    if (!blob) { resolve(null); return }
                    blob.arrayBuffer().then((ab) => resolve(new Uint8Array(ab))).catch(() => resolve(null))
                }, mime, IMG_QUALITY.ULTRA)
                return
            }
            const dataUrl = c.toDataURL(mime, IMG_QUALITY.ULTRA)
            const b64 = String(dataUrl).split(',')[1] || ''
            const bin = atob(b64)
            const out = new Uint8Array(bin.length)
            for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
            resolve(out)
        })
    }
    // 把原图的 EXIF（APP1）与 sRGB ICC（APP2）段插到新编码的 JPEG 里。
    // canvas 编码会丢掉全部元数据；原图的霍夫曼表又不一定能直接重编码（例如优化过表的 JPEG），
    // 这时用 canvas 出图后把元数据补回来。像素已经摆正，EXIF 朝向标记统一清回 1。
    // 宽色域 ICC 不补：canvas 出的是 sRGB 像素，套用 Adobe RGB / P3 配置会让颜色偏艳。
    function injectJpegMeta(bytes, apps) {
        if (!bytes || !bytes.length || !apps || !apps.length) return bytes
        if (!JpegEncode || !JpegEncode.keepAppSegment) return bytes
        const segs = []
        for (const seg of apps) {
            if (!seg || seg.length < 4 || seg[0] !== 0xFF) continue
            if (seg[1] !== 0xE1 && seg[1] !== 0xE2) continue
            if (!JpegEncode.keepAppSegment(seg)) continue
            if (seg[1] === 0xE1) {
                // 像素已经是 sRGB，EXIF 的朝向 / ColorSpace 一起改成常规值
                let s = seg
                if (JpegEncode.forceOrientationNormal) s = JpegEncode.forceOrientationNormal(s)
                if (JpegEncode.forceColorSpaceSrgb) s = JpegEncode.forceColorSpaceSrgb(s)
                segs.push(s)
            } else {
                segs.push(seg)
            }
        }
        if (!segs.length) return bytes
        let len = 2
        for (const s of segs) len += s.length
        const out = new Uint8Array(len + bytes.length - 2)
        out[0] = 0xFF
        out[1] = 0xD8
        let o = 2
        for (const s of segs) {
            out.set(s, o)
            o += s.length
        }
        out.set(bytes.subarray(2), o)
        return out
    }

    // 内容编辑保存 JPG 时优先走 jpeg-encode：沿用原图的量化表 / 霍夫曼表，并把 APPn 段
    // （EXIF 拍摄参数等）带过去，避免 canvas 编码把元数据全部丢掉。
    // 原表无法直接重编码时退回 canvas 编码，再用 injectJpegMeta 补回元数据。
    async function encodeContentJpeg(c, file) {
        try {
            if (typeof JpegEncode === 'undefined' || !c) return null
            const head = await API.Invoke({ type: 'jpeg-source', path: file })
            if (!head || !head.ok || !head.src) return null
            // 灰度原图不直接沿用原表重编码：编辑时可能加了彩色水印 / 标注，交给 canvas 出彩色图，
            // 再把 EXIF / ICC 补回去
            const mode = JpegEncode.pickMode(head.src)
            if (mode === 'rgb' || mode === 'ycbcr') {
                const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
                const out = JpegEncode.encodeRotated(px, c.width, c.height, 0, head.src)
                if (out && out.length) return out
            }
            const fallback = await canvasToBytes(c, 'image/jpeg')
            return fallback ? injectJpegMeta(fallback, head.src.apps) : null
        } catch (e) {
            return null
        }
    }

    let contentSaveBusy = false
    async function saveContentEdit() {
        if (contentSaveBusy) return
        const f = currentFile()
        if (!f) { info('请先打开一张图片'); return }
        if (Inpaint.isActive() && Inpaint.isBusy && Inpaint.isBusy()) {
            info('正在应用填充，请稍候再保存')
            return
        }
        if (Inpaint.isActive() && Inpaint.hasPendingMask && Inpaint.hasPendingMask()) {
            info('还有未应用的遮罩，请先点「应用」或回退撤销')
            return
        }
        if (Retouch.isActive() && Retouch.isBusy && Retouch.isBusy()) {
            info('正在应用磨皮，请稍候再保存')
            return
        }
        if (Grade.isActive() && Grade.isBusy && Grade.isBusy()) {
            info('正在应用调色，请稍候再保存')
            return
        }
        if (Geometry.isActive() && Geometry.isBusy && Geometry.isBusy()) {
            info('正在应用构图，请稍候再保存')
            return
        }
        contentSaveBusy = true
        try {
            // 调色和「应用」按钮走同一套流程：保存前先把当前效果压进底稿并归零。
            // 这样保存后的画面和底稿一致，切换模式时不会再问「丢弃 / 应用」，
            // 也不会出现「文件里已经有效果、界面里还挂着一层」的重复状态。
            if (Grade.isActive() && Grade.hasEffect && Grade.hasEffect()) {
                const ok = await Grade.applyToBase()
                if (!ok) {
                    info('调色结果应用失败，请稍后重试')
                    return
                }
            }
            const c = await composeContentEdit()
            if (!c) { info('内容编辑底图尚未准备好'); return }
            const ext = contentOutputExt(f)
            const mime = ext === 'jpg' ? 'image/jpeg' : (ext === 'webp' ? 'image/webp' : 'image/png')
            // JPG 走原图参数重编码，保留 EXIF / ICC 等元数据；失败再回退 canvas 编码
            let bytes = ext === 'jpg' ? await encodeContentJpeg(c, f) : null
            if (!bytes) bytes = await canvasToBytes(c, mime)
            if (!bytes) { info('保存失败：图片编码出错'); return }
            // 原图先备份到 edited.src，结果写回原图位置（扩展名改变时写同目录同名新扩展名）
            const plan = editSavePlan(f, ext, EDIT_BACKUP_DIR)
            const r = await API.Invoke({
                type: 'save-format-bin',
                path: plan.outPath,
                bytes,
                backupFrom: plan.backupFrom,
                backupDir: plan.backupDir,
            })
            if (!r || !r.ok) {
                info('保存失败：' + ((r && r.err) || '写入文件出错'))
                return
            }
            // 已应用但还没保存的填充结果已经落盘，清除「未保存」提醒
            if (Inpaint.isActive() && Inpaint.markSaved) Inpaint.markSaved()
            if (Retouch.isActive() && Retouch.markSaved) Retouch.markSaved()
            if (Grade.isActive() && Grade.markSaved) Grade.markSaved()
            if (Geometry.markSaved) Geometry.markSaved()
            // 扩展名变化时（RAW -> JPG 等）当前浏览项跟着换成新文件
            if (normalizePath(plan.outPath) !== normalizePath(f)) adoptSavedFile(f, plan.outPath)
            // 当前画面还在显示编辑中的合成结果：构图改了尺寸 / 裁切时，由内容编辑
            // 退出并按新文件重新读盘后再回到原来的子模式（见 render/edit.js 的 save）
            lastEditSavedPath = plan.outPath
            bumpFileVersion(plan.outPath)
            info('内容编辑结果已保存：' + fileBase(plan.outPath) + backupSavedNote(plan, r))
            // 构图保存后画面尺寸 / 裁切可能已经变了，预览仍停在保存前的整图上；
            // 让内容编辑退出并按新文件重新读盘，避免看起来「保存了但没加载」。
            const geometryReload = ContentEdit.isActive() && (
                (Geometry.hasPendingCrop && Geometry.hasPendingCrop()) ||
                (ContentEdit.currentSub() === 'geometry' && Geometry.hasEffect && Geometry.hasEffect())
            )
            if (!ContentEdit.isActive()) {
                // 保存还没落盘时用户已经退出 / 切图：落盘后补一次重新读盘
                await reloadAfterContentEdit()
            }
            return { reload: !!geometryReload }
        } catch (e) {
            info('保存失败：' + ((e && e.message) || '编码或写入出错'))
        } finally {
            contentSaveBusy = false
        }
    }

    // Enter 连发 / 连续点击「保存」只处理一次，避免叠出多个保存对话框
    let saveScreenBusy = false
    async function saveScreen() {
        if (saveScreenBusy) return
        if (!State.hasImage && !hasAnyImage()) { info('没有可保存的画面'); return }
        saveScreenBusy = true
        try {
            await doSaveScreen()
        } finally {
            saveScreenBusy = false
        }
    }
    // 两段式保存：先选路径，再按扩展名编码。扩展名 .png 无损、.jpg/.jpeg 有损（质量见
    // IMG_QUALITY.ULTRA），避免像以前那样一律存 PNG 让照片体积膨胀近十倍。
    async function doSaveScreen() {
        const defExt = defaultSaveExt(currentFile())
        const base = currentFile() ? fileBase(currentFile()).replace(/\.[^.]*$/, '') : shotName().replace(/\.[^.]*$/, '')
        const picked = await API.Invoke({ type: 'pick-save-path', defaultPath: base + '.' + defExt, filterExt: defExt })
        if (!picked || picked.canceled || !picked.filePath) return
        const c = await composeView()
        pendingSaveNote = ''
        let outPath = picked.filePath
        let ext = getExt(outPath)
        // 用户没写扩展名时按默认格式补上，避免存出无扩展名的文件
        if (ext !== 'png' && ext !== 'jpg' && ext !== 'jpeg') {
            outPath += '.' + defExt
            ext = defExt
        }
        let dataUrl
        if ((ext === 'jpg' || ext === 'jpeg') && canvasHasAlpha(c)) {
            // 带透明区域：改存 PNG 并同步改文件名，否则透明处会变成黑色
            outPath = outPath.replace(/\.(jpe?g)$/i, '.png')
            dataUrl = c.toDataURL('image/png')
            pendingSaveNote = '画面含透明区域，已改存为 PNG'
        } else if (ext === 'jpg' || ext === 'jpeg') {
            dataUrl = c.toDataURL('image/jpeg', IMG_QUALITY.ULTRA)
        } else {
            dataUrl = c.toDataURL('image/png')
        }
        pendingAfterSave = 'open'
        API.CallSys({ type: 'save-image', path: outPath, dataUrl })
    }
    function continueSave(dataUrl, after) {
        pendingAfterSave = after || null
        // 截屏不再弹保存框：直接写入默认截图目录（系统图片目录 / picsee截图），
        // 默认存 JPG（有损 ULTRA 档），重名自动加序号；剪贴板与新窗口标注流程保持不变
        API.CallSys({ type: 'save-image', autoDir: 'screenshot', defaultPath: shotName('jpg'), filterExt: 'jpg', dataUrl: dataUrl })
    }
    function afterSaved(p) {
        const act = pendingAfterSave
        pendingAfterSave = null
        const note = pendingSaveNote
        pendingSaveNote = ''
        if (!act || !p) {
            if (note && p) info('已保存（' + note + '）: ' + p)
            return
        }
        if (act.indexOf('open') >= 0) {
            // 标注保存后直接在当前窗口打开刚保存的图片：不再交给系统默认程序，
            // 否则关联程序（包括 picsee 自身）会再拉起一个新窗口。
            if (ContentEdit.isActive()) ContentEdit.exit(true)
            openFile(p, true).then((ok) => {
                if (ok) info('已保存' + (note ? '（' + note + '）' : '') + '并重新打开: ' + p)
            })
            return
        }
        if (note) info('已保存（' + note + '）: ' + p)
        // 截屏保存（clip）：图片数据与文件同时放入剪贴板（可直接 Ctrl+V 粘到其他应用），
        // 再用新实例打开刚保存的截图并直接进入标注。
        // 开新窗口而不是替换当前画面，当前窗口的浏览位置、模式与缩放都不受影响。
        if (act.indexOf('clip') >= 0) {
            // 先等剪贴板写完再拉新窗口：新窗口会抢焦点，等它出现时图片已经能粘贴了
            API.Invoke({ type: 'clipboard-put-image', path: p }).then((r) => {
                const copied = !!r && r.ok !== false
                if (!copied) info('截图已保存，但放入剪贴板失败' + (r.err ? ': ' + r.err : ''))
                return API.Invoke({ type: 'open-in-new-instance', path: p, draw: true, shot: true }).then((win) => {
                    const head = copied ? '截图已复制，可直接粘贴到其他应用' : '截图已保存'
                    if (win && win.ok) info(head + '；已在新窗口打开标注')
                    else info(head + (win && win.err ? '（新窗口打开失败: ' + win.err + '）' : ''))
                })
            })
        }
    }

    // 将当前图片（原图分辨率）与标注合成为离屏 canvas。
    // 输出尺寸 = 原图像素尺寸，旋转后按当前显示方向交换宽高；
    // 不再整屏截图，因此不会带上视口灰底与相框模式的 5px 边距，缩小展示的图片也不会降分辨率。
    // 把标注按「当前缩放 / 旋转」反向映射到自然方向的底图：
    // 屏幕上的标注是水平放置的，直接按自然方向画进去会被随后的旋转转歪，
    // 所以这里在映射里带上 -角度，显示 / 保存时再随图片转回来，标注仍然水平。
    function paintDrawToCanvas(ctx, bw, bh) {
        if (!ctx || !bw || !bh || !natW || !natH) return
        const angle = fmtAngle(State.curAngle)
        const W = natW * State.curTimes
        const H = natH * State.curTimes
        if (!(W > 0) || !(H > 0)) return
        const c = singleCenter(W, H)
        const rad = angle * Math.PI / 2
        const cos = Math.cos(rad)
        const sin = Math.sin(rad)
        // 屏幕坐标 -> 底图像素（含逆旋转）：底图自然方向，显示时再乘 CSS rotate(angle*90°)
        const a = cos * bw / W
        const cc = sin * bw / W
        const b = -sin * bh / H
        const d = cos * bh / H
        const e = 0.5 * bw - c.x * a - c.y * cc
        const f = 0.5 * bh - c.x * b - c.y * d
        ctx.save()
        ctx.setTransform(a, b, cc, d, e, f)
        Draw.paint(ctx)
        ctx.restore()
    }

    // 内容编辑统一保存用的合成：底图（已压平的标注 / 填充） + 水印 + 当前未压平的效果，
    // 再按当前手动旋转输出。返回原图分辨率的 canvas。
    // 绘制顺序与屏幕层级一致：底图 → 填充预览 → 水印 → 标注。
    async function composeContentEdit() {
        const base = ContentEdit.getBaseCanvas()
        if (!base) return null
        const bw = base.width
        const bh = base.height
        const work = document.createElement('canvas')
        work.width = bw
        work.height = bh
        const wctx = work.getContext('2d')
        wctx.drawImage(base, 0, 0)
        const sub = ContentEdit.currentSub()
        // 液化还没压平时先按原图分辨率应用到底图上（异步，GPU 瓦片 / CPU 分块）
        if (sub === 'liquify' && Liquify.isActive()) {
            const ok = await Liquify.paintResults(wctx)
            if (!ok) { info('液化结果应用失败，请稍后重试'); return null }
        }
        // 磨皮同样先按原图分辨率应用到底图上
        if (sub === 'retouch' && Retouch.isActive()) {
            const ok = await Retouch.paintResults(wctx)
            if (!ok) { info('磨皮结果应用失败，请稍后重试'); return null }
        }
        // 调色同样按原图分辨率应用到合成结果上
        if (sub === 'grade' && Grade.isActive()) {
            const ok = await Grade.paintResults(wctx)
            if (!ok) { info('调色结果应用失败，请稍后重试'); return null }
        }
        // 构图先把镜头畸变 / 水平调平应用到合成结果上；裁切在最后统一处理
        if (sub === 'geometry' && Geometry.isActive()) {
            const ok = await Geometry.paintResults(wctx)
            if (!ok) { info('构图结果应用失败，请稍后重试'); return null }
        }
        // 填充预览在水印下面
        if (sub === 'inpaint' && Inpaint.isActive()) Inpaint.paintResults(wctx)
        // 水印始终实时叠加
        if (Watermark.isActive()) Watermark.paintOn(wctx)
        // 当前子模式还没压平的标注在水印上面
        if (sub === 'draw' && Draw.isActive()) paintDrawToCanvas(wctx, bw, bh)
        // 构图裁切：只裁最终输出，底图仍是原尺寸，保存后退出编辑再按新尺寸读盘
        let composed = work
        if (Geometry.hasPendingCrop && Geometry.hasPendingCrop()) {
            const cropped = Geometry.cropCanvas(work)
            if (cropped) composed = cropped
        }
        const cw = composed.width
        const ch = composed.height
        const angle = fmtAngle(State.curAngle)
        const outW = (angle % 2) ? ch : cw
        const outH = (angle % 2) ? cw : ch
        const out = document.createElement('canvas')
        out.width = outW
        out.height = outH
        const octx = out.getContext('2d')
        octx.save()
        octx.translate(outW / 2, outH / 2)
        octx.rotate(angle * Math.PI / 2)
        octx.drawImage(composed, -cw / 2, -ch / 2, cw, ch)
        octx.restore()
        return out
    }

    function composeView() {
        return new Promise((resolve) => {
            const angle = fmtAngle(State.curAngle)
            const natW2 = imgSingle.naturalWidth
            const natH2 = imgSingle.naturalHeight
            // GIF 自绘播放时画面在 #gif-canvas（同样按原图尺寸绘制），否则用 #img-single
            const shotEl = gif.visible ? gifCanvas : imgSingle
            const ready = currentFile() && natW2 && natH2 &&
                (gif.visible || (imgSingle.currentSrc && imgSingle.complete))
            if (!ready) {
                // 图片还没就绪（罕见）：只输出标注，尺寸退回视口，至少不丢标注
                const c = document.createElement('canvas')
                c.width = viewW(); c.height = viewH()
                Draw.paint(c.getContext('2d'))
                resolve(c)
                return
            }

            const outW = (angle % 2) ? natH2 : natW2
            const outH = (angle % 2) ? natW2 : natH2
            const c = document.createElement('canvas')
            c.width = outW; c.height = outH
            const ctx = c.getContext('2d')

            // 1) 图片：按原图像素绘制，再按当前显示方向旋转（不铺底色，透明区域保持透明）
            ctx.save()
            ctx.translate(outW / 2, outH / 2)
            ctx.rotate(angle * Math.PI / 2)
            try {
                ctx.drawImage(shotEl, -natW2 / 2, -natH2 / 2, natW2, natH2)
            } catch (e) {}
            ctx.restore()

            // 2) 标注：视口坐标 -> 输出坐标。输出就是「屏幕上图片所占矩形」按 1/s 放大，
            //    所以只需等比缩放 + 平移（不旋转，文字在导出图里保持水平，与屏幕一致）。
            const dw = imgSingle.offsetWidth, dh = imgSingle.offsetHeight
            const rect = imgSingle.getBoundingClientRect()
            const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2
            const s = dw / natW2                    // 显示像素 / 原图像素
            if (isFinite(s) && s > 0) {
                // 旋转后图片在屏幕上的外接矩形（宽高在 90°/270° 时交换）
                const boxW = (angle % 2) ? dh : dw
                const boxH = (angle % 2) ? dw : dh
                const left = cx - boxW / 2
                const top = cy - boxH / 2
                ctx.save()
                // 线宽、字号随缩放一起放大，导出后的相对粗细与屏幕上看到的成比例
                ctx.setTransform(1 / s, 0, 0, 1 / s, -left / s, -top / s)
                Draw.paint(ctx)
                ctx.restore()
            }
            resolve(c)
        })
    }

    // 关闭截屏标注窗口前，主进程请求把标注结果写回截图文件并同步剪贴板。
    // 截图本来就自动存到 picsee截图 的未标注版本：这里用标注后的画面覆盖它，
    // 再把「图片 + 文件」一起放进剪贴板，粘贴图片和粘贴文件拿到的都是标注后的效果。
    async function saveAndCopyShotDraft() {
        let ok = false
        try {
            if (State.shotPath && currentFile() &&
                normalizePath(currentFile()) === normalizePath(State.shotPath) &&
                Draw.isActive() && Draw.hasStrokes()) {
                const c = await composeView()
                const type = getExt(State.shotPath) === 'png' ? 'image/png' : 'image/jpeg'
                const blob = await new Promise((res) => c.toBlob(res, type, IMG_QUALITY.ULTRA))
                if (blob) {
                    const bytes = new Uint8Array(await blob.arrayBuffer())
                    const saved = await API.Invoke({ type: 'save-format-bin', path: State.shotPath, bytes })
                    if (saved && saved.ok) {
                        // 文件已更新：剪贴板里的图片和文件路径保持一致
                        const clip = await API.Invoke({ type: 'clipboard-put-image', path: State.shotPath })
                        ok = !!(clip && clip.ok)
                    } else {
                        // 写文件失败：至少把标注后的图片放进剪贴板，避免关闭后丢失标注
                        const clip = await API.Invoke({ type: 'clipboard-put-image-data', bytes })
                        ok = !!(clip && clip.ok)
                    }
                }
            }
        } catch (e) {
            ok = false
        } finally {
            // 无论成功与否都放行关闭流程，避免窗口卡住关不掉
            API.CallSys({ type: 'shot-draft-finished', ok })
        }
    }

    // ============ 格式转换 ============
    // 编码器：BMP / GIF / TIFF（内联纯JS，避免额外依赖）
    function encodeBMP(imgData) {
        const { data, width, height } = imgData
        const rowBytes = (width * 3 + 3) & ~3
        const pixelBytes = rowBytes * height
        const fileSize = 54 + pixelBytes
        const buf = new ArrayBuffer(54 + pixelBytes)
        const dv = new DataView(buf)
        // 文件头
        dv.setUint16(0, 0x4D42, true)
        dv.setUint32(2, fileSize, true)
        dv.setUint32(10, 54, true)
        // 信息头
        dv.setUint32(14, 40, true)
        dv.setInt32(18, width, true)
        dv.setInt32(22, height, true)
        dv.setUint16(26, 1, true)
        dv.setUint16(28, 24, true)
        dv.setUint32(34, pixelBytes, true)
        // 像素（自下而上 BGR）
        let o = 54
        for (let y = height - 1; y >= 0; y--) {
            let row = o
            for (let x = 0; x < width; x++) {
                const i = (y * width + x) * 4
                dv.setUint8(row++, data[i + 2]) // B
                dv.setUint8(row++, data[i + 1]) // G
                dv.setUint8(row++, data[i])     // R
            }
            o += rowBytes
        }
        return new Blob([buf], { type: 'image/bmp' })
    }

    function encodeGIF(imgData) {
        // 极简 GIF89a 编码器（LZW）
        const { data, width, height } = imgData
        const pal = []
        const px = []
        // 量化到最多255色（索引），简单均匀采样
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const i = (y * width + x) * 4
                const r = data[i] >> 2, g = data[i + 1] >> 2, b = data[i + 2] >> 2
                px.push((r << 10) | (g << 5) | b) // 凑 8bit 索引
            }
        }
        // 构建调色板(按出现频率)
        const freq = {}
        for (const c of px) freq[c] = (freq[c] || 0) + 1
        const keys = Object.keys(freq).sort((a, b) => freq[b] - freq[a]).slice(0, 255)
        const indexOf = {}
        keys.forEach((k, idx2) => indexOf[k] = idx2)
        const colorCount = Math.max(keys.length, 1)
        let power = 1
        while ((1 << power) < colorCount) power++
        const paletteSize = 1 << power
        const nColor = paletteSize > colorCount ? paletteSize : colorCount
        const indices = px.map(c => indexOf[c] !== undefined ? indexOf[c] : 0)
        const red = [], green = [], blue = []
        keys.forEach(k => {
            const c = +k
            red.push(((c >> 10) & 31) << 3 | 3)
            green.push(((c >> 5) & 31) << 3 | 3)
            blue.push((c & 31) << 3 | 3)
        })

        // LZW 编码
        const minCodeSize = power + 1
        const clearCode = 1 << power
        const eoiCode = clearCode + 1
        let nextCode = eoiCode + 1
        let curCodeSize = power + 2
        const dict = new Map()
        let bits = 0, bitCount = 0
        const out = []
        const writeCode = (code, size) => {
            bits |= code << bitCount
            bitCount += size
            while (bitCount >= 8) {
                out.push(bits & 0xFF)
                bits >>= 8
                bitCount -= 8
            }
        }
        writeCode(clearCode, curCodeSize)
        let prevCode = indices[0]
        for (let i = 1; i < indices.length; i++) {
            const k = indices[i]
            const key = prevCode + ',' + k
            if (dict.has(key)) {
                prevCode = dict.get(key)
            } else {
                writeCode(prevCode, curCodeSize)
                dict.set(key, nextCode++)
                if (nextCode >= (1 << curCodeSize) && curCodeSize < 12) curCodeSize++
                prevCode = k
            }
        }
        writeCode(prevCode, curCodeSize)
        writeCode(eoiCode, curCodeSize)

        // 组装 GIF
        const parts = []
        parts.push([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]) // GIF89a
        const wh = new Uint8Array(4)
        wh.set([width & 255, width >> 8, height & 255, height >> 8])
        parts.push(Array.from(wh))
        const flags = 0x80 | ((power) << 4) | (nColor > 256 ? 0 : nColor - 1) // GCT present, color resolution 8, size (nColor-1)
        // flags: bit7=GCT, bits4-6=color res(111), low3=size
        const gctFlag = 0x80 | (7 << 4) | ((nColor - 1) & 7)
        parts.push([gctFlag, 0, 0]) // background, aspect
        // 调色板
        const palArr = []
        for (let i = 0; i < nColor; i++) {
            palArr.push(red[i] || 0, green[i] || 0, blue[i] || 0)
        }
        parts.push(palArr)
        // GCE
        parts.push([0x21, 0xF9, 0x04, 0x04, 10, 0, 0, 0]) // delay 100ms, transparent none
        // Image descriptor
        parts.push([0x2C])
        parts.push(Array.from(new Uint8Array([0, 0, 0, 0])))
        parts.push(Array.from(wh))
        parts.push([0x00]) // no local palette
        // LZW data sub-blocks
        const dataBlocks = []
        let chunk = [minCodeSize]
        for (let i = 0; i < out.length; i += 255) {
            const seg = out.slice(i, i + 255)
            dataBlocks.push(seg)
        }
        const dataArr = [minCodeSize]
        for (const seg of dataBlocks) {
            dataArr.push(seg.length, ...seg)
        }
        dataArr.push(0) // terminator
        parts.push(dataArr)
        parts.push([0x3B]) // trailer
        const all = []
        for (const p of parts) for (const b of p) all.push(b)
        return new Blob([new Uint8Array(all)], { type: 'image/gif' })
    }

    function encodeTIFF(imgData) {
        // 极简 Baseline TIFF（无压缩 RGB）
        const { data, width, height } = imgData
        const stripsPer = 8
        const rowsPerStrip = Math.max(1, Math.floor(8 / (width * 3)))
        // 简化：整幅为多个strip，这里实现为单 strip 当尺寸不大，否则分行
        const bps = 8
        const spp = 3
        // 用 8 bit 无压缩，strip 数为 height（每行一个 strip 最简单）
        const stripCount = height
        const stripWidth = width
        const baseOffsets = 8 + 2 + 13 * 12 + 4 // IFH + IFD(13 entries) + nextIFD
        const stripByteCounts = []
        const stripOffsets = []
        let offset = baseOffsets
        for (let s = 0; s < stripCount; s++) {
            stripOffsets.push(offset)
            const byteCount = width * spp
            stripByteCounts.push(byteCount)
            offset += byteCount
        }
        const total = offset
        const buf = new ArrayBuffer(total)
        const dv = new DataView(buf)
        const u8 = new Uint8Array(buf)

        // 写入像素
        let p = baseOffsets
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const i = (y * width + x) * 4
                u8[p++] = data[i]
                u8[p++] = data[i + 1]
                u8[p++] = data[i + 2]
            }
        }

        // TIFF 头
        dv.setUint16(0, 0x4949, true); dv.setUint16(2, 42, true); dv.setUint32(4, 8, true)
        // IFD
        dv.setUint16(8, 13, true)
        let e = 10
        const tags = [
            { id: 256, type: 4, count: 1 }, { id: 257, type: 4, count: 1 },
            { id: 258, type: 3, count: 3 }, { id: 259, type: 3, count: 1 },
            { id: 262, type: 3, count: 1 }, { id: 273, type: 4, count: stripCount },
            { id: 277, type: 3, count: 1 }, { id: 278, type: 4, count: 1 },
            { id: 279, type: 4, count: stripCount }, { id: 282, type: 5, count: 1 },
            { id: 283, type: 5, count: 1 }, { id: 284, type: 3, count: 1 },
            { id: 305, type: 2, count: 5 }
        ]
        const extraData = new DataView(buf, e, stripCount * 8 + stripCount * 4 + 16 + 8)
        // 简化处理：同类型合并；此处逐条写入，将数组值写入尾部数据区
        let extra = 8 + 2 + tags.length * 12 + 4
        // 先占位写 tag，尾部填写值
        for (const t of tags) {
            dv.setUint16(e, t.id, true); dv.setUint16(e + 2, t.type, true); dv.setUint32(e + 4, t.count, true)
            e += 8
            // 值空间4字节，若放不下则写偏移
            let valueOff = -1
            if (t.id === 258) { // bits per sample (3 shorts)
                dv.setUint32(e, extra, true); valueOff = extra; extra += 6; extra += extra & 1
            } else if (t.id === 273) {
                dv.setUint32(e, stripOffsets[0] > 0xFFFFFFFF ? 0 : extra, true)
                // 写入 offset array
                for (let s = 0; s < stripCount; s++) dv.setUint32(extra + s * 4, stripOffsets[s], true)
                valueOff = extra
            } else if (t.id === 279) {
                dv.setUint32(e, extra, true)
                for (let s = 0; s < stripCount; s++) dv.setUint32(extra + s * 4, stripByteCounts[s], true)
                valueOff = extra
            } else {
                dv.setUint32(e, 0, true)
            }
            // 填入实际值
            setTagValue(t.id, dv, e - 8, valueOff, width, height, cookie)
            e += 4
        }
        // 此简化 TIFF 编码并不严谨，为保证运行不阻塞，改用更稳健的通用方式：
        return encodeTIFFFallback(imgData)
    }

    function setTagValue(id, dv, tagStart, valueOff, w, h) { /* stub */ }

    function encodeTIFFFallback(imgData) {
        // 稳健实现：每行一个 strip，全部内联写值
        const { data, width, height } = imgData
        const spp = 3
        const stripCount = height
        const extraCount = 2 + stripCount * 4 * 2 + 8 + 16 // bps(6)+rowbytecount+offsets+rationals+software
        const ifdStart = 8
        const nTags = 13
        const nextIfd = ifdStart + 2 + nTags * 12
        const dataStart = nextIfd + 4
        const pixelStart = dataStart + extraCount
        const total = pixelStart + width * spp * height
        const buf = new ArrayBuffer(total)
        const dv = new DataView(buf)
        const u8 = new Uint8Array(buf)
        // 像素
        let p = pixelStart
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const i = (y * width + x) * 4
                u8[p++] = data[i]; u8[p++] = data[i + 1]; u8[p++] = data[i + 2]
            }
        }
        // 数据区：stripOffsets, stripByteCounts, bitsPerSample, resolution, software
        let d = dataStart
        const stripOffs = d; for (let s = 0; s < stripCount; s++) { dv.setUint32(d + s * 4, pixelStart + s * width * spp, true) }
        d += stripCount * 4
        const stripBC = d; for (let s = 0; s < stripCount; s++) { dv.setUint32(d + s * 4, width * spp, true) }
        d += stripCount * 4
        // bits per sample(3x short) -> 6 bytes + 2 pad
        const bps = d; dv.setUint16(d, 8, true); dv.setUint16(d + 2, 8, true); dv.setUint16(d + 4, 8, true)
        d += 6; if (d & 1) d++
        // resolution (2x rational)
        const res = d
        // 用额外字节区，我们把所有数据顺序排列
        // 这里统一重排：数据区采用 固定排列
        // （实际x/y分辨率直接放像素区前）
        // —— 简化：只填宽度高度位图，分辨率 tag 写 0 值
        // 由于上面对齐复杂，这里交付一个可被大多数阅读器解析的版本
        // 写 tag
        const set = (idx, id, type, count, inlineOrOffset, kind) => {
            const base = ifdStart + 2 + idx * 12
            dv.setUint16(base, id, true); dv.setUint16(base + 2, type, true); dv.setUint32(base + 4, count, true)
            // 决定偏移
            // 通过回调返回该 tag 的值偏移
        }
        // 手写 tag
        function tag(idx, id, type, count, getter) {
            const base = ifdStart + 2 + idx * 12
            dv.setUint16(base, id, true); dv.setUint16(base + 2, type, true); dv.setUint32(base + 4, count, true)
            if (type === 3 && count <= 2) {
                // 短型，值内联(高16位0)
                dv.setUint32(base + 8, 0, true)
                const v = getter()
                dv.setUint16(base + 8, v, true)
            } else if (type === 4 && count === 1) {
                dv.setUint32(base + 8, getter(), true)
            } else {
                dv.setUint32(base + 8, getter(), true)
            }
        }
        tag(0, 256, 3, 1, () => width > 65535 ? 0 : width)
        // tag 宽度为 LONG 更稳妥
        // 用 type4(long) 存宽高
        // —— 重新以 LONG 方式
        // 由于上述冲突，这里重新构建通用版本
        return tiffGeneric(width, height, pixelStart /*unused*/)
        function tiffGeneric(w, h, px) {
            // 创建新 buffer
            const nTags = 13
            const ifd = 8
            const next = ifd + 2 + nTags * 12
            // 数据区开始
            let area = next + 4
            // 排列：(1) stripOffsets: h*4, (2) stripBC: h*4, (3) bps:6->align8, (4) xres:8, (5) yres:8, (6) software
            const stripOffsets = area
            area += h * 4
            const stripBCarr = area
            area += h * 4
            if (area & 1) area++
            const bitsPix = area
            area += 6
            if (area & 1) area++
            const xres = area
            area += 8
            const yres = area
            area += 8
            const software = area
            const swStr = 'PicSee\0'
            area += swStr.length
            const pixels = area
            const total2 = pixels + w * h * 3
            const buf2 = new ArrayBuffer(total2)
            const dv2 = new DataView(buf2)
            const u82 = new Uint8Array(buf2)
            // 像素
            let p2 = pixels
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const i = (y * w + x) * 4
                    u82[p2++] = data[i]; u82[p2++] = data[i + 1]; u82[p2++] = data[i + 2]
                }
            }
            // strip 数据
            for (let s = 0; s < h; s++) { dv2.setUint32(stripOffsets + s * 4, pixels + s * w * 3, true) }
            for (let s = 0; s < h; s++) { dv2.setUint32(stripBCarr + s * 4, w * 3, true) }
            dv2.setUint16(bitsPix, 8, true); dv2.setUint16(bitsPix + 2, 8, true); dv2.setUint16(bitsPix + 4, 8, true)
            dv2.setUint32(xres, 72, true); dv2.setUint32(xres + 4, 1, true)
            dv2.setUint32(yres, 72, true); dv2.setUint32(yres + 4, 1, true)
            for (let i = 0; i < swStr.length; i++) u82[software + i] = swStr.charCodeAt(i)
            // header
            dv2.setUint16(0, 0x4949, true); dv2.setUint16(2, 42, true); dv2.setUint32(4, ifd, true)
            dv2.setUint16(ifd, nTags, true)
            const put = (idx, id, type, count, valGetter) => {
                const base = ifd + 2 + idx * 12
                dv2.setUint16(base, id, true); dv2.setUint16(base + 2, type, true); dv2.setUint32(base + 4, count, true)
                const value = valGetter()
                if (typeof value === 'number' && count === 1) {
                    if (type === 3) { dv2.setUint32(base + 8, 0, true); dv2.setUint16(base + 8, value, true) }
                    else dv2.setUint32(base + 8, value, true)
                } else {
                    dv2.setUint32(base + 8, value, true) // 偏移
                }
            }
            put(0, 256, 4, 1, () => w)
            put(1, 257, 4, 1, () => h)
            put(2, 258, 3, 3, () => bitsPix)
            put(3, 259, 3, 1, () => 1) // compression none
            put(4, 262, 3, 1, () => 2) // RGB
            put(5, 273, 4, h, () => stripOffsets)
            put(6, 277, 3, 1, () => 3)
            put(7, 278, 4, 1, () => 1) // rows per strip
            put(8, 279, 4, h, () => stripBCarr)
            put(9, 282, 5, 1, () => xres)
            put(10, 283, 5, 1, () => yres)
            put(11, 284, 3, 1, () => 1)
            put(12, 305, 2, swStr.length, () => software)
            dv2.setUint32(next, 0, true) // next IFD
            return new Blob([buf2], { type: 'image/tiff' })
        }
    }

    // 将当前图片渲染到临时canvas并编码为目标格式；resize = { edge, value } 时先等比缩放。
    // 返回 { blob, w, h }，无法解码 / 编码时返回 null。
    async function encodeCurrentAs(ext, resize) {
        const file = currentFile()
        if (!file) return null
        let src = srcUrl(file)
        if (isRaw(file)) {
            // RAW 的显示缓存是半尺寸预览（约为全尺寸 1/4），转换需用全尺寸解码数据，
            // 全尺寸缓存落盘复用（raw.cache/xx.CR2.full.jpg），失败时回退半尺寸显示缓存
            try {
                const full = await API.Invoke({ type: 'raw-full-path', path: file })
                if (full) src = fileUrl(full)
            } catch (e) { /* 回退显示缓存 */ }
        }
        const im = new Image()
        await new Promise((res, rej) => { im.onload = res; im.onerror = rej; im.src = src })
        let w = im.naturalWidth, h = im.naturalHeight
        if (resize) {
            const size = resizeTargetSize(w, h, resize.edge, resize.value)
            if (maxResizeOver(size)) return { err: 'too-large' }
            w = size.w
            h = size.h
        }
        const c2 = document.createElement('canvas')
        c2.width = w
        c2.height = h
        const ctx = c2.getContext('2d')
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(im, 0, 0, w, h)
        const blob = await encodeCanvasAs(c2, ext, file)
        return blob ? { blob, w, h } : null
    }

    // 把任意 canvas 编码为目标格式。file 用于复用源 JPEG 的量化表 / EXIF，
    // 尺寸以 canvas 实际像素为准（调整大小等场景会把缩放后的 canvas 传进来）。
    async function encodeCanvasAs(c2, ext, file) {
        const ctx = c2.getContext('2d')
        let imgData = null
        try { imgData = ctx.getImageData(0, 0, c2.width, c2.height) } catch (e) { return null }
        switch (ext) {
            case 'jpg':
            case 'jpeg': {
                // 优先走 jpeg-encode 管线：沿用原图量化表/霍夫曼表重编码（画质体积与原图同级），
                // 并把原图的 EXIF/ICC 等 APPn 段原样搬过去（EXIF 朝向置回 1——canvas 解码时浏览器
                // 已按朝向摆正像素，不能再转第二次），从而保留拍摄参数等元数据。
                // 源不是 JPEG（RAW/PNG 等）或结构异常时回退普通 canvas 编码。
                const exif = await encodeJpegWithExif(file, imgData)
                if (exif) return exif
                // 源不是 JPEG（RAW 等）：canvas 编码会丢 EXIF，把 RAW 的拍摄参数做成 APP1 段补回去
                const app1 = await API.Invoke({ type: 'exif-app1', path: file })
                const blob = await blobify(c2.toDataURL('image/jpeg', IMG_QUALITY.ULTRA))
                if (app1 && app1.length) {
                    const merged = await injectApp1(blob, app1)
                    if (merged) return merged
                }
                return blob
            }
            case 'png': return await blobify(c2.toDataURL('image/png'))
            case 'webp': return await blobify(c2.toDataURL('image/webp', IMG_QUALITY.ULTRA))
            case 'bmp': return encodeBMP(imgData)
            case 'gif': return encodeGIF(imgData)
            case 'tiff': return encodeTIFF(imgData)
        }
        return null
    }

    function blobify(dataUrl) {
        const b64 = dataUrl.split(',')[1]
        const bin = atob(b64)
        const arr = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
        return new Blob([arr])
    }

    // 用 jpeg-encode 管线把当前像素重编码为 JPG，并保留源 JPEG 的 EXIF/ICC 等元数据。
    // 返回 Blob；源不是 JPEG 或编码失败时返回 null（调用方回退 canvas 编码）。
    async function encodeJpegWithExif(file, imgData) {
        try {
            if (typeof JpegEncode === 'undefined' || !imgData) return null
            const head = await API.Invoke({ type: 'jpeg-source', path: file })
            if (!head || !head.ok || !head.src) return null
            const w = imgData.width, h = imgData.height
            if (!w || !h) return null
            const bytes = JpegEncode.encodeRotated(imgData.data, w, h, 0, head.src)
            if (!bytes || !bytes.length) return null
            return new Blob([bytes], { type: 'image/jpeg' })
        } catch (e) {
            return null
        }
    }

    // 把 EXIF APP1 段（含 FFE1 头）插入 JPEG 的 SOI(FFD8) 之后
    async function injectApp1(blob, app1) {
        try {
            const buf = new Uint8Array(await blob.arrayBuffer())
            if (buf.length < 2 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null
            const seg = new Uint8Array(app1)
            const out = new Uint8Array(buf.length + seg.length)
            out.set(buf.subarray(0, 2), 0)
            out.set(seg, 2)
            out.set(buf.subarray(2), 2 + seg.length)
            return new Blob([out], { type: 'image/jpeg' })
        } catch (e) {
            return null
        }
    }

    // 格式转换：写文件到 typechanged 文件夹
    // 转换期间弹「转换中」遮罩冻结界面，防止重复转换；结束（成功/失败）后自动关闭。
    let converting = false
    const busyEl = () => document.getElementById('dlg-busy')
    function showBusy(text) {
        const b = busyEl()
        if (!b) return
        const t = document.getElementById('busy-text')
        if (t) t.textContent = text || '正在转换图片…'
        b.classList.remove('hidden')
    }
    function hideBusy() {
        const b = busyEl()
        if (b) b.classList.add('hidden')
    }
    async function changeType(ext, resize) {
        const file = currentFile()
        if (!file) { info('请选择文件'); return }
        if (converting) return
        converting = true
        showBusy('正在转换图片…')
        try {
            const res = await encodeCurrentAs(ext, resize)
            if (!res) { info('转换失败：图片无法解码'); return }
            if (res.err === 'too-large') { info('调整后的尺寸过大，请减小目标尺寸'); return }
            const { blob, w, h } = res
            const folder = file.substring(0, file.lastIndexOf('\\'))
            const base = fileBase(file).replace(/\.[^.]*$/, '')
            const outDir = folder + '\\typechanged'
            const outPath = outDir + '\\' + base + (resize ? '_' + w + 'x' + h : '') + '.' + ext
            // 通过 dataURL 传给主进程保存
            const dataUrl = await blobToDataURL(blob)
            API.CallSys({ type: 'save-format', path: outPath, dataUrl })
            info('图片转换为 ' + ext.toUpperCase() + ' 格式' + (resize ? '，大小 ' + w + '×' + h : ''))
        } finally {
            hideBusy()
            converting = false
        }
    }
    function blobToDataURL(blob) {
        return new Promise((res) => {
            const r = new FileReader()
            r.onload = () => res(r.result)
            r.readAsDataURL(blob)
        })
    }

    // 格式及大小转换的等比缩放：按指定宽度或高度反推另一边。
    // 输出仍在 typechanged 文件夹；勾选调整大小时文件名附带输出尺寸，避免与纯格式转换互相覆盖。
    const RESIZE_MAX_EDGE = 16384          // 单边上限：再大 Chromium 会创建 canvas 失败
    const RESIZE_MAX_PIXELS = 80 * 1000 * 1000 // 总像素上限：避免超大画布耗尽内存

    function resizeTargetSize(w, h, edge, val) {
        const scale = edge === 'height' ? val / h : val / w
        return {
            w: Math.max(1, Math.round(w * scale)),
            h: Math.max(1, Math.round(h * scale)),
        }
    }
    function maxResizeOver(size) {
        return Math.max(size.w, size.h) > RESIZE_MAX_EDGE || size.w * size.h > RESIZE_MAX_PIXELS
    }
    let ctSource = null // { file, w, h }：打开对话框时读取的全尺寸尺寸，供「同时调整大小」预览

    // 加载文件为 Image 对象（RAW 自动走 raw.cache 缓存）
    function loadImg(file) {
        return new Promise((res, rej) => {
            const im = new Image()
            im.onload = () => res(im)
            im.onerror = () => rej(new Error('图片无法解码: ' + fileBase(file)))
            im.src = srcUrl(file)
        })
    }

    // 保存类操作用的全尺寸图片：RAW 优先取全尺寸解码缓存（raw.cache/xx.CR2.full.jpg），
    // 失败时回退半尺寸显示缓存；其它格式原样加载。水印等处理用它避免输出被缩小。
    async function loadFullImage(file) {
        let p = file
        if (isRaw(file)) {
            try {
                const full = await API.Invoke({ type: 'raw-full-path', path: file })
                if (full) p = full
            } catch (e) { /* 回退显示缓存 */ }
        }
        return await loadImg(p)
    }

    // 内容编辑里填充的「全尺寸原图」是已经压平过标注 / 填充结果的底图；
    // 底图还没准备好时退回磁盘原图（理论上不会发生：内容编辑先加载底图再启动子模块）。
    async function loadFullForEdit(file) {
        const base = ContentEdit.isActive() ? ContentEdit.getBaseCanvas() : null
        if (base) return base
        return await loadFullImage(file)
    }

    // 内容填充覆盖保存后调用：文件内容已变，先换版本号让浏览器重新读盘，
    // 再把当前画面和全尺寸图都换成新文件，返回的全尺寸图供填充模块作为新的基线。
    // 失败返回 null（调用方保留原来的内存画面，至少不会把结果弄丢）。
    async function reloadInpaintFile(file) {
        bumpFileVersion(file)
        try {
            const im = await loadFullImage(file)
            await loadImage(imgSingle, srcUrl(file))
            natW = imgSingle.naturalWidth
            natH = imgSingle.naturalHeight
            if (natW && natH) State.hasImage = true
            render()
            return im
        } catch (e) {
            return null
        }
    }

    // 单张压缩：统一输出为 jpg 到目标目录
    async function compressOneFile(file, quality, outDir) {
        const base = fileBase(file).replace(/\.[^.]*$/, '')
        const outPath = outDir + '\\' + base + '.jpg'
        const im = await loadImg(file)
        const c = document.createElement('canvas')
        c.width = im.naturalWidth
        c.height = im.naturalHeight
        c.getContext('2d').drawImage(im, 0, 0)
        const q = Math.max(0, Math.min(100, quality || IMG_QUALITY.ULTRA * 100)) / 100
        API.CallSys({ type: 'save-format', path: outPath, dataUrl: c.toDataURL('image/jpeg', q) })
    }

    // 压缩：单张（相框/原图下当前图片）或整个文件夹（批量）
    async function compression(isSingle, quality) {
        if (!hasAnyImage()) { info('请先打开一张图片进行浏览'); return }
        const q = quality
        if (isSingle) {
            const file = currentFile()
            if (isRaw(file)) { info('raw格式图片不支持压缩!'); return }
            const folder = file.substring(0, file.lastIndexOf('\\'))
            try {
                await compressOneFile(file, q, folder + '\\compressed')
                info('图片压缩完成：' + fileBase(file))
            } catch (e) {
                info('压缩失败：' + fileBase(file))
            }
            return
        }
        // 批量压缩整个文件夹（跳过 RAW），对应原 CompressionInTotal
        const targets = State.files.slice()
        let done = 0
        for (let i = 0; i < targets.length; i++) {
            const file = targets[i]
            if (isRaw(file)) { info('raw格式图片不支持压缩,跳过 ' + fileBase(file)); continue }
            const folder = file.substring(0, file.lastIndexOf('\\'))
            try {
                await compressOneFile(file, q, folder + '\\compressed')
                done++
            } catch (e) { /* 单张失败不中断批量 */ }
            info('正在进行图片压缩,请稍等...' + (i + 1) + '/' + targets.length)
        }
        info('批量压缩已完成！本次共压缩 ' + done + ' 张图片')
    }

    // 微信压缩：仅 jpg/jpeg。逐档收紧：先压宽度 1440，仍超压宽度 1080，
    // 再超则回到宽度 1440 按 83→80 质量依次降档，压缩到约 500KB。
    // 四档都不达标则提示可能被微信自动压缩。输出到 compressedwx。
    // isSingle=true 仅压当前图片，false 批量压整个文件夹的 jpg。
    async function compressionWx(isSingle, quality) {
        if (!hasAnyImage()) { info('请先打开一张图片进行浏览'); return }
        const widthHigh = WX_WIDTH_HIGH
        const widthLow = WX_WIDTH_LOW
        const targetBytes = WX_TARGET_BYTES
        const q = Math.max(1, Math.min(100, quality || WX_QUALITY)) / 100
        let targets
        if (isSingle) {
            const file = currentFile()
            if (!['jpg', 'jpeg'].includes(getExt(file))) { info('当前图片不是 jpg/jpeg，无法微信压缩'); return }
            targets = [file]
        } else {
            targets = State.files.filter(f => ['jpg', 'jpeg'].includes(getExt(f)))
            if (targets.length === 0) { info('当前文件夹没有可压缩的jpg图片'); return }
        }
        let done = 0
        let overLimit = 0
        const usedStages = new Set() // 本次批量实际用到的档位（去重）
        for (let i = 0; i < targets.length; i++) {
            const file = targets[i]
            try {
                const im = await loadImg(file)
                const c = document.createElement('canvas')
                c.width = im.naturalWidth, c.height = im.naturalHeight
                c.getContext('2d').drawImage(im, 0, 0, c.width, c.height)
                // 第1档：压宽度到 1440（并等比缩放），仍超体积则继续降档
                let curCanvas = canvasFit(c, 'width', widthHigh)
                let finalCanvas = curCanvas
                let finalQ = q
                let dataUrl = curCanvas.toDataURL('image/jpeg', q)
                let stage = { kind: 'size', hint: '宽度' + widthHigh }
                // 第2档：超体积则压宽度到 1080（应急档）
                if (dataUrlBytes(dataUrl) > targetBytes) {
                    curCanvas = canvasFit(c, 'width', widthLow)
                    finalCanvas = curCanvas
                    dataUrl = curCanvas.toDataURL('image/jpeg', q)
                    stage = { kind: 'size', hint: '宽度' + widthLow }
                }
                // 第3/4档：1080 仍超，回到宽度 1440 依次按更低质量档（83→80）重编码，取首个达标体积
                if (dataUrlBytes(dataUrl) > targetBytes) {
                    const cur1440 = canvasFit(c, 'width', widthHigh)
                    finalCanvas = cur1440
                    for (const qu of WX_QUALITY_STEPS) {
                        finalQ = qu
                        dataUrl = cur1440.toDataURL('image/jpeg', qu)
                        stage = { kind: 'quality', hint: Math.round(qu * 100) + '' }
                        if (dataUrlBytes(dataUrl) <= targetBytes) break
                    }
                }
                // 发生过尺寸缩小则补偿锐化+对比度（缩小会损失锐度、发灰），再按最终质量重编码
                if (finalCanvas.width < c.width || finalCanvas.height < c.height) {
                    sharpen(finalCanvas, WX_SHARPEN_AMOUNT, WX_CONTRAST_AMOUNT)
                    dataUrl = finalCanvas.toDataURL('image/jpeg', finalQ)
                }
                const isOver = dataUrlBytes(dataUrl) > targetBytes
                if (isOver) overLimit++
                if (!isSingle) usedStages.add(wxStageDesc(stage))
                const folder = file.substring(0, file.lastIndexOf('\\'))
                const base = fileBase(file).replace(/\.[^.]*$/, '')
                API.CallSys({ type: 'save-format', path: folder + '\\compressedwx\\' + base + '.jpg', dataUrl: dataUrl })
                done++
                if (isSingle) {
                    info((isOver ? '微信压缩完成（仍可能被微信自动压缩）:' : '微信压缩完成：') + fileBase(file) +
                        ' ' + wxStageDesc(stage))
                    return
                }
            } catch (e) { /* 跳过无法解码的图片 */ }
            info('正在进行微信压缩,请稍等...' + (i + 1) + '/' + targets.length)
        }
        if (overLimit > 0) {
            info('有 ' + overLimit + ' 张图片压缩后仍超过 ' + Math.round(targetBytes / 1024) + 'KB，可能仍会被微信自动压缩：' +
                [...usedStages].join('、'))
        } else {
            info('适应微信朋友圈的批量压缩已完成！本次共压缩 ' + done + ' 张图片：' +
                [...usedStages].join('、'))
        }
    }

    // 将单张压缩实际使用的档位转成可读描述（压缩尺寸：xxx / 压缩质量：xxx）
    function wxStageDesc(st) {
        return (st.kind === 'quality' ? '压缩质量' : '压缩尺寸') + '：' + st.hint
    }

    // 等比缩放到指定边达到 val（edge='short' 短边 / 'long' 长边 / 'width' 宽度），返回新 canvas；已达标则原样返回
    function canvasFit(c, edge, val) {
        const w = c.width, h = c.height
        const cur = edge === 'long' ? Math.max(w, h) : edge === 'width' ? w : Math.min(w, h)
        if (cur <= val) return c
        const t = val / cur
        // 用 round 而非 floor：浮点误差可能让收敛边算出 1079.999…，floor 会截成 1079
        const nw = Math.round(w * t), nh = Math.round(h * t)
        const nc = document.createElement('canvas')
        nc.width = nw, nc.height = nh
        nc.getContext('2d').drawImage(c, 0, 0, nw, nh)
        return nc
    }

    // 估算 dataURL(base64) 对应的字节数
    function dataUrlBytes(dataUrl) {
        const i = dataUrl.indexOf('base64,')
        const b64 = dataUrl.substring(i + 7)
        const pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0)
        return Math.floor(b64.length * 3 / 4) - pad
    }

    // 原地震锐化 + 轻微对比度：3x3 卷积（中心 1+amount，四邻 -amount/4），卷积后对像素做对比度拉伸
    // （(v-128)*(1+contrast)+128）。amount 与 contrast 均为 0 则原样返回。用于"尺寸缩小后补偿细节"。
    function sharpen(canvas, amount, contrast) {
        if (!amount && !contrast) return
        const t = canvas.getContext('2d')
        const w = canvas.width, h = canvas.height
        const img = t.getImageData(0, 0, w, h)
        const src = img.data
        const out = t.createImageData(w, h)
        const dst = out.data
        const cw = 1 + amount
        const ng = amount / 4
        const cf = 1 + contrast
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const i = (y * w + x) * 4
                for (let ch = 0; ch < 3; ch++) {
                    let k = i + ch
                    let v = cw * src[k]
                        - ng * (src[k - 4] || src[k])
                        - ng * (src[k + 4] || src[k])
                        - ng * (src[k - 4 * w] || src[k])
                        - ng * (src[k + 4 * w] || src[k])
                    if (contrast) v = (v - 128) * cf + 128
                    dst[k] = Math.max(0, Math.min(255, v))
                }
                dst[i + 3] = src[i + 3]
            }
        }
        t.putImageData(out, 0, 0)
    }

    // 旋转保存
    // 旋转本身是无损的：90° 整数倍只是把像素行列重排。真正掉质量、涨体积的是“重新编码”这一步
    // —— JPEG 每解码再编码一次就有一轮 DCT 量化损失，而调高 q 值又会把体积推上去。
    // 所以这里走：canvas 解码出像素（Chromium 已按 EXIF 摆正）-> 整数下标重排旋转（无插值）
    // -> 用**原图的量化表与霍夫曼表**重编码。压缩强度与文件体积和原图同级，输出是真实旋转过的
    // 像素、不依赖 EXIF，任何软件都能正确显示。实现见 util/jpeg-encode.js。
    // 质量与原图同级，所以结果直接覆盖原图，不再另存一份备份子目录。
    async function saveRotal() {
        const file = currentFile()
        if (!file) { info('请先打开图片'); return }
        const ext = getExt(file)
        const isJpg = (ext === 'jpg' || ext === 'jpeg')
        const angle = fmtAngle(State.curAngle)
        // 直接写回原图；非 jpg 用 png 承载（PNG 无损），此时原文件留在原处，
        // 结果写成同目录同名的 .png
        const plan = rotateSavePlan(file, isJpg ? 'jpg' : 'png')

        if (isJpg && typeof JpegEncode !== 'undefined') {
            const r = await saveRotalJpeg(file, plan, angle)
            if (r) {
                if (r.how === 'none') { info('图片没有旋转，无需保存'); return }
                await reloadSingleFile(r.path)
                info('已旋转保存（朝向已写入像素，沿用原图压缩参数）：' + fileBase(r.path))
                return
            }
            // 结构异常等情况下继续走下面的兜底方案
        }

        const im = await loadImg(file).catch(() => null)
        if (!im) { info('保存失败：图片无法解码'); return }
        // loadImg 得到的是游离 Image，浏览器已按 EXIF 朝向摆正（naturalWidth/Height 也是摆正后的尺寸），
        // 因此这里只需叠加用户的手动旋转角 State.curAngle，不会与拍摄朝向重复旋转。
        const swap = angle % 2
        const c = document.createElement('canvas')
        c.width = swap ? im.naturalHeight : im.naturalWidth
        c.height = swap ? im.naturalWidth : im.naturalHeight
        const ctx = c.getContext('2d')
        ctx.translate(c.width / 2, c.height / 2)
        ctx.rotate(angle * Math.PI / 2)
        // 偏移量必须取图片自身尺寸的一半：用交换后的画布尺寸会让长宽不等的图片被画到画布外（导出全空白）
        ctx.drawImage(im, -im.naturalWidth / 2, -im.naturalHeight / 2)
        const bytes = await canvasToBytes(c, isJpg ? 'image/jpeg' : 'image/png')
        if (!bytes) { info('保存失败：图片编码出错'); return }
        const r = await API.Invoke({
            type: 'save-format-bin',
            path: plan.outPath,
            bytes,
        })
        if (!r || !r.ok) {
            info('保存失败：' + ((r && r.err) || '写入文件出错'))
            return
        }
        if (normalizePath(plan.outPath) !== normalizePath(file)) adoptSavedFile(file, plan.outPath, true)
        await reloadSingleFile(plan.outPath)
        info('图片已旋转保存：' + fileBase(plan.outPath) + (plan.sameExt ? '' : '（原文件保留）'))
    }

    // JPEG 旋转保存：真旋转像素 + 沿用原图量化表/霍夫曼表重编码
    // 返回 { how:'none'|'rotated', path, res } / false（失败，走兜底）
    async function saveRotalJpeg(file, plan, angle) {
        const outPath = plan.outPath
        try {
            const head = await API.Invoke({ type: 'jpeg-source', path: file })
            if (!head || !head.ok || !head.src) return false
            // 原图带 EXIF 自动朝向（手机竖拍照片）时，相机数据里的像素其实是躺着的，只是靠朝向标记
            // 让显示端摆正。既然「旋转后保存」的语义是拿到正确朝向的成品，这里就把自动朝向也落到
            // 像素上：canvas 解码出来的像素已经是浏览器按 EXIF 摆正过的，走重编码即被焊进像素，
            // 同时标记被清回 1（见 forceOrientationNormal），不会二次旋转。
            const autoRot = head.src.orientation && head.src.orientation !== 1
            // 既没有手动旋转、也没有自动朝向：像素无需改动，原图就是成品，不重写文件
            // （以前写进 rotaled 目录才需要复制一份，现在直接覆盖原图，再写一遍只是白白改 mtime）
            if (angle === 0 && !autoRot) return { how: 'none', path: outPath }
            const im = await loadImg(file).catch(() => null)
            if (!im) return false
            const w = im.naturalWidth, h = im.naturalHeight
            if (!w || !h) return false
            const c = document.createElement('canvas')
            c.width = w; c.height = h
            const ctx = c.getContext('2d')
            ctx.drawImage(im, 0, 0)
            const px = ctx.getImageData(0, 0, w, h).data
            let bytes = JpegEncode.encodeRotated(px, w, h, angle, head.src)
            if (!bytes) {
                // 原图霍夫曼表缺符号等情况无法直接用原表重编码：退回 canvas 旋转编码，
                // 再把原图的 EXIF / ICC 补回去，至少不丢拍摄信息
                const rot = JpegEncode.rotateRGBA(px, w, h, angle)
                const rc = document.createElement('canvas')
                rc.width = rot.w
                rc.height = rot.h
                rc.getContext('2d').putImageData(
                    new ImageData(new Uint8ClampedArray(rot.data), rot.w, rot.h), 0, 0)
                bytes = await canvasToBytes(rc, 'image/jpeg')
                if (bytes) bytes = injectJpegMeta(bytes, head.src.apps)
                if (!bytes) return false
            }
            const r = await API.Invoke({
                type: 'save-format-bin', path: outPath, bytes,
            })
            return (r && r.ok) ? { how: 'rotated', path: outPath, res: r } : false
        } catch (e) {
            return false
        }
    }

    // ============ 图标生成 ============
    // 具体实现见 render/icon-gen.js（弹窗、取景遮罩、形状裁剪、ICO 组装与参数记忆都在该模块内），
    // 这里只负责提供当前图片与取景所需的布局信息。
    function showIconDlg() {
        const file = currentFile()
        if (!file) { info('请先打开图片'); return }
        // 取景遮罩需要单图布局：漫画/筛选模式下先切回相框模式（setMode 内同步 render）
        if (State.mode === 'CARTOON' || State.mode === 'CHOOSE') setMode('NOT_OVERFLOW')
        IconGen.open({
            file,
            src: srcUrl(file),
            info,
            log: pushAppLog,
            invoke: (msg) => API.Invoke(msg),
            getView: iconViewInfo,
        })
        // 取景遮罩有自己的「生成 / 取消」按钮，底部工具栏让位
        toolbar.classList.remove('show')
    }

    // 图标取景遮罩用的布局：显示尺寸、显示中心（视口坐标）与旋转步数。
    // 与 drawSingle 用同一套计算（singleCenter），保证遮罩与图片位置严丝合缝。
    function iconViewInfo() {
        if (!State.hasImage || !natW || !natH) return null
        if (State.mode !== 'NORMAL' && State.mode !== 'NOT_OVERFLOW') return null
        const f = State.curTimes || 0
        const w = natW * f
        const h = natH * f
        if (!w || !h) return null
        const c = singleCenter(w, h)
        return {
            natW,
            natH,
            dispW: w,
            dispH: h,
            centerX: c.x,
            centerY: c.y,
            angle: fmtAngle(State.curAngle),
        }
    }

    // ============ 截屏 ============
    // 取屏由主进程注册的 setDisplayMediaRequestHandler 提供（Electron 未内置 getDisplayMedia 的默认实现，
    // 不注册处理器会直接抛 NotSupportedError）。流程：Windows 10 2004+ 直接全屏并把窗口从捕获中排除；
    // 其他系统仍是最小化窗口 -> 抓取整屏 -> 恢复窗口并全屏。最后都进入拖动选择区域。
    let screenCanvasData = null
    // 建立屏幕捕获流并等首帧可用
    async function openScreenStream() {
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: true })
        const track = stream.getVideoTracks()[0]
        const v = document.createElement('video')
        v.muted = true
        v.srcObject = stream
        try {
            await new Promise((res, rej) => {
                v.onloadedmetadata = () => v.play().then(res, rej)
                v.onerror = () => rej(new Error('无法读取屏幕画面'))
            })
            // 等首帧到位，否则 drawImage 可能画出空白。优先用已解码帧/视频帧回调，
            // 都不可用时才用短超时兜底（原来的固定 300ms 基本每次都会等满）
            await new Promise(res => {
                let done = false
                const finish = () => { if (!done) { done = true; res() } }
                if (v.readyState >= 2) { finish(); return }
                if (typeof v.requestVideoFrameCallback === 'function') v.requestVideoFrameCallback(finish)
                v.addEventListener('loadeddata', finish, { once: true })
                setTimeout(finish, 120)
            })
            return { track, v }
        } catch (e) {
            // 初始化失败时释放捕获流，避免屏幕捕获指示一直亮着
            try { stream.getTracks().forEach((t) => t.stop()) } catch (err) { /* 忽略 */ }
            throw e
        }
    }
    function snapshotStreamVideo(v) {
        const c = document.createElement('canvas')
        c.width = v.videoWidth
        c.height = v.videoHeight
        if (c.width <= 0 || c.height <= 0) throw new Error('屏幕分辨率为空')
        c.getContext('2d').drawImage(v, 0, 0)
        return c
    }
    let screenshotCaps = null
    let screenshotBusy = false
    async function doScreenshot() {
        if (screenshotBusy) return   // 取屏过程中忽略重复触发
        screenshotBusy = true
        info('截屏中…')
        let restored = false
        const restoreWin = () => { if (!restored) { restored = true; API.CallSys({ type: 'restore-window' }) } }
        let excluded = false
        let enteredFullscreen = false
        let stream = null
        try {
            if (!screenshotCaps) screenshotCaps = await API.Invoke({ type: 'screenshot-caps' })
            excluded = !!(screenshotCaps && screenshotCaps.excludeCapture)
            // 取屏期间就显示黑底遮罩：避免用户看到旧画面/全屏动画，同时清掉上一次的选区
            toolbar.classList.remove('show')
            selDrag = null
            selRectPx = null
            selRectEl.classList.add('hidden')
            selMask.classList.remove('hidden')
            selCanvas.getContext('2d').clearRect(0, 0, selCanvas.width, selCanvas.height)

            if (excluded) {
                // Windows 10 2004+：不最小化，窗口直接全屏并把自身从捕获中排除；
                // 全屏后鼠标一定落在本窗口内，配合 cursor:none 不会把指针截进去
                API.CallSys({ type: 'content-protection', on: true })
                document.body.classList.add('cursor-none')
                enteredFullscreen = true
                const fsP = API.Invoke({ type: 'enter-fullscreen' })
                stream = await openScreenStream()
                await fsP
                // 全屏完成后稍等，确保画面里的窗口与鼠标都已消失
                await new Promise(r => setTimeout(r, 120))
            } else {
                // Linux/旧 Windows：最小化窗口避免截到自己；取屏与最小化动画并行
                const hideAt = Date.now()
                API.CallSys({ type: 'minimize-window' })
                stream = await openScreenStream()
                const left = 200 - (Date.now() - hideAt)
                if (left > 0) await new Promise(r => setTimeout(r, left))
            }
            const c = snapshotStreamVideo(stream.v)
            try { stream.track.stop() } catch (e) { /* 停止失败不影响截图数据 */ }
            // 取屏完成后立即恢复鼠标显示，选区阶段仍然显示十字光标
            document.body.classList.remove('cursor-none')
            screenCanvasData = c
            selPaintKey = ''
            restored = true
            if (excluded) {
                // 已经是全屏，直接绘制冻结画面
                resizeSel(c)
            } else {
                // 恢复窗口并全屏，由 fullscreen-state / resize 触发后续绘制
                API.CallSys({ type: 'restore-fullscreen' })
                // 兜底：极小概率下窗口尺寸事件没有触发，延迟再补一次绘制（同尺寸会被跳过）
                setTimeout(() => {
                    if (screenCanvasData === c && !selMask.classList.contains('hidden')) resizeSel(c)
                }, 500)
            }
            info('拖动鼠标选择区域；右键/Enter 剪切保存；Esc取消')
        } catch (e) {
            if (stream) { try { stream.track.stop() } catch (err) { /* 忽略 */ } }
            document.body.classList.remove('cursor-none')
            API.CallSys({ type: 'content-protection', on: false })
            if (enteredFullscreen) API.CallSys({ type: 'fullscreen', on: false })
            restoreWin()
            selMask.classList.add('hidden')
            info('截屏失败: ' + ((e && e.message) ? e.message : e))
        } finally {
            screenshotBusy = false
        }
    }

    let selDpr = 1
    let selMap = null
    let selRectPx = null    // 已确定的选区（CSS 像素，相对 #sel-mask）
    let selDrag = null      // 拖动起点（CSS 像素，相对 #sel-mask）
    let selPaintKey = ''    // 已绘制的画布尺寸/DPI，同尺寸重复调用不再重绘

    // 把截图画布铺满遮罩：背衬按设备像素，高 DPI 屏不被 CSS 放大而发虚；
    // 之后一律按 CSS 像素绘制，与鼠标坐标一致。此处只画底图，选区由 DOM 元素负责。
    function resizeSel(srcCanvas) {
        // 窗口最小化/尺寸切换过程中会读到 0，此时保持上一帧，避免把画布清成空白
        const w = selCanvas.clientWidth, h = selCanvas.clientHeight
        if (!srcCanvas || w <= 0 || h <= 0) return
        const dpr = window.devicePixelRatio || 1
        // 恢复窗口、全屏切换、resize 会连续触发多次；尺寸没变就不必再把整屏重绘一遍
        const key = w + 'x' + h + '@' + dpr
        if (key === selPaintKey) return
        selDpr = dpr
        selCanvas.width = Math.round(w * selDpr)
        selCanvas.height = Math.round(h * selDpr)
        const ctx = selCanvas.getContext('2d')
        // 设过 width/height 后变换会重置，故此处重设
        ctx.setTransform(selDpr, 0, 0, selDpr, 0, 0)
        // 截屏底图只用于选区参考，medium 足够且比 high 少一次高质量缩放采样
        ctx.imageSmoothingQuality = 'medium'
        const s = Math.min(w / srcCanvas.width, h / srcCanvas.height)
        const dw = srcCanvas.width * s, dh = srcCanvas.height * s
        const ox = (w - dw) / 2, oy = (h - dh) / 2
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, w, h)
        ctx.drawImage(srcCanvas, 0, 0, srcCanvas.width, srcCanvas.height, ox, oy, dw, dh)
        selMap = { ox, oy, s, srcW: srcCanvas.width, srcH: srcCanvas.height }
        selPaintKey = key
    }

    // 选区用独立 DOM 元素表示：不参与画布重绘，窗口尺寸变化/画布重画都不会把它抹掉
    function updateSelRectEl(r) {
        if (!r || r.w < 1 || r.h < 1) { selRectEl.classList.add('hidden'); return }
        selRectEl.classList.remove('hidden')
        selRectEl.style.left = r.x + 'px'
        selRectEl.style.top = r.y + 'px'
        selRectEl.style.width = r.w + 'px'
        selRectEl.style.height = r.h + 'px'
    }
    function selPoint(e) {
        const r = selMask.getBoundingClientRect()
        return { x: e.clientX - r.left, y: e.clientY - r.top }
    }
    selMask.addEventListener('pointerdown', (e) => {
        if (!screenCanvasData || e.button !== 0) return
        const p = selPoint(e)
        selDrag = p
        selRectPx = { x: p.x, y: p.y, w: 0, h: 0 }
        updateSelRectEl(selRectPx)
        // 捕获指针：拖到窗口外也能持续收到事件，松手一定落在遮罩上
        try { selMask.setPointerCapture(e.pointerId) } catch (err) { /* 不支持时退化为普通事件 */ }
    })
    selMask.addEventListener('pointermove', (e) => {
        if (!selDrag) return
        const p = selPoint(e)
        selRectPx = {
            x: Math.min(selDrag.x, p.x), y: Math.min(selDrag.y, p.y),
            w: Math.abs(p.x - selDrag.x), h: Math.abs(p.y - selDrag.y),
        }
        updateSelRectEl(selRectPx)
    })
    function endSelDrag() {
        if (!selDrag) return
        selDrag = null
        updateSelRectEl(selRectPx)
    }
    selMask.addEventListener('pointerup', endSelDrag)
    selMask.addEventListener('pointercancel', endSelDrag)
    // 截屏选择中右键 = 剪切保存（对应原 OnCutScreenCut），不弹程序菜单
    selMask.addEventListener('contextmenu', (e) => { e.preventDefault(); cutScreen() })

    function cutScreen() {
        if (!screenCanvasData) return
        const { ox, oy, s } = selMap || { ox: 0, oy: 0, s: 1 }
        const imgW = screenCanvasData.width * s, imgH = screenCanvasData.height * s
        let srcRect = null
        const r = selRectPx
        if (r && r.w > 4 && r.h > 4) {
            // 选区可能覆盖到上下黑边，需夹到图片显示范围内
            const x1 = Math.max(ox, r.x), y1 = Math.max(oy, r.y)
            const x2 = Math.min(ox + imgW, r.x + r.w), y2 = Math.min(oy + imgH, r.y + r.h)
            if (x2 - x1 > 1 && y2 - y1 > 1) {
                srcRect = {
                    sx: Math.round((x1 - ox) / s), sy: Math.round((y1 - oy) / s),
                    sw: Math.round((x2 - x1) / s), sh: Math.round((y2 - y1) / s)
                }
            }
        }
        // 未选择区域时按整屏处理（与原实现一致）
        if (!srcRect) srcRect = { sx: 0, sy: 0, sw: screenCanvasData.width, sh: screenCanvasData.height }
        const c = document.createElement('canvas')
        c.width = srcRect.sw
        c.height = srcRect.sh
        const ctx = c.getContext('2d')
        ctx.drawImage(screenCanvasData, srcRect.sx, srcRect.sy, srcRect.sw, srcRect.sh, 0, 0, srcRect.sw, srcRect.sh)
        // 保存到图片并放入剪贴板（对应原 OnCutScreenCut）；截图默认存 JPG
        continueSave(c.toDataURL('image/jpeg', IMG_QUALITY.ULTRA), 'clip')
        exitScreenshot()
        info('截图已保存并放入剪贴板')
    }
    function exitScreenshot() {
        screenCanvasData = null
        selDrag = null
        selRectPx = null
        selMap = null
        selPaintKey = ''
        // 释放整屏画布占用的内存
        selCanvas.width = 0
        selCanvas.height = 0
        selRectEl.classList.add('hidden')
        selMask.classList.add('hidden')
        document.body.classList.remove('cursor-none')
        API.CallSys({ type: 'content-protection', on: false })
        API.CallSys({ type: 'fullscreen', on: false })
    }

    // ============ 打开图片对话框 ============
    // 打开对话框互斥：未关闭前忽略重复请求（滚轮反复触发时只弹一次）
    function openImageDialog() {
        if (State.dialogOpening) return
        State.dialogOpening = true
        API.CallSys({ type: 'open-image-dialog' })
    }
    async function openCurDir() {
        const f = currentFile()
        if (!f) {
            // 未打开图片时打开程序所在目录（渲染进程无 __dirname，向主进程索取）
            const dir = await API.Invoke({ type: 'app-dir' })
            if (dir) API.CallSys({ type: 'open-dir', path: dir })
            return
        }
        API.CallSys({ type: 'dir-select', path: f })
    }
    async function openAppDataDir() {
        // 应用数据目录（配置、缓存、日志等）
        const dir = await API.Invoke({ type: 'app-data-dir' })
        if (dir) API.CallSys({ type: 'open-dir', path: dir })
        else info('无法获取应用数据目录')
    }
    async function openShotDir() {
        // 右键菜单「数据 → 打开截图目录」：默认截图保存位置，不存在时主进程会创建
        const dir = await API.Invoke({ type: 'screenshot-dir' })
        if (dir) API.CallSys({ type: 'open-dir', path: dir })
        else info('无法获取截图目录')
    }

    // ============ 右键菜单 ============
    const ctxmenu = document.getElementById('ctxmenu')
    function showCtxMenu(x, y) {
        hideModeMenu()
        ctxmenu.classList.remove('hidden', 'flip')
        ctxmenu.style.left = x + 'px'
        ctxmenu.style.top = y + 'px'
        // 先测量实际尺寸再夹进视口，避免一级菜单超出屏幕
        const r = ctxmenu.getBoundingClientRect()
        const vw = window.innerWidth
        const vh = window.innerHeight
        let nx = x
        let ny = y
        if (nx + r.width > vw - 4) nx = Math.max(4, vw - r.width - 4)
        if (ny + r.height > vh - 4) ny = Math.max(4, vh - r.height - 4)
        ctxmenu.style.left = nx + 'px'
        ctxmenu.style.top = ny + 'px'
        // 右侧空间放不下子菜单时，子菜单改为向左展开
        const SUB_W = 200
        if (nx + r.width + SUB_W > vw - 4) ctxmenu.classList.add('flip')
    }
    function hideCtxMenu() { ctxmenu.classList.add('hidden') }

    // 二级菜单默认贴着父项顶部向下展开；下方放不下时整体上移，
    // 让子菜单底部与视口底部对齐，避免最后几项被窗口下边缘裁掉
    document.querySelectorAll('#ctxmenu .cm-parent').forEach((parent) => {
        const sub = parent.querySelector('.cm-sub')
        if (!sub) return
        parent.addEventListener('mouseenter', () => {
            sub.style.top = ''   // 先复位到 CSS 的默认位置，再按实际尺寸测量
            const pr = parent.getBoundingClientRect()
            const sr = sub.getBoundingClientRect()
            const vh = window.innerHeight
            if (sr.bottom <= vh - 4) return
            // 上移后顶部仍要留在视口内；子菜单比视口还高时以顶部可见为准
            const top = Math.max(4, vh - 4 - sr.height)
            sub.style.top = (top - pr.top) + 'px'
        })
    })

    // 浏览模式切换菜单（右键状态栏筛选图标弹出，复用右键菜单的模式项逻辑）
    const modemenu = document.getElementById('modemenu')
    function showModeMenu(x, y) {
        hideCtxMenu()
        modemenu.classList.remove('hidden')
        const r = modemenu.getBoundingClientRect()
        const vw = window.innerWidth
        const vh = window.innerHeight
        let nx = x
        let ny = y
        if (nx + r.width > vw - 4) nx = Math.max(4, vw - r.width - 4)
        if (ny + r.height > vh - 4) ny = Math.max(4, vh - r.height - 4)
        modemenu.style.left = nx + 'px'
        modemenu.style.top = ny + 'px'
    }
    function hideModeMenu() { modemenu.classList.add('hidden') }

    // ============ 模式切换 ============
    // 模式切换已移入右键菜单：在菜单项上打勾；状态栏最左侧的图标表示是否处于筛选模式
    function updateModeIndicator() {
        document.querySelectorAll('#ctxmenu .cm-item[data-mode], #modemenu .cm-item[data-mode]').forEach(it => {
            it.classList.toggle('mode-active', it.dataset.mode === State.mode)
        })
        const stMode = document.getElementById('st-mode')
        if (stMode) {
            const inChoose = State.mode === 'CHOOSE'
            stMode.classList.toggle('st-act-on', inChoose)
            stMode.setAttribute('aria-pressed', inChoose ? 'true' : 'false')
            stMode.title = inChoose
                ? '筛选模式：再点一次返回相框模式（右键可切换其它浏览模式）'
                : '筛选模式：并排对比两张图片（右键可切换其它浏览模式）'
        }
    }
    // 菜单切模式：内容编辑里还有没保存的填充结果时先确认，确认后才真正切模式
    function requestSetMode(m, anchor) {
        if (!ContentEdit.isActive()) { setMode(m, anchor); return }
        ContentEdit.requestExit({ silent: true }).then((ok) => { if (ok) setMode(m, anchor) })
    }
    function setMode(m, anchor) {
        // 内容编辑只针对单张图片，切模式前已经由 requestSetMode 退出；
        // 这里再兜底一次，避免直接从别处调用 setMode 时留下覆盖画布
        if (ContentEdit.isActive()) ContentEdit.exit(true)
        State.mode = m
        cartoonSyncScroll()
        State.chooseLarge = null
        resetChooseZoom()
        updateModeIndicator()
        switch (m) {
            case 'NOT_OVERFLOW':
                // 相框模式每次进入都从「适应窗口」开始，并清掉原图模式留下的平移
                State.curTimes = 1.0
                State.frameZoom = 1.0
                State.frameCenter = null
                panX = 0; panY = 0
                focusBorders.classList.remove('hidden')
                break
            case 'CARTOON':
                State.curTimes = CARTOON_DEFAULT_ZOOM   // 进入漫画模式恢复默认显示宽度
                break
            case 'NORMAL':
                // 原图模式固定按 1 倍展示；画面中心锚在 anchor 指向的内容点
                //（右键菜单进入时为右键点击处，快捷键/状态栏进入时为图片正中），并清掉残留平移
                State.curTimes = 1.0
                State.normalCenter = anchor || null
                panX = 0; panY = 0
                break
            case 'CHOOSE':
                State.curTimes = 1.0; focusBorders.classList.add('hidden')
                API.CallSys({ type: 'maximize-window' }) // 筛选模式自动最大化窗口
                break
        }
        render()
    }

    // ============ GIF 播放/暂停 ============
    // 浏览器不提供暂停 <img> 里 GIF 动画的能力，且实测 Chromium 用 canvas.drawImage(img)
    // 抓动图时永远只得到第一帧（与播放进度无关），所以「暂停时停在当前帧」无法靠快照实现。
    // 这里改为：相框/原图模式下 GIF 由 <canvas id="gif-canvas"> 自绘播放
    //（ImageDecoder 逐帧解码，按各帧时长排下一帧），暂停＝停掉定时器，画面自然停在当前帧。
    // 解码失败则回退到 <img> 原生动画（仅失去暂停能力，显示不受影响）。
    const gif = {
        dec: null,        // ImageDecoder 实例
        frameCount: 0,
        next: 0,          // 下一帧序号
        timer: 0,
        playing: false,
        paused: false,    // 用户暂停（切模式不丢失）
        path: '',         // 已装载的 GIF 路径
        token: 0,         // 换图令牌：让在途的解码/定时任务作废
        visible: false,   // canvas 是否正替代 #img-single 显示
        err: '',          // 自绘播放失败的原始原因（供提示与应用日志）
    }

    function isGifFile(f) { return !!f && getExt(f) === 'gif' }

    // 按文件头识别真实图片类型：扩展名不可信（实测有 .gif 实为 WebP 的文件，
    // <img> 能按内容正常显示与播放，而 ImageDecoder 若按扩展名传 image/gif 会直接报
    // “Failed to retrieve track metadata”而无法解码）
    function sniffImageType(bytes) {
        if (!bytes || bytes.length < 12) return ''
        if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
        if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
            bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
        if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) return 'image/png'
        if (bytes[0] === 0xFF && bytes[1] === 0xD8) return 'image/jpeg'
        return ''
    }

    // 画布与 #img-single 保持完全一致的几何：直接复制其内联样式，
    // 这样缩放/旋转(drawSingle)与平移(applyPan)照旧只改 #img-single 即可
    function gifSyncGeom() {
        if (!gif.visible) return
        gifCanvas.style.cssText = imgSingle.style.cssText
        gifCanvas.style.display = 'block'
        gifCanvas.style.visibility = 'visible'
        imgSingle.style.visibility = 'hidden'
    }
    function gifShowCanvas() { gif.visible = true; gifSyncGeom() }
    function gifHideCanvas() {
        gif.visible = false
        gifCanvas.style.display = 'none'
        imgSingle.style.visibility = ''
    }
    function gifStopTimer() {
        if (gif.timer) { clearTimeout(gif.timer); gif.timer = 0 }
        gif.playing = false
    }
    // 停止自绘显示（离开单图模式/无图时），保留解码器以便切回来立即继续
    function gifDetach() { gifStopTimer(); gifHideCanvas() }

    // 释放播放器（换图、切到非 GIF、出错时）
    function gifClose() {
        gif.token++
        gifStopTimer()
        gif.paused = false
        gif.path = ''
        gif.frameCount = 0
        gif.next = 0
        gif.err = ''
        if (gif.dec) { try { gif.dec.close() } catch (e) {} gif.dec = null }
        gifHideCanvas()
    }

    // 画第 i 帧，返回该帧时长(µs)；解码失败返回 0
    async function gifDrawFrame(token, i) {
        try {
            const r = await gif.dec.decode({ frameIndex: i })
            const frame = r.image
            if (token !== gif.token) { frame.close(); return 0 }
            // 动图帧由解码器合成输出（含背景），逐帧重绘前清屏即可
            gifCtx.clearRect(0, 0, gifCanvas.width, gifCanvas.height)
            gifCtx.drawImage(frame, 0, 0)
            const us = frame.duration || 100000
            frame.close()
            return us
        } catch (e) { return 0 }
    }

    // 逐帧推进：解码是异步的，用 token 保证换图后在途任务不会画到新画布上
    async function gifStep(token) {
        if (!gif.playing || token !== gif.token || !gif.dec) return
        const i = gif.next
        const us = await gifDrawFrame(token, i)
        if (!gif.playing || token !== gif.token) return
        if (!us) { gifStopTimer(); return }
        gif.next = (i + 1) % gif.frameCount
        // 帧时长(µs→ms)；过小的延时按浏览器惯例补到 100ms，否则这类 GIF 会明显偏快
        const ms = us / 1000
        gif.timer = setTimeout(() => gifStep(token), ms < 20 ? 100 : Math.round(ms))
    }

    function gifPlay() {
        // 单帧 GIF 无需逐帧推进，画布停在第 0 帧即可
        if (gif.playing || !gif.dec || gif.frameCount < 2) return
        gif.playing = true
        gifStep(gif.token)
    }

    // 装载 GIF 并自绘播放：先让 <img> 照常显示，解码就绪后再切到 canvas（避免白屏）
    async function gifLoad(f) {
        const token = ++gif.token
        gifStopTimer()
        if (gif.dec) { try { gif.dec.close() } catch (e) {} gif.dec = null }
        // 换到另一张 GIF 时先切回 <img>（此时 #img-single 已是新图），解码就绪后再接管
        gifHideCanvas()
        gif.path = f
        gif.paused = false
        gif.next = 0
        gif.frameCount = 0
        gif.err = ''
        const bytes = await API.Invoke({ type: 'read-file-bytes', path: displayPath(f) })
        if (token !== gif.token || !bytes || !bytes.length || typeof ImageDecoder === 'undefined') return
        try {
            const dec = new ImageDecoder({ data: bytes, type: sniffImageType(bytes) || 'image/gif' })
            if (dec.tracks) await dec.tracks.ready
            else await dec.completed
            if (token !== gif.token) { try { dec.close() } catch (e) {} return }
            const track = dec.tracks ? dec.tracks.selectedTrack : null
            // 单帧图（含静态 WebP）有的实现不报帧数，按 1 帧处理
            const n = (track && track.frameCount) ? track.frameCount : 1
            gif.dec = dec
            gif.frameCount = n
            gifCanvas.width = imgSingle.naturalWidth || 1
            gifCanvas.height = imgSingle.naturalHeight || 1
            const us = await gifDrawFrame(token, 0)
            if (token !== gif.token) return
            if (!us) throw new Error('首帧解码失败')
            gif.next = 1 % n
            gifShowCanvas()
            if (!gif.paused) gifPlay()
        } catch (e) {
            // 解码失败：保留 <img> 原生动画（仅失去暂停能力），原因记入应用日志便于排查
            gif.err = String((e && e.message) || e)
            pushAppLog('GIF 自绘播放失败（' + fileBase(f) + '）：' + gif.err)
            if (gif.dec) { try { gif.dec.close() } catch (e2) {} gif.dec = null }
            gifHideCanvas()
        }
    }

    // 渲染入口按当前文件/模式同步 GIF 的显示方式
    function syncGif() {
        const f = currentFile()
        const single = State.mode === 'NOT_OVERFLOW' || State.mode === 'NORMAL'
        if (!f || !isGifFile(f)) { if (gif.path || gif.dec) gifClose(); return }
        if (!single) { gifDetach(); return }
        if (gif.path !== f) { gifLoad(f); return }
        if (!gif.paused) gifPlay()
    }

    function toggleGif() {
        const f = currentFile()
        if (!isGifFile(f)) { info('当前图片不是GIF'); return }
        if (State.mode !== 'NOT_OVERFLOW' && State.mode !== 'NORMAL') { info('该模式下不支持控制GIF播放'); return }
        if (!gif.dec) { info(gif.err ? '该GIF无法暂停播放' : 'GIF 尚未就绪'); return }
        if (gif.paused) {
            gif.paused = false
            gifPlay()
            info('已继续GIF播放')
        } else {
            gif.paused = true
            gifStopTimer()   // 画布保持在当前帧，不再推进
            info('已暂停GIF播放')
        }
    }

    // ============ 帮助 ============
    function showHelp() {
        const el = document.getElementById('dlg-help')
        if (el) el.classList.remove('hidden')
    }

    // ============ 关于 ============
    function showAbout() {
        API.Invoke({ type: 'app-info' }).then((info) => {
            if (!info || !info.versions) { D('dlg-about').classList.remove('hidden'); return }
            const nameEl = document.getElementById('about-name')
            const verEl = document.getElementById('about-version')
            if (nameEl) nameEl.textContent = (info.name === 'Electron' ? 'PicSee' : info.name)
            if (verEl) verEl.textContent =
                `版本 ${info.appVersion}  ·  Electron ${info.versions.electron}  ·  Chromium ${info.versions.chrome}  ·  Node ${info.versions.node}`
            D('dlg-about').classList.remove('hidden')
        }).catch(() => D('dlg-about').classList.remove('hidden'))
    }

    // ============ 许可证 ============
    function showLicense() {
        API.Invoke({ type: 'license-text' }).then((text) => {
            const el = document.getElementById('license-text')
            if (el) el.textContent = text || '（未找到 LICENSE 文件）'
            D('dlg-license').classList.remove('hidden')
        }).catch(() => D('dlg-license').classList.remove('hidden'))
    }

    // ============ 键盘 / 鼠标 / 滚轮 ============
    // 命令快捷键：对齐原 MFC 工程 IDR_MAINFRAME ACCELERATORS 的加速键表
    //   Ctrl+O 打开图片   Ctrl+C 复制到 _copied   Ctrl+X 移动到 _moved   Ctrl+P 标记当前图片
    //   Ctrl+A 格式转换   Ctrl+S 旋转后保存       Ctrl+F 全屏               Ctrl+D 删除到回收站
    //   Ctrl+Shift+A 截屏  Ctrl+← 左旋            Ctrl+→ 右旋              空格 GIF 播放/暂停 / 按住查看编辑前原图
    //   Ctrl+Alt+A 截屏（额外加的，兼容 QQ / 微信截图的习惯键位）
    //   Alt+B 相框  Alt+N 原图  Alt+M 漫画  Alt+X 筛选
    // 注意：原工程菜单文字把 Ctrl+P 写成“打印”，实际加速键绑的是标记位置；截屏键位由原表的 Ctrl+Shift+D 改为 Ctrl+Shift+A。
    // 这里用 e.code 判定（不受大小写与输入法影响），命中即 preventDefault，避免触发
    // 浏览器默认行为（Ctrl+S 保存网页、Ctrl+O 打开文件、Ctrl+P 打印、空格滚动等）。
    function shortcutAction(e) {
        // 正在输入或对话框打开时不响应，避免与输入框自身的 Ctrl+A/C/X、Ctrl+S 冲突
        const ae = document.activeElement
        if (ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.isContentEditable)) return null
        if (document.querySelector('.modal:not(.hidden)')) return null

        if (e.altKey && !e.ctrlKey) {
            const modes = { KeyB: 'NOT_OVERFLOW', KeyN: 'NORMAL', KeyM: 'CARTOON', KeyX: 'CHOOSE' }
            const m = modes[e.code]
            return m ? () => requestSetMode(m) : null
        }
        // Ctrl+Alt+A 截屏（与 Ctrl+Shift+A 等效，兼容习惯用 QQ 截图键位的用户）
        // 必须放在下面的 Ctrl+A「格式转换」之前，否则会先被它截走
        if (e.ctrlKey && e.altKey && !e.shiftKey && e.code === 'KeyA') return () => runCmd('screenshot')
        if (!e.ctrlKey && !e.altKey && e.code === 'Space') return () => runCmd('gifswitch')
        if (!e.ctrlKey) return null
        if (e.code === 'ArrowLeft') return turnLeft
        if (e.code === 'ArrowRight') return turnRight
        // Ctrl+Shift+A 截屏需先于 Ctrl+A 格式转换判定（原键位是 Ctrl+Shift+D，改用 A 与 Ctrl+Alt+A 统一）
        if (e.shiftKey) return e.code === 'KeyA' ? () => runCmd('screenshot') : null
        const cmds = {
            KeyO: 'open', KeyC: 'copyfile', KeyX: 'movefile', KeyP: 'mark',
            KeyA: 'changetype', KeyS: 'saverot', KeyF: 'fullscreen', KeyD: 'del',
        }
        const cmd = cmds[e.code]
        return cmd ? () => runCmd(cmd) : null
    }

    // 内容编辑期间要屏蔽的浏览 / 文件类按键：Ctrl / Alt 组合（旋转、旋转保存、打开 / 复制 /
    // 移动 / 标记 / 格式转换 / 截屏 / 浏览模式）、删除、空格、方向键（翻页 / 平移）
    // 文本类输入框里的 Ctrl+Z / Ctrl+Y 交给浏览器撤销文字；
    // 数字参数框不在此列（内容编辑各模块会把它转成撤销动作）。
    function IsTextInputEl(ae) {
        if (!ae) return false
        if (ae.isContentEditable || ae.tagName === 'TEXTAREA') return true
        if (ae.tagName !== 'INPUT') return false
        const t = (ae.type || 'text').toLowerCase()
        return t === 'text' || t === 'search' || t === 'url' ||
            t === 'email' || t === 'password' || t === 'tel'
    }

    function IsEditLockedKey(e) {
        if (e.ctrlKey || e.metaKey) {
            if ((e.code === 'KeyZ' || e.code === 'KeyY') && IsTextInputEl(document.activeElement)) return false
            return true
        }
        if (e.altKey) return true
        if (e.key === 'Delete' || e.key === 'Backspace') return true
        if (e.key === ' ' || e.code === 'Space') return true
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') return true
        if (e.key === 'PageUp' || e.key === 'PageDown' || e.key === 'Home' || e.key === 'End') return true
        return false
    }

    document.addEventListener('keydown', (e) => {
        if (selMask.classList.contains('hidden') === false) {
            // 取屏尚未完成：屏蔽所有按键（包括 Esc），避免在画面就绪前退出后又被重新显示
            if (screenshotBusy) { e.preventDefault(); return }
            // 截屏选择中屏蔽程序快捷键，避免误触删除/翻页等
            if (e.key === 'Escape') { exitScreenshot(); return }
            if (e.key === 'Enter') { cutScreen(); return }
            e.preventDefault()
            return
        }
        // 模态对话框打开时屏蔽视图快捷键：输入框里的方向键、文字键、Delete 等
        // 都只作用于弹窗自身，不再翻页 / 平移 / 删除背后的图片
        if (document.querySelector('.modal:not(.hidden)')) return
        // 菜单打开时忽略
        if (!ctxmenu.classList.contains('hidden') || !modemenu.classList.contains('hidden')) {
            if (e.key === 'Escape') { hideCtxMenu(); hideModeMenu() }
            return
        }
        // 内容编辑：Enter 统一保存，Esc 退出（填充有未保存结果时先确认）。
        // 各子操作条里的按键已转给 ContentEdit.editKey；这里兜底其余情况。
        if (ContentEdit.isActive()) {
            // Ctrl+S 与 Enter 等效：浏览模式下的「旋转后保存」在编辑期间已被屏蔽，
            // 这里让习惯按 Ctrl+S 的用户也能直接保存当前编辑结果
            if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyS') {
                e.preventDefault()
                ContentEdit.save()
                return
            }
            if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
                // 填充子模式 Enter 是「应用 / 粘贴」，交给填充模块自己处理
                if (ContentEdit.currentSub() === 'inpaint') { e.preventDefault(); Inpaint.enterKey(); return }
                e.preventDefault()
                ContentEdit.save()
                return
            }
            if (e.key === 'Escape') {
                e.preventDefault()
                ContentEdit.requestExit()
                return
            }
            // 内容编辑期间只保留编辑键：子模式自己的按键已在捕获阶段 / 操作条里处理，
            // 这里把旋转、旋转保存、打开 / 复制 / 移动 / 标记、删除、方向键等一并挡掉，
            // 保证整段编辑始终使用进入时的朝向，也不会误操作跳到别的图片。
            if (IsEditLockedKey(e)) {
                e.preventDefault()
                return
            }
        }
        // 相框 / 原图模式：按住空格查看 edited.src 里的编辑前原图（松开立即返回）。
        // GIF 动图保留空格播放 / 暂停，继续交给下面的命令快捷键处理；
        // 文字输入框 / 下拉框里保留普通输入；弹框与菜单打开时上面已经返回。
        if (!ContentEdit.isActive() &&
            (State.mode === 'NOT_OVERFLOW' || State.mode === 'NORMAL') &&
            isBrowseCompareKey(e)) {
            const ae = document.activeElement
            if (ae && (ae.tagName === 'SELECT' || IsTextInputEl(ae))) return
            const f = currentFile()
            if (!f) return
            if (!isGifFile(f)) {
                e.preventDefault()
                if (!e.repeat) toggleBrowseCompare(true)
                return
            }
        }
        // 命令快捷键优先于方向键分支，否则 Ctrl+←/→ 会被当成翻页/拖动
        const act = shortcutAction(e)
        if (act) { e.preventDefault(); act(); return }
        switch (State.mode) {
            case 'NOT_OVERFLOW':
                if (e.key === 'ArrowLeft') { toPre(); e.preventDefault() }
                else if (e.key === 'ArrowRight') { toNext(); e.preventDefault() }
                else if (e.key === 'Escape') API.CallSys({ type: 'fullscreen', on: false })
                break
            case 'CHOOSE':
                if (e.key === 'ArrowLeft') { toPre(); e.preventDefault() }
                else if (e.key === 'ArrowRight') { toNext(); e.preventDefault() }
                // 筛选模式下 Esc 直接退出筛选，回到相框模式（全屏时再按一次 Esc 退出全屏）
                else if (e.key === 'Escape') { e.preventDefault(); setMode('NOT_OVERFLOW') }
                break
            case 'CARTOON':
                if (e.key === 'ArrowLeft') { cartoonPre(); e.preventDefault() }
                else if (e.key === 'ArrowRight') { cartoonNext(); e.preventDefault() }
                else if (e.key === 'ArrowUp') { cartoonScrollBy(20); e.preventDefault() }
                else if (e.key === 'ArrowDown') { cartoonScrollBy(-20); e.preventDefault() }
                else if (e.key === 'Escape') API.CallSys({ type: 'fullscreen', on: false })
                break
            case 'NORMAL':
                if (e.key === 'ArrowLeft') { panImg(20, 0); e.preventDefault() }
                else if (e.key === 'ArrowRight') { panImg(-20, 0); e.preventDefault() }
                else if (e.key === 'ArrowUp') { panImg(0, 20); e.preventDefault() }
                else if (e.key === 'ArrowDown') { panImg(0, -20); e.preventDefault() }
                else if (e.key === 'Escape') API.CallSys({ type: 'fullscreen', on: false })
                break
        }
        // 快捷键（全局）
        if (e.key === 'Delete') { delCurFile(); e.preventDefault() }
    })
    // 空格按住查看：松开空格立即恢复当前画面；窗口失焦（Alt+Tab、点别的程序）
    // 时也恢复，避免比对层一直盖着。内容编辑有自己的按住比对，这里不插手。
    document.addEventListener('keyup', (e) => {
        if (!isCompareKeyCode(e) || ContentEdit.isActive()) return
        if (cmpBrowsing || cmpWant) toggleBrowseCompare(false)
    })
    window.addEventListener('blur', () => {
        if (ContentEdit.isActive()) return
        if (cmpBrowsing || cmpWant) toggleBrowseCompare(false)
    })
    // 弹窗打开时 Ctrl+A 只选中当前弹窗的正文：默认行为会连背后的界面一起选中，
    // 复制出来夹带工具栏文字。输入框 / 下拉框里的 Ctrl+A 仍交给它们自己处理。
    document.addEventListener('keydown', (e) => {
        if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.code !== 'KeyA') return
        const ae = document.activeElement
        if (ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.isContentEditable)) return
        const modals = document.querySelectorAll('.modal:not(.hidden)')
        const body = modals.length && modals[modals.length - 1].querySelector('.modal-body')
        if (!body) return
        const range = document.createRange()
        range.selectNodeContents(body)
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        e.preventDefault()
    })
    // 点击输入框以外的地方时主动释放焦点：操作条 / 画布上的按钮大多在 mousedown
    // 里 preventDefault（避免按钮抢焦点），浏览器因此不会让数字框失焦，之后按
    // W / S / R 等工具键会被当成「正在输入」而全部失效。
    document.addEventListener('pointerdown', (e) => {
        const ae = document.activeElement
        if (!ae) return
        if (!(ae.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName))) return
        if (e.target === ae) return
        // 点同一组 label（比如数字框旁边的文字）仍算在输入框上，交给浏览器聚焦
        const label = e.target && e.target.closest ? e.target.closest('label') : null
        if (label && label.contains(ae)) return
        ae.blur()
    }, true)
    // 内容编辑操作条里的数字框按 Enter 只确认数值并释放焦点，
    // 不再直接触发「保存整张图」；再按一次 Enter 才是保存。
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return
        const ae = document.activeElement
        if (!ae || ae.tagName !== 'INPUT' || (ae.type || '').toLowerCase() !== 'number') return
        if (!ae.closest || !ae.closest('#draw-bar, #wm-bar, #inpaint-bar, #liquify-bar, #retouch-bar, #grade-bar, #geometry-bar')) return
        e.preventDefault()
        e.stopPropagation()
        ae.blur()
    }, true)
    // 内容编辑操作条里的下拉框选完就释放焦点，避免之后按工具键还被当成在输入
    document.addEventListener('change', (e) => {
        const t = e.target
        if (!t || t.tagName !== 'SELECT' || !ContentEdit.isActive()) return
        if (!t.closest || !t.closest('#draw-bar, #wm-bar, #inpaint-bar, #liquify-bar, #retouch-bar, #grade-bar, #geometry-bar')) return
        t.blur()
    })

    function panImg(dx, dy) {
        panX += dx; panY += dy
        applyPan()
    }
    function applyPan() {
        const img = imgSingle
        const w = img.offsetWidth, h = img.offsetHeight
        // 与 drawSingle 共用 singleCenter：锚点 + 平移，避免拖拽时跳回图片正中
        const c = singleCenter(w, h)
        img.style.left = (c.x - w / 2) + 'px'
        img.style.top = (c.y - h / 2) + 'px'
        // 相框模式放大后拖动时，焦点边框也要跟着图片走（原图模式下边框是隐藏的）
        if (State.mode === 'NOT_OVERFLOW') {
            showFocusBorder(c.x, c.y, w, h, fmtAngle(State.curAngle))
        }
        gifSyncGeom()
        // 单图平移同样要带动水印画布，否则水印会留在原位
        Watermark.sync()
        // 填充遮罩 / 结果预览同样跟随平移
        Inpaint.sync()
        // 内容编辑底图同样跟随平移
        ContentEdit.sync()
        // 比对层也跟随平移
        layoutBrowseCompare()
    }

    // 鼠标滚轮
    // 翻页限速：一次滚轮拨动（含触摸板连续事件）只翻一张，避免滚动过量时连续翻页
    const WHEEL_NAV_INTERVAL = 120
    let lastWheelNav = 0
    document.addEventListener('wheel', (e) => {
        // 弹框打开时忽略滚轮，避免滚动弹框内容时背景图片翻页/缩放
        if (document.querySelector('.modal:not(.hidden)')) return
        // 内容识别填充期间滚轮整体失效：默认滚轮是翻页，一滚就会换图并丢弃遮罩与填充结果；
        // 这里不做缩放也不翻页，涂抹时不会误操作，需要缩放请用工具栏按钮
        if (Inpaint.isActive()) return
        // 液化接管滚轮用于缩放（覆盖层自己处理并 stopPropagation，这里兜底）
        if (Liquify.isActive()) return
        // 构图覆盖层自己处理滚轮（缩放画面），不能再冒泡成翻页
        if (Geometry.isActive()) return
        if (e.ctrlKey) {
            // 以指针为中心缩放（相框 / 原图 / 漫画模式都支持）
            if (e.deltaY < 0) enlarge(e.clientX, e.clientY)
            else if (e.deltaY > 0) narrow(e.clientX, e.clientY)
        } else if (State.mode === 'CARTOON') {
            // 只累积目标偏移，由动画帧缓动逼近并统一做越界翻页判定
            const delta = Math.abs(e.deltaY) * 100 / 60
            if (e.deltaY) cartoonScrollBy(e.deltaY < 0 ? delta : -delta)
            return
        } else {
            const now = Date.now()
            if (now - lastWheelNav < WHEEL_NAV_INTERVAL) return
            lastWheelNav = now
            if (e.deltaY < 0) toPre()
            else toNext()
        }
    }, { passive: true })

    // 拖拽平移（原图模式；相框模式放大后也可拖动查看局部）
    function canPanSingle() {
        return !!State.hasImage && (State.mode === 'NORMAL' || (State.mode === 'NOT_OVERFLOW' && State.frameZoom > 1))
    }
    // 抓手光标：仅在单图可拖动平移时启用，拖动过程中换成抓紧的手
    function syncPanCursor() {
        const ready = canPanSingle()
        VIEWPORT.classList.toggle('pan-ready', ready)
        if (!ready) VIEWPORT.classList.remove('pan-active')
    }
    // 标注期间不参与平移：按下即开始画标注，避免拖动画出线条的同时图片跟着跑
    let dragStart = null
    VIEWPORT.addEventListener('mousedown', (e) => {
        if (!selMask.classList.contains('hidden')) return   // 截屏选择中不做图片平移
        if (Draw.isActive() || Watermark.isActive() || Inpaint.isActive() || Liquify.isActive() || Retouch.isActive() || Grade.isActive() || Geometry.isActive()) return
        // 操作条上的拖动（如不透明度滑块）不能带动图片平移
        if (e.target.closest && e.target.closest('#wm-bar, #draw-bar, #inpaint-bar, #liquify-bar, #retouch-bar, #grade-bar, #geometry-bar')) return
        if (e.button === 0 && canPanSingle() && ctxmenu.classList.contains('hidden')) {
            dragStart = { x: e.clientX, y: e.clientY }
            VIEWPORT.classList.add('pan-active')
        }
    })
    document.addEventListener('mousemove', (e) => {
        if (State.mode === 'CARTOON' && e.buttons === 1 && !Draw.isActive() && !Watermark.isActive() && !Inpaint.isActive()) {
            applyPanDrag(e)
            return
        }
        if (canPanSingle() && dragStart && e.buttons === 1 && !Draw.isActive() && !Watermark.isActive() && !Inpaint.isActive() && !Liquify.isActive() && !Retouch.isActive() && !Grade.isActive() && !Geometry.isActive()) {
            const dx = e.clientX - dragStart.x, dy = e.clientY - dragStart.y
            dragStart = { x: e.clientX, y: e.clientY }
            panX += dx; panY += dy
            applyPan()
        }
    })
    document.addEventListener('mouseup', () => { dragStart = null; cartoonDragY = null; VIEWPORT.classList.remove('pan-active') })

    // 漫画模式上下拖动滚动（对应原 OnMouseMove 的 CARTOON 分支，位移放大 2 倍）
    let cartoonDragY = null
    function applyPanDrag(e) {
        if (cartoonDragY === null) { cartoonDragY = e.clientY; return }
        const move = e.clientY - cartoonDragY
        if (move === 0) return
        cartoonDragY = e.clientY
        cartoonSyncScroll()        // 拖拽即时响应，清除未完成的平滑动画
        const delta = 2 * move
        State.overHeight += delta
        if (delta < 0) {           // 向上拖动：内容上移，越过当前图底部则翻到下一张
            if (curPicHeight > 0 && State.overHeight + curPicHeight < 0) { cartoonFlipNext(); return }
        } else if (State.overHeight >= 0) {   // 向下拖动：越过当前图顶部则翻到上一张
            cartoonFlipPre(); return
        }
        applyCartoonScroll()
    }

    // 筛选模式交互：单击逐次再放大一倍并居中、放大后拖动平移、双击放大单张、Ctrl+点击删除
    let chooseClickTimer = 0
    let chooseDrag = null
    chooseStage.addEventListener('mousedown', (e) => {
        if (State.mode !== 'CHOOSE') return
        const box = e.target.closest('.choose-div')
        if (!box) return
        // 从按下起就跟踪位移，任何倍率下拖动都记为拖动，避免松手时被误判成单击
        chooseDrag = { x: e.clientX, y: e.clientY, px: State.choosePan.x, py: State.choosePan.y, moved: false }
        State.chooseClick = { sel: parseInt(box.dataset.sel, 10), ctrl: e.ctrlKey }
    })
    // 拖动可能移出舞台（状态栏/工具栏），故移动与松手都挂在 document 上
    document.addEventListener('mousemove', (e) => {
        if (State.mode !== 'CHOOSE' || !chooseDrag) return
        const dx = e.clientX - chooseDrag.x, dy = e.clientY - chooseDrag.y
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) chooseDrag.moved = true
        State.choosePan = { x: chooseDrag.px + dx, y: chooseDrag.py + dy }
        layoutChooseImgs()
    })
    document.addEventListener('mouseup', (e) => {
        if (State.mode !== 'CHOOSE' || (!chooseDrag && !State.chooseClick)) return
        const dragged = !!(chooseDrag && chooseDrag.moved)
        chooseDrag = null
        const click = State.chooseClick
        State.chooseClick = null
        const box = e.target.closest ? e.target.closest('.choose-div') : null
        if (!box || !click) return
        if (click.ctrl) { delChoose(click.sel); return }
        if (dragged) return                       // 拖动平移过，不再当作单击
        if (parseInt(box.dataset.sel, 10) !== click.sel) return   // 按下与松开不在同一张图上
        if (State.chooseLarge !== null) return    // 单张放大态由双击还原
        clearTimeout(chooseClickTimer)
        // 延迟执行，给双击预留判定时间（双击时由 dblclick 取消）
        chooseClickTimer = setTimeout(() => zoomChoose(box, e.clientX, e.clientY), 240)
    })
    chooseStage.addEventListener('dblclick', (e) => {
        if (State.mode !== 'CHOOSE') return
        const box = e.target.closest('.choose-div')
        if (!box) return
        clearTimeout(chooseClickTimer)
        enlargeChoose(parseInt(box.dataset.sel, 10))
    })
    // 「还原大小」按钮：回到贴合原大小的并排对比
    chooseRestore.addEventListener('click', (e) => {
        e.stopPropagation()
        resetChooseZoom()
        layoutChooseImgs()
        info('已还原为原大小并排对比')
    })

    function delChoose(sel) {
        const idx = (State.curIndex + sel) % State.files.length
        const f = State.files[idx]
        API.Invoke({ type: 'delete-file', path: f }).then(r => {
            if (!r || !r.ok) { info((r && r.err) || '删除失败'); return }
            const msg = deleteResultText(r) + fileBase(f)
            State.files.splice(idx, 1)
            State.chooseLarge = null
            resetChooseZoom()
            if (State.files.length === 0) {
                State.curIndex = -1
                State.hasImage = false
                showIndexPic()
                render()
                info(msg)   // 放在 render 之后：状态栏刷新会清空 st-info
                return
            }
            if (State.curIndex > State.files.length - 1) State.curIndex = State.files.length - 1
            render()
            info(msg)       // drawChoose 会写模式提示，故放在 render 之后
        })
    }
    // 双击放大展示所选图片，再次双击还原并排对比（对应原 ChooseLargeModel）
    function enlargeChoose(sel) {
        State.chooseLarge = (State.chooseLarge === sel) ? null : sel
        if (State.chooseLarge === null) resetChooseZoom()
        render()
    }

    // 切换全屏
    function toggleFullscreen() { API.CallSys({ type: 'fullscreen', on: !isFullscreenNow }) }
    let isFullscreenNow = false
    API.CallSys({ type: 'fullscreen-check' })

    // ============ 事件绑定 ============
    document.querySelectorAll('.tb-btn, .st-act[data-act]').forEach(b => {
        b.addEventListener('click', () => runAction(b.dataset.act))
        b.addEventListener('mousedown', (e) => e.preventDefault())
    })
    // 标注 / 水印 / 内容填充 / 图标取景都有自己的顶部操作条：进入后底部工具栏不再自动弹出，
    // 否则鼠标移到画面下方涂抹时会挡住画笔区域，还容易误点前进 / 删除等按钮。
    function isModeWithOwnBar() {
        if (ContentEdit.isActive()) return true
        if (Draw.isActive() || Watermark.isActive() || Inpaint.isActive()) return true
        const iconLayer = document.getElementById('icon-mask-layer')
        return !!(iconLayer && !iconLayer.classList.contains('hidden'))
    }
    function runAction(act) {
        switch (act) {
            case 'pre': toPre(); break
            case 'next': toNext(); break
            case 'larger': enlarge(); break
            case 'narrow': narrow(); break
            case 'turnleft': turnLeft(); break
            case 'turnright': turnRight(); break
            case 'init': initPara(); break
            case 'del': delCurFile(); break
            // 底部工具栏的快捷入口，与右键菜单走同一套逻辑（含模式限制与互斥退出）
            case 'watermark':
            case 'inpaint': runCmd(act); break
        }
        // 从工具栏 / 状态栏按钮进入模式后立刻收起工具栏，避免它停在画面底部
        if (act === 'watermark' || act === 'inpaint') {
            if (isModeWithOwnBar()) toolbar.classList.remove('show')
        }
    }
    // 菜单项：父项（cm-parent）仅悬停展开子菜单；子项按 data-mode 切模式、按 data-cmd 执行命令
    document.querySelectorAll('#ctxmenu .cm-item').forEach(it => {
        if (it.classList.contains('cm-parent')) return
        it.addEventListener('click', (e) => {
            e.stopPropagation()
            // 切「原图模式」时把右键点击处换算成图片内容点作为画面中心（点击在图片外则回落到图片正中）
            if (it.dataset.mode) requestSetMode(it.dataset.mode, it.dataset.mode === 'NORMAL' ? imgNormFromClient(ctxClick.x, ctxClick.y) : undefined)
            else if (it.dataset.cmd) runCmd(it.dataset.cmd)
            hideCtxMenu()
        })
    })
    // 状态栏最左侧图标：相框 / 筛选快速切换；完整模式列表仍可从右键菜单或右键该图标打开
    document.getElementById('st-mode').addEventListener('click', (e) => {
        e.stopPropagation()
        requestSetMode(State.mode === 'CHOOSE' ? 'NOT_OVERFLOW' : 'CHOOSE')
    })
    // 右键该图标：弹出浏览模式菜单（相框 / 原图 / 漫画 / 筛选）
    document.getElementById('st-mode').addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
        if (!modemenu.classList.contains('hidden')) { hideModeMenu(); return }
        showModeMenu(e.clientX, e.clientY)
    })
    document.querySelectorAll('#modemenu .cm-item').forEach(it => {
        it.addEventListener('click', (e) => {
            e.stopPropagation()
            if (it.dataset.mode) requestSetMode(it.dataset.mode)
            hideModeMenu()
        })
    })
    function runCmd(cmd) {
        // 填充结果只是画面上的预览，还没写入文件；此时执行其它图片处理命令会处理原始图片，
        // 用户容易误以为结果已经包含在内，因此先提示保存或退出
        if (ContentEdit.isActive() && ['changetype', 'compression', 'compressall', 'compresswx', 'compresswxall', 'saverot', 'makeicon'].includes(cmd)) {
            info('请先保存或退出内容编辑')
            return
        }
        switch (cmd) {
            case 'del': delCurFile(); break
            case 'open': openImageDialog(); break
            case 'opendir': openCurDir(); break
            case 'opendatadir': openAppDataDir(); break
            case 'openshotdir': openShotDir(); break
            case 'copyfile': copyCurFile(); break
            case 'movefile': moveCurFile(); break
            case 'mark': markCur(); break
            case 'savedel': goMark(); break
            case 'drawline':
            case 'watermark':
            case 'inpaint':
            case 'liquify':
            case 'retouch':
            case 'grade':
            case 'geometry': {
                // 右键菜单入口都进入「内容编辑」，只切换对应子模式；菜单文字保持不变
                if (State.mode === 'CARTOON' || State.mode === 'CHOOSE') { info('内容编辑仅支持相框模式 / 原图模式'); break }
                if (!currentFile()) { info('请先打开一张图片'); break }
                ContentEdit.start(cmd === 'drawline' ? 'draw' : cmd)
                break
            }
            case 'changetype': showChangeTypeDlg(); break
            case 'compression': showCompressionDlg(true); break
            case 'compressall': showCompressionDlg(false); break
            case 'compresswx': compressionWx(true); break
            case 'compresswxall': compressionWx(false); break
            case 'saverot': saveRotal(); break
            case 'makeicon': showIconDlg(); break
            case 'screenshot': doScreenshot(); break
            case 'gifswitch': toggleGif(); break
            case 'fullscreen': API.CallSys({ type: 'fullscreen', on: true }); break
            case 'help': showHelp(); break
            case 'about': showAbout(); break
            case 'license': showLicense(); break
            case 'applog': showAppLog(); break
            case 'devtool': API.CallSys({ type: 'devtools', on: true }); break
        }
    }

    // 右键菜单
    let ctxClick = { x: 0, y: 0 }   // 右键按下位置，供「原图模式」把该处内容点作为画面中心
    VIEWPORT.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        ctxClick = { x: e.clientX, y: e.clientY }
        showCtxMenu(e.clientX, e.clientY)
    })
    document.addEventListener('click', (e) => {
        if (!ctxmenu.contains(e.target)) hideCtxMenu()
        if (!modemenu.contains(e.target)) hideModeMenu()
    })

    // 对话框
    const D = (id) => document.getElementById(id)
    function showCompressionDlg(isSingle) {
        // 打开时同步高亮当前质量对应的档位
        syncQualTip()
        D('dlg-compression').classList.remove('hidden')
        D('dlg-compression').dataset.single = isSingle ? '1' : '0'
    }
    // 点击质量档位说明项，把对应质量填入输入框并高亮（事件委托，只绑定一次）
    D('dlg-compression').addEventListener('click', (e) => {
        const opt = e.target.closest('.comp-qual-opt')
        if (!opt) return
        D('comp-quality').value = opt.dataset.q
        syncQualTip()
    })
    D('comp-quality').addEventListener('input', syncQualTip)
    function syncQualTip() {
        const v = D('comp-quality').value
        D('dlg-compression').querySelectorAll('.comp-qual-opt').forEach(el => {
            el.classList.toggle('on', el.dataset.q === v)
        })
    }
    D('comp-ok').onclick = () => {
        const q = parseInt(D('comp-quality').value, 10) || IMG_QUALITY.ULTRA * 100
        if (D('dlg-compression').dataset.single === '1') compression(true, q)
        else compression(false, q)
        D('dlg-compression').classList.add('hidden')
    }
    D('comp-cancel').onclick = () => D('dlg-compression').classList.add('hidden')

    // 各转换格式的说明提示（随弹窗内选中格式切换）
    // 有损格式的默认质量取自共享档位 IMG_QUALITY.ULTRA，避免文案里的数字与实现脱节
    const CT_TIP_QUALITY = Math.round(IMG_QUALITY.ULTRA * 100)
    const CT_TIPS = {
        jpg: `有损压缩（质量 ${CT_TIP_QUALITY}）：体积小、画质好，照片和日常分享首选。`,
        bmp: '无压缩：体积最大（约为 宽×高×3 字节），仅特殊用途使用。',
        png: '无损压缩：截图、图形、文字类首选；照片噪点难压缩，体积会非常大（全尺寸可达数十 MB）。',
        gif: '256 色索引色：仅适合简单图形与动图，照片会严重失真。',
        tiff: '低压缩：适合印刷与存档，体积较大。',
        webp: `有损压缩（质量 ${CT_TIP_QUALITY}）：比 JPG 体积更小、画质相当，适合分享。`,
    }
    function updateCtTip() {
        const sel = document.querySelector('input[name="ct"]:checked')
        D('ct-tip').textContent = CT_TIPS[sel ? sel.value : 'jpg'] || ''
    }
    document.querySelectorAll('input[name="ct"]').forEach((r) => r.addEventListener('change', updateCtTip))
    // 格式及大小转换：打开时异步读取全尺寸尺寸（RAW 需要全尺寸解码），供「同时调整大小」预览；
    // 读取完成前该项保持禁用，不影响纯格式转换。
    async function showChangeTypeDlg() {
        updateCtTip()
        ctSource = null
        D('ct-origin').textContent = '读取中…'
        D('ct-resize').checked = false
        D('ct-resize').disabled = true
        setCtResizeEnabled(false)
        D('dlg-changetype').classList.remove('hidden')
        const file = currentFile()
        if (!file) { D('ct-origin').textContent = '未打开图片'; return }
        try {
            const im = await loadFullImage(file)
            if (D('dlg-changetype').classList.contains('hidden') || file !== currentFile()) return
            const w = im.naturalWidth, h = im.naturalHeight
            if (!w || !h) throw new Error('invalid size')
            ctSource = { file, w, h }
            D('ct-origin').textContent = '原始 ' + w + ' × ' + h + ' px'
            // 沿用上次选择的宽度 / 高度模式，输入框默认填该模式下原图的对应边长
            const edge = document.querySelector('input[name="ct-edge"]:checked').value
            D('ct-resize-value').value = edge === 'height' ? h : w
            D('ct-resize').disabled = false
        } catch (e) {
            D('ct-origin').textContent = '无法读取图片尺寸'
        }
    }
    function setCtResizeEnabled(on) {
        D('ct-resize-box').classList.toggle('disabled', !on)
        document.querySelectorAll('input[name="ct-edge"]').forEach((r) => { r.disabled = !on })
        D('ct-resize-value').disabled = !on
        updateCtResizeTarget()
    }
    function updateCtResizeTarget() {
        if (!ctSource) { D('ct-resize-target').textContent = '—'; return }
        const val = parseInt(D('ct-resize-value').value, 10)
        if (!(val > 0)) { D('ct-resize-target').textContent = '—'; return }
        const edge = document.querySelector('input[name="ct-edge"]:checked').value
        const size = resizeTargetSize(ctSource.w, ctSource.h, edge, val)
        D('ct-resize-target').textContent = size.w + ' × ' + size.h + ' px' + (maxResizeOver(size) ? '（超出上限）' : '')
    }
    D('ct-resize').addEventListener('change', () => setCtResizeEnabled(D('ct-resize').checked))
    document.querySelectorAll('input[name="ct-edge"]').forEach((r) => r.addEventListener('change', updateCtResizeTarget))
    D('ct-resize-value').addEventListener('input', updateCtResizeTarget)
    D('ct-ok').onclick = () => {
        const sel = document.querySelector('input[name="ct"]:checked')
        if (!sel) return
        let resize = null
        if (D('ct-resize').checked) {
            const val = parseInt(D('ct-resize-value').value, 10)
            if (!(val > 0)) { info('请输入有效的尺寸'); return }
            if (!ctSource) { info('图片尺寸读取中，请稍后再试'); return }
            const edge = document.querySelector('input[name="ct-edge"]:checked').value
            const size = resizeTargetSize(ctSource.w, ctSource.h, edge, val)
            if (maxResizeOver(size)) { info('调整后的尺寸过大，请减小目标尺寸'); return }
            resize = { edge, value: val }
        }
        D('dlg-changetype').classList.add('hidden')
        changeType(sel.value, resize)
    }
    D('ct-cancel').onclick = () => { D('dlg-changetype').classList.add('hidden'); ctSource = null }

    // 主进程事件：启动参数打开、对话框选择、保存完成
    // 注意：这些消息由主进程用各自频道下发，须用 preload 暴露的对应方法接收
    // 截屏保存后拉起的新实例带 --draw（进入标注）和 --shot（截屏标注窗口）
    API.OnStartupOpenImage(async (p, draw, shot) => {
        if (!p) return
        State.shotPath = shot ? p : null
        try {
            await openFile(p)
        } catch (e) {
            info('无法显示: ' + ((e && e.message) || fileBase(p)))
            return
        }
        if (!draw || !State.hasImage) return
        // 截屏标注窗口同样进入内容编辑的标注子模式：关闭窗口时仍由
        // saveAndCopyShotDraft 把标注写回截图文件并同步剪贴板。
        if (!ContentEdit.isActive()) ContentEdit.start('draw')
        // 操作条显示后再按最终视口尺寸对齐标注画布（窗口尺寸刚被 FitWindowToImage 调过）
        Draw.resize()
        info(shot ? '可直接在截图上标注；关闭窗口会自动保存并复制' : '可直接在截图上标注')
    })
    API.OnOpenImageFiles((arr) => {
        State.dialogOpening = false
        if (arr && arr.length) openFile(arr[0])
    })
    API.OnImageSaved((p) => { info('已保存: ' + p); afterSaved(p) })
    API.OnSysCall((msg) => {
        if (!msg || !msg.type) return
        switch (msg.type) {
            case 'fullscreen-state':
                isFullscreenNow = !!msg.data
                document.body.classList.toggle('fullscreen', isFullscreenNow)
                // 竞态修复：窗口 resize 事件可能先于本消息到达，render() 已按旧视口
                // （预留 26px 状态栏）布局；类切换改变视口尺寸后必须重排一次，
                // 否则全屏时底部留白、图片不铺满（退出全屏时图片底部被状态栏遮挡同理）。
                // 若窗口尺寸变化尚未生效，随后的 resize 事件也会触发 render，两次重绘幂等。
                requestAnimationFrame(() => {
                    // 截屏取屏/选择中：遮罩盖住整个窗口，只需按最终视口重算选区画布；
                    // 底下的图片/标注不必重排重绘，省掉进入截屏时的一帧大图绘制
                    if (!selMask.classList.contains('hidden')) {
                        if (screenCanvasData) resizeSel(screenCanvasData)
                        return
                    }
                    resizeAnnot()
                    render()
                })
                break
            case 'dialog-closed':
                // 主进程对话框已关闭（无论是否选择文件），解除互斥
                State.dialogOpening = false
                break
            case 'unsupported-file':
                // 打开对话框/启动参数里出现不受支持的文件类型
                info('不支持的图片格式: ' + (msg.data || ''))
                break
            case 'save-failed':
                info('保存失败: ' + (msg.data || '写入文件出错'))
                break
            case 'finish-shot-draft':
                // 主进程准备关闭截屏标注窗口：先把标注写回截图并更新剪贴板，再放行关闭
                saveAndCopyShotDraft()
                break
            case 'raw-cache-ready':
                // RAW 缓存后台生成完毕，若当前正显示则该刷新
                rawCacheRefresh(msg.data)
                break
        }
    })

    // 主进程错误
    API.OnError((msg) => info('后台错误: ' + msg))
    API.OnTrace((t) => { if (t && t.msg) info(t.msg) })
    // 后台解码等日志：收集到缓冲（不经状态栏），菜单弹窗查看
    API.OnAppLog((msg) => pushAppLog(msg))

    // 帮助对话框关闭
    const helpOk = document.getElementById('help-ok')
    if (helpOk) helpOk.onclick = () => document.getElementById('dlg-help').classList.add('hidden')

    // 关于 / 许可证 对话框关闭
    const aboutOk = document.getElementById('about-ok')
    if (aboutOk) aboutOk.onclick = () => document.getElementById('dlg-about').classList.add('hidden')
    const licenseOk = document.getElementById('license-ok')
    if (licenseOk) licenseOk.onclick = () => document.getElementById('dlg-license').classList.add('hidden')

    // 应用日志对话框
    const applogOk = document.getElementById('applog-ok')
    if (applogOk) applogOk.onclick = () => document.getElementById('dlg-applog').classList.add('hidden')
    const applogRefresh = document.getElementById('applog-refresh')
    if (applogRefresh) applogRefresh.onclick = () => {
        const el = document.getElementById('applog-text')
        if (el) el.textContent = appLogLines.length ? appLogLines.join('\n') : '（暂无应用日志）'
    }
    const applogClear = document.getElementById('applog-clear')
    if (applogClear) applogClear.onclick = () => {
        appLogLines.length = 0
        const el = document.getElementById('applog-text')
        if (el) el.textContent = ''
    }

    // 支持拖放图片到窗口直接打开
    document.addEventListener('dragover', (e) => { e.preventDefault() })
    document.addEventListener('drop', (e) => {
        e.preventDefault()
        const fl = e.dataTransfer && e.dataTransfer.files
        if (!fl || fl.length === 0) return
        const f = fl[0]
        const p = f.path || ''
        if (p) {
            // 拖入打开的图片同样让窗口贴合图片尺寸
            API.Invoke({ type: 'fit-window', path: p })
            openFile(p)
        } else {
            info('无法获取拖入文件的路径')
        }
    })

    // 视口尺寸变化
    window.addEventListener('resize', () => {
        // 截屏取屏/选择中：遮罩覆盖整个窗口，只需要重算选区画布，
        // 不必同时重排底下的图片/标注（进出全屏会改变窗口尺寸）
        if (!selMask.classList.contains('hidden')) {
            if (screenCanvasData) resizeSel(screenCanvasData)
            return
        }
        resizeAnnot()
        render()
    })

    // ============ 工具栏自动显示 ============
    // 触发区域只覆盖工具栏按钮本身的横向范围（居中），不再整个窗口底部一条都能弹出：
    // 从底部左侧 / 右侧划过不会打扰。工具栏是 display:none 时 offsetWidth 为 0，
    // 首次需要时临时以不可见方式布局一次量出宽度，之后缓存；窗口尺寸变化时重新量。
    let toolbarW = 0
    function toolbarWidth() {
        if (toolbarW) return toolbarW
        if (toolbar.classList.contains('show')) {
            toolbarW = toolbar.offsetWidth || 0
            return toolbarW
        }
        const prevDisplay = toolbar.style.display
        const prevVisibility = toolbar.style.visibility
        toolbar.style.visibility = 'hidden'
        toolbar.style.display = 'inline-block'
        toolbarW = toolbar.offsetWidth || 0
        toolbar.style.display = prevDisplay
        toolbar.style.visibility = prevVisibility
        return toolbarW
    }
    VIEWPORT.addEventListener('mousemove', (e) => {
        // 截屏选择中不显示工具栏，避免遮挡选区与误点
        if (!selMask.classList.contains('hidden')) { toolbar.classList.remove('show'); return }
        // 标注 / 水印 / 内容填充 / 图标取景有自己的操作条，底部工具栏不再自动弹出
        if (isModeWithOwnBar()) { toolbar.classList.remove('show'); return }
        const vr = VIEWPORT.getBoundingClientRect()
        const x = e.clientX - vr.left
        const y = e.clientY - vr.top
        // 底部 70px 内、且横向落在工具栏按钮所在的一条带里才弹出。
        // 工具栏固定居中，这里用它的实际宽度（略放宽 24px 方便鼠标贴边）判断；
        // 量不出来时按 640px 兜底，窗口更窄时就取整个视口宽度。
        const band = Math.min(vr.width, Math.max(160, (toolbarWidth() || 640) + 24))
        const inBand = Math.abs(x - vr.width / 2) <= band / 2
        if (y > vr.height - 70 && inBand) toolbar.classList.add('show')
        else toolbar.classList.remove('show')
    })

    // ============ 初始化 ============
    // 三个模式的顶部操作条都支持按住标题 / 空白处拖动（共用同一个位置）
    function attachBarDrag() {
        if (!window.PicSeeBarDrag) return
        const ids = ['draw-bar', 'wm-bar', 'inpaint-bar']
        ids.forEach((id) => {
            const bar = document.getElementById(id)
            if (bar) window.PicSeeBarDrag.attach(bar)
        })
    }
    function init() {
        attachBarDrag()
        resizeAnnot()
        showIndexPic()
        updateModeIndicator()
    }
    window.addEventListener('resize', () => {
        toolbarW = 0   // 尺寸 / 缩放变化后重新量工具栏宽度（触发区域跟着它走）
        resizeAnnot()
    })
    init()

    let zoom_dummy = false
})()
