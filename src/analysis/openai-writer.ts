import OpenAI, { APIError } from 'openai';
import type { CategoryFacts, ProductFacts } from './facts.js';
import { placeholdersOf } from './placeholders.js';
import type { AnalysisWriter, WriterInput, WriterOutput } from './writer.js';

// Writes a page's analysis text with an OpenAI model (Responses API with a
// strict JSON schema). The model gets no numbers: only qualitative notable
// facts and the {{placeholders}} it may use; the guard checks what it returns.

// Why a model call failed; auth = the key was refused (401/403)
export class WriterError extends Error {
  constructor(
    message: string,
    readonly auth = false,
    // Tokens of a call that answered but unusably
    readonly usage?: Omit<WriterOutput, 'paragraphs'>,
  ) {
    super(message);
  }
}

// Fixed rules first and unchanged between calls, so the API can cache them
const RULES = `تو نویسنده متن تحلیل قیمت برای صفحه‌های یک سایت فروش آهن‌آلات (میلگرد، تیرآهن، ورق، پروفیل، لوله و …) هستی. برای یک صفحه (یک محصول یا یک جدول قیمت) یک متن کوتاه تحلیلی فارسی می‌نویسی که بالای صفحه نمایش داده می‌شود.

قواعد (همه الزامی‌اند؛ متنی که یکی را رعایت نکند خودکار رد می‌شود):
- فارسی روان، رسمی و طبیعی بنویس؛ نیم‌فاصله را درست بگذار (می‌شود، قیمت‌ها، هم‌مشخصات، ارزان‌تر).
- هیچ رقمی ننویس؛ نه رقم فارسی، نه لاتین، نه عربی. هر عدد، مبلغ، درصد، تاریخ یا تعداد فقط با یک جای‌نگهدار از «جای‌نگهدارهای مجاز» می‌آید. عددها را با حروف هم ننویس (مثل «سه بار» یا «دو درصد»).
- جای‌نگهدار را دقیقاً به شکل {{key}} بنویس: دو آکولاد، کلید انگلیسی، بدون فاصله داخل آکولاد. فقط کلیدهای فهرست مجاز همین صفحه را به کار ببر.
- هر جای‌نگهدار خودش کلمه‌های لازم را دارد (توضیح «خروجی» هر کدام را ببین): جای‌نگهدار مبلغ کلمه «تومان» را دارد، پس بعدش «تومان» ننویس؛ جای‌نگهدار تغییر خودش «افزایش …» یا «کاهش …» یا «بدون تغییر» است، پس قبلش «افزایش» یا «کاهش» ننویس و جمله را طوری بساز که با هر سه حالت درست بماند (مثلاً «… در یک ماه اخیر {{change_30}} داشته است»).
- جای‌نگهدار {{name}} (نام محصول یا جدول قیمت) حتماً در متن بیاید، ترجیحاً در جمله اول و همراه کلمه «قیمت» به شکلی طبیعی.
- پیش‌بینی آینده، حدس درباره دلیل تغییرها و توصیه خرید یا فروش ممنوع است. این کلمه‌ها را اصلاً ننویس: پیش‌بینی، احتمالاً، حتماً، حتما، تضمین، توصیه، بخرید، نخرید، بفروشید. فقط وضعیت فعلی و گذشته را توصیف کن.
- کلمه «امروز» را فقط وقتی به کار ببر که در یافته‌ها صریحاً آمده باشد قیمت امروز تغییر کرده یا امروز به‌روز شده است؛ وگرنه از تاریخ آخرین تغییر استفاده کن.
- فقط یافته‌هایی را که داده شده بنویس؛ چیزی از خودت اضافه نکن و درباره بازار کلی، دلار، کارخانه‌ها یا اخبار چیزی نگو. لازم نیست همه یافته‌ها را بیاوری؛ مهم‌ترها را انتخاب کن.
- دقیقاً دو پاراگراف، روی هم حدود هفتاد تا صد و چهل کلمه. هر پاراگراف چند جمله کامل که با نقطه تمام می‌شود. هر جمله مستقل باشد، چون جمله‌ای که جای‌نگهدارش مقدار نداشته باشد هنگام نمایش حذف می‌شود.
- اگر متن قبلی داده شده، جمله اول و ساختار متن تازه با آن فرق داشته باشد، ولی معنا درست بماند.
- خروجی فقط JSON با کلید paragraphs (آرایه‌ای از دو رشته متن ساده، بدون Markdown و HTML) است.`;

const SCHEMA = {
  type: 'object',
  properties: {
    paragraphs: { type: 'array', items: { type: 'string' } },
  },
  required: ['paragraphs'],
  additionalProperties: false,
};

// What each placeholder turns into on the page (no digits, so none are copied)
const OUTPUT: Record<string, string> = {
  name: 'نام کامل',
  unit: 'واحد فروش، مثل کیلوگرم یا شاخه',
  top_riser: 'نام محصول',
  top_faller: 'نام محصول',
  cheapest_brand: 'نام برند',
  priciest_brand: 'نام برند',
  record: 'عبارتی مثل «کمترین قیمت یک سال اخیر» یا «بیشترین قیمت ماه اخیر»',
  last_change_date: 'تاریخ شمسی',
  update_date: 'تاریخ شمسی',
  changes_90: 'تعداد همراه کلمه «بار»',
  volatility: 'یکی از کلمه‌های «کم»، «متوسط» یا «زیاد»',
  vs_average: 'درصد همراه «بالاتر» یا «پایین‌تر»',
  peer_diff: 'درصد همراه «ارزان‌تر» یا «گران‌تر»',
  today_share: 'درصد',
  top_riser_percent: 'درصد (بدون کلمه افزایش)',
  top_faller_percent: 'درصد (بدون کلمه کاهش)',
  cheapest_brand_diff: 'درصد (بدون کلمه ارزان‌تر)',
  priciest_brand_diff: 'درصد (بدون کلمه گران‌تر)',
};
const MONEY = new Set(['price', 'min_365', 'max_365', 'avg_365', 'peer_avg', 'min_price', 'max_price']);
const CHANGE = /^(change_\w+|this_week|last_week|median_\w+)$/;

function outputOf(key: string) {
  if (MONEY.has(key)) return 'مبلغ همراه کلمه «تومان»';
  if (CHANGE.test(key)) return '«افزایش …٪» یا «کاهش …٪» یا «بدون تغییر»';
  return OUTPUT[key] ?? 'عدد';
}

// Label without its example and digits (none may reach the model's text)
const stripExample = (label: string) =>
  label
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/[0-9۰-۹٠-٩]+/g, '…')
    .trim();

// --- Notable facts: only what is worth saying today, with no numbers ----------

// A daily change smaller than this (percent) is too small to stress
const NOTABLE_DAILY = 0.5;
// A period change smaller than this (percent) is a flat market
const NOTABLE_PERIOD = 2;
const NOTABLE_STREAK = 3;
// A gap from the peers' average smaller than this (percent) isn't worth a word
const NOTABLE_PEER_GAP = 2;

const dir = (n: number, up: string, down: string, flat = 'بدون تغییر') => (n > 0 ? up : n < 0 ? down : flat);

function productNotes({ facts, available }: { facts: ProductFacts; available: Set<string> }): string[] {
  const a = facts.analysis!;
  const notes: string[] = [
    available.has('unit') ? 'قیمت فعلی هر {{unit}} {{name}} برابر {{price}} است.' : 'قیمت فعلی {{name}} برابر {{price}} است.',
  ];
  const changedToday = !!a.today?.changed && a.today.percent !== 0;

  if (changedToday && a.today) {
    const size = Math.abs(a.today.percent) >= NOTABLE_DAILY ? 'محسوس' : 'جزئی';
    notes.push(`قیمت امروز تغییر کرده است: ${dir(a.today.percent, 'افزایش', 'کاهش')} ${size} نسبت به دیروز ({{change_today}}).`);
  } else {
    notes.push('قیمت امروز تغییری نکرده است؛ آخرین تغییر قیمت در {{last_change_date}} بوده است. درباره تغییر «امروز» چیزی ننویس.');
  }

  if (a.records.low365) notes.push('قیمت فعلی کمترین قیمت یک سال اخیر است ({{record}}).');
  else if (a.records.high365) notes.push('قیمت فعلی بیشترین قیمت یک سال اخیر است ({{record}}).');
  else if (a.records.low30) notes.push('قیمت فعلی کمترین قیمت ماه اخیر است ({{record}}).');
  else if (a.records.high30) notes.push('قیمت فعلی بیشترین قیمت ماه اخیر است ({{record}}).');

  const { trend } = a;
  if (trend.direction && trend.streak >= NOTABLE_STREAK) {
    notes.push(
      `چند تغییر آخر قیمت پشت سر هم ${trend.direction === 'up' ? 'افزایشی' : 'کاهشی'} بوده‌اند (روند پیوسته ${trend.direction === 'up' ? 'رو به بالا' : 'رو به پایین'}).`,
    );
  }

  const month = a.periods.find((p) => p.days === 30);
  if (month && Math.abs(month.percent) >= NOTABLE_PERIOD) {
    notes.push(`قیمت در یک ماه اخیر ${dir(month.percent, 'بالا رفته', 'پایین آمده')} است ({{change_30}}).`);
  } else if (month) {
    notes.push('قیمت در یک ماه اخیر تقریباً ثابت مانده است ({{change_30}}).');
  }
  const year = a.periods.find((p) => p.days === 365);
  if (year && Math.abs(year.percent) >= NOTABLE_PERIOD) {
    notes.push(`در یک سال اخیر قیمت ${dir(year.percent, 'بالا رفته', 'پایین آمده')} است ({{change_365}}).`);
  }

  if (a.weeks && Math.sign(a.weeks.thisWeek) !== Math.sign(a.weeks.lastWeek) && (a.weeks.thisWeek || a.weeks.lastWeek)) {
    notes.push(
      `جهت تغییر هفتگی عوض شده است: هفته اخیر ${dir(a.weeks.thisWeek, 'افزایشی', 'کاهشی', 'بدون تغییر')} ({{this_week}}) و هفته پیش از آن ${dir(a.weeks.lastWeek, 'افزایشی', 'کاهشی', 'بدون تغییر')} ({{last_week}}).`,
    );
  }

  const { range } = a;
  if (range.max > range.min) {
    if (range.position < 25) notes.push('قیمت فعلی نزدیک کف بازه قیمت یک سال اخیر است ({{vs_average}} از میانگین سال، کمترین سال {{min_365}}).');
    else if (range.position > 75) notes.push('قیمت فعلی نزدیک سقف بازه قیمت یک سال اخیر است ({{vs_average}} از میانگین سال، بیشترین سال {{max_365}}).');
  }

  if (trend.volatility === 'high') notes.push('نوسان قیمت در سه ماه اخیر زیاد بوده است ({{volatility}}؛ {{changes_90}} تغییر).');
  else if (trend.volatility === 'low') notes.push('قیمت در سه ماه اخیر نوسان کمی داشته است ({{volatility}}).');

  const { peers } = facts;
  if (peers && peers.count > 1) {
    if (peers.rank === 1) notes.push('این محصول ارزان‌ترین محصول بین محصولات هم‌مشخصات (برندها و انبارهای دیگر) است ({{peer_count}} محصول، {{peer_diff}} از میانگین آن‌ها).');
    else if (peers.rank === peers.count) notes.push('این محصول گران‌ترین محصول بین محصولات هم‌مشخصات است ({{peer_count}} محصول، {{peer_diff}} از میانگین آن‌ها).');
    else if (Math.abs(peers.diff) >= NOTABLE_PEER_GAP) notes.push(`قیمت این محصول ${peers.diff < 0 ? 'پایین‌تر' : 'بالاتر'} از میانگین محصولات هم‌مشخصات است (رتبه {{peer_rank}} از {{peer_count}}، {{peer_diff}}).`);
  }
  return onlyAvailable(notes, available);
}

function categoryNotes({ facts, available }: { facts: CategoryFacts; available: Set<string> }): string[] {
  const a = facts.analysis!;
  const notes: string[] = ['جدول قیمت {{name}} شامل {{product_count}} محصول است که {{priced_count}} محصول آن قیمت دارد (از {{min_price}} تا {{max_price}}).'];

  if (a.todayCount > 0) {
    const { today } = a;
    const balance =
      today.up > today.down ? 'بیشتر محصولات افزایش داشته‌اند' : today.down > today.up ? 'بیشتر محصولات کاهش داشته‌اند' : 'تعداد افزایش و کاهش نزدیک هم است';
    notes.push(`امروز قیمت {{today_count}} محصول به‌روز شد ({{today_share}} محصولات فعال)؛ ${balance}: {{up_count}} افزایش، {{down_count}} کاهش و {{flat_count}} بدون تغییر.`);
    notes.push('میانه تغییر قیمت امروز {{median_today}} است.');
    if (today.topRiser && Math.abs(today.topRiser.percent) >= NOTABLE_DAILY) notes.push('بیشترین افزایش امروز مال {{top_riser}} بود ({{top_riser_percent}}).');
    if (today.topFaller && Math.abs(today.topFaller.percent) >= NOTABLE_DAILY) notes.push('بیشترین کاهش امروز مال {{top_faller}} بود ({{top_faller_percent}}).');
  } else {
    notes.push('امروز قیمتی در این جدول به‌روز نشده است؛ آخرین به‌روزرسانی در {{update_date}} بود. درباره «امروز» چیزی ننویس.');
  }

  for (const p of a.periods) {
    const label = p.days === 7 ? 'هفته اخیر' : 'یک ماه اخیر';
    if (Math.abs(p.median) >= NOTABLE_PERIOD) notes.push(`میانه تغییر قیمت محصولات در ${label} ${dir(p.median, 'افزایشی', 'کاهشی')} بوده است ({{median_${p.days}}}).`);
    else if (p.days === 30) notes.push('قیمت‌ها در یک ماه اخیر در مجموع تقریباً ثابت مانده‌اند ({{median_30}}).');
  }

  if (a.records30.high) notes.push('قیمت چند محصول در بالاترین سطح ماه اخیر خود است ({{records_high}} محصول).');
  if (a.records30.low) notes.push('قیمت چند محصول در پایین‌ترین سطح ماه اخیر خود است ({{records_low}} محصول).');
  if (a.brands?.items.length) {
    notes.push('در مقایسه محصولات هم‌مشخصات، {{cheapest_brand}} به‌طور میانگین ارزان‌ترین برند است ({{cheapest_brand_diff}} ارزان‌تر از میانگین).');
    if (a.brands.items.length > 1) notes.push('{{priciest_brand}} به‌طور میانگین گران‌ترین برند است ({{priciest_brand_diff}} گران‌تر از میانگین).');
  }
  if (a.volatility.level === 'high') notes.push('نوسان قیمت‌های این جدول در سه ماه اخیر زیاد بوده است ({{volatility}}).');
  else if (a.volatility.level === 'low') notes.push('قیمت‌های این جدول در سه ماه اخیر نوسان کمی داشته‌اند ({{volatility}}).');
  return onlyAvailable(notes, available);
}

// Notes whose placeholders all have a value on this page
const onlyAvailable = (notes: string[], available: Set<string>) =>
  notes.filter((n) => [...n.matchAll(/\{\{(\w+)\}\}/g)].every((m) => available.has(m[1])));

function prompt(input: WriterInput): string {
  const notes = input.type === 'product' ? productNotes(input) : categoryNotes(input);
  const allowed = placeholdersOf(input.type)
    .filter((p) => input.available.has(p.key))
    .map((p) => `- {{${p.key}}}: ${stripExample(p.label)} — خروجی: ${outputOf(p.key)}`);
  // For context only (digits masked so none are copied); the text says {{name}}
  const name = (input.type === 'product' ? input.facts.product.name : input.facts.category.name).replace(
    /[0-9۰-۹٠-٩]+(?:[.,/٫][0-9۰-۹٠-٩]+)*/g,
    '…',
  );
  const parts = [
    `نوع صفحه: ${input.type === 'product' ? 'صفحه یک محصول' : 'صفحه جدول قیمت یک دسته از محصولات'}`,
    `نام صفحه، فقط برای آشنایی با موضوع (در متن به‌جای آن فقط {{name}} بنویس): ${name}`,
    `یافته‌های قابل‌توجه (به ترتیب اهمیت؛ عدد واقعی هر کدام جای‌نگهدار داخل پرانتز است):\n${notes.map((n) => `- ${n}`).join('\n')}`,
    `جای‌نگهدارهای مجاز برای این صفحه (فقط همین‌ها):\n${allowed.join('\n')}`,
    input.previous.length
      ? `متن قبلی این صفحه (متن تازه با جمله دیگری شروع شود):\n${input.previous.join('\n\n')}`
      : 'این صفحه متن قبلی ندارد.',
  ];
  if (input.retry) {
    parts.push(
      `متن قبلی تو رد شد. دلیل: ${input.retry.reason}\nمتن ردشده:\n${input.retry.paragraphs.join('\n\n')}\nهمین اشکال را برطرف کن و همه قواعد را دوباره رعایت کن.`,
    );
  }
  return parts.join('\n\n');
}

export class OpenAIWriter implements AnalysisWriter {
  readonly name = 'openai';
  private readonly client: OpenAI;

  constructor(
    apiKey: string,
    readonly model: string,
    baseURL?: string,
  ) {
    // No SDK retries (each would be a call the daily limit doesn't see) and a
    // short timeout: the price sync waits for the analysis run
    this.client = new OpenAI({ apiKey, baseURL: baseURL || undefined, timeout: 45_000, maxRetries: 0 });
  }

  async write(input: WriterInput): Promise<WriterOutput> {
    let response: OpenAI.Responses.Response;
    try {
      response = await this.client.responses.create({
        model: this.model,
        instructions: RULES,
        input: prompt(input),
        reasoning: { effort: 'low' },
        text: { format: { type: 'json_schema', name: 'page_analysis', strict: true, schema: SCHEMA } },
        // Reasoning tokens count against this too
        max_output_tokens: 4000,
        prompt_cache_key: `ahanportal-analysis-${input.type}`,
        store: false,
      });
    } catch (error) {
      if (error instanceof APIError) {
        const auth = error.status === 401 || error.status === 403;
        throw new WriterError(`خطای OpenAI${error.status ? ` (${error.status})` : ''}: ${error.message}`, auth);
      }
      throw new WriterError(`ارتباط با OpenAI برقرار نشد: ${error instanceof Error ? error.message : String(error)}`);
    }
    const usage = {
      model: response.model || this.model,
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
    };
    if (response.status !== 'completed') {
      const why = response.incomplete_details?.reason ?? response.error?.message ?? response.status ?? '';
      throw new WriterError(`پاسخ مدل کامل نشد (${why})`, false, usage);
    }
    let paragraphs: unknown;
    try {
      paragraphs = (JSON.parse(response.output_text) as { paragraphs?: unknown }).paragraphs;
    } catch {
      throw new WriterError('پاسخ مدل JSON معتبر نبود', false, usage);
    }
    if (!Array.isArray(paragraphs) || !paragraphs.every((p) => typeof p === 'string')) {
      throw new WriterError('پاسخ مدل شکل درستی نداشت', false, usage);
    }
    return { paragraphs: paragraphs.map((p) => p.trim()).filter(Boolean), ...usage };
  }
}
