"""离线烘焙碰撞数据 v3 —— 改成【线型】碰撞。

思路（按用户要求）：
  1. 用细网格（0.25 米）向下打射线，得到每个格子的"顶面高度"
  2. 高度 ≤ 街面 + step（0.4 米）的格子 = 空地（路牙子也在这里，可走）
     高度 >  街面 + step 的格子 = 实心（墙）
  3. 取"实心 / 空地"交界线，**合并共线**后抽成折线 —— 这就是碰撞线
  4. 再做一次道格拉斯-普克简化，把锯齿拉直

为什么不用"格子掩码"当碰撞：
  0.5 米的掩码天生带 0.5 米锯齿，墙看起来坑坑洼洼，人还会被"无形的角"卡住。
  折线是连续的，能贴着模型的实际轮廓走。

输出 v3：
  头 46 字节（同 v2）：'ZCOL' ver nx nz cell bakeMinX/MaxX/MinZ/MaxZ/MinY/MaxY floorY step
  地面网格：nx*nz*4 字节（int16 高度厘米 + uint8 可走 + uint8 保留）
  折线数 uint32
  折线点：n*2 个 float32（x,z，烘焙坐标系）
"""
import bpy, sys, time, os, struct, math
from collections import Counter
from mathutils.bvhtree import BVHTree
from mathutils import Vector

argv = sys.argv
glb = argv[-3]
out_bin = argv[-2]
out_txt = argv[-1]

lines = []
def log(s):
    lines.append(str(s))
    print(s, flush=True)

def finish(code=0):
    with open(out_txt, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines))
    sys.exit(code)

CELL_FINE = 0.25      # 扫描 / 轮廓提取精度
CELL_GRID = 0.5       # 地面高度表精度（给玩家/道具查地面用）
STEP = 0.4            # 能迈上去的最大台阶（路牙子可走）
DP_EPS = 0.12         # 折线简化容差（米）

t0 = time.time()
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=glb)
log('导入 glb：%.1fs' % (time.time() - t0))

meshes = [o for o in bpy.data.objects if o.type == 'MESH']
log('网格 %d 个，面数 %d' % (len(meshes), sum(len(o.data.polygons) for o in meshes)))

def world_span(o):
    pts = [o.matrix_world @ Vector(c) for c in o.bound_box]
    xs = [p.x for p in pts]; ys = [p.y for p in pts]; zs = [p.z for p in pts]
    return max(max(xs) - min(xs), max(ys) - min(ys), max(zs) - min(zs))

keep = [o for o in meshes if world_span(o) <= 400]
log('排除天空/背景 %d 个，保留 %d 个' % (len(meshes) - len(keep), len(keep)))

t1 = time.time()
bpy.ops.object.select_all(action='DESELECT')
for o in keep:
    o.select_set(True)
bpy.context.view_layer.objects.active = keep[0]
bpy.ops.object.join()
joined = bpy.context.view_layer.objects.active
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
bpy.context.view_layer.update()
log('合并 + 应用变换：%.1fs，%d 面' % (time.time() - t1, len(joined.data.polygons)))

t2 = time.time()
dg = bpy.context.evaluated_depsgraph_get()
bvh = BVHTree.FromObject(joined, dg)
log('BVHTree 构建：%.1fs' % (time.time() - t2))

nv = len(joined.data.vertices)
buf = [0.0] * (nv * 3)
joined.data.vertices.foreach_get('co', buf)
min_x, max_x = min(buf[0::3]), max(buf[0::3])
min_y, max_y = min(buf[1::3]), max(buf[1::3])
min_z, max_z = min(buf[2::3]), max(buf[2::3])
log('包围盒 X %.1f~%.1f  Y(高度) %.1f~%.1f  Z %.1f~%.1f' % (min_x, max_x, min_y, max_y, min_z, max_z))
log('→ 高度轴是 Y（跨度 %.1f 米），水平 X %.1f × Z %.1f 米' % (max_y - min_y, max_x - min_x, max_z - min_z))

DOWN = Vector((0.0, -1.0, 0.0))
tr = bvh.ray_cast(Vector(((min_x + max_x) / 2, max_y + 50.0, (min_z + max_z) / 2)), DOWN)
if tr[0] is None:
    log('❌ 自检失败：中心射线没命中')
    finish(2)
log('自检通过：中心射线命中 y=%.2f' % tr[0].y)

# ---- 细网格扫描 ----
fnx = int(math.ceil((max_x - min_x) / CELL_FINE))
fnz = int(math.ceil((max_z - min_z) / CELL_FINE))
log('细网格 %d × %d = %d 格（%.2f 米）' % (fnx, fnz, fnx * fnz, CELL_FINE))

origin_y = max_y + 50.0
t3 = time.time()
fine = [None] * (fnx * fnz)
hits = 0
for j in range(fnz):
    oz = min_z + (j + 0.5) * CELL_FINE
    base = j * fnx
    for i in range(fnx):
        ox = min_x + (i + 0.5) * CELL_FINE
        r = bvh.ray_cast(Vector((ox, origin_y, oz)), DOWN)
        if r[0] is not None:
            fine[base + i] = r[0].y
            hits += 1
log('射线 %d 条，命中 %.0f%%，耗时 %.1fs（%.3f ms/条）'
    % (fnx * fnz, hits / (fnx * fnz) * 100, time.time() - t3, (time.time() - t3) * 1000 / (fnx * fnz)))

hitted = [h for h in fine if h is not None]
c = Counter(round(h / 0.25) for h in hitted)
floor_y = c.most_common(1)[0][0] * 0.25
log('街面高度：%.2f 米（占命中数 %.1f%%）' % (floor_y, c.most_common(1)[0][1] / max(1, len(hitted)) * 100))

# ============================================================================
# 判据：找"墙在哪"，而不是"离墙多远站不下人"
#
# ⚠️ 走了两轮弯路，记下来免得以后再踩：
#
#   弯路 1：用"从高空向下打射线，命中点高于街面就算实心"。
#          → 有高架桥的地图会错：桥下街道被整片判成实心，线画到马路中间。
#
#   弯路 2：改成"在身体高度朝 8 个方向打 0.45 米（角色半径）"。
#          → **把半径用在了烘焙里**，结果实心区域变成"墙外一圈 0.45 米厚的壳"，
#            提取出来的线**离墙 0.45 米**；而且大楼内部（离墙 > 0.45 米）反被当成空地，
#            线只围着墙绕、**没围住建筑轮廓**。
#            表现就是"碰撞线和建筑还是没对上"。
#
#   正确做法：**半径只在运行时用（把玩家推离线），烘焙只负责回答"墙在哪"。**
#     ① 在多个高度（0.3 / 0.9 / 1.6 米）朝 8 个方向各打一条 **0.13 米**（半格）的短射线
#        → 够近，线才会贴着墙；半格是为了保证细墙不会从格子缝里漏过去
#        带 0.3 米这一档是为了让**矮花坛/矮栏杆**也挡得住（路牙子才十几厘米，挡不住）
#     ② 从地图边界做**洪泛填充**：填不到的地方（大楼内部）也算实心
#        → 这样每栋楼只出来**一圈干净的轮廓线**，而不是墙内外各一圈
# ============================================================================
PROBE_HEIGHTS = [0.3, 0.9, 1.6]   # 相对街面（米）
REACH = 0.13                      # 探测距离 = 半个格子，保证细墙不漏
FLOOR_PROBE = 1.6                 # 向下探测"脚下能站的面"的起始高度

t4 = time.time()
h_body = [None] * (fnx * fnz)
wallish = bytearray(fnx * fnz)
wall_count = 0
no_floor = 0

for j in range(fnz):
    oz = min_z + (j + 0.5) * CELL_FINE
    base = j * fnx
    for i in range(fnx):
        ox = min_x + (i + 0.5) * CELL_FINE
        k = base + i

        # ① 脚下能站的面（从 1.6 米高往下打，能穿到高架桥下）
        r = bvh.ray_cast(Vector((ox, floor_y + FLOOR_PROBE, oz)), DOWN)
        if r[0] is not None:
            h_body[k] = r[0].y
        else:
            no_floor += 1

        # ② 附近有没有墙
        hit_wall = False
        for hh in PROBE_HEIGHTS:
            for d in range(8):
                a = d * math.pi / 4
                dirv = Vector((math.cos(a), 0.0, math.sin(a)))
                if bvh.ray_cast(Vector((ox, floor_y + hh, oz)), dirv, REACH)[0] is not None:
                    hit_wall = True
                    break
            if hit_wall:
                break
        if hit_wall:
            wallish[k] = 1
            wall_count += 1

log('墙体扫描：%.1fs（%d 格 × %d 高度 × 8 方向，探测 %.2f 米）'
    % (time.time() - t4, fnx * fnz, len(PROBE_HEIGHTS), REACH))
log('近墙格 %d（%.1f%%），脚下无面 %d（%.1f%%）'
    % (wall_count, wall_count / len(fine) * 100, no_floor, no_floor / len(fine) * 100))

# ---- 洪泛填充：从地图边界能走到的算空地，走不到的（被墙围住的）也算实心 ----
t5 = time.time()
reachable = bytearray(fnx * fnz)
stack = []
for i in range(fnx):
    for j in (0, fnz - 1):
        k = j * fnx + i
        if wallish[k] == 0 and not reachable[k]:
            reachable[k] = 1
            stack.append(k)
for j in range(fnz):
    for i in (0, fnx - 1):
        k = j * fnx + i
        if wallish[k] == 0 and not reachable[k]:
            reachable[k] = 1
            stack.append(k)

while stack:
    cur = stack.pop()
    ci, cj = cur % fnx, cur // fnx
    for di, dj in ((1, 0), (-1, 0), (0, 1), (0, -1)):
        ii, jj = ci + di, cj + dj
        if 0 <= ii < fnx and 0 <= jj < fnz:
            nk = jj * fnx + ii
            if not reachable[nk] and wallish[nk] == 0:
                reachable[nk] = 1
                stack.append(nk)

solid = bytearray(fnx * fnz)
solid_count = 0
no_floor_solid = 0
for k in range(fnx * fnz):
    if reachable[k]:
        continue
    # "脚下没有面"的格子（模型外的空洞 / 没朝向的面）不算实心，也不生成碰撞线。
    # 否则地图边缘那些空白区域会被围一圈红线出来 —— 明明什么都没有。
    if h_body[k] is None:
        no_floor_solid += 1
        continue
    solid[k] = 1
    solid_count += 1
log('洪泛填充：%.1fs → 实心格 %d（占 %.1f%%），其中"无地面"排除掉 %d 格'
    % (time.time() - t5, solid_count, solid_count / len(fine) * 100, no_floor_solid))

# ---- 去掉"小碎块"：默认【关闭】----
# 试过全局按面积删小物件，但那样会把地图上**所有**小东西（柱子、路锥、小牌子）的碰撞都干掉，
# 太粗暴了。改成在 **config.collisionEdits** 里按坐标做**局部**修改（见 collision.js）。
MIN_BLOB = 0       # 0 = 关闭。需要时再调大

t6 = time.time()
visited = bytearray(fnx * fnz)
removed_blobs = 0
removed_cells = 0
for start in range(fnx * fnz):
    if solid[start] == 0 or visited[start]:
        continue
    stack = [start]
    visited[start] = 1
    cells = []
    while stack:
        cur = stack.pop()
        cells.append(cur)
        ci, cj = cur % fnx, cur // fnx
        for di, dj in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ii, jj = ci + di, cj + dj
            if 0 <= ii < fnx and 0 <= jj < fnz:
                nk = jj * fnx + ii
                if not visited[nk] and solid[nk] == 1:
                    visited[nk] = 1
                    stack.append(nk)
    if len(cells) < MIN_BLOB:
        for c in cells:
            solid[c] = 0
        removed_blobs += 1
        removed_cells += len(cells)

log('去掉小碎块（< %d 格）：去掉 %d 块、共 %d 格（占 %.1f%%），耗时 %.1fs'
    % (MIN_BLOB, removed_blobs, removed_cells, removed_cells / len(fine) * 100, time.time() - t6))
solid_count -= removed_cells
log('最终实心格 %d（占 %.1f%%）' % (solid_count, solid_count / len(fine) * 100))

# ---- 提取边界线段（相邻两格一实一空 → 中间那条边）----
# 先水平边（沿 X 方向），再垂直边（沿 Z 方向），各自把共线的连成一段
segs_h = []   # (z, x_start, x_end)
segs_v = []   # (x, z_start, z_end)

for j in range(fnz):
    i = 0
    while i < fnx:
        # 格子 (i, j) 与 (i, j-1) 之间：上下不同 → 有水平边
        a = solid[j * fnx + i]
        b = solid[(j - 1) * fnx + i] if j > 0 else 1     # 地图外当实心
        if a != b:
            z = min_z + j * CELL_FINE
            run_start = i
            while i + 1 < fnx:
                a2 = solid[j * fnx + i + 1]
                b2 = solid[(j - 1) * fnx + i + 1] if j > 0 else 1
                if a2 != b2:
                    i += 1
                else:
                    break
            segs_h.append((z, min_x + run_start * CELL_FINE, min_x + (i + 1) * CELL_FINE))
        i += 1

for i in range(fnx):
    j = 0
    while j < fnz:
        a = solid[j * fnx + i]
        b = solid[j * fnx + i - 1] if i > 0 else 1
        if a != b:
            x = min_x + i * CELL_FINE
            run_start = j
            while j + 1 < fnz:
                a2 = solid[(j + 1) * fnx + i]
                b2 = solid[(j + 1) * fnx + i - 1] if i > 0 else 1
                if a2 != b2:
                    j += 1
                else:
                    break
            segs_v.append((x, min_z + run_start * CELL_FINE, min_z + (j + 1) * CELL_FINE))
        j += 1

log('边界线段：水平 %d 条 + 垂直 %d 条 = %d 条' % (len(segs_h), len(segs_v), len(segs_h) + len(segs_v)))

# ---- 自检：每条线段两侧的实心状态必须不同 ----
# 如果这条断言大面积失败，说明提取逻辑错了（红线跑到纯空地里）
def solid_at(x, z, fallback):
    i = int((x - min_x) / CELL_FINE)
    j = int((z - min_z) / CELL_FINE)
    if 0 <= i < fnx and 0 <= j < fnz:
        return solid[j * fnx + i]
    return fallback

bad_h = 0
for z, x0, x1 in segs_h:
    mid = (x0 + x1) / 2
    up = solid_at(mid, z - CELL_FINE * 0.5, 1)
    dn = solid_at(mid, z + CELL_FINE * 0.5, 1)
    if up == dn:
        bad_h += 1
bad_v = 0
for x, z0, z1 in segs_v:
    mid = (z0 + z1) / 2
    lf = solid_at(x - CELL_FINE * 0.5, mid, 1)
    rt = solid_at(x + CELL_FINE * 0.5, mid, 1)
    if lf == rt:
        bad_v += 1
log('自检：水平线两侧同状态 %d / %d，垂直线 %d / %d  ← 应该都是 0'
    % (bad_h, len(segs_h), bad_v, len(segs_v)))

# ---- 地面高度表（0.5 米，从细网格下采样）----
gnx = int(math.ceil((max_x - min_x) / CELL_GRID))
gnz = int(math.ceil((max_z - min_z) / CELL_GRID))
log('地面高度表 %d × %d = %d 格（%.2f 米）' % (gnx, gnz, gnx * gnz, CELL_GRID))

ground_h = [None] * (gnx * gnz)
ground_w = bytearray(gnx * gnz)
walk_count = 0
for j in range(gnz):
    for i in range(gnx):
        cx = min_x + (i + 0.5) * CELL_GRID
        cz = min_z + (j + 0.5) * CELL_GRID
        fi = int((cx - min_x) / CELL_FINE)
        fj = int((cz - min_z) / CELL_FINE)
        if 0 <= fi < fnx and 0 <= fj < fnz:
            k = fj * fnx + fi
            h = h_body[k]
            if h is not None and solid[k] == 0:
                ground_h[j * gnx + i] = h
                ground_w[j * gnx + i] = 1
                walk_count += 1
log('地面可走格 %d / %d = %.1f%%' % (walk_count, gnx * gnz, walk_count / (gnx * gnz) * 100))

# ---- 写文件 ----
with open(out_bin, 'wb') as f:
    f.write(b'ZCOL')
    f.write(struct.pack('<H', 3))
    f.write(struct.pack('<H', gnx))
    f.write(struct.pack('<H', gnz))
    f.write(struct.pack('<f', CELL_GRID))
    f.write(struct.pack('<f', min_x))
    f.write(struct.pack('<f', max_x))
    f.write(struct.pack('<f', min_z))
    f.write(struct.pack('<f', max_z))
    f.write(struct.pack('<f', min_y))
    f.write(struct.pack('<f', max_y))
    f.write(struct.pack('<f', floor_y))
    f.write(struct.pack('<f', STEP))
    for k in range(gnx * gnz):
        h = ground_h[k]
        f.write(struct.pack('<h', 0 if h is None else int(round((h - floor_y) * 100))))
        f.write(struct.pack('<B', ground_w[k]))
        f.write(struct.pack('<B', 0))
    # 线段：每条折线存成 (x1,z1,x2,z2)
    total = len(segs_h) + len(segs_v)
    f.write(struct.pack('<I', total))
    for z, x0, x1 in segs_h:
        f.write(struct.pack('<ffff', x0, z, x1, z))
    for x, z0, z1 in segs_v:
        f.write(struct.pack('<ffff', x, z0, x, z1))

log('烘焙包围盒：X %.2f~%.2f  Y %.2f~%.2f  Z %.2f~%.2f' % (min_x, max_x, min_y, max_y, min_z, max_z))
log('写出 %s：%.0f KB（地面表 %.0f KB + 线段 %d 条 %.0f KB）'
    % (out_bin, os.path.getsize(out_bin) / 1024,
       gnx * gnz * 4 / 1024, total, total * 16 / 1024))

# ============================================================================
# 输出一张调试图（PNG）：绿=空地 蓝=实心 灰=无地面 红=碰撞线
# 【为什么要这个】之前每改一次算法都要开浏览器加载 154MB 地图看效果，一轮 6 分钟。
#   直接在这里把掩码和线段渲染成图，纯 Python 秒级就能迭代。
# ============================================================================
def write_png(path, w, h, rgb):
    """不依赖 Pillow：手写一个最小 PNG 编码器（每行前加 filter 字节 0）"""
    import zlib
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        raw += rgb[y * w * 3:(y + 1) * w * 3]
    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
    png = b'\x89PNG\r\n\x1a\n'
    png += chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(bytes(raw), 6))
    png += chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)

# 用细网格分辨率画（每格 1 像素）
W, H = fnx, fnz
img = bytearray(W * H * 3)
for j in range(H):
    for i in range(W):
        k = j * W + i
        o = k * 3
        if fine[k] is None:
            img[o] = 70; img[o+1] = 70; img[o+2] = 70       # 灰：无地面
        elif solid[k]:
            img[o] = 40; img[o+1] = 70; img[o+2] = 160      # 蓝：实心
        else:
            img[o] = 40; img[o+1] = 140; img[o+2] = 60      # 绿：空地

def plot(x, z, col):
    i = int((x - min_x) / CELL_FINE)
    j = int((z - min_z) / CELL_FINE)
    if 0 <= i < W and 0 <= j < H:
        o = (j * W + i) * 3
        img[o], img[o+1], img[o+2] = col

for z, x0, x1 in segs_h:
    n = max(1, int((x1 - x0) / CELL_FINE))
    for s in range(n + 1):
        plot(x0 + (x1 - x0) * s / n, z, (255, 0, 0))
        plot(x0 + (x1 - x0) * s / n, z + CELL_FINE, (255, 0, 0))
for x, z0, z1 in segs_v:
    n = max(1, int((z1 - z0) / CELL_FINE))
    for s in range(n + 1):
        plot(x, z0 + (z1 - z0) * s / n, (255, 0, 0))
        plot(x + CELL_FINE, z0 + (z1 - z0) * s / n, (255, 0, 0))

dbg = out_bin + '.mask.png'
write_png(dbg, W, H, img)
log('调试图：%s（%d×%d，绿=空地 蓝=实心 灰=无地面 红=碰撞线）' % (dbg, W, H))

# ---- 局部放大图：方便核对用户报的具体坐标 ----
# 用法：CROP_X / CROP_Z 是**游戏世界坐标**（和 P 键显示的一致），
#       CROP_HALF 是半径（米），CROP_SCALE 是放大倍数
CROP = locals().get('CROP_POINTS', [(48.3, 1.6)])   # 世界坐标 (x, z)
CROP_HALF = 7.0
CROP_SCALE = 5
# 游戏世界坐标 → 烘焙坐标： model = world - mapOffset； 这里烘焙脚本不知道 mapOffset，
# 但用户报的是世界坐标，而 map3d 的平移是 (13.34, -7.63)（可在游戏日志里看到）。
# 直接用一组默认偏移做近似即可 —— 只是为了看图，不影响烘焙结果。
OFF_X, OFF_Z = 13.34, -7.63

for (wx, wz) in CROP:
    mx = wx - OFF_X
    mz = wz - OFF_Z
    i0 = int((mx - min_x) / CELL_FINE) - int(CROP_HALF / CELL_FINE)
    j0 = int((mz - min_z) / CELL_FINE) - int(CROP_HALF / CELL_FINE)
    n = int(CROP_HALF * 2 / CELL_FINE)
    cw, ch = n * CROP_SCALE, n * CROP_SCALE
    cimg = bytearray(cw * ch * 3)
    for jj in range(ch):
        sj = j0 + jj // CROP_SCALE
        for ii in range(cw):
            si = i0 + ii // CROP_SCALE
            o = (jj * cw + ii) * 3
            if 0 <= si < W and 0 <= sj < H:
                so = (sj * W + si) * 3
                cimg[o] = img[so]; cimg[o+1] = img[so+1]; cimg[o+2] = img[so+2]
            else:
                cimg[o] = 20; cimg[o+1] = 20; cimg[o+2] = 20
    cpath = out_bin + '.crop_%d_%d.png' % (int(wx), int(wz))
    write_png(cpath, cw, ch, cimg)
    log('局部放大图：%s（世界 (%g, %g) ±%g 米，放大 %d×）' % (cpath, wx, wz, CROP_HALF, CROP_SCALE))

log('总耗时 %.1fs' % (time.time() - t0))
finish(0)
