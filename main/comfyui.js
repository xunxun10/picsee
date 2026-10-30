// 本地 AI 填充（主进程）：调用本机 ComfyUI 做局部重绘。
// 目前内置 Flux Fill 和 Qwen-Image 2.1 两套方案；SD / SDXL Inpainting 的工作流代码保留，
// 但不再作为内置方案暴露（没有对应 checkpoint 的用户容易误选）。
//
// 与云端「AI 填充」的区别：
//   - 图片、遮罩、提示词都只在本机流转，不上传任何服务器，也不产生按张费用；
//   - 需要本机安装 ComfyUI 和 Flux Fill 相关模型（默认适配绘世整合包目录结构）；
//   - 首次启动 / 生成要加载插件和十几 GB 模型，可能等待 1~5 分钟，之后会快很多；
//   - 可以在软件里直接启动 / 停止 ComfyUI（只管理由本软件启动的进程）。
//
// 调用流程（ComfyUI HTTP API）：
//   1. POST /upload/image 上传 ROI 原图（JPEG）和遮罩（PNG，黑白 / 灰度）
//   2. POST /prompt 提交 Flux Fill 工作流，得到 prompt_id
//   3. 轮询 GET /history/{prompt_id}，完成后从 outputs 里取预览图
//   4. GET /view 下载结果图片，把二进制交给渲染进程贴回 ROI
//   5. 上传的 ROI / 遮罩用完即删；结果图保留在 ComfyUI 的 temp 目录供网页端 history 预览，
//      只保留最近 2 天，每次启动软件时清理一次（记录在应用数据目录 comfyui-temp.json）
//
// 配置保存在应用数据目录的 comfyui.json；ComfyUI 日志在 comfyui.log。
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawn, execFileSync } = require('child_process')
const { app, net, shell } = require('electron')

const CONFIG_FILE = 'comfyui.json'
const LOG_FILE = 'comfyui.log'
const PID_FILE = 'comfyui.pid'
const LAUNCH_SCRIPT = 'comfyui-launch.py'
// 记录本软件写到 ComfyUI temp 的结果图，用于按保留期清理
const TEMP_INDEX_FILE = 'comfyui-temp.json'
const DEFAULT_URL = 'http://127.0.0.1:8188'
const DEFAULT_UNET = 'flux1-fill-dev-fp8.safetensors'
const DEFAULT_CLIP_L = 'clip_l.safetensors'
const DEFAULT_T5 = 't5xxl_fp8_e4m3fn.safetensors'
const DEFAULT_VAE = 'ae.safetensors'
// Qwen-Image 2.1：扩散模型、Qwen3-VL 文本编码器、VAE 分开下载（默认用 int8，显存占用更低）
const DEFAULT_QWEN_UNET = 'qwen_image_2.1_int8_convrot.safetensors'
const DEFAULT_QWEN_CLIP = 'qwen3vl_8b_int8_convrot.safetensors'
const DEFAULT_QWEN_VAE = 'qwen_image_2.1_vae_bf16.safetensors'
const DEFAULT_PROMPT = 'Continue the surrounding background texture, matching the material, color and lighting. No people, faces, logos, emblems, text, symbols, holes, windows, scenes, dark shadows or vignette.'
const WEIGHT_DTYPES = ['default', 'fp8_e4m3fn', 'fp8_e4m3fn_fast', 'fp8_e5m2']
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_PROMPT_LEN = 1500
const UPLOAD_PREFIX = 'picsee_inpaint_'
const PROBE_TIMEOUT_MS = 2500
const START_TIMEOUT_MS = 300000
const RUN_TIMEOUT_MS = 900000
const POLL_INTERVAL_MS = 1000
// 结果图保留在 ComfyUI 的 temp 目录供 history 预览，只保留最近 2 天
const TEMP_KEEP_MS = 2 * 24 * 60 * 60 * 1000

// ===== 各模型的提示词写法（只读配置，随模型架构切换） =====
// Flux / SD 是「补全」模型，要写正向内容描述；Qwen-Image 2.1 是「编辑」模型，直接写要做的编辑即可，
// 不再套固定句式——编辑模型按指令改整块 ROI，套模板反而会削弱指令本身。
// 界面只读展示 placeholder / title / note。
// check: 'content' 仍按「有没有写具体内容」检查；'none' 表示不检查。
const PROMPT_SPECS = {
    flux: {
        default: '',
        placeholder: '正向提示词：这里应该是什么，例如 red brick wall with mortar lines',
        title: 'ComfyUI 用正向提示词：描述该位置应有的内容，例如 red brick wall / green grass / blue sky。不要写 remove the ball / 去掉球 这类动作，也不要只写 clean background——Flux 不会自己推断背景，容易生成人物、图案或色块。中英文都可以填，但 Flux 对英文更敏感，英文效果通常更稳。如果画面是满屏平铺的重复水印，最好一次把所有水印都涂进遮罩再应用：只涂其中一处时，Flux 会把周围的重复水印当成纹理延续进洞里',
        check: 'content',
        note: 'Flux Fill 的提示词要写「正向内容」：直接描述这里应该是什么（red brick wall / green grass），不要写 remove / 去掉 这类动作。满屏重复水印请一次把所有水印都涂进遮罩再应用，只涂一处时模型容易把周围的水印延续进洞里。',
    },
    sd: {
        default: '',
        placeholder: '正向提示词：这里应该是什么，例如 red brick wall with mortar lines',
        title: 'SD / SDXL Inpainting 同样用正向提示词：描述该位置应有的内容，例如 red brick wall / green grass / blue sky。不要写 remove the ball / 去掉球 这类动作，也不要只写 clean background，否则模型会自由发挥。英文效果通常更稳',
        check: 'content',
        note: 'SD / SDXL Inpainting 的提示词要写「正向内容」：直接描述这里应该是什么，不要写 remove / 去掉。',
    },
    qwen: {
        default: '',
        placeholder: '可以写动作：remove the watermark / 去掉水印；也可以写这里应该是什么：red brick wall',
        title: 'Qwen-Image 2.1 是编辑模型，直接写要做的修改或该处应有的内容即可，例如 remove the watermark / 去掉水印 / 去掉红色小球 / red brick wall / green grass / blue sky；中英文都可以。模型会重绘整块 ROI，软件只把遮罩内（外扩 3px）的像素贴回原图，遮罩外保持不变',
        check: 'none',
        note: 'Qwen-Image 2.1 是编辑模型：直接写动作或内容，软件不会改写成固定句式。模型会重绘整块 ROI，最终只贴回遮罩内的像素；CFG 低于 3 时提示词几乎不生效（推荐 4）。',
    },
}

function promptSpecOf(arch) {
    return PROMPT_SPECS[arch] || PROMPT_SPECS.flux
}

// Qwen 是编辑模型，用户写什么就交什么；留空时给一句通用的去除指令（否则模型没有指令可用）。
const QWEN_DEFAULT_PROMPT = 'Remove the object or watermark and fill the area with the surrounding background'
function qwenPromptText(prompt) {
    return (String(prompt || '').trim() || QWEN_DEFAULT_PROMPT).slice(0, MAX_PROMPT_LEN)
}


// ComfyUI 目录在不同电脑上不一样，默认留空，由用户在「本地 AI 设置」里选择后保存。
const DEFAULT_DIR = ''

function configPath() {
    return path.join(app.getPath('userData'), CONFIG_FILE)
}
function logPath() {
    return path.join(app.getPath('userData'), LOG_FILE)
}
function pidPath() {
    return path.join(app.getPath('userData'), PID_FILE)
}
function tempIndexPath() {
    return path.join(app.getPath('userData'), TEMP_INDEX_FILE)
}

// ===== ComfyUI temp 结果图：保留 2 天供 history 预览 =====
// 只记录本软件生成并下载过的输出，清理时也只删这些文件，不碰 ComfyUI 自己 / 其它工具的临时图。
// 清理只在每次启动软件时做一次，不做定时任务。
function readTempIndex() {
    try {
        const list = JSON.parse(fs.readFileSync(tempIndexPath(), 'utf8') || '[]')
        if (!Array.isArray(list)) return []
        return list.filter((x) => x && typeof x.filename === 'string' && x.filename)
    } catch (e) {
        return []
    }
}

function writeTempIndex(list) {
    try {
        fs.writeFileSync(tempIndexPath(), JSON.stringify(list), 'utf8')
    } catch (e) { /* 忽略 */ }
}

// 拼接 temp 下的文件路径，拒绝跳出 temp 目录的 subfolder
function tempOutputPath(comfy, item) {
    const dir = path.resolve(comfy, 'temp')
    const p = path.resolve(dir, String(item.subfolder || ''), String(item.filename))
    return p.startsWith(dir + path.sep) ? p : ''
}

// 清掉超过保留期的结果图；文件可能已被 ComfyUI 或用户手动删除，忽略即可。
// 每条记录都带写入时的 ComfyUI 目录，换目录后不会误删新目录里的同名文件。
function pruneTempOutputs() {
    const list = readTempIndex()
    if (!list.length) return
    const now = Date.now()
    const keep = []
    for (const item of list) {
        const t = Number(item.time) || 0
        if (t && now - t < TEMP_KEEP_MS) {
            keep.push(item)
            continue
        }
        // 旧记录没有目录信息时不猜路径，只丢掉记录
        if (!item.dir) continue
        const p = tempOutputPath(item.dir, item)
        if (p) {
            try { fs.unlinkSync(p) } catch (e) { /* 已不存在 */ }
        }
    }
    writeTempIndex(keep)
}

// 下载成功后记下输出；下次检查时按保留期清理
function trackTempOutput(comfy, entry) {
    if (!comfy || !entry || !entry.filename) return
    const dir = path.resolve(comfy)
    const subfolder = entry.subfolder || ''
    const list = readTempIndex().filter((x) => !(x.filename === entry.filename && (x.subfolder || '') === subfolder && x.dir === dir))
    list.push({ filename: entry.filename, subfolder, dir, time: Date.now() })
    writeTempIndex(list)
}


function readRaw() {
    try {
        const o = JSON.parse(fs.readFileSync(configPath(), 'utf8') || '{}')
        return o && typeof o === 'object' ? o : {}
    } catch (e) {
        return {}
    }
}

function writeRaw(o) {
    const file = configPath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(o, null, 2), { mode: 0o600 })
}

function clampInt(v, lo, hi, def) {
    const n = Math.round(Number(v))
    return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def
}
function clampNum(v, lo, hi, def) {
    const n = Number(v)
    return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def
}
function str(v, def, max) {
    const s = String(v == null ? '' : v).trim()
    return (s || def).slice(0, max || 500)
}

// ComfyUI 的目录允许填整合包根目录（下面有 ComfyUI/main.py），也允许直接填 ComfyUI 目录。
function resolveComfyDir(dir) {
    const root = String(dir || '').trim()
    if (!root) return ''
    const nested = path.join(root, 'ComfyUI')
    if (fs.existsSync(path.join(nested, 'main.py'))) return nested
    if (fs.existsSync(path.join(root, 'main.py'))) return root
    return nested
}

function listFiles(dir) {
    try {
        return fs.readdirSync(dir, { withFileTypes: true })
            .filter((d) => d.isFile())
            .map((d) => d.name)
    } catch (e) {
        return []
    }
}

function pickModel(dirs, test) {
    for (const dir of dirs) {
        const files = listFiles(dir)
        const hit = files.find(test)
        if (hit) return hit
    }
    return ''
}

// 从整合包里猜一组模型名；猜不到就用内置默认值，运行时 ComfyUI 会给出明确错误。
function detectModels(dir) {
    const comfy = resolveComfyDir(dir)
    const out = {
        unet: DEFAULT_UNET,
        clipL: DEFAULT_CLIP_L,
        t5: DEFAULT_T5,
        vae: DEFAULT_VAE,
        qwenUnet: DEFAULT_QWEN_UNET,
        qwenClip: DEFAULT_QWEN_CLIP,
        qwenVae: DEFAULT_QWEN_VAE,
    }
    if (!comfy) return out
    const unetDirs = [path.join(comfy, 'models', 'diffusion_models'), path.join(comfy, 'models', 'unet')]
    const clipDirs = [path.join(comfy, 'models', 'text_encoders'), path.join(comfy, 'models', 'clip')]
    const vaeDirs = [path.join(comfy, 'models', 'vae')]

    const unet = pickModel(unetDirs, (f) => /\.(safetensors|sft|ckpt|gguf)$/i.test(f) && /fill/i.test(f))
        || pickModel(unetDirs, (f) => /\.(safetensors|sft|ckpt|gguf)$/i.test(f))
    const clipL = pickModel(clipDirs, (f) => /^clip_l\.(safetensors|sft)$/i.test(f))
        || pickModel(clipDirs, (f) => /clip.*l.*\.(safetensors|sft)$/i.test(f))
    const t5 = pickModel(clipDirs, (f) => /t5xxl.*fp8.*\.(safetensors|sft)$/i.test(f))
        || pickModel(clipDirs, (f) => /t5.*\.(safetensors|sft)$/i.test(f))
    const vae = pickModel(vaeDirs, (f) => /^ae\.(safetensors|sft)$/i.test(f))
        || pickModel(vaeDirs, (f) => /\.(safetensors|sft|pt)$/i.test(f))
    // Qwen-Image 2.1：优先 qwen_image_2.1（排除 turbo），文本编码器优先 qwen3vl（排除提示词增强 pe 模型）
    const qwenUnet = pickModel(unetDirs, (f) => /qwen.*image.*2\.1.*\.(safetensors|sft|gguf)$/i.test(f) && !/turbo/i.test(f))
    const qwenClip = pickModel(clipDirs, (f) => /^qwen3vl.*\.(safetensors|sft)$/i.test(f))
        || pickModel(clipDirs, (f) => /qwen3.*vl.*\.(safetensors|sft)$/i.test(f) && !/_pe_/i.test(f))
    const qwenVae = pickModel(vaeDirs, (f) => /qwen.*image.*vae.*\.(safetensors|sft|pt)$/i.test(f))
        || pickModel(vaeDirs, (f) => /qwen.*vae.*\.(safetensors|sft|pt)$/i.test(f))
    if (unet) out.unet = unet
    if (clipL) out.clipL = clipL
    if (t5) out.t5 = t5
    if (vae) out.vae = vae
    if (qwenUnet) out.qwenUnet = qwenUnet
    if (qwenClip) out.qwenClip = qwenClip
    if (qwenVae) out.qwenVae = qwenVae
    return out
}

// 推荐参数跟 ComfyUI 官方 Flux.1 Fill 示例（flux_fill_inpaint_example）保持一致：
// 20 步 / 引导 30 / euler + normal / cfg 1 / denoise 1；最长边 1024 兼顾质量和显存。
// 步数仍可在前台选 8 / 12，少步数更快，但细节和接缝会比 20 步差。
const DEFAULT_STEPS = 20
const DEFAULT_GUIDANCE = 30
const DEFAULT_MAX_SIDE = 1024
const CONFIG_VERSION = 4

// 内置配置方案：按「模型 + 显存档位」划分，不再为步数单独加相近方案。
// 目前只保留 Flux Fill 与 Qwen-Image 2.1 两套；SD / SDXL 的工作流代码仍保留，但不再内置方案，
// 避免没有对应 checkpoint 的用户误选后运行失败。
// 每个方案用 stepOptions 给出 3 个推荐步数，前台下拉和设置里的推荐值都从这里来。
const PRESETS = [
    {
        id: 'flux-fill-fp8-12g',
        arch: 'flux',
        name: 'Flux Fill fp8 · 12G 以上显存（默认）',
        note: 'Flux Fill 局部重绘（官方示例参数）：20 步 / 引导 30 / euler + normal / 最长边 1024；步数可选 8 / 12 / 20，越少越快、但接缝和细节会变差',
        unet: DEFAULT_UNET,
        clipL: DEFAULT_CLIP_L,
        t5: DEFAULT_T5,
        vae: DEFAULT_VAE,
        weightDtype: 'fp8_e4m3fn',
        steps: DEFAULT_STEPS,
        stepOptions: [8, 12, 20],
        guidance: DEFAULT_GUIDANCE,
        maxSide: DEFAULT_MAX_SIDE,
    },
    {
        id: 'qwen-image-2.1-int8',
        arch: 'qwen',
        name: 'Qwen-Image 2.1 int8 · 12G 以上显存',
        note: 'Qwen-Image 2.1 编辑模型：25 步 / CFG 4 / 最长边 1024；步数可选 8 / 12 / 25，嫌慢选 12 或 8；需要较新的 ComfyUI',
        qwenUnet: DEFAULT_QWEN_UNET,
        qwenClip: DEFAULT_QWEN_CLIP,
        qwenVae: DEFAULT_QWEN_VAE,
        steps: 25,
        stepOptions: [8, 12, 25],
        guidance: 4,
        maxSide: 1024,
    },
]

// 架构不同，采样器和 CFG 的推荐值也不同（表单里不暴露，跟着方案 / 架构走）
// Flux Fill 官方示例用 euler + normal；Qwen 编辑蓝图用 euler + simple；SD 用 dpmpp_2m + karras。
function samplerOf(arch) {
    return arch === 'sd' ? 'dpmpp_2m' : 'euler'
}
function schedulerOf(arch) {
    return arch === 'sd' ? 'karras' : arch === 'qwen' ? 'simple' : 'normal'
}

function defaultConfig() {
    const dir = DEFAULT_DIR
    const models = detectModels(dir)
    return {
        cfgVersion: CONFIG_VERSION,
        dir,
        url: DEFAULT_URL,
        arch: 'flux',
        unet: models.unet,
        clipL: models.clipL,
        t5: models.t5,
        vae: models.vae,
        checkpoint: '',
        qwenUnet: models.qwenUnet,
        qwenClip: models.qwenClip,
        qwenVae: models.qwenVae,
        weightDtype: 'fp8_e4m3fn',
        steps: DEFAULT_STEPS,
        guidance: DEFAULT_GUIDANCE,
        maxSide: DEFAULT_MAX_SIDE,
        seed: -1,
        sampler: 'euler',
        scheduler: schedulerOf('flux'),
        negative: '',
        timeoutSec: 900,
        autoStart: true,
        startArgs: '',
    }
}

function normalizeConfig(raw) {
    const r = raw && typeof raw === 'object' ? raw : {}
    const cfgVersion = clampInt(r.cfgVersion, 1, CONFIG_VERSION, 1)
    let steps = clampInt(r.steps, 1, 100, DEFAULT_STEPS)
    const dir = String(r.dir == null ? DEFAULT_DIR : r.dir).trim()
    // SD / SDXL 已不再作为内置方案暴露；旧配置如果还是 sd，回落到 Flux（SD 工作流代码保留）
    const arch = r.arch === 'qwen' ? 'qwen' : 'flux'
    // v4 起 Flux 跟 ComfyUI 官方 Fill 示例：20 步、euler + normal。v3 的 12 步 / simple 是软件
    // 旧默认值（采样器表单里不暴露），旧配置跟随新默认；用户自己改过其它步数则保持不动。
    if (cfgVersion < CONFIG_VERSION && arch === 'flux' && Number(r.steps) === 12) steps = DEFAULT_STEPS
    let scheduler = str(r.scheduler, schedulerOf(arch), 60)
    if (cfgVersion < CONFIG_VERSION && arch === 'flux' && scheduler === 'simple') scheduler = 'normal'
    const models = detectModels(dir)
    const unet = str(r.unet, models.unet, 300)
    const defaultDtype = /fp8/i.test(unet) ? 'fp8_e4m3fn' : 'default'
    // v2 的 Qwen 默认 CFG 1：编辑模型的提示词在 CFG 1 下几乎不生效（表现为「基本没效果」），
    // 没改过这个值的旧配置跟到 4；用户自己填过别的值就保留。
    let guidanceRaw = r.guidance
    if (cfgVersion < CONFIG_VERSION && arch === 'qwen' && Number(r.guidance) === 1) guidanceRaw = 4
    let url = String(r.url == null ? DEFAULT_URL : r.url).trim()
    url = url.replace(/\/+$/, '') || DEFAULT_URL
    return {
        cfgVersion: CONFIG_VERSION,
        dir,
        url,
        arch,
        unet,
        clipL: str(r.clipL, models.clipL, 300),
        t5: str(r.t5, models.t5, 300),
        vae: str(r.vae, models.vae, 300),
        checkpoint: String(r.checkpoint == null ? '' : r.checkpoint).trim().slice(0, 300),
        qwenUnet: str(r.qwenUnet, models.qwenUnet, 300),
        qwenClip: str(r.qwenClip, models.qwenClip, 300),
        qwenVae: str(r.qwenVae, models.qwenVae, 300),
        weightDtype: WEIGHT_DTYPES.includes(r.weightDtype) ? r.weightDtype : defaultDtype,
        steps,
        guidance: clampNum(guidanceRaw, 0, 100, arch === 'sd' ? 7 : arch === 'qwen' ? 4 : DEFAULT_GUIDANCE),
        maxSide: clampInt(r.maxSide, 512, 2048, DEFAULT_MAX_SIDE),
        seed: clampInt(r.seed, -1, 0x7fffffff, -1),
        sampler: str(r.sampler, samplerOf(arch), 60),
        scheduler,
        negative: String(r.negative == null ? '' : r.negative).slice(0, MAX_PROMPT_LEN),
        timeoutSec: clampInt(r.timeoutSec, 30, 3600, 900),
        autoStart: r.autoStart !== false,
        startArgs: String(r.startArgs == null ? '' : r.startArgs).slice(0, 500),
    }
}

function readConfig() {
    return normalizeConfig(readRaw())
}

function GetConfig() {
    return {
        ok: true, ...readConfig(), presets: PRESETS, promptSpecs: PROMPT_SPECS,
        defaultDir: DEFAULT_DIR, defaultUrl: DEFAULT_URL, defaultPrompt: DEFAULT_PROMPT,
    }
}

function SaveConfig(msg) {
    const prev = readConfig()
    const next = normalizeConfig(Object.assign({}, prev, msg || {}))
    if (msg && msg.dir !== undefined && String(msg.dir || '').trim()) {
        if (!fs.existsSync(next.dir)) return { ok: false, err: 'ComfyUI 目录不存在：' + next.dir }
        if (!fs.existsSync(path.join(resolveComfyDir(next.dir), 'main.py'))) {
            return { ok: false, err: '目录里没有找到 ComfyUI/main.py，请选择整合包根目录（下面有 ComfyUI 文件夹）' }
        }
    }
    if (!/^https?:\/\/\S+$/i.test(next.url)) {
        return { ok: false, err: '服务地址必须以 http:// 或 https:// 开头' }
    }
    if (next.arch === 'sd') {
        if (!next.checkpoint) {
            return { ok: false, err: '请选择 SD / SDXL Inpainting 主模型（models/checkpoints 里的文件）' }
        }
    } else if (next.arch === 'qwen') {
        if (!next.qwenUnet || !next.qwenClip || !next.qwenVae) {
            return { ok: false, err: '请填写 Qwen-Image 2.1 的扩散模型、文本编码器和 VAE 模型名' }
        }
    } else if (!next.unet || !next.clipL || !next.t5 || !next.vae) {
        return { ok: false, err: '请填写扩散模型、CLIP-L、T5 和 VAE 模型名' }
    }
    try {
        writeRaw(next)
    } catch (e) {
        return { ok: false, err: '保存设置失败：' + ((e && e.message) || e) }
    }
    // 目录 / 地址变了，之前接管的进程不再对应当前配置，重新判断
    if (next.dir !== prev.dir || next.url !== prev.url) adoptCache = { at: 0, pid: 0, startedAt: 0 }
    return {
        ok: true, ...next, presets: PRESETS, promptSpecs: PROMPT_SPECS,
        defaultDir: DEFAULT_DIR, defaultUrl: DEFAULT_URL, defaultPrompt: DEFAULT_PROMPT,
    }
}

// ===== HTTP =====
function request(url, opts) {
    const o = opts || {}
    return new Promise((resolve, reject) => {
        let settled = false
        const done = (fn, val) => {
            if (settled) return
            settled = true
            fn(val)
        }
        let req
        try {
            req = net.request({ method: o.method || 'GET', url, redirect: 'follow' })
        } catch (e) {
            done(reject, new Error('网络请求失败：' + ((e && e.message) || e)))
            return
        }
        const timer = setTimeout(() => {
            try { req.abort() } catch (e) { /* 忽略 */ }
            done(reject, new Error('请求超时'))
        }, o.timeout || 30000)
        const headers = o.headers || {}
        for (const k of Object.keys(headers)) {
            try { req.setHeader(k, headers[k]) } catch (e) { /* 忽略非法头 */ }
        }
        req.on('response', (res) => {
            const chunks = []
            res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
            res.on('end', () => {
                clearTimeout(timer)
                done(resolve, {
                    statusCode: res.statusCode,
                    headers: res.headers || {},
                    body: Buffer.concat(chunks),
                })
            })
            res.on('error', (e) => {
                clearTimeout(timer)
                done(reject, new Error('读取响应失败：' + ((e && e.message) || e)))
            })
        })
        req.on('error', (e) => {
            clearTimeout(timer)
            done(reject, new Error('连接失败：' + ((e && e.message) || e)))
        })
        if (o.body) {
            try { req.write(o.body) } catch (e) {
                clearTimeout(timer)
                done(reject, new Error('发送请求失败：' + ((e && e.message) || e)))
                return
            }
        }
        req.end()
    })
}

function parseJson(buf) {
    try {
        return JSON.parse(buf.toString('utf8') || '{}')
    } catch (e) {
        return null
    }
}

function baseUrl(cfg) {
    return String(cfg.url || DEFAULT_URL).replace(/\/+$/, '')
}

async function probe(cfg) {
    try {
        const res = await request(baseUrl(cfg) + '/system_stats', { timeout: PROBE_TIMEOUT_MS })
        if (res.statusCode < 200 || res.statusCode >= 300) {
            return { ok: false, err: 'ComfyUI 返回 HTTP ' + res.statusCode }
        }
        const json = parseJson(res.body) || {}
        return { ok: true, stats: json }
    } catch (e) {
        return { ok: false, err: (e && e.message) || String(e) }
    }
}

// ===== 进程管理 =====
let child = null
let startingPromise = null
let lastStartError = ''
let startStartedAt = 0
let statusListener = null

function setStatusListener(fn) {
    statusListener = typeof fn === 'function' ? fn : null
}

function emitStatus(data) {
    if (!statusListener) return
    try {
        statusListener(Object.assign({
            url: readConfig().url,
            pid: child && child.pid ? child.pid : 0,
        }, data))
    } catch (e) { /* 状态回调失败不影响主流程 */ }
}

function alive() {
    return !!(child && child.exitCode === null && !child.killed)
}

function logTail(maxBytes) {
    try {
        const buf = fs.readFileSync(logPath())
        const n = maxBytes || 8192
        return buf.slice(Math.max(0, buf.length - n)).toString('utf8')
    } catch (e) {
        return ''
    }
}

function appendLog(text) {
    try {
        fs.appendFileSync(logPath(), text)
    } catch (e) { /* 日志写不进去不影响运行 */ }
}

function splitArgs(s) {
    const out = []
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g
    let m
    while ((m = re.exec(String(s || '')))) out.push(m[1] != null ? m[1] : (m[2] != null ? m[2] : m[3]))
    return out
}

function resolvePython(dir) {
    const root = String(dir || '').trim()
    const candidates = [
        path.join(root, 'python', 'python.exe'),
        path.join(root, 'python', 'python'),
        path.join(root, 'python', 'bin', 'python3'),
        path.join(root, 'python_embeded', 'python.exe'),
        path.join(root, 'python_embedded', 'python.exe'),
    ]
    for (const p of candidates) {
        try { if (fs.existsSync(p)) return p } catch (e) { /* 忽略 */ }
    }
    return process.platform === 'win32' ? 'python' : 'python3'
}

// Windows 用 DETACHED_PROCESS 启动后，ComfyUI 完全没有控制台：
// ComfyUI-Manager / 插件再调用 pip、git 等控制台程序时，Windows 会给每个子进程新建一个黑框。
// 先跑这个小引导脚本：分配一个控制台并立刻隐藏，再在同一个进程里执行 main.py。
// 子进程会继承这个隐藏控制台，启动时就不再跳黑框；主进程仍然是 detached，关软件后继续运行。
const WIN_LAUNCH_PY = `# picsee 启动引导：给 ComfyUI 一个隐藏的控制台
# Windows 的 DETACHED_PROCESS 会让 ComfyUI 没有控制台，插件启动 pip / git 时会各自弹黑框；
# 这里先 AllocConsole 再立刻隐藏，子进程继承隐藏控制台，就不会再弹窗。
import builtins
import importlib.machinery
import os
import sys
import types

if os.name == 'nt':
    try:
        import ctypes
        k32 = ctypes.windll.kernel32
        u32 = ctypes.windll.user32
        k32.GetStdHandle.argtypes = [ctypes.c_ulong]
        k32.GetStdHandle.restype = ctypes.c_void_p
        k32.SetStdHandle.argtypes = [ctypes.c_ulong, ctypes.c_void_p]
        k32.SetStdHandle.restype = ctypes.c_int
        k32.GetConsoleWindow.restype = ctypes.c_void_p
        u32.ShowWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
        u32.ShowWindow.restype = ctypes.c_int
        # 先记住重定向后的标准句柄（日志文件），AllocConsole 后恢复，C 扩展的输出仍写进日志
        out = k32.GetStdHandle(0xFFFFFFF5)
        err = k32.GetStdHandle(0xFFFFFFF4)
        inp = k32.GetStdHandle(0xFFFFFFF6)
        if not k32.GetConsoleWindow():
            k32.AllocConsole()
        hwnd = k32.GetConsoleWindow()
        if hwnd:
            u32.ShowWindow(hwnd, 0)  # SW_HIDE
        if out:
            k32.SetStdHandle(0xFFFFFFF5, out)
        if err:
            k32.SetStdHandle(0xFFFFFFF4, err)
        if inp:
            k32.SetStdHandle(0xFFFFFFF6, inp)
    except Exception:
        pass

# 按直接运行脚本的方式执行 main.py：sys.modules['__main__'] 必须指向它，
# 不少插件用 sys.modules['__main__'].__file__ 找 ComfyUI 根目录。
main = os.path.abspath(sys.argv[1])
sys.path[0] = os.path.dirname(main)
sys.argv = [main] + sys.argv[2:]
mod = types.ModuleType('__main__')
mod.__file__ = main
mod.__builtins__ = builtins
mod.__package__ = None
mod.__spec__ = None
mod.__loader__ = importlib.machinery.SourceFileLoader('__main__', main)
sys.modules['__main__'] = mod
with open(main, 'rb') as f:
    code = compile(f.read(), main, 'exec')
exec(code, mod.__dict__)
`
function launchScriptPath() {
    return path.join(app.getPath('userData'), LAUNCH_SCRIPT)
}
// 引导脚本写到应用数据目录；内容没变就不重复写。写不进去时退回直接启动。
function ensureLaunchScript() {
    const p = launchScriptPath()
    try {
        let cur = ''
        try { cur = fs.readFileSync(p, 'utf8') } catch (e) { cur = '' }
        if (cur !== WIN_LAUNCH_PY) fs.writeFileSync(p, WIN_LAUNCH_PY, 'utf8')
        return p
    } catch (e) {
        return ''
    }
}
// 实际启动：Windows 走引导脚本（参数从 main.py 起原样传给脚本）；返回值用于写日志的显示命令
function buildSpawnCommand(python, args) {
    const display = python + ' ' + args.join(' ')
    if (process.platform !== 'win32' || args.length < 2 || args[0] !== '-s') {
        return { python, args, display }
    }
    const launcher = ensureLaunchScript()
    if (!launcher) return { python, args, display }
    return { python, args: ['-s', launcher].concat(args.slice(1)), display }
}

function killTree(pid) {
    if (!pid) return
    try {
        if (process.platform === 'win32') {
            execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        } else {
            process.kill(pid, 'SIGTERM')
        }
    } catch (e) { /* 进程可能已经退出 */ }
}

// ===== 记录由本软件拉起的 ComfyUI 进程 =====
// 关闭软件时不再结束 ComfyUI，所以要把 pid 记下来：下次启动时如果进程还在，仍能在软件里停止 / 重启。
function writePidFile(pid) {
    try {
        const cfg = readConfig()
        fs.writeFileSync(pidPath(), JSON.stringify({ pid, url: cfg.url, dir: cfg.dir, at: Date.now() }), { mode: 0o600 })
    } catch (e) { /* 记录失败只影响下次接管，不影响本次运行 */ }
}
function clearPidFile() {
    try { fs.unlinkSync(pidPath()) } catch (e) { /* 忽略 */ }
}
function readPidInfo() {
    try {
        const o = JSON.parse(fs.readFileSync(pidPath(), 'utf8') || '{}')
        return o && typeof o === 'object' ? o : {}
    } catch (e) {
        return {}
    }
}
function pidAlive(pid) {
    const n = Number(pid)
    if (!(n > 0)) return false
    try {
        process.kill(n, 0)
        return true
    } catch (e) {
        return !!(e && e.code === 'EPERM')
    }
}
// 防止 pid 被系统复用后误杀无关进程：确认这个 pid 确实是 python 进程
function comfyProcess(pid) {
    try {
        if (process.platform === 'win32') {
            const out = execFileSync('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'],
                { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
            return /python/i.test(out)
        }
        const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replace(/\0/g, ' ')
        return /python/i.test(cmd) || /main\.py/.test(cmd)
    } catch (e) {
        return false
    }
}
let adoptCache = { at: 0, pid: 0, startedAt: 0 }
// 上一轮软件启动的 ComfyUI：进程还活着且地址 / 目录没变，就继续当作自己的进程管理。
// 返回 { pid, startedAt } 或 null；startedAt 用来判断它是「还在加载」还是「卡住了」。
function adoptedProcess() {
    if (alive()) return null
    const now = Date.now()
    if (adoptCache.at && now - adoptCache.at < 5000) {
        if (!adoptCache.pid) return null
        return pidAlive(adoptCache.pid) ? { pid: adoptCache.pid, startedAt: adoptCache.startedAt } : null
    }
    let found = null
    const info = readPidInfo()
    const n = Number(info.pid)
    const cfg = readConfig()
    if (n > 0 && pidAlive(n) && (!info.url || info.url === cfg.url) && (!info.dir || info.dir === cfg.dir) && comfyProcess(n)) {
        let startedAt = Number(info.at) || 0
        if (!startedAt) {
            // 兼容没有 at 字段的旧 pid 文件
            try { startedAt = fs.statSync(pidPath()).mtimeMs } catch (e) { startedAt = now }
        }
        found = { pid: n, startedAt }
    }
    adoptCache = { at: now, pid: found ? found.pid : 0, startedAt: found ? found.startedAt : 0 }
    return found
}
function adoptedPid() {
    const p = adoptedProcess()
    return p ? p.pid : 0
}
function managedPid() {
    return alive() ? child.pid : adoptedPid()
}

async function Stop() {
    const pid = managedPid()
    if (!pid) {
        child = null
        clearPidFile()
        adoptCache = { at: 0, pid: 0, startedAt: 0 }
        return { ok: true, already: true, status: await Status() }
    }
    if (alive()) {
        try {
            child.kill()
        } catch (e) { /* 忽略 */ }
    }
    killTree(pid)
    child = null
    adoptCache = { at: 0, pid: 0, startedAt: 0 }
    clearPidFile()
    emitStatus({ state: 'stopped', running: false, starting: false, managed: false, pid: 0 })
    return { ok: true, stopped: true, status: await Status() }
}

// 重启：只对由本软件启动的进程有效（外部进程没有句柄，无法安全停止）
async function Restart() {
    if (startingPromise) {
        return { ok: false, err: '本地 AI 正在启动，请等待启动完成后再重启' }
    }
    const st = await Status()
    if (st.running && !st.managed) {
        return { ok: false, err: '本地 AI 由外部进程启动，请用整合包启动器重启' }
    }
    if (st.managed) {
        await Stop()
        // 等端口释放，避免 Start 的探测又命中还没退干净的旧进程
        await new Promise((resolve) => setTimeout(resolve, 800))
    }
    return Start()
}

async function Status() {
    const cfg = readConfig()
    const adopted = adoptedProcess()
    const ownPid = alive() ? child.pid : (adopted ? adopted.pid : 0)
    const adoptedElapsed = adopted && adopted.startedAt ? Date.now() - adopted.startedAt : 0
    const st = {
        ok: true,
        state: 'stopped',
        running: false,
        starting: !!startingPromise || alive(),
        managed: !!ownPid,
        adopted: !alive() && !!adopted,
        pid: ownPid || 0,
        adoptElapsedMs: adoptedElapsed,
        url: cfg.url,
        dir: cfg.dir,
        comfyDir: resolveComfyDir(cfg.dir),
        logPath: logPath(),
        elapsedMs: startStartedAt ? Date.now() - startStartedAt : adoptedElapsed,
    }
    const p = await probe(cfg)
    if (p.ok) {
        st.running = true
        st.state = 'running'
        st.starting = false
        const sys = (p.stats && p.stats.system) || {}
        st.version = sys.comfyui_version || sys.comfyui_version_full || ''
        st.python = sys.python_version || ''
        st.devices = Array.isArray(p.stats && p.stats.devices) ? p.stats.devices : []
        return st
    }
    st.err = p.err
    if (ownPid) {
        // 上一轮留下的进程还在加载：先当作启动中；超过启动超时就提示重启，避免无限等待
        if (adopted && adoptedElapsed > START_TIMEOUT_MS) {
            st.err = (p.err || '本地 AI 未响应') + '（上次启动的进程可能已卡住，可点「重启」）'
        } else {
            st.state = 'starting'
            st.starting = true
        }
    }
    return st
}

async function Start() {
    if (startingPromise) return startingPromise
    const before = await Status()
    if (before.running) {
        return { ok: true, already: true, status: before }
    }
    if (before.managed && before.adopted) {
        if (!before.starting) {
            return { ok: false, err: '本地 AI 进程还在但没有响应，请点「重启」重新拉起', status: before }
        }
        // 上次关闭软件时 ComfyUI 还在启动：这里等它就绪，不再拉起第二个实例
        emitStatus({
            state: 'starting', running: false, starting: true, managed: true, adopted: true,
            pid: before.pid, elapsedMs: before.elapsedMs, message: '正在等待上次启动的本地 AI…',
        })
        const remain = Math.max(30000, START_TIMEOUT_MS - (before.adoptElapsedMs || 0))
        const deadline = Date.now() + remain
        while (Date.now() < deadline) {
            if (!pidAlive(before.pid)) break
            await sleep(1500)
            const p = await probe(readConfig())
            if (p.ok) return { ok: true, already: true, status: await Status() }
        }
        return { ok: false, err: '上次启动的本地 AI 进程没有响应，请点「重启」重新拉起', status: await Status() }
    }
    startingPromise = (async () => {
        const cfg = readConfig()
        const comfyDir = resolveComfyDir(cfg.dir)
        const mainPy = path.join(comfyDir, 'main.py')
        if (!cfg.dir) {
            return { ok: false, err: '请先在「本地 AI 设置」选择 ComfyUI 目录' }
        }
        if (!fs.existsSync(mainPy)) {
            return { ok: false, err: '没有找到 ' + mainPy + '，请检查 ComfyUI 目录' }
        }
        let u
        try { u = new URL(cfg.url) } catch (e) {
            return { ok: false, err: '服务地址无效' }
        }
        const host = (u.hostname === 'localhost' || u.hostname === '0.0.0.0') ? '127.0.0.1' : u.hostname
        if (!['127.0.0.1', '::1', '[::1]'].includes(host)) {
            return { ok: false, err: '只能启动本机 ComfyUI；远程地址请手动启动服务' }
        }
        const port = u.port || (u.protocol === 'https:' ? '443' : '80')
        const python = resolvePython(cfg.dir)
        const args = ['-s', mainPy, '--disable-auto-launch', '--listen', host, '--port', String(port), '--preview-method', 'none']
        if (process.platform === 'win32') args.splice(2, 0, '--windows-standalone-build')
        const extra = splitArgs(cfg.startArgs)
        for (const a of extra) args.push(a)
        // Windows 下由引导脚本先隐藏控制台，避免插件调用 pip / git 时弹出多个黑框
        const launch = buildSpawnCommand(python, args)

        appendLog('\n\n===== ' + new Date().toISOString() + ' 启动本地 AI =====\n' +
            launch.display + '\n')
        // 日志只保留最近一部分，避免 ComfyUI 长时间运行后无限增长
        try {
            if (fs.statSync(logPath()).size > 5 * 1024 * 1024) fs.truncateSync(logPath(), 0)
        } catch (e) { /* 忽略 */ }
        lastStartError = ''
        startStartedAt = Date.now()
        emitStatus({ state: 'starting', running: false, starting: true, message: '正在启动 ComfyUI…' })
        let fd = null
        try {
            fd = fs.openSync(logPath(), 'a')
            const env = Object.assign({}, process.env, {
                PYTHONUTF8: '1',
                PYTHONIOENCODING: 'utf-8',
                // 不缓冲：日志实时落盘，采样进度和报错能马上出现在日志里
                PYTHONUNBUFFERED: '1',
            })
            child = spawn(launch.python, launch.args, {
                cwd: comfyDir,
                windowsHide: true,
                // 必须 detached：Electron 退出时会结束同一进程树里的子进程，
                // 关软件后要保留 ComfyUI 继续跑，只能让它独立于本进程
                detached: true,
                stdio: ['ignore', fd, fd],
                env,
            })
        } catch (e) {
            return { ok: false, err: '启动 ComfyUI 失败：' + ((e && e.message) || e) }
        } finally {
            if (fd != null) {
                try { fs.closeSync(fd) } catch (e) { /* 忽略 */ }
            }
        }
        const proc = child
        // 记下 pid：关闭软件后进程仍在运行，下次启动可以继续接管
        if (proc && proc.pid) writePidFile(proc.pid)
        proc.on('error', (e) => {
            lastStartError = '无法运行 Python：' + ((e && e.message) || e)
            appendLog(lastStartError + '\n')
            if (child === proc) child = null
            clearPidFile()
            emitStatus({ state: 'stopped', running: false, starting: false, managed: false, pid: 0, message: lastStartError })
        })
        proc.on('exit', (code, signal) => {
            const msg = 'ComfyUI 进程已退出（code=' + code + (signal ? ', signal=' + signal : '') + '）'
            appendLog(msg + '\n')
            lastStartError = msg + '\n' + logTail(4000)
            if (child === proc) child = null
            clearPidFile()
            emitStatus({ state: 'stopped', running: false, starting: false, managed: false, pid: 0, message: msg })
        })

        const deadline = Date.now() + START_TIMEOUT_MS
        while (Date.now() < deadline) {
            if (!alive()) {
                return {
                    ok: false,
                    err: (lastStartError || 'ComfyUI 启动失败') + '\n' + logTail(4000),
                }
            }
            const p = await probe(cfg)
            if (p.ok) {
                const st = await Status()
                emitStatus(Object.assign({ state: 'running', running: true, starting: false, message: 'ComfyUI 已就绪' }, st))
                return { ok: true, status: st }
            }
            const elapsed = Date.now() - startStartedAt
            emitStatus({
                state: 'starting',
                running: false,
                starting: true,
                elapsedMs: elapsed,
                message: '正在启动 ComfyUI…（' + Math.round(elapsed / 1000) + ' 秒）',
            })
            await sleep(1500)
        }
        const msg = '启动 ComfyUI 超时（' + Math.round(START_TIMEOUT_MS / 1000) + ' 秒），请查看日志'
        try {
            if (alive()) { killTree(child.pid); child = null }
        } catch (e) { /* 忽略 */ }
        clearPidFile()
        adoptCache = { at: 0, pid: 0, startedAt: 0 }
        emitStatus({ state: 'stopped', running: false, starting: false, managed: false, pid: 0, message: msg })
        return { ok: false, err: msg }
    })()
    try {
        return await startingPromise
    } finally {
        startingPromise = null
        startStartedAt = 0
    }
}

// 关闭软件不停止 ComfyUI：下次启动可直接复用已加载的模型，避免每次重等几分钟。
// （需要手动停止时用「本地 AI 设置」里的「停止」。）

// ===== 模型列表（供设置里的下拉提示） =====
function ListModels(dir) {
    const cfg = readConfig()
    const comfy = resolveComfyDir(dir || cfg.dir)
    const scan = (dirs, test) => {
        const out = []
        for (const dir of dirs) {
            for (const f of listFiles(dir)) {
                if (test(f) && !out.includes(f)) out.push(f)
            }
        }
        return out.sort()
    }
    return {
        ok: true,
        unets: scan([path.join(comfy, 'models', 'diffusion_models'), path.join(comfy, 'models', 'unet')],
            (f) => /\.(safetensors|sft|ckpt|gguf)$/i.test(f)),
        clips: scan([path.join(comfy, 'models', 'text_encoders'), path.join(comfy, 'models', 'clip')],
            (f) => /\.(safetensors|sft|ckpt)$/i.test(f)),
        vaes: scan([path.join(comfy, 'models', 'vae')], (f) => /\.(safetensors|sft|pt)$/i.test(f)),
        checkpoints: scanCheckpoints(comfy),
    }
}

// checkpoint 常放在 models/checkpoints 的子目录（如 SDXL/），ComfyUI 里用「子目录/文件名」引用
function scanCheckpoints(comfy) {
    const out = []
    const walk = (dir, prefix, depth) => {
        let entries
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true })
        } catch (e) {
            return
        }
        for (const d of entries) {
            if (d.isDirectory() && depth > 0) {
                walk(path.join(dir, d.name), prefix + d.name + '/', depth - 1)
            } else if (d.isFile() && /\.(safetensors|sft|ckpt)$/i.test(d.name)) {
                out.push(prefix + d.name)
            }
        }
    }
    walk(path.join(comfy, 'models', 'checkpoints'), '', 2)
    return out.sort()
}

async function OpenLog() {
    try {
        if (!fs.existsSync(logPath())) fs.writeFileSync(logPath(), '')
        const err = await shell.openPath(logPath())
        return err ? { ok: false, err } : { ok: true }
    } catch (e) {
        return { ok: false, err: (e && e.message) || String(e) }
    }
}

// 读取日志尾部，供界面内查看（默认最多 200KB，避免超大日志卡住渲染进程）
function ReadLog(maxBytes) {
    const p = logPath()
    try {
        if (!fs.existsSync(p)) {
            return { ok: true, path: p, text: '', size: 0, truncated: false, missing: true }
        }
        const st = fs.statSync(p)
        const limit = clampInt(maxBytes, 4096, 2 * 1024 * 1024, 200 * 1024)
        const start = Math.max(0, st.size - limit)
        let text = ''
        if (st.size > start) {
            const fd = fs.openSync(p, 'r')
            try {
                const buf = Buffer.alloc(st.size - start)
                fs.readSync(fd, buf, 0, buf.length, start)
                text = buf.toString('utf8')
            } finally {
                try { fs.closeSync(fd) } catch (e) { /* 忽略 */ }
            }
            // 从中间截断时丢掉可能被切坏的第一行
            if (start > 0) {
                const nl = text.indexOf('\n')
                text = nl >= 0 ? text.slice(nl + 1) : ''
            }
        }
        return {
            ok: true,
            path: p,
            text,
            size: st.size,
            truncated: start > 0,
            mtime: st.mtimeMs,
        }
    } catch (e) {
        return { ok: false, path: p, err: (e && e.message) || String(e) }
    }
}

async function OpenDir() {
    try {
        const dir = resolveComfyDir(readConfig().dir)
        if (!dir || !fs.existsSync(dir)) return { ok: false, err: 'ComfyUI 目录不存在' }
        const err = await shell.openPath(dir)
        return err ? { ok: false, err } : { ok: true }
    } catch (e) {
        return { ok: false, err: (e && e.message) || String(e) }
    }
}

// ===== ComfyUI 运行 =====
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
function toBuffer(v) {
    if (!v) return null
    if (Buffer.isBuffer(v)) return v
    if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength)
    if (v instanceof ArrayBuffer) return Buffer.from(v)
    if (v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data)
    if (Array.isArray(v)) return Buffer.from(v)
    return null
}
function mimeOf(buf) {
    if (!buf || buf.length < 4) return 'image/png'
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
    return 'image/png'
}
function randomSeed() {
    return Math.floor(Math.random() * 0x7fffffff)
}

// 手动拼 multipart，避免引入额外依赖；只用于 ComfyUI 的 /upload/image。
function buildMultipart(fileField, filename, mime, data, fields) {
    const boundary = '----PicSee' + crypto.randomBytes(12).toString('hex')
    const chunks = []
    for (const k of Object.keys(fields || {})) {
        chunks.push(Buffer.from('--' + boundary + '\r\n' +
            'Content-Disposition: form-data; name="' + k + '"\r\n\r\n' +
            String(fields[k]) + '\r\n'))
    }
    chunks.push(Buffer.from('--' + boundary + '\r\n' +
        'Content-Disposition: form-data; name="' + fileField + '"; filename="' + filename + '"\r\n' +
        'Content-Type: ' + mime + '\r\n\r\n'))
    chunks.push(data)
    chunks.push(Buffer.from('\r\n--' + boundary + '--\r\n'))
    return {
        body: Buffer.concat(chunks),
        contentType: 'multipart/form-data; boundary=' + boundary,
    }
}

async function uploadImage(cfg, data, filename, mime) {
    const mp = buildMultipart('image', filename, mime, data, {
        type: 'input',
        overwrite: 'true',
    })
    const res = await request(baseUrl(cfg) + '/upload/image', {
        method: 'POST',
        timeout: 30000,
        headers: { 'Content-Type': mp.contentType },
        body: mp.body,
    })
    const json = parseJson(res.body)
    if (res.statusCode < 200 || res.statusCode >= 300 || !json || !json.name) {
        throw new Error('上传图片到 ComfyUI 失败（HTTP ' + res.statusCode + '）')
    }
    return json.subfolder ? (json.subfolder + '/' + json.name) : json.name
}

function workflowOf(cfg, baseName, maskName, prompt, seed) {
    const neg = String(cfg.negative || '').slice(0, MAX_PROMPT_LEN)
    if (cfg.arch === 'qwen') {
        // Qwen-Image 2.1 是图像编辑模型，没有遮罩输入：TextEncodeQwenImage21 把参考图（ROI）编码进
        // 提示词序列，同时输出一张「与参考图同尺寸的空 latent」，采样必须用这张 latent——这是官方
        // Image Edit blueprint 的连法。模型会重绘整块 ROI，遮罩只参与渲染端合成（只贴回遮罩内）。
        // 之前接 VAEEncode + SetLatentNoiseMask 是错的：编辑模型训练时从整图噪声开始去噪，
        // 看到「未加噪的原图 latent + 局部噪声」会保留原图结构（水印原样留下）或把结构画乱；
        // 再加上 CFG 1 让提示词几乎不生效，就成了「基本没有效果 / 效果诡异」。
        // CFG 用方案里的 4（官方 blueprint 值）；1 时负面提示词和指令都不起作用。
        return {
            1: { class_type: 'UNETLoader', inputs: { unet_name: cfg.qwenUnet, weight_dtype: 'default' } },
            2: { class_type: 'CLIPLoader', inputs: { clip_name: cfg.qwenClip, type: 'qwen_image', device: 'default' } },
            3: { class_type: 'VAELoader', inputs: { vae_name: cfg.qwenVae } },
            4: { class_type: 'LoadImage', inputs: { image: baseName } },
            5: {
                class_type: 'TextEncodeQwenImage21',
                inputs: {
                    clip: ['2', 0],
                    prompt: qwenPromptText(prompt),
                    negative_prompt: neg,
                    vae: ['3', 0],
                    // 0：参考图保持自身尺寸（对齐到 32），输出 latent 与 ROI 同尺寸，贴回时不用缩放
                    resolution: 0,
                    'images.image_1': ['4', 0],
                },
            },
            6: {
                class_type: 'KSampler',
                inputs: {
                    model: ['1', 0],
                    seed,
                    steps: cfg.steps,
                    cfg: cfg.guidance,
                    sampler_name: cfg.sampler,
                    scheduler: cfg.scheduler,
                    positive: ['5', 0],
                    negative: ['5', 1],
                    // 节点输出的空 latent（尺寸跟着第一张参考图）
                    latent_image: ['5', 2],
                    denoise: 1.0,
                },
            },
            7: { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['3', 0] } },
            8: { class_type: 'PreviewImage', inputs: { images: ['7', 0] } },
        }
    }
    if (cfg.arch === 'sd') {
        // SD / SDXL Inpainting：单个 checkpoint 自带 CLIP + VAE，用 VAEEncodeForInpaint 生成 9 通道输入
        return {
            1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: cfg.checkpoint } },
            2: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
            3: { class_type: 'CLIPTextEncode', inputs: { text: neg, clip: ['1', 1] } },
            4: { class_type: 'LoadImage', inputs: { image: baseName } },
            5: { class_type: 'LoadImageMask', inputs: { image: maskName, channel: 'red' } },
            6: {
                class_type: 'VAEEncodeForInpaint',
                inputs: {
                    pixels: ['4', 0],
                    vae: ['1', 2],
                    mask: ['5', 0],
                    // 遮罩外扩统一在渲染端按原图分辨率完成（3px），这里不再二次外扩，
                    // 保证云端 / 本地各架构看到的遮罩几何一致
                    grow_mask_by: 0,
                },
            },
            7: {
                class_type: 'KSampler',
                inputs: {
                    model: ['1', 0],
                    seed,
                    steps: cfg.steps,
                    // SD 的 CFG 直接用「引导」字段（Flux 才走 FluxGuidance）
                    cfg: cfg.guidance,
                    sampler_name: cfg.sampler,
                    scheduler: cfg.scheduler,
                    positive: ['2', 0],
                    negative: ['3', 0],
                    latent_image: ['6', 0],
                    denoise: 1.0,
                },
            },
            8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['1', 2] } },
            9: { class_type: 'PreviewImage', inputs: { images: ['8', 0] } },
        }
    }
    // Flux Fill 局部重绘，节点连法与 ComfyUI 官方 flux_fill_inpaint_example 一致：
    //   UNET -> DifferentialDiffusion -> KSampler
    //   正向提示词 -> FluxGuidance(30) -> InpaintModelConditioning(noise_mask=true)
    //   负向条件 = 正向条件 ConditioningZeroOut（cfg 固定 1，负面不参与计算，但结构与官方相同）
    //   euler + normal，20 步，denoise 1
    // DifferentialDiffusion 用来按采样进度逐步扩大重绘区域，明显减少遮罩边缘的接缝 / 光晕；
    // 节点缺失时由 hasNode() 探测并跳过，不影响生成。
    return {
        1: { class_type: 'UNETLoader', inputs: { unet_name: cfg.unet, weight_dtype: cfg.weightDtype } },
        2: { class_type: 'DualCLIPLoader', inputs: { clip_name1: cfg.clipL, clip_name2: cfg.t5, type: 'flux' } },
        3: { class_type: 'VAELoader', inputs: { vae_name: cfg.vae } },
        4: { class_type: 'LoadImage', inputs: { image: baseName } },
        5: { class_type: 'LoadImageMask', inputs: { image: maskName, channel: 'red' } },
        6: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
        7: neg
            ? { class_type: 'CLIPTextEncode', inputs: { text: neg, clip: ['2', 0] } }
            : { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['6', 0] } },
        8: { class_type: 'FluxGuidance', inputs: { conditioning: ['6', 0], guidance: cfg.guidance } },
        9: {
            class_type: 'InpaintModelConditioning',
            inputs: {
                positive: ['8', 0],
                negative: ['7', 0],
                vae: ['3', 0],
                pixels: ['4', 0],
                mask: ['5', 0],
                noise_mask: true,
            },
        },
        10: {
            class_type: 'KSampler',
            inputs: {
                model: ['1', 0],
                seed,
                steps: cfg.steps,
                cfg: 1.0,
                sampler_name: cfg.sampler,
                scheduler: cfg.scheduler,
                positive: ['9', 0],
                negative: ['9', 1],
                latent_image: ['9', 2],
                denoise: 1.0,
            },
        },
        11: { class_type: 'VAEDecode', inputs: { samples: ['10', 0], vae: ['3', 0] } },
        12: { class_type: 'PreviewImage', inputs: { images: ['11', 0] } },
    }
}

// 判断 ComfyUI 是否有某个节点（用于提示版本过旧）。只缓存成功结果：
// 升级 ComfyUI 后不用重启软件也能重新探测到新节点。
const nodeInfoCache = new Set()
async function hasNode(cfg, name) {
    const url = baseUrl(cfg)
    const key = url + '|' + name
    if (nodeInfoCache.has(key)) return true
    try {
        const res = await request(url + '/object_info/' + encodeURIComponent(name), { timeout: 5000 })
        if (res.statusCode >= 200 && res.statusCode < 300) {
            // ComfyUI 对不存在的节点同样返回 200，只是响应体为 {}；必须看返回体里有没有这个节点
            const info = parseJson(res.body)
            if (info && typeof info === 'object' && info[name]) {
                nodeInfoCache.add(key)
                return true
            }
        }
    } catch (e) { /* 探测失败按没有处理 */ }
    return false
}

function addDifferentialDiffusion(wf) {
    const sampler = Object.values(wf).find((n) => n && n.class_type === 'KSampler')
    if (!sampler || !sampler.inputs || !sampler.inputs.model) return
    wf['90'] = { class_type: 'DifferentialDiffusion', inputs: { model: sampler.inputs.model, strength: 1 } }
    sampler.inputs.model = ['90', 0]
}

function promptError(json, statusCode) {
    const parts = []
    if (json && json.error) {
        parts.push(typeof json.error === 'string' ? json.error : JSON.stringify(json.error))
    }
    const ne = json && json.node_errors
    if (ne && typeof ne === 'object') {
        for (const key of Object.keys(ne)) {
            const item = ne[key] || {}
            const list = Array.isArray(item.errors) ? item.errors : []
            for (const e of list) {
                const msg = (e && (e.message || e.details)) || '未知错误'
                parts.push((item.class_type || key) + '：' + msg)
            }
        }
    }
    if (!parts.length) parts.push('HTTP ' + statusCode)
    return 'ComfyUI 工作流执行失败：' + parts.join('；')
}

// ===== 从日志里读采样步数 =====
// ComfyUI 的采样进度由 tqdm 打到 stderr，本软件启动时 stdout / stderr 都重定向到
// comfyui.log，所以能直接从新增的日志里读步数，形如：
//   33%|███▎      | 4/12 [00:03<00:06,  1.31it/s]
// 外部启动的 ComfyUI 不写这个日志，读不到时自动退回「生成中…」。
const RE_TQDM = /(\d{1,3})%\|[^|\r\n]*\|\s*(\d+)\/(\d+)/
// 少数版本 / 设置下没有百分比，只剩「4/12 [00:03<00:06, 1.31it/s]」
const RE_TQDM_ALT = /(\d+)\/(\d+)\s*\[[\d:<>?]+\s*,\s*[\d.]+\s*(?:it\/s|s\/it)\]/
const LOG_READ_MAX = 64 * 1024

function logSize() {
    try { return fs.statSync(logPath()).size } catch (e) { return 0 }
}
// 从 from 开始读新增日志；日志被清空 / 截断时从头读。返回 { text, pos } 或 null。
function readLogChunk(from, maxBytes) {
    const p = logPath()
    let size = 0
    try { size = fs.statSync(p).size } catch (e) { return null }
    let start = from > size ? 0 : from
    if (size <= start) return null
    const limit = Math.max(4096, maxBytes || LOG_READ_MAX)
    if (size - start > limit) start = size - limit
    let fd = null
    try {
        fd = fs.openSync(p, 'r')
        const buf = Buffer.alloc(size - start)
        fs.readSync(fd, buf, 0, buf.length, start)
        return { text: buf.toString('utf8'), pos: size }
    } catch (e) {
        return null
    } finally {
        if (fd != null) { try { fs.closeSync(fd) } catch (e) { /* 忽略 */ } }
    }
}
// 取最后一条进度：优先 max == 本次采样步数的那条（避免模型加载等其它进度条干扰），
// 匹配不到时退回最后一条。返回 { value, total } 或 null。
function parseStepProgress(text, totalSteps) {
    let hit = null
    let fallback = null
    for (const line of String(text || '').split(/[\r\n]+/)) {
        // 两个正则的捕获组位置不同，分开取
        let value = NaN
        let total = NaN
        const m = RE_TQDM.exec(line)
        if (m) {
            value = Number(m[2])
            total = Number(m[3])
        } else {
            const alt = RE_TQDM_ALT.exec(line)
            if (!alt) continue
            value = Number(alt[1])
            total = Number(alt[2])
        }
        if (!isFinite(value) || !isFinite(total) || total <= 0 || value < 0) continue
        if (total === totalSteps) hit = { value: Math.min(value, total), total }
        else fallback = { value: Math.min(value, total), total }
    }
    return hit || fallback
}

async function queueState(cfg, promptId) {
    try {
        const res = await request(baseUrl(cfg) + '/queue', { timeout: 5000 })
        const json = parseJson(res.body)
        if (!json) return ''
        const running = Array.isArray(json.queue_running) ? json.queue_running : []
        const pending = Array.isArray(json.queue_pending) ? json.queue_pending : []
        if (running.some((item) => Array.isArray(item) && item[1] === promptId)) return 'running'
        const idx = pending.findIndex((item) => Array.isArray(item) && item[1] === promptId)
        if (idx >= 0) return 'queued:' + (idx + 1)
        return ''
    } catch (e) {
        return ''
    }
}

function collectImages(outputs) {
    const list = []
    if (!outputs || typeof outputs !== 'object') return list
    for (const nodeId of Object.keys(outputs)) {
        const node = outputs[nodeId] || {}
        const images = Array.isArray(node.images) ? node.images : []
        for (const img of images) {
            if (img && img.filename) list.push(img)
        }
    }
    return list
}

async function Run(msg, onProgress) {
    const cfg = readConfig()
    const started = Date.now()
    const emit = (data) => {
        if (typeof onProgress !== 'function') return
        try {
            onProgress(Object.assign({
                callId: (msg && msg.callId) || '',
                elapsedMs: Date.now() - started,
            }, data))
        } catch (e) { /* 忽略 */ }
    }

    const image = toBuffer(msg && msg.image)
    const mask = toBuffer(msg && msg.mask)
    const width = Number(msg && msg.width) | 0
    const height = Number(msg && msg.height) | 0
    if (!image || !mask) return { ok: false, err: '本地 AI 填充参数不完整' }
    if (width < 64 || height < 64 || width > 4096 || height > 4096) {
        return { ok: false, err: '本地 AI 填充区域尺寸异常' }
    }
    if (image.length > MAX_IMAGE_BYTES || mask.length > MAX_IMAGE_BYTES) {
        return { ok: false, err: '上传图块超过 20MB，请缩小涂抹范围后重试' }
    }
    const prompt = String((msg && msg.prompt) || DEFAULT_PROMPT).trim().slice(0, MAX_PROMPT_LEN) || DEFAULT_PROMPT
    let baseName = ''
    let maskName = ''
    let submitted = false
    let completed = false

    // 清理本机上传的输入图（ROI 原图 + 遮罩）；远程 ComfyUI 或清理失败时忽略。
    // 结果图不在这里删：它留在 ComfyUI 的 temp 目录，网页端 history 才能点开预览，
    // 下次启动软件时按 2 天保留期清理（history 只存在内存，重启 ComfyUI 后清空）。
    // 已提交但超时 / 连接中断时不删输入图，避免 ComfyUI 仍在队列里却找不到图片。
    const cleanup = () => {
        if (submitted && !completed) return
        try {
            const comfy = resolveComfyDir(cfg.dir)
            if (!comfy || !fs.existsSync(path.join(comfy, 'main.py'))) return
            for (const f of [baseName, maskName]) {
                if (!f) continue
                try { fs.unlinkSync(path.join(comfy, 'input', f)) } catch (e) { /* 忽略 */ }
            }
        } catch (e) { /* 忽略 */ }
    }

    try {
        let st = await probe(cfg)
        if (!st.ok) {
            if (!cfg.autoStart) {
                return { ok: false, err: '本地 AI 未运行，请先在「本地 AI 设置」点「启动本地 AI」' }
            }
            emit({ stage: 'starting', message: '本地 AI 未运行，正在启动 ComfyUI…' })
            const s = await Start()
            if (!s.ok) return { ok: false, err: s.err || '启动本地 AI 失败' }
        }
        // Qwen-Image 2.1 需要较新的 ComfyUI：缺节点时直接给出可操作的提示，避免上传后才报错
        if (cfg.arch === 'qwen' && !(await hasNode(cfg, 'TextEncodeQwenImage21'))) {
            return {
                ok: false,
                err: '当前 ComfyUI 不支持 Qwen-Image 2.1（缺少 TextEncodeQwenImage21 节点）。' +
                    '请先把 ComfyUI 更新到 0.37.0 或更新版本，重启本地 AI 后再试。',
            }
        }

        emit({ stage: 'uploading' })
        const stamp = Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex')
        baseName = await uploadImage(cfg, image, UPLOAD_PREFIX + 'base_' + stamp + '.jpg', mimeOf(image))
        maskName = await uploadImage(cfg, mask, UPLOAD_PREFIX + 'mask_' + stamp + '.png', 'image/png')
        emit({ stage: 'preparing', message: '已上传图块，正在排队…' })

        const seed = cfg.seed >= 0 ? cfg.seed : randomSeed()
        const wf = workflowOf(cfg, baseName, maskName, prompt, seed)
        // DifferentialDiffusion 只对 Flux Fill 有意义；旧版 ComfyUI 缺节点时跳过
        if (cfg.arch === 'flux' && await hasNode(cfg, 'DifferentialDiffusion')) addDifferentialDiffusion(wf)
        // 采样进度从日志读：只有本软件启动 / 接管的 ComfyUI 才写 comfyui.log
        const logWatch = !!managedPid()
        let logPos = logSize()
        let lastStep = -1
        const res = await request(baseUrl(cfg) + '/prompt', {
            method: 'POST',
            timeout: 30000,
            headers: { 'Content-Type': 'application/json' },
            body: Buffer.from(JSON.stringify({
                prompt: wf,
                client_id: 'picsee-' + crypto.randomBytes(8).toString('hex'),
            }), 'utf8'),
        })
        const json = parseJson(res.body)
        if (res.statusCode < 200 || res.statusCode >= 300) {
            return { ok: false, err: promptError(json, res.statusCode) }
        }
        if (!json || !json.prompt_id) {
            return { ok: false, err: promptError(json, res.statusCode) }
        }
        const promptId = json.prompt_id
        submitted = true
        emit({ stage: 'queued', taskStatus: 'PENDING' })

        const deadline = Date.now() + Math.min(cfg.timeoutSec * 1000, RUN_TIMEOUT_MS)
        let entry = null
        let lastStage = ''
        let lastError = ''
        while (Date.now() < deadline) {
            await sleep(POLL_INTERVAL_MS)
            let hres
            try {
                hres = await request(baseUrl(cfg) + '/history/' + encodeURIComponent(promptId), { timeout: 10000 })
            } catch (e) {
                lastError = (e && e.message) || String(e)
                if (child === null && !(await probe(cfg)).ok) {
                    return { ok: false, err: '与 ComfyUI 的连接中断：' + lastError }
                }
                continue
            }
            const hj = parseJson(hres.body)
            const hit = hj && hj[promptId]
            if (hit) {
                if (hit.status && hit.status.status_str === 'error') {
                    const msgs = Array.isArray(hit.status.messages) ? hit.status.messages : []
                    const detail = msgs.map((m) => {
                        if (Array.isArray(m) && m[1] && m[1].message) return m[1].message
                        return ''
                    }).filter(Boolean).join('；')
                    completed = true
                    return { ok: false, err: 'ComfyUI 生成失败' + (detail ? '：' + detail : '') + '\n' + logTail(3000) }
                }
                const images = collectImages(hit.outputs)
                if (images.length) {
                    entry = images[images.length - 1]
                    break
                }
            }
            const qs = await queueState(cfg, promptId)
            if (qs && qs !== lastStage) {
                lastStage = qs
                if (qs === 'running') {
                    emit({ stage: 'running', taskStatus: 'RUNNING', message: 'ComfyUI 正在生成…' })
                } else {
                    const pos = qs.split(':')[1] || ''
                    emit({ stage: 'queued', taskStatus: 'PENDING', queuePosition: Number(pos) || 0 })
                }
            } else {
                emit({ stage: lastStage === 'running' ? 'running' : 'queued', taskStatus: lastStage === 'running' ? 'RUNNING' : 'PENDING' })
            }
            // 读新增日志里的采样进度，把「生成中…」细化为「3/12 步」；读不到时保持原样
            if (logWatch) {
                const chunk = readLogChunk(logPos, LOG_READ_MAX)
                if (chunk) {
                    logPos = chunk.pos
                    const sp = parseStepProgress(chunk.text, cfg.steps)
                    if (sp && sp.value > lastStep) {
                        lastStep = sp.value
                        emit({
                            stage: 'running', taskStatus: 'RUNNING', step: sp.value, steps: sp.total,
                            message: 'ComfyUI 正在生成 ' + sp.value + '/' + sp.total + ' 步…',
                        })
                    }
                }
            }
        }
        if (!entry) {
            return {
                ok: false,
                err: '本地 AI 生成超时（' + Math.round(cfg.timeoutSec) + ' 秒）' +
                    (lastError ? '：' + lastError : '') + '\n' + logTail(3000),
            }
        }

        emit({ stage: 'downloading' })
        const q = '?filename=' + encodeURIComponent(entry.filename) +
            '&subfolder=' + encodeURIComponent(entry.subfolder || '') +
            '&type=' + encodeURIComponent(entry.type || 'temp')
        const img = await request(baseUrl(cfg) + '/view' + q, { timeout: 60000 })
        if (img.statusCode < 200 || img.statusCode >= 300) {
            return { ok: false, err: '下载 ComfyUI 结果失败（HTTP ' + img.statusCode + '）' }
        }
        const mime = String(img.headers['content-type'] || 'image/png').split(';')[0]
        // 结果图留在 temp 供 ComfyUI history 预览，同时记下路径供 2 天后清理
        if ((entry.type || 'temp') === 'temp') trackTempOutput(resolveComfyDir(cfg.dir), entry)
        completed = true
        emit({ stage: 'done' })

        return {
            ok: true,
            image: img.body,
            mime,
            width,
            height,
            stats: { elapsedMs: Date.now() - started, seed },
        }
    } catch (e) {
        const err = (e && e.message) || String(e)
        emit({ stage: 'error', err })
        return { ok: false, err }
    } finally {
        cleanup()
    }
}

module.exports = {
    GetConfig,
    SaveConfig,
    Status,
    Start,
    Stop,
    Restart,
    Run,
    ListModels,
    ReadLog,
    OpenLog,
    OpenDir,
    CleanupTempOutputs: pruneTempOutputs,
    setStatusListener,
    DEFAULT_URL,
    DEFAULT_PROMPT,
}
