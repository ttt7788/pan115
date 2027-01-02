'use strict';
/**
 * 二级分类规则（YAML 顺序匹配，参考 TMDB 分类）：
 * - 从上到下逐条匹配，第一条命中的生效；最后可写无 match 的兜底规则。
 * - 同一条规则里不同字段之间是「并且」，同一字段多个值用 | 分隔表示「任一」。
 * - 字段：mediaType/type（movie|tv|电影|剧集）、genre（TMDB 类型名称或编号）、
 *   country（origin_country 国家代码或中文名）、language/lang（原语言代码或中文名）、
 *   year（年份：2024 / 2020-2029 / 2020- / -1999 / >=2020 / <=1999）。
 * 兼容旧写法：- match: type=movie, genre=16
 * 也支持多行写法：
 *   - name: 华语动作电影
 *     match:
 *       mediaType: movie
 *       genre: 动作
 *       language: zh
 *     category: 电影/华语电影/动作
 */

/* TMDB 类型（电影 + 剧集，zh-CN 名称） */
const GENRE_NAMES = {
  28: '动作', 12: '冒险', 16: '动画', 35: '喜剧', 80: '犯罪', 99: '纪录片', 18: '剧情',
  10751: '家庭', 14: '奇幻', 36: '历史', 27: '恐怖', 10402: '音乐', 9648: '悬疑',
  10749: '爱情', 878: '科幻', 10770: '电视电影', 53: '惊悚', 10752: '战争', 37: '西部',
  10759: '动作冒险', 10762: '儿童', 10763: '新闻', 10764: '真人秀', 10765: '科幻奇幻',
  10766: '肥皂剧', 10767: '脱口秀', 10768: '战争政治'
};
const GENRE_ALIASES = {
  '动作与冒险': 10759, '科幻与奇幻': 10765, '战争与政治': 10768, '纪录': 99, '综艺': 10764,
  action: 28, adventure: 12, animation: 16, comedy: 35, crime: 80, documentary: 99,
  drama: 18, family: 10751, fantasy: 14, history: 36, horror: 27, music: 10402,
  mystery: 9648, romance: 10749, 'science fiction': 878, thriller: 53, war: 10752,
  western: 37, kids: 10762, news: 10763, reality: 10764, soap: 10766, talk: 10767
};
const GENRE_ID_BY_NAME = { ...GENRE_ALIASES };
for (const [id, name] of Object.entries(GENRE_NAMES)) GENRE_ID_BY_NAME[name] = Number(id);

/* 国家/地区：ISO 代码 + 中文名（与 TMDB origin_country / production_countries 同口径） */
const COUNTRY_CODES = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  + 'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY '
  + 'HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ '
  + 'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ '
  + 'TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW').split(' ');
const COUNTRY_CODE_SET = new Set(COUNTRY_CODES);
const COUNTRY_NAMES = {
  CN: '中国', HK: '中国香港', TW: '中国台湾', MO: '中国澳门', US: '美国', GB: '英国', JP: '日本', KR: '韩国',
  FR: '法国', DE: '德国', IT: '意大利', ES: '西班牙', IN: '印度', TH: '泰国', RU: '俄罗斯', CA: '加拿大',
  AU: '澳大利亚', NZ: '新西兰', BR: '巴西', MX: '墨西哥', SE: '瑞典', NO: '挪威', DK: '丹麦', FI: '芬兰',
  NL: '荷兰', BE: '比利时', CH: '瑞士', AT: '奥地利', IE: '爱尔兰', PT: '葡萄牙', PL: '波兰', TR: '土耳其',
  IR: '伊朗', ID: '印度尼西亚', MY: '马来西亚', SG: '新加坡', PH: '菲律宾', VN: '越南', UA: '乌克兰'
};
try {
  const regionNames = new Intl.DisplayNames(['zh-CN'], { type: 'region' });
  for (const code of COUNTRY_CODES) if (!COUNTRY_NAMES[code]) COUNTRY_NAMES[code] = regionNames.of(code) || code;
} catch { /* 无 ICU 时用内置常用名 */ }
Object.assign(COUNTRY_NAMES, { HK: '中国香港', TW: '中国台湾', MO: '中国澳门' });
const COUNTRY_CODE_BY_NAME = {};
for (const [code, name] of Object.entries(COUNTRY_NAMES)) COUNTRY_CODE_BY_NAME[name] = code;
Object.assign(COUNTRY_CODE_BY_NAME, {
  '中国大陆': 'CN', '大陆': 'CN', '香港': 'HK', '台湾': 'TW', '澳门': 'MO',
  '美国合众国': 'US', '大韩民国': 'KR', '俄罗斯联邦': 'RU', '越南社会主义共和国': 'VN'
});

const LANGUAGE_ALIASES = {
  cn: 'zh', chinese: 'zh', '中文': 'zh', '汉语': 'zh', '华语': 'zh', '普通话': 'zh', '国语': 'zh',
  english: 'en', '英语': 'en', '英文': 'en', japanese: 'ja', '日语': 'ja', '日文': 'ja',
  korean: 'ko', '韩语': 'ko', '韩文': 'ko', french: 'fr', '法语': 'fr', german: 'de', '德语': 'de',
  spanish: 'es', '西班牙语': 'es', italian: 'it', '意大利语': 'it', thai: 'th', '泰语': 'th',
  hindi: 'hi', '印地语': 'hi', russian: 'ru', '俄语': 'ru', cantonese: 'cn'
};
function normalizeLanguage(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return '';
  if (LANGUAGE_ALIASES[s]) return LANGUAGE_ALIASES[s];
  if (LANGUAGE_ALIASES[String(v || '').trim()]) return LANGUAGE_ALIASES[String(v || '').trim()];
  return s.split('-')[0];
}
function countryCodeOf(v) {
  const s = String(v || '').trim();
  if (/^[A-Za-z]{2}$/.test(s) && COUNTRY_CODE_SET.has(s.toUpperCase())) return s.toUpperCase();
  return COUNTRY_CODE_BY_NAME[s] || '';
}
function genreIdOf(v) {
  const s = String(v == null ? '' : v).trim();
  if (/^\d+$/.test(s)) return GENRE_NAMES[Number(s)] ? Number(s) : 0;
  return GENRE_ID_BY_NAME[s] || GENRE_ID_BY_NAME[s.toLowerCase()] || 0;
}

/* 推荐默认规则：电影先分动画/纪录片，再华语/外语下按类型分；剧集按来源地区分，综艺/纪录片/儿童/动画优先。
   已有用户自定义规则不会被覆盖，设置页可「恢复推荐规则」后保存。 */
const DEFAULT_CATEGORY_YAML = [
  '# 二级分类规则：从上到下顺序匹配，第一条命中的生效；目录不存在时自动创建',
  '# 字段：mediaType=movie|tv（或 type）、genre=TMDB 类型名称/编号、country=国家代码/中文名、',
  '#       language=原语言（或 lang）、year=年份范围；同字段多值用 | 分隔（任一命中），不同字段须同时满足',
  '# 示例（想按年代分就把下面一行去掉 # 并放到靠前位置）：',
  '# - match: mediaType=movie, year=-1979',
  '#   category: 电影/经典电影',
  '# —— 电影：纪录片 / 动画 ——',
  '- match: mediaType=movie, genre=纪录片',
  '  category: 电影/纪录片',
  '- match: mediaType=movie, genre=动画, language=zh',
  '  category: 电影/动画电影/国漫',
  '- match: mediaType=movie, genre=动画, country=CN|HK|TW',
  '  category: 电影/动画电影/国漫',
  '- match: mediaType=movie, genre=动画, language=ja',
  '  category: 电影/动画电影/日漫',
  '- match: mediaType=movie, genre=动画, country=JP',
  '  category: 电影/动画电影/日漫',
  '- match: mediaType=movie, genre=动画',
  '  category: 电影/动画电影/其它动画',
  '# —— 电影：华语（原语言中文）按类型分 ——',
  '- match: mediaType=movie, language=zh, genre=动作|冒险',
  '  category: 电影/华语电影/动作',
  '- match: mediaType=movie, language=zh, genre=喜剧',
  '  category: 电影/华语电影/喜剧',
  '- match: mediaType=movie, language=zh, genre=爱情',
  '  category: 电影/华语电影/爱情',
  '- match: mediaType=movie, language=zh, genre=科幻|奇幻',
  '  category: 电影/华语电影/科幻奇幻',
  '- match: mediaType=movie, language=zh, genre=犯罪|悬疑|惊悚|恐怖',
  '  category: 电影/华语电影/犯罪悬疑',
  '- match: mediaType=movie, language=zh, genre=战争|历史',
  '  category: 电影/华语电影/战争历史',
  '- match: mediaType=movie, language=zh, genre=剧情|家庭',
  '  category: 电影/华语电影/剧情',
  '- match: mediaType=movie, language=zh',
  '  category: 电影/华语电影/其它类型',
  '- match: mediaType=movie, country=CN|HK|TW',
  '  category: 电影/华语电影/其它类型',
  '# —— 电影：外语按类型分 ——',
  '- match: mediaType=movie, genre=动作|冒险',
  '  category: 电影/外语电影/动作',
  '- match: mediaType=movie, genre=喜剧',
  '  category: 电影/外语电影/喜剧',
  '- match: mediaType=movie, genre=爱情',
  '  category: 电影/外语电影/爱情',
  '- match: mediaType=movie, genre=科幻|奇幻',
  '  category: 电影/外语电影/科幻奇幻',
  '- match: mediaType=movie, genre=犯罪|悬疑|惊悚|恐怖',
  '  category: 电影/外语电影/犯罪悬疑',
  '- match: mediaType=movie, genre=战争|历史',
  '  category: 电影/外语电影/战争历史',
  '- match: mediaType=movie, genre=剧情|家庭',
  '  category: 电影/外语电影/剧情',
  '- match: mediaType=movie',
  '  category: 电影/外语电影/其它类型',
  '# —— 剧集：纪录片 / 新闻 / 综艺 / 儿童 / 动画 ——',
  '- match: mediaType=tv, genre=纪录片',
  '  category: 电视剧/纪录片',
  '- match: mediaType=tv, genre=新闻',
  '  category: 电视剧/新闻',
  '- match: mediaType=tv, genre=真人秀|脱口秀',
  '  category: 电视剧/综艺',
  '- match: mediaType=tv, genre=儿童',
  '  category: 电视剧/儿童',
  '- match: mediaType=tv, genre=动画, language=zh',
  '  category: 电视剧/国漫',
  '- match: mediaType=tv, genre=动画, country=CN|HK|TW',
  '  category: 电视剧/国漫',
  '- match: mediaType=tv, genre=动画, language=ja',
  '  category: 电视剧/日番',
  '- match: mediaType=tv, genre=动画, country=JP',
  '  category: 电视剧/日番',
  '- match: mediaType=tv, genre=动画',
  '  category: 电视剧/其它动画',
  '# —— 剧集：国产按类型分 ——',
  '- match: mediaType=tv, language=zh, genre=动作冒险',
  '  category: 电视剧/国产剧/动作冒险',
  '- match: mediaType=tv, language=zh, genre=科幻奇幻',
  '  category: 电视剧/国产剧/科幻奇幻',
  '- match: mediaType=tv, language=zh, genre=犯罪|悬疑|惊悚',
  '  category: 电视剧/国产剧/犯罪悬疑',
  '- match: mediaType=tv, language=zh, genre=喜剧',
  '  category: 电视剧/国产剧/喜剧',
  '- match: mediaType=tv, language=zh, genre=剧情|家庭|肥皂剧',
  '  category: 电视剧/国产剧/剧情',
  '- match: mediaType=tv, language=zh',
  '  category: 电视剧/国产剧/其它类型',
  '- match: mediaType=tv, country=CN|HK|TW',
  '  category: 电视剧/国产剧/其它类型',
  '# —— 剧集：日韩 / 欧美 / 其它地区 ——',
  '- match: mediaType=tv, language=ja',
  '  category: 电视剧/日韩剧/日剧',
  '- match: mediaType=tv, country=JP',
  '  category: 电视剧/日韩剧/日剧',
  '- match: mediaType=tv, language=ko',
  '  category: 电视剧/日韩剧/韩剧',
  '- match: mediaType=tv, country=KR',
  '  category: 电视剧/日韩剧/韩剧',
  '- match: mediaType=tv, language=en',
  '  category: 电视剧/欧美剧',
  '- match: mediaType=tv, country=US|GB|CA|AU|NZ',
  '  category: 电视剧/欧美剧',
  '- match: mediaType=tv, language=fr|de|es|it|ru|nl|sv|no|da|fi|pl',
  '  category: 电视剧/欧美剧/欧洲剧',
  '- match: mediaType=tv, country=FR|DE|ES|IT|RU|NL|SE|NO|DK|FI|PL|UA',
  '  category: 电视剧/欧美剧/欧洲剧',
  '- match: mediaType=tv, language=th',
  '  category: 电视剧/泰剧',
  '- match: mediaType=tv, country=TH',
  '  category: 电视剧/泰剧',
  '- match: mediaType=tv, language=hi',
  '  category: 电视剧/印度剧',
  '- match: mediaType=tv, country=IN',
  '  category: 电视剧/印度剧',
  '- match: mediaType=tv',
  '  category: 电视剧/其它',
  '# —— 兜底：以上都没命中 ——',
  '- category: 其它/未分类'
].join('\n');

const FIELD_ALIASES = {
  type: 'mediaType', mediatype: 'mediaType', media_type: 'mediaType',
  genre: 'genre', genres: 'genre',
  country: 'country', countries: 'country', origin_country: 'country', origincountry: 'country',
  lang: 'language', language: 'language', original_language: 'language', originallanguage: 'language',
  year: 'year', years: 'year'
};
const FIELD_LABEL = { mediaType: 'mediaType', genre: 'genre', country: 'country', language: 'language', year: 'year' };

function stripComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}
const unquote = s => String(s || '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
const splitValues = s => String(s || '').split(/[|、]/).map(x => unquote(x)).filter(Boolean);

function parseYearValue(raw, lineNo) {
  const s = String(raw || '').trim().replace(/\s+/g, '');
  let m = /^(>=|<=|>|<)(\d{4})$/.exec(s);
  if (m) {
    const y = Number(m[2]);
    if (m[1] === '>=') return { min: y, max: null };
    if (m[1] === '>') return { min: y + 1, max: null };
    if (m[1] === '<=') return { min: null, max: y };
    return { min: null, max: y - 1 };
  }
  m = /^(\d{4})-(\d{4})$/.exec(s);
  if (m) {
    const min = Number(m[1]), max = Number(m[2]);
    if (min > max) throw new Error('分类 YAML 第 ' + lineNo + ' 行 year 范围不对：' + raw + '（起始年份不能大于结束年份）');
    return { min, max };
  }
  m = /^(\d{4})-$/.exec(s);
  if (m) return { min: Number(m[1]), max: null };
  m = /^-(\d{4})$/.exec(s);
  if (m) return { min: null, max: Number(m[1]) };
  m = /^(\d{4})$/.exec(s);
  if (m) return { min: Number(m[1]), max: Number(m[1]) };
  throw new Error('分类 YAML 第 ' + lineNo + ' 行 year 格式不对：' + raw + '（如 2024、2020-2029、2020-、-1999、>=2020）');
}

function applyCondition(rule, rawKey, rawValue, lineNo) {
  const key = FIELD_ALIASES[String(rawKey || '').trim().toLowerCase()];
  if (!key) {
    throw new Error('分类 YAML 第 ' + lineNo + ' 行未知条件：' + rawKey
      + '（只支持 mediaType/type、genre、country、language/lang、year）');
  }
  if (rule._seen.has(key)) throw new Error('分类 YAML 第 ' + lineNo + ' 行条件重复：' + FIELD_LABEL[key] + '（多值用 | 分隔，如 genre=动作|喜剧）');
  rule._seen.add(key);
  const value = unquote(rawValue);
  if (!value) throw new Error('分类 YAML 第 ' + lineNo + ' 行 ' + FIELD_LABEL[key] + ' 不能为空');
  if (key === 'mediaType') {
    const list = splitValues(value).map(v => {
      const s = v.toLowerCase();
      if (s === 'movie' || v === '电影') return 'movie';
      if (s === 'tv' || v === '剧集' || v === '电视剧') return 'tv';
      throw new Error('分类 YAML 第 ' + lineNo + ' 行 mediaType 只能是 movie/tv（或 电影/剧集）：' + v);
    });
    rule.match.mediaType = [...new Set(list)];
  } else if (key === 'genre') {
    const ids = splitValues(value).map(v => {
      const id = genreIdOf(v);
      if (!id) throw new Error('分类 YAML 第 ' + lineNo + ' 行 genre 不认识：' + v
        + '（填 TMDB 类型名称或编号，如 动作/28、喜剧/35、动画/16、纪录片/99、真人秀/10764）');
      return id;
    });
    rule.match.genreIds = [...new Set(ids)];
  } else if (key === 'country') {
    const codes = splitValues(value).map(v => {
      const code = countryCodeOf(v);
      if (!code) throw new Error('分类 YAML 第 ' + lineNo + ' 行 country 不认识：' + v
        + '（填国家代码或中文名，如 CN/中国、US/美国、JP/日本、KR/韩国、HK/中国香港）');
      return code;
    });
    rule.match.countries = [...new Set(codes)];
  } else if (key === 'language') {
    const langs = splitValues(value).map(v => {
      const lang = normalizeLanguage(v);
      if (!/^[a-z]{2,3}$/.test(lang)) throw new Error('分类 YAML 第 ' + lineNo + ' 行 language 格式不对：' + v + '（如 zh/en/ja/ko，或中文/英语/日语）');
      return lang;
    });
    rule.match.languages = [...new Set(langs)];
  } else if (key === 'year') {
    rule.match.year = parseYearValue(value, lineNo);
  }
}

function validateCategory(raw, lineNo) {
  const category = unquote(raw).replace(/^\/+|\/+$/g, '');
  if (!category) throw new Error('分类 YAML 第 ' + lineNo + ' 行 category 不能为空');
  const parts = category.split('/').map(x => x.trim());
  if (parts.length > 4) throw new Error('分类 YAML 第 ' + lineNo + ' 行 category 最多 4 层目录：' + category);
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[\\:*?"<>|]/.test(part) || part.length > 40) {
      throw new Error('分类 YAML 第 ' + lineNo + ' 行 category 不合法：' + category + '（每层是目录名，用 / 分层，不能含 \\ : * ? " < > |）');
    }
  }
  return parts.join('/');
}

/**
 * 解析分类 YAML。返回 [{ name, match:{mediaType,genreIds,countries,languages,year}, category, line }]
 * match 为空对象 = 兜底规则（全部命中）。旧字段 type/lang/genre 在 match 上保留首值兼容。
 */
function parseCategoryYaml(text) {
  const rules = [];
  let cur = null;
  let inMatchBlock = false;
  const lines = String(text || '').split(/\r?\n/);
  const newRule = lineNo => {
    const rule = { name: '', match: {}, category: '', line: lineNo, _seen: new Set() };
    rules.push(rule);
    return rule;
  };
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const rawLine = stripComment(lines[i]);
    if (!rawLine.trim()) continue;
    const indent = (/^\s*/.exec(rawLine) || [''])[0].length;
    let line = rawLine.trim();
    const isItem = /^-\s+/.test(line) || line === '-';
    if (isItem) {
      cur = newRule(lineNo);
      inMatchBlock = false;
      line = line.replace(/^-\s*/, '');
      if (!line) continue;
    }
    if (!cur) throw new Error('分类 YAML 第 ' + lineNo + ' 行无法识别：' + line.slice(0, 60) + '（每条规则以 - 开头）');

    let m;
    if ((m = /^name\s*:\s*(.*)$/i.exec(line))) {
      cur.name = unquote(m[1]).slice(0, 60);
      inMatchBlock = false;
    } else if ((m = /^match\s*:\s*(.*)$/i.exec(line))) {
      const rest = m[1].trim();
      inMatchBlock = !rest;
      if (rest) {
        // 内联条件：type=movie, genre=动画|16（逗号分条件，| 分多值）
        for (const part of rest.split(',').map(s => s.trim()).filter(Boolean)) {
          const kv = /^([A-Za-z_]+)\s*=\s*(.+)$/.exec(part);
          if (!kv) throw new Error('分类 YAML 第 ' + lineNo + ' 行 match 格式不对：' + part + '（如 mediaType=movie, genre=动画）');
          applyCondition(cur, kv[1], kv[2], lineNo);
        }
      }
    } else if ((m = /^category\s*:\s*(.*)$/i.exec(line))) {
      cur.category = validateCategory(m[1], lineNo);
      cur.categoryLine = lineNo;
      inMatchBlock = false;
    } else if (inMatchBlock && indent > 0 && (m = /^([A-Za-z_]+)\s*:\s*(.+)$/.exec(line))) {
      // 多行 match 块：genre: 动画, 喜剧（逗号或 | 都表示任一）
      const value = m[2].replace(/,/g, '|');
      applyCondition(cur, m[1], value, lineNo);
    } else {
      throw new Error('分类 YAML 第 ' + lineNo + ' 行无法识别：' + line.slice(0, 60)
        + '（支持 - match: …、match: 多行条件、category: 目录、name: 规则名）');
    }
  }
  if (!rules.length) throw new Error('分类 YAML 至少要有一条规则');
  for (const r of rules) {
    if (!r.category) throw new Error('分类 YAML 第 ' + r.line + ' 行的规则缺少 category（目标目录）');
    // 旧字段兼容（首值）
    if (r.match.mediaType) r.match.type = r.match.mediaType[0];
    if (r.match.languages) r.match.lang = r.match.languages[0];
    if (r.match.genreIds) r.match.genre = r.match.genreIds[0];
    delete r._seen;
  }
  return rules;
}

/** 影片的分类判定要素（TMDB 口径） */
function titleFacts(title) {
  const t = title || {};
  const extra = t.extra || {};
  const genreIds = new Set();
  for (const id of extra.genreIds || []) if (Number(id)) genreIds.add(Number(id));
  for (const g of t.genres || []) {
    if (g && Number(g.id)) genreIds.add(Number(g.id));
    const byName = g && genreIdOf(g.name);
    if (byName) genreIds.add(byName);
  }
  const countries = new Set();
  for (const c of extra.countryCodes || []) { const code = countryCodeOf(c); if (code) countries.add(code); }
  for (const c of extra.countries || []) { const code = countryCodeOf(c); if (code) countries.add(code); }
  let year = Number(t.year) || null;
  if (!year && extra.releaseDate) year = Number(String(extra.releaseDate).slice(0, 4)) || null;
  return {
    mediaType: t.mediaType || '',
    genreIds: [...genreIds],
    genreNames: [...genreIds].map(id => GENRE_NAMES[id]).filter(Boolean),
    countries: [...countries],
    countryNames: [...countries].map(c => COUNTRY_NAMES[c] || c),
    language: normalizeLanguage(extra.originalLanguage || ''),
    year
  };
}

function ruleMatches(rule, facts) {
  const m = (rule && rule.match) || {};
  if (m.mediaType && !m.mediaType.includes(facts.mediaType)) return false;
  if (m.genreIds && !m.genreIds.some(id => facts.genreIds.includes(id))) return false;
  if (m.countries && !m.countries.some(c => facts.countries.includes(c))) return false;
  if (m.languages && !m.languages.includes(facts.language)) return false;
  if (m.year) {
    if (!facts.year) return false;
    if (m.year.min != null && facts.year < m.year.min) return false;
    if (m.year.max != null && facts.year > m.year.max) return false;
  }
  return true;
}

/** 顺序匹配：返回 { parts, category, rule, index, facts } 或 null（无规则命中） */
function matchCategory(title, rules) {
  const facts = titleFacts(title);
  const list = Array.isArray(rules) ? rules : [];
  for (let i = 0; i < list.length; i++) {
    if (ruleMatches(list[i], facts)) {
      return { parts: list[i].category.split('/'), category: list[i].category, rule: list[i], index: i, facts };
    }
  }
  return null;
}

/* 设置页「预览匹配示例」用的样例片（覆盖电影/剧集主要分支） */
const CATEGORY_SAMPLES = [
  { label: '华语动作电影', title: { mediaType: 'movie', year: 2024, genres: [{ id: 28, name: '动作' }], extra: { genreIds: [28], originalLanguage: 'zh', countryCodes: ['CN'] } } },
  { label: '华语喜剧电影', title: { mediaType: 'movie', year: 2023, genres: [{ id: 35, name: '喜剧' }], extra: { genreIds: [35], originalLanguage: 'zh', countryCodes: ['CN'] } } },
  { label: '美国科幻电影', title: { mediaType: 'movie', year: 2024, genres: [{ id: 878, name: '科幻' }], extra: { genreIds: [878], originalLanguage: 'en', countryCodes: ['US'] } } },
  { label: '日本动画电影', title: { mediaType: 'movie', year: 2023, genres: [{ id: 16, name: '动画' }], extra: { genreIds: [16], originalLanguage: 'ja', countryCodes: ['JP'] } } },
  { label: '国产动画电影', title: { mediaType: 'movie', year: 2025, genres: [{ id: 16, name: '动画' }], extra: { genreIds: [16], originalLanguage: 'zh', countryCodes: ['CN'] } } },
  { label: '纪录电影', title: { mediaType: 'movie', year: 2022, genres: [{ id: 99, name: '纪录片' }], extra: { genreIds: [99], originalLanguage: 'en', countryCodes: ['GB'] } } },
  { label: '国产剧情剧', title: { mediaType: 'tv', year: 2024, genres: [{ id: 18, name: '剧情' }], extra: { genreIds: [18], originalLanguage: 'zh', countryCodes: ['CN'] } } },
  { label: '国产悬疑剧', title: { mediaType: 'tv', year: 2024, genres: [{ id: 9648, name: '悬疑' }], extra: { genreIds: [9648], originalLanguage: 'zh', countryCodes: ['CN'] } } },
  { label: '韩剧', title: { mediaType: 'tv', year: 2024, genres: [{ id: 18, name: '剧情' }], extra: { genreIds: [18], originalLanguage: 'ko', countryCodes: ['KR'] } } },
  { label: '日剧', title: { mediaType: 'tv', year: 2023, genres: [{ id: 18, name: '剧情' }], extra: { genreIds: [18], originalLanguage: 'ja', countryCodes: ['JP'] } } },
  { label: '美剧', title: { mediaType: 'tv', year: 2024, genres: [{ id: 18, name: '剧情' }], extra: { genreIds: [18], originalLanguage: 'en', countryCodes: ['US'] } } },
  { label: '日番', title: { mediaType: 'tv', year: 2024, genres: [{ id: 16, name: '动画' }], extra: { genreIds: [16], originalLanguage: 'ja', countryCodes: ['JP'] } } },
  { label: '国漫', title: { mediaType: 'tv', year: 2024, genres: [{ id: 16, name: '动画' }], extra: { genreIds: [16], originalLanguage: 'zh', countryCodes: ['CN'] } } },
  { label: '真人秀综艺', title: { mediaType: 'tv', year: 2024, genres: [{ id: 10764, name: '真人秀' }], extra: { genreIds: [10764], originalLanguage: 'zh', countryCodes: ['CN'] } } },
  { label: '纪录片剧集', title: { mediaType: 'tv', year: 2023, genres: [{ id: 99, name: '纪录片' }], extra: { genreIds: [99], originalLanguage: 'en', countryCodes: ['US'] } } },
  { label: '儿童剧', title: { mediaType: 'tv', year: 2024, genres: [{ id: 10762, name: '儿童' }], extra: { genreIds: [10762], originalLanguage: 'en', countryCodes: ['US'] } } },
  { label: '泰剧', title: { mediaType: 'tv', year: 2024, genres: [{ id: 18, name: '剧情' }], extra: { genreIds: [18], originalLanguage: 'th', countryCodes: ['TH'] } } }
];

/** 用给定 YAML 预览样例匹配（设置页用）：解析失败抛带行号的错误 */
function previewCategoryYaml(text) {
  const rules = parseCategoryYaml(text);
  const samples = CATEGORY_SAMPLES.map(s => {
    const hit = matchCategory(s.title, rules);
    return {
      label: s.label,
      category: hit ? hit.category : '（无规则命中，走内置兜底）',
      ruleName: hit && hit.rule.name ? hit.rule.name : '',
      ruleIndex: hit ? hit.index + 1 : 0
    };
  });
  const dirs = [...new Set(rules.map(r => r.category))];
  return { ruleCount: rules.length, dirs, samples };
}

module.exports = {
  GENRE_NAMES, COUNTRY_NAMES, DEFAULT_CATEGORY_YAML, CATEGORY_SAMPLES,
  parseCategoryYaml, titleFacts, ruleMatches, matchCategory, previewCategoryYaml,
  normalizeLanguage, countryCodeOf, genreIdOf
};
