// 本地 AI 的模型方案与工作流定义。
//
// 一个方案 = 一个 Workflow：自己的加载节点、模型检查项、默认参数和采样路径。
// comfyui.js 只按 cfg.workflow 精确取用，不再用 arch / loader / turbo 现场组合，
// 避免 Qwen int8、Qwen GGUF、Qwen Turbo、Flux 之间互相影响。
//
// 新增模型时：加一个 Workflow 条目（需要出现在「配置方案」里再加 PRESETS 条目），
// comfyui.js 不需要改。
//
// TODO(FLUX 3 Image Klein)：后续可新增 flux3-image-klein 流程（int8 蒸馏版，16 步 / CFG 1，
// 加载用 UNETLoader + CLIPLoader(type=flux3) + VAELoader(flux2-vae)，需要 ComfyUI 0.41+）。
// 注意它不是 Fill 模型：没有 FLUX.1 Fill 那种把遮罩拼进 img_in 的条件通道，官方模板只有
// 「参考图 + 指令编辑」，不吃遮罩。要按遮罩重绘只能用 InpaintModelConditioning（先把遮罩区
// 涂空再 VAE 编码 + noise_mask）间接实现，属于社区做法，边缘和一致性不如 Fill，通常还要
// crop/stitch 再按遮罩贴回；FLUX.2 Klein 有人这么用，FLUX 3 Klein 接入前必须实机验证。
// 因此不能复用下面 flux 流程的 usesMask / DifferentialDiffusion / FluxGuidance 连法：
// 新流程应设 usesMask=false（遮罩只在渲染端裁剪和贴回，与 Qwen 相同），提示词按编辑指令写。

const MAX_PROMPT_LEN = 1500

// 默认模型名：首次配置或目录里没扫到文件时使用
const DEFAULT_UNET = 'flux1-fill-dev-fp8.safetensors'
const DEFAULT_CLIP_L = 'clip_l.safetensors'
const DEFAULT_T5 = 't5xxl_fp8_e4m3fn.safetensors'
const DEFAULT_VAE = 'ae.safetensors'
const DEFAULT_QWEN_UNET = 'qwen_image_2.1_int8_convrot.safetensors'
const DEFAULT_QWEN_CLIP = 'qwen3vl_8b_int8_convrot.safetensors'
const DEFAULT_QWEN_VAE = 'qwen_image_2.1_vae_bf16.safetensors'
const DEFAULT_QWEN_TURBO_UNET = 'qwen_image_2.1_turbo_int8_convrot.safetensors'
const DEFAULT_QWEN_GGUF_BASE_UNET = 'qwen_image_2.1_Q4_K_M.gguf'
const DEFAULT_QWEN_GGUF_UNET = 'qwen_image_2.1_turbo_Q4_K_M.gguf'
const DEFAULT_QWEN_GGUF_CLIP = 'Qwen3-VL-8B-Instruct-Q4_K_M.gguf'

// 模型下载信息：就绪检查发现文件缺失时，把下载页和应放的相对目录一起交给界面弹框。
// 优先用 ModelScope（国内可直接访问）；file 是仓库里的实际文件名，和程序默认名不一致时
// 用 note 提醒改名（或改设置里的模型名），否则 ComfyUI 仍然找不到。
const MODEL_DOWNLOADS = {
    [DEFAULT_UNET]: {
        url: 'https://www.modelscope.cn/models/1038lab/FLUX.1-Fill-dev_fp8',
        file: 'FLUX.1-Fill-dev_fp8.safetensors',
        note: '仓库里的文件叫 FLUX.1-Fill-dev_fp8.safetensors，下载后改名为 flux1-fill-dev-fp8.safetensors，或在设置里填写实际文件名。',
    },
    [DEFAULT_CLIP_L]: {
        url: 'https://www.modelscope.cn/models/AI-ModelScope/flux_text_encoders',
        file: 'clip_l.safetensors',
    },
    [DEFAULT_T5]: {
        url: 'https://www.modelscope.cn/models/AI-ModelScope/flux_text_encoders',
        file: 't5xxl_fp8_e4m3fn.safetensors',
    },
    [DEFAULT_VAE]: {
        url: 'https://www.modelscope.cn/models/black-forest-labs/FLUX.1-schnell',
        file: 'ae.safetensors',
    },
    [DEFAULT_QWEN_UNET]: {
        url: 'https://www.modelscope.cn/models/Comfy-Org/Qwen-Image-2.1',
        file: 'diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
    },
    [DEFAULT_QWEN_TURBO_UNET]: {
        url: 'https://www.modelscope.cn/models/Comfy-Org/Qwen-Image-2.1',
        file: 'diffusion_models/qwen_image_2.1_turbo_int8_convrot.safetensors',
    },
    [DEFAULT_QWEN_CLIP]: {
        url: 'https://www.modelscope.cn/models/Comfy-Org/Qwen-Image-2.1',
        file: 'text_encoders/qwen3vl_8b_int8_convrot.safetensors',
    },
    [DEFAULT_QWEN_VAE]: {
        url: 'https://www.modelscope.cn/models/Comfy-Org/Qwen-Image-2.1',
        file: 'vae/qwen_image_2.1_vae_bf16.safetensors',
    },
    [DEFAULT_QWEN_GGUF_UNET]: {
        url: 'https://www.modelscope.cn/models/Abiray/Qwen-Image-2.1-Turbo-GGUF',
        file: 'qwen_image_2.1_turbo_Q4_K_M.gguf',
    },
    [DEFAULT_QWEN_GGUF_BASE_UNET]: {
        url: 'https://www.modelscope.cn/models/Abiray/Qwen-Image-2.1-GGUF',
        file: 'qwen_image_2.1_Q4_K_M.gguf',
    },
    [DEFAULT_QWEN_GGUF_CLIP]: {
        url: 'https://www.modelscope.cn/models/Qwen/Qwen3-VL-8B-Instruct-GGUF',
        file: 'Qwen3VL-8B-Instruct-Q4_K_M.gguf',
        note: '仓库里的文件叫 Qwen3VL-8B-Instruct-Q4_K_M.gguf（第二个单词少一个短横线），下载后改名为 Qwen3-VL-8B-Instruct-Q4_K_M.gguf，或在设置里填写实际文件名。',
    },
}

// Flux Fill 的 GGUF 权重目前只有 Hugging Face 上的社区量化，ModelScope 没有镜像。
const FLUX_GGUF_DOWNLOAD = {
    url: 'https://huggingface.co/YarvixPA/FLUX.1-Fill-dev-GGUF',
    file: 'flux1-fill-dev-Q4_K.gguf',
    note: 'Flux Fill 的 GGUF 版权重暂未上架 ModelScope，需要从 Hugging Face 下载；下载后把文件放进 models\\diffusion_models。',
}

// Turbo checkpoint 内置的固定 sigma 表（8 步）：官方模板用 ManualSigmas 原样传入。
// 改步数或换成普通 scheduler 会明显掉质量，所以 Turbo 流程把 steps / CFG 锁死。
const TURBO_STEPS = 8
const TURBO_SIGMAS = '1.0, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568, 0'

// Qwen 是编辑模型，用户写什么就交什么；留空时给一句通用的去除指令（否则模型没有指令可用）。
const QWEN_DEFAULT_PROMPT = 'Remove the object or watermark and fill the area with the surrounding background'
function qwenPromptText(prompt) {
    return (String(prompt || '').trim() || QWEN_DEFAULT_PROMPT).slice(0, MAX_PROMPT_LEN)
}

function modelSpec(field, label, node, input, folder, download) {
    return { field, label, node, input, folder, download: download || null }
}

// 加载节点按流程固定：safetensors 用 ComfyUI 自带 loader，GGUF 用 ComfyUI-GGUF 的 loader，
// 不再在运行时根据扩展名切换。
function fluxLoaders(gguf) {
    return {
        gguf,
        unet: gguf ? 'UnetLoaderGGUF' : 'UNETLoader',
        clip: gguf ? 'DualCLIPLoaderGGUF' : 'DualCLIPLoader',
        vae: 'VAELoader',
    }
}
function qwenLoaders(gguf) {
    return {
        gguf,
        unet: gguf ? 'UnetLoaderGGUF' : 'UNETLoader',
        clip: gguf ? 'CLIPLoaderGGUF' : 'CLIPLoader',
        vae: 'VAELoader',
    }
}

// DifferentialDiffusion 按采样进度逐步扩大重绘区域，减少遮罩边缘的接缝 / 光晕。
// 只对 Flux Fill 生效；旧版 ComfyUI 缺节点时由 comfyui.js 探测后跳过。
function addDifferentialDiffusion(wf) {
    const sampler = Object.values(wf).find((n) => n && n.class_type === 'KSampler')
    if (!sampler || !sampler.inputs || !sampler.inputs.model) return
    wf['90'] = { class_type: 'DifferentialDiffusion', inputs: { model: sampler.inputs.model, strength: 1 } }
    sampler.inputs.model = ['90', 0]
}

// ===== Flux Fill =====
// 节点连法与 ComfyUI 官方 flux_fill_inpaint_example 一致：
//   UNET -> DifferentialDiffusion -> KSampler
//   正向提示词 -> FluxGuidance(30) -> InpaintModelConditioning(noise_mask=true)
//   负向条件 = 正向条件 ConditioningZeroOut（cfg 固定 1，负面不参与计算，但结构与官方相同）
function buildFlux(loaders) {
    return (cfg, ctx) => {
        const neg = String(cfg.negative || '').slice(0, MAX_PROMPT_LEN)
        const wf = {
            1: loaders.gguf
                ? { class_type: loaders.unet, inputs: { unet_name: cfg.unet } }
                : { class_type: loaders.unet, inputs: { unet_name: cfg.unet, weight_dtype: cfg.weightDtype } },
            2: {
                class_type: loaders.clip,
                inputs: { clip_name1: cfg.clipL, clip_name2: cfg.t5, type: 'flux' },
            },
            3: { class_type: loaders.vae, inputs: { vae_name: cfg.vae } },
            4: { class_type: 'LoadImage', inputs: { image: ctx.baseName } },
            5: { class_type: 'LoadImageMask', inputs: { image: ctx.maskName, channel: 'red' } },
            6: { class_type: 'CLIPTextEncode', inputs: { text: ctx.prompt, clip: ['2', 0] } },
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
                    seed: ctx.seed,
                    steps: cfg.steps,
                    cfg: 1.0,
                    sampler_name: cfg.sampler,
                    scheduler: cfg.scheduler,
                    positive: ['9', 0],
                    negative: ['9', 1],
                    latent_image: ['9', 2],
                    // 普通填充固定 1.0；高清修复（SeedVR2）走独立工作流，不经过这里
                    denoise: 1.0,
                },
            },
            11: { class_type: 'VAEDecode', inputs: { samples: ['10', 0], vae: ['3', 0] } },
            12: { class_type: 'PreviewImage', inputs: { images: ['11', 0] } },
        }
        if (ctx.differentialDiffusion) addDifferentialDiffusion(wf)
        return wf
    }
}

// ===== Qwen-Image 2.1 =====
// Qwen-Image 2.1 是图像编辑模型，没有遮罩输入：TextEncodeQwenImage21 把参考图（ROI）编码进
// 提示词序列，同时输出一张「与参考图同尺寸的空 latent」，采样必须用这张 latent——这是官方
// Image Edit blueprint 的连法。模型会重绘整块 ROI，遮罩只参与渲染端合成（只贴回遮罩内）。
// 之前接 VAEEncode + SetLatentNoiseMask 是错的：编辑模型训练时从整图噪声开始去噪，
// 看到「未加噪的原图 latent + 局部噪声」会保留原图结构（水印原样留下）或把结构画乱；
// 再加上 CFG 1 让提示词几乎不生效，就成了「基本没有效果 / 效果诡异」。
function qwenEncodeNodes(loaders, cfg, ctx) {
    const wf = {
        1: loaders.gguf
            ? { class_type: loaders.unet, inputs: { unet_name: cfg.qwenUnet } }
            : { class_type: loaders.unet, inputs: { unet_name: cfg.qwenUnet, weight_dtype: 'default' } },
        2: {
            class_type: loaders.clip,
            inputs: { clip_name: cfg.qwenClip, type: 'qwen_image', device: cfg.textDevice || 'default' },
        },
        3: { class_type: loaders.vae, inputs: { vae_name: cfg.qwenVae } },
        4: { class_type: 'LoadImage', inputs: { image: ctx.baseName } },
        5: {
            class_type: 'TextEncodeQwenImage21',
            inputs: {
                clip: ['2', 0],
                prompt: qwenPromptText(ctx.prompt),
                negative_prompt: String(cfg.negative || '').slice(0, MAX_PROMPT_LEN),
                vae: ['3', 0],
                // 0：参考图保持自身尺寸（对齐到 32），输出 latent 与第一张图（ROI）同尺寸，贴回时不用缩放
                resolution: 0,
                'images.image_1': ['4', 0],
            },
        },
    }
    // 参考图（可选）：官方 TextEncodeQwenImage21 的 images 是 Autogrow 输入，
    // 图1 = 要编辑的 ROI，图2 = 用户选的参考图；输出 latent 仍取决于图1。
    // 节点放在 20 之后，避免和采样节点（6~12）的编号冲突。
    if (ctx.refName) {
        wf[20] = { class_type: 'LoadImage', inputs: { image: ctx.refName } }
        wf[5].inputs['images.image_2'] = ['20', 0]
    }
    return wf
}

// 普通 Qwen 流程：KSampler，CFG 用方案里的 4（官方 blueprint 值）；1 时负面提示词和指令都不起作用。
function qwenBaseSampler(cfg, seed) {
    return {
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

// Turbo 流程：官方模板用 RandomNoise + CFGGuider + KSamplerSelect + ManualSigmas +
// SamplerCustomAdvanced，sigma 表固定在 checkpoint 里，不能换成 KSampler 的 steps / scheduler；
// CFG 写死 1（>1 会过曝、出伪影），负面提示词不参与计算。
function qwenTurboSampler(seed) {
    return {
        6: { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
        7: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
        8: { class_type: 'CFGGuider', inputs: { model: ['1', 0], positive: ['5', 0], negative: ['5', 1], cfg: 1 } },
        9: { class_type: 'ManualSigmas', inputs: { sigmas: TURBO_SIGMAS } },
        10: {
            class_type: 'SamplerCustomAdvanced',
            inputs: {
                noise: ['6', 0],
                guider: ['8', 0],
                sampler: ['7', 0],
                sigmas: ['9', 0],
                latent_image: ['5', 2],
            },
        },
        11: { class_type: 'VAEDecode', inputs: { samples: ['10', 0], vae: ['3', 0] } },
        12: { class_type: 'PreviewImage', inputs: { images: ['11', 0] } },
    }
}

function buildQwen(loaders, turbo) {
    return (cfg, ctx) => {
        const wf = qwenEncodeNodes(loaders, cfg, ctx)
        Object.assign(wf, turbo ? qwenTurboSampler(ctx.seed) : qwenBaseSampler(cfg, ctx.seed))
        return wf
    }
}

const QWEN_EXTRA_NODES = ['TextEncodeQwenImage21']
const QWEN_TURBO_EXTRA_NODES = QWEN_EXTRA_NODES.concat([
    'RandomNoise', 'KSamplerSelect', 'CFGGuider', 'ManualSigmas', 'SamplerCustomAdvanced',
])

// ===== 工作流条目 =====
class Workflow {
    constructor(spec) {
        this.id = spec.id
        this.name = spec.name
        this.arch = spec.arch
        this.loader = spec.loader
        this.turbo = !!spec.turbo
        this.defaults = spec.defaults || {}
        this.defaultSteps = spec.defaultSteps
        this.defaultGuidance = spec.defaultGuidance
        this.defaultSampler = spec.defaultSampler || 'euler'
        this.defaultScheduler = spec.defaultScheduler || 'normal'
        this.defaultMaxSide = spec.defaultMaxSide || 1024
        this.stepOptions = spec.stepOptions || [spec.defaultSteps]
        // Turbo 这类固定采样路径：配置里的 steps / CFG 不允许改
        this.lockedSteps = spec.lockedSteps || 0
        this.lockedGuidance = spec.lockedGuidance == null ? null : spec.lockedGuidance
        this.useDifferentialDiffusion = !!spec.useDifferentialDiffusion
        // 只有真正接受遮罩的流程才上传遮罩；Qwen 是编辑模型，遮罩只用于裁剪 / 贴回
        this.usesMask = !!spec.usesMask
        this.modelSpecs = spec.modelSpecs || []
        this.extraNodes = spec.extraNodes || []
        this._build = spec.build
    }

    // 就绪检查：本流程自己的节点清单 + 本流程要用的模型（名字从当前配置取）
    requirements(cfg) {
        const nodes = []
        for (const m of this.modelSpecs) if (!nodes.includes(m.node)) nodes.push(m.node)
        for (const n of this.extraNodes) if (!nodes.includes(n)) nodes.push(n)
        const defaults = this.defaults || {}
        const models = this.modelSpecs.map((m) => {
            const name = String((cfg && cfg[m.field]) || '')
            return {
                field: m.field,
                label: m.label,
                folder: m.folder,
                node: m.node,
                input: m.input,
                name,
                // 下载信息按「方案默认文件名」取：用户手填其它量化版时，仍能指向同一个仓库
                download: m.download || MODEL_DOWNLOADS[defaults[m.field]] || MODEL_DOWNLOADS[name] || null,
            }
        })
        return { nodes, models, plugin: this.plugin }
    }

    get plugin() {
        return this.modelSpecs.some((m) => /GGUF/i.test(m.node)) ? 'ComfyUI-GGUF' : ''
    }

    build(cfg, ctx) {
        return this._build(cfg, ctx)
    }

    get meta() {
        return { id: this.id, name: this.name, arch: this.arch, loader: this.loader, turbo: this.turbo }
    }
}

const WORKFLOW_LIST = [
    new Workflow({
        id: 'flux-fill-fp8',
        name: 'Flux Fill fp8',
        arch: 'flux',
        loader: 'safetensors',
        defaultSteps: 20,
        defaultGuidance: 30,
        defaultScheduler: 'normal',
        defaultMaxSide: 1024,
        stepOptions: [8, 12, 20],
        useDifferentialDiffusion: true,
        usesMask: true,
        defaults: { unet: DEFAULT_UNET, clipL: DEFAULT_CLIP_L, t5: DEFAULT_T5, vae: DEFAULT_VAE },
        modelSpecs: [
            modelSpec('unet', '扩散模型', 'UNETLoader', 'unet_name', 'models/diffusion_models'),
            modelSpec('clipL', 'CLIP-L', 'DualCLIPLoader', 'clip_name1', 'models/text_encoders'),
            modelSpec('t5', 'T5 文本编码器', 'DualCLIPLoader', 'clip_name2', 'models/text_encoders'),
            modelSpec('vae', 'VAE', 'VAELoader', 'vae_name', 'models/vae'),
        ],
        build: buildFlux(fluxLoaders(false)),
    }),
    new Workflow({
        id: 'flux-fill-gguf',
        name: 'Flux Fill GGUF',
        arch: 'flux',
        loader: 'gguf',
        defaultSteps: 20,
        defaultGuidance: 30,
        defaultScheduler: 'normal',
        defaultMaxSide: 1024,
        stepOptions: [8, 12, 20],
        useDifferentialDiffusion: true,
        usesMask: true,
        defaults: { vae: DEFAULT_VAE },
        modelSpecs: [
            modelSpec('unet', '扩散模型', 'UnetLoaderGGUF', 'unet_name', 'models/diffusion_models', FLUX_GGUF_DOWNLOAD),
            modelSpec('clipL', 'CLIP-L', 'DualCLIPLoaderGGUF', 'clip_name1', 'models/text_encoders'),
            modelSpec('t5', 'T5 文本编码器', 'DualCLIPLoaderGGUF', 'clip_name2', 'models/text_encoders'),
            modelSpec('vae', 'VAE', 'VAELoader', 'vae_name', 'models/vae'),
        ],
        build: buildFlux(fluxLoaders(true)),
    }),
    new Workflow({
        id: 'qwen-image-2.1-int8',
        name: 'Qwen-Image 2.1 int8',
        arch: 'qwen',
        loader: 'safetensors',
        defaultSteps: 25,
        defaultGuidance: 4,
        defaultScheduler: 'simple',
        defaultMaxSide: 1024,
        stepOptions: [8, 12, 25],
        defaults: { qwenUnet: DEFAULT_QWEN_UNET, qwenClip: DEFAULT_QWEN_CLIP, qwenVae: DEFAULT_QWEN_VAE },
        extraNodes: QWEN_EXTRA_NODES,
        modelSpecs: [
            modelSpec('qwenUnet', '扩散模型', 'UNETLoader', 'unet_name', 'models/diffusion_models'),
            modelSpec('qwenClip', '文本编码器', 'CLIPLoader', 'clip_name', 'models/text_encoders'),
            modelSpec('qwenVae', 'VAE', 'VAELoader', 'vae_name', 'models/vae'),
        ],
        build: buildQwen(qwenLoaders(false), false),
    }),
    new Workflow({
        id: 'qwen-image-2.1-gguf',
        name: 'Qwen-Image 2.1 GGUF',
        arch: 'qwen',
        loader: 'gguf',
        defaultSteps: 25,
        defaultGuidance: 4,
        defaultScheduler: 'simple',
        defaultMaxSide: 1024,
        stepOptions: [8, 12, 25],
        defaults: { qwenUnet: DEFAULT_QWEN_GGUF_BASE_UNET, qwenClip: DEFAULT_QWEN_GGUF_CLIP, qwenVae: DEFAULT_QWEN_VAE },
        extraNodes: QWEN_EXTRA_NODES,
        modelSpecs: [
            modelSpec('qwenUnet', '扩散模型', 'UnetLoaderGGUF', 'unet_name', 'models/diffusion_models'),
            modelSpec('qwenClip', '文本编码器', 'CLIPLoaderGGUF', 'clip_name', 'models/text_encoders'),
            modelSpec('qwenVae', 'VAE', 'VAELoader', 'vae_name', 'models/vae'),
        ],
        build: buildQwen(qwenLoaders(true), false),
    }),
    new Workflow({
        id: 'qwen-image-2.1-turbo-int8',
        name: 'Qwen-Image 2.1 Turbo int8',
        arch: 'qwen',
        loader: 'safetensors',
        turbo: true,
        defaultSteps: TURBO_STEPS,
        defaultGuidance: 1,
        defaultScheduler: 'simple',
        defaultMaxSide: 1024,
        stepOptions: [TURBO_STEPS],
        lockedSteps: TURBO_STEPS,
        lockedGuidance: 1,
        defaults: { qwenUnet: DEFAULT_QWEN_TURBO_UNET, qwenClip: DEFAULT_QWEN_CLIP, qwenVae: DEFAULT_QWEN_VAE },
        extraNodes: QWEN_TURBO_EXTRA_NODES,
        modelSpecs: [
            modelSpec('qwenUnet', '扩散模型', 'UNETLoader', 'unet_name', 'models/diffusion_models'),
            modelSpec('qwenClip', '文本编码器', 'CLIPLoader', 'clip_name', 'models/text_encoders'),
            modelSpec('qwenVae', 'VAE', 'VAELoader', 'vae_name', 'models/vae'),
        ],
        build: buildQwen(qwenLoaders(false), true),
    }),
    new Workflow({
        id: 'qwen-image-2.1-turbo-gguf',
        name: 'Qwen-Image 2.1 Turbo GGUF',
        arch: 'qwen',
        loader: 'gguf',
        turbo: true,
        defaultSteps: TURBO_STEPS,
        defaultGuidance: 1,
        defaultScheduler: 'simple',
        defaultMaxSide: 768,
        stepOptions: [TURBO_STEPS],
        lockedSteps: TURBO_STEPS,
        lockedGuidance: 1,
        defaults: { qwenUnet: DEFAULT_QWEN_GGUF_UNET, qwenClip: DEFAULT_QWEN_GGUF_CLIP, qwenVae: DEFAULT_QWEN_VAE },
        extraNodes: QWEN_TURBO_EXTRA_NODES,
        modelSpecs: [
            modelSpec('qwenUnet', '扩散模型', 'UnetLoaderGGUF', 'unet_name', 'models/diffusion_models'),
            modelSpec('qwenClip', '文本编码器', 'CLIPLoaderGGUF', 'clip_name', 'models/text_encoders'),
            modelSpec('qwenVae', 'VAE', 'VAELoader', 'vae_name', 'models/vae'),
        ],
        build: buildQwen(qwenLoaders(true), true),
    }),
]

const WORKFLOWS = {}
for (const w of WORKFLOW_LIST) WORKFLOWS[w.id] = w

// 旧配置没有 workflow 字段时的映射：按架构 + 加载方式 + 是否 Turbo 选一个流程。
function workflowFor(arch, loader, turbo) {
    const a = arch === 'qwen' ? 'qwen' : 'flux'
    const gguf = loader === 'gguf'
    if (a === 'qwen') {
        if (turbo) return gguf ? WORKFLOWS['qwen-image-2.1-turbo-gguf'] : WORKFLOWS['qwen-image-2.1-turbo-int8']
        return gguf ? WORKFLOWS['qwen-image-2.1-gguf'] : WORKFLOWS['qwen-image-2.1-int8']
    }
    return gguf ? WORKFLOWS['flux-fill-gguf'] : WORKFLOWS['flux-fill-fp8']
}

// 内置「配置方案」：引用上面的 workflow，并带上界面要展示的模型名和参数。
// 步数不参与方案匹配；stepOptions 给前台下拉用。
const PRESETS = [
    {
        id: 'flux-fill-fp8-12g',
        workflow: 'flux-fill-fp8',
        arch: 'flux',
        loader: 'safetensors',
        turbo: false,
        name: 'Flux Fill fp8 · 12G 以上显存（默认）',
        note: 'Flux Fill 局部重绘（官方示例参数）：20 步 / 引导 30 / euler + normal / 最长边 1024；步数可选 8 / 12 / 20，越少越快、但接缝和细节会变差',
        unet: DEFAULT_UNET,
        clipL: DEFAULT_CLIP_L,
        t5: DEFAULT_T5,
        vae: DEFAULT_VAE,
        weightDtype: 'fp8_e4m3fn',
        textDevice: 'default',
        lowvram: false,
        steps: 20,
        stepOptions: [8, 12, 20],
        guidance: 30,
        maxSide: 1024,
    },
    {
        id: 'qwen-image-2.1-int8',
        workflow: 'qwen-image-2.1-int8',
        arch: 'qwen',
        loader: 'safetensors',
        turbo: false,
        name: 'Qwen-Image 2.1 int8 · 12G 以上显存',
        note: 'Qwen-Image 2.1 编辑模型：25 步 / CFG 4 / 最长边 1024；步数可选 8 / 12 / 25，嫌慢选 12 或 8；需要较新的 ComfyUI',
        qwenUnet: DEFAULT_QWEN_UNET,
        qwenClip: DEFAULT_QWEN_CLIP,
        qwenVae: DEFAULT_QWEN_VAE,
        textDevice: 'default',
        lowvram: false,
        steps: 25,
        stepOptions: [8, 12, 25],
        guidance: 4,
        maxSide: 1024,
    },
    {
        id: 'qwen-image-2.1-turbo-int8-12g',
        workflow: 'qwen-image-2.1-turbo-int8',
        arch: 'qwen',
        loader: 'safetensors',
        turbo: true,
        name: 'Qwen-Image 2.1 Turbo int8 · 12G 以上显存（更快）',
        note: '官方 8 步蒸馏版 int8：显存占用和 int8 方案一样（Turbo 只减少步数，不减小权重），固定 8 步、CFG 1，模型和文本编码器都留在显卡上，最长边 1024；比 25 步方案快约 3 倍，细节略弱，负面提示词不生效。12G 以上可全放显卡，显存更紧时需要换页、会慢一些',
        qwenUnet: DEFAULT_QWEN_TURBO_UNET,
        qwenClip: DEFAULT_QWEN_CLIP,
        qwenVae: DEFAULT_QWEN_VAE,
        textDevice: 'default',
        lowvram: false,
        steps: TURBO_STEPS,
        stepOptions: [TURBO_STEPS],
        guidance: 1,
        maxSide: 1024,
    },
    {
        id: 'qwen-image-2.1-turbo-int8-8g',
        workflow: 'qwen-image-2.1-turbo-int8',
        arch: 'qwen',
        loader: 'safetensors',
        turbo: true,
        name: 'Qwen-Image 2.1 Turbo int8 · 8G 显存（免 GGUF，需大内存）',
        note: '官方 8 步蒸馏版 int8，不用装 ComfyUI-GGUF：固定 8 步、CFG 1，文本编码器放 CPU、启动加 --lowvram，最长边 768（显存更紧时降到 640 / 512）。建议 32GB 内存：int8 文本编码器 8.7GB 要放 CPU，--lowvram 下扩散模型 6.8GB 也会暂存在内存，只有 16GB 会很吃紧、频繁读写页面文件；内存不够就改用 GGUF 版（Q4 权重 + Q4 编码器合计约 9GB）。CFG 1 时负面提示词不生效',
        qwenUnet: DEFAULT_QWEN_TURBO_UNET,
        qwenClip: DEFAULT_QWEN_CLIP,
        qwenVae: DEFAULT_QWEN_VAE,
        textDevice: 'cpu',
        lowvram: true,
        steps: TURBO_STEPS,
        stepOptions: [TURBO_STEPS],
        guidance: 1,
        maxSide: 768,
    },
    {
        id: 'qwen-image-2.1-turbo-gguf-8g',
        workflow: 'qwen-image-2.1-turbo-gguf',
        arch: 'qwen',
        loader: 'gguf',
        turbo: true,
        name: 'Qwen-Image 2.1 Turbo GGUF · 8G 显存',
        note: '官方 8 步蒸馏模型（Q4_K_M GGUF）+ Q4 文本编码器：固定 8 步、CFG 1，文本编码器放 CPU、启动加 --lowvram，最长边 768。选 GGUF 是为了在 8G 上换速度、也省内存：Q4 权重约 4.3GB、Q4 编码器约 4.5GB，16GB 内存就够；int8 方案要频繁换页、还建议 32GB 内存（不想装插件可以用「Turbo int8 · 8G」方案，更慢但细节更好）。CFG 1 时负面提示词不生效；需要先安装 ComfyUI-GGUF 插件，文件名以本地实际下载的为准',
        qwenUnet: DEFAULT_QWEN_GGUF_UNET,
        qwenClip: DEFAULT_QWEN_GGUF_CLIP,
        qwenVae: DEFAULT_QWEN_VAE,
        textDevice: 'cpu',
        lowvram: true,
        steps: TURBO_STEPS,
        stepOptions: [TURBO_STEPS],
        guidance: 1,
        maxSide: 768,
    },
]

function decoratePresets() {
    return PRESETS.map((p) => {
        const wf = WORKFLOWS[p.workflow]
        return Object.assign({}, p, {
            requirements: wf ? wf.requirements(p) : { nodes: [], models: [], plugin: '' },
            workflowName: wf ? wf.name : '',
        })
    })
}

function listWorkflows() {
    return WORKFLOW_LIST.map((w) => w.meta)
}

module.exports = {
    MAX_PROMPT_LEN,
    TURBO_STEPS,
    DEFAULT_UNET,
    DEFAULT_CLIP_L,
    DEFAULT_T5,
    DEFAULT_VAE,
    DEFAULT_QWEN_UNET,
    DEFAULT_QWEN_CLIP,
    DEFAULT_QWEN_VAE,
    DEFAULT_QWEN_TURBO_UNET,
    DEFAULT_QWEN_GGUF_UNET,
    DEFAULT_QWEN_GGUF_CLIP,
    WORKFLOWS,
    WORKFLOW_LIST,
    PRESETS,
    workflowFor,
    decoratePresets,
    listWorkflows,
}
