// 磨皮预览 / 导出的 WebGL2 渲染层
//
// 思路（第三代算法：三频带频率分离 + 局部对比度补偿）
//
//   1. 在**线性光**里取亮度 I，乘上皮肤蒙版（premultiplied）得到 (I·m, m)；
//      所有模糊都在「只统计皮肤」的归一化空间里做，除回来就是皮肤自己的局部基准。
//   2. 三个半径都是**图像空间**的（按脸宽取百分比），再乘当前缩放换算到工作像素，
//      所以同一张图在 25% / 100% / 200% 下量到的频带是同一条 —— 预览和导出一致。
//        rPore  = 0.15% 脸宽   → 毛孔层
//        rMid   = 0.6% 脸宽    → 细纹 / 斑块分界（≈ 24MP 原片的 6~12px，和影楼频率分离同量级）
//        rLarge = 5% 脸宽      → 大尺度光照
//   3. 三个带：
//        fine   = I - L(rPore)              毛孔 / 绒毛（0~3px）
//        mid    = L(rPore) - L(rMid)        细纹（3~12px）
//        blotch = L(rMid) - L(rLarge)       斑块 / 肤色不均（12~100px）
//      注意「糊」的根因不是高频丢了，而是低频被压掉之后**局部对比度**下降。所以这里
//      一律用显式带通，毛孔层原样不动，绝不会被误当成斑块层吃掉。
//   4. 合成：
//        dI = -k·m·softknee(blotch)         斑块用软膝压：小偏差全压，鼻影 / 下颌这类
//                                           大结构基本不动
//             -k·m·uMidK·mid                质感低时额外匀掉一点细纹
//             +m²·k·(texGain + clarity)·fine 对比度补偿：把被压低频带走的那部分
//                                           「脆感」加回去（影楼流程的高反差保留）；
//                                           乘 m² 是为了在头发 / 衣领交界上不放大边缘
//             -spot                         小斑点 / 痘印：把局部离群的像素拉回 mid
//                                           半径的基准（相当于自动修复画笔），
//                                           平滑光影在这个尺度上近乎线性，不会被误伤
//      前几项再过一道相对亮度限幅，杜绝强边缘光晕；去斑项放在限幅之后，
//      否则暗处的斑点会被自己的亮度卡住、拉不回来。
//   5. 色度（gamma 空间，更接近视觉）：小色差（肤色不均）按软膝压掉，强离群的
//      色斑（痘印 / 红斑）单独拉回基准，大面积肤色渐变和唇色保留，避免塑料感。
//
// 半径用小整数级别的降采样实现「连续」变化：level = ceil(log2(r / 12))，
// 级内半径 r / 2^level 是实数，所以拖滑块不会跳档。预览和导出共用同一套 shader。
// 导出用 1024² 瓦片 + halo（halo 覆盖最大一级模糊的全部支撑范围）。
(function (root) {
    'use strict'

    const CFG = {
        EXPORT_TILE: 1024,
        MAX_BLUR_RADIUS: 12,      // 单级盒模糊半宽上限（两遍 ≈ 高斯）
        LEVEL_MAX: 5,             // 最多 1/32 降采样（大脸 rLarge 也能连续变化）
        CROP_MAX: 4096,
        CROP_MAX_PIXELS: 8.3e6,
        EXPORT_HALO: 6,
        R_PORE: 0.0015,           // 毛孔层尺度（相对脸宽）
        R_MID: 0.006,             // 细纹 / 斑块分界
        R_LARGE: 0.05,            // 大尺度光照
        TAU: 0.05,                // 斑块软膝（相对当前亮度）：小偏差全压，大结构保留
        CLARITY: 0.25,            // 每 1.0 磨皮强度补回的局部对比度
        MID_REMOVE: 0.35,         // 质感调到最低时额外压掉的中频比例
        TEX_GAIN: 1.0,            // 「质感」滑块 -> 毛孔层增益的幅度（0 最平，1 最锐）
        CR_KNEE: 0.040,           // 匀肤：只压小于这个色度偏差的部分
        SPOT_LO: 0.07,            // 小斑点判定下限（相对局部基准）
        SPOT_HI: 0.22,            // 超过这个偏差视为斑点，整块拉回基准
        SPOT_K_LO: 0.06,          // 磨皮强度到多少开始去斑
        SPOT_K_HI: 0.32,          // 到多少去斑拉满
        CR_SPOT_LO: 0.055,        // 色斑（痘印 / 局部红斑）判定下限
        CR_SPOT_HI: 0.12,
        CORR_LIMIT: 0.34,         // 明暗修正上限（相对当前亮度）
    }

    function clamp01(v) {
        v = +v
        if (!isFinite(v)) return 0
        return v < 0 ? 0 : (v > 1 ? 1 : v)
    }

    function smoothstep01(a, b, x) {
        if (!(b > a)) return x >= b ? 1 : 0
        let t = (x - a) / (b - a)
        t = t < 0 ? 0 : (t > 1 ? 1 : t)
        return t * t * (3 - 2 * t)
    }

    const VERT = `#version 300 es
void main() {
    vec2 p = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
    gl_Position = vec4(p, 0.0, 1.0);
}`

    // 预览 / 瓦片导出共用的坐标变换：把屏幕像素换算成原图像素 p
    const VIEW_PRELUDE = `
uniform vec2  uImageSize;
uniform int   uMode;          // 0=预览 1=瓦片导出
uniform vec2  uViewCenter;
uniform float uViewScale;
uniform float uViewAngle;
uniform vec2  uTileOrigin;

vec2 viewPoint(vec2 frag, float flipH) {
    vec2 px = vec2(frag.x, flipH - frag.y);
    vec2 p;
    if (uMode == 0) {
        vec2 d = px - uViewCenter;
        float c = cos(-uViewAngle);
        float s = sin(-uViewAngle);
        vec2 l = vec2(d.x * c - d.y * s, d.x * s + d.y * c);
        p = l / uViewScale + uImageSize * 0.5;
        if (p.x < 0.0 || p.y < 0.0 || p.x > uImageSize.x - 0.5 || p.y > uImageSize.y - 0.5) {
            return vec2(-1.0);
        }
    } else {
        p = uTileOrigin + px;
    }
    return p;
}`

    const COLOR_PRELUDE = `
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);   // 线性光亮度（BT.709）
const vec3 W601 = vec3(0.299, 0.587, 0.114);      // gamma 空间 YCbCr 用的亮度

vec3 srgbToLin(vec3 c) {
    vec3 lo = c / 12.92;
    vec3 hi = pow((c + 0.055) / 1.055, vec3(2.4));
    return mix(lo, hi, step(vec3(0.04045), c));
}

vec3 linToSrgb(vec3 c) {
    c = max(c, vec3(0.0));
    vec3 lo = c * 12.92;
    vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
    return mix(lo, hi, step(vec3(0.0031308), c));
}

float cbOf(vec3 c) { return 0.5 + dot(c, vec3(-0.168736, -0.331264, 0.5)); }
float crOf(vec3 c) { return 0.5 + dot(c, vec3(0.5, -0.418688, -0.081312)); }

vec3 yccToRgb(float y, float cb, float cr) {
    return vec3(
        y + 1.402 * (cr - 0.5),
        y - 0.344136 * (cb - 0.5) - 0.714136 * (cr - 0.5),
        y + 1.772 * (cb - 0.5));
}`

    // prep A：线性光亮度 × 蒙版权重，以及蒙版权重本身（归一化用）
    const PREP_L = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uSource;
uniform sampler2D uMask;
uniform vec2  uSrcOrigin;
uniform vec2  uSrcSize;
uniform float uFlipH;
uniform vec2  uTileSize;
out vec4 oColor;
${VIEW_PRELUDE}
${COLOR_PRELUDE}
void main() {
    vec2 p = viewPoint(gl_FragCoord.xy, uFlipH);
    if (p.x < 0.0) discard;
    vec2 uv = (p - uSrcOrigin) / uSrcSize;
    vec3 lin = srgbToLin(clamp(texture(uSource, uv).rgb, 0.0, 1.0));
    float m = texture(uMask, p / uImageSize).r;
    float I = dot(lin, LUMA);
    oColor = vec4(I * m, m, 0.0, 0.0);
}`

    // prep C：gamma 空间的 CbCr + 蒙版权重（匀肤用）
    const PREP_C = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uSource;
uniform sampler2D uMask;
uniform vec2  uSrcOrigin;
uniform vec2  uSrcSize;
uniform float uFlipH;
out vec4 oColor;
${VIEW_PRELUDE}
${COLOR_PRELUDE}
void main() {
    vec2 p = viewPoint(gl_FragCoord.xy, uFlipH);
    if (p.x < 0.0) discard;
    vec2 uv = (p - uSrcOrigin) / uSrcSize;
    vec3 c = clamp(texture(uSource, uv).rgb, 0.0, 1.0);
    float m = texture(uMask, p / uImageSize).r;
    oColor = vec4(cbOf(c) * m, crOf(c) * m, m, 0.0);
}`

    const DOWN = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uSrcSize;
uniform vec2 uDstSize;
out vec4 oColor;
void main() {
    vec2 uv = gl_FragCoord.xy / uDstSize;
    vec2 t = 0.5 / uSrcSize;
    vec4 c = texture(uTex, uv + vec2(-t.x, -t.y));
    c += texture(uTex, uv + vec2( t.x, -t.y));
    c += texture(uTex, uv + vec2(-t.x,  t.y));
    c += texture(uTex, uv + vec2( t.x,  t.y));
    oColor = c * 0.25;
}`

    // 单向盒模糊；调用方跑两遍（H 一遍 V 一遍 ×2）≈ 三角核，接近高斯，没有方角
    const BLUR = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform vec2 uDstSize;
uniform vec2 uDir;
uniform float uRadius;
out vec4 oColor;
void main() {
    vec2 uv = gl_FragCoord.xy / uDstSize;
    vec4 sum = vec4(0.0);
    float n = 0.0;
    int R = int(min(${CFG.MAX_BLUR_RADIUS}.0, ceil(uRadius)));
    for (int i = -${CFG.MAX_BLUR_RADIUS}; i <= ${CFG.MAX_BLUR_RADIUS}; i++) {
        if (abs(i) > R) continue;
        sum += texture(uTex, uv + uDir * (float(i) / uTexSize));
        n += 1.0;
    }
    oColor = sum / max(n, 1.0);
}`

    const COMPOSE = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uSource;
uniform sampler2D uRaw;       // 磨皮前的原图（不含去斑补丁），只给「看原图」/ 分屏左半边用
uniform sampler2D uMask;
uniform sampler2D uBlurP;     // (I·m, m) 毛孔尺度
uniform sampler2D uBlurM;     // (I·m, m) 细纹尺度
uniform sampler2D uBlurL;     // (I·m, m) 大尺度光照
uniform sampler2D uChromaTex; // (Cb·m, Cr·m, m) 大尺度
uniform vec2  uSrcOrigin;
uniform vec2  uSrcSize;
uniform vec2  uWorkSize;
uniform float uFlipH;
uniform float uStrength;      // 0-1
uniform float uChroma;        // 0-1
uniform float uOil;           // 0-1
uniform float uLimit;         // 修正限幅（相对亮度）
uniform float uTau;           // 斑块软膝（相对亮度）
uniform float uClarity;       // 对比度补偿系数
uniform float uMidK;          // 中频额外压制比例
uniform float uTexGain;       // 质感滑块带来的毛孔增益
uniform float uCrKnee;        // 匀肤软膝（CbCr 距离）
uniform float uSpotLo;        // 小斑点判定下限（相对局部基准）
uniform float uSpotHi;        // 小斑点判定上限（超过即视为斑点）
uniform float uSpotK;         // 去斑强度（由磨皮强度推出来）
uniform float uCrSpotLo;      // 色斑判定下限
uniform float uCrSpotHi;      // 色斑判定上限
uniform int   uIdentity;
uniform int   uShowMask;
uniform int   uSplit;
uniform float uSplitX;
uniform sampler2D uTone;      // 提亮 / 压暗笔迹（0.5 = 不变，>0.5 提亮，<0.5 压暗）

out vec4 oColor;
${VIEW_PRELUDE}
${COLOR_PRELUDE}

void main() {
    vec2 p = viewPoint(gl_FragCoord.xy, uFlipH);
    if (p.x < 0.0) discard;
    vec2 uv = (p - uSrcOrigin) / uSrcSize;
    vec4 src = texture(uSource, uv);
    // 「看原图」和分屏左半边要的是真正的原图：去斑补丁也还没贴上的样子
    bool rawSide = (uIdentity == 1) ||
        (uSplit == 1 && gl_FragCoord.x < uSplitX * uWorkSize.x);
    // 导出时 identity / split 都是 0，这里连采样都省掉
    vec3 raw = src.rgb;
    if (uIdentity == 1 || uSplit == 1) raw = texture(uRaw, uv).rgb;
    float m0 = texture(uMask, p / uImageSize).r;
    // 提亮 / 压暗是独立的一层，不依赖皮肤蒙版（发丝、背景的阴影也能塑形）
    float tone = clamp((texture(uTone, p / uImageSize).r * 255.0 - 128.0) / 127.0, -1.0, 1.0);
    if (m0 <= 0.0 && abs(tone) < 0.002) {
        oColor = vec4(rawSide ? raw : src.rgb, src.a);
        return;
    }

    vec2 wuv = gl_FragCoord.xy / uWorkSize;

    vec3 lin = srgbToLin(clamp(src.rgb, 0.0, 1.0));
    float I = dot(lin, LUMA);

    // 三个尺度的皮肤基准（加权平均后除回蒙版权重）
    vec4 bp = texture(uBlurP, wuv);
    vec4 bm = texture(uBlurM, wuv);
    vec4 bl = texture(uBlurL, wuv);
    float Lp = bp.r / max(bp.g, 0.002);
    float Lm = bm.r / max(bm.g, 0.002);
    float Ll = bl.r / max(bl.g, 0.002);

    // 深色细节保护：睫毛、眉毛、发丝、鼻孔这些「比大尺度皮肤基准暗很多」的细结构，
    // 一磨就糊成一片。按相对暗度把这一点的强度收掉；痘印 / 色斑通常没这么暗，
    // 阈值放在更暗的一侧，不会影响自动去斑。
    float dark = clamp((Ll - I) / max(Ll, 0.02), 0.0, 1.0);
    float m = m0 * (1.0 - smoothstep(0.62, 0.82, dark));

    // 三频带：毛孔 / 细纹 / 斑块。毛孔层不参与压制，只参与补偿，
    // 所以「糊」不会从高频这里来。
    float fine   = I - Lp;
    float mid    = Lp - Lm;
    float blotch = Lm - Ll;

    float k = clamp(uStrength, 0.0, 1.0);

    // 斑块层软膝：小偏差（真的不均）全压，大的明暗结构（鼻影、下颌、眼窝）留下。
    // 用 smoothstep 而不是 tanh，是为了让「完全压掉」和「完全保留」之间有一段明确的过渡，
    // 不然 tanh 在强结构上也会被削掉三成。
    float lt = uTau * max(I, 0.02);
    float cut = 1.0 - smoothstep(lt, lt * 4.0, abs(blotch));
    float bEff = blotch * cut;

    float dI = -k * m * bEff;
    dI -= k * m * uMidK * mid;
    // 对比度补偿：把被压低频带走的那部分「脆感」按强度加回来。
    // 这里用 m² 收一下边，避免在头发 / 衣领的交界上把边缘对比一起放大。
    dI += k * m * m * (uTexGain + uClarity) * fine;

    // 相对亮度限幅：斑块再黑也不会把这一块压成一块灰饼，强边缘不会起光晕
    float lim = uLimit * max(I, 0.02);
    dI = lim * tanh(dI / lim);

    // 小斑点 / 痘印：局部明显偏离皮肤基准的像素直接拉回基准（自动修复画笔）。
    // 参照用 mid 半径的基准 —— 平滑光影在这个尺度上几乎是线性的，I - Lm 接近 0；
    // 斑点 / 痘印是「局部的」，会明显离群，所以不会被光影误伤。
    // 这一项放在限幅之后：它的幅度天然被局部偏差约束，又正好需要「暗处也能拉回来」，
    // 走上面的相对亮度限幅会被自己的暗部卡住。
    float baseS = max((I + Lm) * 0.5, 0.02);
    float relS = abs(I - Lm) / baseS;
    // 只在「完全在皮肤内部」的地方去斑：m 在羽化带上时不做，
    // 否则嘴唇 / 头发边缘会被拉向皮肤基准，出现一圈亮边
    float inSkin = smoothstep(0.55, 0.95, m);
    float wS = smoothstep(uSpotLo, uSpotHi, relS) * uSpotK * inSkin;
    // 用「已经修正过的亮度」去和基准比，这样「质感」把毛孔 / 细节加回来时
    // 不会顺带把斑点也加回来
    dI -= (I + dI - Lm) * wS;

    float gain = clamp((I + dI) / max(I, 1e-4), 0.25, 4.0);
    vec3 rgb = linToSrgb(clamp(lin * gain, 0.0, 1.0));

    // 去油光：只压皮肤里的高光，软膝
    float yg = dot(rgb, W601);
    float hi = smoothstep(0.70, 0.96, yg);
    rgb *= 1.0 - clamp(uOil, 0.0, 1.0) * m * hi * 0.30;
    // 压完高光要重新取一次亮度，否则上面的压暗会在下面 yccToRgb 时被丢掉
    yg = dot(rgb, W601);

    // 匀肤：只压「离群」的小色差；大面积肤色渐变、唇色这类大偏差保留，
    // 避免把脸抹成一块单色（那是塑料感的主要来源）
    vec4 ct = texture(uChromaTex, wuv);
    float tw = max(ct.b, 0.002);
    vec2 base = clamp(vec2(ct.r, ct.g) / tw, 0.0, 1.0);
    vec2 dev = vec2(cbOf(rgb), crOf(rgb)) - base;
    float dl = length(dev);
    float att = clamp(uChroma, 0.0, 1.0) * m *
        (1.0 - smoothstep(uCrKnee * 0.6, uCrKnee * 1.8, dl));
    // 色斑：局部明显偏红 / 偏黄的离群色度，单独拉回基准（痘印、红斑）
    float attS = uSpotK * inSkin * smoothstep(uCrSpotLo, uCrSpotHi, dl);
    float attAll = 1.0 - (1.0 - att) * (1.0 - attS);
    vec2 mixed = base + dev * (1.0 - attAll);
    vec3 outRgb = clamp(yccToRgb(yg, mixed.x, mixed.y), 0.0, 1.0);

    // 提亮 / 压暗：在大尺度皮肤光照（低频）上做幂次塑形，再把同样的差值
    // 加回每个像素，最后让 RGB 同比缩放。
    // 这样只改明暗、不改色相 / 饱和度，同时毛孔、绒毛这些高频纹理的幅度
    // 不会被一起压平 / 拉爆，看起来像重新打光，而不是给皮肤糊上一层灰。
    //   提亮：1 - (1-B)^(1+a)   —— 暗部抬得多，高光保留层次
    //   压暗：B^(1+a)           —— B 取低频基准，压暗更柔和、暗部不糊死
    if (abs(tone) > 0.002) {
        vec3 tl = srgbToLin(clamp(outRgb, 0.0, 1.0));
        float Lt = max(dot(tl, LUMA), 1e-4);
        // 只在皮肤内部用低频基准；背景 / 头发没有稳定的蒙版基准，退回逐像素
        float skinW = smoothstep(0.20, 0.65, bl.g) * smoothstep(0.0, 0.5, m0);
        float base = mix(Lt, max(Ll, 1e-4), skinW);
        float e = tone > 0.0
            ? 1.0 + 0.90 * tone
            : 1.0 - 0.50 * tone;
        float target = tone > 0.0
            ? 1.0 - pow(max(1.0 - base, 0.0), e)
            : pow(base, e);
        float Lt2 = Lt + (target - base);
        // 提亮不越过 1；压暗再深也留一点结构，不压成纯黑
        Lt2 = tone > 0.0 ? min(Lt2, 1.0) : max(Lt2, Lt * 0.25);
        tl *= clamp(Lt2 / Lt, 0.10, 4.0);
        outRgb = clamp(linToSrgb(clamp(tl, 0.0, 1.0)), 0.0, 1.0);
    }

    // 蒙版只在修正量上乘一次（之前 dI 和最终 mix 各乘一次，等于 m²，
    // 脸上会被磨得一片一片的）
    vec3 outColor = outRgb;
    if (uIdentity == 1) outColor = raw;
    if (uShowMask == 1) outColor = mix(outColor, vec3(0.10, 0.92, 0.36), m0 * 0.42);
    if (uSplit == 1 && gl_FragCoord.x < uSplitX * uWorkSize.x) outColor = raw;
    oColor = vec4(outColor, src.a);
}`

    function makeContext(canvas) {
        const attrs = {
            alpha: true,
            antialias: false,
            depth: false,
            stencil: false,
            premultipliedAlpha: false,
            preserveDrawingBuffer: true,
            powerPreference: 'high-performance',
        }
        try { return canvas.getContext('webgl2', attrs) } catch (e) { return null }
    }

    function pickFormat(gl) {
        // 优先 RGBA16F：残差是小数，8 位容易在平滑渐变上出现色带
        try {
            const ext = gl.getExtension('EXT_color_buffer_float') ||
                gl.getExtension('EXT_color_buffer_half_float')
            if (ext) return { internal: gl.RGBA16F, type: gl.HALF_FLOAT }
        } catch (e) { /* 忽略 */ }
        return { internal: gl.RGBA8, type: gl.UNSIGNED_BYTE }
    }

    function makeTarget(gl, w, h, fmt) {
        const tex = gl.createTexture()
        gl.bindTexture(gl.TEXTURE_2D, tex)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        gl.texImage2D(gl.TEXTURE_2D, 0, fmt.internal, w, h, 0,
            gl.RGBA, fmt.type, null)
        const fb = gl.createFramebuffer()
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
            gl.TEXTURE_2D, tex, 0)
        const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        if (!ok) {
            gl.deleteFramebuffer(fb)
            gl.deleteTexture(tex)
            return null
        }
        return { tex: tex, fb: fb, w: w, h: h }
    }

    // 半径 -> 降采样级别 + 级内半径（级内是实数，所以滑杆不会跳档）
    function levelFor(r) {
        let L = 0
        let rr = Math.max(0.5, r)
        while (rr > CFG.MAX_BLUR_RADIUS && L < CFG.LEVEL_MAX) {
            rr *= 0.5
            L++
        }
        return { L: L, r: rr }
    }

    // 预览用：图像空间的三个半径 × 当前缩放 → 工作像素。
    // 不用 1.5 / 6 这种硬下限（那会让缩小预览量到和导出不一样的频带），
    // 只在视口装不下时才截断，保证放大 / 缩小看到的是同一件事。
    function previewRadii(baseW, scale, vw, vh, blob) {
        const b = blob > 0 ? blob : 1
        const lim = Math.min(Math.max(32, 0.4 * Math.min(vw, vh)),
            CFG.MAX_BLUR_RADIUS * Math.pow(2, CFG.LEVEL_MAX) * 0.95)
        const large = Math.min(Math.max(1, baseW * CFG.R_LARGE * b * scale), lim)
        const mid = Math.min(Math.max(0.5, baseW * CFG.R_MID * scale),
            Math.max(1, large * 0.5))
        const pore = Math.min(Math.max(0.5, baseW * CFG.R_PORE * scale),
            Math.max(0.5, mid * 0.5))
        return { pore: pore, mid: mid, large: large }
    }

    // 导出用：同一套图像空间半径，但给瓦片 halo 设个上限，避免大脸时
    // 工作纹理把显存撑爆（halo 超过 ~500px 的收益已经很小了）
    function exportRadii(baseW, blob) {
        const b = blob > 0 ? blob : 1
        const large = Math.min(Math.max(10, baseW * CFG.R_LARGE * b), 160)
        const mid = Math.min(Math.max(2, baseW * CFG.R_MID), Math.max(3, large * 0.5))
        const pore = Math.min(Math.max(1, baseW * CFG.R_PORE), Math.max(1.5, mid * 0.5))
        return { pore: pore, mid: mid, large: large }
    }

    function create(canvas) {
        const twgl = root.twgl
        if (!twgl) return null
        const gl = makeContext(canvas)
        if (!gl) return null

        const delTarget = (t) => {
            if (!t) return
            try { gl.deleteFramebuffer(t.fb); gl.deleteTexture(t.tex) } catch (e) { /* 忽略 */ }
        }

        let programs = null
        try {
            programs = {
                prepL: twgl.createProgramInfo(gl, [VERT, PREP_L]),
                prepC: twgl.createProgramInfo(gl, [VERT, PREP_C]),
                down: twgl.createProgramInfo(gl, [VERT, DOWN]),
                blur: twgl.createProgramInfo(gl, [VERT, BLUR]),
                compose: twgl.createProgramInfo(gl, [VERT, COMPOSE]),
            }
        } catch (e) { programs = null }
        if (!programs) return null

        let fmt = pickFormat(gl)
        // 个别老驱动 / 软件渲染能创建 RGBA16F 纹理，却挂不上 FBO：探一次，失败就用 RGBA8
        let probe = makeTarget(gl, 1, 1, fmt)
        if (!probe) {
            fmt = { internal: gl.RGBA8, type: gl.UNSIGNED_BYTE }
            probe = makeTarget(gl, 1, 1, fmt)
        }
        if (probe) delTarget(probe)
        if (!probe) return null

        const maxTex = Math.min(CFG.CROP_MAX, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096)
        const anisoExt = gl.getExtension('EXT_texture_filter_anisotropic')

        let lost = false
        canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true })
        canvas.addEventListener('webglcontextrestored', () => {
            lost = false
            sourceTex = null
            rawTex = null
            rawKey = ''
            maskTex = null
            toneTex = null
            toneW = 0
            toneH = 0
            neutralToneTex = null
            targets = null
            targetKey = ''
        })

        // ===== 源纹理（可见区域 + halo） =====
        let sourceTex = null
        let rawTex = null
        let rawKey = ''
        let srcOrigin = [0, 0]
        let srcSize = [1, 1]
        let sourceKey = ''
        const cropCanvas = document.createElement('canvas')
        const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: false })

        // 把 srcCanvas 的 [x0,y0,x1,y1] 区域缩放到纹理尺寸后上传；tex 传 null 就新建
        function uploadCrop(srcCanvas2, x0, y0, x1, y1, tex) {
            const cw = Math.max(1, x1 - x0)
            const ch = Math.max(1, y1 - y0)
            const scale = Math.min(1, maxTex / cw, maxTex / ch,
                Math.sqrt(CFG.CROP_MAX_PIXELS / (cw * ch)))
            const tw = Math.max(1, Math.round(cw * scale))
            const th = Math.max(1, Math.round(ch * scale))
            if (cropCanvas.width !== tw) cropCanvas.width = tw
            if (cropCanvas.height !== th) cropCanvas.height = th
            cropCtx.clearRect(0, 0, tw, th)
            cropCtx.imageSmoothingEnabled = true
            cropCtx.imageSmoothingQuality = 'high'
            cropCtx.drawImage(srcCanvas2, x0, y0, cw, ch, 0, 0, tw, th)
            if (!tex) tex = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, tex)
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, cropCanvas)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
            if (anisoExt) {
                const maxA = gl.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 1
                gl.texParameterf(gl.TEXTURE_2D, anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, maxA))
            }
            gl.generateMipmap(gl.TEXTURE_2D)
            return tex
        }

        function uploadSourceCrop(srcCanvas2, x0, y0, x1, y1) {
            sourceTex = uploadCrop(srcCanvas2, x0, y0, x1, y1, sourceTex)
            srcOrigin = [x0, y0]
            srcSize = [Math.max(1, x1 - x0), Math.max(1, y1 - y0)]
        }

        // 「看原图」用的未修补底图：只在实际要显示原图时上传，平时不占显存
        function uploadRawCrop(srcCanvas2, x0, y0, x1, y1, key) {
            if (rawKey === key && rawTex) return rawTex
            rawTex = uploadCrop(srcCanvas2, x0, y0, x1, y1, rawTex)
            rawKey = key
            return rawTex
        }

        // ===== 蒙版纹理 =====
        let maskTex = null
        let maskW = 0, maskH = 0
        let maskDataRef = null
        let maskVersion = -1

        function uploadMask(data, w, h, rect) {
            if (!data || !w || !h) return
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
            if (!maskTex || maskW !== w || maskH !== h) {
                if (maskTex) gl.deleteTexture(maskTex)
                maskTex = gl.createTexture()
                gl.bindTexture(gl.TEXTURE_2D, maskTex)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, data)
                maskW = w
                maskH = h
                maskDataRef = data
                maskVersion++
                return
            }
            if (!rect) {
                gl.bindTexture(gl.TEXTURE_2D, maskTex)
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.UNSIGNED_BYTE, data)
                maskDataRef = data
                maskVersion++
                return
            }
            const x0 = Math.max(0, Math.floor(rect.x0))
            const y0 = Math.max(0, Math.floor(rect.y0))
            const x1 = Math.min(w, Math.ceil(rect.x1))
            const y1 = Math.min(h, Math.ceil(rect.y1))
            const rw = x1 - x0, rh = y1 - y0
            if (rw <= 0 || rh <= 0) return
            const scratch = new Uint8Array(rw * rh)
            for (let y = 0; y < rh; y++) {
                const src = (y0 + y) * w + x0
                scratch.set(data.subarray(src, src + rw), y * rw)
            }
            gl.bindTexture(gl.TEXTURE_2D, maskTex)
            gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, rw, rh, gl.RED, gl.UNSIGNED_BYTE, scratch)
            maskDataRef = data
            maskVersion++
        }

        // ===== 提亮 / 压暗笔迹纹理 =====
        // 与蒙版同一种 R8 纹理，但值是「中性 128 ± 笔迹强度」。
        let toneTex = null
        let toneW = 0, toneH = 0
        let neutralToneTex = null

        function uploadTone(data, w, h, rect) {
            if (!data || !w || !h) return
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
            if (!toneTex || toneW !== w || toneH !== h) {
                if (toneTex) gl.deleteTexture(toneTex)
                toneTex = gl.createTexture()
                gl.bindTexture(gl.TEXTURE_2D, toneTex)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, data)
                toneW = w
                toneH = h
                return
            }
            if (!rect) {
                gl.bindTexture(gl.TEXTURE_2D, toneTex)
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.UNSIGNED_BYTE, data)
                return
            }
            const x0 = Math.max(0, Math.floor(rect.x0))
            const y0 = Math.max(0, Math.floor(rect.y0))
            const x1 = Math.min(w, Math.ceil(rect.x1))
            const y1 = Math.min(h, Math.ceil(rect.y1))
            const rw = x1 - x0, rh = y1 - y0
            if (rw <= 0 || rh <= 0) return
            const scratch = new Uint8Array(rw * rh)
            for (let y = 0; y < rh; y++) {
                const src = (y0 + y) * w + x0
                scratch.set(data.subarray(src, src + rw), y * rw)
            }
            gl.bindTexture(gl.TEXTURE_2D, toneTex)
            gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, rw, rh, gl.RED, gl.UNSIGNED_BYTE, scratch)
        }

        // 还没画过提亮 / 压暗时也要给 shader 一个合法的中性纹理
        function ensureNeutralTone() {
            if (neutralToneTex) return neutralToneTex
            neutralToneTex = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, neutralToneTex)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE,
                new Uint8Array([128]))
            return neutralToneTex
        }

        // ===== 中间纹理 =====
        let targets = null
        let targetKey = ''

        function freeTargets(t) {
            if (!t) return
            for (const x of t.A) delTarget(x)
            for (const x of t.C) delTarget(x)
            for (const name in t.pairs) {
                delTarget(t.pairs[name].a)
                delTarget(t.pairs[name].b)
            }
        }

        // 三条模糊链各自占一组乒乓对，否则落在同一降采样级别时会互相覆盖
        function ensureTargets(w, h, LL, lvP, lvM) {
            const key = w + 'x' + h + '|' + LL + '|' + lvP + '|' + lvM
            if (targets && targetKey === key) return targets
            freeTargets(targets)
            targets = null
            targetKey = ''

            const dim = (l) => [
                Math.max(1, Math.round(w / Math.pow(2, l))),
                Math.max(1, Math.round(h / Math.pow(2, l))),
            ]
            const t = { w: w, h: h, LL: LL, A: [], C: [], pairs: {} }
            for (let l = 0; l <= LL; l++) {
                const d = dim(l)
                t.A.push(makeTarget(gl, d[0], d[1], fmt))
                t.C.push(makeTarget(gl, d[0], d[1], fmt))
            }
            const pair = (name, l) => {
                const d = dim(l)
                t.pairs[name] = {
                    a: makeTarget(gl, d[0], d[1], fmt),
                    b: makeTarget(gl, d[0], d[1], fmt),
                }
            }
            pair('pore', lvP)
            pair('mid', lvM)
            pair('large', LL)
            pair('chroma', LL)

            let ok = true
            for (const x of t.A) if (!x) ok = false
            for (const x of t.C) if (!x) ok = false
            for (const name in t.pairs) {
                if (!t.pairs[name].a || !t.pairs[name].b) ok = false
            }
            if (!ok) {
                freeTargets(t)
                return null
            }
            targets = t
            targetKey = key
            return t
        }

        // ===== 渲染 =====
        function setViewUniforms(prog, view, mode, flipH, tileOrigin, workW, workH) {
            twgl.setUniforms(prog, {
                uMode: mode ? 1 : 0,
                uViewCenter: [view.centerX, view.centerY],
                uViewScale: view.scale,
                uViewAngle: view.angle,
                uFlipH: flipH,
                uTileOrigin: tileOrigin || [0, 0],
                uImageSize: [view.W, view.H],
                uWorkSize: [workW, workH],
            })
        }

        function bindTarget(t) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fb : null)
            gl.viewport(0, 0, t ? t.w : canvas.width, t ? t.h : canvas.height)
        }

        function draw(prog) {
            gl.useProgram(prog.program)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
        }

        function blur(src, dst, radius, dirX, dirY) {
            bindTarget(dst)
            gl.useProgram(programs.blur.program)
            twgl.setUniforms(programs.blur, {
                uTex: src.tex,
                uTexSize: [src.w, src.h],
                uDstSize: [dst.w, dst.h],
                uDir: [dirX, dirY],
                uRadius: radius,
            })
            gl.drawArrays(gl.TRIANGLES, 0, 3)
        }

        // 两遍（H+V ×2）≈ 三角核，接近高斯且没有方角
        function blur2(src, t1, t2, radius) {
            blur(src, t1, radius, 1, 0)
            blur(t1, t2, radius, 0, 1)
            blur(t2, t1, radius, 1, 0)
            blur(t1, t2, radius, 0, 1)
            return t2
        }

        function down(src, dst) {
            bindTarget(dst)
            gl.useProgram(programs.down.program)
            twgl.setUniforms(programs.down, {
                uTex: src.tex,
                uSrcSize: [src.w, src.h],
                uDstSize: [dst.w, dst.h],
            })
            gl.drawArrays(gl.TRIANGLES, 0, 3)
        }

        // workW/H：当前渲染目标尺寸；mode=1 时 p = tileOrigin + px
        // radii：{ pore, mid, large }，已经是工作像素（屏幕像素 / 瓦片像素）
        function run(view, mode, flipH, tileOrigin, workW, workH, radii, params, outFbo) {
            if (lost || !sourceTex || !maskTex) return false
            const lvP = levelFor(radii.pore)
            const lvM = levelFor(radii.mid)
            const lvL = levelFor(radii.large)
            const LL = lvL.L
            // 半径必须单调（rPore ≤ rMid ≤ rLarge），否则频带会反过来
            if (lvM.L > LL || lvP.L > LL) return false
            const t = ensureTargets(workW, workH, LL, lvP.L, lvM.L)
            if (!t) return false

            // ---- prep ----
            bindTarget(t.A[0])
            gl.useProgram(programs.prepL.program)
            twgl.setUniforms(programs.prepL, {
                uSource: sourceTex,
                uMask: maskTex,
                uSrcOrigin: srcOrigin,
                uSrcSize: srcSize,
            })
            setViewUniforms(programs.prepL, view, mode, flipH, tileOrigin, workW, workH)
            gl.drawArrays(gl.TRIANGLES, 0, 3)

            bindTarget(t.C[0])
            gl.useProgram(programs.prepC.program)
            twgl.setUniforms(programs.prepC, {
                uSource: sourceTex,
                uMask: maskTex,
                uSrcOrigin: srcOrigin,
                uSrcSize: srcSize,
            })
            setViewUniforms(programs.prepC, view, mode, flipH, tileOrigin, workW, workH)
            gl.drawArrays(gl.TRIANGLES, 0, 3)

            // ---- 金字塔 ----
            for (let l = 1; l <= LL; l++) {
                down(t.A[l - 1], t.A[l])
                down(t.C[l - 1], t.C[l])
            }

            // ---- 三个尺度的皮肤基准（各自一条链，互不覆盖） ----
            const bP = blur2(t.A[lvP.L], t.pairs.pore.a, t.pairs.pore.b, lvP.r)
            const bM = blur2(t.A[lvM.L], t.pairs.mid.a, t.pairs.mid.b, lvM.r)
            const bL = blur2(t.A[LL], t.pairs.large.a, t.pairs.large.b, lvL.r)
            // ---- 色度：和斑块层同一个大尺度 ----
            const chroma = blur2(t.C[LL], t.pairs.chroma.a, t.pairs.chroma.b, lvL.r)

            const k = clamp01(params.strength)
            const tex = clamp01(params.texture)

            // ---- 合成 ----
            gl.bindFramebuffer(gl.FRAMEBUFFER, outFbo || null)
            gl.viewport(0, 0, workW, workH)
            gl.useProgram(programs.compose.program)
            twgl.setUniforms(programs.compose, {
                uSource: sourceTex,
                uRaw: rawTex || sourceTex,
                uMask: maskTex,
                uTone: toneTex || ensureNeutralTone(),
                uBlurP: bP.tex,
                uBlurM: bM.tex,
                uBlurL: bL.tex,
                uChromaTex: chroma.tex,
                uSrcOrigin: srcOrigin,
                uSrcSize: srcSize,
                uStrength: k,
                uChroma: clamp01(params.chroma),
                uOil: clamp01(params.oil),
                uLimit: CFG.CORR_LIMIT,
                uTau: CFG.TAU,
                uClarity: CFG.CLARITY,
                uMidK: CFG.MID_REMOVE * (1 - tex),
                uTexGain: (tex - 0.5) * CFG.TEX_GAIN,
                uCrKnee: CFG.CR_KNEE,
                uSpotLo: CFG.SPOT_LO,
                uSpotHi: CFG.SPOT_HI,
                uSpotK: smoothstep01(CFG.SPOT_K_LO, CFG.SPOT_K_HI, k),
                uCrSpotLo: CFG.CR_SPOT_LO,
                uCrSpotHi: CFG.CR_SPOT_HI,
                uIdentity: params.identity ? 1 : 0,
                uShowMask: params.showMask ? 1 : 0,
                uSplit: params.split ? 1 : 0,
                uSplitX: params.splitX || 0.5,
            })
            setViewUniforms(programs.compose, view, mode, flipH, tileOrigin, workW, workH)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            return true
        }

        function render(srcCanvas, view, params) {
            if (lost) return false
            const vw = Math.max(1, view.canvasW)
            const vh = Math.max(1, view.canvasH)
            if (canvas.width !== vw) canvas.width = vw
            if (canvas.height !== vh) canvas.height = vh

            const baseW = view.faceW || Math.min(view.W, view.H) * 0.5
            const radii = previewRadii(baseW, view.scale, vw, vh, params.blobScale)
            // 三条模糊链各跑两遍（H+V ×2），halo 要盖住最大一级模糊的支撑范围
            const pad = Math.ceil(radii.large * 3 + radii.mid * 2) + 16

            // 可见图像矩形 + halo
            const cosA = Math.cos(-view.angle), sinA = Math.sin(-view.angle)
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
            for (const c of [[0, 0], [vw, 0], [0, vh], [vw, vh]]) {
                const dx = c[0] - view.centerX
                const dy = c[1] - view.centerY
                const lx = dx * cosA - dy * sinA
                const ly = dx * sinA + dy * cosA
                const px = lx / view.scale + view.W / 2
                const py = ly / view.scale + view.H / 2
                if (px < minX) minX = px
                if (px > maxX) maxX = px
                if (py < minY) minY = py
                if (py > maxY) maxY = py
            }
            const x0 = Math.max(0, Math.floor(minX - pad))
            const y0 = Math.max(0, Math.floor(minY - pad))
            const x1 = Math.min(view.W, Math.ceil(maxX + pad))
            const y1 = Math.min(view.H, Math.ceil(maxY + pad))
            const key = [view.W, view.H, x0, y0, x1, y1,
                Math.round(view.centerX), Math.round(view.centerY),
                view.scale.toFixed(4), view.angle.toFixed(3), vw, vh].join('|')
            if (sourceKey !== key || !sourceTex) {
                uploadSourceCrop(srcCanvas, x0, y0, x1, y1)
                sourceKey = key
            }
            // 「看原图」/ 分屏左半边要的是去斑之前的样子
            if (params.raw && params.raw !== srcCanvas &&
                (params.identity || params.split)) {
                uploadRawCrop(params.raw, x0, y0, x1, y1, key)
            }

            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.viewport(0, 0, vw, vh)
            gl.clearColor(0, 0, 0, 0)
            gl.clear(gl.COLOR_BUFFER_BIT)
            return run(view, 0, vh, [0, 0], vw, vh, radii, params, null)
        }

        async function exportFull(srcCanvas, mask, maskW, maskH, tone, params, faceW, onProgress) {
            if (lost) return null
            const W = srcCanvas.width, H = srcCanvas.height
            const out = document.createElement('canvas')
            out.width = W
            out.height = H
            const octx = out.getContext('2d')

            const exCanvas = document.createElement('canvas')
            const ex = create(exCanvas)
            if (!ex) return null
            const exGl = ex.gl

            ex.uploadMask(mask, maskW, maskH, null)
            if (tone && tone.data) ex.uploadTone(tone.data, tone.width, tone.height, null)

            const baseW = faceW || Math.min(W, H) * 0.5
            const radii = exportRadii(baseW, params.blobScale)
            const halo = Math.ceil(radii.large * 3 + radii.mid * 2) + CFG.EXPORT_HALO
            const T = CFG.EXPORT_TILE
            const cols = Math.ceil(W / T)
            const rows = Math.ceil(H / T)
            const total = cols * rows
            let done = 0

            const view = {
                W: W, H: H, canvasW: 0, canvasH: 0,
                centerX: 0, centerY: 0, scale: 1, angle: 0, faceW: baseW,
            }

            for (let ty = 0; ty < H; ty += T) {
                for (let tx = 0; tx < W; tx += T) {
                    const tw = Math.min(T, W - tx)
                    const th = Math.min(T, H - ty)
                    const wx0 = tx - halo
                    const wy0 = ty - halo
                    const ww = tw + halo * 2
                    const wh = th + halo * 2
                    const cx0 = Math.max(0, wx0)
                    const cy0 = Math.max(0, wy0)
                    const cx1 = Math.min(W, wx0 + ww)
                    const cy1 = Math.min(H, wy0 + wh)
                    ex.uploadSourceCrop(srcCanvas, cx0, cy0, cx1, cy1)

                    if (exCanvas.width !== ww) exCanvas.width = ww
                    if (exCanvas.height !== wh) exCanvas.height = wh
                    exGl.bindFramebuffer(exGl.FRAMEBUFFER, null)
                    exGl.viewport(0, 0, ww, wh)
                    exGl.clearColor(0, 0, 0, 0)
                    exGl.clear(exGl.COLOR_BUFFER_BIT)

                    view.canvasW = ww
                    view.canvasH = wh
                    const ok = ex.run(view, 1, wh, [wx0, wy0], ww, wh, radii, {
                        strength: params.strength,
                        texture: params.texture,
                        chroma: params.chroma,
                        oil: params.oil,
                        identity: false,
                        showMask: false,
                        split: false,
                        splitX: 0.5,
                    }, null)
                    if (!ok) {
                        ex.dispose()
                        return null
                    }
                    octx.drawImage(exCanvas, halo, halo, tw, th, tx, ty, tw, th)
                    done++
                    if (onProgress) onProgress(done / total)
                    await new Promise((r) => setTimeout(r, 0))
                }
            }
            ex.dispose()
            return out
        }

        function dispose() {
            try {
                if (sourceTex) gl.deleteTexture(sourceTex)
                if (maskTex) gl.deleteTexture(maskTex)
                if (toneTex) gl.deleteTexture(toneTex)
                if (neutralToneTex) gl.deleteTexture(neutralToneTex)
                if (targets) {
                    freeTargets(targets)
                    targets = null
                    targetKey = ''
                }
                const lose = gl.getExtension('WEBGL_lose_context')
                if (lose) lose.loseContext()
            } catch (e) { /* 忽略 */ }
        }

        return {
            gl,
            isLost: () => lost,
            uploadMask,
            uploadTone,
            uploadSourceCrop,
            invalidateSource: () => {
                if (sourceTex) { gl.deleteTexture(sourceTex); sourceTex = null }
                sourceKey = ''
                if (rawTex) { gl.deleteTexture(rawTex); rawTex = null }
                rawKey = ''
            },
            render,
            run,
            exportFull,
            clear: () => {
                if (lost) return
                gl.bindFramebuffer(gl.FRAMEBUFFER, null)
                gl.viewport(0, 0, canvas.width, canvas.height)
                gl.clearColor(0, 0, 0, 0)
                gl.clear(gl.COLOR_BUFFER_BIT)
            },
            dispose,
        }
    }

    root.RetouchGL = { create, CFG }
})(typeof self !== 'undefined' ? self : this)
