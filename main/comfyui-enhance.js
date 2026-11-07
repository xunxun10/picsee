// 内容填充的「放大」（本地 ComfyUI）。
//
// 与 comfyui.js 的局部重绘分开维护：这里只负责把一张完整图片交给 ComfyUI 的放大模型，
// 输出 2 倍尺寸的整图。高清修复 保持原尺寸、不经过这里的放大步骤，所以本文件只有一条放大工作流：
//
//   LoadImage -> ImageScale(必要时先缩小，控制 4x 中间图的内存)
//             -> UpscaleModelLoader + ImageUpscaleWithModel(4x)
//             -> ImageScale(缩到目标 2x) -> PreviewImage
//
// 4x / 2x 模型的中间图会先按 MAX_INTERMEDIATE_SIDE 限制输入；换算到目标 2x 后仍尽量保留
// 原始细节（中间图上限 = 2 倍输出上限，<=4096 的源图不会被预缩）。输出尺寸上限
// MAX_OUT_SIDE，避免 8K 以上的图把渲染端的画布撑爆。
'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { nativeImage } = require('electron')

const Comfy = require('./comfyui')
const I = Comfy.__internals

const UPLOAD_PREFIX = 'picsee_upscale_'
const POLL_INTERVAL_MS = 700
// 大图 4x 很慢：3072×2304 源图（中间图 12288 长边）在 2080S 上约 4 分钟，
// 4096×3072（中间图 16384）更久，所以超时放宽到 15 分钟。
const RUN_TIMEOUT_MS = 900000
// 4x 中间图的上限（长边）。
// 这不是模型限制：ESRGAN / SwinIR 是全卷积的，ComfyUI 的 ImageUpscaleWithModel 内部
// 已经按 512px 分块（32px 重叠、显存不足时自动减半），任意尺寸都能跑。
// 这里限制的是「整张 4x 中间图」要占的内存：ComfyUI 默认把结果放在 CPU（float32），
// 长边 16384 的 4:3 图约 2.4GB，再大在 16G 内存的机器上会开始吃紧。
// 16384 正好是输出上限 8192 的 2 倍，即最多做 2 倍超采样：
//   - 源图长边 <= 4096 时，4x 中间图 <= 16384，不预缩，能得到精确 2 倍输出；
//   - 源图长边 > 4096 时输出本来就会被 MAX_OUT_SIDE 收回，先把输入缩到 4096 长边，
//     中间图仍是 16384，细节损失可以忽略，也避免几十 GB 级的中间张量。
const MAX_INTERMEDIATE_SIDE = 16384
// 输出长边上限：2x 后仍超过 8192 时按比例收回来，避免 1 亿像素级别的画布。
const MAX_OUT_SIDE = 8192
const MAX_INPUT_BYTES = 80 * 1024 * 1024

function emitProgress(onProgress, msg, data) {
    if (typeof onProgress !== 'function') return
    try {
        onProgress(Object.assign({
            callId: (msg && msg.callId) || '',
            elapsedMs: Number(data && data.elapsedMs) || 0,
        }, data))
    } catch (e) { /* 忽略 */ }
}

// 放大模型只按 comfyui.json 里的 upscaleModel 来（设置面板「放大模型」）。
// 不再自动挑模型：没配置、或配置的模型不在 ComfyUI 的列表里，都直接返回 needModel，
// 由渲染端提示安装 / 打开设置，避免用户以为在用自己的模型、实际跑的是别的。
const UPSCALE_EXTS = /\.(pth|pt|safetensors|ckpt|bin)$/i
// 下载信息会显示在「缺少模型」弹框里。RealESRGAN 的官方发布文件名是
// RealESRGAN_x2plus.pth，而程序默认建议名是 RealESRGAN_x2.pth，所以用 note 提醒改名。
const SUGGESTED_MODELS = [
    {
        name: 'RealESRGAN_x2.pth',
        note: '通用首选，原生 2 倍，BSD-3 许可，可商用',
        download: {
            url: 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.1/RealESRGAN_x2plus.pth',
            file: 'RealESRGAN_x2plus.pth',
            note: '官方发布文件名是 RealESRGAN_x2plus.pth，下载后改名为 RealESRGAN_x2.pth，或在「本地 AI 设置 → 放大模型」里填写实际文件名。',
        },
    },
    {
        name: 'SwinIR_4x.pth',
        note: '文字 / 线稿首选（4 倍生成再缩回 2 倍）',
        download: {
            url: 'https://huggingface.co/LykosAI/Upscalers/resolve/main/SwinIR/SwinIR_4x.pth',
            file: 'SwinIR_4x.pth',
            note: 'SwinIR 官方发布未提供国内镜像，这个文件在 Hugging Face；下载后保持文件名不变即可。',
        },
    },
    {
        name: 'ESRGAN_4x.pth',
        note: '干净原图（无压缩痕迹）细节最好；压缩图上会放大色块',
        download: {
            url: 'https://huggingface.co/fofr/comfyui/resolve/main/upscale_models/ESRGAN_4x.pth',
            file: 'ESRGAN_4x.pth',
        },
    },
    {
        name: 'RealESRGAN_x4plus_anime_6B.pth',
        note: '二次元专用（4 倍生成再缩回 2 倍），BSD-3 许可',
        download: {
            url: 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.2.4/RealESRGAN_x4plus_anime_6B.pth',
            file: 'RealESRGAN_x4plus_anime_6B.pth',
        },
    },
]

function suggestedDownload(name) {
    const wanted = String(name || '').toLowerCase()
    const hit = SUGGESTED_MODELS.find((m) => m.name.toLowerCase() === wanted)
    return (hit && hit.download) || SUGGESTED_MODELS[0].download
}

// 界面弹框用：一条「放大模型」缺失记录，带下载页 / 文件名 / 相对目录。
function missingUpscaleModels(wanted, choices) {
    const dl = suggestedDownload(wanted)
    const known = !wanted || SUGGESTED_MODELS.some((m) => m.name.toLowerCase() === String(wanted).toLowerCase())
    const notes = []
    if (!known) {
        notes.push('设置里指定的是「' + wanted + '」，它不在内置下载列表里；可以继续用已有的文件，或先下载下面的通用模型再改选。')
    }
    if (dl.note) notes.push(dl.note)
    if (Array.isArray(choices) && choices.length) {
        notes.push('当前模型目录里已经找到：' + choices.slice(0, 12).join('、') + '。')
    }
    return [{
        field: 'upscaleModel',
        label: '放大模型',
        name: wanted || SUGGESTED_MODELS[0].name,
        folder: 'models/upscale_models',
        download: Object.assign({}, dl, { note: notes.join('') }),
    }]
}

function upscaleDirOf(cfg) {
    const comfy = I.resolveComfyDir(cfg && cfg.dir)
    return comfy ? path.join(comfy, 'models', 'upscale_models') : ''
}

// 递归扫描目录，模型名按 ComfyUI 的习惯用「子目录/文件名」。
function walkModels(root, dir, out, depth) {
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
            walkModels(root, full, out, depth + 1)
            continue
        }
        if (!ent.isFile() || !UPSCALE_EXTS.test(ent.name)) continue
        if (/^put_/i.test(ent.name)) continue
        out.add(path.relative(root, full).split(path.sep).join('/'))
    }
}

function resolveModelPath(comfy, base, p) {
    const v = String(p || '').replace(/%([^%]+)%/g, (m, k) => process.env[k] || m)
    if (!v) return ''
    if (path.isAbsolute(v)) return v
    // base_path 可能是相对路径：按 ComfyUI 目录解析，避免跟着软件的工作目录跑
    const b = base ? (path.isAbsolute(base) ? base : path.resolve(comfy || '.', base)) : (comfy || '.')
    return path.resolve(b, v)
}

// 从 extra_model_paths.yaml 里找 upscale_models 指向的目录（WebUI 共享模型库）。
// 只认这个文件里最常见的 YAML 写法，解析失败就当作没有额外目录。
function extraUpscaleDirs(comfy) {
    const dirs = []
    let text = ''
    try {
        text = fs.readFileSync(path.join(comfy, 'extra_model_paths.yaml'), 'utf8')
    } catch (e) {
        return dirs
    }
    let base = ''
    let collecting = false
    let collectIndent = -1
    for (const raw of text.split(/\r?\n/)) {
        if (!raw.trim() || /^\s*#/.test(raw)) continue
        const indent = raw.length - raw.replace(/^\s+/, '').length
        const line = raw.trim()
        const bp = /^base_path:\s*(.+)$/i.exec(line)
        if (bp) {
            base = bp[1].trim().replace(/^['"]|['"]$/g, '')
            continue
        }
        const up = /^upscale_models:\s*(.*)$/i.exec(line)
        if (up) {
            const inline = up[1].trim()
            if (inline && inline !== '|' && inline !== '>') {
                dirs.push(resolveModelPath(comfy, base, inline.replace(/^-\s*/, '')))
                collecting = false
            } else {
                collecting = true
                collectIndent = indent
            }
            continue
        }
        if (!collecting) continue
        if (indent <= collectIndent) {
            collecting = false
            continue
        }
        const p = line.replace(/^-\s*/, '').replace(/^['"]|['"]$/g, '')
        if (p && !/^[a-z_]+:\s/i.test(p)) dirs.push(resolveModelPath(comfy, base, p))
    }
    return dirs.filter(Boolean)
}

// ComfyUI 没运行时（或节点不可用）的兜底：直接扫本地模型目录。
function scanUpscaleModels(cfg) {
    const comfy = I.resolveComfyDir(cfg && cfg.dir)
    if (!comfy) return []
    const out = new Set()
    const roots = [path.join(comfy, 'models', 'upscale_models')].concat(extraUpscaleDirs(comfy))
    for (const root of roots) walkModels(root, root, out, 0)
    return Array.from(out).sort((a, b) => a.localeCompare(b))
}

// 从 ComfyUI 的 UpscaleModelLoader 节点取实际可用的模型列表。
// 返回数组表示成功（可能为空），null 表示读不到（服务没起来 / 节点缺失）。
async function liveUpscaleChoices(cfg) {
    let res
    try {
        res = await I.request(I.baseUrl(cfg) + '/object_info/UpscaleModelLoader', { timeout: 10000 })
    } catch (e) {
        return null
    }
    if (!res || res.statusCode < 200 || res.statusCode >= 300) return null
    const json = I.parseJson(res.body)
    const node = json && json.UpscaleModelLoader
    let choices = null
    if (node && node.input) {
        for (const group of ['required', 'optional']) {
            const v = node.input[group] && node.input[group].model_name
            if (!Array.isArray(v)) continue
            // 旧版 ComfyUI: [["a.pth", "b.pth"]]
            // 新版 v3 schema: ["COMBO", { options: ["a.pth", ...] }]
            if (Array.isArray(v[0])) { choices = v[0]; break }
            if (v[0] === 'COMBO' && v[1] && Array.isArray(v[1].options)) { choices = v[1].options; break }
            if (v[0] === 'STRING' && v[1] && Array.isArray(v[1].options)) { choices = v[1].options; break }
        }
    }
    if (!choices) return null
    return choices.filter((n) => n && !/^put_/i.test(n))
}

// 纯校验：配置为空 -> 提示先选；配置了但不在列表里 -> 提示安装。
// 抽出来方便单测，也保证「读列表」和「校验」用同一套规则。
function validateUpscaleModel(cfg, choices) {
    const wanted = String((cfg && cfg.upscaleModel) || '').trim()
    const dir = upscaleDirOf(cfg)
    const list = Array.isArray(choices) ? choices.slice() : []
    const listText = list.length ? '当前可用：' + list.join('、') : ''
    if (!wanted) {
        return {
            ok: false,
            needModel: true,
            missing: '',
            upscaleDir: dir,
            available: list,
            suggest: SUGGESTED_MODELS,
            missingModels: missingUpscaleModels('', list),
            err: '还没有指定放大模型。「放大」只使用设置（或第三行「放大策略」）里指定的那个模型：' +
                '请打开「本地 AI 设置 → 放大模型」选择一个，或直接点「通用 / 文字线稿 / 干净原图 / 二次元」策略。' +
                (listText || '当前模型目录里还没有放大模型，可以先把 RealESRGAN_x2.pth（通用）放到 ' + dir + '。'),
        }
    }
    const exact = list.find((n) => n === wanted)
    const loose = exact || list.find((n) => n.toLowerCase() === wanted.toLowerCase())
    if (!loose) {
        return {
            ok: false,
            needModel: true,
            missing: wanted,
            upscaleDir: dir,
            available: list,
            suggest: SUGGESTED_MODELS,
            missingModels: missingUpscaleModels(wanted, list),
            err: '没有找到设置里指定的放大模型「' + wanted + '」。' +
                '请把它放到 ' + dir + '（或 extra_model_paths.yaml 里 upscale_models 指向的目录），' +
                '重启本地 AI 后再试；也可以到「本地 AI 设置 → 放大模型」改选一个已安装的模型。' +
                (listText || ''),
        }
    }
    return { ok: true, name: loose, available: list }
}

// 运行时读取实际模型列表并校验配置；列表读不到时退回扫描目录。
async function pickUpscaleModel(cfg) {
    const live = await liveUpscaleChoices(cfg)
    if (Array.isArray(live)) return validateUpscaleModel(cfg, live)
    const scanned = scanUpscaleModels(cfg)
    if (scanned.length) return validateUpscaleModel(cfg, scanned)
    return {
        ok: false,
        needModel: true,
        missing: String((cfg && cfg.upscaleModel) || '').trim(),
        upscaleDir: upscaleDirOf(cfg),
        available: [],
        suggest: SUGGESTED_MODELS,
        missingModels: missingUpscaleModels(String((cfg && cfg.upscaleModel) || '').trim(), []),
        err: 'ComfyUI 没有返回放大模型列表，请确认 UpscaleModelLoader 节点可用；' +
            '或把 RealESRGAN_x2.pth（通用）/ SwinIR_4x.pth（文字线稿）/ RealESRGAN_x4plus_anime_6B.pth（二次元）放到 ' + upscaleDirOf(cfg) + ' 后重启本地 AI。',
    }
}

// 设置面板用：优先读 ComfyUI 的实时列表（含 extra_model_paths），读不到再扫本地目录。
async function ListModels() {
    const cfg = I.readConfig()
    let models = []
    let live = false
    try {
        const st = await I.probe(cfg)
        if (st && st.ok) {
            const list = await liveUpscaleChoices(cfg)
            if (list) {
                models = list
                live = true
            }
        }
    } catch (e) { /* 忽略，退回扫描 */ }
    if (!models.length) {
        models = scanUpscaleModels(cfg)
        live = false
    }
    return {
        ok: true,
        models,
        live,
        dir: upscaleDirOf(cfg),
        configured: String((cfg && cfg.upscaleModel) || '').trim(),
    }
}

function cleanupUpload(cfg, name) {
    if (!name) return
    try {
        const comfy = I.resolveComfyDir(cfg.dir)
        if (!comfy) return
        fs.unlinkSync(path.join(comfy, 'input', name.replace(/^.*[\\/]/, '')))
    } catch (e) { /* 忽略 */ }
}

// 放大模型的倍率：从文件名判断（RealESRGAN_x2 -> 2，4x_NMKD -> 4，默认按 4）。
function modelScaleOf(name) {
    const n = String(name || '')
    if (/(^|[_\-\s])x?8(x|[_\-\s.]|$)/i.test(n) && !/4x|x4/i.test(n)) return 8
    if (/(^|[_\-\s])x?2(x|[_\-\s.]|$)/i.test(n) && !/4x|x4/i.test(n)) return 2
    return 4
}

// ===== 尺寸与工作流（纯函数，方便单独测试） =====
// 目标 2x；放大模型的中间图按 MAX_INTERMEDIATE_SIDE 限制输入（16384 = 2 × 输出上限，
// 源图长边 <=4096 时 4x 不预缩），输出长边再按 MAX_OUT_SIDE 收回。
function planSizes(srcW, srcH, scaleWanted, modelScale) {
    const scale = I.clampNum(scaleWanted, 1, 4, 2)
    const up = modelScale === 2 || modelScale === 8 ? modelScale : 4
    let outW = Math.max(16, Math.round(srcW * scale))
    let outH = Math.max(16, Math.round(srcH * scale))
    const outLong = Math.max(outW, outH)
    if (outLong > MAX_OUT_SIDE) {
        const f = MAX_OUT_SIDE / outLong
        outW = Math.max(16, Math.round(outW * f))
        outH = Math.max(16, Math.round(outH * f))
    }
    const srcLong = Math.max(srcW, srcH)
    let preFactor = 1
    if (srcLong * up > MAX_INTERMEDIATE_SIDE) preFactor = MAX_INTERMEDIATE_SIDE / (srcLong * up)
    // 模型放大之后不能比目标还小，否则 ImageScale 会再拉一次，等于白放大
    const minFactor = Math.min(1, Math.max(outW, outH) / (up * srcLong))
    if (preFactor < minFactor) preFactor = minFactor
    preFactor = Math.max(0.01, Math.min(1, preFactor))
    return {
        outW, outH,
        preW: Math.max(16, Math.round(srcW * preFactor)),
        preH: Math.max(16, Math.round(srcH * preFactor)),
        preFactor,
        scale,
        modelScale: up,
    }
}

function buildWorkflow(uploaded, modelName, sizes) {
    const wf = {
        1: { class_type: 'LoadImage', inputs: { image: uploaded } },
        2: { class_type: 'UpscaleModelLoader', inputs: { model_name: modelName } },
        3: {
            class_type: 'ImageUpscaleWithModel',
            inputs: {
                upscale_model: ['2', 0],
                image: sizes.needsPre ? ['4', 0] : ['1', 0],
            },
        },
        5: {
            class_type: 'ImageScale',
            inputs: {
                image: ['3', 0],
                upscale_method: 'lanczos',
                width: sizes.outW,
                height: sizes.outH,
                crop: 'disabled',
            },
        },
        6: { class_type: 'PreviewImage', inputs: { images: ['5', 0] } },
    }
    if (sizes.needsPre) {
        wf[4] = {
            class_type: 'ImageScale',
            inputs: {
                image: ['1', 0],
                upscale_method: 'lanczos',
                width: sizes.preW,
                height: sizes.preH,
                crop: 'disabled',
            },
        }
    }
    return wf
}

// msg: { image: 图片字节, width, height, scale?: 2, callId?: string }
// 返回：{ ok, image, mime, width, height, stats: { elapsedMs, model, scale } }
async function Run(msg, onProgress) {
    const cfg = I.readConfig()
    const started = Date.now()
    const emit = (data) => emitProgress(onProgress, msg, Object.assign({
        elapsedMs: Date.now() - started,
    }, data))

    const buf = I.toBuffer(msg && msg.image)
    const srcW = Number(msg && msg.width) | 0
    const srcH = Number(msg && msg.height) | 0
    if (!buf || !buf.length) return { ok: false, err: '放大参数不完整（没有图片）' }
    if (srcW < 16 || srcH < 16) return { ok: false, err: '放大图片尺寸异常' }
    if (buf.length > MAX_INPUT_BYTES) {
        return { ok: false, err: '图片超过 80MB，请先缩小图片或裁剪后再放大' }
    }

    let uploaded = ''
    let submitted = false
    let completed = false

    try {
        // 1) 服务和放大模型
        let st = await I.probe(cfg)
        if (!st.ok) {
            if (!cfg.autoStart) {
                return { ok: false, err: '本地 AI 未运行，请先在「本地 AI 设置」点「启动本地 AI」' }
            }
            emit({ stage: 'starting', message: '本地 AI 未运行，正在启动 ComfyUI…' })
            const s = await I.Start()
            if (!s || !s.ok) return { ok: false, err: (s && s.err) || '启动本地 AI 失败' }
        }
        for (const node of ['UpscaleModelLoader', 'ImageUpscaleWithModel', 'ImageScale', 'PreviewImage']) {
            if (!(await I.hasNode(cfg, node))) {
                return {
                    ok: false,
                    err: 'ComfyUI 缺少节点 ' + node + '，请更新 ComfyUI 后再试（放大需要自带的放大模型节点）',
                }
            }
        }
        // 放大模型只按设置里指定的来：没配置或没安装时直接返回 needModel，
        // 不再自动换用别的模型。
        const model = await pickUpscaleModel(cfg)
        if (!model.ok) return model
        const modelScale = modelScaleOf(model.name)

        // 2) 目标尺寸：2x，长边不超过 MAX_OUT_SIDE；3) 4x 模型的输入按中间图上限预缩。
        const sizes = planSizes(srcW, srcH, msg && msg.scale, modelScale)
        const { outW, outH, preW, preH } = sizes
        const preFactor = sizes.preFactor

        // 4) 上传原图（PNG 优先：放大前不再引入 JPEG 压缩痕迹）
        emit({ stage: 'uploading', message: '正在上传图片…' })
        const stamp = Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex')
        uploaded = await I.uploadImage(cfg, buf, UPLOAD_PREFIX + stamp + '.png', I.mimeOf(buf))
        emit({ stage: 'preparing', message: '已上传，正在准备放大模型…' })

        const wf = buildWorkflow(uploaded, model.name, {
            outW, outH, preW, preH,
            needsPre: preW !== srcW || preH !== srcH,
        })

        // 5) 提交并轮询
        const res = await I.request(I.baseUrl(cfg) + '/prompt', {
            method: 'POST',
            timeout: 30000,
            headers: { 'Content-Type': 'application/json' },
            body: Buffer.from(JSON.stringify({
                prompt: wf,
                client_id: 'picsee-upscale-' + crypto.randomBytes(8).toString('hex'),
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
                        err: 'ComfyUI 放大失败' + (detail ? '：' + detail : '') + '\n' + I.logTail(2000),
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
                    message: qs === 'running' ? '正在放大…' : '已排队…',
                })
            }
        }
        if (!entry) {
            return {
                ok: false,
                err: 'ComfyUI 放大超时（' + Math.round(RUN_TIMEOUT_MS / 1000) + ' 秒）' +
                    (lastError ? '：' + lastError : '') + '\n' + I.logTail(2000),
            }
        }

        // 6) 下载结果
        emit({ stage: 'downloading', message: '正在下载放大结果…' })
        const q = '?filename=' + encodeURIComponent(entry.filename) +
            '&subfolder=' + encodeURIComponent(entry.subfolder || '') +
            '&type=' + encodeURIComponent(entry.type || 'temp')
        const img = await I.request(I.baseUrl(cfg) + '/view' + q, { timeout: 120000 })
        if (img.statusCode < 200 || img.statusCode >= 300) {
            return { ok: false, err: '下载 ComfyUI 放大结果失败（HTTP ' + img.statusCode + '）' }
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
                model: model.name,
                scale: Math.round((outSize.width / srcW) * 100) / 100,
                preScale: Math.round(preFactor * 1000) / 1000,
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
    ListModels,
    pickUpscaleModel,
    validateUpscaleModel,
    scanUpscaleModels,
    planSizes,
    buildWorkflow,
    modelScaleOf,
    SUGGESTED_MODELS,
}
