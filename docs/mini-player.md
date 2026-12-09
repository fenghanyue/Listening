# 迷你播放器（电脑网页版）

电脑上的 Chrome / Edge 在「正在播放」栏音量那一排点「迷你播放器」按钮，播放器会单独弹成一个浮在所有窗口最上面的
小窗。用的是浏览器的 [Document Picture-in-Picture](https://developer.chrome.com/docs/web-platform/document-picture-in-picture)
接口：Firefox、Safari、手机浏览器和 APK 里都没有这个接口，按钮也就不出（`canMiniPlayer`）。

## 小窗里有什么

- **默认打开为 420×148 上下两行歌词态**（含 Chrome 顶部约 30px 标题栏总高约 180px）：
  - 上半截始终保持 **420×100** 播放器：左边 68×68 封面；右边第一行歌名 + 歌手 — 专辑，第二行一排七个键（播放模式、上一首、播放 / 暂停、下一首、文字键「词 / LYR」、播放队列、回到网页；非激活键统一使用主墨色 `var(--ink)`，激活键亮瑞士红 `var(--red)`，「词」字号 17px / 英文 `LYR` 13px 与左右图标视觉均衡）；底部左右各缩进 20px 是一条与封面、歌词左沿对齐的可拖动进度条（常驻居中瑞士红方块，支持点击或按住左右拖动实时预览进度、浮出 `m:ss / m:ss` 时间标签并联动下方歌词，松手才提交音频跳转）；空格键播放 / 暂停。
  - 下半截 **420×48** 全宽两行连续向上滚动歌词（行高 20px、顶距 0px，让进度条位于封面控件与下方歌词的正中间、顶底留白对称；第一行当前句 15px 瑞士红加粗、第二行下一句 12px 浅灰，纯自动滚动，超长行末尾省略号截断）；加载中或无歌词时居中显示「歌词加载中…」或「暂无歌词」，窗口尺寸保持稳定。
  - 歌词区打开期间（刚打开、点「词」开启、或暂停切歌时）会自动在后台补拉当前曲目歌词。
- **点「词 / LYR」收起歌词 → 切回 420×100 普通态**：上半截与底部缩进进度条位置纹丝不动，居中红方块不裁边，仅收起下方 48px 歌词区；普通态下不主动后台补拉歌词。再点「词 / LYR」重新展开 420×148 歌词态。
- **点「播放队列」（`list_arrow`）→ 与歌词态互斥**：若正开着歌词区会先收起，窗口加高到 420×420，播放器保持在窗口顶部（420×100），队列在播放器下面，每行上移 / 下移 / 移出队列，点一行放那首；队列展开时点「词 / LYR」会直接收起队列并切回 420×148 歌词态。
- 跟着主页面的黑白主题和界面语言（中文「词」 / 英文「LYR」）。

## 浏览器的限制

下面这些都在有界面的 Chromium 141（Xvfb 虚拟屏 + openbox 窗口管理器 + xdotool 发真鼠标事件）里试过：

- **高度有下限，但很低**：要多高给多高，只是内容区最矮 52（要 40 也给 52，Chrome 画的标题栏另算），420×100 与 420×148 都碰不到。
- **只能按住标题栏拖**：小窗顶上那条显示网址、右边有 × 的深色标题栏是 Chrome 画的，按住它能拖。按住封面、空白处拖不动；
  `app-region: drag` 在这种小窗里不管用（点下去照样算点网页）；网页也挪不了它（`moveTo` / `moveBy` 被忽略，Chrome
  文档也写明网站不能设置小窗的位置）。
- **大小锁不住**：用户总能拖边框。内容是固定尺寸、贴在左上角，拖大了不变形；`resizeTo` 只能在用户刚点过小窗时调，
  而且调一次就把这次点击"用掉"，一次点击只能改一回大小。所以 `fitMiniPlayer` 放在点击处理的最后、只调一次，
  顺带把被拖大拖小的窗口改回固定尺寸。
- **位置 Chrome 按网站记**：关掉再开，出现在上回关掉时的位置、上回的大小；只记到关浏览器为止，重启后回到屏幕右下角；
  别的网站的小窗不影响它。所以不加 `preferInitialWindowPlacement`（加了每次都回右下角）。上回是开着队列关的，这回
  窗口是高的，打开时就把队列也展开，免得下面空一大块；其余情况默认打开为 420×148 两行歌词态。
- **窗口变高往哪边长由 Chrome 定**：下面放不下就把整个窗口往上推，放得下就往下长；播放器保持在窗口顶部，队列始终在
  播放器下方。收起时窗口从下往上缩，停在被推上去的地方，网页挪不回去。
- **两个返回键只留一个**：Chrome 自带的「返回标签页」用 `disallowReturnToOpener: true` 藏掉，用小窗里自己的「回到网页」。
  它调 `window.focus()` 要用这次点击的手势，所以在它前面不能改窗口大小。

## 代码在哪

全在 `examples/Listening Player.dc.html`：

- `toggleMiniPlayer`：开窗、把主页面 `<head>` 里的样式整份搬过去、搭节点、绑事件。小窗里的内容不归 dc-runtime 管。
- `syncMiniPlayer` / `syncMiniPlayerLyrics`：每次渲染完（`componentDidUpdate`）按状态改小窗里的节点，没变的不碰。歌名、歌词等外面接口来的字一律用
  `textContent` 填，不用 `innerHTML` 拼。
- `fitMiniPlayer`（改回固定尺寸）、`toggleMiniPlayerLyrics`（歌词态与普通态切换，与队列互斥）、`toggleMiniPlayerList` / `centerMiniPlayerRow`（播放队列）。
- 样式是 `.sw-mp-*`；尺寸常量 `MINI_PLAYER_W / MINI_PLAYER_H / MINI_PLAYER_LYRICS_H / MINI_PLAYER_LIST_H / MINI_PLAYER_LYRICS_ROW_H / MINI_PLAYER_LYRICS_TOP` 和 CSS 里的宽高行高是同一组数，改一处要改另一处。

## 测试

- 自动测试是 `tests/miniplayer.test.mjs`（不联网）。没界面的 Chromium 里小窗开出来跟主窗口一样大、`resizeTo` 不生效，
  用 `setViewportSize` 模拟窗口大小。
- **不能用 Playwright 的 `page.route` / `ctx.route` 拦请求**：一拦，搬到小窗里的样式表就加载不出来（图标变成一串英文）。
  要查有没有联网就只监听。
- 拖动、记位置、窗口往上推这些只能在有界面的浏览器里看。容器里可以 `apt-get install openbox xdotool`，在
  `xvfb-run` 里先起 openbox（没有窗口管理器标题栏拖不动），再用 Playwright 开有界面的 Chromium、用 xdotool 拖。
  启动参数别带 `--window-size` / `--window-position`，它们会连小窗一起改。
