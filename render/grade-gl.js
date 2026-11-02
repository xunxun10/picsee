// 调色（通透 / 亮度 / 对比度 / 饱和度 / 色温）与打光的 WebGL2 渲染层
//
// 预览与导出共用同一条 shader，只换画布尺寸，保证所见即所得。
// 导出按 2048² 分块渲染，避免为整图额外分配一份全尺寸帧缓冲。
//
// 「通透」由三部分组成，用来去灰 / 去雾：
//   1. 自适应黑白场：预热时把底图缩到 256px，按亮度直方图找到 0.4% / 99.6% 分位，
//      作为黑场 / 白场。灰蒙蒙的照片黑场通常被抬到 0.15~0.3，把这段灰雾裁掉后
//      整体对比就回来了；正常照片的分位本来就接近 0 / 1，几乎不动。
//   2. 低频局部对比：用 mipmap 采样低频亮度（textureLod），只把「像素 - 局部基准」
//      的差值加回去，细节和毛孔更清晰，但整体明暗结构不变。
//   3. 轻微饱和补偿：去灰后颜色会显得更实，补一点饱和避免发灰发闷。
//
// 低频半径按原图尺寸换算 lod（max(W,H) * 0.035），所以 25% 预览和原图导出量到的是
// 同一条频带，不会出现「预览挺透、导出却变平」。
//
// 打光：最多 4 个圆形光源，按画面宽度归一化半径；在中心保持满强度、到半径处平滑衰减到 0。
// 提亮放在线性光里做乘法，能保留肤色和纹理；按原图亮度给高光收力，多个光源叠加也不会死白。
//
// 减弱蒙版：和底图同比例的一张透明度画布。涂过的地方 alpha 高，shader 把调色 / 打光结果
// 按 alpha 混回原图；笔刷的径向渐变负责羽化，预览和导出都采样同一张蒙版。
(function (root) {
    'use strict'

    const VERT = `#version 300 es
out vec2 vUv;
void main() {
    // 一个覆盖全屏的大三角形，不需要顶点缓冲
    vec2 p = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
    vUv = p * 0.5 + 0.5;
    gl_Position = vec4(p, 0.0, 1.0);
}`

    const FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uSrc;
uniform float uLod;       // 低频采样用的 mip 级别
uniform float uClarity;   // 通透 0..1
uniform float uBlack;     // 通透生效后的黑场
uniform float uWhite;     // 通透生效后的白场
uniform float uBright;    // 亮度 -1..1
uniform float uContrast;  // 对比度 -1..1
uniform float uSat;       // 饱和度 -1..1
uniform float uTemp;      // 色温 -1..1（正 = 暖）
uniform float uCompare;   // 1 = 直接显示原图
uniform vec2 uUvOffset;   // 导出分块时映射到整图的子区域
uniform vec2 uUvScale;

// 减弱蒙版：涂过的地方 alpha 高，把调色 / 打光结果混回原图
uniform sampler2D uMask;
uniform float uMaskOn;    // 1 = 使用蒙版
uniform float uMaskView;  // 1 = 用红色标出蒙版范围（不参与导出）

#define MAX_LIGHTS 4
uniform int uLightCount;
uniform vec2 uLightPos[MAX_LIGHTS];   // 光源中心（纹理 uv，y 向上）
uniform float uLightRad[MAX_LIGHTS];  // 光照半径（相对画面宽度）
uniform float uLightStrength;         // 光强 0..1
uniform float uLightTemp;             // 光色温 -1..1（正 = 暖）
uniform float uAspect;                // 画面宽高比，用来把光照范围画成圆

out vec4 fragColor;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

void main() {
    vec2 uv = uUvOffset + vUv * uUvScale;
    vec4 src = texture(uSrc, uv);
    if (uCompare > 0.5) { fragColor = src; return; }

    vec3 c = src.rgb;

    // 通透：黑白场拉伸 + 低频局部对比 + 轻饱和
    if (uClarity > 0.0001) {
        float range = max(uWhite - uBlack, 0.05);
        c = clamp((c - vec3(uBlack)) / range, 0.0, 1.0);
        // 低频也用同一套拉伸，避免拉伸后差值被放大
        vec3 low = textureLod(uSrc, uv, uLod).rgb;
        low = clamp((low - vec3(uBlack)) / range, 0.0, 1.0);
        float d = dot(c - low, LUMA);
        d = clamp(d, -0.25, 0.25);
        c = clamp(c + vec3(d * 0.55 * uClarity), 0.0, 1.0);
        float l = dot(c, LUMA);
        c = mix(vec3(l), c, 1.0 + 0.12 * uClarity);
    }

    // 亮度（曝光）
    if (abs(uBright) > 0.0001) c *= pow(2.0, uBright);

    // 色温：暖调抬红压蓝，冷调反过来；整体亮度基本不变
    if (abs(uTemp) > 0.0001) {
        c.r *= 1.0 + uTemp * 0.10;
        c.b *= 1.0 - uTemp * 0.10;
    }

    // 对比度（以中灰为轴）
    if (abs(uContrast) > 0.0001) {
        c = (c - 0.5) * (1.0 + uContrast * 0.9) + 0.5;
    }

    // 饱和度
    if (abs(uSat) > 0.0001) {
        float l2 = dot(c, LUMA);
        c = mix(vec3(l2), c, 1.0 + uSat);
    }

    // 打光：在线性光里做乘法提亮，保留肤色与纹理；高光自动收力，叠加多个光源也不发死白
    if (uLightCount > 0 && uLightStrength > 0.0001) {
        float t = clamp(uLightTemp * 0.5 + 0.5, 0.0, 1.0);
        vec3 tint = mix(vec3(0.90, 0.97, 1.10), vec3(1.10, 1.02, 0.90), t);
        vec3 acc = vec3(0.0);
        for (int i = 0; i < MAX_LIGHTS; i++) {
            if (i >= uLightCount) break;
            vec2 dv = vec2((uv.x - uLightPos[i].x) * uAspect, uv.y - uLightPos[i].y);
            float d = length(dv) / max(uLightRad[i], 0.0001);
            // 中心一圈满强度，往外柔和衰减到半径处刚好为 0
            float f = 1.0 - smoothstep(0.15, 1.0, d);
            f = f * f;
            acc += tint * f;
        }
        acc = min(acc, vec3(2.0)) * uLightStrength;
        float lum = dot(c, LUMA);
        // 越接近高光越不吃光，保住白衬衫 / 额头高光的层次
        float protect = 1.0 - smoothstep(0.70, 1.0, lum);
        vec3 lin = pow(max(c, 0.0), vec3(2.2));
        lin *= (1.0 + acc * protect * 1.6);
        // 极少量环境光：纯黑 / 很深的暗部也能被照亮一点，更像真实打光而不是单纯乘法
        lin += acc * protect * 0.012;
        c = pow(lin, vec3(1.0 / 2.2));
    }

    // 减弱蒙版：蒙版存的是「涂抹强度」，这里把它当作「回到原图」的比例。
    // 边缘由画布上的径向渐变羽化，再用 LINEAR 采样，预览和导出都不会出现硬边。
    float mask = 0.0;
    if (uMaskOn > 0.5) {
        // 蒙版画布是左上角原点，纹理 uv 的 y 向上，所以这里翻转 v
        mask = clamp(texture(uMask, vec2(uv.x, 1.0 - uv.y)).a, 0.0, 1.0);
        c = mix(c, src.rgb, mask);
    }
    if (uMaskView > 0.5 && mask > 0.001) {
        c = mix(c, vec3(1.0, 0.30, 0.18), mask * 0.55);
    }

    fragColor = vec4(clamp(c, 0.0, 1.0), src.a);
}`

    function compile(gl, type, src) {
        const sh = gl.createShader(type)
        gl.shaderSource(sh, src)
        gl.compileShader(sh)
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
            try { console.error('[grade-gl] shader: ' + gl.getShaderInfoLog(sh)) } catch (e) { /* 忽略 */ }
            gl.deleteShader(sh)
            return null
        }
        return sh
    }

    function makeProgram(gl) {
        const vs = compile(gl, gl.VERTEX_SHADER, VERT)
        const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG)
        if (!vs || !fs) return null
        const p = gl.createProgram()
        gl.attachShader(p, vs)
        gl.attachShader(p, fs)
        gl.linkProgram(p)
        gl.deleteShader(vs)
        gl.deleteShader(fs)
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
            try { console.error('[grade-gl] link: ' + gl.getProgramInfoLog(p)) } catch (e) { /* 忽略 */ }
            gl.deleteProgram(p)
            return null
        }
        return p
    }

    // 从底图估算黑白场（0.4% / 99.6% 亮度分位）。透明像素不参与统计。
    function computeLevels(srcCanvas) {
        const out = { black: 0, white: 1 }
        try {
            const sc = Math.min(1, 256 / Math.max(1, srcCanvas.width, srcCanvas.height))
            const w = Math.max(1, Math.round(srcCanvas.width * sc))
            const h = Math.max(1, Math.round(srcCanvas.height * sc))
            const c = document.createElement('canvas')
            c.width = w
            c.height = h
            const ctx = c.getContext('2d', { willReadFrequently: true })
            ctx.drawImage(srcCanvas, 0, 0, w, h)
            const d = ctx.getImageData(0, 0, w, h).data
            const hist = new Uint32Array(256)
            let n = 0
            for (let i = 0; i < d.length; i += 4) {
                if (d[i + 3] < 16) continue
                const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]
                hist[l < 0 ? 0 : (l > 255 ? 255 : l | 0)]++
                n++
            }
            if (!n) return out
            const pick = (frac) => {
                const target = n * frac
                let acc = 0
                for (let i = 0; i < 256; i++) {
                    acc += hist[i]
                    if (acc >= target) return i / 255
                }
                return 1
            }
            let black = pick(0.004)
            let white = pick(0.996)
            // 黑场太高会把暗部直接切掉，做个上限；白场至少比黑场高 0.3
            black = Math.max(0, Math.min(0.35, black))
            white = Math.max(Math.max(0.5, black + 0.3), Math.min(1, white))
            out.black = black
            out.white = white
        } catch (e) { /* 读像素失败时保持 0 / 1（等于不拉伸） */ }
        return out
    }

    function create(canvas) {
        if (!canvas) return null
        let gl = null
        try {
            gl = canvas.getContext('webgl2', {
                alpha: true,
                premultipliedAlpha: false,
                antialias: false,
                depth: false,
                stencil: false,
                preserveDrawingBuffer: false,
            })
        } catch (e) { gl = null }
        if (!gl) return null

        let program = null
        try { program = makeProgram(gl) } catch (e) { program = null }
        if (!program) return null

        const loc = {
            src: gl.getUniformLocation(program, 'uSrc'),
            lod: gl.getUniformLocation(program, 'uLod'),
            clarity: gl.getUniformLocation(program, 'uClarity'),
            black: gl.getUniformLocation(program, 'uBlack'),
            white: gl.getUniformLocation(program, 'uWhite'),
            bright: gl.getUniformLocation(program, 'uBright'),
            contrast: gl.getUniformLocation(program, 'uContrast'),
            sat: gl.getUniformLocation(program, 'uSat'),
            temp: gl.getUniformLocation(program, 'uTemp'),
            compare: gl.getUniformLocation(program, 'uCompare'),
            uvOffset: gl.getUniformLocation(program, 'uUvOffset'),
            uvScale: gl.getUniformLocation(program, 'uUvScale'),
            mask: gl.getUniformLocation(program, 'uMask'),
            maskOn: gl.getUniformLocation(program, 'uMaskOn'),
            maskView: gl.getUniformLocation(program, 'uMaskView'),
            aspect: gl.getUniformLocation(program, 'uAspect'),
            lightCount: gl.getUniformLocation(program, 'uLightCount'),
            lightPos: gl.getUniformLocation(program, 'uLightPos[0]'),
            lightRad: gl.getUniformLocation(program, 'uLightRad[0]'),
            lightStrength: gl.getUniformLocation(program, 'uLightStrength'),
            lightTemp: gl.getUniformLocation(program, 'uLightTemp'),
        }

        let lost = false
        canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true })
        canvas.addEventListener('webglcontextrestored', () => {
            lost = false
            program = null
            sourceTex = null
            sourceW = 0
            sourceH = 0
            maskTex = null
            maskReady = false
            maskW = 0
            maskH = 0
            try { program = makeProgram(gl) } catch (e) { program = null }
        })

        let sourceTex = null
        let sourceW = 0
        let sourceH = 0
        let maskTex = null
        let maskReady = false
        let maskW = 0
        let maskH = 0
        const lightPos = new Float32Array(8)
        const lightRad = new Float32Array(4)

        function uploadSource(srcCanvas) {
            if (lost || !srcCanvas || !srcCanvas.width || !srcCanvas.height) return false
            sourceW = srcCanvas.width
            sourceH = srcCanvas.height
            if (!sourceTex) sourceTex = gl.createTexture()
            gl.activeTexture(gl.TEXTURE0)
            gl.bindTexture(gl.TEXTURE_2D, sourceTex)
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, srcCanvas)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
            gl.generateMipmap(gl.TEXTURE_2D)
            return true
        }

        function lodFor(w, h) {
            const maxLod = Math.max(0, Math.log2(Math.max(1, w, h)) - 1)
            return Math.max(0, Math.min(maxLod, Math.log2(Math.max(1, Math.max(w, h) * 0.035))))
        }

        // ===== 减弱蒙版纹理 =====
        // 蒙版画布和底图同比例（长边由 grade.js 限制），这里只负责上传。
        // 画布用左上角原点，上传时不做 Y 翻转；shader 里用 (uv.x, 1 - uv.y) 采样。
        function makeMaskTexture() {
            if (lost) return null
            if (maskTex) return maskTex
            gl.activeTexture(gl.TEXTURE1)
            maskTex = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, maskTex)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                new Uint8Array([0, 0, 0, 0]))
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
            return maskTex
        }

        function uploadMask(maskCanvas) {
            if (lost || !maskCanvas || !maskCanvas.width || !maskCanvas.height) return false
            if (!makeMaskTexture()) return false
            gl.activeTexture(gl.TEXTURE1)
            gl.bindTexture(gl.TEXTURE_2D, maskTex)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, maskCanvas)
            maskW = maskCanvas.width
            maskH = maskCanvas.height
            maskReady = true
            return true
        }

        // 只上传涂抹过的矩形，避免每一帧都重传整张蒙版（大图下差别明显）。
        // rect 是画布左上角原点的像素坐标；不做 Y 翻转，所以 yoffset 直接等于 y0。
        function updateMask(maskCanvas, rect) {
            if (lost || !maskCanvas || !maskCanvas.width || !maskCanvas.height) return false
            if (!maskReady || maskW !== maskCanvas.width || maskH !== maskCanvas.height) {
                return uploadMask(maskCanvas)
            }
            let x0 = Math.floor(rect.x0)
            let y0 = Math.floor(rect.y0)
            let x1 = Math.ceil(rect.x1)
            let y1 = Math.ceil(rect.y1)
            x0 = Math.max(0, Math.min(maskW, x0))
            y0 = Math.max(0, Math.min(maskH, y0))
            x1 = Math.max(0, Math.min(maskW, x1))
            y1 = Math.max(0, Math.min(maskH, y1))
            const w = x1 - x0
            const h = y1 - y0
            if (w <= 0 || h <= 0) return true
            const ctx = maskCanvas.getContext('2d', { willReadFrequently: true })
            if (!ctx) return false
            const data = ctx.getImageData(x0, y0, w, h)
            gl.activeTexture(gl.TEXTURE1)
            gl.bindTexture(gl.TEXTURE_2D, maskTex)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data)
            return true
        }

        function maskReadyNow() { return !!(maskReady && maskTex) }

        // 退出调色时释放蒙版纹理；下次进入会重新上传
        function dropMask() {
            if (!maskTex) return
            try { gl.deleteTexture(maskTex) } catch (e) { /* 忽略 */ }
            maskTex = null
            maskReady = false
            maskW = 0
            maskH = 0
        }

        function bindMask() {
            // 切到 1 号纹理单元再创建 / 绑定，避免在 applyUniforms 里把 0 号的源图纹理顶掉
            gl.activeTexture(gl.TEXTURE1)
            if (!maskTex) makeMaskTexture()
            if (!maskTex) return false
            gl.bindTexture(gl.TEXTURE_2D, maskTex)
            gl.uniform1i(loc.mask, 1)
            return true
        }

        function applyUniforms(p) {
            const clarity = p.clarity || 0
            const blackPt = (p.black == null) ? 0 : p.black
            const whitePt = (p.white == null) ? 1 : p.white
            gl.uniform1i(loc.src, 0)
            gl.uniform1f(loc.lod, lodFor(sourceW, sourceH))
            gl.uniform1f(loc.clarity, clarity)
            gl.uniform1f(loc.black, blackPt * 0.9 * clarity)
            gl.uniform1f(loc.white, 1 - (1 - whitePt) * 0.9 * clarity)
            gl.uniform1f(loc.bright, p.bright || 0)
            gl.uniform1f(loc.contrast, p.contrast || 0)
            gl.uniform1f(loc.sat, p.sat || 0)
            gl.uniform1f(loc.temp, p.temp || 0)
            gl.uniform1f(loc.compare, p.compare ? 1 : 0)
            const uo = p.uvOffset || [0, 0]
            const us = p.uvScale || [1, 1]
            gl.uniform2f(loc.uvOffset, uo[0] || 0, uo[1] || 0)
            gl.uniform2f(loc.uvScale, us[0] == null ? 1 : us[0], us[1] == null ? 1 : us[1])

            // 减弱蒙版：始终绑定一张纹理（没涂抹时是 1×1 透明），避免部分驱动
            // 在 maskOn = 0 时仍去采样未绑定的 1 号单元
            bindMask()
            gl.uniform1f(loc.maskOn, (p.maskOn && maskReadyNow()) ? 1 : 0)
            gl.uniform1f(loc.maskView, p.maskView ? 1 : 0)

            // 打光：位置按纹理 uv 传入（y 向上），半径相对画面宽度
            const lights = p.lights || []
            const n = Math.min(4, lights.length)
            lightPos.fill(0)
            lightRad.fill(0)
            for (let i = 0; i < n; i++) {
                const L = lights[i] || {}
                lightPos[i * 2] = L.x || 0
                lightPos[i * 2 + 1] = L.y || 0
                lightRad[i] = Math.max(0, L.r || 0)
            }
            gl.uniform1i(loc.lightCount, n)
            gl.uniform2fv(loc.lightPos, lightPos)
            gl.uniform1fv(loc.lightRad, lightRad)
            gl.uniform1f(loc.lightStrength, p.lightStrength || 0)
            gl.uniform1f(loc.lightTemp, p.lightTemp || 0)
            gl.uniform1f(loc.aspect, sourceH > 0 ? sourceW / sourceH : 1)
        }

        function draw(p) {
            if (lost || !program || !sourceTex) return false
            gl.useProgram(program)
            gl.activeTexture(gl.TEXTURE0)
            gl.bindTexture(gl.TEXTURE_2D, sourceTex)
            applyUniforms(p)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            return true
        }

        function render(w, h, p) {
            if (lost || !program || !sourceTex) return false
            w = Math.max(1, Math.round(w))
            h = Math.max(1, Math.round(h))
            if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w
                canvas.height = h
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.viewport(0, 0, w, h)
            gl.clearColor(0, 0, 0, 0)
            gl.clear(gl.COLOR_BUFFER_BIT)
            return draw(p)
        }

        // 导出：用同一个上下文渲染到 W×H 的 FBO，readPixels 后翻成 2D canvas。
        // 不额外创建全尺寸 WebGL 画布，峰值内存只多一份像素缓冲。
        // 导出：用同一个上下文分块渲染到 2048² 的 FBO，逐块 readPixels 后写进整张 ImageData。
        // 这样不会为整图额外分配一份全尺寸 WebGL 纹理，4000 万像素的图也只需
        // 「整图 ImageData + 输出画布 + 一小块 FBO」，明显降低显存 / 内存峰值。
        function exportFull(p) {
            if (lost || !program || !sourceTex || !sourceW || !sourceH) return null
            const W = sourceW
            const H = sourceH
            const TILE = 2048
            const TW = Math.min(TILE, W)
            const TH = Math.min(TILE, H)
            const tex = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, tex)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, TW, TH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            const fb = gl.createFramebuffer()
            gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
            let ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE

            const out = document.createElement('canvas')
            out.width = W
            out.height = H
            const octx = out.getContext('2d')
            const img = octx.createImageData(W, H)
            const dst = img.data
            const row = W * 4
            const buf = new Uint8Array(TW * TH * 4)
            const tile = Object.assign({}, p, { uvOffset: [0, 0], uvScale: [1, 1] })

            for (let ty = 0; ok && ty < H; ty += TILE) {
                for (let tx = 0; ok && tx < W; tx += TILE) {
                    const tw = Math.min(TILE, W - tx)
                    const th = Math.min(TILE, H - ty)
                    gl.viewport(0, 0, tw, th)
                    gl.clearColor(0, 0, 0, 0)
                    gl.clear(gl.COLOR_BUFFER_BIT)
                    // 分块在整图中的位置（纹理 v 轴向上）
                    tile.uvOffset = [tx / W, 1 - (ty + th) / H]
                    tile.uvScale = [tw / W, th / H]
                    if (!draw(tile)) { ok = false; break }
                    gl.readPixels(0, 0, tw, th, gl.RGBA, gl.UNSIGNED_BYTE, buf)
                    // readPixels 自下而上；块内第 y 行对应整图自上而下的 ty + th-1-y
                    const trow = tw * 4
                    for (let y = 0; y < th; y++) {
                        const s = y * trow
                        dst.set(buf.subarray(s, s + trow), (ty + th - 1 - y) * row + tx * 4)
                    }
                }
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.deleteFramebuffer(fb)
            gl.deleteTexture(tex)
            if (!ok) return null
            octx.putImageData(img, 0, 0)
            return out
        }

        function dispose() {
            try {
                if (sourceTex) gl.deleteTexture(sourceTex)
                if (maskTex) gl.deleteTexture(maskTex)
                if (program) gl.deleteProgram(program)
                const lose = gl.getExtension('WEBGL_lose_context')
                if (lose) lose.loseContext()
            } catch (e) { /* 忽略 */ }
        }

        return {
            gl,
            isLost: () => lost,
            uploadSource,
            uploadMask,
            updateMask,
            maskReady: maskReadyNow,
            dropMask,
            render,
            exportFull,
            computeLevels,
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

    root.GradeGL = { create, computeLevels }
})(typeof self !== 'undefined' ? self : this)
