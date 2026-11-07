// 内容编辑模式（浏览器端，独立于 renderer.js）
//
// 把标注 / 添加水印 / 内容填充 / 液化 / 磨皮 / 调色整合成一个「内容编辑」模式：
//   - 左侧竖向图标列切换子模式；切换时把当前子模式已经产生的效果「压平」到
//     #edit-base-canvas 底图上，再启动下一个子模式，所以切换不会丢失编辑效果。
//   - 统一的「保存」与「退出」也放在左侧竖向图标列下方，和各子模式图标连成一列；
//     子模式自己的控件仍留在各自的操作条里。
//   - 保存按原图分辨率合成「底图 + 填充结果 + 水印 + 当前标注」，写回原图位置；
//     保存前把原图备份到同目录的 edited.src 子文件夹（当前图片本身就在 edited.src
//     / 旧版 edited 里时直接覆盖原文件）；具体合成与写文件留在 renderer（涉及全尺寸加载、旋转与主进程调用）。
//   - 右键菜单的入口保持不变，点击后进入内容编辑并切到对应子模式。
//
// 压平策略：
//   - 标注：把标注按当前缩放 / 旋转反向映射到底图，然后清空标注。
//   - 填充：把已应用的结果贴到底图，然后退出填充（未应用的笔迹按填充原有规则
//     记录到「最近一次遮罩」，下次进入同一张图时会恢复）。
//   - 水印：保持实时叠加（不压平），避免重新进入水印子模式时同一份水印被重复
//     叠加；保存时再与底图一起合成。
//   - 液化 / 磨皮 / 调色：把当前效果按原图分辨率渲染到底图，然后退出子模块。
//     这是压平里最慢的一步（12MP 约 0.3-1.5s），所以压平与子模式切换是 async。
//
// 子模块按需启动：第一次切到某个子模式时才调用它的 start()，压平后退出该子模块，
// 下次再切回来时以新的底图重新开始。
//
// 对外只暴露 ContentEdit：
//   ContentEdit.init({ info, render, currentFile, canUse, loadBase, paintDrawToBase, save, onExit })
//   ContentEdit.start(sub)         进入内容编辑并切到 sub（已在该模式时只切换子模式）
//   ContentEdit.switchTo(sub)      切换子模式（会先把当前子模式的效果压平到底图）
//   ContentEdit.isActive()         是否处于内容编辑模式
//   ContentEdit.currentSub()       当前子模式：'draw' / 'watermark' / 'inpaint' / 'liquify' / 'retouch' / 'grade'
//   ContentEdit.getBaseCanvas()    已提交效果的底图（原图分辨率）
//   ContentEdit.sync()             图片几何变化后同步底图画布位置
//   ContentEdit.editKey(e)         操作条内的 Enter / Ctrl+S / Esc 统一交给内容编辑处理
//   ContentEdit.save()             统一保存（实际合成在 hook.save 里）
//   ContentEdit.requestExit(opts)  请求退出（填充有未保存结果时先确认）
//   ContentEdit.exit(silent)       直接退出（silent=true 时由调用方负责重绘；返回 Promise，
//                                  保存过的话会等重新读盘完成，避免退出时闪一下旧画面）
(function (root) {
    'use strict'

    const SUBS = ['draw', 'watermark', 'inpaint', 'liquify', 'retouch', 'grade']
    const SUB_NAMES = {
        draw: '标注',
        watermark: '添加水印',
        inpaint: '内容填充',
        liquify: '液化',
        retouch: '磨皮',
        grade: '调色',
    }

    let hook = null
    let active = false
    let starting = false
    let startToken = 0
    let sub = 'draw'
    let started = { draw: false, watermark: false, inpaint: false, liquify: false, retouch: false, grade: false }
    let saveBusy = false
    let exiting = false
    let switching = false

    let rail = null
    let saveEl = null
    let exitEl = null
    let base = null

    const info = (msg) => { if (hook && hook.info) hook.info(msg) }
    const imgEl = () => document.getElementById('img-single')

    // ===== 底图 =====
    // 底图使用原图分辨率、自然方向；标注压平时按当前缩放 / 旋转反向映射进去，
    // 所以显示时仍跟随 #img-single 的 CSS 几何，旋转也不会把标注转歪。
    function initBase(img) {
        if (!base) base = document.getElementById('edit-base-canvas')
        if (!base || !img) return false
        const w = img.naturalWidth || img.width
        const h = img.naturalHeight || img.height
        if (!w || !h) return false
        base.width = w
        base.height = h
        const ctx = base.getContext('2d')
        ctx.clearRect(0, 0, w, h)
        ctx.drawImage(img, 0, 0)
        sync()
        return true
    }

    // 底图几何跟随 #img-single（与 #wm-canvas 同一套做法）
    function sync() {
        if (!active || !base) return
        const img = imgEl()
        if (!img) return
        ;['left', 'top', 'width', 'height', 'transform'].forEach((k) => {
            base.style[k] = img.style[k]
        })
        base.style.display = img.style.display === 'none' ? 'none' : 'block'
        // 液化的画布与视口等大，几何变化后要重算视图 / 重传源纹理
        if (started.liquify && root.Liquify && Liquify.isActive()) Liquify.sync()
        if (started.retouch && root.Retouch && Retouch.isActive()) Retouch.sync()
        if (started.grade && root.Grade && Grade.isActive()) Grade.sync()
    }

    function clearBase() {
        if (!base) return
        base.style.display = 'none'
        base.width = 0
        base.height = 0
    }

    function getBaseCanvas() {
        return base && base.width > 0 ? base : null
    }

    // 放大把整张底图换成了新尺寸（2 倍）：只换像素与宽高，屏幕几何仍跟随 #img-single，
    // 因为放大保持宽高比，CSS 尺寸不用改。返回是否替换成功。
    function replaceBase(canvas) {
        if (!active || !base || !canvas) return false
        const w = canvas.width | 0
        const h = canvas.height | 0
        if (!w || !h) return false
        base.width = w
        base.height = h
        const ctx = base.getContext('2d')
        ctx.clearRect(0, 0, w, h)
        ctx.imageSmoothingEnabled = true
        ctx.drawImage(canvas, 0, 0, w, h)
        sync()
        return true
    }

    // ===== 压平当前子模式 =====
    // 水印保持实时叠加，不压平；标注 / 填充压平后退出子模块，下次进入时从新底图开始。
    async function bakeCurrent() {
        if (!active || !base || base.width <= 0) return
        if (sub === 'draw' && started.draw && Draw.isActive()) {
            const ctx = base.getContext('2d')
            if (hook && hook.paintDrawToBase) hook.paintDrawToBase(ctx, base.width, base.height)
            Draw.exit(true)
            started.draw = false
        } else if (sub === 'inpaint' && started.inpaint && Inpaint.isActive()) {
            Inpaint.paintResults(base.getContext('2d'))
            Inpaint.exit(true)
            started.inpaint = false
        } else if (sub === 'liquify' && started.liquify && Liquify.isActive()) {
            // 还没落笔（例如停在框选阶段）时不用重绘整图。
            // 注意用 hasEffect 而不是 hasUnsaved：在液化里保存过一次后 touched 会清零，
            // 但变形还在场里，直接切子模式会把它丢掉。
            if (Liquify.hasEffect()) {
                // 全分辨率重绘（GPU 瓦片 / CPU 分块），需要等待
                info('正在应用液化…')
                const ok = await Liquify.paintResults(base.getContext('2d'))
                if (!ok) info('液化结果应用失败，本次变形已丢弃')
            }
            Liquify.exit(true)
            started.liquify = false
        } else if (sub === 'retouch' && started.retouch && Retouch.isActive()) {
            if (Retouch.hasEffect()) {
                info('正在应用磨皮…')
                const ok = await Retouch.paintResults(base.getContext('2d'))
                if (!ok) info('磨皮结果应用失败，本次效果已丢弃')
                else if (Retouch.markCommitted) Retouch.markCommitted()
            }
            Retouch.exit(true)
            started.retouch = false
        } else if (sub === 'grade' && started.grade && Grade.isActive()) {
            if (Grade.hasEffect()) {
                const ok = await Grade.paintResults(base.getContext('2d'))
                if (!ok) info('调色结果应用失败，本次调整已丢弃')
                else if (Grade.markCommitted) Grade.markCommitted()
            }
            Grade.exit(true)
            started.grade = false
        }
        sync()
    }

    // ===== 子模块启停 =====
    function setModuleEnabled(name, on) {
        if (name === 'draw') Draw.setEnabled(on)
        else if (name === 'watermark') Watermark.setEnabled(on)
        else if (name === 'inpaint') Inpaint.setEnabled(on)
        else if (name === 'liquify') Liquify.setEnabled(on)
        else if (name === 'retouch') Retouch.setEnabled(on)
        else if (name === 'grade') Grade.setEnabled(on)
    }
    function showModuleBar(name, on) {
        if (name === 'draw') Draw.showBar(on)
        else if (name === 'watermark') Watermark.showBar(on)
        else if (name === 'inpaint') Inpaint.showBar(on)
        else if (name === 'liquify') Liquify.showBar(on)
        else if (name === 'retouch') Retouch.showBar(on)
        else if (name === 'grade') Grade.showBar(on)
    }
    // 第一次进入某个子模式时启动它；之后切换只开关指针事件与操作条
    function ensureStarted(name) {
        if (started[name]) {
            setModuleEnabled(name, name === sub)
            showModuleBar(name, name === sub)
            return
        }
        started[name] = true
        if (name === 'draw') {
            Draw.start()
            Draw.setEnabled(name === sub)
            Draw.showBar(name === sub)
            return
        }
        if (name === 'watermark') {
            Watermark.start()
            Watermark.setEnabled(name === sub)
            Watermark.showBar(name === sub)
            return
        }
        if (name === 'liquify') {
            // 以「已压平的底图」为源图（原图分辨率、自然方向）
            const ok = Liquify.start(base)
            Liquify.setEnabled(name === sub)
            Liquify.showBar(name === sub)
            if (!ok) {
                started.liquify = false
                if (active && sub === 'liquify') {
                    info('液化不可用，已切换到标注')
                    // 可能在 switchTo 内部调用到这里，延迟一拍再切，避免被 switching 标记挡住
                    setTimeout(() => { switchTo('draw').catch(() => {}) }, 0)
                }
            }
            return
        }
        if (name === 'retouch') {
            // 同样以「已压平的底图」为源图；start 内部异步识别人脸，先同步返回是否可用
            const ok = Retouch.start(base)
            Retouch.setEnabled(name === sub)
            Retouch.showBar(name === sub)
            if (!ok) {
                started.retouch = false
                if (active && sub === 'retouch') {
                    info('磨皮不可用，已切换到标注')
                    setTimeout(() => { switchTo('draw').catch(() => {}) }, 0)
                }
            }
            return
        }
        if (name === 'grade') {
            // 调色不依赖额外模块；以已压平的底图为源图，start 同步完成预热
            const ok = Grade.start(base)
            Grade.setEnabled(name === sub)
            Grade.showBar(name === sub)
            if (!ok) {
                started.grade = false
                if (active && sub === 'grade') {
                    info('调色不可用，已切换到标注')
                    setTimeout(() => { switchTo('draw').catch(() => {}) }, 0)
                }
            }
            return
        }
        // 内容填充需要异步加载底图；加载失败时模块会自行 exit，这里允许下次重试
        const p = Inpaint.start()
        Inpaint.setEnabled(name === sub)
        Inpaint.showBar(name === sub)
        if (p && typeof p.then === 'function') {
            p.then(() => {
                if (!Inpaint.isActive()) {
                    started.inpaint = false
                    if (active && sub === 'inpaint') {
                        info('内容填充不可用，已切换到标注')
                        switchTo('draw')
                    }
                }
            }).catch(() => {
                started.inpaint = false
            })
        }
    }

    function updateUi() {
        if (!rail) return
        rail.querySelectorAll('.edit-rail-btn[data-sub]').forEach((b) => {
            b.classList.toggle('active', b.dataset.sub === sub)
        })
    }

    // ===== 模式开关 =====
    function start(target) {
        const next = SUBS.includes(target) ? target : 'draw'
        if (active) {
            switchTo(next).catch(() => { /* 切换失败时保留当前子模式 */ })
            return true
        }
        if (starting) return false
        if (hook && hook.canUse && !hook.canUse()) {
            info('内容编辑仅支持相框模式 / 原图模式')
            return false
        }
        const f = hook && hook.currentFile ? hook.currentFile() : ''
        if (!f) {
            info('请先打开一张图片')
            return false
        }
        active = true
        starting = true
        exiting = false
        sub = next
        started = { draw: false, watermark: false, inpaint: false, liquify: false, retouch: false, grade: false }
        const token = ++startToken
        document.body.classList.add('content-edit')
        if (rail) rail.classList.remove('hidden')
        updateUi()
        if (hook && hook.onStart) hook.onStart()

        Promise.resolve()
            .then(() => (hook && hook.loadBase ? hook.loadBase() : null))
            .then((img) => {
                if (!active || token !== startToken) return
                starting = false
                if (!initBase(img)) {
                    info('内容编辑：原图加载失败')
                    exit(true)
                    return
                }
                ensureStarted(sub)
            })
            .catch((e) => {
                if (!active || token !== startToken) return
                starting = false
                info('内容编辑：' + ((e && e.message) || '原图加载失败'))
                exit(true)
            })
        return true
    }

    async function switchTo(target) {
        if (!SUBS.includes(target)) return
        if (!active) {
            start(target)
            return
        }
        if (starting || switching) return
        if (target === sub) {
            ensureStarted(target)
            updateUi()
            return
        }
        // 先结束当前子模式的落笔 / 拖动，再把已有效果压平到底图
        switching = true
        if (rail) rail.classList.add('busy')
        try {
            setModuleEnabled(sub, false)
            showModuleBar(sub, false)
            await bakeCurrent()
            if (!active) return          // 压平期间用户退出了内容编辑
            sub = target
            ensureStarted(sub)
            updateUi()
            info('已切换到' + SUB_NAMES[sub])
        } finally {
            switching = false
            if (rail) rail.classList.remove('busy')
        }
    }

    // silent=true 时由调用方负责后续重绘（翻页 / 切模式等）
    // onExit 可能返回 Promise（例如保存后要重新读盘）：先等它完成再重绘，
    // 避免退出瞬间先闪一下旧画面，再把新结果换上来。
    function exit(silent) {
        if (!active) return Promise.resolve()
        active = false
        starting = false
        startToken++
        exiting = false
        document.body.classList.remove('content-edit')
        if (rail) rail.classList.add('hidden')
        if (started.inpaint && Inpaint.isActive()) Inpaint.exit(true)
        if (started.liquify && Liquify.isActive()) Liquify.exit(true)
        if (started.retouch && Retouch.isActive()) Retouch.exit(true)
        if (started.grade && Grade.isActive()) Grade.exit(true)
        if (started.draw && Draw.isActive()) Draw.exit(true)
        if (started.watermark && Watermark.isActive()) Watermark.exit(true)
        started = { draw: false, watermark: false, inpaint: false, liquify: false, retouch: false, grade: false }
        if (Retouch.resetCommitted) Retouch.resetCommitted()
        if (Grade.resetCommitted) Grade.resetCommitted()
        let pending = null
        if (hook && hook.onExit) {
            try { pending = hook.onExit() } catch (e) { pending = null }
        }
        const token = startToken
        // 等读盘期间保留编辑底图（它就是保存出来的画面），读盘完成后再一起撤掉，
        // 否则会先露出下面那张旧图，闪一下才换成新结果
        const done = () => {
            if (token !== startToken) return      // 期间又进入了内容编辑，交给新会话处理
            clearBase()
            if (!silent) {
                if (hook && hook.render) hook.render()
                info('已退出内容编辑')
            }
        }
        if (pending && typeof pending.then === 'function') {
            return Promise.resolve(pending).catch(() => { /* 重载失败时仍照常重绘 */ }).then(done)
        }
        done()
        return Promise.resolve()
    }

    // 用户主动退出 / 切图 / 切模式前调用：填充有已应用未保存的结果时先确认
    async function requestExit(opts) {
        if (!active) return true
        if (exiting) return false
        exiting = true
        try {
            if (started.inpaint && Inpaint.isActive()) {
                const ok = await Inpaint.requestExit({ silent: true })
                if (!ok) return false
            } else if (started.liquify && Liquify.isActive()) {
                const ok = await Liquify.requestExit({ silent: true })
                if (!ok) return false
            } else if (started.retouch && Retouch.isActive()) {
                const ok = await Retouch.requestExit({ silent: true })
                if (!ok) return false
            } else if (started.grade && Grade.isActive()) {
                const ok = await Grade.requestExit({ silent: true })
                if (!ok) return false
            }
        } finally {
            exiting = false
        }
        await exit(!!(opts && opts.silent))
        return true
    }

    // ===== 保存 =====
    function save() {
        if (!active || starting || switching || saveBusy) return
        if (!hook || !hook.save) return
        saveBusy = true
        Promise.resolve()
            .then(() => hook.save())
            .catch((e) => info('保存失败：' + ((e && e.message) || '处理出错')))
            .finally(() => { saveBusy = false })
    }

    // ===== 操作条内的键盘 =====
    // 水印 / 填充操作条会 stopPropagation，所以由它们把 Enter / Ctrl+S / Esc 转到这里。
    // 填充子模式的 Enter 仍然是「应用 / 粘贴」，交给填充模块自己处理。
    function editKey(e) {
        if (!active || !e) return false
        // Ctrl+S 与 Enter 等效（填充子模式的 Enter 仍是「应用 / 粘贴」，
        // 未应用的笔迹由保存流程提示，不会悄悄丢掉）
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyS') {
            e.preventDefault()
            save()
            return true
        }
        if (e.key === 'Escape') {
            e.preventDefault()
            requestExit()
            return true
        }
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
            if (sub === 'inpaint') return false
            e.preventDefault()
            save()
            return true
        }
        return false
    }

    function isActive() { return active }
    function currentSub() { return active ? sub : null }

    // ===== 初始化 =====
    function init(h) {
        hook = h || {}
        rail = document.getElementById('edit-rail')
        saveEl = document.getElementById('edit-save')
        exitEl = document.getElementById('edit-exit')
        base = document.getElementById('edit-base-canvas')

        if (rail) {
            rail.querySelectorAll('.edit-rail-btn[data-sub]').forEach((b) => {
                b.addEventListener('click', () => switchTo(b.dataset.sub))
                // 避免点击后按钮获得焦点，后续空格 / 方向键误触
                b.addEventListener('mousedown', (e) => e.preventDefault())
            })
        }
        // 保存 / 退出按钮与子模式按钮放在同一列，绑定在这里统一初始化
        if (saveEl) {
            saveEl.addEventListener('click', save)
            saveEl.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (exitEl) {
            exitEl.addEventListener('click', () => requestExit())
            exitEl.addEventListener('mousedown', (e) => e.preventDefault())
        }

        updateUi()
    }

    root.ContentEdit = {
        init, start, switchTo, isActive, currentSub, getBaseCanvas, replaceBase, sync,
        editKey, save, requestExit, exit,
    }
})(typeof self !== 'undefined' ? self : this)
