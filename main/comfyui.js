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
//   1. POST /upload/image 上传 ROI 原图（JPEG）、遮罩（PNG，黑白 / 灰度；只有 Flux 流程用）
//      和可选的参考图（JPEG；只有 Qwen 流程用，作为 images.image_2）
//   2. POST /prompt 提交当前工作流（Flux Fill / Qwen-Image 2.1），得到 prompt_id
//   3. 轮询 GET /history/{prompt_id}，完成后从 outputs 里取预览图
//   4. GET /view 下载结果图片，把二进制交给渲染进程贴回 ROI
//   5. 上传的 ROI / 遮罩 / 参考图用完即删；结果图保留在 ComfyUI 的 temp 目录供网页端 history 预览，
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
// 模型方案与工作流在单独文件里维护：一个方案一套流程，comfyui.js 只按 cfg.workflow 取用
const {
    DEFAULT_UNET, DEFAULT_CLIP_L, DEFAULT_T5, DEFAULT_VAE,
    DEFAULT_QWEN_UNET, DEFAULT_QWEN_CLIP, DEFAULT_QWEN_VAE,
    WORKFLOWS, workflowFor, decoratePresets, listWorkflows,
} = require('./comfyui-workflows')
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
// Flux / SD 是「补全」模型，要写正向内容描述；Qwen-Image 2.1 是「编辑」模型（没有遮罩输入，
// 会重画整块 ROI），直接写要做的编辑即可，不再套固定句式——编辑模型按指令改整块 ROI，套模板反而会削弱指令本身。
// 界面只读展示 placeholder / title / note。
// check: 'content' 仍按「有没有写具体内容」检查；'none' 表示不检查。
const PROMPT_SPECS = {
    flux: {
        default: '',
        placeholder: '正向提示词：这里应该是什么，例如 red brick wall with mortar lines',
        title: '写这里应该是什么，例如 red brick wall / green grass / blue sky。不要写 remove the ball / 去掉球 这类动作，也不要只写 clean background，否则模型会自由发挥；满屏重复水印请一次全部涂进遮罩。英文效果通常更稳。',
        check: 'content',
        note: 'Flux Fill 只认「正向内容」：描述这里应该是什么，不要写动作或 clean background；满屏重复水印要一次涂完，否则会把周围水印延续进洞里。',
    },
    sd: {
        default: '',
        placeholder: '正向提示词：这里应该是什么，例如 red brick wall with mortar lines',
        title: '写这里应该是什么，例如 red brick wall / green grass / blue sky。不要写 remove the ball / 去掉球 这类动作，也不要只写 clean background，否则模型会自由发挥。英文效果通常更稳。',
        check: 'content',
        note: 'SD / SDXL Inpainting 同样要写「正向内容」：直接描述这里应该是什么，不要写动作。',
    },
    qwen: {
        default: '',
        placeholder: '写要做的修改（remove the watermark / 去掉水印），或这里应该是什么（red brick wall）',
        title: 'Qwen 没有遮罩输入，会把整块 ROI 一起重画：提示词要按整块区域写，例如 remove the watermark and fill the area with the surrounding texture，不能只描述要涂掉的东西；软件最后只贴回遮罩内的像素。中英文都可以，英文通常更稳。',
        check: 'none',
        note: 'Qwen 看不到遮罩，模型会重画整块 ROI，所以提示词要描述整块区域应该变成什么样，而不只是「去掉水印」；软件只把遮罩内的结果贴回原图。',
    },
}

function promptSpecOf(arch) {
    return PROMPT_SPECS[arch] || PROMPT_SPECS.flux
}

// Qwen 是编辑模型，没有遮罩输入；用户写什么就交什么，留空时的默认指令在 comfyui-workflows.js 里。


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
        unetGguf: '',
        clipL: DEFAULT_CLIP_L,
        t5: DEFAULT_T5,
        vae: DEFAULT_VAE,
        qwenUnet: DEFAULT_QWEN_UNET,
        qwenUnetGguf: '',
        qwenUnetGgufBase: '',
        qwenUnetGgufTurbo: '',
        qwenUnetTurbo: '',
        qwenClip: DEFAULT_QWEN_CLIP,
        qwenClipGguf: '',
        qwenVae: DEFAULT_QWEN_VAE,
    }
    if (!comfy) return out
    const unetDirs = [path.join(comfy, 'models', 'diffusion_models'), path.join(comfy, 'models', 'unet')]
    const clipDirs = [path.join(comfy, 'models', 'text_encoders'), path.join(comfy, 'models', 'clip')]
    const vaeDirs = [path.join(comfy, 'models', 'vae')]

    // 默认（safetensors / sft / ckpt）和 GGUF 分开探测：两者要用的加载节点不同，混在一起会选错
    const unet = pickModel(unetDirs, (f) => /\.(safetensors|sft|ckpt)$/i.test(f) && /fill/i.test(f))
        || pickModel(unetDirs, (f) => /\.(safetensors|sft|ckpt)$/i.test(f))
    const unetGguf = pickModel(unetDirs, (f) => /\.gguf$/i.test(f) && /fill/i.test(f))
        || pickModel(unetDirs, (f) => /\.gguf$/i.test(f))
    const clipL = pickModel(clipDirs, (f) => /^clip_l\.(safetensors|sft)$/i.test(f))
        || pickModel(clipDirs, (f) => /clip.*l.*\.(safetensors|sft)$/i.test(f))
    const t5 = pickModel(clipDirs, (f) => /t5xxl.*fp8.*\.(safetensors|sft)$/i.test(f))
        || pickModel(clipDirs, (f) => /t5.*\.(safetensors|sft)$/i.test(f))
    const vae = pickModel(vaeDirs, (f) => /^ae\.(safetensors|sft)$/i.test(f))
        || pickModel(vaeDirs, (f) => /\.(safetensors|sft|pt)$/i.test(f))
    // Qwen-Image 2.1：基础版和 Turbo 版分开探测，方案按自己的流程取对应文件，
    // 避免「装了 Turbo 就用 Turbo」影响普通 int8 方案。文本编码器优先 qwen3vl，
    // 并排除提示词增强（pe）模型。
    const qwenUnet = pickModel(unetDirs, (f) => /qwen.*image.*2\.1.*\.(safetensors|sft)$/i.test(f) && !/turbo/i.test(f))
    const qwenUnetTurbo = pickModel(unetDirs, (f) => /qwen.*image.*2\.1.*turbo.*\.(safetensors|sft)$/i.test(f))
    const qwenUnetGgufTurbo = pickModel(unetDirs, (f) => /qwen.*image.*2\.1.*turbo.*\.gguf$/i.test(f))
    const qwenUnetGgufBase = pickModel(unetDirs, (f) => /qwen.*image.*2\.1.*\.gguf$/i.test(f) && !/turbo/i.test(f))
    const qwenUnetGguf = qwenUnetGgufTurbo || qwenUnetGgufBase
    const qwenClip = pickModel(clipDirs, (f) => /^qwen3vl.*\.(safetensors|sft)$/i.test(f))
        || pickModel(clipDirs, (f) => /qwen3.*vl.*\.(safetensors|sft)$/i.test(f) && !/_pe_/i.test(f))
    const qwenClipGguf = pickModel(clipDirs, (f) => /qwen3.*vl.*\.gguf$/i.test(f) && !/_pe_/i.test(f))
    const qwenVae = pickModel(vaeDirs, (f) => /qwen.*image.*vae.*\.(safetensors|sft|pt)$/i.test(f))
        || pickModel(vaeDirs, (f) => /qwen.*vae.*\.(safetensors|sft|pt)$/i.test(f))
    if (unet) out.unet = unet
    if (unetGguf) out.unetGguf = unetGguf
    if (clipL) out.clipL = clipL
    if (t5) out.t5 = t5
    if (vae) out.vae = vae
    if (qwenUnet) out.qwenUnet = qwenUnet
    if (qwenUnetTurbo) out.qwenUnetTurbo = qwenUnetTurbo
    if (qwenUnetGguf) out.qwenUnetGguf = qwenUnetGguf
    if (qwenUnetGgufBase) out.qwenUnetGgufBase = qwenUnetGgufBase
    if (qwenUnetGgufTurbo) out.qwenUnetGgufTurbo = qwenUnetGgufTurbo
    if (qwenClip) out.qwenClip = qwenClip
    if (qwenClipGguf) out.qwenClipGguf = qwenClipGguf
    if (qwenVae) out.qwenVae = qwenVae
    return out
}

const CONFIG_VERSION = 4

function normalizeConfig(raw) {
    const r = raw && typeof raw === 'object' ? raw : {}
    const cfgVersion = clampInt(r.cfgVersion, 1, CONFIG_VERSION, 1)
    const dir = String(r.dir == null ? DEFAULT_DIR : r.dir).trim()
    const models = detectModels(dir)

    // 1) 先确定流程：新配置直接读 workflow；旧配置（没有这个字段）按 arch / loader / turbo 推断一次，
    //    之后保存时会把 workflow 写进配置，不再依赖推断。流程一旦确定，arch / loader / turbo 都跟着它走，
    //    不会出现「切到 Flux 还残留 Qwen 的 turbo 标记」这类互相影响。
    const hasWorkflow = !!(r.workflow && WORKFLOWS[r.workflow])
    const rawArch = r.arch === 'qwen' ? 'qwen' : 'flux'
    let rawLoader = r.loader === 'gguf' ? 'gguf' : 'safetensors'
    if (r.loader !== 'gguf' && r.loader !== 'safetensors') {
        const mainModel = rawArch === 'qwen' ? r.qwenUnet : r.unet
        const ggufInDir = rawArch === 'qwen' ? models.qwenUnetGguf : models.unetGguf
        if (/\.gguf$/i.test(String(mainModel || '')) || (!mainModel && ggufInDir)) rawLoader = 'gguf'
    }
    const rawTurbo = rawArch === 'qwen' &&
        (r.turbo === true || (r.turbo === undefined && /turbo/i.test(String(r.qwenUnet || ''))))
    const wf = hasWorkflow ? WORKFLOWS[r.workflow] : workflowFor(rawArch, rawLoader, rawTurbo)
    const arch = wf.arch
    const loader = wf.loader
    const turbo = wf.turbo
    const isGguf = loader === 'gguf'

    // 2) 每个流程自己的默认参数。旧配置的一次性迁移只对没有 workflow 的配置生效
    //    （v4 的 Flux 20 步 / normal、Qwen 的 CFG 1 → 4），新配置不会被别的模型带偏。
    let steps = clampInt(r.steps, 1, 100, wf.defaultSteps)
    let guidanceRaw = r.guidance
    let scheduler = str(r.scheduler, wf.defaultScheduler, 60)
    if (!hasWorkflow && cfgVersion < CONFIG_VERSION) {
        if (wf.arch === 'flux' && Number(r.steps) === 12) steps = wf.defaultSteps
        if (wf.arch === 'flux' && scheduler === 'simple') scheduler = wf.defaultScheduler
        if (wf.arch === 'qwen' && Number(r.guidance) === 1) guidanceRaw = wf.defaultGuidance
    }
    // Turbo 的 8 步 / CFG 1 由 checkpoint 的固定 sigma 表决定，配置里手改也不生效
    if (wf.lockedSteps) steps = wf.lockedSteps
    if (wf.lockedGuidance != null) guidanceRaw = wf.lockedGuidance

    // 3) 模型名：用户填的 > 目录扫描 / 流程默认 > 内置兜底
    const unet = str(r.unet,
        isGguf ? (models.unetGguf || wf.defaults.unet || '') : (models.unet || wf.defaults.unet || DEFAULT_UNET), 300)
    let qwenUnetScan = models.qwenUnet
    if (arch === 'qwen') {
        if (isGguf) {
            qwenUnetScan = turbo ? (models.qwenUnetGgufTurbo || models.qwenUnetGgufBase) : (models.qwenUnetGgufBase || models.qwenUnetGgufTurbo)
        } else {
            qwenUnetScan = turbo ? (models.qwenUnetTurbo || models.qwenUnet) : models.qwenUnet
        }
    }
    const qwenUnetDefault = qwenUnetScan || wf.defaults.qwenUnet || DEFAULT_QWEN_UNET
    const qwenClipDefault = (isGguf ? (models.qwenClipGguf || wf.defaults.qwenClip) : (models.qwenClip || wf.defaults.qwenClip)) || DEFAULT_QWEN_CLIP
    const defaultDtype = /fp8/i.test(unet) ? 'fp8_e4m3fn' : 'default'
    let url = String(r.url == null ? DEFAULT_URL : r.url).trim()
    url = url.replace(/\/+$/, '') || DEFAULT_URL
    return {
        cfgVersion: CONFIG_VERSION,
        workflow: wf.id,
        dir,
        url,
        arch,
        loader,
        turbo,
        // GGUF 方案把 8B 文本编码器放 CPU，给扩散模型腾显存
        textDevice: r.textDevice === 'cpu' ? 'cpu' : 'default',
        lowvram: r.lowvram === true,
        unet,
        clipL: str(r.clipL, models.clipL || wf.defaults.clipL || DEFAULT_CLIP_L, 300),
        t5: str(r.t5, models.t5 || wf.defaults.t5 || DEFAULT_T5, 300),
        vae: str(r.vae, models.vae || wf.defaults.vae || DEFAULT_VAE, 300),
        // 兼容旧配置字段；当前没有流程使用
        checkpoint: String(r.checkpoint == null ? '' : r.checkpoint).trim().slice(0, 300),
        qwenUnet: str(r.qwenUnet, qwenUnetDefault, 300),
        qwenClip: str(r.qwenClip, qwenClipDefault, 300),
        qwenVae: str(r.qwenVae, models.qwenVae || wf.defaults.qwenVae || DEFAULT_QWEN_VAE, 300),
        weightDtype: WEIGHT_DTYPES.includes(r.weightDtype) ? r.weightDtype : defaultDtype,
        steps,
        guidance: clampNum(guidanceRaw, 0, 100, wf.defaultGuidance),
        maxSide: clampInt(r.maxSide, 512, 2048, wf.defaultMaxSide),
        seed: clampInt(r.seed, -1, 0x7fffffff, -1),
        sampler: str(r.sampler, wf.defaultSampler, 60),
        scheduler,
        negative: String(r.negative == null ? '' : r.negative).slice(0, MAX_PROMPT_LEN),
        timeoutSec: clampInt(r.timeoutSec, 30, 3600, 900),
        autoStart: r.autoStart !== false,
        startArgs: String(r.startArgs == null ? '' : r.startArgs).slice(0, 500),
        // 放大用的放大模型（models/upscale_models 下的文件名）。
        // 只按这里指定的模型运行；没配置或没安装时由 comfyui-enhance.js 返回 needModel，界面提示安装。
        upscaleModel: str(r.upscaleModel, '', 300),
        // 高清修复（SeedVR2）：扩散模型（models/diffusion_models）和配套 VAE（models/vae）。
        // 同样只按配置运行，缺失时提示安装。
        seedvrModel: str(r.seedvrModel, '', 300),
        seedvrVae: str(r.seedvrVae, '', 300),
    }
}

function readConfig() {
    return normalizeConfig(readRaw())
}

function GetConfig() {
    return {
        ok: true, ...readConfig(), presets: decoratePresets(), workflows: listWorkflows(), promptSpecs: PROMPT_SPECS,
        defaultDir: DEFAULT_DIR, defaultUrl: DEFAULT_URL, defaultPrompt: DEFAULT_PROMPT,
    }
}

function SaveConfig(msg) {
    const prev = readConfig()
    // prev 里总是带着 sampler / scheduler / 步数等字段，直接合并会把上一个流程的值带进新流程
    // （例如从 Flux 切到 Qwen 时沿用 normal 调度器）。换流程且本次没有显式提交时，
    // 这些字段先删掉，交给 normalizeConfig 用新流程的默认值。
    const merged = Object.assign({}, prev, msg || {})
    if (msg && msg.workflow && prev.workflow && msg.workflow !== prev.workflow) {
        for (const k of ['sampler', 'scheduler', 'steps', 'guidance', 'maxSide']) {
            if (msg[k] === undefined) delete merged[k]
        }
    }
    const next = normalizeConfig(merged)
    if (msg && msg.dir !== undefined && String(msg.dir || '').trim()) {
        if (!fs.existsSync(next.dir)) return { ok: false, err: 'ComfyUI 目录不存在：' + next.dir }
        if (!fs.existsSync(path.join(resolveComfyDir(next.dir), 'main.py'))) {
            return { ok: false, err: '目录里没有找到 ComfyUI/main.py，请选择整合包根目录（下面有 ComfyUI 文件夹）' }
        }
    }
    if (!/^https?:\/\/\S+$/i.test(next.url)) {
        return { ok: false, err: '服务地址必须以 http:// 或 https:// 开头' }
    }
    // 按当前流程声明的模型逐项校验，新增流程时不用再改这里
    const flow = WORKFLOWS[next.workflow]
    const missingModels = flow ? flow.requirements(next).models.filter((m) => !m.name) : []
    if (missingModels.length) {
        return { ok: false, err: '请填写' + missingModels.map((m) => m.label).join('、') + '模型名' }
    }
    try {
        writeRaw(next)
    } catch (e) {
        return { ok: false, err: '保存设置失败：' + ((e && e.message) || e) }
    }
    // 目录 / 地址变了，之前接管的进程不再对应当前配置，重新判断
    if (next.dir !== prev.dir || next.url !== prev.url) adoptCache = { at: 0, pid: 0, startedAt: 0 }
    return {
        ok: true, ...next, presets: decoratePresets(), workflows: listWorkflows(), promptSpecs: PROMPT_SPECS,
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
        // 低显存方案自动加 --lowvram；启动参数里已经显式指定显存模式时不再重复
        if (cfg.lowvram && !extra.some((a) => /^--(lowvram|normalvram|highvram|novram)$/i.test(a))) args.push('--lowvram')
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
        dirs: {
            unets: path.join(comfy, 'models', 'diffusion_models'),
            vaes: path.join(comfy, 'models', 'vae'),
        },
        unets: scan([path.join(comfy, 'models', 'diffusion_models'), path.join(comfy, 'models', 'unet')],
            (f) => /\.(safetensors|sft|ckpt|gguf)$/i.test(f)),
        clips: scan([path.join(comfy, 'models', 'text_encoders'), path.join(comfy, 'models', 'clip')],
            (f) => /\.(safetensors|sft|ckpt|gguf)$/i.test(f)),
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

// 打开模型子目录（如 models/diffusion_models），供「缺少模型」弹框直接定位到存放位置。
// 只接受 models 下的相对路径，避免渲染进程传入任意路径；目录不存在时先创建再打开。
async function OpenModelDir(msg) {
    try {
        const dir = resolveComfyDir(readConfig().dir)
        if (!dir || !fs.existsSync(dir)) return { ok: false, err: '请先在「本地 AI 设置」里选择 ComfyUI 目录' }
        const rel = String((msg && msg.dir) || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        const parts = rel ? rel.split('/') : []
        if (parts.some((p) => !p || p === '.' || p === '..')) return { ok: false, err: '模型目录不合法' }
        if (parts.length && parts[0] !== 'models') return { ok: false, err: '模型目录不合法' }
        const target = path.join(dir, ...(parts.length ? parts : ['models']))
        try {
            fs.mkdirSync(target, { recursive: true })
        } catch (e) { /* 创建失败时交给 openPath 返回具体错误 */ }
        const err = await shell.openPath(target)
        return err ? { ok: false, err } : { ok: true, path: target }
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

// 按配置里记录的 workflow 精确取流程；每个流程在自己的 build 里连节点，这里不做 arch 分支。
function workflowOf(cfg, ctx) {
    const wf = WORKFLOWS[cfg.workflow] || WORKFLOWS['flux-fill-fp8']
    return wf.build(cfg, ctx)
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

// ===== 就绪检查：节点 + 模型 =====
// 逐个节点取 /object_info/{node}（全量 /object_info 在插件多时可能几 MB），
// 返回里同时带着该 loader 实际扫描到的模型列表，比在本地拼路径判断更准，远程 ComfyUI 同样适用。
async function fetchNodeInfo(cfg, names) {
    const info = {}
    let okCount = 0
    await Promise.all(names.map(async (name) => {
        try {
            const res = await request(baseUrl(cfg) + '/object_info/' + encodeURIComponent(name), { timeout: 10000 })
            if (res.statusCode < 200 || res.statusCode >= 300) return
            okCount++
            const json = parseJson(res.body)
            if (json && json[name]) info[name] = json[name]
        } catch (e) { /* 单个节点失败不影响其它节点 */ }
    }))
    return { info, okCount }
}

// 取某个 loader 的模型候选列表（required / optional 都看，插件版本不同放的位置不一样）
function loaderChoices(info, node, input) {
    const n = info && info[node]
    if (!n || !n.input) return null
    for (const group of ['required', 'optional']) {
        const v = n.input[group] && n.input[group][input]
        if (Array.isArray(v) && Array.isArray(v[0])) return v[0]
    }
    return null
}

// 检查当前配置（可传入未保存的表单值）在 ComfyUI 里是否就绪：
// 服务是否在跑、方案需要的节点是否存在、模型名是否在 ComfyUI 扫描到的列表里。
async function CheckReady(msg) {
    const patch = msg && typeof msg === 'object' ? Object.assign({}, msg) : {}
    // 表单里目录 / 地址为空时不覆盖已保存的配置（否则会变成默认路径）
    if (!String(patch.dir || '').trim()) delete patch.dir
    if (!String(patch.url || '').trim()) delete patch.url
    delete patch.type
    const cfg = normalizeConfig(Object.assign({}, readConfig(), patch))
    const p = await probe(cfg)
    if (!p.ok) {
        return {
            ok: false,
            running: false,
            err: '本地 AI 未运行' + (p.err ? '（' + p.err + '）' : '') + '，请先点「启动本地 AI」，再点「检测连接」',
        }
    }
    const sys = (p.stats && p.stats.system) || {}
    const version = sys.comfyui_version || sys.comfyui_version_full || ''
    // 流程是精确取的：Turbo 流程（固定 sigma 表 + CFG 1）和普通流程不通用，
    // 流程和模型文件对不上时先拦住，避免用错参数跑出一张过曝 / 糊掉的图还要等几分钟。
    const flow = WORKFLOWS[cfg.workflow]
    if (flow && flow.arch === 'qwen') {
        const isTurboModel = /turbo/i.test(String(cfg.qwenUnet || ''))
        if (!flow.turbo && isTurboModel) {
            return {
                ok: false, running: true, version,
                err: '扩散模型「' + cfg.qwenUnet + '」是 Turbo 版本，请选择「Qwen-Image 2.1 Turbo」方案（固定 8 步 / CFG 1）；按普通流程采样会更慢且过曝',
            }
        }
        if (flow.turbo && !isTurboModel) {
            return {
                ok: false, running: true, version,
                err: '当前流程是「' + flow.name + '」，但扩散模型「' + cfg.qwenUnet + '」不是 Turbo 版本；请换成 qwen_image_2.1_turbo_* 文件，或改选普通 Qwen 方案',
            }
        }
    }
    const req = flow ? flow.requirements(cfg) : { nodes: [], models: [], plugin: '' }
    const nodes = Array.from(new Set(req.nodes))
    const { info, okCount } = await fetchNodeInfo(cfg, nodes)
    if (!okCount) {
        return { ok: false, running: true, version, err: '已连接 ComfyUI，但读取节点信息失败，请点「重启」后再检测' }
    }
    const missingNodes = nodes.filter((name) => !info[name])
    const missingModels = []
    const formatIssues = []
    for (const m of req.models) {
        const choices = loaderChoices(info, m.node, m.input)
        if (!choices) continue // 节点缺失或没有这个输入，交给节点检查
        if (!m.name) {
            missingModels.push(Object.assign({}, m, { empty: true, choices: choices.slice(0, 12) }))
            continue
        }
        // 扩散模型的加载节点和文件格式必须匹配（GGUF 节点只能读 .gguf）；
        // 文本编码器 / VAE 的 GGUF loader 视版本也支持 safetensors，不强制后缀。
        const isUnet = /UnetLoader|UNETLoader/i.test(m.node)
        const wantGguf = /GGUF/i.test(m.node)
        if (isUnet && wantGguf !== /\.gguf$/i.test(m.name)) {
            formatIssues.push(Object.assign({}, m, { wantGguf }))
            continue
        }
        if (!choices.includes(m.name)) {
            missingModels.push(Object.assign({}, m, { choices: choices.slice(0, 12) }))
        }
    }
    const lines = []
    if (missingNodes.length) {
        lines.push('缺少节点：' + missingNodes.join('、') + '（ComfyUI 版本过旧，或没有安装对应插件）')
        if (req.plugin && missingNodes.some((n) => /GGUF/i.test(n))) {
            lines.push('这是 GGUF 方案，需要先安装 ' + req.plugin + ' 插件：在 ComfyUI/custom_nodes 目录执行 git clone https://github.com/city96/ComfyUI-GGUF，然后重启本地 AI')
        }
    }
    if (formatIssues.length) {
        const items = formatIssues.map((m) => m.label + '「' + m.name + '」' + (m.wantGguf ? ' 需要 .gguf 文件，可以把「加载方式」改成 safetensors' : ' 需要 safetensors 文件，可以把「加载方式」改成 GGUF'))
        lines.push('加载方式和文件名不一致：' + items.join('；'))
    }
    if (missingModels.length) {
        const items = missingModels.map((m) => m.label + '「' + (m.name || '未填写') + '」' + (m.folder ? '，应放在 ' + m.folder : ''))
        lines.push('ComfyUI 没有找到这些模型：' + items.join('；'))
        const hint = missingModels
            .filter((m) => m.choices && m.choices.length)
            .map((m) => m.label + '可用：' + m.choices.join('、'))
        if (hint.length) lines.push('ComfyUI 在对应目录里实际找到：' + hint.join('；'))
    }
    const ok = !missingNodes.length && !missingModels.length && !formatIssues.length
    return {
        ok,
        running: true,
        version,
        missingNodes,
        missingModels,
        formatIssues,
        err: ok ? '' : lines.join('\n'),
    }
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
    // 参考图（可选）：只有 Qwen-Image 的编辑工作流接受多图输入，Flux Fill 没有参考图通道
    const ref = toBuffer(msg && msg.ref)
    const width = Number(msg && msg.width) | 0
    const height = Number(msg && msg.height) | 0
    if (!image || !mask) return { ok: false, err: '本地 AI 填充参数不完整' }
    if (width < 64 || height < 64 || width > 4096 || height > 4096) {
        return { ok: false, err: '本地 AI 填充区域尺寸异常' }
    }
    if (image.length > MAX_IMAGE_BYTES || mask.length > MAX_IMAGE_BYTES ||
        (ref && ref.length > MAX_IMAGE_BYTES)) {
        return { ok: false, err: '上传图块超过 20MB，请缩小涂抹范围后重试' }
    }
    const flow = WORKFLOWS[cfg.workflow] || WORKFLOWS['flux-fill-fp8']
    if (ref && flow.arch !== 'qwen') {
        return { ok: false, err: '当前本地模型不支持参考图：Flux Fill 只能按遮罩重绘，请在「本地 AI 设置」切换到 Qwen-Image 2.1 方案' }
    }
    const prompt = String((msg && msg.prompt) || DEFAULT_PROMPT).trim().slice(0, MAX_PROMPT_LEN) || DEFAULT_PROMPT
    let baseName = ''
    let maskName = ''
    let refName = ''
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
            for (const f of [baseName, maskName, refName]) {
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
        // 节点 / 模型没准备好就提前返回可读提示，避免上传后才收到 ComfyUI 的原始 node_errors
        const ready = await CheckReady(cfg)
        if (!ready.ok) {
            return {
                ok: false,
                err: '本地 AI 还没准备好：' + String(ready.err || '未知原因').replace(/\s*\n+\s*/g, '；'),
            }
        }

        emit({ stage: 'uploading' })
        const stamp = Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex')
        baseName = await uploadImage(cfg, image, UPLOAD_PREFIX + 'base_' + stamp + '.jpg', mimeOf(image))
        // Qwen 是编辑模型，工作流没有遮罩输入：不上传遮罩，遮罩只在渲染端用于裁剪和贴回
        if (flow.usesMask) {
            maskName = await uploadImage(cfg, mask, UPLOAD_PREFIX + 'mask_' + stamp + '.png', 'image/png')
        }
        // 参考图只在 Qwen 流程上传；上面已经拦住 Flux + 参考图的组合
        if (ref && flow.arch === 'qwen') {
            refName = await uploadImage(cfg, ref, UPLOAD_PREFIX + 'ref_' + stamp + '.jpg', mimeOf(ref))
        }
        emit({ stage: 'preparing', message: '已上传图块，正在排队…' })

        const seed = cfg.seed >= 0 ? cfg.seed : randomSeed()
        // DifferentialDiffusion 只对 Flux Fill 流程有意义；旧版 ComfyUI 缺节点时跳过
        const differentialDiffusion = flow.useDifferentialDiffusion
            ? await hasNode(cfg, 'DifferentialDiffusion')
            : false
        const wf = workflowOf(cfg, { baseName, maskName, refName, prompt, seed, differentialDiffusion })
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
    OpenModelDir,
    CheckReady,
    CleanupTempOutputs: pruneTempOutputs,
    setStatusListener,
    DEFAULT_URL,
    DEFAULT_PROMPT,
    // 供 comfyui-enhance.js / comfyui-seedvr.js（放大 / 高清修复）复用底层
    // HTTP / 上传 / 轮询助手，避免把 ComfyUI 调用再抄一遍；只导出无状态的内部函数。
    __internals: {
        readConfig,
        resolveComfyDir,
        baseUrl,
        request,
        parseJson,
        probe,
        uploadImage,
        toBuffer,
        mimeOf,
        hasNode,
        collectImages,
        queueState,
        trackTempOutput,
        logTail,
        promptError,
        clampNum,
        Start,
    },
}
