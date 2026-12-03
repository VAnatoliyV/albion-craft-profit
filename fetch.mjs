// «Мини-сервер» Albion Craft Profit: собирает цены с Albion Online Data Project
// и складывает компактный снимок в data.json. Запускается GitHub Actions по расписанию.
// Требует Node 18+ (глобальный fetch). Зависимостей нет.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve as pathResolve, join as pathJoin } from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── Дневной бонус производства ─────────────────────────────────────────────
// Игра его наружу не отдаёт, и сборщик цен Albion Online Data Project тоже: он
// читает только ордера, историю сделок и курс золота. Единственные, кто пишет
// его каждый сброс, — AO-SAGE (ao-sage.com), там своё приложение-компаньон.
// Публичного API у них нет, но страница «Today» подтягивает данные обычным
// JSON-ом, и мы берём его раз в прогон, то есть не чаще раза в 15 минут.
//
// Из браузера так нельзя: на этом адресе нет заголовка CORS. Поэтому запрос
// живёт здесь, в сборке, а сайт читает готовое поле из своего data.json.
//
// Адрес внутренний, а не обещанный API, и может пропасть при их обновлении.
// Любая осечка — молча возвращаем null: на сайте останется ручной выбор.
// С 2026-10-14 голый __data.json у них отвечает 404, нужен этот параметр.
const SAGE_URL = 'https://ao-sage.com/today/__data.json?x-sveltekit-invalidated=11';
// Главный путь с 2026-10-18: Cloudflare на ao-sage не пускает облака (и нас
// из Actions, и наш сервер), поэтому ao-sage сам присылает бонус вебхуком на
// наш сервер, а тот отдаёт последнее уведомление как есть:
// {"event":"bonus.published","date":"2026-10-18","region":"europe","bonuses":[{"category":"bag","pct":10},...]}
const BONUS_HOOK = 'https://129-80-180-213.sslip.io/bonus.json';
// Запасной путь: наш сервер в Oracle отдаёт тот же ответ ao-sage как есть
// (и последний удачный, если ao-sage закроется и для него).
const SAGE_MIRROR = 'https://129-80-180-213.sslip.io/sage.json';
// Cloudflare на ao-sage режет запросы без браузерного User-Agent (403 с 2026-10-07)
const SAGE_HEADERS = {
  'accept': 'application/json',
  'accept-language': 'en-US,en;q=0.9',
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
};
// Пять линий переработки у них названы сырьём (ore, hide...), у нас это цепочки.
const SAGE_CHAIN = new Set(['ore','hide','fiber','wood','rock']);

// Формат SvelteKit: дерево, где КАЖДОЕ число — индекс в общем массиве, а
// значение из массива уже окончательное. Разыменовывать его второй раз нельзя,
// иначе tier:10 превращается в ссылку на десятый элемент и уходит в цикл.
function sageHydrate(pool, node){
  const walk = i => {
    const v = pool[i];
    if(Array.isArray(v)) return v.map(walk);
    if(v && typeof v === 'object'){ const o={}; for(const k in v) o[k]=walk(v[k]); return o; }
    return v;
  };
  return walk(node);
}

// Ключи категорий у них и у нас совпадают почти везде, но не всюду: прилетело
// "tools", а у нас категория называется "tool", и второй бонус дня молча потерялся.
// Сверено по всему их архиву — 1716 записей, 38 различных категорий. Расходятся ровно
// три: tools/tool, food/meal и gatherergear/gatherer; остальные 35 (всё оружие, вся
// броня, сумки, плащи, зелья, пять линий переработки) сходятся точно.
// Порядок проб: как есть → псевдоним → без -s → с -s. Что не легло — возвращаем
// отдельным списком, чтобы сайт честно сказал «подставлен частично», а не делал вид,
// что всё на месте.
const SAGE_ALIAS = { tools:'tool', food:'meal', foods:'meal', gatherergear:'gatherer',
  mounts:'mount', potions:'potion', meals:'meal', capes:'cape', bags:'bag' };
function sageMap(cat, valid){
  if(SAGE_CHAIN.has(cat)) return 'chain:'+cat;
  const tries = [cat, SAGE_ALIAS[cat], cat.replace(/s$/,''), cat+'s'];
  for(const t of tries) if(t && valid.has(t)) return t;
  return null;
}

export function sageParse(raw, today, valid){
  const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const node = (j.nodes||[]).find(n => n && n.data && JSON.stringify(n.data).includes('entries'));
  if(!node) return null;
  const pool = node.data;
  const root = pool[0];
  if(!root || root.day == null) return null;
  const day = sageHydrate(pool, root.day);
  if(!day || day.region !== 'europe') return null;      // сайт считает по Европе
  if(day.status !== 'published') return null;           // черновики не берём
  if(today && day.date !== today) return null;          // вчерашний бонус хуже, чем никакого
  const c = [], miss = [];
  for(const e of day.entries||[]){
    if(!e || e.isHidden || !e.category) continue;
    const pct = Number(e.tier);
    if(!(pct === 10 || pct === 20)) continue;           // в игре бывает только так
    const k = sageMap(e.category, valid || new Set());
    if(!k){ miss.push(e.category); continue; }
    if(!c.some(x => x.k === k)) c.push({ k, v: pct/100 });
  }
  if(!c.length && !miss.length) return null;
  const out = { d: day.date, c, src: 'ao-sage' };
  if(miss.length) out.miss = miss;
  return out;
}

// Разбор уведомления вебхука ao-sage (см. BONUS_HOOK). Правила те же, что у
// sageParse: только свой сервер игры (region), только сегодняшний день, только 10 и 20%.
// С 3.12.2026 вебхук присылает бонус всех трёх серверов, наш сервер хранит
// каждый отдельно: /bonus.json?region=americas|asia (без region — Европа).
export function hookParse(raw, today, valid, region='europe'){
  const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if(!j || j.region !== region || !Array.isArray(j.bonuses)) return null;
  if(today && j.date !== today) return null;
  const c = [], miss = [];
  for(const e of j.bonuses){
    if(!e || !e.category) continue;
    const pct = Number(e.pct ?? e.tier);
    if(!(pct === 10 || pct === 20)) continue;
    const k = sageMap(e.category, valid || new Set());
    if(!k){ miss.push(e.category); continue; }
    if(!c.some(x => x.k === k)) c.push({ k, v: pct/100 });
  }
  if(!c.length && !miss.length) return null;
  const out = { d: j.date, c, src: 'ao-sage' };
  if(miss.length) out.miss = miss;
  return out;
}

// Сутки бонуса начинаются вместе с обслуживанием сервера: Европа и Америка — в
// 10:00 UTC, Азия — в 23:00 UTC накануне (день «3 декабря» идёт с 2-го 23:00 до 3-го 23:00).
export const BONUS_RESET_H = { europe: 10, americas: 10, asia: -1 };
export const bonusDay = (now=Date.now(), region='europe') =>
  new Date(now - (BONUS_RESET_H[region] ?? 10)*3600*1000).toISOString().slice(0,10);

async function sageGet(url){
  const ctrl = new AbortController();
  const kill = setTimeout(()=>ctrl.abort(), 15000);
  try{
    const r = await fetch(url, { signal: ctrl.signal, headers: SAGE_HEADERS });
    if(!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.text();
  }finally{ clearTimeout(kill); }
}

async function fetchDailyBonus(items, region='europe'){
  // чем считаем «нашей» категорию: всё, что реально встречается в предметах,
  // плюс зелья с едой и пять линий переработки
  const valid = new Set([...(items.items||[]).map(i=>i.cat), 'potion','meal']);
  // страница ao-sage и её зеркало — только Европа; у Америки и Азии только вебхук
  const srcs = region === 'europe'
    ? [['вебхук ao-sage', BONUS_HOOK, hookParse], ['ao-sage', SAGE_URL, sageParse], ['наш сервер', SAGE_MIRROR, sageParse]]
    : [['вебхук ao-sage', BONUS_HOOK + '?region=' + region, hookParse]];
  for(const [name, url, parse] of srcs){
    try{
      const got = parse(await sageGet(url), bonusDay(Date.now(), region), valid, region);
      if(!got){ console.log(`дневной бонус (${name}): в ответе нет сегодняшнего опубликованного дня`); continue; }
      console.log(`дневной бонус ${got.d} (${name}): ${got.c.map(x=>x.k+' +'+Math.round(x.v*100)).join(', ')||'ничего не легло'}`);
      if(got.miss) console.log(`  не совпало с нашими категориями: ${got.miss.join(', ')}`);
      return got;
    }catch(e){
      console.log(`дневной бонус (${name}) не получен: ${e.message}`);
    }
  }
  console.log('дневной бонус: оставляем ручной выбор');
  return null;
}

// ─── Сервер игры ────────────────────────────────────────────────────────────
// Один прогон — один сервер: REGION=europe (по умолчанию), americas или asia.
// У каждого сервера свой хост API и свой лимит запросов, поэтому в Actions три
// сбора идут параллельно отдельными задачами и друг другу не мешают.
// Европа пишет в прежние data.json / data-stats.json, чтобы сайт и Albion
// Journal, которые их уже читают, ничего не заметили.
const REGIONS = {
  europe:   { host: 'europe.albion-online-data.com', suffix: '' },
  americas: { host: 'west.albion-online-data.com',   suffix: '-americas' },
  asia:     { host: 'east.albion-online-data.com',   suffix: '-asia' },
};
const REGION = (process.env.REGION || 'europe').trim().toLowerCase();
if(!REGIONS[REGION]){
  console.error(`Неизвестный REGION="${REGION}", допустимо: ${Object.keys(REGIONS).join(', ')}`);
  process.exit(2);
}
const { host: API_HOST, suffix: OUT_SUFFIX } = REGIONS[REGION];
const API = `https://${API_HOST}/api/v2/stats`;
// Куда писать снимок. По умолчанию — рядом с fetch.mjs (как в Actions); на
// нашем сервере checkout только для чтения, и там задают OUT_DIR.
const OUT_DIR = pathResolve(process.env.OUT_DIR || fileURLToPath(new URL('.', import.meta.url)));
const DATA_FILE = `data${OUT_SUFFIX}.json`, STATS_FILE = `data-stats${OUT_SUFFIX}.json`;
const CITIES = ['Martlock','Bridgewatch','Lymhurst','Fort Sterling','Thetford','Caerleon','Brecilien'];
const CITY_IDX = Object.fromEntries(CITIES.map((c,i)=>[c,i]));
const HIST_DAYS = 7;
// API и так отдаёт 30 суточных точек — раньше мы выбрасывали всё старше недели.
// Теперь считаем по ним «обычную цену» предмета: медиану, которую всплеск не сдвигает.
const BASE_DAYS = 30;
// Окно «стабильности»: за сколько последних суток мы храним ход цены, чтобы сайт мог
// сказать «прибыльно 18 дней из 21», а не только «прибыльно прямо сейчас».
const TREND_DAYS = 21;
// Меньше этого числа дней с торгами ряд не сохраняем: на трёх точках «стабильность»
// — это не вывод, а совпадение, и место в снимке она занимает зря.
const TREND_MIN_DAYS = 5;
const PRICE_BATCH = 80;
const HIST_BATCH = 25;
const DELAY_MS = 120;
const RETRIES = 5;
const CONCURRENCY = 2;
// Лимиты Albion Online Data Project из их документации: 180 запросов в минуту
// и 300 за 5 минут. Берём с запасом — сбор идёт чуть дольше, зато без отказов.
const RL_PER_MIN = 165;
const RL_PER_5MIN = 285;

// Ниже этих чисел снимок считаем браком и не пишем (см. конец main).
const MIN_DATA = {
  europe:   { bm: 200, mats: 50 },
  americas: { bm: 200, mats: 50 },
  asia:     { bm: 200, mats: 50 },
};
// Одна проверка на всё: и для только что собранного снимка, и для готового,
// который Actions забирают с нашего сервера (режим --check). Возвращает текст
// причины или null, если снимок годный.
function tooLittle(bm, mats){
  const min = MIN_DATA[REGION];
  if(bm < min.bm || mats < min.mats)
    return `слишком мало данных (${REGION}: ЧР ${bm} < ${min.bm} или материалов ${mats} < ${min.mats})`;
  return null;
}

const sleep = ms => new Promise(r=>setTimeout(r,ms));
const chunks = (a,n) => { const o=[]; for(let i=0;i<a.length;i+=n) o.push(a.slice(i,i+n)); return o; };
const minutes = iso => Math.round(new Date(iso+'Z').getTime()/6e4); // epoch-минуты
const nowMin = () => Math.round(Date.now()/6e4);
const dayIdx = iso => Math.floor(new Date(iso+'Z').getTime()/864e5);  // номер суток от эпохи
const todayIdx = () => Math.floor(Date.now()/864e5);

// Копилка «предмет → сутки → цены». Цены по городам за один день потом сворачиваем
// в медиану: один город с задранным ордером не должен решать за всё королевство.
function pushDay(map, id, day, price){
  if(!(price>0)) return;
  const byDay = map.get(id) || map.set(id, new Map()).get(id);
  (byDay.get(day) || byDay.set(day, []).get(day)).push(price);
}
// «Обычная цена за месяц» — медиана суточных медиан за BASE_DAYS. Считается из тех же
// точек, что и тренд, поэтому не стоит ни одного лишнего запроса к API. Нужна там же,
// где и для предметов: отличить живую цену от одинокого задранного ордера.
function baseFrom(byDay){
  if(!byDay) return null;
  const last = todayIdx(); const arr = [];
  for(let i=0;i<BASE_DAYS;i++){
    const a = byDay.get(last - i); if(!a || !a.length) continue;
    const srt = [...a].sort((x,y)=>x-y);
    arr.push(srt[Math.floor(srt.length/2)]);
  }
  if(arr.length < 3) return null;                  // на двух точках медиана ничего не стоит
  arr.sort((a,b)=>a-b);
  return [Math.round(arr[Math.floor(arr.length/2)]), arr.length];
}
// Ряд за TREND_DAYS суток в ПРОЦЕНТАХ от самого свежего дня с данными.
// Проценты, а не цены: числа втрое короче (снимок и так 4.5 МБ), а стабильность
// считается по ходу цены, не по её величине. 0 — в этот день торгов не было.
function trendSeries(byDay){
  if(!byDay) return null;
  const last = todayIdx();
  const vals = new Array(TREND_DAYS).fill(0);
  let base = 0, days = 0;
  for(let i=0;i<TREND_DAYS;i++){
    const arr = byDay.get(last - (TREND_DAYS-1-i));
    if(!arr || !arr.length) continue;
    arr.sort((a,b)=>a-b);
    vals[i] = arr[Math.floor(arr.length/2)];
    base = vals[i]; days++;                       // база — последний известный день
  }
  if(days < TREND_MIN_DAYS || !base) return null;
  return vals.map(v => v>0 ? Math.round(v/base*100) : 0);
}

let okCount=0, failCount=0, waitedMs=0;

// Собственный ограничитель: не даём себе выйти за лимиты API ни в минутном,
// ни в пятиминутном окне. Считаем каждую попытку, включая ретраи.
const rlHits = [];
async function rateGate(){
  for(;;){
    const now = Date.now();
    while(rlHits.length && now - rlHits[0] >= 300000) rlHits.shift();
    const in5 = rlHits.length;
    let inMin = 0;
    for(let i=rlHits.length-1; i>=0 && now-rlHits[i] < 60000; i--) inMin++;
    if(inMin < RL_PER_MIN && in5 < RL_PER_5MIN){ rlHits.push(now); return; }
    // ждём, пока освободится ближайший слот в переполненном окне
    let wait = 250;
    if(inMin >= RL_PER_MIN) wait = Math.max(wait, 60000 - (now - rlHits[rlHits.length-inMin]) + 50);
    if(in5   >= RL_PER_5MIN) wait = Math.max(wait, 300000 - (now - rlHits[0]) + 50);
    waitedMs += wait;
    await sleep(wait);
  }
}

// очередь с ограниченной параллельностью + прогресс в лог
async function runPool(jobs, label){
  let done=0;
  const queue=[...jobs];
  const workers = Array.from({length:CONCURRENCY}, async ()=>{
    while(queue.length){
      const job = queue.shift();
      await job();
      done++;
      if(done % 20 === 0 || done===jobs.length) console.log(`  ${label}: ${done}/${jobs.length}`);
      await sleep(DELAY_MS);
    }
  });
  await Promise.all(workers);
}

async function getJSON(url){
  for(let attempt=1; attempt<=RETRIES; attempt++){
    try{
      await rateGate();
      const ctl = new AbortController();
      const timer = setTimeout(()=>ctl.abort(), 60000);
      const r = await fetch(url, {signal: ctl.signal, headers:{'User-Agent':'albion-craft-profit-builder'}});
      clearTimeout(timer);
      if(r.status===429 || r.status===403 || r.status>=500){
        const e=new Error('HTTP '+r.status); e.rate=true; throw e;
      }
      if(!r.ok) throw new Error('HTTP '+r.status);
      okCount++;
      return await r.json();
    }catch(e){
      if(attempt===RETRIES){ failCount++; console.warn('FAIL', e.message, url.slice(0,110)); return null; }
      await sleep((e.rate ? 4000 : 1500) * attempt); // лимит запросов — ждём дольше
    }
  }
  return null;
}

async function main(){
  const items = JSON.parse(await readFile(new URL('./items.json', import.meta.url)));
  const itemIds = items.items.map(i=>i.id);
  const matIds = [
    ...Object.keys(items.resval), ...(items.rawIds||[]),
    ...(items.extraMatIds||[]), ...(items.stoneIds||[]), ...(items.arts||[]),
    ...(items.consMatIds||[]), // ингредиенты алхимии и кухни: травы, яйца, хлеб, экстракты
    ...(items.farmIds||[]),    // семена, детёныши и взрослые животные: нужны разделу «Острова»
  ];
  // Зелья и еда: чёрный рынок их не покупает (проверено: 1 мусорный ордер на 55 id),
  // поэтому им нужны только городские цены и объёмы — секции ЧР для них не запускаются.
  const consIds = (items.cons||[]).map(c=>c.id);
  // Журналы: и полные, и ПУСТЫЕ. Пустые тоже торгуются, и цена гуляет по городам
  // (T6 охотника: 4 292 в Лимхёрсте против 9 493 в Мартлоке) — фиксированной ценой
  // из справочника считать нельзя.
  const journalIds = items.journalIds || (()=>{
    const a=[]; for(const arch of ['WARRIOR','HUNTER','MAGE','TOOLMAKER'])
      for(const t of [4,5,6,7,8]) for(const s of ['EMPTY','FULL']) a.push(`T${t}_JOURNAL_${arch}_${s}`);
    return a;
  })();
  const refIds = (items.refining||[]).map(r=>r.id);

  const startedAt = Date.now();
  // t выставим в самом конце: сбор идёт несколько минут, и время старта делает снимок
  // на вид старше, чем он есть. Штамп ставим по факту готовности данных.

  const out = { t: 0, cities: CITIES, m:{}, c:{}, b:{}, h:{} };

  // 1) материалы, артефакты, полные журналы — обычное качество, все города
  const matAll = [...new Set([...matIds, ...journalIds])];
  console.log(`сервер ${REGION}: ${API_HOST}`);
  console.log(`materials/artifacts/journals: ${matAll.length} ids`);
  await runPool(chunks(matAll, PRICE_BATCH).map(ch => async ()=>{
    const d = await getJSON(`${API}/prices/${encodeURIComponent(ch.join(','))}.json?locations=${encodeURIComponent(CITIES.join(','))}&qualities=1`);
    for(const e of d||[]){
      const ci = CITY_IDX[e.city]; if(ci===undefined) continue;
      const sell = Math.round(e.sell_price_min||0), buy = Math.round(e.buy_price_max||0);
      if(!sell && !buy) continue;
      const rec = [sell, sell?minutes(e.sell_price_min_date):0];
      if(buy){ rec.push(buy, minutes(e.buy_price_max_date)); }
      (out.m[e.item_id] ||= {})[ci] = rec;
    }
  }), 'mats')

  // 2) цены предметов на городских рынках — все качества
  console.log(`item city prices: ${itemIds.length}+${consIds.length} ids`);
  await runPool(chunks([...itemIds, ...consIds], PRICE_BATCH).map(ch => async ()=>{
    const d = await getJSON(`${API}/prices/${encodeURIComponent(ch.join(','))}.json?locations=${encodeURIComponent(CITIES.join(','))}`);
    for(const e of d||[]){
      const ci = CITY_IDX[e.city]; if(ci===undefined) continue;
      const q = e.quality||1;
      const sell = Math.round(e.sell_price_min||0), buy = Math.round(e.buy_price_max||0);
      if(!sell && !buy) continue;
      const rec = [sell, sell?minutes(e.sell_price_min_date):0];
      if(buy){ rec.push(buy, minutes(e.buy_price_max_date)); }
      (((out.c[e.item_id] ||= {})[ci] ||= {}))[q] = rec;
    }
  }), 'city-prices')

  // 3) история чёрного рынка: средняя сделок и объём/день по качествам
  console.log(`black market history: ${itemIds.length} ids`);
  const cutoff = Date.now() - HIST_DAYS*864e5;
  // посуточный ход цены ЧР — из тех же ответов, лишних запросов не делаем
  const bmDays = new Map(), bmAnyDays = new Map();
  await runPool(chunks(itemIds, HIST_BATCH).map(ch => async ()=>{
    const d = await getJSON(`${API}/history/${encodeURIComponent(ch.join(','))}.json?locations=${encodeURIComponent('Black Market')}&time-scale=24`);
    for(const e of d||[]){
      const q = e.quality||1;
      let sum=0, cnt=0, vol=0, last=null;
      for(const p of e.data||[]){
        const t = new Date(p.timestamp+'Z').getTime();
        pushDay(q===1?bmDays:bmAnyDays, e.item_id, dayIdx(p.timestamp), p.avg_price);
        if(t < cutoff) continue;
        vol += p.item_count; sum += p.avg_price*p.item_count; cnt += p.item_count;
        if(!last || p.timestamp>last) last=p.timestamp;
      }
      // «обычная цена» за месяц и насколько она гуляет. Медиана и межквартильный
      // размах: всплеск в пару дней их почти не двигает, а ровную цену видно сразу.
      // СЧИТАЕМ ДО проверки на сделки этой недели. Иначе выходит ловушка: по качеству,
      // где торговля заглохла (например у клирики T5.2 «обычное» — последняя сделка
      // 10 дней назад, но до неё 20 дней и 993 штуки по ~61 400), запись выбрасывалась
      // целиком, месячная норма терялась, и задранный бай-ордер НПС в 138 930 шёл
      // в расчёт без всякой защиты — профит завышался вдвое.
      const baseCut = Date.now() - BASE_DAYS*864e5;
      const hist = (e.data||[]).filter(p=>new Date(p.timestamp+'Z').getTime()>=baseCut && p.avg_price>0)
                               .map(p=>p.avg_price).sort((a,b)=>a-b);
      let base=0, spread=0;
      if(hist.length){
        const at = f => hist[Math.min(hist.length-1, Math.max(0, Math.round(f*(hist.length-1))))];
        base = at(0.5);
        spread = base>0 ? Math.round((at(0.75)-at(0.25))/base*100) : 0;
      }
      if(!cnt && !hist.length) continue;   // за месяц вообще ни одной сделки — сохранять нечего
      // последняя суточная точка отдельно: средняя за неделю сильно врёт, когда цена ползёт
      let lastAvg = 0, lastT = 0;
      for(const p of e.data||[]){
        const t = new Date(p.timestamp+'Z').getTime();
        if(t < cutoff) continue;
        if(!lastT || t > lastT){ lastT = t; lastAvg = Math.round(p.avg_price); }
      }
      const rec = (out.b[e.item_id] ||= {q:{}, l:0});
      rec.q[q] = [cnt?Math.round(sum/cnt):0, Math.round(vol/HIST_DAYS*10)/10, lastAvg, lastT?Math.round(lastT/6e4):0,
                  Math.round(base), spread, hist.length];
      if(last){ const lm=minutes(last); if(lm>rec.l) rec.l=lm; }
    }
  }), 'bm-history')

  // 3b) ЖИВЫЕ БАЙ-ОРДЕРА ЧЁРНОГО РЫНКА — то, что реально заплатят прямо сейчас.
  // Это главная цена для канала «ЧР»: средняя сделок за 7 дней систематически
  // завышает выручку, а история к тому же отстаёт на 2-4 дня.
  console.log(`black market orders: ${itemIds.length} ids`);
  // Вторая сторона того же ответа: цены выставленных на ЧР ордеров на продажу. Это уже
  // не «сколько дадут сейчас», а «почём стоят в очереди те, кто ждёт». Крафтеры торгуют
  // именно так, и денег там заметно больше. Заполнено не по всем вещам: цена появляется
  // только когда кто-то открывал на ЧР список продаж. Отдельного запроса не стоит.
  out.bo = {}; out.ba = {};
  await runPool(chunks(itemIds, PRICE_BATCH).map(ch => async ()=>{
    const d = await getJSON(`${API}/prices/${encodeURIComponent(ch.join(','))}.json?locations=${encodeURIComponent('Black Market')}`);
    for(const e of d||[]){
      const q = e.quality||1;
      const buy = Math.round(e.buy_price_max||0);
      const ask = Math.round(e.sell_price_min||0);
      if(ask) (out.ba[e.item_id] ||= {})[q] = [ask, minutes(e.sell_price_min_date)];
      if(!buy) continue;
      (out.bo[e.item_id] ||= {})[q] = [buy, minutes(e.buy_price_max_date)];
    }
  }), 'bm-orders')

  // 4) объёмы продаж готовых ресурсов на городских рынках (вкладка «Переработка»)
  console.log(`refined resource volumes: ${refIds.length} ids`);
  await runPool(chunks(refIds, HIST_BATCH).map(ch => async ()=>{
    const d = await getJSON(`${API}/history/${encodeURIComponent(ch.join(','))}.json?locations=${encodeURIComponent(CITIES.join(','))}&time-scale=24`);
    for(const e of d||[]){
      const ci = CITY_IDX[e.location]; if(ci===undefined) continue;
      let vol=0;
      for(const p of e.data||[]){
        if(new Date(p.timestamp+'Z').getTime() < cutoff) continue;
        vol += p.item_count;
      }
      if(!vol) continue;
      const rec = (out.h[e.item_id] ||= {});
      rec[ci] = Math.round(((rec[ci]||0) + vol/HIST_DAYS)*10)/10;
    }
  }), 'ref-volumes')

  // 5) объёмы продаж предметов на городских рынках (межгородской флип, канал «город»)
  //    Здесь же — «обычная цена по королевству»: медиана суточных сделок за 30 дней по всем
  //    городам сразу. Нужна, чтобы отличать живой селл-ордер от троллевого: минимальный ордер
  //    сам по себе ничего не значит, когда реальные продавцы разобраны (сумка мастера в
  //    Бресильене висела по 799 991 при рынке 50 000 и давала «мне за день 57 млн» из воздуха).
  console.log(`city market volumes: ${itemIds.length}+${consIds.length} ids`);
  out.ch = {}; out.cb = {};
  const cityDays = new Map();          // посуточный ход городской цены, обычное качество
  await runPool(chunks([...itemIds, ...consIds], HIST_BATCH).map(ch => async ()=>{
    const d = await getJSON(`${API}/history/${encodeURIComponent(ch.join(','))}.json?locations=${encodeURIComponent(CITIES.join(','))}&time-scale=24`);
    const baseCut = Date.now() - BASE_DAYS*864e5;
    const acc = {};                                  // item|качество -> цены суток за месяц
    for(const e of d||[]){
      const ci = CITY_IDX[e.location]; if(ci===undefined) continue;
      const q = e.quality||1;
      let vol=0;
      for(const p of e.data||[]){
        const t = new Date(p.timestamp+'Z').getTime();
        if(t >= baseCut && p.avg_price>0) (acc[e.item_id+'|'+q] ||= []).push(p.avg_price);
        if(q===1) pushDay(cityDays, e.item_id, dayIdx(p.timestamp), p.avg_price);
        if(t < cutoff) continue;
        vol += p.item_count;
      }
      if(!vol) continue;
      const rec = ((out.ch[e.item_id] ||= {})[ci] ||= {});
      rec[q] = Math.round(((rec[q]||0) + vol/HIST_DAYS)*10)/10;
    }
    for(const [k, arr] of Object.entries(acc)){
      if(arr.length < 3) continue;                   // на двух точках медиана ничего не стоит
      arr.sort((a,b)=>a-b);
      const [id, q] = k.split('|');
      ((out.cb[id] ||= {}))[q] = [Math.round(arr[Math.floor(arr.length/2)]), arr.length];
    }
  }), 'city-volumes')

  // 6) посуточная история материалов: единственный новый блок запросов. Без него
  //    «стабильность» считалась бы по выручке при замороженной себестоимости —
  //    а дорожают обычно именно ресурсы, и как раз это съедает маржу.
  //    Пачки вдвое крупнее, чем у предметов: у материалов одно качество, ответ втрое
  //    легче, а каждый лишний запрос — это секунда общего времени сбора.
  console.log(`material history: ${matAll.length} ids`);
  const matDays = new Map();
  await runPool(chunks(matAll, HIST_BATCH*2).map(ch => async ()=>{
    const d = await getJSON(`${API}/history/${encodeURIComponent(ch.join(','))}.json?locations=${encodeURIComponent(CITIES.join(','))}&time-scale=24`);
    for(const e of d||[]){
      if((e.quality||1)!==1) continue;
      for(const p of e.data||[]) pushDay(matDays, e.item_id, dayIdx(p.timestamp), p.avg_price);
    }
  }), 'mat-history')

  // ряды в снимок: проценты от последнего известного дня, окно TREND_DAYS
  out.td = TREND_DAYS;
  out.mh = {}; out.bh = {}; out.ih = {};
  out.mb = {};                                     // материал -> [обычная цена за месяц, дней]
  for(const [id, byDay] of matDays){
    const s = trendSeries(byDay); if(s) out.mh[id] = s;
    const b = baseFrom(byDay);    if(b) out.mb[id] = b;
  }
  for(const id of new Set([...bmDays.keys(), ...bmAnyDays.keys()])){
    const s = trendSeries(bmDays.get(id)) || trendSeries(bmAnyDays.get(id));
    if(s) out.bh[id] = s;
  }
  for(const [id, byDay] of cityDays){ const s = trendSeries(byDay); if(s) out.ih[id] = s; }
  console.log(`месячная норма материалов: ${Object.keys(out.mb).length}`);
  console.log(`тренды: материалы ${Object.keys(out.mh).length}, ЧР ${Object.keys(out.bh).length}, города ${Object.keys(out.ih).length}`);

  // Бонус дня у нас есть только для Европы (вебхук ao-sage шлёт region:"europe").
  // Для Америки и Азии честно ставим null — сайт оставит ручной выбор.
  out.daily = await fetchDailyBonus(items, REGION);

  out.t = Math.round(Date.now()/1000);
  const json = JSON.stringify(out);
  const stats = {
    region: REGION,
    collectSec: Math.round((Date.now()-startedAt)/1000),
    materials: Object.keys(out.m).length,
    itemsWithCityPrices: Object.keys(out.c).length,
    itemsWithBM: Object.keys(out.b).length,
    itemsWithBMOrders: Object.keys(out.bo||{}).length,
    itemsWithBMAsks: Object.keys(out.ba||{}).length,
    resourceVolumes: Object.keys(out.h).length,
    itemsWithCityVolumes: Object.keys(out.ch||{}).length,
    materialsWithBase: Object.keys(out.mb||{}).length,
    requestsOk: okCount, requestsFailed: failCount,
    rateWaitSec: Math.round(waitedMs/1000),
    sizeKB: Math.round(json.length/1024),
  };
  console.log('RESULT', JSON.stringify(stats));

  // защита от порчи данных: не перезаписываем хороший снимок мусором
  // Пороги свои у каждого сервера: в Европе обычный прогон даёт ~3700 предметов
  // ЧР и ~1300 материалов, на Америке и Азии клиентов-сборщиков меньше.
  const bad = tooLittle(stats.itemsWithBM, stats.materials);
  if(bad){
    console.error(`${bad} — снимок не сохранён (вероятно, API недоступен).`);
    process.exit(1);
  }
  await mkdir(OUT_DIR, { recursive: true });
  // Сначала данные, потом паспорт: кто смотрит на builtAt, увидит его только
  // когда данные уже на месте.
  await writeFile(pathJoin(OUT_DIR, DATA_FILE), json);
  await writeFile(pathJoin(OUT_DIR, STATS_FILE), JSON.stringify({...stats, builtAt:new Date().toISOString()}, null, 2));
  console.log(`${pathJoin(OUT_DIR, DATA_FILE)} записан:`, stats.sizeKB, 'КБ');
}

// REGION=… OUT_DIR=… node fetch.mjs --check — проверить уже готовый снимок
// (его кладёт наш сервер), ничего не собирая. Годен, если паспорт моложе
// MAX_AGE_MIN минут (по умолчанию 45), сервер в паспорте наш, а в самих данных
// не меньше предметов ЧР и материалов, чем требует та же защита, что при сборе.
// Выход 0 — годен, 1 — нет (причина в stderr).
async function check(){
  const maxAge = Number(process.env.MAX_AGE_MIN || 45);
  const fail = why => { console.error(`${REGION}: снимок не годится — ${why}`); process.exit(1); };
  let data, stats;
  try{ stats = JSON.parse(await readFile(pathJoin(OUT_DIR, STATS_FILE), 'utf8')); }catch(e){ fail(`${STATS_FILE}: ${e.message}`); }
  try{ data = JSON.parse(await readFile(pathJoin(OUT_DIR, DATA_FILE), 'utf8')); }catch(e){ fail(`${DATA_FILE}: ${e.message}`); }
  if(stats.region && stats.region !== REGION) fail(`в паспорте сервер ${stats.region}`);
  const built = Date.parse(stats.builtAt);
  if(!Number.isFinite(built)) fail('в паспорте нет builtAt');
  const age = Math.round((Date.now() - built)/6e4);
  if(age > maxAge) fail(`паспорту ${age} мин, порог ${maxAge}`);
  if(!data || typeof data !== 'object' || !data.t || !data.m || !data.b) fail('в данных нет t/m/b');
  // считаем по самим данным, а не по паспорту: паспорт мог доехать от другого снимка
  const bad = tooLittle(Object.keys(data.b).length, Object.keys(data.m).length);
  if(bad) fail(bad);
  console.log(`${REGION}: снимок годен (${age} мин, ЧР ${Object.keys(data.b).length}, материалов ${Object.keys(data.m).length})`);
}

(process.argv.includes('--check') ? check() : main()).catch(e=>{ console.error(e); process.exit(1); });
