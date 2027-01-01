// 磨皮预览 / 导出的 WebGL2 渲染层
//
// 思路（第四代算法：gamma 空间多尺度带通压平，针对 2~16px 的皮肤颗粒 / 斑块）
//
//   1. 在 gamma 空间取亮度 Y，乘上皮肤蒙版（premultiplied）得到 (Y·m, m)；
//      所有模糊都在「只统计皮肤」的归一化空间里做，除回来就是皮肤自己的局部基准，
//      头发 / 背景不参与统计，不会把发丝晕成光晕。
//   2. 三个半径都是**图像空间**的，按每个区域自己的宽度取百分比（脸用脸宽，补涂区域
//      按区域自身短轴宽度），再乘当前缩放换算到工作像素，所以不同区域各用各的尺度，
//      同一张图在 25% / 100% / 200% 下量到的频带仍是同一条 —— 预览和导出一致：
//        rFine  = 0.3% 脸宽   ≈ 2px    毛孔 / 微纹理分界
//        rSmall = 1.2% 脸宽   ≈ 8px    小斑点 / 粗糙度
//        rMid   = 2.4% 脸宽   ≈ 16px   斑块 / 肤色不均 / 细纹（眼袋、法令纹、痘印）
//      实测原图与参考效果图的频谱差：主要压掉 2~16px 的中频（约 40~55%），
//      保留 <2px 的毛孔微纹理（只轻压约 10%，由「质感」滑块控制）和 >16px 的
//      大结构光影（基本不动），这样磨完是通透而不是糊 / 塑料。
//   3. 三个带：
//        fine  = Y - L(rFine)               毛孔 / 绒毛（0~2px）
//        small = L(rFine) - L(rSmall)       粗糙 / 小斑点（2~8px）
//        mid   = L(rSmall) - L(rMid)        斑块 / 细纹（8~16px）
//      修正：dY = -m·[ (1-质感)·0.30·fine + 0.72·k·small + 0.62·k·mid ]
//      不再额外放大高频 / 加 clarity，避免发丝和睫毛边缘出现白边 / 颗粒。
//   4. 色度（gamma 空间 CbCr）：向本区域自己的大尺度肤色基准混合（半径同本区域 rMid），
//      把红一块 / 黄一块的肤色不均匀掉，蒙版外与头发不改；不同区域（脸 / 手臂等）
//      的基准互不混入，相邻皮肤不会互相串色。
//   5. 暗部细结构保护：比大尺度皮肤基准暗很多的像素（发丝、睫毛、眉毛、鼻孔）
//      自动收掉强度，进一步保住头发细节。
//   6. 皮肤专属色调：去灰（先减青、再补黄 + 恢复色浓度）、红润（抬 Cr、微调 Cb 防泛黄）
//      与提亮（中间调曲线 + 高光保护 + 色度补偿），只作用在皮肤蒙版内。
//
// 半径用小整数级别的降采样实现「连续」变化：level = ceil(log2(r / 12))，
// 级内半径 r / 2^level 是实数，所以拖滑块不会跳档。预览和导出共用同一套 shader。
// 导出用 1024² 瓦片 + halo（halo 覆盖最大一级模糊的全部支撑范围）。
(function (root) {
    'use strict'

    const CFG = {
        EXPORT_TILE: 1024,
        MAX_BLUR_RADIUS: 12,      // 单级盒模糊半宽上限（两遍 ≈ 高斯）
        LEVEL_MAX: 5,             // 最多 1/32 降采样（大脸也能连续变化）
        CROP_MAX: 4096,
        CROP_MAX_PIXELS: 8.3e6,
        EXPORT_HALO: 6,
        R_FINE: 0.003,            // 毛孔层尺度（相对脸宽，约 2px）
        R_SMALL: 0.012,           // 粗糙 / 小斑点尺度（约 8px）
        R_MID: 0.024,             // 斑块 / 细纹尺度（约 16px）
        FINE_REMOVE: 0.30,        // 质感=0 时毛孔层压掉的比例
        BAND_SMALL: 0.72,         // 强度=100% 时 small 带压掉的比例
        BAND_MID: 0.62,           // 强度=100% 时 mid 带压掉的比例
        STRENGTH_EXP: 0.35,       // 强度曲线指数：让默认 35 也有清晰可感的磨皮
        CORR_LIMIT: 0.45,         // 明暗修正上限（相对当前亮度）
    }

    function clamp01(v) {
        v = +v
        if (!isFinite(v)) return 0
        return v < 0 ? 0 : (v > 1 ? 1 : v)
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
}

// 提亮 / 压暗笔迹：在线性光里按亮度基准做幂次塑形，只改明暗不改色相。
// skinW 是该区域自己的皮肤权重，LM 是该区域自己的大尺度亮度基准；非皮肤退化为逐像素。
vec3 applyToneStroke(vec3 rgb, float tone, float skinW, float LM) {
    if (abs(tone) <= 0.002) return rgb;
    vec3 tl = srgbToLin(clamp(rgb, 0.0, 1.0));
    float Lt = max(dot(tl, LUMA), 1e-4);
    float lmLin = dot(srgbToLin(clamp(vec3(LM), 0.0, 1.0)), LUMA);
    float base = mix(Lt, max(lmLin, 1e-4), clamp(skinW, 0.0, 1.0));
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
    return clamp(linToSrgb(clamp(tl, 0.0, 1.0)), 0.0, 1.0);
}`

    // prep A：gamma 空间亮度 × 本区域蒙版权重，以及蒙版权重本身（归一化用）
    const PREP_L = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uSource;
uniform sampler2D uMask;
uniform sampler2D uRegion;
uniform float uRegionId;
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
    vec3 c = clamp(texture(uSource, uv).rgb, 0.0, 1.0);
    float m = texture(uMask, p / uImageSize).r;
    float rid = floor(texture(uRegion, p / uImageSize).r * 255.0 + 0.5);
    if (uRegionId > 0.5 && abs(rid - uRegionId) > 0.5) m = 0.0;
    float I = dot(c, W601);
    oColor = vec4(I * m, m, 0.0, 0.0);
}`

    // prep C：gamma 空间的 CbCr + 本区域蒙版权重（匀肤用）
    const PREP_C = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uSource;
uniform sampler2D uMask;
uniform sampler2D uRegion;
uniform float uRegionId;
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
    float rid = floor(texture(uRegion, p / uImageSize).r * 255.0 + 0.5);
    if (uRegionId > 0.5 && abs(rid - uRegionId) > 0.5) m = 0.0;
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

    // 区域合成：只写入当前区域拥有的像素（写到 skinOut 离屏目标），
    // 每个区域单独走自己的基准和半径；色调 / 红润 / 去灰 / 提亮只作用在本区域皮肤内。
    const COMPOSE = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uSource;
uniform sampler2D uMask;
uniform sampler2D uRegion;
uniform float uRegionId;
uniform sampler2D uBlurFine;  // (Y·m, m) 毛孔尺度
uniform sampler2D uBlurSmall; // (Y·m, m) 粗糙 / 小斑点尺度
uniform sampler2D uBlurMid;   // (Y·m, m) 斑块 / 细纹尺度
uniform sampler2D uChromaTex; // (Cb·m, Cr·m, m) 本区域大尺度肤色基准
uniform vec2  uSrcOrigin;
uniform vec2  uSrcSize;
uniform vec2  uWorkSize;
uniform float uFlipH;
uniform float uStrength;      // 已做强度曲线映射的 0-1
uniform float uTexture;       // 质感 0-1（越高毛孔保留越多）
uniform float uChroma;        // 匀肤 0-1
uniform float uOil;           // 去油光 0-1
uniform float uLimit;         // 修正限幅（相对亮度）
uniform float uSkinGray;      // 皮肤去灰 0-1
uniform float uSkinRosy;      // 皮肤红润 0-1
uniform float uSkinLift;      // 皮肤提亮 0-1
uniform sampler2D uTone;      // 提亮 / 压暗笔迹

out vec4 oColor;
${VIEW_PRELUDE}
${COLOR_PRELUDE}

void main() {
    vec2 p = viewPoint(gl_FragCoord.xy, uFlipH);
    if (p.x < 0.0) discard;
    float rid = floor(texture(uRegion, p / uImageSize).r * 255.0 + 0.5);
    if (abs(rid - uRegionId) > 0.5) discard;
    float m0 = texture(uMask, p / uImageSize).r;
    if (!(m0 > 0.0)) discard;

    vec2 uv = (p - uSrcOrigin) / uSrcSize;
    vec4 src = texture(uSource, uv);
    vec2 wuv = gl_FragCoord.xy / uWorkSize;
    vec3 srcC = clamp(src.rgb, 0.0, 1.0);
    float Y = dot(srcC, W601);

    // 本区域三个尺度的皮肤基准（加权平均后除回蒙版权重）
    vec4 bf = texture(uBlurFine, wuv);
    vec4 bs = texture(uBlurSmall, wuv);
    vec4 bm = texture(uBlurMid, wuv);
    float LF = bf.r / max(bf.g, 0.002);
    float LS = bs.r / max(bs.g, 0.002);
    float LM = bm.r / max(bm.g, 0.002);

    // 深色细节保护：睫毛、眉毛、发丝、鼻孔这些「比大尺度皮肤基准暗很多」的细结构
    float dark = clamp((LM - Y) / max(LM, 0.02), 0.0, 1.0);
    float m = m0 * (1.0 - smoothstep(0.62, 0.82, dark));

    // 三个带：毛孔 / 小斑点 / 斑块
    float fFine  = Y - LF;
    float fSmall = LF - LS;
    float fMid   = LS - LM;

    float k = clamp(uStrength, 0.0, 1.0);
    float tex = clamp(uTexture, 0.0, 1.0);
    float dY = m * (
        -(1.0 - tex) * ${CFG.FINE_REMOVE} * fFine
        - ${CFG.BAND_SMALL} * k * fSmall
        - ${CFG.BAND_MID} * k * fMid);

    float lim = uLimit * max(Y, 0.02);
    dY = lim * tanh(dY / lim);
    float y2 = clamp(Y + dY, 0.0, 1.0);

    // 匀肤：向本区域自己的大尺度肤色基准混合，只匀掉细碎的偏红 / 偏黄 / 不均
    vec4 ct = texture(uChromaTex, wuv);
    vec2 cbase = clamp(vec2(ct.r, ct.g) / max(ct.b, 0.002), 0.0, 1.0);
    vec2 csrc = vec2(cbOf(srcC), crOf(srcC));
    vec2 cbcr = mix(csrc, cbase, clamp(uChroma, 0.0, 1.0) * m);
    vec3 rgb = clamp(yccToRgb(y2, cbcr.x, cbcr.y), 0.0, 1.0);

    // 去油光：只压皮肤里的高光，软膝
    float yg = dot(rgb, W601);
    float hi = smoothstep(0.70, 0.96, yg);
    rgb *= 1.0 - clamp(uOil, 0.0, 1.0) * m * hi * 0.30;

    // ===== 皮肤专属色调：去灰 / 红润 / 提亮 =====
    // 不直接把 RGB 整体加亮 / 加白；在 YCbCr 里先做色偏修正与色浓度恢复，再做
    // 带高光保护的亮度曲线与色度补偿，尽量保留皮肤层次、纹理和血色。
    float sg = clamp(uSkinGray, 0.0, 1.0);
    float sr = clamp(uSkinRosy, 0.0, 1.0);
    float sl = clamp(uSkinLift, 0.0, 1.0);
    if ((sg + sr + sl) > 0.0001) {
        float y1 = dot(rgb, W601);
        float cb = cbOf(rgb);
        float cr = crOf(rgb);
        float mid = smoothstep(0.08, 0.28, y1) * (1.0 - smoothstep(0.84, 0.98, y1));
        // 去灰：皮肤灰别乱忙，先减青（抬 Cr），再补黄（压 Cb）；同时恢复灰暗皮肤的色浓度
        if (sg > 0.0001) {
            float cmag = length(vec2(cb - 0.5, cr - 0.5));
            float dull = 1.0 - smoothstep(0.045, 0.16, cmag);
            float kk = sg * m * mid;
            float crRoom = 1.0 - smoothstep(0.66, 0.84, cr);
            float cbRoom = smoothstep(0.28, 0.36, cb);
            cr += kk * (0.045 + 0.035 * dull) * crRoom;       // 先减青
            cb -= kk * (0.020 + 0.022 * dull) * cbRoom;       // 再补黄
            vec2 cv = vec2(cb - 0.5, cr - 0.5) * (1.0 + kk * (0.10 + 0.34 * dull));
            cb = 0.5 + cv.x;
            cr = 0.5 + cv.y;
            // 暗沉中间调轻提一点，并保留局部层次（避免去灰后变成一片平亮）
            float liftW = smoothstep(0.10, 0.34, y1) * (1.0 - smoothstep(0.82, 0.98, y1));
            y1 += kk * liftW * (0.035 + 0.045 * (1.0 - y1));
            y1 += kk * 0.025 * clamp((y1 - LM) / max(LM, 0.02), -1.0, 1.0);
        }
        // 红润：加红润、气色旺，直出人像不泛黄——抬 Cr 为主，Cb 轻拉回粉红，不往黄走
        if (sr > 0.0001) {
            float kk = sr * m * mid;
            float crRoom = 1.0 - smoothstep(0.70, 0.86, cr);
            cr += kk * 0.070 * crRoom;
            cb += kk * 0.024 * (0.5 - cb);
            y1 += kk * 0.012;
        }
        // 提亮：中间调曲线 + 高光保护 + 色度补偿；越接近高光收得越紧，避免死白 / 失血
        if (sl > 0.0001) {
            float kk = sl * m;
            float liftW = smoothstep(0.03, 0.26, y1) * (1.0 - smoothstep(0.84, 0.995, y1));
            float dY = kk * liftW * (1.0 - y1) * (0.16 + 0.10 * (1.0 - y1));
            y1 = min(1.0, y1 + dY);
            float cScale = 1.0 + kk * min(dY / max(y1, 0.15), 0.18) * 0.85;
            vec2 cv = vec2(cb - 0.5, cr - 0.5) * cScale;
            cb = 0.5 + cv.x;
            cr = 0.5 + cv.y;
            cr += kk * dY * 0.18;
        }
        cb = clamp(cb, 0.20, 0.82);
        cr = clamp(cr, 0.15, 0.90);
        y1 = clamp(y1, 0.0, 1.0);
        rgb = clamp(yccToRgb(y1, cb, cr), 0.0, 1.0);
    }

    // 提亮 / 压暗笔迹：只改明暗，使用本区域自己的低频基准
    float tone = clamp((texture(uTone, p / uImageSize).r * 255.0 - 128.0) / 127.0, -1.0, 1.0);
    if (abs(tone) > 0.002) {
        float skinW = smoothstep(0.20, 0.65, bm.g) * smoothstep(0.0, 0.5, m0);
        rgb = applyToneStroke(rgb, tone, skinW, LM);
    }
    oColor = vec4(rgb, 1.0);
}`

    // 最终合成 / 显示：皮肤区域取各区域写好的结果，非皮肤用原图 + 独立明暗笔迹；
    // 再套「看原图」、分屏和范围预览，导出和预览共用同一套逻辑。
    const PRESENT = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uSource;
uniform sampler2D uRaw;
uniform sampler2D uMask;
uniform sampler2D uRegion;
uniform sampler2D uSkinOut;
uniform sampler2D uTone;
uniform vec2  uSrcOrigin;
uniform vec2  uSrcSize;
uniform vec2  uWorkSize;
uniform float uFlipH;
uniform int   uIdentity;
uniform int   uShowMask;
uniform int   uSplit;
uniform float uSplitX;

out vec4 oColor;
${VIEW_PRELUDE}
${COLOR_PRELUDE}

void main() {
    vec2 p = viewPoint(gl_FragCoord.xy, uFlipH);
    if (p.x < 0.0) discard;
    vec2 uv = (p - uSrcOrigin) / uSrcSize;
    vec4 src = texture(uSource, uv);
    vec3 raw = src.rgb;
    if (uIdentity == 1 || uSplit == 1) raw = texture(uRaw, uv).rgb;
    float m0 = texture(uMask, p / uImageSize).r;
    float rid = floor(texture(uRegion, p / uImageSize).r * 255.0 + 0.5);
    vec2 wuv = gl_FragCoord.xy / uWorkSize;
    vec3 outColor = src.rgb;
    if (rid > 0.5 && m0 > 0.0) {
        outColor = texture(uSkinOut, wuv).rgb;
    } else {
        // 非皮肤 / 蒙版外：只套独立笔迹（如果有）
        float tone = clamp((texture(uTone, p / uImageSize).r * 255.0 - 128.0) / 127.0, -1.0, 1.0);
        if (abs(tone) > 0.002) outColor = applyToneStroke(outColor, tone, 0.0, 0.0);
    }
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
    // 只在视口装不下时才截断，保证放大 / 缩小看到的是同一件事。
    function previewRadii(baseW, scale, vw, vh, blob) {
        const b = blob > 0 ? blob : 1
        const lim = Math.min(Math.max(32, 0.4 * Math.min(vw, vh)),
            CFG.MAX_BLUR_RADIUS * Math.pow(2, CFG.LEVEL_MAX) * 0.95)
        const mid = Math.min(Math.max(1, baseW * CFG.R_MID * b * scale), lim)
        const small = Math.min(Math.max(0.5, baseW * CFG.R_SMALL * b * scale),
            Math.max(0.5, mid * 0.5))
        const fine = Math.min(Math.max(0.5, baseW * CFG.R_FINE * scale),
            Math.max(0.5, small * 0.5))
        return { fine: fine, small: small, mid: mid }
    }

    // 导出用：同一套图像空间半径（下限和预览一致，小区域也能用上自己的小半径），
    // 给大脸设个上限避免瓦片 halo 过大
    function exportRadii(baseW, blob) {
        const b = blob > 0 ? blob : 1
        const mid = Math.min(Math.max(1, baseW * CFG.R_MID * b), 160)
        const small = Math.min(Math.max(0.5, baseW * CFG.R_SMALL * b), Math.max(0.5, mid * 0.5))
        const fine = Math.min(Math.max(0.5, baseW * CFG.R_FINE), Math.max(0.5, small * 0.5))
        return { fine: fine, small: small, mid: mid }
    }

    // 每个区域用自己的宽度换算半径：脸用脸宽，补涂区域用区域自身短轴宽度。
    function buildRegionJobs(regions, view, mode, workW, workH, blob) {
        const jobs = []
        const list = regions || []
        for (const r of list) {
            if (!r || !(r.id > 0)) continue
            const bw = Number(r.baseW) > 0 ? Number(r.baseW) : 0
            if (!(bw > 0)) continue
            const radii = mode === 1
                ? exportRadii(bw, blob)
                : previewRadii(bw, view.scale, workW, workH, blob)
            jobs.push({ id: r.id | 0, radii: radii })
        }
        return jobs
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
                present: twgl.createProgramInfo(gl, [VERT, PRESENT]),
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
            regionTex = null
            toneTex = null
            toneW = 0
            toneH = 0
            neutralToneTex = null
            clearTargetCache()
            skinOutTarget = null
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

        // ===== 区域归属纹理（R8，0 = 无，1..N = 脸 / 补涂区域编号） =====
        // 必须用 NEAREST：区域编号不能插值。与蒙版同尺寸，上传矩形和蒙版一起更新。
        let regionTex = null
        let regionW = 0, regionH = 0

        function uploadRegions(data, w, h, rect) {
            if (!data || !w || !h) return
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
            if (!regionTex || regionW !== w || regionH !== h) {
                if (regionTex) gl.deleteTexture(regionTex)
                regionTex = gl.createTexture()
                gl.bindTexture(gl.TEXTURE_2D, regionTex)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, data)
                regionW = w
                regionH = h
                return
            }
            gl.bindTexture(gl.TEXTURE_2D, regionTex)
            if (!rect) {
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
            gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, rw, rh, gl.RED, gl.UNSIGNED_BYTE, scratch)
        }

        let zeroRegionTex = null
        function ensureZeroRegion() {
            if (regionTex) return regionTex
            if (!zeroRegionTex) {
                zeroRegionTex = gl.createTexture()
                gl.bindTexture(gl.TEXTURE_2D, zeroRegionTex)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([0]))
            }
            return zeroRegionTex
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
        // 不同区域的半径级别可能不同，按 key 缓存各自的一组目标纹理，避免每帧反复创建。
        const targetCache = new Map()
        const targetOrder = []
        let skinOutTarget = null

        function freeTargets(t) {
            if (!t) return
            for (const x of t.A) delTarget(x)
            for (const x of t.C) delTarget(x)
            for (const name in t.pairs) {
                delTarget(t.pairs[name].a)
                delTarget(t.pairs[name].b)
            }
            t.A.length = 0
            t.C.length = 0
            t.pairs = {}
        }

        function clearTargetCache() {
            for (const t of targetCache.values()) freeTargets(t)
            targetCache.clear()
            targetOrder.length = 0
        }

        // 各尺度模糊链各自占一组乒乓对，否则落在同一降采样级别时会互相覆盖
        function ensureTargets(w, h, LL, lvF, lvS, lvM) {
            const key = w + 'x' + h + '|' + LL + '|' + lvF + '|' + lvS + '|' + lvM
            const hit = targetCache.get(key)
            if (hit) return hit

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
            pair('fine', lvF)
            pair('small', lvS)
            pair('mid', lvM)
            pair('chroma', lvM)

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
            targetCache.set(key, t)
            targetOrder.push(key)
            while (targetOrder.length > 16) {
                const oldKey = targetOrder.shift()
                const old = targetCache.get(oldKey)
                if (old) freeTargets(old)
                targetCache.delete(oldKey)
            }
            return t
        }

        function ensureSkinOut(w, h) {
            if (skinOutTarget && skinOutTarget.w === w && skinOutTarget.h === h) return skinOutTarget
            if (skinOutTarget) delTarget(skinOutTarget)
            skinOutTarget = makeTarget(gl, w, h, fmt)
            return skinOutTarget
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
        // jobs：每个区域 { id, radii }，radii 已经是工作像素（屏幕像素 / 瓦片像素）
        function run(view, mode, flipH, tileOrigin, workW, workH, jobs, params, outFbo) {
            if (lost || !sourceTex || !maskTex) return false
            const outTarget = ensureSkinOut(workW, workH)
            if (!outTarget) return false
            const regTex = ensureZeroRegion()
            const regionList = jobs || []

            // 清空皮肤结果目标，只让各区域写入自己拥有的像素
            bindTarget(outTarget)
            gl.clearColor(0, 0, 0, 0)
            gl.clear(gl.COLOR_BUFFER_BIT)

            const k = clamp01(params.strength)
            const kEff = k > 0 ? Math.pow(k, CFG.STRENGTH_EXP) : 0
            const tex = clamp01(params.texture)
            const neutralTone = ensureNeutralTone()

            // 先算好本帧各区域用到的降采样级别，并释放本帧用不到的缓存目标，
            // 避免缩放 / 切换时缓存多套大纹理把显存撑爆。
            const prepared = []
            const neededKeys = new Set()
            for (let ji = 0; ji < regionList.length; ji++) {
                const job = regionList[ji]
                if (!job || !(job.id > 0) || !job.radii) continue
                const radii = job.radii
                const lvF = levelFor(radii.fine)
                const lvS = levelFor(radii.small)
                const lvM = levelFor(radii.mid)
                const LL = Math.max(lvF.L, lvS.L, lvM.L)
                // 半径必须单调（fine ≤ small ≤ mid），否则频带会反过来
                if (lvF.L > lvS.L || lvS.L > lvM.L) continue
                const key = workW + 'x' + workH + '|' + LL + '|' + lvF.L + '|' + lvS.L + '|' + lvM.L
                neededKeys.add(key)
                prepared.push({ job: job, radii: radii, lvF: lvF, lvS: lvS, lvM: lvM, LL: LL, key: key })
            }
            for (const key of Array.from(targetCache.keys())) {
                if (neededKeys.has(key)) continue
                const old = targetCache.get(key)
                if (old) freeTargets(old)
                targetCache.delete(key)
                const idx = targetOrder.indexOf(key)
                if (idx >= 0) targetOrder.splice(idx, 1)
            }

            for (let ji = 0; ji < prepared.length; ji++) {
                const pj = prepared[ji]
                const job = pj.job
                const lvF = pj.lvF
                const lvS = pj.lvS
                const lvM = pj.lvM
                const LL = pj.LL
                const t = ensureTargets(workW, workH, LL, lvF.L, lvS.L, lvM.L)
                if (!t) return false

                // ---- prep：只统计这个区域自己的蒙版像素 ----
                bindTarget(t.A[0])
                gl.useProgram(programs.prepL.program)
                twgl.setUniforms(programs.prepL, {
                    uSource: sourceTex,
                    uMask: maskTex,
                    uRegion: regTex,
                    uRegionId: job.id,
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
                    uRegion: regTex,
                    uRegionId: job.id,
                    uSrcOrigin: srcOrigin,
                    uSrcSize: srcSize,
                })
                setViewUniforms(programs.prepC, view, mode, flipH, tileOrigin, workW, workH)
                gl.drawArrays(gl.TRIANGLES, 0, 3)

                // ---- 该区域自己的金字塔 + 三个尺度 + 色度基准 ----
                for (let l = 1; l <= LL; l++) {
                    down(t.A[l - 1], t.A[l])
                    down(t.C[l - 1], t.C[l])
                }
                const bF = blur2(t.A[lvF.L], t.pairs.fine.a, t.pairs.fine.b, lvF.r)
                const bS = blur2(t.A[lvS.L], t.pairs.small.a, t.pairs.small.b, lvS.r)
                const bM = blur2(t.A[lvM.L], t.pairs.mid.a, t.pairs.mid.b, lvM.r)
                const chroma = blur2(t.C[lvM.L], t.pairs.chroma.a, t.pairs.chroma.b, lvM.r)

                // ---- 合成该区域，写入共享皮肤结果目标（像素归属由区域 id 过滤） ----
                bindTarget(outTarget)
                gl.useProgram(programs.compose.program)
                twgl.setUniforms(programs.compose, {
                    uSource: sourceTex,
                    uMask: maskTex,
                    uRegion: regTex,
                    uRegionId: job.id,
                    uTone: toneTex || neutralTone,
                    uBlurFine: bF.tex,
                    uBlurSmall: bS.tex,
                    uBlurMid: bM.tex,
                    uChromaTex: chroma.tex,
                    uSrcOrigin: srcOrigin,
                    uSrcSize: srcSize,
                    uStrength: kEff,
                    uTexture: tex,
                    uChroma: clamp01(params.chroma),
                    uOil: clamp01(params.oil),
                    uLimit: CFG.CORR_LIMIT,
                    uSkinGray: clamp01(params.skinGray),
                    uSkinRosy: clamp01(params.skinRosy),
                    uSkinLift: clamp01(params.skinLift),
                })
                setViewUniforms(programs.compose, view, mode, flipH, tileOrigin, workW, workH)
                gl.drawArrays(gl.TRIANGLES, 0, 3)
            }

            // ---- 最终显示 / 输出：皮肤区域取结果，其余保留原图与独立明暗笔迹 ----
            gl.bindFramebuffer(gl.FRAMEBUFFER, outFbo || null)
            gl.viewport(0, 0, workW, workH)
            gl.clearColor(0, 0, 0, 0)
            gl.clear(gl.COLOR_BUFFER_BIT)
            gl.useProgram(programs.present.program)
            twgl.setUniforms(programs.present, {
                uSource: sourceTex,
                uRaw: rawTex || sourceTex,
                uMask: maskTex,
                uRegion: regTex,
                uSkinOut: outTarget.tex,
                uTone: toneTex || neutralTone,
                uSrcOrigin: srcOrigin,
                uSrcSize: srcSize,
                uIdentity: params.identity ? 1 : 0,
                uShowMask: params.showMask ? 1 : 0,
                uSplit: params.split ? 1 : 0,
                uSplitX: params.splitX || 0.5,
            })
            setViewUniforms(programs.present, view, mode, flipH, tileOrigin, workW, workH)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            return true
        }

        function render(srcCanvas, view, params) {
            if (lost) return false
            const vw = Math.max(1, view.canvasW)
            const vh = Math.max(1, view.canvasH)
            if (canvas.width !== vw) canvas.width = vw
            if (canvas.height !== vh) canvas.height = vh

            const jobs = buildRegionJobs(params.regions, view, 0, vw, vh, params.blobScale)
            // 三条模糊链各跑两遍（H+V ×2），halo 要盖住最大一级模糊的支撑范围
            let maxMid = 1, maxSmall = 0.5
            for (const job of jobs) {
                if (job.radii.mid > maxMid) maxMid = job.radii.mid
                if (job.radii.small > maxSmall) maxSmall = job.radii.small
            }
            const pad = Math.ceil(maxMid * 3 + maxSmall * 2) + 16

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
            return run(view, 0, vh, [0, 0], vw, vh, jobs, params, null)
        }

        async function exportFull(srcCanvas, m, tone, params, onProgress) {
            if (lost) return null
            const mask = m && m.data ? m.data : null
            const maskW = m ? m.width : 0
            const maskH = m ? m.height : 0
            const regionData = m && m.region ? m.region : null
            const regionList = (params && params.regions) || (m && m.regions) || []
            if (!mask || !maskW || !maskH) return null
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
            if (regionData) ex.uploadRegions(regionData, maskW, maskH, null)
            if (tone && tone.data) ex.uploadTone(tone.data, tone.width, tone.height, null)

            let maxMid = 1, maxSmall = 0.5
            for (const r of regionList) {
                const bw = r && Number(r.baseW) > 0 ? Number(r.baseW) : 0
                if (!(bw > 0)) continue
                const rr = exportRadii(bw, params.blobScale)
                if (rr.mid > maxMid) maxMid = rr.mid
                if (rr.small > maxSmall) maxSmall = rr.small
            }
            const halo = Math.ceil(maxMid * 3 + maxSmall * 2) + CFG.EXPORT_HALO
            const T = CFG.EXPORT_TILE
            const cols = Math.ceil(W / T)
            const rows = Math.ceil(H / T)
            const total = cols * rows
            let done = 0

            const view = {
                W: W, H: H, canvasW: 0, canvasH: 0,
                centerX: 0, centerY: 0, scale: 1, angle: 0,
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
                    const jobs = buildRegionJobs(regionList, view, 1, ww, wh, params.blobScale)
                    const ok = ex.run(view, 1, wh, [wx0, wy0], ww, wh, jobs, {
                        strength: params.strength,
                        texture: params.texture,
                        chroma: params.chroma,
                        oil: params.oil,
                        skinGray: params.skinGray,
                        skinRosy: params.skinRosy,
                        skinLift: params.skinLift,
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
                if (regionTex) gl.deleteTexture(regionTex)
                if (zeroRegionTex) gl.deleteTexture(zeroRegionTex)
                if (toneTex) gl.deleteTexture(toneTex)
                if (neutralToneTex) gl.deleteTexture(neutralToneTex)
                clearTargetCache()
                if (skinOutTarget) delTarget(skinOutTarget)
                skinOutTarget = null
                const lose = gl.getExtension('WEBGL_lose_context')
                if (lose) lose.loseContext()
            } catch (e) { /* 忽略 */ }
        }

        return {
            gl,
            isLost: () => lost,
            uploadMask,
            uploadRegions,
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
