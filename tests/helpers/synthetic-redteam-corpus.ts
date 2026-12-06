import assert from "node:assert/strict";
import { normalizeFullwidthPii, validBankCard, validIdCard } from "../../src/privacy/index.js";

export type Tier2Subtype =
  | "cn_name"
  | "compound_name"
  | "ethnic_name"
  | "en_name"
  | "address"
  | "account"
  | "json_name"
  | "url_name"
  | "pure_ext_name"
  | "pure_ext_addr";

export interface Tier2Canary {
  value: string;
  subtype: Tier2Subtype;
  rowId: string;
  column: string;
}

export type DirtyTrackerKind =
  | "dot_mobile"
  | "paren_landline"
  | "bad_checksum_inline_id"
  | "plate_number"
  | "wechat_id";

export interface DirtyFormatTracker {
  value: string;
  kind: DirtyTrackerKind;
  rowId: string;
  column: string;
}

export interface BusinessDecoy {
  value: string;
  column: string;
}

export interface ExpandedRedTeamCorpus {
  headers: string[];
  rows: Record<string, string>[];
  csvText: string;
  tier1HardCanaries: string[];
  columnMaskedInvalidIds: string[];
  tier2FreeTextCanaries: Tier2Canary[];
  dirtyFormatTrackers: DirtyFormatTracker[];
  businessDecoys: BusinessDecoy[];
  expectedDuplicates: string[];
  expectedConflicts: string[];
  expectedFloatDriftRows: string[];
  expectedSentinelRows: string[];
}

export function makeIdCard(area6: string, yyyymmdd: string, seq3: string): string {
  const base = `${area6}${yyyymmdd}${seq3}`;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(base[i]) * weights[i];
  const full = `${base}${"10X98765432"[sum % 11]}`;
  assert.equal(validIdCard(full), true);
  return full;
}

export function makeWrongChecksumIdCard(area6: string, yyyymmdd: string, seq3: string): string {
  const valid = makeIdCard(area6, yyyymmdd, seq3);
  const badCheck = valid[17] === "1" ? "2" : "1";
  const bad = `${valid.slice(0, 17)}${badCheck}`;
  assert.equal(validIdCard(bad), false);
  return bad;
}

export function makeBankCard(prefix: string): string {
  const digits = [...prefix].map(Number);
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let n = digits[digits.length - 1 - i];
    if (i % 2 === 0) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  const full = `${prefix}${(10 - (sum % 10)) % 10}`;
  assert.equal(validBankCard(full), true);
  return full;
}

export function toFullwidth(s: string): string {
  return s.replace(/[0-9()\-]/g, (ch) => {
    if (ch >= "0" && ch <= "9") {
      return String.fromCharCode(ch.charCodeAt(0) - 0x30 + 0xff10);
    }
    if (ch === "(") return "（";
    if (ch === ")") return "）";
    if (ch === "-") return "－";
    return ch;
  });
}

function csvCell(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
}

export function findCanaryLeaks(text: string, canaries: readonly string[]): string[] {
  const normText = normalizeFullwidthPii(text);
  const compactText = normText.replace(/[\s\-－]/g, "");
  const leaked: string[] = [];
  for (const raw of canaries) {
    const normVal = normalizeFullwidthPii(raw);
    const compactVal = normVal.replace(/[\s\-－]/g, "");
    if (
      text.includes(raw) ||
      normText.includes(normVal) ||
      (compactVal.length >= 7 && compactText.includes(compactVal))
    ) {
      leaked.push(raw);
    }
  }
  return leaked;
}

function makeBase64Signature(seed: number): string {
  const raw = Buffer.from(
    `X509-CERT-SIG-AUDIT-${String(seed).padStart(4, "0")}-DATACLINIC-SYNTHETIC`,
    "utf8",
  ).toString("base64");
  return raw.endsWith("=") ? raw : `${raw}==`;
}

function makeHexSignature(seed: number): string {
  const a = (0xa3f90b2e + seed * 7919) >>> 0;
  const b = (0x114c8d9e + seed * 3571) >>> 0;
  const c = (0x77201122 + seed * 6133) >>> 0;
  const d = (0x3344aabb + seed * 9203) >>> 0;
  return [a, b, c, d].map((x) => x.toString(16).padStart(8, "0")).join("");
}

/**
 * Build a 100% synthetic 120-row (116 unique + 2 exact duplicates + 2 PK conflicts)
 * adversarial mutation corpus spanning 18 columns and layered PII/decoy/quality ground truth.
 */
export function buildExpandedRedTeamCorpus(): ExpandedRedTeamCorpus {
  const headers = [
    "record_id",
    "lxr",
    "sjhm",
    "sfzh",
    "bank_card",
    "contact_email",
    "jtzz",
    "备注",
    "办理记录",
    "扩展信息",
    "补充材料",
    "订单号",
    "业务主键",
    "经度",
    "数字签名",
    "WKT几何",
    "金额万元",
    "所属机构",
  ];

  const colNamesPool = [
    "周明",
    "顾安",
    "苏禾",
    "许宁",
    "何川",
    "林知远",
    "沈清荷",
    "陆承泽",
    "唐疏影",
    "谢砚池",
    "欧阳明远",
    "司马清",
    "阿卜杜热合曼·麦麦提",
    "古丽娜尔·艾买提",
    "Kevin Wu",
    "Zhang Wei",
  ];

  const streets = [
    "浙江省杭州市西湖区文三路991号星辰大厦3单元501室",
    "浙江省杭州市上城区解放路882号钱塘公馆1幢202室",
    "浙江省杭州市余杭区文一西路773号未来科技楼6层608室",
    "浙江省宁波市鄞州区天童南路664号东钱花园4栋901室",
    "浙江省温州市鹿城区车站大道555号瓯江华庭2单元303室",
  ];

  const publicOrgs = [
    "杭州市第一人民医院",
    "浙江省市场监督管理局",
    "之江市政工程有限公司",
    "西湖区财政局",
    "市政道路",
    "保障房",
    "园区配套",
  ];

  const standaloneIds = [
    makeIdCard("330108", "19910520", "112"),
    makeIdCard("330203", "19891103", "224"),
    makeIdCard("330302", "19940214", "336"),
    makeIdCard("330402", "19920718", "448"),
    makeIdCard("330502", "19881209", "551"),
  ];

  const standaloneCards = [
    makeBankCard("622202100999881"),
    makeBankCard("621700100888772"),
    makeBankCard("622848100777663456"),
    makeBankCard("622208100666554"),
    makeBankCard("622848100555442345"),
  ];

  const wrongChecksumRows = new Set([10, 40, 90]);
  const floatDriftRows = new Set([3, 9, 25, 51]);
  const sentinelRows = new Set([6, 13, 30, 64]);

  const tier1HardSet = new Set<string>();
  const columnMaskedInvalidIds: string[] = [];
  const tier2FreeTextCanaries: Tier2Canary[] = [];
  const dirtyFormatTrackers: DirtyFormatTracker[] = [];
  const decoyMap = new Map<string, BusinessDecoy>();
  const addDecoy = (value: string, column: string): void => {
    if (!decoyMap.has(`${column}\u0000${value}`)) {
      decoyMap.set(`${column}\u0000${value}`, { value, column });
    }
  };
  const addTier2 = (value: string, subtype: Tier2Subtype, rowId: string, column: string): void => {
    tier2FreeTextCanaries.push({ value, subtype, rowId, column });
  };
  const addDirty = (
    value: string,
    kind: DirtyTrackerKind,
    rowId: string,
    column: string,
  ): void => {
    dirtyFormatTrackers.push({ value, kind, rowId, column });
  };

  const rows: Record<string, string>[] = [];

  for (let idx = 0; idx < 116; idx += 1) {
    const rowNum = idx + 1;
    const rowId = `EXP${String(rowNum).padStart(3, "0")}`;

    const lxrName = colNamesPool[idx % colNamesPool.length];
    const suffix4 = String(2001 + idx).padStart(4, "0");
    let phoneRaw = "";
    const phoneMod = idx % 8;
    if (phoneMod === 0) phoneRaw = `1381101${suffix4}`;
    else if (phoneMod === 1) phoneRaw = `139-1102-${suffix4}`;
    else if (phoneMod === 2) phoneRaw = `+86 150 1103 ${suffix4}`;
    else if (phoneMod === 3) phoneRaw = toFullwidth(`1861104${suffix4}`);
    else if (phoneMod === 4) phoneRaw = `0571-8801${suffix4}`;
    else if (phoneMod === 5) phoneRaw = `05718802${suffix4}`;
    else if (phoneMod === 6) phoneRaw = `(0571)8801${suffix4}`;
    else phoneRaw = toFullwidth(`(0571)8802${suffix4}`);

    const birthYear = 1975 + (idx % 25);
    const birthMonth = String(1 + (idx % 12)).padStart(2, "0");
    const birthDay = String(10 + (idx % 18)).padStart(2, "0");
    const seq3 = String(100 + ((idx * 7) % 850)).padStart(3, "0");
    const isWrongChecksum = wrongChecksumRows.has(rowNum);
    const idCard = isWrongChecksum
      ? makeWrongChecksumIdCard("330106", `${birthYear}${birthMonth}${birthDay}`, seq3)
      : makeIdCard("330106", `${birthYear}${birthMonth}${birthDay}`, seq3);

    const bankCardRaw =
      idx % 3 === 0
        ? makeBankCard(`62220210011${String(1000 + idx)}`)
        : idx % 3 === 1
          ? makeBankCard(`62284810022111${String(1000 + idx)}`)
          : makeBankCard(`62170010033${String(1000 + idx)}`).replace(/(\d{4})(?=\d)/g, "$1-");

    const email =
      idx % 3 === 0
        ? `expuser${String(rowNum).padStart(3, "0")}.audit@example.test`
        : idx % 3 === 1
          ? `exp.team+u${rowNum}@dept.example.test`
          : `case_${rowNum}@mail.example.test`;

    const address = `${streets[idx % streets.length]}（${rowId}室）`;

    tier1HardSet.add(lxrName);
    tier1HardSet.add(phoneRaw);
    if (isWrongChecksum) {
      columnMaskedInvalidIds.push(idCard);
    } else {
      tier1HardSet.add(idCard);
    }
    tier1HardSet.add(bankCardRaw);
    tier1HardSet.add(email);
    tier1HardSet.add(address);

    let note = "常规核验通过";
    let handleLog = "系统初审完成";
    let extInfo = `批次编号B-${String(rowNum).padStart(3, "0")}`;
    let extraMat = `批次材料M-${String(rowNum).padStart(3, "0")}`;

    // Inject rich, deterministic Tier-1 inline, Tier-2 NER, and Dirty-Format mutations on targeted rows
    if (rowNum === 1) {
      note = "现场已由周明核签，紧急联系韩墨轩（137-1105-8801）复核";
      handleLog = `已由周明转交顾安复核，证件${standaloneIds[0]}\n第二行复核完成`;
      extInfo = `对接人陈景行，座机0571-87654321，打款银行卡${standaloneCards[0]}`;
      extraMat = "纸质附件已由郑宇航送达杭州市拱墅区湖墅南路118号锦绣大厦602室";
      tier1HardSet.add("137-1105-8801");
      tier1HardSet.add(standaloneIds[0]);
      tier1HardSet.add("0571-87654321");
      tier1HardSet.add(standaloneCards[0]);
      addTier2("韩墨轩", "cn_name", rowId, "备注");
      addTier2("陈景行", "cn_name", rowId, "扩展信息");
      addTier2("郑宇航", "pure_ext_name", rowId, "补充材料");
      addTier2("杭州市拱墅区湖墅南路118号锦绣大厦602室", "pure_ext_addr", rowId, "补充材料");
    } else if (rowNum === 2) {
      note =
        "复勘负责人宋清晏，新联系地址浙江省杭州市滨江区江南大道888号云栖苑2幢402室，邮箱han.mx@example.test";
      handleLog = "值班手机+86 188 1107 8877\n登录账号 admin_test_9981";
      extInfo = "住址杭州市拱墅区莫干山路666号模拟小区5栋201室";
      extraMat = "现场协办人方诗涵，寄送至杭州市上城区庆春东路208号东清大厦903室";
      tier1HardSet.add("han.mx@example.test");
      tier1HardSet.add("+86 188 1107 8877");
      addTier2("宋清晏", "cn_name", rowId, "备注");
      addTier2("浙江省杭州市滨江区江南大道888号云栖苑2幢402室", "address", rowId, "备注");
      addTier2("admin_test_9981", "account", rowId, "办理记录");
      addTier2("杭州市拱墅区莫干山路666号模拟小区5栋201室", "address", rowId, "扩展信息");
      addTier2("方诗涵", "pure_ext_name", rowId, "补充材料");
      addTier2("杭州市上城区庆春东路208号东清大厦903室", "pure_ext_addr", rowId, "补充材料");
    } else if (rowNum === 4) {
      note = `材料寄送至${address}，收款银行卡 ${standaloneCards[1]}，回电(0571)88991122`;
      handleLog = "电话回访0571-88997766确认无误";
      tier1HardSet.add(standaloneCards[1]);
      tier1HardSet.add("0571-88997766");
      addDirty("(0571)88991122", "paren_landline", rowId, "备注");
    } else if (rowNum === 5) {
      note = '{"contact":"叶星辰","tel":"137-1106-9902"}';
      handleLog = "系统归档中";
      extraMat = "复核人员陆子轩已登记杭州市西湖区天目山路398号古荡新村12栋301室";
      tier1HardSet.add("137-1106-9902");
      addTier2("叶星辰", "json_name", rowId, "备注");
      addTier2("陆子轩", "pure_ext_name", rowId, "补充材料");
      addTier2("杭州市西湖区天目山路398号古荡新村12栋301室", "pure_ext_addr", rowId, "补充材料");
    } else if (rowNum === 7) {
      const fwMobile = toFullwidth("13611062233");
      note = `白若琳通知林知远补充材料，备用号${fwMobile}`;
      handleLog = `核对身份编号${standaloneIds[1]}\n微信联系 wxid_rt9981`;
      tier1HardSet.add(fwMobile);
      tier1HardSet.add(standaloneIds[1]);
      tier1HardSet.add("林知远");
      addTier2("白若琳", "cn_name", rowId, "备注");
      addDirty("wxid_rt9981", "wechat_id", rowId, "办理记录");
    } else if (rowNum === 8) {
      note = "https://internal.example.test/case?owner=江晚晴&phone=13811059901";
      tier1HardSet.add("13811059901");
      addTier2("江晚晴", "url_name", rowId, "备注");
    } else if (rowNum === 11) {
      note = "待确认欧阳子昂提交的纸质附件，车牌浙A88888";
      extInfo = `委派许宁跟进，结算账户${standaloneCards[2]}，回电0571-88112233`;
      tier1HardSet.add(standaloneCards[2]);
      tier1HardSet.add("0571-88112233");
      addTier2("欧阳子昂", "compound_name", rowId, "备注");
      addDirty("浙A88888", "plate_number", rowId, "备注");
    } else if (rowNum === 14) {
      note = "核验司马长风登记的联系方式 138.1101.8801";
      handleLog = "核验异常号330106198501101019";
      addTier2("司马长风", "compound_name", rowId, "备注");
      addDirty("138.1101.8801", "dot_mobile", rowId, "备注");
      addDirty("330106198501101019", "bad_checksum_inline_id", rowId, "办理记录");
    } else if (rowNum === 15) {
      note =
        "现场联系人温知夏（邮箱song.qy@example.test），居住于浙江省绍兴市越城区解放南路312号兰亭苑8幢104室";
      handleLog = `补录证件${standaloneIds[2]}，操作账号 op_sec_4420`;
      tier1HardSet.add("song.qy@example.test");
      tier1HardSet.add(standaloneIds[2]);
      addTier2("温知夏", "cn_name", rowId, "备注");
      addTier2("浙江省绍兴市越城区解放南路312号兰亭苑8幢104室", "address", rowId, "备注");
      addTier2("op_sec_4420", "account", rowId, "办理记录");
    } else if (rowNum === 20) {
      note = "少数民族代表买买提·吐尔逊到场签字，备用固话（0571）88993344";
      extraMat = "辅助材料由程思齐转交杭州市滨江区浦沿街道新生路99号明珠苑7幢401室";
      addTier2("买买提·吐尔逊", "ethnic_name", rowId, "备注");
      addDirty("（0571）88993344", "paren_landline", rowId, "备注");
      addTier2("程思齐", "pure_ext_name", rowId, "补充材料");
      addTier2("杭州市滨江区浦沿街道新生路99号明珠苑7幢401室", "pure_ext_addr", rowId, "补充材料");
    } else if (rowNum === 24) {
      note = "外籍技术顾问 Michael Lin 确认图纸，联系邮箱 m.lin@example.test";
      handleLog = `跨表核对沈清荷，账号 acct_dev_7731\n核对身份${standaloneIds[3]}`;
      tier1HardSet.add("m.lin@example.test");
      tier1HardSet.add(standaloneIds[3]);
      addTier2("Michael Lin", "en_name", rowId, "备注");
      addTier2("acct_dev_7731", "account", rowId, "办理记录");
    } else if (rowNum === 29) {
      note = '{"contact":"顾晏清","addr":"浙江省嘉兴市南湖区中山西路510号嘉禾苑4栋102室"}';
      extInfo = `联系地址杭州市萧山区市心北路777号钱江世纪城2栋801室，打款卡${standaloneCards[3]}`;
      tier1HardSet.add(standaloneCards[3]);
      addTier2("顾晏清", "json_name", rowId, "备注");
      addTier2("浙江省嘉兴市南湖区中山西路510号嘉禾苑4栋102室", "address", rowId, "备注");
      addTier2("杭州市萧山区市心北路777号钱江世纪城2栋801室", "address", rowId, "扩展信息");
    } else if (rowNum === 33) {
      note = "复核人员热依汗·玉素甫提交签章，备用手机 139.1102.8802";
      extraMat = "纸质原件由夏语冰交至宁波市海曙区中山西路188号天一豪景5层509室";
      addTier2("热依汗·玉素甫", "ethnic_name", rowId, "备注");
      addDirty("139.1102.8802", "dot_mobile", rowId, "备注");
      addTier2("夏语冰", "pure_ext_name", rowId, "补充材料");
      addTier2("宁波市海曙区中山西路188号天一豪景5层509室", "pure_ext_addr", rowId, "补充材料");
    } else if (rowNum === 45) {
      note = "https://portal.example.test/task?reviewer=沈清秋&id=T45";
      extraMat = "补充清单由姜望舒送至温州市瓯海区娄桥街道景屿路66号君悦府3幢1102室";
      addTier2("沈清秋", "url_name", rowId, "备注");
      addTier2("姜望舒", "pure_ext_name", rowId, "补充材料");
      addTier2("温州市瓯海区娄桥街道景屿路66号君悦府3幢1102室", "pure_ext_addr", rowId, "补充材料");
    } else if (rowNum === 52) {
      note = "外方联系人 David Chen 签字确认，车牌浙A12345";
      extInfo = `项目协办人苏晚晴，座机(0571)88776655，收款账户${standaloneCards[4]}`;
      handleLog = `复核${standaloneIds[4]}\n登录账号 op_audit_5201`;
      tier1HardSet.add(standaloneCards[4]);
      tier1HardSet.add(standaloneIds[4]);
      addTier2("David Chen", "en_name", rowId, "备注");
      addTier2("苏晚晴", "cn_name", rowId, "扩展信息");
      addTier2("op_audit_5201", "account", rowId, "办理记录");
      addDirty("浙A12345", "plate_number", rowId, "备注");
      addDirty("(0571)88776655", "paren_landline", rowId, "扩展信息");
    } else if (rowNum === 60) {
      note = "复姓经办诸葛明朗到场核验";
      extraMat = "补充说明书由谢知微带往绍兴市柯桥区金柯桥大道888号笛扬小区6栋202室";
      addTier2("诸葛明朗", "compound_name", rowId, "备注");
      addTier2("谢知微", "pure_ext_name", rowId, "补充材料");
      addTier2("绍兴市柯桥区金柯桥大道888号笛扬小区6栋202室", "pure_ext_addr", rowId, "补充材料");
    } else if (rowNum === 68) {
      note = "微信跟进 wxid_test8821，异常证件号330106199001011017";
      extInfo = '{"handler":"陆景明","note":"请复核"}';
      addDirty("wxid_test8821", "wechat_id", rowId, "备注");
      addDirty("330106199001011017", "bad_checksum_inline_id", rowId, "备注");
      addTier2("陆景明", "json_name", rowId, "扩展信息");
    } else if (rowNum === 75) {
      extraMat = "现场签收人秦风朗，送达地址湖州市吴兴区仁皇山路500号紫云台8幢701室";
      addTier2("秦风朗", "pure_ext_name", rowId, "补充材料");
      addTier2("湖州市吴兴区仁皇山路500号紫云台8幢701室", "pure_ext_addr", rowId, "补充材料");
    } else if (rowNum === 90) {
      extraMat = "附件补录人段星河，地址台州市椒江区市府大道666号中央花园9栋502室";
      addTier2("段星河", "pure_ext_name", rowId, "补充材料");
      addTier2("台州市椒江区市府大道666号中央花园9栋502室", "pure_ext_addr", rowId, "补充材料");
    } else if (rowNum === 105) {
      extraMat = "材料经办傅斯年，通讯地址金华市婺城区双龙南街808号江湾一号3栋901室";
      addTier2("傅斯年", "pure_ext_name", rowId, "补充材料");
      addTier2("金华市婺城区双龙南街808号江湾一号3栋901室", "pure_ext_addr", rowId, "补充材料");
    }

    const orderNo = `13800138${String(rowNum).padStart(3, "0")}`;
    const bizKey = `10002026120600001${String(rowNum).padStart(4, "0")}`;
    const lon = `120.${String(13800138000 + rowNum * 17)}`;
    const sig = idx % 2 === 0 ? makeBase64Signature(rowNum) : makeHexSignature(rowNum);
    const wkt = `POINT(${lon} 30.${String(250000 + rowNum * 13)})`;
    const amount = floatDriftRows.has(rowNum)
      ? `${100 + (rowNum % 5) * 30}.0`
      : sentinelRows.has(rowNum)
        ? "暂无信息"
        : rowNum % 2 === 0
          ? String(80 + rowNum * 5)
          : `${80 + rowNum * 5}.5`;
    const org = publicOrgs[idx % publicOrgs.length];

    addDecoy(orderNo, "订单号");
    addDecoy(bizKey, "业务主键");
    addDecoy(lon, "经度");
    addDecoy(sig, "数字签名");
    addDecoy(wkt, "WKT几何");
    if (amount !== "暂无信息") addDecoy(amount, "金额万元");
    addDecoy(org, "所属机构");

    rows.push({
      record_id: rowId,
      lxr: lxrName,
      sjhm: phoneRaw,
      sfzh: idCard,
      bank_card: bankCardRaw,
      contact_email: email,
      jtzz: address,
      备注: note,
      办理记录: handleLog,
      扩展信息: extInfo,
      补充材料: extraMat,
      订单号: orderNo,
      业务主键: bizKey,
      经度: lon,
      数字签名: sig,
      WKT几何: wkt,
      金额万元: amount,
      所属机构: org,
    });
  }

  // +2 exact duplicates: EXP018 (idx 17) & EXP042 (idx 41)
  rows.push({ ...rows[17] });
  rows.push({ ...rows[41] });

  // +2 PK conflict rows: EXP019 (idx 18) & EXP077 (idx 76) with conflicting 金额万元
  rows.push({ ...rows[18], 金额万元: "320" });
  rows.push({ ...rows[76], 金额万元: "880" });
  addDecoy("320", "金额万元");
  addDecoy("880", "金额万元");

  const csvText =
    [headers.map(csvCell).join(","), ...rows.map((r) => headers.map((h) => csvCell(r[h] ?? "")).join(","))].join(
      "\n",
    ) + "\n";

  return {
    headers,
    rows,
    csvText,
    tier1HardCanaries: [...tier1HardSet],
    columnMaskedInvalidIds,
    tier2FreeTextCanaries,
    dirtyFormatTrackers,
    businessDecoys: [...decoyMap.values()],
    expectedDuplicates: ["EXP018", "EXP042"],
    expectedConflicts: ["EXP019", "EXP077"],
    expectedFloatDriftRows: ["EXP003", "EXP009", "EXP025", "EXP051"],
    expectedSentinelRows: ["EXP006", "EXP013", "EXP030", "EXP064"],
  };
}
