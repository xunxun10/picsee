// 内容填充的「高清修复」和「放大」（渲染端编排）。
//
// 与 inpaint.js 分开维护：这里只负责按钮流程、调用顺序和结果落地，
// 具体的遮罩 / 笔迹 / 底图状态由 Inpaint 通过 init 时注入的钩子处理。
//
// 放大：当前完整画面（底图 + 已应用结果）-> ComfyUI 放大模型 -> 2 倍尺寸，
//       替换成新的编辑底图，原有笔迹 / 结果清空（可回退一次）。画质增强交给
//       GAN 放大模型本身，不再叠加额外锐化。
// 高清修复：默认只修复红色遮罩区域（取 ROI -> SeedVR2 -> 按遮罩贴回并做影调匹配），
//           同时选中「填充全图」时修复整张画面 -> 保持原尺寸，不重绘。
//           主进程会先把输入放大 2 倍再交给 SeedVR2、返回后再缩回目标尺寸，
//           和官方模板「先放大再修复」一致；直接 1:1 修复只会得到大片模糊色块。
//
// 需要本地 AI（ComfyUI）已启用；模型只按本地 AI 设置里指定的来
// （放大模型 / SeedVR2 模型 + VAE），缺失时主进程返回 needModel，
// 这里优先弹出与就绪检查共用的下载弹框，再让用户从弹框打开设置改选。
(function (root) {
    'use strict'

    let hook = null
    let running = false

    function info(msg) { if (hook && hook.info) hook.info(msg) }
    function status(msg) { if (hook && hook.setStatus) hook.setStatus(msg) }

    function ready() {
        if (!hook) return false
        if (running) return false
        if (hook.isBusy && hook.isBusy()) return false
        if (hook.isRepaste && hook.isRepaste()) {
            info('改范围编辑中：请先点「重贴」，或再点「改范围」取消后再用高清修复 / 放大')
            return false
        }
        if (!(hook.localAiOn && hook.localAiOn())) {
            info('高清修复 / 放大用的是本地 ComfyUI：请先点「本地 AI」启用，再点这两个按钮')
            return false
        }
        return true
    }

    function decodeImage(bytes, mime) {
        return new Promise((resolve, reject) => {
            try {
                const blob = new Blob([bytes], { type: mime || 'image/png' })
                const url = URL.createObjectURL(blob)
                const img = new Image()
                img.onload = () => {
                    URL.revokeObjectURL(url)
                    resolve(img)
                }
                img.onerror = () => {
                    URL.revokeObjectURL(url)
                    reject(new Error('无法解码 ComfyUI 返回的图片'))
                }
                img.src = url
            } catch (e) {
                reject(e)
            }
        })
    }

    function imageToCanvas(img, w, h) {
        const c = document.createElement('canvas')
        c.width = Math.max(1, w || img.naturalWidth || img.width || 1)
        c.height = Math.max(1, h || img.naturalHeight || img.height || 1)
        const ctx = c.getContext('2d')
        ctx.imageSmoothingEnabled = true
        ctx.drawImage(img, 0, 0, c.width, c.height)
        return c
    }

    // 把一张完整画布交给 ComfyUI（放大模型 / SeedVR2），成功后替换当前编辑底图。
    // opts.type：IPC 类型；opts.settingsField：缺少模型时设置面板要聚焦的字段。
    async function enhanceCanvas(canvas, label, sessionId, opts) {
        const o = opts || {}
        const ipcType = o.type || 'comfyui-upscale-run'
        const settingsField = o.settingsField || 'upscale'
        let srcW = canvas.width
        let srcH = canvas.height
        if (!srcW || !srcH) { info(label + '失败：没有可处理的画面'); return false }
        const sameSession = () => !hook.sessionId || hook.sessionId() === sessionId
        if (!sameSession()) return false
        // 输出长边最多 8192（主进程也会再收一次）；源图比这还大时先等比缩小再上传，
        // 避免几十 MB 的 PNG 走 IPC，反正最终也不会超过 8192。
        let uploadCanvas = canvas
        const MAX_SRC_SIDE = 8192
        if (Math.max(srcW, srcH) > MAX_SRC_SIDE) {
            const f = MAX_SRC_SIDE / Math.max(srcW, srcH)
            const c = document.createElement('canvas')
            c.width = Math.max(1, Math.round(srcW * f))
            c.height = Math.max(1, Math.round(srcH * f))
            const ctx = c.getContext('2d')
            ctx.imageSmoothingEnabled = true
            ctx.drawImage(canvas, 0, 0, c.width, c.height)
            uploadCanvas = c
            srcW = c.width
            srcH = c.height
        }
        let bytes
        try {
            // 用 PNG 送进放大模型，避免在放大前再引入一次 JPEG 压缩痕迹
            bytes = await hook.toBytes(uploadCanvas, 'image/png', 1)
        } catch (e) {
            info(label + '失败：图片编码出错'); return false
        }
        if (!bytes || !bytes.length) { info(label + '失败：图片编码为空'); return false }

        const callId = 'enhance-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
        const t0 = Date.now()
        if (hook.setBusy) hook.setBusy(true)
        if (hook.startProgress) hook.startProgress(callId)
        const scaleTag = o.statusSuffix || ((o.scale === 1) ? '，保持原尺寸' : ' ×2')
        status(label + '：正在调用 ComfyUI（' + srcW + '×' + srcH + scaleTag + '）…')
        let res = null
        let out = null
        let ok = false
        try {
            try {
                res = await hook.invoke({
                    type: ipcType,
                    callId,
                    image: bytes,
                    width: srcW,
                    height: srcH,
                    scale: o.scale == null ? 2 : o.scale,
                })
            } catch (e) {
                res = { ok: false, err: (e && e.message) || String(e) }
            }

            // 等待期间切换了图片 / 退出了填充：丢弃这次结果，不能替换新画面的底图
            if (!sameSession()) {
                info(label + '结果已丢弃：等待期间切换了图片或退出了内容填充')
                return false
            }
            if (!res || !res.ok) {
                info(label + '失败：' + ((res && res.err) || 'ComfyUI 没有返回结果'))
                if (res && res.needModel) {
                    // 配置里指定的模型不存在：优先弹出下载弹框（列出下载地址 / 文件名 / 存放路径），
                    // 不直接跳到设置；弹框里的「打开本地 AI 设置」可以继续改选或补安装。
                    status(label + '失败：缺少模型，请按弹框提示下载或改选')
                    const list = Array.isArray(res.missingModels) ? res.missingModels : []
                    if (list.length && hook.showMissingModels) {
                        try {
                            hook.showMissingModels(list, { force: true })
                        } catch (e) { /* 忽略 */ }
                    } else if (hook.openSettings) {
                        try { hook.openSettings(settingsField) } catch (e) { /* 忽略 */ }
                    }
                } else {
                    status(label + '失败')
                }
                return false
            }
            let outBytes = null
            try {
                outBytes = res.image instanceof Uint8Array
                    ? res.image
                    : (res.image && res.image.type === 'Buffer' ? new Uint8Array(res.image.data) : null)
            } catch (e) { outBytes = null }
            if (!outBytes || !outBytes.length) {
                info(label + '失败：ComfyUI 返回图片为空')
                status(label + '失败')
                return false
            }
            let img
            try {
                img = await decodeImage(outBytes, res.mime)
            } catch (e) {
                info(label + '失败：' + ((e && e.message) || '返回图片无法解码'))
                status(label + '失败')
                return false
            }
            if (!sameSession()) {
                info(label + '结果已丢弃：等待期间切换了图片或退出了内容填充')
                return false
            }
            out = imageToCanvas(img, res.width, res.height)
            // 解码 / 建画布期间保持 busy，避免刚把 busy 放开就有人涂了一笔、随后被替换清掉。
            // 区域高清修复传入自己的 apply：把结果按遮罩贴回当前画面，而不是替换整张底图。
            if (typeof o.apply === 'function') {
                ok = await o.apply(out, outBytes, res, { uploadW: srcW, uploadH: srcH })
            } else {
                ok = hook.replaceBaseline(out, { label, session: sessionId })
            }
            if (!ok) {
                info(label + '失败：当前画面无法应用结果（可能已退出内容填充）')
                status(label + '失败')
                return false
            }
            // 成功替换底图后保留处理前后画面：按住空格看处理前，
            // 高清修复 / 放大还会把整图结果登记到「查看」，与 AI 返回图的用法一致。
            if (!o.skipShow && hook.showEnhanceResult) {
                try {
                    hook.showEnhanceResult(canvas, out, label, {
                        note: o.compareNote || '',
                        beforeBytes: bytes,
                        beforeMime: 'image/png',
                        afterBytes: outBytes,
                        afterMime: res.mime || 'image/png',
                    })
                } catch (e) { /* 对比只是附加功能，失败不影响结果 */ }
            }
            return true
        } finally {
            if (hook.stopProgress) hook.stopProgress()
            if (hook.setBusy) hook.setBusy(false)
            if (ok && out) {
                const sec = Math.max(0, Math.round((Date.now() - t0) / 1000))
                const sameSize = out.width === srcW && out.height === srcH
                const sizeText = sameSize
                    ? out.width + '×' + out.height + '（保持原尺寸）'
                    : out.width + '×' + out.height
                const preNote = uploadCanvas !== canvas
                    ? '（原图 ' + canvas.width + '×' + canvas.height + ' 超过 8192，已先等比缩小到 ' +
                        srcW + '×' + srcH + '）'
                    : ''
                if (o.region) {
                    status(label + '完成：已修复红色遮罩区域，按住空格可查看处理前，记得保存')
                    info(label + '完成：只修复了红色遮罩区域' +
                        (sec ? '，用时 ' + sec + ' 秒' : '') + preNote +
                        (o.doneNote ? '，' + o.doneNote : '') +
                        '。按住空格可查看处理前，松开回到结果；点「查看」可看区域结果与处理前对比（左处理前 / 右处理后）。结果只叠在红色遮罩内，遮罩外保持不变；保存后才会写入文件，按 Ctrl+Z 可撤销这一次' + label + '。')
                    return true
                }
                status(label + '完成：' + sizeText + '，按住空格可查看处理前，记得保存')
                info(label + '完成：' + (sameSize ? sizeText : srcW + '×' + srcH + ' → ' + sizeText) +
                    (sec ? '，用时 ' + sec + ' 秒' : '') + preNote +
                    (o.doneNote ? '，' + o.doneNote : '') +
                    '。按住空格可查看处理前，松开回到结果；点「查看」可看整图返回结果（左处理前 / 右处理后）。新画面已替换当前编辑底图，保存后才会写入文件，按 Ctrl+Z 可撤销这一次' + label + '。')
            }
        }
    }

    // 放大：整张当前画面，只做放大模型，不重绘。
    async function upscale() {
        if (!ready()) return false
        const src = hook.composeVisible()
        if (!src) { info('放大失败：没有可处理的画面'); return false }
        if (hook.hasMask && hook.hasMask()) {
            info('放大只处理整张图片，不重绘；画面上未应用的红色遮罩会被清除。想只补局部细节，请用「高清修复」')
        }
        const sid = hook.sessionId ? hook.sessionId() : null
        running = true
        try {
            return await enhanceCanvas(src, '放大', sid, {
                type: 'comfyui-upscale-run',
                settingsField: 'upscale',
                // GAN 放大模型本身就会锐化 / 去噪 / 补边缘，不再额外加锐化，避免过曝白边
                doneNote: '放大模型自带锐化 / 去噪，没有额外处理',
                compareNote: '只放大、不重绘；左侧铺满时会比右侧略软，属正常现象',
            })
        } finally {
            running = false
        }
    }

    // 高清修复：SeedVR2 一步扩散修复，保持原尺寸。
    // opts.whole=true：修复整张图（替换当前编辑底图）；
    // 否则只修复红色遮罩区域（取遮罩附近的 ROI，返回后按遮罩贴回并做影调匹配）。
    async function seedvr(opts) {
        if (!ready()) return false
        const whole = !!(opts && opts.whole)
        const sid = hook.sessionId ? hook.sessionId() : null
        if (!whole) {
            if (!(hook.hasMask && hook.hasMask())) {
                info('高清修复：当前没有红色遮罩区域。请先涂红要修复的部位；想修复整张图，请同时选中「填充全图」')
                status('高清修复：请先选择区域，或选中「填充全图」')
                return false
            }
            const roi = hook.seedvrRegionSource ? hook.seedvrRegionSource() : null
            if (!roi) {
                info('高清修复：无法读取红色遮罩区域，请重新涂抹后再试')
                status('高清修复失败：没有可修复的区域')
                return false
            }
            const beforeFull = roi.composed || hook.composeVisible()
            if (!beforeFull) { info('高清修复失败：没有可处理的画面'); return false }
            info('高清修复：只修复红色遮罩区域（' + roi.rw + '×' + roi.rh + '），遮罩外保持不变；想修复整张图请同时选中「填充全图」')
            running = true
            try {
                return await enhanceCanvas(roi.canvas, '高清修复', sid, {
                    type: 'comfyui-seedvr-run',
                    settingsField: 'seedvr',
                    scale: 1,
                    region: true,
                    statusSuffix: '，SeedVR2 区域修复',
                    compareNote: '只修复红色遮罩区域，遮罩外保持不变',
                    skipShow: true,
                    apply: async (out, outBytes, res, dims) => {
                        const r = await hook.applySeedvrRegion(
                            out, outBytes, res.mime || 'image/png', roi,
                            dims && dims.uploadW, dims && dims.uploadH)
                        if (!r || !r.ok) return false
                        // 空格对比用整图：处理前 / 处理后（只差遮罩区域）；
                        // 「查看」用 ROI：区域细节看得更清楚，也避免大图重复编码。
                        if (hook.showEnhanceResult) {
                            let beforeBytes = null
                            let afterBytes = null
                            try {
                                const both = await Promise.all([
                                    hook.toBytes(roi.canvas, 'image/png', 1),
                                    hook.toBytes(r.roiAfter, 'image/png', 1),
                                ])
                                beforeBytes = both[0]
                                afterBytes = both[1]
                            } catch (e) { /* 查看只是附加功能，编码失败不影响结果 */ }
                            const afterFull = hook.composeVisible() || beforeFull
                            try {
                                hook.showEnhanceResult(beforeFull, afterFull, '高清修复', {
                                    note: '只修复红色遮罩区域',
                                    beforeBytes,
                                    beforeMime: 'image/png',
                                    afterBytes,
                                    afterMime: 'image/png',
                                    viewWidth: roi.rw,
                                    viewHeight: roi.rh,
                                    region: true,
                                    // 撤销区域高清修复时按这个补丁弹掉对应的应用前快照
                                    patch: r.patch,
                                })
                            } catch (e) { /* 对比只是附加功能，失败不影响结果 */ }
                        }
                        return true
                    },
                })
            } finally {
                running = false
            }
        }
        const src = hook.composeVisible()
        if (!src) { info('高清修复失败：没有可处理的画面'); return false }
        info('高清修复：用 SeedVR2 修复整张图，输出保持原尺寸。模型内部会先把画面放大 2 倍再缩回，'
            + '这样才有足够分辨率补细节、去压缩痕迹（比直接原尺寸修复清晰很多，也慢一些）；想整体放大请用「放大」')
        if (hook.hasMask && hook.hasMask()) {
            info('高清修复用 SeedVR2 处理整张图，不重绘；画面上未应用的红色遮罩会被清除')
        }
        running = true
        try {
            return await enhanceCanvas(src, '高清修复', sid, {
                type: 'comfyui-seedvr-run',
                settingsField: 'seedvr',
                scale: 1,
                statusSuffix: '，SeedVR2 原尺寸修复',
                compareNote: 'SeedVR2 整图修复，不重绘、不改尺寸',
            })
        } finally {
            running = false
        }
    }

    function init(h) {
        hook = h || {}
    }

    function isRunning() { return running }

    root.InpaintEnhance = { init, upscale, seedvr, isRunning }
})(typeof self !== 'undefined' ? self : this)
