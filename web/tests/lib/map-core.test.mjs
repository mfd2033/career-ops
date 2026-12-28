import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeLocationText,
  splitLocations,
  cityFromLocation,
  extractLocationFromText,
  extractCompanyFromJd,
  haversineKm,
  wgs84ToGcj02,
  originGridKey,
  routeCacheKey,
  prefilterNearby,
  formatDrivingMinutes,
  formatKm,
  expandVariants,
  buildListRows,
  filterVariants,
  countByLayer,
  isJobUnlocated,
  isJobMissingForMap,
  poiKey,
  poiKeysToReset,
  poiLookupKeys,
  poiLookupStatus,
  nextPoiLookupKey,
  hasDetailedAddress,
  addressPoiKey,
  normalizeCityName,
  cityMatches,
  companyNameCore,
  poiMatchesCompany,
  pickCompanyPoi,
  poiMatchesAddress,
  pickAddressPoi,
  poiEntryMatchesKey,
  postedDaysAgo,
  clusterPoints,
  clusterGrid,
  normalizeMapLayer,
  mapLayerForStatus,
  normalizeReportId,
  findJobByReportId,
} from "../../src/lib/map/map-core.mjs";

test("normalizeLocationText 规整城市与区县分隔符", () => {
  assert.equal(normalizeLocationText("郑州-郑东新区"), "郑州 · 郑东新区");
  assert.equal(normalizeLocationText("郑州 二七区"), "郑州 · 二七区");
  assert.equal(normalizeLocationText('"郑州-高新区"'), "郑州 · 高新区");
  assert.equal(normalizeLocationText("郑州-郑东新区（可能出差）"), "郑州 · 郑东新区");
  assert.equal(normalizeLocationText(""), "");
  assert.equal(normalizeLocationText("  "), "");
});

test("splitLocations 拆分多城市并去重、过滤远程/不限", () => {
  assert.deepEqual(splitLocations("郑州市/成都市/重庆市/佛山市"), ["郑州市", "成都市", "重庆市", "佛山市"]);
  assert.deepEqual(splitLocations("郑州、郑州 / 北京"), ["郑州", "北京"]);
  assert.deepEqual(splitLocations("Remote"), []);
  assert.deepEqual(splitLocations("远程"), []);
  assert.deepEqual(splitLocations("不限"), []);
  assert.deepEqual(splitLocations(""), []);
});

test("cityFromLocation 推断城市名", () => {
  assert.equal(cityFromLocation("郑东新区 · 龙子湖"), "郑州");
  assert.equal(cityFromLocation("郑州管城回族区月太软件园6楼"), "郑州");
  assert.equal(cityFromLocation("经开区第二十二大街与航海东路交叉口"), "郑州");
  assert.equal(cityFromLocation("北京 · 海淀区"), "北京");
  assert.equal(cityFromLocation("西安 · 高新区"), "西安");
  assert.equal(cityFromLocation("上海 · 浦东新区"), "上海");
  // 地址里的校名/公司名含其他城市时，按最靠前的城市名判定，不能被后面的「北京」带偏。
  assert.equal(cityFromLocation("郑州金水区北京理工大学郑州智能科技研究院"), "郑州");
  assert.equal(cityFromLocation("金水区北京理工大学郑州智能科技研究院"), "郑州");
  assert.equal(cityFromLocation("北京海淀区郑州大厦"), "北京");
  assert.equal(cityFromLocation(""), "");
});

test("城市名规整与城市一致性校验", () => {
  assert.equal(normalizeCityName("郑州市"), "郑州");
  assert.equal(normalizeCityName(" 南宁市 "), "南宁");
  assert.equal(cityMatches("郑州", "郑州市"), true);
  assert.equal(cityMatches("郑州", "南宁市"), false);
  assert.equal(cityMatches("郑州", ""), false);
  assert.equal(cityMatches("", "南宁市"), true);
});

test("公司名相似度：挡住高德模糊搜索的无关结果", () => {
  assert.equal(companyNameCore("南宁市烽昂科技有限公司"), "烽昂");
  assert.equal(companyNameCore("金蝶软件（中国）有限公司郑州分公司"), "金蝶");
  assert.equal(poiMatchesCompany("南宁市烽昂科技有限公司", "南宁市磊志电子科技有限公司"), false);
  assert.equal(poiMatchesCompany("软语科技", "苏园·家宴(众意路店)"), false);
  assert.equal(poiMatchesCompany("画方科技", "华方科技(公交站)"), false);
  assert.equal(poiMatchesCompany("阿里云", "鸿雁开关/佛山照明"), false);
  assert.equal(poiMatchesCompany("超聚变", "超聚变数字技术有限公司"), true);
  assert.equal(poiMatchesCompany("金蝶软件（中国）有限公司郑州分公司", "金蝶软件郑州分公司"), true);
  assert.equal(poiMatchesCompany("华为技术有限公司南京研究所", "华为南京研究所"), true);
  assert.equal(poiMatchesCompany("中移集成", "中移系统集成有限公司"), true);
  // 只共享通用经营词或品牌片段不能算同一家（德佑洗护店、河南一建投资发展、知名度服饰店）
  assert.equal(poiMatchesCompany("Deeyeo德佑", "德佑洗护旗舰店"), false);
  assert.equal(poiMatchesCompany("河南双汇投资发展股份有限公司", "河南一建投资发展有限公司"), false);
  assert.equal(poiMatchesCompany("某知名计算机软件上市公司", "知名度服饰店"), false);
  assert.equal(poiMatchesCompany("上海同与企业管理", "润泽广通企业管理"), false);
});

test("poiMatchesAddress 校验详细地址与 POI 是否同一处", () => {
  const poi = (name, address, city = "郑州市") => ({ name, address, city });
  assert.equal(poiMatchesAddress("郑州二七区锦绣商务大厦13楼", poi("锦绣商务大厦", "金沙江路188号")), true);
  assert.equal(poiMatchesAddress("郑州金水区招商银行大厦19层1906", poi("招商银行大厦", "经三路68号")), true);
  assert.equal(poiMatchesAddress("郑州中原区郑州天健湖大数据产业园二期10号楼", poi("郑州天健湖大数据产业园二期", "枫香街与雪兰路交叉口西南角")), true);
  // 高德首条无关结果：同名店铺/银行/别家公司/错楼栋/错座/错门牌
  assert.equal(poiMatchesAddress("郑州管城回族区云广大厦河南农商", poi("河南农商银行(郑州管城支行)", "西大街126-1号")), false);
  assert.equal(poiMatchesAddress("郑州金水区华为技术有限公司郑州办事处1", poi("郑州高华信息技术有限公司", "大学科技园西区1号南配楼")), false);
  assert.equal(poiMatchesAddress("郑州二七区盛世经纬B座5楼艾瑞奇", poi("郑州艾瑞奇商贸有限公司", "陇海路兴华北街向北200米IU酒店5楼")), false);
  assert.equal(poiMatchesAddress("郑州中原区河南省国家大学科技园东区12号楼3层", poi("河南省国家大学科技园东区18号楼B座", "河南省国家大学科技园东区18号楼")), false);
  assert.equal(poiMatchesAddress("郑州金水区绿地原盛国际1号楼A座15楼6768室", poi("绿地·原盛国际6号楼A座", "金水路49号东南方向92米")), false);
  assert.equal(poiMatchesAddress("郑州金水区绿地原盛国际1号楼A座15楼6768室", poi("绿地·原盛国际1号楼B座", "绿地原盛国际1号楼")), false);
  assert.equal(poiMatchesAddress("郑州中原西路114号宸隆商务3楼燕文物流", poi("路锦汽车产业园", "中原西路143号")), false);
  // 地点以研究院/大学等机构名为地标时，应与候选 POI 的机构名匹配，不能被通用词剥离误杀
  assert.equal(
    poiMatchesAddress("郑州金水区北京理工大学郑州智能科技研究院", poi("北京理工大学郑州研究院", "龙泽西路与龙津路交叉口东南160米")),
    true,
  );
  // 机构通用后缀的残余词（如「大学」）不能单独作为地标匹配无关 POI
  assert.equal(poiMatchesAddress("郑州大学科技园", poi("郑州软件园", "科学大道")), false);
  // 路名里的「园」（花园路）不能被当成楼宇后缀切断，否则只取出「花」而误判不匹配
  assert.equal(
    poiMatchesAddress("郑州世玺中心郑州市花园路世玺中心2102", poi("世玺中心", "东风路科新路交叉口西南角")),
    true,
  );
  // 候选里挑第一条对得上的
  const picked = pickAddressPoi("郑州金水区绿地原盛国际1号楼B座16楼整层", [
    { name: "绿地·原盛国际6号楼A座", address: "金水路49号东南方向92米", city: "郑州市" },
    { name: "绿地·原盛国际1号楼B座", address: "绿地原盛国际1号楼", city: "郑州市" },
  ]);
  assert.equal(picked.name, "绿地·原盛国际1号楼B座");
  assert.equal(pickAddressPoi("郑州金水区绿地原盛国际1号楼A座15楼6768室", [{ name: "绿地·原盛国际6号楼A座", address: "金水路49号", city: "郑州市" }]), null);
});

test("pickCompanyPoi 只取公司名匹配的候选", () => {
  const candidates = [
    { poiId: "N1", name: "南宁市磊志电子科技有限公司", city: "南宁市" },
    { poiId: "Z1", name: "郑州昂灿网络科技有限公司", city: "郑州市" },
  ];
  assert.equal(pickCompanyPoi("南宁市烽昂科技有限公司", candidates), null);
  assert.equal(pickCompanyPoi("郑州昂灿网络科技", candidates).poiId, "Z1");
  assert.equal(pickCompanyPoi("郑州昂灿网络科技", []), null);
});

test("poiEntryMatchesKey 校验缓存键对应城市与公司", () => {
  const poi = (poiName, city, lng = 113.7, lat = 34.77) => ({ poiName, city, lng, lat });
  assert.equal(poiEntryMatchesKey("超聚变|郑州", poi("超聚变数字技术有限公司", "郑州市")), true);
  assert.equal(poiEntryMatchesKey("南宁市烽昂科技有限公司|郑州", poi("南宁市磊志电子科技有限公司", "南宁市", 108.33, 22.86)), false);
  assert.equal(poiEntryMatchesKey("软语科技|郑州", poi("苏园·家宴(众意路店)", "郑州市")), false);
  assert.equal(poiEntryMatchesKey("addr|郑州管城回族区月太软件园6楼", poi("月太软件园", "郑州市")), true);
  assert.equal(poiEntryMatchesKey("addr|郑州管城回族区月太软件园6楼", poi("月太软件园", "南宁市")), false);
  assert.equal(poiEntryMatchesKey("南宁市烽昂科技有限公司|郑州", { poiName: "x", city: "郑州市", lng: "bad", lat: 34 }), false);
});

test("extractLocationFromText 识别显式标签", () => {
  assert.equal(extractLocationFromText("location: 郑州-郑东新区\nscore: 4.0"), "郑州 · 郑东新区");
  assert.equal(extractLocationFromText("**地点：** 郑州 金水区"), "郑州 · 金水区");
  assert.equal(extractLocationFromText("工作地点：北京市海淀区中关村（总部）"), "北京市海淀区中关村");
  assert.equal(extractLocationFromText("这里没有地点信息"), "");
  assert.equal(extractLocationFromText("工作地点：面议"), "");
});

test("extractLocationFromText 识别标签下一行 / 行尾标签的原帖地点（BOSS/猎聘/智联）", () => {
  // BOSS 详情页：标签独占一行，地点在下一行
  assert.equal(
    extractLocationFromText("中诚视界数智科技\n工作地址\n郑州中原区升龙金中环B座36层3601房间\n点击查看地图"),
    "郑州中原区升龙金中环B座36层3601房间",
  );
  // 猎聘详情页：职位地址：后换行
  assert.equal(
    extractLocationFromText("人数规模：\n50-99人\n职位地址：\n郑州-金水区豫茶大厦-北门\n注册时间："),
    "郑州 · 金水区豫茶大厦 · 北门",
  );
  // 智联详情页：工作地点在行尾，地点在下一行
  assert.equal(
    extractLocationFromText("周末双休+年终奖 工作地点\n郑州中原区升龙金中环B座36层3601房间\n工作地点 公司信息"),
    "郑州中原区升龙金中环B座36层3601房间",
  );
  // 智联完整地址超过 40 字也要保留，不能因长度上限被丢弃
  assert.equal(
    extractLocationFromText(
      "职位描述 工作地点 \n 新郑市河南东微电子材料有限公司郑州航空港区新港大道与人民路交叉口智能终端手机产业园B区12号楼3楼\n 工作地点 公司信息 东微电子ORIENTAL MATERIALS M",
    ),
    "新郑市河南东微电子材料有限公司郑州航空港区新港大道与人民路交叉口智能终端手机产业园B区12号楼3楼",
  );
  // BOSS 详情页同时有置顶「工作地点: 郑州」和正文「工作地址」时，优先保留详细地址
  assert.equal(
    extractLocationFromText(
      "工作地点: 郑州\n\n工商信息\n\n工作地址\n\n郑州管城回族区牧原集团\n\n点击查看地图",
    ),
    "郑州管城回族区牧原集团",
  );
  // 智联扁平文本：同一行里「工作地点：…」后又跟着岗位字段和行尾「工作地点」标签，
  // 行尾标签指向下一行的结构化完整地址，优先于前面被污染的城市场景
  assert.equal(
    extractLocationFromText(
      "工作地点：郑州（二七区京广南路 8 号京莎广场 A 座） 汇报对象：常务总经理｜上班时间做六休一 工作地点\n郑州二七区京莎广场-A座大厦\n工作地点 公司信息 河南沃克尔人力资源服务有限公司",
    ),
    "郑州二七区京莎广场-A座大厦",
  );
  // 详细地址里城市名再次出现（后跟「市」），不能被猎聘式多段折叠截成「郑州 · 金水区」
  assert.equal(
    extractLocationFromText(
      "工作地点: 郑州\n\n工商信息\n\n工作地址\n\n郑州金水区平安保险大厦郑州市经三路68号\n\n点击查看地图",
    ),
    "郑州金水区平安保险大厦郑州市经三路68号",
  );
  // 超过 40 字但没有门牌/楼宇信息的候选文本仍当噪声丢弃
  assert.equal(
    extractLocationFromText("工作地点\n郑州市某公司长期招聘各类技术岗位欢迎有识之士加入我们共同发展共创未来"),
    "",
  );
  // 猎聘职位地址把多段「城市+区县+公司名」拼成一行，只保留开头的城市与区县
  assert.equal(
    extractLocationFromText(
      "企业行业：\n机械/设备\n职位地址：\n郑州-高新区郑州新世纪数码打印科技有限公司(文竹街店)郑州中原区郑州新世纪数码科技股份有限公司\n注册时间：\n2007年09月",
    ),
    "郑州 · 高新区",
  );
  // 标签后还有无关文字（非行尾、无冒号）不能误当标签
  assert.equal(extractLocationFromText("工作地点 公司信息 某某公司\n未融资 · 20-99人"), "");
  // 前程无忧详情页抓取文本被压成单行：工作地址 后跟空格与完整地址
  assert.equal(
    extractLocationFromText(
      "职位描述【工作内容】项目管理团队管理成本管控工作地址 河南省郑州市新郑市新华路街道光明街西段77号 地图完整地址：河南省郑州市新郑市新华路街道光明街西段77号 公司信息郑州市感柒商贸有限公司",
    ),
    "河南省郑州市新郑市新华路街道光明街西段77号",
  );
  // 工作地址只有楼宇名时，用同行的「地图完整地址」补全城市与区
  assert.equal(
    extractLocationFromText(
      "工作地址 总部企业基地2期106号楼6层 点击查看地图shadow总部企业基地2期106号楼6层 地图完整地址：河南省郑州高新区总部企业基地2期106号楼6层 总部企业基地2期106号楼6层公司信息",
    ),
    "河南省郑州高新区总部企业基地2期106号楼6层",
  );
  // 地图地址本身是 null 时不产出假地点
  assert.equal(extractLocationFromText("工作地址 null 完整地址：null null公司信息"), "");
  // 正文里泛泛的「目前地点：…」不能压过结构化「工作地址」
  assert.equal(
    extractLocationFromText(
      "工作地点: 郑州\n\n1. 目前地点：郑州市金水区商都路街道云广大厦27.5月左右，开始搬到新址\n\n工作地址\n\n郑州管城回族区云广大厦河南农商\n\n点击查看地图",
    ),
    "郑州管城回族区云广大厦河南农商",
  );
  // 报告正文用中文引号引用工作地址时也要识别；画像引用行不能冒充岗位地点
  assert.equal(
    extractLocationFromText(
      "**地理位置矛盾检查：** 跳过矛盾标记。工作地址「郑州二七区锦绣商务大厦 13 楼」与候选人现居郑州一致，不构成矛盾。\n- \"郑州本地（config/profile.yml location：郑州）\"",
    ),
    "郑州二七区锦绣商务大厦 13 楼",
  );
});

test("extractLocationFromText 过滤报告正文里的薪资句与备注句", () => {
  // base： 是薪资标签，不是地点
  assert.equal(extractLocationFromText("base：** 保守估计固定月 base 可能落在区间中低段 1.5–2.0万"), "");
  assert.equal(extractLocationFromText("- **可能的合同固定 base：** 保守估计 12–16K/月"), "");
  // 带不确定备注的地点行整段丢弃
  assert.equal(
    extractLocationFromText("地点：公司主页办公地址为上海浦东/北京，JD 未写工作城市，需确认实际工作地与是否远程。"),
    "",
  );
  assert.equal(extractLocationFromText("工作地点：北京坐班 vs 郑州本地优先 / 可接受远程 / 需本人先确认赴京意愿"), "");
  // 行尾杂符号清理与多段备注回收
  assert.equal(extractLocationFromText("- location: 郑州）\nother"), "郑州");
  assert.equal(extractLocationFromText('地点：郑州中原区匠多多大厦2号楼14楼」'), "郑州中原区匠多多大厦2号楼14楼");
  assert.equal(extractLocationFromText("地点：郑州 · 航空港区 / 通勤半径远于市区 / JD 未说明坐班 / 出差要求"), "郑州 · 航空港区");
  assert.equal(extractLocationFromText("地点：郑州 / 中国`） / JD 未提任何户籍 / 落户 / 许可或迁居要求"), "郑州");
  // 行内链接里的 location 字段
  assert.equal(
    extractLocationFromText("  - \"现居郑州，岗位工作地点在郑州中原区，无异地摩擦（config/profile.yml location: 郑州）\""),
    "",
  );
  assert.equal(extractLocationFromText("地点：郑州 / 二者一致 / 无矛盾标记"), "郑州");
  assert.equal(extractLocationFromText("location: 中国/郑州），JD 无户籍、居住证或工作许可类表述 → **➖ 不需要**。"), "");
  assert.equal(extractLocationFromText('工作地点：郑州"，二者一致，无矛盾标记。'), "郑州");
  assert.equal(
    extractLocationFromText("地点：** 招聘主体显示曙光信息产业股份有限公司，同系列岗位发布方显示曙光信息产业(北京)；郑州办公地（检索显示郑东新区）与签约主体、社保主体需向 HR 确认"),
    "",
  );
  assert.equal(extractLocationFromText("工作地点：河南郑州市」；未提远程 / 坐班 / 加班。检索快照显示同岗平台标签为郑州-建中街"), "河南郑州市");
  // 同城逗号分隔只保留一段
  assert.equal(extractLocationFromText("工作地点：郑州市，二七区，华润大厦"), "郑州市");
  // 地点后紧跟岗位字段（汇报对象 / 上班时间）时截断，不能把字段文本混进地点
  assert.equal(
    extractLocationFromText("工作地点：郑州（二七区京广南路 8 号京莎广场 A 座） 汇报对象：常务总经理｜上班时间做六休一"),
    "郑州",
  );
  assert.equal(extractLocationFromText("工作地点：郑州 汇报对象：CEO 做六休一"), "郑州");
});

test("extractCompanyFromJd 从标签、行或标题提取公司名", () => {
  assert.equal(extractCompanyFromJd("公司名称：超聚变数字技术有限公司\n职位描述", "产品经理"), "超聚变数字技术有限公司");
  assert.equal(extractCompanyFromJd("职位描述\n郑州市禹竞网络服务有限公司\n1. 负责产品", "技术负责人"), "郑州市禹竞网络服务有限公司");
  assert.equal(extractCompanyFromJd("公司规模：500人\n岗位职责：负责产品", "产品经理", "UU跑腿"), "UU跑腿");
  assert.equal(extractCompanyFromJd("公司规模：500人\n岗位职责：负责产品", "产品经理"), "");
  assert.equal(extractCompanyFromJd("", "某公司招聘-BOSS直聘"), "某公司");
  // BOSS 详情页：公司基本信息下一行是简称；工商信息里的公司名称没有冒号
  assert.equal(extractCompanyFromJd("公司基本信息\n郑州泉行智数科技\n未融资\n100-499人", "项目组长"), "郑州泉行智数科技");
  assert.equal(extractCompanyFromJd("工商信息\n公司名称泉行智数（郑州）科技有限公司", "项目组长"), "泉行智数郑州科技有限公司");
});

test("haversineKm 与 origin/route 缓存键", () => {
  const zz = { lng: 113.6254, lat: 34.7466 };
  const near = { lng: 113.75, lat: 34.76 };
  const d = haversineKm(zz, near);
  assert.ok(d > 10 && d < 15, `distance ${d}`);
  assert.equal(haversineKm(zz, null), null);
  assert.equal(haversineKm({ lng: "x", lat: 1 }, zz), null);
  assert.equal(originGridKey({ lng: 113.62541, lat: 34.74663 }), "113.625,34.747");
  assert.equal(routeCacheKey({ lng: 113.62541, lat: 34.74663 }, near), "113.625,34.747>113.75000,34.76000");
  assert.equal(routeCacheKey(null, near), "");
});

test("wgs84ToGcj02 把浏览器定位坐标转成高德 GCJ-02 坐标", () => {
  const beijing = wgs84ToGcj02(116.397477, 39.908692);
  assert.ok(beijing);
  assert.ok(Math.abs(beijing.lng - 116.403721) < 1e-5, `lng ${beijing.lng}`);
  assert.ok(Math.abs(beijing.lat - 39.910095) < 1e-5, `lat ${beijing.lat}`);
  // 中国境外高德不偏移，坐标原样返回。
  assert.deepEqual(wgs84ToGcj02(2.3522, 48.8566), { lng: 2.3522, lat: 48.8566 });
  assert.equal(wgs84ToGcj02("x", 39.9), null);
  assert.equal(wgs84ToGcj02(116.4, 95), null);
  assert.equal(wgs84ToGcj02(null, 39.9), null);
  assert.equal(wgs84ToGcj02("", 39.9), null);
});

test("prefilterNearby 按 30km / 50 条预筛并排序", () => {
  const origin = { lng: 113.6254, lat: 34.7466 };
  const points = [
    { id: "far", destination: { lng: 114.5, lat: 34.75 } },
    { id: "mid", destination: { lng: 113.85, lat: 34.75 } },
    { id: "near", destination: { lng: 113.65, lat: 34.75 } },
    { id: "bad", destination: null },
  ];
  const got = prefilterNearby(points, origin);
  assert.deepEqual(got.map((x) => x.id), ["near", "mid"]);
  assert.equal(got[0].straightKm < got[1].straightKm, true);
  const limited = prefilterNearby(points, origin, { limit: 1 });
  assert.deepEqual(limited.map((x) => x.id), ["near"]);
  assert.deepEqual(prefilterNearby(points, null), []);
});

test("formatDrivingMinutes / formatKm", () => {
  assert.equal(formatDrivingMinutes(9), "9 分钟");
  assert.equal(formatDrivingMinutes(60), "1 小时");
  assert.equal(formatDrivingMinutes(75), "1 小时 15 分");
  assert.equal(formatDrivingMinutes(null), "");
  assert.equal(formatKm(8.64), "8.6 km");
  assert.equal(formatKm(520), "520 km");
  assert.equal(formatKm(null), "");
});

test("expandVariants 多城市拆点，手动纠错覆盖为单点", () => {
  const jobs = [
    { id: "new:1", layer: "new", company: "美团", locations: ["郑州", "成都"], location: "郑州 / 成都" },
    { id: "new:2", layer: "new", company: "超聚变", locations: ["郑东新区 · 龙子湖"], manual: { location: "金水区 · 花园路", lng: 113.7, lat: 34.8 } },
    { id: "new:4", layer: "new", company: "汉威", locations: ["郑州", "郑州 · 郑东新区"], location: "郑州 / 郑州 · 郑东新区" },
    { id: "applied:3", layer: "applied", company: "汉威", locations: [], location: "" },
  ];
  const variants = expandVariants(jobs);
  const meituan = variants.filter((v) => v.jobId === "new:1");
  assert.equal(meituan.length, 2);
  assert.deepEqual(meituan.map((v) => v.location), ["郑州", "成都"]);
  const manual = variants.filter((v) => v.jobId === "new:2");
  assert.equal(manual.length, 1);
  assert.equal(manual[0].manual, true);
  assert.deepEqual(manual[0].destination, { lng: 113.7, lat: 34.8 });
  // 同城多写法只保留一个点
  const sameCity = variants.filter((v) => v.jobId === "new:4");
  assert.equal(sameCity.length, 1);
  assert.equal(sameCity[0].location, "郑州");
  assert.equal(variants.some((v) => v.jobId === "applied:3"), false);
});

test("isJobUnlocated 判定缺地点或缺公司名，手动位置视为已定位", () => {
  assert.equal(isJobUnlocated({ layer: "applied", company: "A", location: "" }), true);
  assert.equal(isJobUnlocated({ layer: "applied", company: "A", location: "郑州" }), false);
  assert.equal(isJobUnlocated({ layer: "applied", company: "", location: "郑州" }), true);
  assert.equal(isJobUnlocated({ layer: "applied", company: "?", location: "郑州" }), true);
  assert.equal(isJobUnlocated({ layer: "new", company: "", location: "郑州" }), true);
  assert.equal(isJobUnlocated({ layer: "new", company: "A", location: "" }), true);
  assert.equal(isJobUnlocated({ layer: "new", company: "A", locations: ["郑州"] }), false);
  assert.equal(isJobUnlocated({ layer: "new", company: "", location: "郑州", manual: { location: "郑州", lng: 113.6, lat: 34.7 } }), false);
  assert.equal(isJobUnlocated({ layer: "new", company: "", location: "", manual: { location: "郑州", lng: 113.6, lat: 34.7 } }), false);
  assert.equal(isJobUnlocated({ layer: "new", company: "", location: "", manual: { location: "郑州", lng: Number.NaN, lat: 34.7 } }), true);
});

test("filterVariants / buildListRows / countByLayer", () => {
  const variants = [
    { id: "n1#郑州", jobId: "n1", layer: "new", company: "超聚变", role: "产品经理", location: "郑州", postedDays: 2, destination: { lng: 113.8, lat: 34.8 }, straightKm: 20, drivingMinutes: 30, drivingKm: 15 },
    { id: "n1#成都", jobId: "n1", layer: "new", company: "超聚变", role: "产品经理", location: "成都", postedDays: 2, destination: { lng: 104, lat: 30.6 }, straightKm: 900, drivingMinutes: null, drivingKm: null },
    { id: "n2#郑州", jobId: "n2", layer: "new", company: "汉威", role: "物联网产品经理", location: "郑州", postedDays: 10, destination: { lng: 113.5, lat: 34.8 }, straightKm: 12, drivingMinutes: 18, drivingKm: 9 },
    { id: "e1#郑州", jobId: "e1", layer: "evaluated", company: "宇通客车", role: "智能座舱产品经理", location: "郑州", postedDays: 0, status: "Evaluated", destination: { lng: 113.68, lat: 34.72 }, straightKm: 7, drivingMinutes: 22, drivingKm: 10 },
    { id: "a1#郑州", jobId: "a1", layer: "applied", company: "宇通", role: "产品经理", location: "郑州", postedDays: 0, destination: { lng: 113.7, lat: 34.7 }, straightKm: 8, drivingMinutes: 25, drivingKm: 11 },
  ];
  const f = { layers: { new: true, evaluated: true, applied: true }, windowDays: 7, duration: 0, query: "" };
  assert.deepEqual(countByLayer([{ layer: "new", postedDays: 2, company: "超聚变" }, { layer: "new", postedDays: 10, company: "汉威" }, { layer: "evaluated", postedDays: 0, company: "宇通客车" }, { layer: "applied", postedDays: 0 }], f), { new: 1, evaluated: 1, applied: 1 });
  const visible = filterVariants(variants, f);
  assert.equal(visible.length, 4);

  const rows = buildListRows(visible);
  assert.deepEqual(rows.map((r) => r.jobId), ["e1", "a1", "n1"]);
  assert.equal(rows.find((r) => r.jobId === "n1").representative.id, "n1#郑州");

  const dur = filterVariants(variants, { ...f, windowDays: 30, duration: 20 });
  assert.deepEqual(dur.map((v) => v.id), ["n2#郑州"]);
  assert.deepEqual(countByLayer([{ layer: "new", postedDays: 2, company: "超聚变" }, { layer: "new", postedDays: 10, company: "汉威" }], f), { new: 1, evaluated: 0, applied: 0 });
  assert.deepEqual(buildListRows(filterVariants(variants, { ...f, layers: { new: false, evaluated: false, applied: true } })).map((r) => r.jobId), ["a1"]);
  // 已评估图层单独开关，且不受新岗位时间窗影响
  assert.deepEqual(filterVariants(variants, { ...f, windowDays: 1, layers: { new: false, evaluated: true, applied: false } }).map((v) => v.jobId), ["e1"]);
  assert.deepEqual(countByLayer([{ layer: "evaluated", postedDays: 99 }], { layers: { new: false, evaluated: true, applied: false }, windowDays: 7, query: "" }), { new: 0, evaluated: 1, applied: 0 });
});

test("normalizeMapLayer / mapLayerForStatus：图层与状态口径", () => {
  assert.equal(normalizeMapLayer("new"), "new");
  assert.equal(normalizeMapLayer("evaluated"), "evaluated");
  assert.equal(normalizeMapLayer("applied"), "applied");
  assert.equal(normalizeMapLayer("unknown"), "applied");
  assert.equal(normalizeMapLayer(undefined), "applied");
  assert.equal(mapLayerForStatus("Evaluated"), "evaluated");
  assert.equal(mapLayerForStatus("evaluated"), "evaluated");
  assert.equal(mapLayerForStatus("Applied"), "applied");
  assert.equal(mapLayerForStatus("Interview"), "applied");
  assert.equal(mapLayerForStatus("Rejected"), "");
  assert.equal(mapLayerForStatus(""), "");
  // 报告深链匹配：前导零按数字比较，reportNum 与 tracker n 都能命中
  const jobs = [
    { id: "applied:5", n: "5", reportNum: "128", layer: "evaluated" },
    { id: "applied:6", n: "6", reportNum: "", layer: "applied" },
  ];
  assert.equal(normalizeReportId("0128"), "128");
  assert.equal(findJobByReportId(jobs, "128").id, "applied:5");
  assert.equal(findJobByReportId(jobs, "5").id, "applied:5");
  assert.equal(findJobByReportId(jobs, "006").id, "applied:6");
  assert.equal(findJobByReportId(jobs, "999"), null);
  assert.equal(findJobByReportId(jobs, ""), null);
});

test("poiKey 与 postedDaysAgo", () => {
  assert.equal(poiKey("超聚变", "郑东新区 · 龙子湖"), poiKey("超聚变", "郑州"));
  assert.equal(poiKey("艾瑞迈迪", "郑州金水区北京理工大学郑州智能科技研究院"), "艾瑞迈迪|郑州");
  assert.equal(postedDaysAgo("2026-12-18", Date.parse("2026-12-21T10:00:00Z")), 3);
  assert.equal(postedDaysAgo("", Date.now()), 0);
});

test("isJobMissingForMap：POI 未匹配或全部未命中也算缺少地点，找到 POI 后不再算缺", () => {
  const job = { id: "applied:1", layer: "applied", company: "河南晨帆智能科技有限公司", location: "郑州" };
  const variants = expandVariants([job]);
  const key = poiKey(job.company, "郑州");
  assert.equal(isJobUnlocated(job), false);
  // 地图页不再现场匹配：缓存里没有结果（pending）即归入缺少地点
  assert.equal(isJobMissingForMap(job, variants, {}), true);
  assert.equal(isJobMissingForMap(job, variants, { [key]: null }), true);
  assert.equal(isJobMissingForMap(job, variants, { [key]: { lng: 1, lat: 2 } }), false);
  // 手动确认位置的岗位永不算缺少地点
  const manualJob = { ...job, manual: { lng: 113.6, lat: 34.7, location: "郑州" } };
  assert.equal(isJobMissingForMap(manualJob, expandVariants([manualJob]), { [key]: null }), false);
  // 详细地址岗位只有地址或公司键命中才算已定位；两边都未命中（或仍待匹配）都算缺
  const detailedJob = { id: "applied:1933", layer: "applied", company: "前锦网络信息技术（上海）有限公司", location: "经开区第二十二大街与航海东路交叉口" };
  const detailedVariants = expandVariants([detailedJob]);
  const companyKey = poiKey(detailedJob.company, detailedJob.location);
  const addrKey = addressPoiKey(detailedJob.location);
  assert.equal(isJobMissingForMap(detailedJob, detailedVariants, { [companyKey]: null }), true);
  assert.equal(isJobMissingForMap(detailedJob, detailedVariants, { [companyKey]: null, [addrKey]: null }), true);
  assert.equal(isJobMissingForMap(detailedJob, detailedVariants, { [companyKey]: null, [addrKey]: { lng: 113.83, lat: 34.72 } }), false);
  assert.equal(isJobMissingForMap(detailedJob, detailedVariants, { [companyKey]: { lng: 113.83, lat: 34.72 } }), true);
});

test("poiKeysToReset：地点变更时清掉旧负缓存", () => {
  const before = [
    { id: "a", company: "河南晨帆智能科技有限公司", location: "郑州" },
    { id: "b", company: "必谦科技", location: "郑州" },
    { id: "c", company: "联奕科技股份有限公司", location: "郑州 · 中原区" },
  ];
  const after = [
    { id: "a", company: "河南晨帆智能科技有限公司", location: "郑州中原区国弘大厦B座17楼" },
    { id: "b", company: "必谦科技", location: "郑州" },
    { id: "c", company: "联奕科技股份有限公司", location: "郑州 · 中原区" },
  ];
  const poi = {
    [poiKey("河南晨帆智能科技有限公司", "郑州")]: null,
    [poiKey("必谦科技", "郑州")]: null,
    [poiKey("联奕科技股份有限公司", "郑州")]: { lng: 1, lat: 2 },
  };
  const keys = poiKeysToReset(before, after, poi);
  assert.deepEqual(keys, [poiKey("河南晨帆智能科技有限公司", "郑州")]);
});

test("poiKeysToReset：首次加载不重置已有负缓存，刷新不会反复重查", () => {
  const jobs = [{ id: "a", company: "河南晨帆智能科技有限公司", location: "郑州中原区国弘大厦B座17楼" }];
  const key = poiKey("河南晨帆智能科技有限公司", "郑州中原区国弘大厦B座17楼");
  // 页面首次加载 prevJobs 为空：缓存里的查询结果必须保留，否则每次刷新都会退回待匹配
  assert.deepEqual(poiKeysToReset([], jobs, { [key]: null }), []);
  assert.deepEqual(poiKeysToReset([], jobs, { [key]: { lng: 1, lat: 2 } }), []);
  // 只有地点真的变了才重置该公司的旧负缓存
  const before = [{ id: "a", company: "河南晨帆智能科技有限公司", location: "郑州" }];
  assert.deepEqual(poiKeysToReset(before, jobs, { [key]: null }), [key]);
});

test("hasDetailedAddress 与 addressPoiKey 区分城市/区县与详细地址", () => {
  assert.equal(hasDetailedAddress("郑州"), false);
  assert.equal(hasDetailedAddress("郑州 · 郑东新区"), false);
  assert.equal(hasDetailedAddress("郑州 · 航空港区"), false);
  assert.equal(hasDetailedAddress("郑州管城回族区牧原集团"), true);
  assert.equal(hasDetailedAddress("郑州管城回族区牧原大厦1801"), true);
  assert.equal(hasDetailedAddress("郑州金水区绿地原盛国际1号楼A座15楼6768室"), true);
  assert.equal(hasDetailedAddress("郑州郑州银行"), true);
  assert.equal(hasDetailedAddress("郑州站"), true);
  assert.equal(addressPoiKey("郑州管城回族区牧原集团"), "addr|郑州管城回族区牧原集团");
  assert.equal(addressPoiKey("  "), "");
});

test("poiLookupKeys 详细地址键优先，公司主键作为兜底", () => {
  assert.deepEqual(poiLookupKeys("必谦科技", "郑州金水区平安保险大厦郑州市经三路68号"), [
    "addr|郑州金水区平安保险大厦郑州市经三路68号",
    "必谦科技|郑州",
  ]);
  assert.deepEqual(poiLookupKeys("必谦科技", "郑州 · 金水区"), ["必谦科技|郑州"]);
  assert.deepEqual(poiLookupKeys("", "郑州"), []);
});

test("poiLookupStatus 按键优先级区分命中、未命中与待查", () => {
  const company = "前锦网络信息技术（上海）有限公司";
  const shortLoc = "郑州";
  const shortKey = poiKey(company, shortLoc);
  const addrLoc = "经开区第二十二大街与航海东路交叉口";
  const companyKey = poiKey(company, addrLoc);
  const addrKey = addressPoiKey(addrLoc);
  assert.equal(poiLookupStatus(company, shortLoc, {}), "pending");
  assert.equal(poiLookupStatus(company, shortLoc, { [shortKey]: null }), "not_found");
  assert.equal(poiLookupStatus(company, shortLoc, { [shortKey]: { lng: 1, lat: 2 } }), "found");
  // 地址键未查过时即使公司负缓存也在，仍算待查（要走地址兜底）
  assert.equal(poiLookupStatus(company, addrLoc, { [companyKey]: null }), "pending");
  assert.equal(poiLookupStatus(company, addrLoc, { [addrKey]: { lng: 1, lat: 2 } }), "found");
  assert.equal(poiLookupStatus(company, addrLoc, { [companyKey]: null, [addrKey]: null }), "not_found");
  // 公司旧缓存命中也不能跳过地址：地址键未查过仍待查，地址查不到后才退回公司命中
  assert.equal(poiLookupStatus(company, addrLoc, { [companyKey]: { lng: 1, lat: 2 } }), "pending");
  assert.equal(poiLookupStatus(company, addrLoc, { [addrKey]: null, [companyKey]: { lng: 1, lat: 2 } }), "found");
});

test("nextPoiLookupKey 地址键未命中后继续返回公司兜底键，不卡在已查过的地址键", () => {
  const company = "必谦科技";
  const location = "郑州金水区平安保险大厦郑州市经三路68号";
  const [addrKey, companyKey] = poiLookupKeys(company, location);
  assert.equal(nextPoiLookupKey(company, location, {}), addrKey);
  // 地址键已写负缓存、公司键还没查：仍需返回公司键继续匹配
  assert.equal(nextPoiLookupKey(company, location, { [addrKey]: null }), companyKey);
  // 两级都查完（地址未命中、公司命中）后不再有待查键
  assert.equal(nextPoiLookupKey(company, location, { [addrKey]: null, [companyKey]: null }), "");
  assert.equal(nextPoiLookupKey(company, location, { [addrKey]: null, [companyKey]: { lng: 1, lat: 2 } }), "");
  // 地址键命中时不再补查公司键
  assert.equal(nextPoiLookupKey(company, location, { [addrKey]: { lng: 1, lat: 2 } }), "");
  assert.equal(nextPoiLookupKey("", location, {}), "");
});

test("详细地址优先：公司旧 POI 命中时仍先解析地址，不被相似店名带偏", () => {
  const company = "天娱数科";
  const location = "郑州金水区UFO.WORK共享办公";
  const companyKey = poiKey(company, location);
  const addrKey = addressPoiKey(location);
  const oldCompanyPoi = { poiName: "杜甫天娱百货店", city: "郑州市", district: "巩义市", lng: 112.99, lat: 34.74 };
  assert.deepEqual(poiLookupKeys(company, location), [addrKey, companyKey]);
  assert.equal(poiLookupStatus(company, location, { [companyKey]: oldCompanyPoi }), "pending");
  assert.equal(
    poiLookupStatus(company, location, {
      [addrKey]: { poiName: "UFO.WORK共享办公", city: "郑州市", lng: 113.7, lat: 34.77 },
      [companyKey]: oldCompanyPoi,
    }),
    "found",
  );
});

test("clusterGrid 同一档内缩放网格不变，跨档才变化", () => {
  assert.equal(clusterGrid(12), clusterGrid(12.4));
  assert.equal(clusterGrid(12.6), clusterGrid(12.9));
  assert.equal(clusterGrid(13.1), clusterGrid(14.9));
  assert.notEqual(clusterGrid(12.9), clusterGrid(13.1));
  assert.notEqual(clusterGrid(14.9), clusterGrid(15));
  assert.equal(clusterGrid(15), 0);
  assert.equal(clusterGrid(9), clusterGrid(5));
});

test("clusterPoints 低缩放聚合、放大后散开", () => {
  const pts = [
    { id: "a", layer: "new", destination: { lng: 113.75, lat: 34.76 } },
    { id: "b", layer: "new", destination: { lng: 113.76, lat: 34.77 } },
    { id: "c", layer: "applied", destination: { lng: 113.75, lat: 34.75 } },
    { id: "d", layer: "applied", destination: { lng: 114.7, lat: 34.8 } },
  ];
  const low = clusterPoints(pts, 11);
  assert.equal(low.filter((x) => x.type === "cluster").length, 1);
  const cluster = low.find((x) => x.type === "cluster");
  assert.equal(cluster.count, 3);
  assert.equal(cluster.layer, "mixed");
  assert.equal(clusterPoints(pts, 15).every((x) => x.type === "single"), true);
  assert.equal(clusterPoints(pts, 11).reduce((s, x) => s + (x.type === "cluster" ? x.count : 1), 0), 4);
});
