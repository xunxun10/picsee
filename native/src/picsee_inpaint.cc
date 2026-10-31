/*
 * picsee_inpaint - PatchMatch 内容识别填充（原型）
 *
 * 接口：
 *   inpaint(rgba, width, height, mask, options) -> Promise<{ data, width, height, stats }>
 *     rgba   Uint8Array，长度 >= width*height*4，RGBA 排列
 *     mask   Uint8Array，长度 >= width*height，非 0 表示需要填充的孔洞
 *     options.patch       补丁边长（奇数，默认 9）
 *     options.iterations  每层 EM 迭代次数（默认 8）
 *     options.maxLevels   金字塔层数上限（默认 3，普通流程实际最多 4 层）
 *     options.feather     边界羽化像素（默认 2）
 *     options.sigma       投票锐度，越小越信任最相似补丁（默认 11）
 *     options.colorAdapt  是否按目标补丁已知区域做颜色校正（默认 true；关闭可保留源补丁原色）
 *     options.source      可选，长度 width*height 的 Uint8Array；非 0 表示“参考区域”，
 *                         提供后源补丁必须完全落在参考区域内（严格取样），ROI 也会扩展到参考区域
 *     options.enhanced    可选，true = 使用“加强”方案（在普通方案上再加结构初始化 / 大补丁 / 独立迭代表），
 *                         默认 false 走普通方案
 *     options.coherence   可选，偏移一致性权重（像素，默认 0.5；0 = 关闭）
 *     options.seed        随机种子（默认固定，结果可复现）
 *
 * 算法（Wexler / Barnes 一脉的 PatchMatch 图像修补）：
 *   1) 按遮罩外接框 + 边距裁剪 ROI，只在该区域计算；遮罩贴图像边缘时向该侧
 *      复制 r 像素作为 padding，避免边缘处的目标补丁因越界没有候选
 *   2) 建立 1/2 金字塔；最粗层用“最近已知像素”初始化孔洞（chamfer 传播 + 少量平滑），
 *      更细层用上一层结果上采样
 *   3) 每层交替执行：
 *        PatchMatch 最近邻搜索（四邻域传播 + 指数缩小随机搜索，并加入偏移一致性评分）
 *        重叠补丁投票（逐像素以最小距离为基准做相对加权，只写回孔洞像素）
 *   4) 最细层按到孔洞边界的距离做羽化，和原图混合，避免接缝
 *
 * 普通方案（options.enhanced = false，默认）：
 *   最近已知像素初始化、偏移一致性搜索、逐像素相对加权投票、默认开启颜色校正、
 *   羽化至少 3px、每层多迭代 1~2 次、金字塔多加一层。
 *
 * 加强方案（options.enhanced = true，更慢）在普通方案上继续：
 *   a) 金字塔再多加一层（上限 7），大区域能建立更粗的结构层
 *   b) 最粗的两层使用更大的补丁（比基础补丁大 2 / 1 档，最大 15x15），让大结构先被固定，
 *      中间层和最细层仍使用质量档的补丁尺寸，大面积纹理细节不被牺牲
 *   c) 最粗的两层都按 Criminisi 优先级铺一遍补丁（置信度 × 等照度），
 *      强边缘 / 长直线先从边界接上，再交给后面的 EM 细化；结构能延伸得更远
 *   d) 每层迭代加到最粗 8 次、中间 8 次、最细 12 次，让每一层都收敛得更充分
 *   e) 用两个不同随机种子各跑一遍，按边界接缝评分取更连贯的一轮：单次 PatchMatch
 *      偶尔会整块选错源补丁（硬边 / 糊块），多跑一轮能明显减少这种坏结果
 *   f) ROI 上下文再放大一档，羽化加宽到至少 5px，跨明暗 / 复杂背景的接缝更柔和
 *
 * 关键约束：
 *   - 源补丁必须完全不与孔洞重叠；options.source 非空时还必须完全落在参考区域内
 *     这样红色涂抹区域（孔洞）无论是否与参考区域重叠，都不会被当作样本
 *   - 已知像素在迭代中保持不变，避免细节被反复平均而变糊
 *   - 全程单线程、只用 C++ 标准库，不引入任何第三方依赖
 *
 * 已知局限（原型阶段）：
 *   - 多个相距很远的孔洞会合并成一个 ROI，浪费算力
 *   - 遮罩极大（超过整图 88%）时找不到源区域，直接报错
 *   - 不做结构/颜色分层，强结构（长直线、人脸）的大面积移除效果有限；
 *     普通 / 加强方案能改善纹理 / 颜色连续性，但仍不等于本地 AI 重绘
 *   - 只填充 RGB，Alpha 通道原样保留
 */

#include <napi.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <limits>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace {

constexpr float kInf = std::numeric_limits<float>::max();

struct Params {
  // 默认值即界面上不再暴露的唯一档位：补丁 9、每层迭代 8、sigma 11、
  // 金字塔最多 4 层（maxLevels=3 再 +1）。实测再加层会在粗层产生色偏 / 接缝，
  // 而 patch / iterations 继续增大收益已接近 0。
  int patch = 9;
  int iterations = 8;
  int maxLevels = 3;
  int feather = 2;
  float sigma = 11.0f;
  bool colorAdapt = true;
  bool enhanced = false;
  // 加强方案的结构初始化：按 Criminisi 优先级铺补丁。structureLevels 表示从最粗层
  // 往下铺几层（1 = 只铺最粗层；3 会再铺两层，结构能延伸到更细的尺度）。
  // 实测 3 层比 2 层更能把弯曲边界接顺，凸起 / 凹陷更少。
  bool structureInit = true;
  int structureLevels = 3;
  // 加强方案的粗层补丁增长速度：0 = 所有层同尺寸，1 = 每粗两层 +1，2 = 每粗一层 +1，
  // 3 = 只在最粗两层放大（默认；兼顾结构连续性和大面积纹理细节）
  int patchGrowth = 3;
  // 加强方案每层迭代次数。加强方案本来就慢，多迭代让每层都收敛得更充分。
  int iterTop = 8;
  int iterMid = 8;
  int iterFine = 12;
  // 加强方案的最优候选轮数：用不同随机种子各跑一遍，按边界接缝评分挑最好的一轮。
  // 只对中等以上的孔洞生效（太小的孔洞多跑没有意义）。
  int multiPass = 2;
  // 偏移一致性权重：0.5 在结构连续性（地平线 / 边缘 / 纹理走向）和
  // 纹理多样性之间比较平衡；调大更容易把整块源区域“搬”过来，调小更接近随机取样。
  float coherence = 0.5f;
  uint32_t seed = 20240517u;
};

// 轻量随机数：xorshift32，避免 std::uniform_int_distribution 的构造开销
struct Rng {
  uint32_t state;
  explicit Rng(uint32_t seed) : state(seed != 0 ? seed : 1u) {}
  uint32_t Next() {
    state ^= state << 13;
    state ^= state >> 17;
    state ^= state << 5;
    return state;
  }
  int Int(int lo, int hi) {
    if (hi <= lo) return lo;
    return lo + static_cast<int>(Next() % static_cast<uint32_t>(hi - lo + 1));
  }
};

int ClampInt(int value, int lo, int hi) {
  return value < lo ? lo : (value > hi ? hi : value);
}

uint8_t ClampByte(float value) {
  const int v = static_cast<int>(std::lround(value));
  return static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v));
}

struct Layer {
  int w = 0;
  int h = 0;
  std::vector<uint8_t> rgb;     // w*h*3
  std::vector<uint8_t> mask;    // w*h，1 = 孔洞
  std::vector<int32_t> sat;     // 遮罩积分图，(w+1)*(h+1)
  std::vector<uint8_t> target;  // w*h，1 = 补丁与孔洞重叠（需要求最近邻）
  // 用户指定的参考区域（可选）：w*h，1 = 允许取样。为空表示不限制（自动从孔洞周围取样）。
  // satSrc 是“不可取样”像素的积分图，用来快速判断一个补丁是否完全落在参考区域内。
  std::vector<uint8_t> srcRegion;
  std::vector<int32_t> satSrc;
  std::vector<int32_t> srcList; // 可作为源的中心点下标（补丁完全已知且在界内）
  std::vector<int32_t> nnx;     // 最近邻源中心 x
  std::vector<int32_t> nny;     // 最近邻源中心 y
  std::vector<float> acc;       // 投票累加，w*h*3
  std::vector<float> weight;    // 投票权重累加，w*h
  // 投票/搜索的临时缓冲：每个目标补丁的归一化距离，以及覆盖该像素的最小距离。
  // 按层复用，避免每轮迭代重新分配。
  std::vector<float> patchMsd;  // w*h，仅 target 像素有效
  std::vector<float> minMsd;    // w*h，覆盖该像素的所有补丁里的最小距离

  inline uint8_t *Px(int x, int y) {
    return &rgb[(static_cast<size_t>(y) * w + x) * 3];
  }
  inline const uint8_t *Px(int x, int y) const {
    return &rgb[(static_cast<size_t>(y) * w + x) * 3];
  }

  // 矩形内遮罩像素数（闭区间）
  int RectSum(int x0, int y0, int x1, int y1) const {
    const size_t stride = static_cast<size_t>(w) + 1;
    const int32_t a = sat[static_cast<size_t>(y0) * stride + x0];
    const int32_t b = sat[static_cast<size_t>(y0) * stride + (x1 + 1)];
    const int32_t c = sat[static_cast<size_t>(y1 + 1) * stride + x0];
    const int32_t d = sat[static_cast<size_t>(y1 + 1) * stride + (x1 + 1)];
    return d - b - c + a;
  }

  // 矩形内“不可取样”像素数（闭区间）；srcRegion 为空时不使用
  int RectSumSrc(int x0, int y0, int x1, int y1) const {
    const size_t stride = static_cast<size_t>(w) + 1;
    const int32_t a = satSrc[static_cast<size_t>(y0) * stride + x0];
    const int32_t b = satSrc[static_cast<size_t>(y0) * stride + (x1 + 1)];
    const int32_t c = satSrc[static_cast<size_t>(y1 + 1) * stride + x0];
    const int32_t d = satSrc[static_cast<size_t>(y1 + 1) * stride + (x1 + 1)];
    return d - b - c + a;
  }

  // 源补丁：整个补丁都在界内且不含孔洞；指定了参考区域时还必须完全落在参考区域内
  bool SourceValid(int x, int y, int r) const {
    const int x0 = x - r;
    const int y0 = y - r;
    const int x1 = x + r;
    const int y1 = y + r;
    if (x0 < 0 || y0 < 0 || x1 >= w || y1 >= h) return false;
    if (RectSum(x0, y0, x1, y1) != 0) return false;
    if (!srcRegion.empty() && RectSumSrc(x0, y0, x1, y1) != 0) return false;
    return true;
  }

  // 目标补丁：整个补丁在界内且至少含一个孔洞
  bool TargetValid(int x, int y, int r) const {
    const int x0 = x - r;
    const int y0 = y - r;
    const int x1 = x + r;
    const int y1 = y + r;
    if (x0 < 0 || y0 < 0 || x1 >= w || y1 >= h) return false;
    return RectSum(x0, y0, x1, y1) > 0;
  }
};

void BuildAux(Layer &layer, int r) {
  const int w = layer.w;
  const int h = layer.h;

  layer.sat.assign(static_cast<size_t>(w + 1) * (h + 1), 0);
  for (int y = 0; y < h; ++y) {
    int rowSum = 0;
    for (int x = 0; x < w; ++x) {
      rowSum += layer.mask[static_cast<size_t>(y) * w + x] ? 1 : 0;
      layer.sat[static_cast<size_t>(y + 1) * (w + 1) + (x + 1)] =
          layer.sat[static_cast<size_t>(y) * (w + 1) + (x + 1)] + rowSum;
    }
  }

  if (!layer.srcRegion.empty()) {
    layer.satSrc.assign(static_cast<size_t>(w + 1) * (h + 1), 0);
    for (int y = 0; y < h; ++y) {
      int rowSum = 0;
      for (int x = 0; x < w; ++x) {
        rowSum += layer.srcRegion[static_cast<size_t>(y) * w + x] ? 0 : 1;
        layer.satSrc[static_cast<size_t>(y + 1) * (w + 1) + (x + 1)] =
            layer.satSrc[static_cast<size_t>(y) * (w + 1) + (x + 1)] + rowSum;
      }
    }
  } else {
    layer.satSrc.clear();
  }

  layer.target.assign(static_cast<size_t>(w) * h, 0);
  layer.srcList.clear();
  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      if (layer.SourceValid(x, y, r)) {
        layer.srcList.push_back(static_cast<int32_t>(y) * w + x);
      } else if (layer.TargetValid(x, y, r)) {
        layer.target[static_cast<size_t>(y) * w + x] = 1;
      }
    }
  }
}

// 2x2 下采样：颜色只用已知子像素平均，遮罩取“任意一个是孔洞”
Layer Downsample(const Layer &src) {
  Layer dst;
  dst.w = std::max(1, src.w / 2);
  dst.h = std::max(1, src.h / 2);
  dst.rgb.assign(static_cast<size_t>(dst.w) * dst.h * 3, 0);
  dst.mask.assign(static_cast<size_t>(dst.w) * dst.h, 0);
  if (!src.srcRegion.empty()) dst.srcRegion.assign(static_cast<size_t>(dst.w) * dst.h, 0);

  for (int y = 0; y < dst.h; ++y) {
    for (int x = 0; x < dst.w; ++x) {
      int count = 0;
      int sum[3] = {0, 0, 0};
      bool hole = false;
      bool source = false;
      for (int dy = 0; dy < 2; ++dy) {
        const int sy = std::min(src.h - 1, y * 2 + dy);
        for (int dx = 0; dx < 2; ++dx) {
          const int sx = std::min(src.w - 1, x * 2 + dx);
          const size_t si = static_cast<size_t>(sy) * src.w + sx;
          if (src.mask[si]) {
            hole = true;
            continue;
          }
          if (!src.srcRegion.empty() && src.srcRegion[si]) source = true;
          const uint8_t *p = &src.rgb[si * 3];
          sum[0] += p[0];
          sum[1] += p[1];
          sum[2] += p[2];
          ++count;
        }
      }
      const size_t di = static_cast<size_t>(y) * dst.w + x;
      dst.mask[di] = hole ? 1 : 0;
      // 参考区域用“任一子像素可取样即为 1”的宽松下采样：粗层只负责给 NNF 指方向，
      // 最细层仍按完整补丁严格包含来校验，避免细长参考区域在粗层直接消失。
      if (!dst.srcRegion.empty()) dst.srcRegion[di] = source ? 1 : 0;
      if (count > 0) {
        uint8_t *q = &dst.rgb[di * 3];
        q[0] = static_cast<uint8_t>(sum[0] / count);
        q[1] = static_cast<uint8_t>(sum[1] / count);
        q[2] = static_cast<uint8_t>(sum[2] / count);
      }
    }
  }
  return dst;
}

long long CountHoles(const Layer &layer) {
  long long count = 0;
  for (uint8_t value : layer.mask) {
    if (value) ++count;
  }
  return count;
}

// 最粗层初始化：把每个孔洞像素填成“最近的已知像素”颜色（chamfer 传播），
// 再做少量 Jacobi 平滑。比全局均值更贴近孔洞周围的真实颜色，PatchMatch 收敛更快、
// 不容易在开头就把色偏带进结构里。指定参考区域时只用参考区域内的已知像素做种子。
void NearestFill(Layer &layer) {
  const int w = layer.w;
  const int h = layer.h;
  const size_t n = static_cast<size_t>(w) * h;
  const bool restricted = !layer.srcRegion.empty();
  const float big = 1e30f;

  auto seedAllowed = [&](size_t i) {
    if (layer.mask[i]) return false;
    return !restricted || layer.srcRegion[i];
  };

  std::vector<float> dist(n, big);
  std::vector<uint8_t> color(n * 3, 0);
  long long seeds = 0;
  for (size_t i = 0; i < n; ++i) {
    if (!seedAllowed(i)) continue;
    dist[i] = 0.0f;
    color[i * 3] = layer.rgb[i * 3];
    color[i * 3 + 1] = layer.rgb[i * 3 + 1];
    color[i * 3 + 2] = layer.rgb[i * 3 + 2];
    ++seeds;
  }
  // 参考区域可能整个落在孔洞里（或没涂到已知像素），退回用全部已知像素，避免直接失败
  if (seeds == 0 && restricted) {
    for (size_t i = 0; i < n; ++i) {
      if (layer.mask[i]) continue;
      dist[i] = 0.0f;
      color[i * 3] = layer.rgb[i * 3];
      color[i * 3 + 1] = layer.rgb[i * 3 + 1];
      color[i * 3 + 2] = layer.rgb[i * 3 + 2];
      ++seeds;
    }
  }
  if (seeds == 0) {
    throw std::runtime_error("遮罩覆盖了整幅图，没有可用于填充的已知像素");
  }

  const float diagonal = 1.41421356f;
  auto relax = [&](size_t i, size_t from, float cost) {
    const float d = dist[from] + cost;
    if (d >= dist[i]) return;
    dist[i] = d;
    color[i * 3] = color[from * 3];
    color[i * 3 + 1] = color[from * 3 + 1];
    color[i * 3 + 2] = color[from * 3 + 2];
  };

  // 两遍 chamfer：正向（左 / 上 / 左上 / 右上）+ 反向（右 / 下 / 右下 / 左下）
  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (dist[i] == 0.0f) continue;
      if (x > 0) relax(i, i - 1, 1.0f);
      if (y > 0) relax(i, i - w, 1.0f);
      if (x > 0 && y > 0) relax(i, i - w - 1, diagonal);
      if (x + 1 < w && y > 0) relax(i, i - w + 1, diagonal);
    }
  }
  for (int y = h - 1; y >= 0; --y) {
    for (int x = w - 1; x >= 0; --x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (dist[i] == 0.0f) continue;
      if (x + 1 < w) relax(i, i + 1, 1.0f);
      if (y + 1 < h) relax(i, i + w, 1.0f);
      if (x + 1 < w && y + 1 < h) relax(i, i + w + 1, diagonal);
      if (x > 0 && y + 1 < h) relax(i, i + w - 1, diagonal);
    }
  }

  for (size_t i = 0; i < n; ++i) {
    if (!layer.mask[i]) continue;
    layer.rgb[i * 3] = color[i * 3];
    layer.rgb[i * 3 + 1] = color[i * 3 + 1];
    layer.rgb[i * 3 + 2] = color[i * 3 + 2];
  }

  // 少量平滑：把 Voronoi 状的硬边压平一点，但保留局部颜色；已知像素保持不动
  std::vector<uint8_t> a = layer.rgb;
  std::vector<uint8_t> b = a;
  for (int pass = 0; pass < 8; ++pass) {
    for (int y = 0; y < h; ++y) {
      for (int x = 0; x < w; ++x) {
        const size_t i = static_cast<size_t>(y) * w + x;
        if (!layer.mask[i]) continue;
        int count = 0;
        int sum[3] = {0, 0, 0};
        const int nx[4] = {x - 1, x + 1, x, x};
        const int ny[4] = {y, y, y - 1, y + 1};
        for (int k = 0; k < 4; ++k) {
          if (nx[k] < 0 || nx[k] >= w || ny[k] < 0 || ny[k] >= h) continue;
          const size_t ni = static_cast<size_t>(ny[k]) * w + nx[k];
          // 指定参考区域时，孔洞外的非参考像素不参与平滑，避免颜色被带偏
          if (restricted && !layer.mask[ni] && !layer.srcRegion[ni]) continue;
          const uint8_t *p = &a[ni * 3];
          sum[0] += p[0];
          sum[1] += p[1];
          sum[2] += p[2];
          ++count;
        }
        if (count == 0) continue;
        uint8_t *q = &b[i * 3];
        q[0] = static_cast<uint8_t>(sum[0] / count);
        q[1] = static_cast<uint8_t>(sum[1] / count);
        q[2] = static_cast<uint8_t>(sum[2] / count);
      }
    }
    std::swap(a, b);
  }
  layer.rgb = std::move(a);
}

// 补丁 SSD；sum 一旦超过当前最优就提前返回
inline float PatchDist(const Layer &layer, int x, int y, int sx, int sy, float best, int r) {
  float sum = 0.0f;
  for (int dy = -r; dy <= r; ++dy) {
    const uint8_t *a = layer.Px(x, y + dy);
    const uint8_t *b = layer.Px(sx, sy + dy);
    const int span = r * 3;
    for (int dx = -span; dx <= span; dx += 3) {
      const int d0 = static_cast<int>(a[dx]) - b[dx];
      const int d1 = static_cast<int>(a[dx + 1]) - b[dx + 1];
      const int d2 = static_cast<int>(a[dx + 2]) - b[dx + 2];
      sum += static_cast<float>(d0 * d0 + d1 * d1 + d2 * d2);
      if (sum >= best) return sum;
    }
  }
  return sum;
}

// 只比较目标补丁里“真正已知”的像素。结构初始化阶段孔洞内还是最近邻猜出来的
// 颜色，把它一起算进 SSD 会惩罚那些真正延续边界的补丁，导致边界被压平、出现
// 台阶状的凸起 / 凹陷；这里只信孔洞外的像素，让结构先沿边界接进来。
inline float PatchDistKnown(const Layer &layer, const std::vector<uint8_t> &known,
                            int x, int y, int sx, int sy, float best, int r) {
  float sum = 0.0f;
  for (int dy = -r; dy <= r; ++dy) {
    const int py = y + dy;
    const uint8_t *a = layer.Px(x, py);
    const uint8_t *b = layer.Px(sx, sy + dy);
    const int span = r * 3;
    for (int dx = -span; dx <= span; dx += 3) {
      const int pxi = x + dx / 3;
      if (!known[static_cast<size_t>(py) * layer.w + pxi]) continue;
      const int d0 = static_cast<int>(a[dx]) - b[dx];
      const int d1 = static_cast<int>(a[dx + 1]) - b[dx + 1];
      const int d2 = static_cast<int>(a[dx + 2]) - b[dx + 2];
      sum += static_cast<float>(d0 * d0 + d1 * d1 + d2 * d2);
      if (sum >= best) return sum;
    }
  }
  return sum;
}

// 加强方案的结构初始化：在“最近已知像素”底图上，按 Criminisi 的优先级顺序逐块拷贝
// 源补丁。优先级 = 置信度 × 等照度项，等照度项让强边缘 / 长直线先被补上，
// 结构会从孔洞边界向里延伸，而不是被最近邻初始化抹平。
// 只在较粗的几层（孔洞像素很少）运行，代价可控；剩余未覆盖的像素沿用最近邻结果。
// 源补丁先用平均色筛出一批接近的候选，再只对目标补丁的已知像素做 SSD；
// 不随机抽样，相同输入结果可复现。
void StructureFill(Layer &layer, int r) {
  const int w = layer.w;
  const int h = layer.h;
  const size_t n = static_cast<size_t>(w) * h;
  const int patchPixels = (2 * r + 1) * (2 * r + 1);

  std::vector<uint8_t> known(n, 1);
  std::vector<float> confidence(n, 1.0f);
  long long holes = 0;
  for (size_t i = 0; i < n; ++i) {
    if (!layer.mask[i]) continue;
    known[i] = 0;
    confidence[i] = 0.0f;
    ++holes;
  }
  if (holes == 0 || holes > 4000) return;  // 太大的顶层孔洞直接交给后续 EM
  const int srcCount = static_cast<int>(layer.srcList.size());
  if (srcCount <= 0) return;

  // 预计算每个源补丁的平均色，后续每步先用颜色筛出候选，再做 SSD。
  // 这样不依赖随机抽样，结果可复现，也比在整张源图里随机撞更稳。
  std::vector<float> srcMean(static_cast<size_t>(srcCount) * 3, 0.0f);
  for (int k = 0; k < srcCount; ++k) {
    const int pick = layer.srcList[k];
    const int sx = pick % w;
    const int sy = pick / w;
    double sum[3] = {0.0, 0.0, 0.0};
    for (int dy = -r; dy <= r; ++dy) {
      for (int dx = -r; dx <= r; ++dx) {
        const uint8_t *p = layer.Px(sx + dx, sy + dy);
        sum[0] += p[0];
        sum[1] += p[1];
        sum[2] += p[2];
      }
    }
    srcMean[k * 3] = static_cast<float>(sum[0] / patchPixels);
    srcMean[k * 3 + 1] = static_cast<float>(sum[1] / patchPixels);
    srcMean[k * 3 + 2] = static_cast<float>(sum[2] / patchPixels);
  }
  std::vector<int32_t> order(srcCount);
  std::vector<float> rankDistance(srcCount, 0.0f);

  auto luminance = [&](int x, int y) -> float {
    const uint8_t *p = layer.Px(x, y);
    return 0.299f * p[0] + 0.587f * p[1] + 0.114f * p[2];
  };

  const int frontDx[8] = {-1, 0, 1, -1, 1, -1, 0, 1};
  const int frontDy[8] = {-1, -1, -1, 0, 0, 1, 1, 1};
  const long long maxIterations = holes + 16;
  int prevSrcX = -1;
  int prevSrcY = -1;
  int prevPx = 0;
  int prevPy = 0;

  for (long long iter = 0; iter < maxIterations; ++iter) {
    // 前沿：还没填充、但至少有一个已知 / 已填充邻居的像素
    std::vector<int32_t> front;
    front.reserve(static_cast<size_t>(holes));
    for (int y = 0; y < h; ++y) {
      for (int x = 0; x < w; ++x) {
        const size_t i = static_cast<size_t>(y) * w + x;
        if (known[i]) continue;
        bool adjacent = false;
        for (int k = 0; k < 8 && !adjacent; ++k) {
          const int ax = x + frontDx[k];
          const int ay = y + frontDy[k];
          if (ax < 0 || ax >= w || ay < 0 || ay >= h) continue;
          if (known[static_cast<size_t>(ay) * w + ax]) adjacent = true;
        }
        if (adjacent) front.push_back(static_cast<int32_t>(i));
      }
    }
    if (front.empty()) break;

    // 选优先级最高的前沿像素：置信度 × 等照度项
    int bestIndex = -1;
    double bestPriority = -1.0;
    float bestConfidence = 0.0f;
    for (int32_t idx : front) {
      const int x = idx % w;
      const int y = idx / w;
      if (x < r || y < r || x >= w - r || y >= h - r) continue;

      double csum = 0.0;
      for (int dy = -r; dy <= r; ++dy) {
        const size_t row = static_cast<size_t>(y + dy) * w + (x - r);
        for (int dx = 0; dx <= 2 * r; ++dx) csum += confidence[row + dx];
      }
      const float conf = static_cast<float>(csum / patchPixels);

      // 图像梯度（亮度，中心差分）
      const int xm = std::max(0, x - 1);
      const int xp = std::min(w - 1, x + 1);
      const int ym = std::max(0, y - 1);
      const int yp = std::min(h - 1, y + 1);
      const float ix = (luminance(xp, y) - luminance(xm, y)) * 0.5f;
      const float iy = (luminance(x, yp) - luminance(x, ym)) * 0.5f;

      // 已知区域掩码的 Sobel 梯度 = 前沿法线（指向已知一侧）
      double mx = 0.0;
      double my = 0.0;
      for (int dy = -1; dy <= 1; ++dy) {
        for (int dx = -1; dx <= 1; ++dx) {
          const int gx = ClampInt(x + dx, 0, w - 1);
          const int gy = ClampInt(y + dy, 0, h - 1);
          const double v = known[static_cast<size_t>(gy) * w + gx] ? 1.0 : 0.0;
          // Gx 核 [[-1,0,1],[-2,0,2],[-1,0,1]]；Gy 核 [[-1,-2,-1],[0,0,0],[1,2,1]]
          const double kx = static_cast<double>(dx);
          const double ky = static_cast<double>(dy);
          mx += v * kx * (dy == 0 ? 2.0 : 1.0);
          my += v * ky * (dx == 0 ? 2.0 : 1.0);
        }
      }
      const double mnorm = std::sqrt(mx * mx + my * my);
      double data = 0.0;
      if (mnorm > 1e-6) {
        data = std::fabs(static_cast<double>(ix) * (my / mnorm) -
                         static_cast<double>(iy) * (mx / mnorm)) / 255.0;
      }
      if (data > 1.0) data = 1.0;
      const double priority = conf * (data + 0.02);
      if (priority > bestPriority) {
        bestPriority = priority;
        bestIndex = idx;
        bestConfidence = conf;
      }
    }
    if (bestIndex < 0) break;

    const int px = bestIndex % w;
    const int py = bestIndex / w;

    // 先用平均色筛出最接近的一批源补丁，再做 SSD；不随机抽样，结果可复现
    double targetSum[3] = {0.0, 0.0, 0.0};
    for (int dy = -r; dy <= r; ++dy) {
      for (int dx = -r; dx <= r; ++dx) {
        const uint8_t *p = layer.Px(px + dx, py + dy);
        targetSum[0] += p[0];
        targetSum[1] += p[1];
        targetSum[2] += p[2];
      }
    }
    const float targetMean[3] = {
        static_cast<float>(targetSum[0] / patchPixels),
        static_cast<float>(targetSum[1] / patchPixels),
        static_cast<float>(targetSum[2] / patchPixels)};
    // 源中心很多时按固定步长取样，避免在大图上每步都扫几十万个候选；
    // 步长是确定性的，结果仍然可复现。
    const int rankStride = srcCount > 4096 ? (srcCount + 4095) / 4096 : 1;
    int orderCount = 0;
    for (int k = 0; k < srcCount; k += rankStride) {
      order[orderCount++] = k;
      const float d0 = srcMean[k * 3] - targetMean[0];
      const float d1 = srcMean[k * 3 + 1] - targetMean[1];
      const float d2 = srcMean[k * 3 + 2] - targetMean[2];
      rankDistance[k] = d0 * d0 + d1 * d1 + d2 * d2;
    }
    int candidates = std::min(orderCount, 256);
    if (orderCount > candidates) {
      std::nth_element(order.begin(), order.begin() + candidates, order.begin() + orderCount,
                       [&](int a, int b) {
                         if (rankDistance[a] != rankDistance[b]) {
                           return rankDistance[a] < rankDistance[b];
                         }
                         return a < b;
                       });
    }

    int bx = -1;
    int by = -1;
    float bestDist = kInf;
    auto trySource = [&](int sx, int sy) {
      if (!layer.SourceValid(sx, sy, r)) return;
      const float d = PatchDistKnown(layer, known, px, py, sx, sy, bestDist, r);
      if (d < bestDist) {
        bestDist = d;
        bx = sx;
        by = sy;
      }
    };
    for (int k = 0; k < candidates; ++k) {
      const int pick = layer.srcList[order[k]];
      trySource(pick % w, pick / w);
    }
    // 上一块补丁的偏移也作为候选，帮助结构连续延伸
    if (prevSrcX >= 0) {
      trySource(prevSrcX + (px - prevPx), prevSrcY + (py - prevPy));
    }
    if (bx < 0) break;
    prevSrcX = bx;
    prevSrcY = by;
    prevPx = px;
    prevPy = py;

    // 拷贝源补丁到目标补丁里的未知像素；置信度沿用当前优先级的置信度
    bool filledAny = false;
    for (int dy = -r; dy <= r; ++dy) {
      for (int dx = -r; dx <= r; ++dx) {
        const size_t ti = static_cast<size_t>(py + dy) * w + (px + dx);
        if (known[ti]) continue;
        const uint8_t *p = layer.Px(bx + dx, by + dy);
        uint8_t *q = &layer.rgb[ti * 3];
        q[0] = p[0];
        q[1] = p[1];
        q[2] = p[2];
        known[ti] = 1;
        confidence[ti] = bestConfidence;
        filledAny = true;
        --holes;
      }
    }
    if (!filledAny) break;
    if (holes <= 0) break;
  }
}

void RandomInitNNF(Layer &layer, Rng &rng) {
  const size_t n = static_cast<size_t>(layer.w) * layer.h;
  layer.nnx.assign(n, -1);
  layer.nny.assign(n, -1);
  if (layer.srcList.empty()) {
    throw std::runtime_error(layer.srcRegion.empty()
                                 ? "找不到可用的源区域（遮罩可能过大）"
                                 : "参考区域内找不到完整可用的样本，请扩大参考区域（蓝色）");
  }
  const int last = static_cast<int>(layer.srcList.size()) - 1;
  for (int y = 0; y < layer.h; ++y) {
    for (int x = 0; x < layer.w; ++x) {
      const size_t i = static_cast<size_t>(y) * layer.w + x;
      if (!layer.target[i]) continue;
      const int pick = layer.srcList[rng.Int(0, last)];
      layer.nnx[i] = pick % layer.w;
      layer.nny[i] = pick / layer.w;
    }
  }
}

void InitHoleFromCoarse(Layer &fine, const Layer &coarse) {
  for (int y = 0; y < fine.h; ++y) {
    const int cy = std::min(coarse.h - 1, y / 2);
    for (int x = 0; x < fine.w; ++x) {
      const size_t i = static_cast<size_t>(y) * fine.w + x;
      if (!fine.mask[i]) continue;
      const int cx = std::min(coarse.w - 1, x / 2);
      const uint8_t *p = coarse.Px(cx, cy);
      uint8_t *q = fine.Px(x, y);
      q[0] = p[0];
      q[1] = p[1];
      q[2] = p[2];
    }
  }
}

void UpsampleNNF(Layer &fine, const Layer &coarse, int r, Rng &rng) {
  const size_t n = static_cast<size_t>(fine.w) * fine.h;
  fine.nnx.assign(n, -1);
  fine.nny.assign(n, -1);
  if (fine.srcList.empty()) {
    throw std::runtime_error(fine.srcRegion.empty()
                                 ? "找不到可用的源区域（遮罩可能过大）"
                                 : "参考区域内找不到完整可用的样本，请扩大参考区域（蓝色）");
  }

  for (int y = 0; y < fine.h; ++y) {
    const int cy = std::min(coarse.h - 1, y / 2);
    for (int x = 0; x < fine.w; ++x) {
      const size_t i = static_cast<size_t>(y) * fine.w + x;
      if (!fine.target[i]) continue;
      const int cx = std::min(coarse.w - 1, x / 2);
      const int coarseIndex = cy * coarse.w + cx;
      int sx = coarse.nnx[static_cast<size_t>(coarseIndex)];
      int sy = coarse.nny[static_cast<size_t>(coarseIndex)];
      if (sx < 0 || sy < 0) continue;
      sx = ClampInt(sx * 2, r, fine.w - 1 - r);
      sy = ClampInt(sy * 2, r, fine.h - 1 - r);
      if (fine.SourceValid(sx, sy, r)) {
        fine.nnx[i] = sx;
        fine.nny[i] = sy;
      }
    }
  }

  const int last = static_cast<int>(fine.srcList.size()) - 1;
  for (size_t i = 0; i < n; ++i) {
    if (!fine.target[i] || fine.nnx[i] >= 0) continue;
    const int pick = fine.srcList[rng.Int(0, last)];
    fine.nnx[i] = pick % fine.w;
    fine.nny[i] = pick / fine.w;
  }
}

// 一遍 PatchMatch：在 SSD 之外加入“偏移一致性”评分。邻域里已匹配的补丁
// 通常从源图同一块区域连续取样，当前候选的偏移偏离这个平均值越多，得分越差，
// 这样长直线 / 边缘 / 渐变更容易接上。随机搜索夹取到不合法候选时改从合法源中心
// 列表取样，保证每个候选都能真正参与比较。
void SearchOnce(Layer &layer, int r, Rng &rng, float coherence) {
  const int w = layer.w;
  const int h = layer.h;
  const int patchPixels = (2 * r + 1) * (2 * r + 1);
  const float invNorm = 1.0f / static_cast<float>(patchPixels * 3);
  const float coherenceWeight = std::max(0.0f, coherence);
  const float maxDeviation = 20.0f;

  // 周围 4 个目标像素的平均偏移（源坐标 - 目标坐标），没有可用邻居时返回 false
  auto localOffset = [&](int x, int y, int &ex, int &ey) -> bool {
    const int nx[4] = {x - 1, x + 1, x, x};
    const int ny[4] = {y, y, y - 1, y + 1};
    int sumX = 0;
    int sumY = 0;
    int count = 0;
    for (int k = 0; k < 4; ++k) {
      const int ax = nx[k];
      const int ay = ny[k];
      if (ax < 0 || ax >= w || ay < 0 || ay >= h) continue;
      const size_t ni = static_cast<size_t>(ay) * w + ax;
      if (!layer.target[ni]) continue;
      const int qx = layer.nnx[ni];
      const int qy = layer.nny[ni];
      if (qx < 0 || qy < 0) continue;
      sumX += qx - ax;
      sumY += qy - ay;
      ++count;
    }
    if (count == 0) return false;
    ex = static_cast<int>(std::lround(static_cast<double>(sumX) / count));
    ey = static_cast<int>(std::lround(static_cast<double>(sumY) / count));
    return true;
  };

  auto penalty = [&](int x, int y, int cx, int cy, bool hasOffset, int ex, int ey) -> float {
    if (!hasOffset || coherenceWeight <= 0.0f) return 0.0f;
    float dev = static_cast<float>(std::abs((cx - x) - ex) + std::abs((cy - y) - ey));
    if (dev > maxDeviation) dev = maxDeviation;
    return coherenceWeight * dev;
  };

  // limitScore 用于提前终止：score = SSD / (patchPixels*3) + penalty，换算成 SSD 阈值后
  // 交给 PatchDist，一旦部分和超过阈值就提前返回。
  auto scoreOf = [&](int x, int y, int cx, int cy, bool hasOffset, int ex, int ey,
                     float limitScore) -> float {
    const float pen = penalty(x, y, cx, cy, hasOffset, ex, ey);
    float rawLimit = kInf;
    if (limitScore < kInf) {
      const float remain = limitScore - pen;
      rawLimit = remain <= 0.0f ? 0.0f : remain / invNorm;
    }
    const float dist = PatchDist(layer, x, y, cx, cy, rawLimit, r);
    return dist * invNorm + pen;
  };

  auto consider = [&](int x, int y, int cx, int cy, bool hasOffset, int ex, int ey,
                      float &best, int &bx, int &by) {
    if (cx < r || cy < r || cx > w - 1 - r || cy > h - 1 - r) return;
    if (cx == bx && cy == by) return;
    if (!layer.SourceValid(cx, cy, r)) return;
    const float score = scoreOf(x, y, cx, cy, hasOffset, ex, ey, best);
    if (score < best) {
      best = score;
      bx = cx;
      by = cy;
    }
  };

  const int dirsX[4] = {-1, 1, 0, 0};
  const int dirsY[4] = {0, 0, -1, 1};

  // 正向扫描：左 / 上已经是本轮更新过的值，右 / 下仍为上一轮的值，都可以作为候选
  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (!layer.target[i]) continue;
      int bx = layer.nnx[i];
      int by = layer.nny[i];
      int ex = 0;
      int ey = 0;
      const bool hasOffset = localOffset(x, y, ex, ey);
      float best = kInf;
      if (bx >= 0 && by >= 0) best = scoreOf(x, y, bx, by, hasOffset, ex, ey, kInf);
      for (int k = 0; k < 4; ++k) {
        const int ax = x + dirsX[k];
        const int ay = y + dirsY[k];
        if (ax < 0 || ax >= w || ay < 0 || ay >= h) continue;
        const size_t ni = static_cast<size_t>(ay) * w + ax;
        if (!layer.target[ni]) continue;
        const int qx = layer.nnx[ni];
        const int qy = layer.nny[ni];
        if (qx < 0 || qy < 0) continue;
        consider(x, y, qx + (x - ax), qy + (y - ay), hasOffset, ex, ey, best, bx, by);
      }
      if (hasOffset) consider(x, y, x + ex, y + ey, hasOffset, ex, ey, best, bx, by);
      layer.nnx[i] = bx;
      layer.nny[i] = by;
    }
  }

  // 反向扫描
  for (int y = h - 1; y >= 0; --y) {
    for (int x = w - 1; x >= 0; --x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (!layer.target[i]) continue;
      int bx = layer.nnx[i];
      int by = layer.nny[i];
      int ex = 0;
      int ey = 0;
      const bool hasOffset = localOffset(x, y, ex, ey);
      float best = kInf;
      if (bx >= 0 && by >= 0) best = scoreOf(x, y, bx, by, hasOffset, ex, ey, kInf);
      for (int k = 0; k < 4; ++k) {
        const int ax = x + dirsX[k];
        const int ay = y + dirsY[k];
        if (ax < 0 || ax >= w || ay < 0 || ay >= h) continue;
        const size_t ni = static_cast<size_t>(ay) * w + ax;
        if (!layer.target[ni]) continue;
        const int qx = layer.nnx[ni];
        const int qy = layer.nny[ni];
        if (qx < 0 || qy < 0) continue;
        consider(x, y, qx + (x - ax), qy + (y - ay), hasOffset, ex, ey, best, bx, by);
      }
      if (hasOffset) consider(x, y, x + ex, y + ey, hasOffset, ex, ey, best, bx, by);
      layer.nnx[i] = bx;
      layer.nny[i] = by;
    }
  }

  // 随机搜索：半径从整幅图开始逐次减半；候选不合法时改从源中心列表取样
  const int lastSrc = static_cast<int>(layer.srcList.size()) - 1;
  const float startRadius = static_cast<float>(std::max(w, h));
  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (!layer.target[i]) continue;
      int bx = layer.nnx[i];
      int by = layer.nny[i];
      if (bx < 0 || by < 0) continue;
      int ex = 0;
      int ey = 0;
      const bool hasOffset = localOffset(x, y, ex, ey);
      float best = scoreOf(x, y, bx, by, hasOffset, ex, ey, kInf);
      float radius = startRadius;
      for (int step = 0; step < 12 && radius >= 1.0f; ++step) {
        const int span = static_cast<int>(radius);
        int cx = ClampInt(bx + rng.Int(-span, span), r, w - 1 - r);
        int cy = ClampInt(by + rng.Int(-span, span), r, h - 1 - r);
        if (!layer.SourceValid(cx, cy, r) && lastSrc >= 0) {
          const int pick = layer.srcList[rng.Int(0, lastSrc)];
          cx = pick % w;
          cy = pick / w;
        }
        consider(x, y, cx, cy, hasOffset, ex, ey, best, bx, by);
        radius *= 0.5f;
      }
      layer.nnx[i] = bx;
      layer.nny[i] = by;
    }
  }
}

// 重叠补丁投票：不再用绝对距离做指数加权（大面积孔洞时所有补丁的距离都很大，
// exp 会一起饱和到下限，退化成平均而发糊），而是逐像素以“覆盖该像素的所有补丁里
// 最小的距离”为基准做加权。这样每个像素始终有一个权重为 1 的最优补丁，其它补丁
// 按差多少平滑降权，细节不会被平均掉。
// 颜色校正默认参与（options.colorAdapt）：按目标补丁已知像素的均值差平移源补丁；
// 已知像素太少时（深处孔洞内部的补丁）不平移，避免用一两个像素的噪声把颜色带偏。
void Vote(Layer &layer, int r, const Params &params) {
  const int w = layer.w;
  const int h = layer.h;
  const size_t n = static_cast<size_t>(w) * h;
  const int patchPixels = (2 * r + 1) * (2 * r + 1);
  const float invNorm = 1.0f / static_cast<float>(patchPixels * 3);

  if (layer.acc.size() != n * 3) layer.acc.assign(n * 3, 0.0f);
  else std::fill(layer.acc.begin(), layer.acc.end(), 0.0f);
  if (layer.weight.size() != n) layer.weight.assign(n, 0.0f);
  else std::fill(layer.weight.begin(), layer.weight.end(), 0.0f);
  if (layer.patchMsd.size() != n) layer.patchMsd.assign(n, 0.0f);
  if (layer.minMsd.size() != n) layer.minMsd.assign(n, kInf);
  else std::fill(layer.minMsd.begin(), layer.minMsd.end(), kInf);

  // 第一遍：算出每个目标补丁的归一化距离，并记录每个像素被覆盖到的最小距离
  for (int y = r; y < h - r; ++y) {
    for (int x = r; x < w - r; ++x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (!layer.target[i]) continue;
      const int sx = layer.nnx[i];
      const int sy = layer.nny[i];
      if (sx < 0 || sy < 0) {
        layer.patchMsd[i] = kInf;
        continue;
      }
      const float dist = PatchDist(layer, x, y, sx, sy, kInf, r);
      const float msd = dist * invNorm;
      layer.patchMsd[i] = msd;
      for (int dy = -r; dy <= r; ++dy) {
        const size_t row = static_cast<size_t>(y + dy) * w + (x - r);
        for (int dx = 0; dx <= 2 * r; ++dx) {
          const size_t index = row + dx;
          if (msd < layer.minMsd[index]) layer.minMsd[index] = msd;
        }
      }
    }
  }

  // 权重查表：exp(-diff / (2σ²))，diff 以 msd 为单位，量化到 1 个整数足够。
  // 相对权重的尺度比绝对距离小，这里把质量档的 sigma 映射到 5.5~9 的窄区间：
  // 太小会把单个补丁“赢家通吃”出块状边界，太大又会退回发糊。
  const float sigma = std::max(5.5f, std::min(9.0f, params.sigma * 0.7f));
  const float denom = 2.0f * sigma * sigma;
  const int kLutSize = 1024;
  std::vector<float> lut(kLutSize);
  for (int k = 0; k < kLutSize; ++k) {
    lut[k] = std::exp(-static_cast<float>(k) / denom);
  }

  // 第二遍：累加颜色；权重按每个像素自己的最小距离做相对化
  for (int y = r; y < h - r; ++y) {
    for (int x = r; x < w - r; ++x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (!layer.target[i]) continue;
      const int sx = layer.nnx[i];
      const int sy = layer.nny[i];
      if (sx < 0 || sy < 0) continue;
      const float msd = layer.patchMsd[i];
      if (!(msd < kInf)) continue;

      float shift[3] = {0.0f, 0.0f, 0.0f};
      if (params.colorAdapt) {
        double targetSum[3] = {0.0, 0.0, 0.0};
        double sourceSum[3] = {0.0, 0.0, 0.0};
        int count = 0;
        for (int dy = -r; dy <= r; ++dy) {
          for (int dx = -r; dx <= r; ++dx) {
            const size_t ti = static_cast<size_t>(y + dy) * w + (x + dx);
            if (layer.mask[ti]) continue;
            const uint8_t *t = layer.Px(x + dx, y + dy);
            const uint8_t *s = layer.Px(sx + dx, sy + dy);
            targetSum[0] += t[0];
            targetSum[1] += t[1];
            targetSum[2] += t[2];
            sourceSum[0] += s[0];
            sourceSum[1] += s[1];
            sourceSum[2] += s[2];
            ++count;
          }
        }
        // 已知像素至少覆盖补丁的 1/8 才做颜色平移，否则噪声太大
        if (count * 8 >= patchPixels) {
          for (int c = 0; c < 3; ++c) {
            shift[c] = static_cast<float>((targetSum[c] - sourceSum[c]) / count);
          }
        }
      }

      for (int dy = -r; dy <= r; ++dy) {
        const size_t row = static_cast<size_t>(y + dy) * w + (x - r);
        const uint8_t *src = layer.Px(sx - r, sy + dy);
        for (int dx = 0; dx <= 2 * r; ++dx) {
          const size_t index = row + dx;
          float diff = msd - layer.minMsd[index];
          if (!(diff > 0.0f)) diff = 0.0f;
          const int slot = diff < static_cast<float>(kLutSize - 1)
                               ? static_cast<int>(diff)
                               : (kLutSize - 1);
          float weight = lut[slot];
          if (weight < 1e-4f) weight = 1e-4f;
          float *a = &layer.acc[index * 3];
          a[0] += weight * (src[dx * 3] + shift[0]);
          a[1] += weight * (src[dx * 3 + 1] + shift[1]);
          a[2] += weight * (src[dx * 3 + 2] + shift[2]);
          layer.weight[index] += weight;
        }
      }
    }
  }

  for (size_t i = 0; i < n; ++i) {
    if (!layer.mask[i] || layer.weight[i] <= 0.0f) continue;
    const float inv = 1.0f / layer.weight[i];
    uint8_t *q = &layer.rgb[i * 3];
    q[0] = ClampByte(layer.acc[i * 3] * inv);
    q[1] = ClampByte(layer.acc[i * 3 + 1] * inv);
    q[2] = ClampByte(layer.acc[i * 3 + 2] * inv);
  }
}

// 到孔洞边界的 chamfer 距离（孔洞内为 0），用于羽化
void FeatherDistance(const Layer &layer, std::vector<float> &dist) {
  const int w = layer.w;
  const int h = layer.h;
  const size_t n = static_cast<size_t>(w) * h;
  const float diagonal = 1.41421356f;
  dist.assign(n, 1e9f);
  for (size_t i = 0; i < n; ++i) {
    if (layer.mask[i]) dist[i] = 0.0f;
  }

  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (dist[i] == 0.0f) continue;
      float best = dist[i];
      if (x > 0) best = std::min(best, dist[i - 1] + 1.0f);
      if (y > 0) best = std::min(best, dist[i - w] + 1.0f);
      if (x > 0 && y > 0) best = std::min(best, dist[i - w - 1] + diagonal);
      if (x + 1 < w && y > 0) best = std::min(best, dist[i - w + 1] + diagonal);
      dist[i] = best;
    }
  }

  for (int y = h - 1; y >= 0; --y) {
    for (int x = w - 1; x >= 0; --x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (dist[i] == 0.0f) continue;
      float best = dist[i];
      if (x + 1 < w) best = std::min(best, dist[i + 1] + 1.0f);
      if (y + 1 < h) best = std::min(best, dist[i + w] + 1.0f);
      if (x + 1 < w && y + 1 < h) best = std::min(best, dist[i + w + 1] + diagonal);
      if (x > 0 && y + 1 < h) best = std::min(best, dist[i + w - 1] + diagonal);
      dist[i] = best;
    }
  }
}

struct InpaintResult {
  std::vector<uint8_t> rgba;
  int width = 0;
  int height = 0;
  int roiX = 0;
  int roiY = 0;
  int roiW = 0;
  int roiH = 0;
  int levels = 0;
  long long holePixels = 0;
  double elapsedMs = 0.0;
  // 加强方案：边界接缝评分（越小越好）与实际跑的候选轮数，便于排查
  double seamScore = 0.0;
  int passes = 1;
};

InpaintResult RunInpaintOnce(const std::vector<uint8_t> &rgba, int width, int height,
                             const std::vector<uint8_t> &mask,
                             const std::vector<uint8_t> &sourceMask, const Params &params,
                             double &seamScore) {
  const auto started = std::chrono::steady_clock::now();
  seamScore = 0.0;

  InpaintResult result;
  result.rgba = rgba;
  result.width = width;
  result.height = height;

  int bx0 = width;
  int by0 = height;
  int bx1 = -1;
  int by1 = -1;
  for (int y = 0; y < height; ++y) {
    for (int x = 0; x < width; ++x) {
      if (!mask[static_cast<size_t>(y) * width + x]) continue;
      ++result.holePixels;
      bx0 = std::min(bx0, x);
      by0 = std::min(by0, y);
      bx1 = std::max(bx1, x);
      by1 = std::max(by1, y);
    }
  }
  if (bx1 < 0) {
    result.elapsedMs =
        std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    return result;
  }

  // 用户指定了参考区域时，ROI 必须把它整个包进来（可能离孔洞较远）
  int sx0 = width;
  int sy0 = height;
  int sx1 = -1;
  int sy1 = -1;
  if (!sourceMask.empty()) {
    for (int y = 0; y < height; ++y) {
      for (int x = 0; x < width; ++x) {
        if (!sourceMask[static_cast<size_t>(y) * width + x]) continue;
        sx0 = std::min(sx0, x);
        sy0 = std::min(sy0, y);
        sx1 = std::max(sx1, x);
        sy1 = std::max(sy1, y);
      }
    }
  }

  const int r = params.patch / 2;
  // 普通 / 加强两种本机方案共用同一套 PatchMatch 流程：
  //   普通 = 之前版本里「加强」那一套（最近已知像素初始化 + 偏移一致性 + 相对加权投票）；
  //   加强 = 在普通之上再加结构优先初始化、最粗两层更大补丁、独立迭代表和更宽羽化。
  const bool strong = params.enhanced;
  // 偏移一致性权重两档一致：加强方案靠更大的补丁和更多迭代继续增强，
  // 不再额外放大 / 削弱一致性，避免一档太黏、一档太散。
  const float coherence = params.coherence;

  // ROI 外扩：给 PatchMatch 留出足够的源区域；面积过大时逐步收缩边距。
  // 加强方案需要更多上下文来维持偏移一致性，多留一点（上限也放大一档）。
  const float marginRatio = strong ? 0.85f : 0.75f;
  int margin = std::max(4 * r + 8, static_cast<int>(std::ceil(
                                         marginRatio * std::max(bx1 - bx0 + 1, by1 - by0 + 1))));
  margin = std::min(margin, strong ? 448 : 384);
  while (margin > 8) {
    const long long rw = std::min(width - 1, bx1 + margin) - std::max(0, bx0 - margin) + 1;
    const long long rh = std::min(height - 1, by1 + margin) - std::max(0, by0 - margin) + 1;
    if (rw * rh <= 4000000) break;
    margin = margin * 3 / 4;
  }

  int rx0 = std::max(0, bx0 - margin);
  int ry0 = std::max(0, by0 - margin);
  int rx1 = std::min(width - 1, bx1 + margin);
  int ry1 = std::min(height - 1, by1 + margin);
  if (sx1 >= 0) {
    rx0 = std::min(rx0, sx0);
    ry0 = std::min(ry0, sy0);
    rx1 = std::max(rx1, sx1);
    ry1 = std::max(ry1, sy1);
  }
  const int roiW = rx1 - rx0 + 1;
  const int roiH = ry1 - ry0 + 1;
  result.roiX = rx0;
  result.roiY = ry0;
  result.roiW = roiW;
  result.roiH = roiH;

  // 贴近图像边缘时向外复制 r 像素，保证边缘孔洞也有合法的目标补丁
  const int padL = (rx0 == 0) ? r : 0;
  const int padT = (ry0 == 0) ? r : 0;
  const int padR = (rx1 == width - 1) ? r : 0;
  const int padB = (ry1 == height - 1) ? r : 0;

  Layer base;
  base.w = roiW + padL + padR;
  base.h = roiH + padT + padB;
  base.rgb.assign(static_cast<size_t>(base.w) * base.h * 3, 0);
  base.mask.assign(static_cast<size_t>(base.w) * base.h, 0);
  const bool restricted = !sourceMask.empty();
  if (restricted) base.srcRegion.assign(static_cast<size_t>(base.w) * base.h, 0);

  for (int ly = 0; ly < base.h; ++ly) {
    const int gy = ClampInt(ry0 + ly - padT, 0, height - 1);
    for (int lx = 0; lx < base.w; ++lx) {
      const int gx = ClampInt(rx0 + lx - padL, 0, width - 1);
      const size_t li = static_cast<size_t>(ly) * base.w + lx;
      const size_t gi = static_cast<size_t>(gy) * width + gx;
      const uint8_t *src = &rgba[gi * 4];
      uint8_t *dst = &base.rgb[li * 3];
      dst[0] = src[0];
      dst[1] = src[1];
      dst[2] = src[2];
      const bool inside = lx >= padL && lx < padL + roiW && ly >= padT && ly < padT + roiH;
      if (inside && mask[gi]) base.mask[li] = 1;
      // 图像边缘的 padding 像素同样沿用最近的参考区域标记，保证边缘处也能取到样本
      if (restricted) base.srcRegion[li] = sourceMask[gi] ? 1 : 0;
    }
  }

  std::vector<Layer> pyramid;
  pyramid.push_back(std::move(base));
  // 普通方案 / 加强方案都在原层数上多加一层，大区域能多一个更粗的结构层；
  // 加强方案再多加一层（上限 7），并让更粗的层使用更大的补丁（见下）。
  const int maxLevels = strong
                            ? std::min(7, std::max(params.maxLevels, 3) + 2)
                            : std::min(6, params.maxLevels + 1);
  while (static_cast<int>(pyramid.size()) < maxLevels) {
    const Layer &prev = pyramid.back();
    if (prev.w < 32 || prev.h < 32) break;
    Layer next = Downsample(prev);
    const long long holes = CountHoles(next);
    if (holes == 0) break;
    // 孔洞占比过高时没有足够源区域，停在当前层
    if (holes * 100 > static_cast<long long>(next.w) * next.h * 88) break;
    // 更粗的一层如果连一个合法源补丁都没有，就不能再往下建：
    // 此时遮罩在小图里已经占满可用内部区域（孔洞半径 + 补丁半径超过半宽），
    // 继续建只会得到一个无法初始化的层，直接停在当前层
    BuildAux(next, r);
    if (next.srcList.empty()) break;
    pyramid.push_back(std::move(next));
  }
  result.levels = static_cast<int>(pyramid.size());

  Rng rng(params.seed);
  const int top = static_cast<int>(pyramid.size()) - 1;
  // 加强方案的粗层用更大补丁：默认只在最粗两层 +2 / +1（最大 15x15），
  // 中间层和最细层用质量档的补丁，这样大结构先被固定、大面积纹理细节不被牺牲。
  auto radiusFor = [&](int level) {
    if (!strong) return r;
    int grown = r;
    if (params.patchGrowth == 2) {
      grown = r + level;
    } else if (params.patchGrowth == 1) {
      grown = r + level / 2;
    } else if (params.patchGrowth == 3) {
      const int fromTop = top - level;
      grown = r + (fromTop <= 1 ? 2 : (fromTop == 2 ? 1 : 0));
    }
    return std::min(7, std::max(r, grown));
  };

  for (int level = top; level >= 0; --level) {
    Layer &layer = pyramid[level];
    int levelRadius = radiusFor(level);
    BuildAux(layer, levelRadius);
    while (layer.srcList.empty() && levelRadius > r) {
      --levelRadius;
      BuildAux(layer, levelRadius);
    }
    if (layer.srcList.empty()) {
      throw std::runtime_error(layer.srcRegion.empty()
                                   ? "遮罩覆盖范围过大，找不到可用的源区域"
                                   : "参考区域内找不到完整可用的样本，请扩大参考区域（蓝色）");
    }

    if (level == top) {
      NearestFill(layer);
      RandomInitNNF(layer, rng);
    } else {
      Layer &coarse = pyramid[level + 1];
      InitHoleFromCoarse(layer, coarse);
      UpsampleNNF(layer, coarse, levelRadius, rng);
      coarse = Layer();  // 上一层用完即释放，降低峰值内存
    }
    // 加强方案：按结构优先级铺补丁，强边缘 / 长直线先从边界接上。
    // structureLevels 控制从最粗层往下铺几层，默认三层，结构能延伸得更远。
    if (strong && params.structureInit && (top - level) < params.structureLevels) {
      StructureFill(layer, levelRadius);
    }

    // 最粗层多迭代几次，细层可以少一些；加强方案用单独的迭代表
    int iterations;
    if (strong) {
      if (top > 0 && level == top) iterations = params.iterTop;
      else if (level == 0) iterations = params.iterFine;
      else iterations = params.iterMid;
    } else {
      iterations = (level == top) ? params.iterations : std::max(2, params.iterations - 1);
      iterations += (level == top) ? 2 : 1;
    }
    iterations = ClampInt(iterations, 1, 40);
    for (int it = 0; it < iterations; ++it) {
      SearchOnce(layer, levelRadius, rng, coherence);
      Vote(layer, levelRadius, params);
    }
    // 两个临时缓冲只在当前层迭代时有用，及时释放，降低大 ROI 的峰值内存
    layer.patchMsd.clear();
    layer.patchMsd.shrink_to_fit();
    layer.minMsd.clear();
    layer.minMsd.shrink_to_fit();
  }

  Layer &fine = pyramid[0];

  // 边界接缝评分：孔洞边界上「填充值」与相邻已知像素的平均色差，越小越不明显。
  // 用羽化之前的填充值算，否则会被羽化混合掩盖。
  {
    double sum = 0.0;
    long long count = 0;
    for (int y = 0; y < fine.h; ++y) {
      for (int x = 0; x < fine.w; ++x) {
        const size_t i = static_cast<size_t>(y) * fine.w + x;
        if (!fine.mask[i] || fine.weight[i] <= 0.0f) continue;
        const uint8_t *fill = &fine.rgb[i * 3];
        const int nx[4] = {x - 1, x + 1, x, x};
        const int ny[4] = {y, y, y - 1, y + 1};
        for (int k = 0; k < 4; ++k) {
          if (nx[k] < 0 || nx[k] >= fine.w || ny[k] < 0 || ny[k] >= fine.h) continue;
          const size_t ni = static_cast<size_t>(ny[k]) * fine.w + nx[k];
          if (fine.mask[ni]) continue;
          const uint8_t *known = &fine.rgb[ni * 3];
          sum += (std::fabs(static_cast<double>(fill[0]) - known[0]) +
                  std::fabs(static_cast<double>(fill[1]) - known[1]) +
                  std::fabs(static_cast<double>(fill[2]) - known[2])) / 3.0;
          ++count;
        }
      }
    }
    seamScore = count > 0 ? sum / static_cast<double>(count) : 0.0;
  }

  // 羽化：普通方案至少 3px，加强方案再宽一点，接缝过渡更柔和；
  // 代价是孔洞边缘 1~5px 的细节会轻微混合。
  const int feather = std::max(params.feather, strong ? 5 : 3);
  std::vector<float> distance;
  if (feather > 0) FeatherDistance(fine, distance);

  for (int ly = padT; ly < padT + roiH; ++ly) {
    for (int lx = padL; lx < padL + roiW; ++lx) {
      const size_t li = static_cast<size_t>(ly) * fine.w + lx;
      if (fine.weight[li] <= 0.0f) continue;

      float alpha = 1.0f;
      if (!fine.mask[li]) {
        if (feather <= 0) continue;
        alpha = 1.0f - distance[li] / static_cast<float>(feather);
        alpha = std::max(0.0f, std::min(1.0f, alpha));
        alpha = alpha * alpha * (3.0f - 2.0f * alpha);  // smoothstep
      }
      if (alpha <= 0.0f) continue;

      const int gx = rx0 + lx - padL;
      const int gy = ry0 + ly - padT;
      uint8_t *dst = &result.rgba[(static_cast<size_t>(gy) * width + gx) * 4];
      const float inv = 1.0f / fine.weight[li];
      for (int c = 0; c < 3; ++c) {
        const float filled = fine.acc[li * 3 + c] * inv;
        const float mixed = dst[c] * (1.0f - alpha) + filled * alpha;
        dst[c] = ClampByte(mixed);
      }
    }
  }

  result.elapsedMs =
      std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
  return result;
}

// 普通方案直接跑一遍；加强方案用不同随机种子跑多遍，按边界接缝评分挑更好的一轮。
// 单次 PatchMatch 的结果对随机初始化比较敏感，偶尔会整块选错源补丁（硬边 / 糊块）；
// 多跑一轮再按「孔洞边界与周围已知像素的色差」选更连贯的那个，能明显减少这种坏结果。
// 不直接平均两轮，是为了避免两次不同的补丁选择叠在一起产生重影 / 发虚。
InpaintResult RunInpaint(const std::vector<uint8_t> &rgba, int width, int height,
                         const std::vector<uint8_t> &mask,
                         const std::vector<uint8_t> &sourceMask, const Params &params) {
  long long holes = 0;
  for (size_t i = 0; i < mask.size(); ++i) {
    if (mask[i]) ++holes;
  }
  // 小孔洞单次结果已经很稳，多跑没有意义
  int passes = params.enhanced ? ClampInt(params.multiPass, 1, 4) : 1;
  if (holes < 400) passes = 1;

  double score = 0.0;
  InpaintResult best = RunInpaintOnce(rgba, width, height, mask, sourceMask, params, score);
  best.passes = 1;
  if (passes <= 1) {
    best.seamScore = score;
    return best;
  }

  double bestScore = score;
  double totalMs = best.elapsedMs;
  for (int pass = 1; pass < passes; ++pass) {
    Params p = params;
    p.seed = params.seed + static_cast<uint32_t>(pass) * 2654435761u;
    double s = 0.0;
    InpaintResult next = RunInpaintOnce(rgba, width, height, mask, sourceMask, p, s);
    totalMs += next.elapsedMs;
    if (s < bestScore) {
      bestScore = s;
      best = std::move(next);
    }
  }
  best.elapsedMs = totalMs;
  best.seamScore = bestScore;
  best.passes = passes;
  return best;
}

class InpaintWorker : public Napi::AsyncWorker {
 public:
  InpaintWorker(Napi::Env env, std::vector<uint8_t> rgba, int width, int height,
                std::vector<uint8_t> mask, std::vector<uint8_t> sourceMask, Params params,
                Napi::Promise::Deferred deferred)
      : Napi::AsyncWorker(env),
        rgba_(std::move(rgba)),
        width_(width),
        height_(height),
        mask_(std::move(mask)),
        sourceMask_(std::move(sourceMask)),
        params_(params),
        deferred_(deferred) {}

  void Execute() override {
    try {
      result_ = RunInpaint(rgba_, width_, height_, mask_, sourceMask_, params_);
    } catch (const std::exception &e) {
      SetError(e.what());
    } catch (...) {
      SetError("创意填充失败：未知错误");
    }
  }

  void OnOK() override {
    Napi::Env env = Env();
    Napi::HandleScope scope(env);

    Napi::Object out = Napi::Object::New(env);
    out.Set("data", Napi::Buffer<uint8_t>::Copy(env, result_.rgba.data(), result_.rgba.size()));
    out.Set("width", Napi::Number::New(env, result_.width));
    out.Set("height", Napi::Number::New(env, result_.height));

    Napi::Object roi = Napi::Object::New(env);
    roi.Set("x", Napi::Number::New(env, result_.roiX));
    roi.Set("y", Napi::Number::New(env, result_.roiY));
    roi.Set("width", Napi::Number::New(env, result_.roiW));
    roi.Set("height", Napi::Number::New(env, result_.roiH));
    out.Set("roi", roi);

    Napi::Object stats = Napi::Object::New(env);
    stats.Set("holePixels", Napi::Number::New(env, static_cast<double>(result_.holePixels)));
    stats.Set("levels", Napi::Number::New(env, result_.levels));
    stats.Set("patch", Napi::Number::New(env, params_.patch));
    stats.Set("iterations", Napi::Number::New(env, params_.iterations));
    stats.Set("sigma", Napi::Number::New(env, params_.sigma));
    stats.Set("colorAdapt", Napi::Boolean::New(env, params_.colorAdapt));
    stats.Set("enhanced", Napi::Boolean::New(env, params_.enhanced));
    stats.Set("coherence", Napi::Number::New(env, params_.coherence));
    stats.Set("sourceRestricted", Napi::Boolean::New(env, !sourceMask_.empty()));
    stats.Set("elapsedMs", Napi::Number::New(env, result_.elapsedMs));
    stats.Set("passes", Napi::Number::New(env, result_.passes));
    stats.Set("seamScore", Napi::Number::New(env, result_.seamScore));
    out.Set("stats", stats);

    deferred_.Resolve(out);
  }

  void OnError(const Napi::Error &error) override { deferred_.Reject(error.Value()); }

 private:
  std::vector<uint8_t> rgba_;
  int width_ = 0;
  int height_ = 0;
  std::vector<uint8_t> mask_;
  std::vector<uint8_t> sourceMask_;
  Params params_;
  Napi::Promise::Deferred deferred_;
  InpaintResult result_;
};

int IntOption(const Napi::Object &options, const char *name, int fallback) {
  if (!options.Has(name)) return fallback;
  const Napi::Value value = options.Get(name);
  if (!value.IsNumber()) return fallback;
  return value.As<Napi::Number>().Int32Value();
}

Napi::Value Inpaint(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();

  if (info.Length() < 4) {
    throw Napi::TypeError::New(
        env, "inpaint(rgba, width, height, mask, options): 需要 4 个参数");
  }
  if (!info[0].IsTypedArray()) {
    throw Napi::TypeError::New(env, "rgba 必须为 Uint8Array 或 Buffer");
  }
  if (!info[1].IsNumber() || !info[2].IsNumber()) {
    throw Napi::TypeError::New(env, "width / height 必须为数字");
  }
  if (!info[3].IsTypedArray()) {
    throw Napi::TypeError::New(env, "mask 必须为 Uint8Array 或 Buffer");
  }

  const Napi::Uint8Array rgba = info[0].As<Napi::Uint8Array>();
  const Napi::Uint8Array mask = info[3].As<Napi::Uint8Array>();
  const int width = info[1].As<Napi::Number>().Int32Value();
  const int height = info[2].As<Napi::Number>().Int32Value();

  if (width <= 0 || height <= 0) {
    throw Napi::RangeError::New(env, "width / height 必须为正整数");
  }

  const size_t pixelCount = static_cast<size_t>(width) * static_cast<size_t>(height);
  const size_t neededRgba = pixelCount * 4;
  if (rgba.ByteLength() < neededRgba) {
    throw Napi::RangeError::New(env, "rgba 长度不足（需要 width*height*4 字节）");
  }
  if (mask.ByteLength() < pixelCount) {
    throw Napi::RangeError::New(env, "mask 长度不足（需要 width*height 字节）");
  }

  Params params;
  std::vector<uint8_t> sourceCopy;
  if (info.Length() > 4 && info[4].IsObject()) {
    const Napi::Object options = info[4].As<Napi::Object>();
    params.patch = IntOption(options, "patch", params.patch);
    params.iterations = IntOption(options, "iterations", params.iterations);
    params.maxLevels = IntOption(options, "maxLevels", params.maxLevels);
    params.feather = IntOption(options, "feather", params.feather);
    if (options.Has("sigma") && options.Get("sigma").IsNumber()) {
      params.sigma = static_cast<float>(options.Get("sigma").As<Napi::Number>().DoubleValue());
    }
    if (options.Has("colorAdapt") && options.Get("colorAdapt").IsBoolean()) {
      params.colorAdapt = options.Get("colorAdapt").As<Napi::Boolean>().Value();
    }
    // 加强方案：在普通方案上再加结构初始化 / 最粗两层大补丁 / 独立迭代表（见文件头说明）
    if (options.Has("enhanced") && options.Get("enhanced").IsBoolean()) {
      params.enhanced = options.Get("enhanced").As<Napi::Boolean>().Value();
    }
    if (options.Has("structureInit") && options.Get("structureInit").IsBoolean()) {
      params.structureInit = options.Get("structureInit").As<Napi::Boolean>().Value();
    }
    if (options.Has("coherence") && options.Get("coherence").IsNumber()) {
      params.coherence =
          static_cast<float>(options.Get("coherence").As<Napi::Number>().DoubleValue());
    }
    params.patchGrowth = IntOption(options, "patchGrowth", params.patchGrowth);
    params.structureLevels = IntOption(options, "structureLevels", params.structureLevels);
    params.multiPass = IntOption(options, "multiPass", params.multiPass);
    params.iterTop = IntOption(options, "iterTop", params.iterTop);
    params.iterMid = IntOption(options, "iterMid", params.iterMid);
    params.iterFine = IntOption(options, "iterFine", params.iterFine);
    // 用户涂抹的参考区域（蓝色）：提供后源补丁必须完全落在其中
    if (options.Has("source") && options.Get("source").IsTypedArray()) {
      const Napi::Uint8Array source = options.Get("source").As<Napi::Uint8Array>();
      if (source.ByteLength() < pixelCount) {
        throw Napi::RangeError::New(env, "source 参考遮罩长度不足（需要 width*height 字节）");
      }
      sourceCopy.assign(source.Data(), source.Data() + pixelCount);
    }
    const int seed = IntOption(options, "seed", static_cast<int>(params.seed));
    params.seed = static_cast<uint32_t>(seed);
  }

  params.patch = ClampInt(params.patch, 3, 15);
  if (params.patch % 2 == 0) {
    params.patch = params.patch > 3 ? params.patch - 1 : params.patch + 1;
  }
  params.iterations = ClampInt(params.iterations, 1, 20);
  params.maxLevels = ClampInt(params.maxLevels, 1, 8);
  params.feather = ClampInt(params.feather, 0, 8);
  params.sigma = std::max(1.0f, std::min(255.0f, params.sigma));
  params.coherence = std::max(0.0f, std::min(8.0f, params.coherence));
  params.patchGrowth = ClampInt(params.patchGrowth, 0, 3);
  params.iterTop = ClampInt(params.iterTop, 1, 40);
  params.iterMid = ClampInt(params.iterMid, 1, 40);
  params.iterFine = ClampInt(params.iterFine, 1, 40);
  params.structureLevels = ClampInt(params.structureLevels, 0, 6);
  params.multiPass = ClampInt(params.multiPass, 1, 4);

  std::vector<uint8_t> rgbaCopy(rgba.Data(), rgba.Data() + neededRgba);
  std::vector<uint8_t> maskCopy(mask.Data(), mask.Data() + pixelCount);

  Napi::Promise::Deferred deferred = Napi::Promise::Deferred::New(env);
  InpaintWorker *worker =
      new InpaintWorker(env, std::move(rgbaCopy), width, height, std::move(maskCopy),
                        std::move(sourceCopy), params, deferred);
  worker->Queue();
  return deferred.Promise();
}

Napi::Value Version(const Napi::CallbackInfo &info) {
  return Napi::String::New(info.Env(), "1.3.1-edge-continuity");
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("inpaint", Napi::Function::New(env, Inpaint, "inpaint"));
  exports.Set("version", Napi::Function::New(env, Version, "version"));
  return exports;
}

}  // namespace

NODE_API_MODULE(picsee_inpaint, Init)
