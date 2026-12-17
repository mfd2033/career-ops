# ADR-0104: 前程无忧（51job）纳入浏览器采集内核

## 状态

Accepted (2026-12-15)。采集侧决策已定。A 组（工单 01–04）已实现并实测；登录信号与详情页字段已于 2026-12-15 在登录态浏览器复测收敛（见「复测记录」），原先靠猜的两张表换成实测值。

## 背景

浏览器采集目前三家：BOSS直聘、猎聘、智联招聘。`lib/zh-jobs.mjs` 是域名、职位详情 URL、验证墙判定的唯一权威口径，`zh-collect.mjs`（Playwright 驱动系统 Edge）与 `bsk-extract.mjs`（bsk 通道，走用户已登录浏览器）共用这套判定。

前程无忧当前只有零星支持：`portals.yml` 的 WebSearch 查询串带 `site:51job.com`，`parse-inbound.mjs` 能把 `51job.com` 链接识别成「前程无忧」。浏览器采集主路径完全没接：域名闸门、登录信号、平台白名单、列表提取四处都不认它。

第四站不是前三站的翻版，照搬任何一条既有路径都会失败：

1. 列表卡片没有职位锚点（在前三家，`a[href]` + `isZhJobDetailUrl` 就是全部提取逻辑）。
2. 列表数据在 XHR 接口里，接口带签名参数。
3. 详情页对未登录自动化直接返回滑块验证页。

## 实测事实（2026-12-15）

环境：headless Chromium + 独立 profile（未登录），关键词「运维工程师」，共 6 轮取证。

| 观测项 | 实测值 |
|--------|--------|
| 搜索页 | `https://we.51job.com/pc/search?jobArea=<城市码>&keyword=<词>`，SPA，导航后 URL 不再变化 |
| 列表接口 | `https://we.51job.com/api/job/search-pc?...&pageNum=1&pageSize=20`，GET，请求头带 `sign`，查询串带 `decode__1048` |
| 接口响应 | `resultbody.job.items[]`，20 条/页；字段含 `jobId`、`jobName`、`provideSalaryString`、`jobAreaString`、`jobHref`、`jobDescribe`（职位描述全文）、`fullCompanyName`、`jobTags`、`issueDateString` |
| 裸调接口 | 页面内 `fetch` 去掉 `sign`/`decode__1048`：HTTP 200、`message:"成功"`、`items: []`，静默空结果 |
| 分页 | Element UI `.el-pager li.number`，实测 1–6 … 12 页，点击换页不改 URL |
| 未登录可读 | `https://oauth.51job.com/ajax/get_token.php` 返回 `{"status":"-1","message":"未登录"}`，同一会话列表照常渲染 20 条 |
| 城市降级 | URL 传 `jobArea=000000`，接口实际用 `jobArea=170200`（郑州，取自 `cupid.51job.com/open/noauth/index/default-city`） |
| 卡片 DOM | `.joblist-item` 20 个/页；结构化字段挂在 `[sensorsdata]` JSON 属性（`jobId`/`jobTitle`/`jobSalary`/`jobArea`/`companyId`/`jobTime`） |
| 卡片链接 | 卡片内唯一 `<a>` 是公司主页 `.comp → jobs.51job.com/all/co….html`，**没有职位详情锚点** |
| 详情页 | `https://jobs.51job.com/<城市拼音>/<id>.html` 返回「滑动验证页面」（正文 117 字，`h1` = 访问验证） |
| 旧版列表 | `https://search.51job.com/list/…` 返回空白页（正文 0 字） |
| 误采来源 | 右侧推荐位 `[class*="rightbox"] .job-item` 与 SEO 区 `seo-tab-panel a.list-item`（「北京招聘」等）都带 `jobs.51job.com` 链接 |

代码侧缺口，逐个跑函数确认：

| 判定 | 51job 输入 | 实测结果 |
|------|-----------|----------|
| `isZhJobHost` | `we.51job.com` / `jobs.51job.com` / `www.51job.com` | 全部 `false` |
| `isZhJobDetailUrl` | 真实详情 URL（含去参数版） | 6 条正则全部不匹配 |
| `isZhJobDetailUrl` | 公司页 `jobs.51job.com/all/co….html` | `false`（应保持排除） |
| `judgeLogin('51job', …)` | 双正信号 | `uncertain`（无该平台键） |
| `PLATFORM_LABEL['51job']` | — | `undefined` → 采集日志会打 `[undefined]` |
| `zh-collect --platform 51job` | — | `{"code":"bad_args"}`，退出码 1 |
| `zh-collect` + 51job URL + `--platform zhipin` | — | `{"code":"not_zh_job"}`，退出码 1 |
| `isKickedUrl` | 任意 51job 页面存活 | 判「被踢」→ 每次采集白跑 3 轮重导航 |
| `isBskBoardUrl` | `jobs.51job.com` / `we.51job.com` | 全部 `false` |

## 决策

1. **域名与详情正则进 `lib/zh-jobs.mjs`**
   - `ZH_JOB_HOSTS` 追加 `'51job.com'`。`isZhJobHost` 已按「全主机名或一级子域」匹配，一条覆盖 `www.`/`we.`/`jobs.`。
   - `ZH_JOB_DETAIL_URL_RE` 追加 `/jobs\.51job\.com\/[A-Za-z0-9_-]+\/\d+\.html/i`。只认「目录 + 纯数字 id」，天然排除 `co….html` 公司页和 SEO 目录页。
   - 现有 6 条正则不动，``[?&]jobid=` 那条同样不动。

2. **登录信号进 `lib/login-check.mjs`，并明确它当前只是半成品**
   - `PLATFORM_LABEL['51job'] = '前程无忧'`，`LOGIN_URLS['51job'] = 'https://we.51job.com/pc/search'`（实测始终带登录入口的页面）。
   - `LOGIN_BUTTON_TEXTS` 追加 `'登录/注册'`。51job 未登录页的入口文案就是这个字符串，现有精确匹配 `登录` 抓不到，强负信号等于失效。该常量为三站共用，但精确匹配不会误伤。
   - `PLATFORM_COOKIE_HINTS['51job']` 先放弱信号（`uid`/`JSESSIONID`/`guid`/`acw_tc`）并在注释里写清：这四个未登录就存在，不能当登录证据；建这个键只为让 `judgeLogin` 走进 multi-signal 分支。真信号等登录后复测。
   - `USER_AREA_SELECTORS['51job']` 先给候选集合（`[class*="user-info"]`/`[class*="userName"]`/`[class*="avatar"]`/`[class*="uname"]`），登录后实测收敛。

3. **平台闸门与踢出判定进 `zh-collect.mjs`**
   - `--platform` 白名单与 `USAGE` 文案加 `51job`。
   - `isKickedUrl` 从「三个精确主机名」改成「已知采集域后缀集合」（`host === '51job.com' || host.endsWith('.51job.com')` 同口径扩展）。不改这一条，51job 每次采集都按被踢处理，白跑 3 轮。
   - `TRACKING_PARAMS` 不动。51job 链接的 `?s=`/`?t=`/`?req=` 在 51job 映射阶段整段剥掉查询串解决，不往全局去重表里塞 `s`、`t` 这种通用参数名，避免误伤其他站的链接。

4. **新增第三种采集策略「接口分页」**
   - `platform === '51job'` 走 `apiPagedCollect`：导航搜索页 → `page.on('response')` 累计 `/api/job/search-pc` 响应 → 解析 `resultbody.job.items` → 点 `.el-pager li.number` 翻下一页，直到目标页数、无新增或 `--max`。
   - 禁止直接 `fetch` 接口。实测无签名时返回 200 + 「成功」+ 空数组，这种静默降级会被下游当成「该关键词没职位」。
   - DOM 只用来判首批卡片是否渲染，不作为数据源（卡片没有 href）。

5. **采集产出契约扩两个字段**
   - 每项：`{ title: jobName, url: origin+pathname(jobHref), city: jobAreaString, salary: provideSalaryString, jdText: jobDescribe }`。
   - `jdText` 带上职位描述全文。理由：详情页在未登录自动化下不可达，列表接口是唯一稳定的 JD 来源；沿用 ADR-0005 的 `jdText` 内联思路，不让评估链路去撞滑块。
   - `url` 归一为 `https://jobs.51job.com/<城市拼音>/<id>.html`，作去重键与「已评估」匹配键。
   - 下游怎么消费（薪资/城市/标题三道闸、探索页结果表）不在本篇，归 C 组。

6. **bsk 通道同步域名闸门，详情字段暂不落代码**
   - `web/src/lib/bsk-daemon.mjs` 的 `BSK_BOARD_HOSTS` 与 `lib/zh-jobs.mjs` 同步加 `51job.com`（两处有 parity 测试锁着，不同步会测试失败）。
   - `bsk-extract.mjs` 的 `READ_DOM_JS` 增加 51job 卡片分支：解析 `.joblist-item [sensorsdata]`，合成 anchor（`label=jobTitle`、`city=jobArea`、`salary=jobSalary`、`href` 拼 `https://jobs.51job.com/all/<jobId>.html`）。sensorsdata 不含 `jobHref`，这是兜底拼法。
   - 详情页的标题/薪资/正文选择器**暂不写**：详情页在未登录自动化下是滑块验证页，没有取证条件。硬写只能靠猜。

## 决策修订（2026-12-15，登录态复测后）

D2 与 D6 里「靠猜」的部分已被实测替换，结论如下（证据见「复测记录」）：

- **cookie 名不是登录证据，改用服务端探针。** `uid`/`JSESSIONID`/`guid`/`acw_tc` 在登录前后都存在，没有一个能单独区分。新增 `PLATFORM_SESSION_PROBES['51job']`，打站点自己的 `https://oauth.51job.com/ajax/get_token.php`：未登录 `{"status":"-1"}`，登录后 `{"status":"1"}`。`collectLoginSignals` 用它的结果覆盖 cookie 名单（探针失败时保留 cookie 结果、不猜）。探针只取 `status` 字段，不读取或记录任何 cookie 值、不落 token。
  - 为什么不继续找 cookie 名：要拿到 HttpOnly 会话 cookie 名必须读会话凭证本身，收益只是省一次同站请求，代价是隐私面扩大；站点接口本来就回答了这个问题。
- **用户区选择器收敛为 `div.user-info` / `a[href*="/pc/my"]` / `span.name-span`。** 未登录 headless 页面上三者命中数为 0，登录态页头 `div.user-info` 内是用户名 `span.name-span`。原候选里的 `[class*="avatar"]` 永远不命中——头像只是 `img src` 里的字面量，不是 class。
- **详情页在登录态下不再要滑块，字段可采。** 登录态打开 `jobs.51job.com/<拼音>/<id>.html` 直接得到标题 / 薪资 / 完整 JD；未登录自动化仍是「滑动验证页面」。因此详情字段分支只在**登录态通道**（bsk / Chrome 扩展）有意义，Playwright 未登录通道仍只吃列表接口的 `jdText`。实测选择器：标题 `.tHeader .jTitle h1`、薪资 `.tHeader .jTitle strong`、城市 `.tHeader .msg .type_2`、正文 `.job-detail .bmsg.job_msg`。
- **`/all/<id>.html` 与 `/<城市拼音>/<id>.html` 是同一职位。** 同一 id（172996306）两条路径的标题、公司、薪资完全一致，D6 的 bsk 兜底拼法成立。

## 被拒方案

- **直接调 `search-pc` 接口拿数据**（拒绝）：无签名静默返回空数组，且 `message` 还写「成功」。这条路径会把「被拦」伪装成「无职位」，属于最难排查的失败形态。
- **只采第 1 页 20 条**（拒绝）：`zh-collect` 默认 `--max 200`，只取首屏等于把采集量砍到十分之一；分页控件实测稳定。
- **沿用 `wheelCollect` 滚动**（拒绝）：实测是分页不是无限滚动。滚动只让卡片渲染出来，不追加数据。
- **沿用 `a[href]` + `isZhJobDetailUrl` 的锚点路径**（拒绝）：51job 卡片没有职位锚点，锚点方案必然采到 0 条，还会把公司页当成职位。
- **老版 `search.51job.com/list/` 静态列表**（拒绝）：实测空白页，已失效。
- **强制登录才能采**（拒绝，用户 2026-12-15 拍板）：未登录本来就出列表，加硬门槛会白挡掉可用路径。与猎聘的口径不同是事实差异，不是不一致。
- **把 `s`/`t`/`req` 塞进全局 `TRACKING_PARAMS`**（拒绝）：`s`、`t` 太通用，会改到其他三站的链接去重口径。51job 在映射时剥掉整段查询串更小、更准。
- **先写详情页字段选择器**（拒绝）：无取证条件，写出来就是猜。

## 后果

- 51job 成为第四个浏览器采集源。`zh-collect` 多一条按 platform 隔离的分支，前三站行为零变化。
- 采集首次能直接拿到 JD 全文，评估链路不必经过详情页。代价是产出契约多两个可选字段，下游需要显式忽略不认识的字段。
- 已知限制：
  - 未登录搜索会被降级到默认城市（实测 `000000` → 郑州 `170200`），要全国范围必须显式传城市码。城市码表不在本篇。
  - 翻页上限实测 12 页（约 240 条），`--max` 仍作兜底。
  - 登录信号不是 cookie 名：四个候选 cookie 登录前后都存在，真信号走 `get_token.php` 探针（见「决策修订」）。
  - 未登录自动化下详情页仍被 WAF 拦；`jobs.51job.com/all/<id>.html` 这个兜底拼法已在真人登录浏览器里验到解析到对应职位（见「复测记录」）。
- 回滚：去掉 `51job` 的白名单项与 `apiPagedCollect` 分支即可，无数据迁移、无接口变更。

## 复测记录（2026-12-15，实现阶段）

- **`/all/<id>.html` 兜底拼法可用**：在登录态 Edge（bsk 通道）打开 `https://jobs.51job.com/all/173973628.html`，页面标题「驻场运维工程师」、正文完整 JD，与搜索列表里的同一职位一致。D6 的 bsk 兜底拼法保留。
- **搜索页的 51job 详情锚点全在推荐模块里**：bsk 通道读 `we.51job.com` 搜索页时，`a[href]` 命中 6 条 `jobs.51job.com/<目录>/<id>.html?s=pchome_jobgroup_joblist&t=0_0&req=…`，label 是「标题 薪资 公司 城市」糊成一串，且与卡片合成条目重复（同 id 两种路径）。因此 READ_DOM_JS 在 51job 页面上把 51job 域名的详情锚点整批丢弃，只信 `.joblist-item [sensorsdata]` 合成条目 —— 过滤后同一页面拿到 20 条干净条目，无重复、无推荐位。
- **`zh-collect` 实测**：`--platform 51job --max 40 --no-login-wait` 一次跑通，回 40 条（两页），每条带标题/去参数详情地址/城市/薪资原文/`jdText` 全文；单次尝试即完成，未触发踢出重试。

## 复测记录（2026-12-15，登录态）

环境：bsk 连本机 Edge（站内已登录，页头显示用户名「马先生」）＋ 未登录 headless Chromium（独立 profile）做对照。

| 观测项 | 登录态实测 | 未登录实测 |
|--------|-----------|-----------|
| `oauth.51job.com/ajax/get_token.php` | `{"status":"1","message":"成功"}` | `{"status":"-1","message":"未登录"}` |
| 用户区选择器 `div.user-info` / `a[href*="/pc/my"]` / `span.name-span` | 页头 `div.user-info` 内命中用户名 | 三者命中数均为 0 |
| 详情页 `jobs.51job.com/<拼音>/<id>.html` | 完整 JD，无滑块 | 「滑动验证页面」 |
| `/all/<id>.html` 与 `/<拼音>/<id>.html` | 同 id 172996306 两条 URL 的标题/公司/薪资一致 | — |

登录态详情页字段（DOM 实测）：`.tHeader .jTitle h1`（标题）、`.tHeader .jTitle strong`（薪资原文）、`.tHeader .msg .type_2`（城市）、`.job-detail .bmsg.job_msg`（JD 正文）。页头用户区结构：`div.user-info > a[href*="/pc/my/myjob"] > div.img-wrap > img` + `span.name-span`。

「登录/注册」按钮文案在未登录 headless 页面上没有渲染出可见元素（hydrate 后仍为 0），该常量保留但**不能**当作 51job 的强负信号依赖；51job 的判定实际由探针 + 用户区两点支撑。

## 复测记录（2026-12-15，扩展适配器）

环境：bsk 连本机已登录 Edge，在真实页面上复核 `extension/site-51job.js` 的选择器与解析口径。只验 DOM 事实与纯函数输入，不含扩展进程。

| 适配点 | 实测 |
|--------|------|
| `.joblist-item` + `[sensorsdata]` | 郑州「运维」搜索页 20 张卡全部解析出条目（`jobId` 纯数字、标题非空），无一张落空 |
| 埋点容器位置 | `card.matches('[sensorsdata]')` 为 false，埋点挂在卡片内部元素上，`sensorsRaw` 走的是 `querySelector` 分支 |
| 推荐位 / SEO 区混入 | 本次 0 条；`cardIsList` 的 `rightbox` / `.seo-tab-panel` 排除没有误伤正常卡 |
| `.joblist-item-left` | 命中，`cardActionMounts` 的挂载点成立 |
| `.cname` | 命中，取到公司名（快评前缀可用） |
| 分页控件 | `.el-pagination` 1 个、未禁用 `.btn-next` 1 个、`.el-pager li.number` 7 个，`click51JobPage` 的数字优先路径与末页回退都有控件 |
| `isDetailPath('/all/<id>.html')` | true；打开该地址页面标题即该职位，兜底拼法有效 |
| 详情页四个选择器 | `.tHeader .jTitle h1` 标题 16 字、`.tHeader .jTitle strong` = 「1-2万」、`.job-detail .bmsg.job_msg` 611 字（不触发 `.job-detail` 回退）、`.com_msg .com_name` 命中公司名；登录态无滑块 |

样本三条：`运营管理员-郑州(J11312)` / 1-2万 / 郑州；`项目运维主管/工程师` / 1-1.2万 / 郑州·中牟县；`系统运维专员` / 5千-1万 / 郑州。

点验（重载扩展后真实点击）：20 张卡各 1 个操作行、40 个按钮全部 enabled，操作行 20/20 挂在 `.joblist-item-left` 内，无孤儿行。点「快评」暴露出详情抓取缺陷，修复见下条。

### 详情抓取改为后台标签页（2026-12-15，点验修复）

- **现象**：快评报「详情页没返回职位描述（可能需要登录或滑块验证）」。
- **实测**：同一详情地址在页面内同源 fetch，带 cookie 回 `200` + 195,409 字节完整 JD；把 `credentials` 设成 `omit` 后回 `405` + 2,569 字节空壳。扩展 SW 从 `chrome-extension://` 发起的跨站请求不携带站点会话 cookie，`fetch-detail-html` 在 51job 上恒拿到空壳，`parseDetailHtml` 正文不足 80 字。
- **决策**：51job 详情页改走后台标签页。`background.js` 新增 `fetchDetailHtmlViaTab`：`active:false` 的标签页做同源导航，`waitTabComplete` 后 `chrome.scripting.executeScript` 取 `outerHTML`，用完立即关闭；其余三站保持 SW fetch 不变，瘦身与体积校验抽成 `shapeDetailHtml` 两通道共用。
- **复验**：错误信息变为 `quick-eval LLM HTTP 403`，详情抓取已通过，卡在模型端点鉴权（与本 ADR 的站点接入无关）。

## 待复测（需要登录态）

全部完成，结论并入「决策修订」：

1. ~~登录 51job 后，哪个 cookie 名才算会话信号、用户区命中哪个选择器~~ → 无可用 cookie 名，改服务端探针；用户区 `div.user-info` 等三项落地。
2. ~~登录后打开详情页是否仍要滑块~~ → 不要，字段选择器已实测。
3. ~~`jobs.51job.com/all/<id>.html` 与 `jobs.51job.com/<拼音>/<id>.html` 是否指向同一职位~~ → 同一职位。

## 扩展适配：投递记录页（2026-12-17）

- **页面**：`https://i.51job.com/userset/my_apply.php`（页头「投递记录」入口），旧版列表骨架，不是 `we.51job.com` 的 SPA 搜索页。
- **DOM 事实**：列表容器 `.exrt > .apox > .e`；每张卡 `.e` 内含 `.li.l1`（左列，定高 60px、float:left）与 `.li.l2`（右列，申请日期/简历，float:left）。无 `[sensorsdata]` 埋点。职位锚点是 `a.zhn.gt` → `jobs.51job.com/all/<id>.html?s=…&t=0`；薪资 `.xz`、公司 `.gs`、城市 `.dq`。页内 15 张卡全部符合。
- **决策**：`cardSelector` 扩成 `.joblist-item, .exrt .e`，由 `cardIsList` 分流；投递记录卡从 `a.zhn.gt` 抽纯数字 jobId 后仍走 `detailUrlOf` 拼规范地址（与 tracker/报告键一致）；`cardMeta`/`cardCompany` 读 `.xz`/`.gs`/`.dq`；操作行挂在 `.e` 末尾（两个浮动列之后），注入样式把 `.e` 高度放开并清浮动，避免行压住下一张卡。
- **回归**：`web/tests/lib/job51-site.test.mjs` 增投递记录卡片桩用例（识别、URL/字段、仅公司页链接不认、挂载点）。

## 范围外与后续增量

原先划在范围外的 B/C/D 三组，已在实现阶段一并完成：

- B 组 Chrome 扩展（`c602033`）：`extension/site-51job.js`、manifest 的 `host_permissions` 与 `content_scripts`、background 的 `DRIVE_SOURCES`，含 `fetch-detail-html` 跨子域代抓。
- C 组 Web 纯函数（`d941d89`）：`BROWSER_SOURCES` 源集合、城市码映射、薪资解析、`source-label` 文案。
- D 组 UI 与文案（`b6bf023`）：今日页站点入口、探索页平台选择、配置页每站采集上限。

仍不在本 ADR 范围：

- 城市码表与「全国」语义（要独立数据表 + `check-table-freshness.mjs` 口径）。
- 自动投递、登录态中途续扫。
