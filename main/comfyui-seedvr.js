// 内容填充的「高清修复」：用 SeedVR2 一步扩散修复整张图，默认保持原尺寸。
//
// 渲染端会决定处理范围：只修复红色遮罩区域时先裁出 ROI 再上传，返回后由渲染端按遮罩贴回；
// 选中「填充全图」时上传完整画面。本文件只处理收到的图片，不关心它是一整张还是 ROI。
//
// 与 comfyui-enhance.js 的 GAN 放大分开维护：SeedVR2 是扩散修复模型，走的是
// 「VAE 编码 -> 1 步采样 -> VAE 解码 -> 颜色对齐」。结构参照 ComfyUI 自带的
// SeedVR2 工作流（blueprints/Upscale Video (SeedVR2 3B Int8)）：
//
//   LoadImage -> ImageScale(放大到模型输入尺寸) -> SeedVR2Preprocess
//             -> VAEEncodeTiled -> SeedVR2Conditioning
//             -> KSampler(1 步 / cfg 1 / euler / simple / denoise 1)
//             -> VAEDecodeTiled -> SeedVR2PostProcessing(wavelet)
//             -> ImageScale(缩回目标尺寸) -> PreviewImage
//
// 官方模板一定是「先放大约 2 倍再修复」的：SeedVR2 在 1:1 尺寸下不会生成细节，
// 直接把原图丢进去会得到大片模糊色块。所以「保持原尺寸」的做法是先把输入放大 2 倍
// 交给模型，拿到结果再 lanczos 缩回原尺寸；只有原图已经很大时才退回 1 倍，避免显存爆掉。
//
// 模型只按 comfyui.json 里的 seedvrModel / seedvrVae 来；没配置或没安装时返回 needModel，
// 界面会提示安装并打开设置，不会自动换用别的模型。
'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { nativeImage } = require('electron')

const Comfy = require('./comfyui')
const I = Comfy.__internals

const UPLOAD_PREFIX = 'picsee_seedvr_'
const POLL_INTERVAL_MS = 800
const RUN_TIMEOUT_MS = 900000
const MAX_OUT_SIDE = 8192
// 模型输入：官方模板先用 ResizeImageMaskNode 放大 2 倍再交给 SeedVR2。
// 1:1 输入不会生成新细节，会得到大片色块，所以这里固定按 2 倍送进模型；
// 长边上限 4096，超过后退回 1 倍（大图本来就有足够细节，也不至于爆显存）。
const MODEL_UPSCALE = 2
const MODEL_MAX_SIDE = 4096
const MAX_INPUT_BYTES = 80 * 1024 * 1024

const REQUIRED_NODES = [
    'UNETLoader', 'VAELoader', 'ImageScale', 'SeedVR2Preprocess',
    'VAEEncodeTiled', 'SeedVR2Conditioning', 'KSampler',
    'VAEDecodeTiled', 'SeedVR2PostProcessing', 'PreviewImage',
]

// SeedVR2 官方整合包同时上架了 ModelScope（国内可直接下载）和 Hugging Face。
// 下载弹框优先给 ModelScope；文件放在仓库的 diffusion_models / vae 子目录里，
// 下载后按这里的文件名放进 ComfyUI/models 下同名目录即可。
const SEEDVR2_REPO = 'https://www.modelscope.cn/models/Comfy-Org/SeedVR2'
const SUGGESTED_MODELS = [
    {
        name: 'seedvr2_3b_int8_convrot.safetensors',
        note: '3B int8，显存要求较低',
        download: {
            url: SEEDVR2_REPO,
            file: 'diffusion_models/seedvr2_3b_int8_convrot.safetensors',
            note: '推荐先用 3B int8（显存要求低）。7B int8 效果更好，但文件约 8.3GB、更慢也更吃显存：' +
                '同一仓库里的 diffusion_models/seedvr2_7b_int8_convrot.safetensors。',
        },
    },
    {
        name: 'seedvr2_7b_int8_convrot.safetensors',
        note: '7B int8，效果更好但更慢更吃显存',
        download: {
            url: SEEDVR2_REPO,
            file: 'diffusion_models/seedvr2_7b_int8_convrot.safetensors',
            note: '7B int8 效果更好，但文件约 8.3GB，需要更多显存和时间；显存不足时请改下载 3B int8 版。',
        },
    },
]
const SUGGESTED_VAES = [
    {
        name: 'seedvr2_ema_vae_fp16.safetensors',
        note: 'SeedVR2 配套 VAE',
        download: {
            url: SEEDVR2_REPO,
            file: 'vae/seedvr2_ema_vae_fp16.safetensors',
            note: 'SeedVR2 所有 3B / 7B 模型共用这个 VAE；仓库里也有同内容的 ema_vae_fp16.safetensors，两个文件名都可以。',
        },
    },
]

function emitProgress(onProgress, msg, data) {
    if (typeof onProgress !== 'function') return
    try {
        onProgress(Object.assign({
            callId: (msg && msg.callId) || '',
            elapsedMs: Number(data && data.elapsedMs) || 0,
        }, data))
    } catch (e) { /* 忽略 */ }
}

function dirOf(cfg, sub) {
    const comfy = I.resolveComfyDir(cfg && cfg.dir)
    return comfy ? path.join(comfy, 'models', sub) : ''
}

// 从节点 schema 里取 COMBO 的候选项（兼容旧版数组和新版 v3 options）。
async function liveCombo(cfg, nodeName, inputName) {
    let res
    try {
        res = await I.request(I.baseUrl(cfg) + '/object_info/' + encodeURIComponent(nodeName), { timeout: 10000 })
    } catch (e) {
        return null
    }
    if (!res || res.statusCode < 200 || res.statusCode >= 300) return null
    const json = I.parseJson(res.body)
    const node = json && json[nodeName]
    if (!node || !node.input) return null
    for (const group of ['required', 'optional']) {
        const v = node.input[group] && node.input[group][inputName]
        if (!Array.isArray(v)) continue
        if (Array.isArray(v[0])) return v[0].filter((n) => n && !/^put_/i.test(n))
        if ((v[0] === 'COMBO' || v[0] === 'STRING') && v[1] && Array.isArray(v[1].options)) {
            return v[1].options.filter((n) => n && !/^put_/i.test(n))
        }
    }
    return null
}

function walkFiles(root, dir, out, depth) {
    if (!dir || depth > 4) return
    let entries
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
        return
    }
    for (const ent of entries) {
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) {
            walkFiles(root, full, out, depth + 1)
            continue
        }
        if (!ent.isFile() || !/\.(safetensors|sft|ckpt|pt|pth|gguf)$/i.test(ent.name)) continue
        if (/^put_/i.test(ent.name)) continue
        out.add(path.relative(root, full).split(path.sep).join('/'))
    }
}

function scanFiles(cfg, subdirs) {
    const comfy = I.resolveComfyDir(cfg && cfg.dir)
    if (!comfy) return []
    const out = new Set()
    for (const sub of subdirs) {
        const root = path.join(comfy, 'models', sub)
        walkFiles(root, root, out, 0)
    }
    return Array.from(out).sort((a, b) => a.localeCompare(b))
}

function matchName(list, wanted) {
    if (!wanted) return ''
    return list.find((n) => n === wanted) || list.find((n) => n.toLowerCase() === wanted.toLowerCase()) || ''
}

function suggestedDownload(list, wanted) {
    const hit = list.find((m) => m.name === wanted || m.name.toLowerCase() === String(wanted || '').toLowerCase())
    return (hit && hit.download) || (list[0] && list[0].download) || null
}

function downloadWithFallbackNote(list, wanted) {
    const dl = suggestedDownload(list, wanted)
    if (!dl) return null
    const known = list.some((m) => m.name.toLowerCase() === String(wanted || '').toLowerCase())
    if (!wanted || known) return dl
    return Object.assign({}, dl, {
        note: '设置里指定的是「' + wanted + '」，它不在内置下载列表里；可以继续用已有的文件，或先下载下面的推荐模型再改选。' +
            (dl.note || ''),
    })
}

// 给界面弹框用的缺失模型清单：每条都带下载页、实际文件名和应放的相对目录。
// name 用 ComfyUI 里期望的文件名（用户已配置时就是配置值），下载文件不同时由 note 提醒改名。
function missingModelItems(model, vae, modelHit, vaeHit) {
    const items = []
    if (!model || !modelHit) {
        items.push({
            field: 'seedvrModel',
            label: 'SeedVR2 扩散模型',
            name: model || SUGGESTED_MODELS[0].name,
            folder: 'models/diffusion_models',
            download: downloadWithFallbackNote(SUGGESTED_MODELS, model),
        })
    }
    if (!vae || !vaeHit) {
        items.push({
            field: 'seedvrVae',
            label: 'SeedVR2 VAE',
            name: vae || SUGGESTED_VAES[0].name,
            folder: 'models/vae',
            download: downloadWithFallbackNote(SUGGESTED_VAES, vae),
        })
    }
    return items
}

// 纯校验：模型 / VAE 没配置或不在列表里都返回 needModel。
function validateSeedvr(cfg, models, vaes) {
    const model = String((cfg && cfg.seedvrModel) || '').trim()
    const vae = String((cfg && cfg.seedvrVae) || '').trim()
    const modelDir = dirOf(cfg, 'diffusion_models')
    const vaeDir = dirOf(cfg, 'vae')
    const modelList = Array.isArray(models) ? models.slice() : []
    const vaeList = Array.isArray(vaes) ? vaes.slice() : []
    const modelHit = matchName(modelList, model)
    const vaeHit = matchName(vaeList, vae)
    const missing = []
    if (!model) missing.push('扩散模型')
    else if (!modelHit) missing.push('扩散模型「' + model + '」')
    if (!vae) missing.push('VAE')
    else if (!vaeHit) missing.push('VAE「' + vae + '」')
    if (!missing.length) return { ok: true, model: modelHit, vae: vaeHit }

    const lines = ['「高清修复」需要 SeedVR2 模型，但' + missing.join('、') + ' 不可用。']
    if (!model || !modelHit) {
        lines.push('请把 SeedVR2 扩散模型放到 ' + modelDir +
            '（推荐 seedvr2_3b_int8_convrot.safetensors，显存紧就用它；7B 效果更好）。')
    }
    if (!vae || !vaeHit) {
        lines.push('配套 VAE 放到 ' + vaeDir + '（seedvr2_ema_vae_fp16.safetensors）。')
    }
    lines.push('放好后重启本地 AI，再到「本地 AI 设置 → 高清修复」选择模型；' +
        '也可以先改选已安装的模型。' +
        (modelList.length ? '当前扩散模型：' + modelList.join('、') + '。' : '') +
        (vaeList.length ? '当前 VAE：' + vaeList.join('、') + '。' : ''))
    return {
        ok: false,
        needModel: true,
        settingsField: 'seedvr',
        missing,
        modelDir,
        vaeDir,
        models: modelList,
        vaes: vaeList,
        suggestModels: SUGGESTED_MODELS,
        suggestVaes: SUGGESTED_VAES,
        missingModels: missingModelItems(model, vae, modelHit, vaeHit),
        err: lines.join(''),
    }
}

// 运行时读取实际列表并校验；读不到就退回扫描目录。
async function pickSeedvrModels(cfg) {
    const liveModels = await liveCombo(cfg, 'UNETLoader', 'unet_name')
    const liveVaes = await liveCombo(cfg, 'VAELoader', 'vae_name')
    const models = liveModels || scanFiles(cfg, ['diffusion_models', 'unet'])
    const vaes = liveVaes || scanFiles(cfg, ['vae'])
    return validateSeedvr(cfg, models, vaes)
}

// 尺寸计算：
//   outW/outH   = 最终交付给界面的尺寸（默认原尺寸，传 scale 时按倍率，长边最多 MAX_OUT_SIDE）
//   modelW/H    = 实际送进 SeedVR2 的尺寸（默认把输入放大 2 倍，长边最多 MODEL_MAX_SIDE）
// 模型输入比输出大，结果出来后由工作流里的 ImageScale 缩回 outW/outH。
function planSizes(srcW, srcH, scaleWanted) {
    const scale = I.clampNum(scaleWanted, 1, 4, 1)
    let outW = Math.max(16, Math.round(srcW * scale))
    let outH = Math.max(16, Math.round(srcH * scale))
    const outLong = Math.max(outW, outH)
    if (outLong > MAX_OUT_SIDE) {
        const f = MAX_OUT_SIDE / outLong
        outW = Math.max(16, Math.round(outW * f))
        outH = Math.max(16, Math.round(outH * f))
    }
    const srcLong = Math.max(srcW, srcH)
    const internal = Math.min(MODEL_UPSCALE, Math.max(1, MODEL_MAX_SIDE / srcLong))
    let modelW = Math.max(16, Math.round(srcW * internal))
    let modelH = Math.max(16, Math.round(srcH * internal))
    const modelLong = Math.max(modelW, modelH)
    if (modelLong > MAX_OUT_SIDE) {
        const f = MAX_OUT_SIDE / modelLong
        modelW = Math.max(16, Math.round(modelW * f))
        modelH = Math.max(16, Math.round(modelH * f))
    }
    // 采样 / 解码按偶数像素更干净，避免后处理裁掉 1px 造成贴回错位
    const even = (v) => Math.max(16, Math.round(v / 2) * 2)
    return {
        outW,
        outH,
        scale,
        modelW: even(modelW),
        modelH: even(modelH),
        internal: Math.round(internal * 100) / 100,
    }
}

// 单图 SeedVR2 工作流（T=1，不需要 TemporalChunk / Merge）。
// size: { srcW, srcH, outW, outH, modelW, modelH }；modelW/H 与 src 不同时插前置 ImageScale，
// outW/H 与 modelW/H 不同时在 PreviewImage 前再插一次 lanczos 缩回。
function buildWorkflow(uploaded, model, vae, size, seed) {
    const s = size || {}
    const srcW = Math.max(1, Math.round(s.srcW || s.modelW || 0))
    const srcH = Math.max(1, Math.round(s.srcH || s.modelH || 0))
    const modelW = Math.max(1, Math.round(s.modelW || s.outW || srcW))
    const modelH = Math.max(1, Math.round(s.modelH || s.outH || srcH))
    const outW = Math.max(1, Math.round(s.outW || modelW))
    const outH = Math.max(1, Math.round(s.outH || modelH))
    const needIn = modelW !== srcW || modelH !== srcH
    const source = needIn ? ['2', 0] : ['1', 0]
    const needOut = outW !== modelW || outH !== modelH
    const wf = {
        1: { class_type: 'LoadImage', inputs: { image: uploaded } },
        3: { class_type: 'UNETLoader', inputs: { unet_name: model, weight_dtype: 'default' } },
        4: { class_type: 'VAELoader', inputs: { vae_name: vae } },
        5: { class_type: 'SeedVR2Preprocess', inputs: { resized_images: source } },
        6: {
            class_type: 'VAEEncodeTiled',
            inputs: {
                pixels: ['5', 0],
                vae: ['4', 0],
                tile_size: 512,
                overlap: 128,
                temporal_size: 64,
                temporal_overlap: 8,
            },
        },
        7: {
            class_type: 'SeedVR2Conditioning',
            inputs: { model: ['3', 0], vae_conditioning: ['6', 0] },
        },
        8: {
            class_type: 'KSampler',
            inputs: {
                model: ['3', 0],
                positive: ['7', 0],
                negative: ['7', 1],
                latent_image: ['6', 0],
                seed,
                steps: 1,
                cfg: 1.0,
                sampler_name: 'euler',
                scheduler: 'simple',
                denoise: 1.0,
            },
        },
        9: {
            class_type: 'VAEDecodeTiled',
            inputs: {
                samples: ['8', 0],
                vae: ['4', 0],
                tile_size: 512,
                overlap: 128,
                temporal_size: 64,
                temporal_overlap: 8,
            },
        },
        10: {
            class_type: 'SeedVR2PostProcessing',
            inputs: {
                images: ['9', 0],
                // 参考图是「进模型前」的图，不是 SeedVR2Preprocess 补齐后的图
                original_resized_images: source,
                // wavelet：只把低频颜色对齐参考图，保留 SeedVR2 生成的高频细节。
                // lab 虽然整体饱和度最接近原图，但会把局部颜色抹平，放大后出现成片的「色块」；
                // none 保留细节但整体过饱和。wavelet 是这两者之间的官方选项。
                color_correction_method: 'wavelet',
            },
        },
        11: { class_type: 'PreviewImage', inputs: { images: ['10', 0] } },
    }
    if (needIn) {
        wf[2] = {
            class_type: 'ImageScale',
            inputs: {
                image: ['1', 0],
                upscale_method: 'lanczos',
                width: modelW,
                height: modelH,
                crop: 'disabled',
            },
        }
    }
    if (needOut) {
        wf[12] = {
            class_type: 'ImageScale',
            inputs: {
                image: ['10', 0],
                upscale_method: 'lanczos',
                width: outW,
                height: outH,
                crop: 'disabled',
            },
        }
        wf[11].inputs.images = ['12', 0]
    }
    return wf
}

function cleanupUpload(cfg, name) {
    if (!name) return
    try {
        const comfy = I.resolveComfyDir(cfg.dir)
        if (!comfy) return
        fs.unlinkSync(path.join(comfy, 'input', name.replace(/^.*[\\/]/, '')))
    } catch (e) { /* 忽略 */ }
}

// msg: { image, width, height, scale?: 2, callId?: string }
async function Run(msg, onProgress) {
    const cfg = I.readConfig()
    const started = Date.now()
    const emit = (data) => emitProgress(onProgress, msg, Object.assign({
        elapsedMs: Date.now() - started,
    }, data))

    const buf = I.toBuffer(msg && msg.image)
    const srcW = Number(msg && msg.width) | 0
    const srcH = Number(msg && msg.height) | 0
    if (!buf || !buf.length) return { ok: false, err: '高清修复参数不完整（没有图片）' }
    if (srcW < 16 || srcH < 16) return { ok: false, err: '高清修复图片尺寸异常' }
    if (buf.length > MAX_INPUT_BYTES) {
        return { ok: false, err: '图片超过 80MB，请先缩小图片或裁剪后再做高清修复' }
    }

    let uploaded = ''
    let submitted = false
    let completed = false

    try {
        let st = await I.probe(cfg)
        if (!st.ok) {
            if (!cfg.autoStart) {
                return { ok: false, err: '本地 AI 未运行，请先在「本地 AI 设置」点「启动本地 AI」' }
            }
            emit({ stage: 'starting', message: '本地 AI 未运行，正在启动 ComfyUI…' })
            const s = await I.Start()
            if (!s || !s.ok) return { ok: false, err: (s && s.err) || '启动本地 AI 失败' }
        }
        for (const node of REQUIRED_NODES) {
            if (!(await I.hasNode(cfg, node))) {
                return {
                    ok: false,
                    err: 'ComfyUI 缺少节点 ' + node + '，请更新 ComfyUI 后再试' +
                        '（高清修复需要自带的 SeedVR2 节点，v0.43 以上才有）',
                }
            }
        }
        const picked = await pickSeedvrModels(cfg)
        if (!picked.ok) return picked

        const sizes = planSizes(srcW, srcH, msg && msg.scale)
        const { outW, outH } = sizes
        const seed = Number(msg && msg.seed)
        const runSeed = isFinite(seed) && seed >= 0 ? Math.floor(seed) : Math.floor(Math.random() * 2147483647)

        emit({ stage: 'uploading', message: '正在上传图片…' })
        const stamp = Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex')
        uploaded = await I.uploadImage(cfg, buf, UPLOAD_PREFIX + stamp + '.png', I.mimeOf(buf))
        emit({ stage: 'preparing', message: '正在准备 SeedVR2…' })

        const wf = buildWorkflow(uploaded, picked.model, picked.vae, {
            srcW, srcH, outW, outH, modelW: sizes.modelW, modelH: sizes.modelH,
        }, runSeed)
        const res = await I.request(I.baseUrl(cfg) + '/prompt', {
            method: 'POST',
            timeout: 30000,
            headers: { 'Content-Type': 'application/json' },
            body: Buffer.from(JSON.stringify({
                prompt: wf,
                client_id: 'picsee-seedvr-' + crypto.randomBytes(8).toString('hex'),
            }), 'utf8'),
        })
        const json = I.parseJson(res.body)
        if (res.statusCode < 200 || res.statusCode >= 300 || !json || !json.prompt_id) {
            return { ok: false, err: I.promptError(json, res.statusCode) }
        }
        submitted = true
        const promptId = json.prompt_id
        emit({ stage: 'queued', taskStatus: 'PENDING', message: '已排队…' })

        const deadline = Date.now() + RUN_TIMEOUT_MS
        let entry = null
        let lastError = ''
        let lastStage = ''
        while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
            let hres
            try {
                hres = await I.request(I.baseUrl(cfg) + '/history/' + encodeURIComponent(promptId), { timeout: 10000 })
            } catch (e) {
                lastError = (e && e.message) || String(e)
                continue
            }
            const hj = I.parseJson(hres.body)
            const hit = hj && hj[promptId]
            if (hit) {
                if (hit.status && hit.status.status_str === 'error') {
                    const msgs = Array.isArray(hit.status.messages) ? hit.status.messages : []
                    const detail = msgs.map((m) => {
                        if (Array.isArray(m) && m[1] && m[1].message) return m[1].message
                        return ''
                    }).filter(Boolean).join('；')
                    completed = true
                    return {
                        ok: false,
                        err: 'ComfyUI 高清修复失败' + (detail ? '：' + detail : '') + '\n' + I.logTail(2000),
                    }
                }
                const images = I.collectImages(hit.outputs)
                if (images.length) {
                    entry = images[images.length - 1]
                    break
                }
            }
            const qs = await I.queueState(cfg, promptId)
            if (qs && qs !== lastStage) {
                lastStage = qs
                emit({
                    stage: qs === 'running' ? 'running' : 'queued',
                    taskStatus: qs === 'running' ? 'RUNNING' : 'PENDING',
                    message: qs === 'running' ? 'SeedVR2 正在修复…' : '已排队…',
                })
            }
        }
        if (!entry) {
            return {
                ok: false,
                err: 'ComfyUI 高清修复超时（' + Math.round(RUN_TIMEOUT_MS / 1000) + ' 秒）' +
                    (lastError ? '：' + lastError : '') + '\n' + I.logTail(2000),
            }
        }

        emit({ stage: 'downloading', message: '正在下载修复结果…' })
        const q = '?filename=' + encodeURIComponent(entry.filename) +
            '&subfolder=' + encodeURIComponent(entry.subfolder || '') +
            '&type=' + encodeURIComponent(entry.type || 'temp')
        const img = await I.request(I.baseUrl(cfg) + '/view' + q, { timeout: 180000 })
        if (img.statusCode < 200 || img.statusCode >= 300) {
            return { ok: false, err: '下载 ComfyUI 高清修复结果失败（HTTP ' + img.statusCode + '）' }
        }
        const mime = String(img.headers['content-type'] || 'image/png').split(';')[0]
        if ((entry.type || 'temp') === 'temp') {
            I.trackTempOutput(I.resolveComfyDir(cfg.dir), entry)
        }
        completed = true
        let outSize = { width: outW, height: outH }
        try {
            const ni = nativeImage.createFromBuffer(Buffer.from(img.body))
            const sz = ni.isEmpty() ? null : ni.getSize()
            if (sz && sz.width && sz.height) outSize = sz
        } catch (e) { /* 解码失败时退回请求尺寸 */ }
        emit({ stage: 'done', elapsedMs: Date.now() - started })

        return {
            ok: true,
            image: img.body,
            mime,
            width: outSize.width,
            height: outSize.height,
            stats: {
                elapsedMs: Date.now() - started,
                model: picked.model,
                vae: picked.vae,
                scale: Math.round((outSize.width / srcW) * 100) / 100,
                internal: sizes.internal,
                modelWidth: sizes.modelW,
                modelHeight: sizes.modelH,
                seed: runSeed,
            },
        }
    } catch (e) {
        const err = (e && e.message) || String(e)
        emit({ stage: 'error', err })
        return { ok: false, err }
    } finally {
        if (!submitted || completed) cleanupUpload(cfg, uploaded)
    }
}

module.exports = {
    Run,
    planSizes,
    buildWorkflow,
    validateSeedvr,
    pickSeedvrModels,
    SUGGESTED_MODELS,
    SUGGESTED_VAES,
}
