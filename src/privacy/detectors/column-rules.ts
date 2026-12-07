import type { Detection, PiiKind } from '../../contracts/privacy.js';

export const nonPiiColumn =
  /订单|证书|编号|流水|金额|数量|哈希|运单|快递|物流单|商品编码|货号|hash|order|amount|certificate|tracking|waybill|express|courier|sku|spu|barcode|isbn/i;

export const freeTextColumn =
  /备注|说明|详情|描述|办理记录|标题|正文|摘要|附言|留言|内容|理由|原因|意见|反馈|note|comment|desc|detail|title|body|summary|content|text|msg|message|memo|remark|reason|rationale|feedback|opinion/i;

const nonPiiScalarShapeRe = /^[A-Za-z0-9_.:/+-]+$/;

export const nonPiiSuffix =
  /(?:类型|类别|状态|数量|数目|总数|人数|次数|方式|标准|时间|日期|金额|率|数|量|(?:_|-)type|(?:_|-)status|(?:_|-)count|(?:_|-)rate|(?:_|-)date|(?:_|-)time|(?:_|-)amount)$/i;

export const PLACEHOLDER_EXACT_RE =
  /^\{\{(?:PHONE|EMAIL|ID_CARD|BANK_CARD|NAME|ADDRESS|ACCOUNT)_[a-z2-7]{8}\}\}$/;

export const PLACEHOLDER_GLOBAL_RE =
  /\{\{(?:PHONE|EMAIL|ID_CARD|BANK_CARD|NAME|ADDRESS|ACCOUNT)_[a-z2-7]{8}\}\}/g;

const cnMobileCore = /^1(?:3\d|4[5-9]|5[0-35-9]|6[2567]|7[0-8]|8\d|9[0-35-9])\d{8}$/;

export const landlineRe = /^(?:\(0(?:10|2\d|[3-9]\d{2})\)|0(?:10|2\d|[3-9]\d{2}))[-－ ]?\d{7,8}$/;

const privacySentinelRe =
  /^(?:无|无记录|无数据|无信息|无内容|暂无|暂无记录|暂无数据|暂无信息|暂无内容|未知|不详|未填|未填写|未提供|未采集|未录入|未公示|未公开|未申报|空|空值|缺省|缺失|不适用|不涉及|null|none|nil|nan|n\/a|na|unknown|empty|undefined|[-—–_./\\·•\s]+)$/i;

const maskedValueRe = /^(?:\*+|[^*\s]{1,4}\*+[^*\s]{0,4}|.*\*{3,}.*)$/;

/** Strict 1:1 UTF-16 length-preserving normalization for fullwidth digits, parens, hyphens, plus, space, and X. */
export function normalizeFullwidthPii(s: string): string {
  return s.replace(/[\uFF10-\uFF19\uFF08\uFF09\uFF0D\uFF0B\u3000\uFF38\uFF58]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 0xff10 && code <= 0xff19) return String.fromCharCode(code - 0xff10 + 0x30);
    if (code === 0xff08) return '(';
    if (code === 0xff09) return ')';
    if (code === 0xff0d) return '-';
    if (code === 0xff0b) return '+';
    if (code === 0x3000) return ' ';
    if (code === 0xff38) return 'X';
    return 'x';
  });
}

export function isNonPiiScalarValue(value: string): boolean {
  const v = value.trim();
  return Boolean(v) && nonPiiScalarShapeRe.test(v);
}

export function isPrivacySentinel(value: string): boolean {
  const v = value.trim();
  return !v || privacySentinelRe.test(v);
}

export function isMaskedValue(value: string): boolean {
  const v = value.trim();
  return Boolean(v) && maskedValueRe.test(v);
}

/**
 * Conservative mask check for human-review routing.
 *
 * Unlike `isMaskedValue`, this rejects very short masks such as `李*` and
 * partially masked identifiers such as `138****5678`: at least two characters
 * must be hidden, and hidden characters must be no fewer than visible ones.
 * It accepts common prefix/suffix styles (`杭州********`, `陈**`, `****1234`
 * only when the hidden portion dominates).
 */
export function isStrongMaskedValue(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  const match = v.match(/^([^*\s]{0,8})(\*+)([^*\s]{0,8})$/);
  if (!match) return false;
  const hidden = match[2].length;
  const visible = match[1].length + match[3].length;
  if (hidden < 2 || hidden < visible) return false;
  if (/\d{6,}/.test(v)) return false;
  return true;
}

export function validPhone(s: string): boolean {
  const norm = normalizeFullwidthPii(s);
  const stripped = norm.replace(/^(?:(?:\+|00)86[ -]?|86[ -])/, '');
  if (/^1\d{2}([ -])\d{4}\1\d{4}$/.test(stripped)) {
    return cnMobileCore.test(stripped.replace(/[ -]/g, ''));
  }
  return cnMobileCore.test(stripped);
}

export function validLandline(s: string): boolean {
  return landlineRe.test(normalizeFullwidthPii(s));
}

export function validIdCard(s: string): boolean {
  const norm = normalizeFullwidthPii(s);
  if (!/^[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(norm)) return false;
  const y = +norm.slice(6, 10);
  const m = +norm.slice(10, 12);
  const d = +norm.slice(12, 14);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  return '10X98765432'[[...norm.slice(0, 17)].reduce((n, c, i) => n + +c * weights[i], 0) % 11] === norm[17].toUpperCase();
}

export function validBankCard(s: string): boolean {
  const norm = normalizeFullwidthPii(s);
  if (!/^\d(?:[ -]?\d){15,18}$/.test(norm)) return false;
  const digits = norm.replace(/[ -]/g, '');
  if (!/^\d{16,19}$/.test(digits) || /^0+$/.test(digits)) return false;
  return (
    [...digits]
      .reverse()
      .reduce((sum, c, i) => {
        let n = +c;
        if (i % 2) {
          n *= 2;
          if (n > 9) n -= 9;
        }
        return sum + n;
      }, 0) %
      10 ===
    0
  );
}

export function columnKind(column: string): PiiKind | undefined {
  const c = column.trim();
  if (!c) return;
  // Exempt `联系方式` from the generic `方式` non-PII suffix: in registries it carries phone/contact details.
  if (/联系方式|contact_?(?:info|way)/i.test(c) && !/(?:类型|状态|数量|数|率)$/.test(c)) return 'PHONE';
  if (nonPiiSuffix.test(c)) return;
  if (/身份证|证件号码?|id_?card|^(?:sfzh|sfzhm|zjhm)$/i.test(c)) return 'ID_CARD';
  if (/银行卡|银行账号|bank_?(?:card|acct|account)/i.test(c)) return 'BANK_CARD';
  if (
    /电话|手机|固话|座机|phone|mobile|(?<![a-z])tel(?:ephone|_?no|_?num)?(?![a-z])|^(?:sjh|sjhm|lxdh|lxfs)$/i.test(c)
  ) {
    return 'PHONE';
  }
  if (/邮箱|e-?mail/i.test(c)) return 'EMAIL';
  if (
    /姓名|联系人|负责人|法定代表人|法人代表|经办人|监护人|首席代表(?:名称)?|^主任$|主任姓名|收件人|收货人|寄件人|发货人|买受人|出卖人|当事人|被执行人|被处罚人|申请人|发明人|设计人|创作者|著者|撰稿人|编者|译者|投诉人|举报人|患者姓名|病人姓名|学生姓名|家长姓名|员工姓名|职工姓名|户主|持卡人|收款人|付款人|领款人|(?:操作|创建|审核|审批|填报|录入|登记|受理|办理|举报|投诉|申请|签发)人(?:姓名|名称|\([^)]*\)|（[^）]*）)?|consignee|recipient|receiver|sender|shipper|payee|payer|beneficiary|claimant|applicant|inventor|guardian|holder|contact_?person|(?:owner|buyer|seller|customer|client|patient|employee|staff|student)_?name|^(?:user_?|contact_?|full_?)?name$|^(?:xm|lxr|fddbr|frdb)$/i.test(
      c,
    )
  ) {
    return 'NAME';
  }
  if (
    /住址|联系地址|详细地址|居住地址|户籍地址|收货地址|收件地址|寄送地址|配送地址|通信地址|通讯地址|现居地|家庭地址|(?:家庭|个人|户籍)住所|^住所$|^地址(?:$|和|及|与|栏|详情|信息|明细)|(?:ship|shipping|delivery|recv|receive|home|mailing|postal|live|res|resident)_?addr(?:ess)?|^(?:home|live|res|resident|user|cust)_?loc(?:ation)?$|address|^(?:jtzz|hjdz|xzz|jtdz|txdz|lxdz|jzdz|shdz)$/i.test(
      c,
    )
  ) {
    return 'ADDRESS';
  }
  if (/护照|passport|医保卡号?|社保卡号?|就诊卡号?|健康卡号?|诊疗卡号?|^(?:ybkh|sbkh|jzkh|jzk)$/i.test(c)) {
    return 'ACCOUNT';
  }
  if (nonPiiColumn.test(c)) return;
  if (/(?<![a-z])bank(?![a-z])/i.test(c)) return 'BANK_CARD';
  if (
    /账号|昵称|网名|用户名|登录名|微信号|微信|支付宝|会员号|买家账号|卖家账号|account|(?<![a-z])acct(?![a-z])|(?:buyer|seller|user)_?nick|nick_?name|nickname|(?<![a-z])handle(?![a-z])|username|user_?name|login_?(?:name|id|acct)|wechat|wx_?id|openid|alipay/i.test(
      c,
    )
  ) {
    return 'ACCOUNT';
  }
}

export function isNonPiiColumn(column: string): boolean {
  if (freeTextColumn.test(column)) return false;
  return nonPiiColumn.test(column) && !columnKind(column);
}

export function columnRules(text: string, column: string): Detection[] {
  const kind = columnKind(column);
  const v = text.trim();
  if (!kind || !v || PLACEHOLDER_EXACT_RE.test(v)) return [];
  if (kind === 'PHONE' && !validPhone(v) && !validLandline(v)) return [];
  if (kind === 'ID_CARD' && !validIdCard(v)) return [];
  if (kind === 'BANK_CARD' && !validBankCard(v)) return [];
  if (kind === 'EMAIL' && !/^[\w.+%-]+@[\w.-]+\.[A-Za-z]{2,}$/.test(v)) return [];
  if ((kind === 'NAME' || kind === 'ADDRESS' || kind === 'ACCOUNT') && isPrivacySentinel(v)) return [];
  const start = text.indexOf(v);
  return [{ kind, by: 'column-rules', column, start, end: start + v.length, confidence: 1 }];
}
