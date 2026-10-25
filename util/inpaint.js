// 内容识别填充原生插件（native/src/picsee_inpaint.cc）的统一加载入口。
// 与 util/raw-addon.js 保持一致：路径解析、asar 解包路径改写、只加载一次。
'use strict'
const path = require('path')

const ADDON_RELATIVE_PATH = path.join('native', 'build', 'Release', 'picsee_inpaint.node')

let loaded = null

// 打包后 native/ 被 asarUnpack 到 asar 之外，.node 只能从 app.asar.unpacked 下加载
function resolveAddonPath() {
    let addonPath = path.join(__dirname, '..', ADDON_RELATIVE_PATH)
    const packedPrefix = `app.asar${path.sep}`
    if (addonPath.includes(packedPrefix)) {
        addonPath = addonPath.replace(packedPrefix, `app.asar.unpacked${path.sep}`)
    }
    return addonPath
}

// 返回 { addon, path, error }；addon 为 null 表示加载失败（原因见 error）
function loadInpaintAddon() {
    if (loaded) return loaded
    const addonPath = resolveAddonPath()
    let addon = null
    let error = ''
    try {
        addon = require(addonPath)
    } catch (e) {
        error = (e && e.message) || String(e)
    }
    loaded = { addon: addon, path: addonPath, error: error }
    return loaded
}

module.exports = { loadInpaintAddon }
