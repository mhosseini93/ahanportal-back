import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { CategoriesService } from '../categories/categories.service.js';
import { isTehranToday, tehranDayStart } from '../categories/price-lists.js';
import { ProductsService } from '../categories/products.service.js';
import { DatabaseService } from '../database/database.service.js';
import {
  analysisRuns,
  categories,
  pageAnalyses,
  products,
  type AnalysisLock,
  type AnalysisTarget,
} from '../database/schema.js';
import {
  CATEGORY_TODAY_SHARE,
  categorySignature,
  categorySuspect,
  productSignature,
  productSuspect,
  type CategoryFacts,
  type ProductFacts,
} from './facts.js';
import { checkManual, checkWritten } from './guard.js';
import { availableCategory, availableProduct, placeholdersOf } from './placeholders.js';
import { OpenAIWriter, WriterError } from './openai-writer.js';
import { TemplateWriter, type AnalysisWriter, type WriterInput, type WriterOutput } from './writer.js';

type Row = typeof pageAnalyses.$inferSelect;
type Facts = { type: 'product'; facts: ProductFacts } | { type: 'category'; facts: CategoryFacts };

// auto: the periodic run (triggers, throttle, locks and suspect data apply)
// enable: just switched on or unlocked (no trigger or throttle)
// force: "write again" in the panel (also unlocks and approves held data)
type Mode = 'auto' | 'enable' | 'force';

// A text is written again at most this often (hours)
const MIN_HOURS_BETWEEN = 3;
const RUNS_KEEP_DAYS = 90;
const HOUR_MS = 60 * 60 * 1000;

// The model writer (ANALYSIS_WRITER=openai)
const DEFAULT_MODEL = 'gpt-6-luna';
const DEFAULT_DAILY_LIMIT = 300;
// Refused keys in a row before the model is no longer called (until a restart)
const AUTH_FAILURES_TO_STOP = 3;
// Pages written at the same time during a periodic run
const CONCURRENCY = 3;

// One writer call: a text that passed the guard, a guard rejection, or a failed call
type Attempt =
  | { ok: true; out: WriterOutput }
  | { ok: false; rejected: true; reason: string; paragraphs: string[] }
  | { ok: false; rejected: false; reason: string };

const fallbackReason = (why: string) => `متن قالبی به‌جای هوش مصنوعی: ${why}`;

// Writes and keeps the analysis text of the pages chosen in the panel. Run after
// every price sync (reconcile) and from the panel. The text holds placeholders
// only; the site fills them with the page's live numbers.
@Injectable()
export class AnalysisService {
  private readonly logger = new Logger(AnalysisService.name);
  private readonly template = new TemplateWriter();
  // null = texts are written by the template only
  private readonly ai: OpenAIWriter | null = null;
  private readonly requested: string;
  // A setup problem the panel shows (no key, unknown writer)
  private readonly setupProblem: string | null = null;
  private readonly dailyLimit: number;
  private authFailures = 0;
  // Set after AUTH_FAILURES_TO_STOP refused keys: the model isn't called again
  private authStopped: string | null = null;
  private running = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly products: ProductsService,
    private readonly categories: CategoriesService,
    config: ConfigService,
  ) {
    this.requested = (config.get<string>('ANALYSIS_WRITER') ?? '').trim().toLowerCase() || 'template';
    const limit = Number(config.get<string>('ANALYSIS_DAILY_LIMIT') || DEFAULT_DAILY_LIMIT);
    this.dailyLimit = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : DEFAULT_DAILY_LIMIT;
    if (this.requested === 'openai') {
      const key = config.get<string>('OPENAI_API_KEY')?.trim();
      const model = config.get<string>('ANALYSIS_MODEL')?.trim() || DEFAULT_MODEL;
      if (key) {
        this.ai = new OpenAIWriter(key, model, config.get<string>('OPENAI_BASE_URL')?.trim());
        this.logger.log(`Analysis texts are written by OpenAI (${model}), at most ${this.dailyLimit} calls a day`);
      } else {
        this.setupProblem = 'OPENAI_API_KEY تنظیم نشده است؛ متن‌ها فقط با قالب نوشته می‌شوند';
        this.logger.warn('ANALYSIS_WRITER=openai but OPENAI_API_KEY is empty: using the template writer');
      }
    } else if (this.requested !== 'template') {
      this.setupProblem = `مقدار ANALYSIS_WRITER («${this.requested}») نامعتبر است؛ متن‌ها با قالب نوشته می‌شوند`;
      this.logger.warn(`Unknown ANALYSIS_WRITER "${this.requested}": using the template writer`);
    }
  }

  private get db() {
    return this.database.db;
  }

  // Every enabled page; returns how many got a new text (the site cache must expire)
  async reconcile(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      await this.db
        .delete(analysisRuns)
        .where(lt(analysisRuns.startedAt, sql`now() - make_interval(days => ${RUNS_KEEP_DAYS})`));
      const rows = await this.db.select().from(pageAnalyses).where(eq(pageAnalyses.enabled, true));
      let written = 0;
      // A few pages at a time: a model call takes seconds
      const queue = [...rows];
      const work = async () => {
        for (let row = queue.shift(); row; row = queue.shift()) {
          try {
            if (await this.refresh(row, 'auto')) written++;
          } catch (error) {
            this.logger.warn(
              `Analysis of ${row.targetType} ${row.targetId} failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      };
      await Promise.all(Array.from({ length: this.ai ? CONCURRENCY : 1 }, work));
      if (written) this.logger.log(`Analysis texts written: ${written}`);
      return written;
    } finally {
      this.running = false;
    }
  }

  private async facts(type: AnalysisTarget, id: number): Promise<Facts | null> {
    if (type === 'product') {
      const facts = await this.products.analysisFacts(id);
      return facts && { type, facts };
    }
    const facts = await this.categories.analysisFacts(id);
    return facts && { type, facts };
  }

  // Writes the page's text when it is due; true = a new text was stored
  private async refresh(row: Row, mode: Mode): Promise<boolean> {
    const now = new Date();
    let locked = row.locked;
    if (locked === 'today' && row.lockedAt && !isTehranToday(row.lockedAt, now)) {
      await this.update(row.id, { locked: null, lockedAt: null });
      locked = null;
    }
    if (locked && mode !== 'force') return false;

    const found = await this.facts(row.targetType, row.targetId);
    if (!found?.facts.analysis) return false;
    const signature =
      found.type === 'product' ? productSignature(found.facts) : categorySignature(found.facts);

    if (mode === 'auto' && !this.due(row, found, signature, now)) return false;

    const suspect =
      mode === 'force'
        ? null
        : found.type === 'product'
          ? productSuspect(found.facts, now)
          : categorySuspect(found.facts);
    if (suspect) {
      if (row.status !== 'held' || row.statusReason !== suspect) {
        await this.update(row.id, { status: 'held', statusReason: suspect });
        await this.logRun(row, 'held', { ms: 0, result: 'held', reason: suspect });
      }
      return false;
    }
    return this.write(row, found, signature, mode);
  }

  // Whether the periodic run writes this page now
  private due(row: Row, found: Facts, signature: string | null, now: Date) {
    // An edit in the panel lasts until its lock ends; then the page is written again
    // A template that stood in for the model is tried again (after the throttle)
    const stale =
      !row.source ||
      row.source === 'manual' ||
      row.status !== 'ok' ||
      row.signature !== signature ||
      (!!this.ai && row.source === 'template');
    const recent = row.generatedAt && now.getTime() - row.generatedAt.getTime() < MIN_HOURS_BETWEEN * HOUR_MS;
    if (found.type === 'product') return stale && !recent;

    // A category is written once enough of it was priced today, then again the
    // same day only when its state changed
    const a = found.facts.analysis!;
    if (!a.todayCount || a.todayShare < CATEGORY_TODAY_SHARE) return false;
    const writtenToday = !!row.generatedAt && isTehranToday(row.generatedAt, now);
    return !writtenToday || (stale && !recent);
  }

  // The model's text when it passes the guard (one retry with the reason),
  // otherwise the template's, so the page always gets a correct text
  private async write(row: Row, found: Facts, signature: string | null, mode: Mode) {
    const available = found.type === 'product' ? availableProduct(found.facts) : availableCategory(found.facts);
    const input: WriterInput =
      found.type === 'product'
        ? { type: 'product', facts: found.facts, available, previous: row.paragraphs }
        : { type: 'category', facts: found.facts, available, previous: row.paragraphs };
    const stored = {
      signature,
      facts: compactFacts(found),
      status: 'ok' as const,
      generatedAt: new Date(),
      ...(mode === 'force' ? { locked: null, lockedAt: null } : {}),
    };

    // Why the template is used instead of the model (null = the model wasn't wanted)
    let fallback: string | null = null;
    if (this.ai) {
      fallback = await this.aiBlocked();
      // Nothing new to say: the template already stands for this state
      if (fallback && mode === 'auto' && row.source === 'template' && row.signature === signature) {
        const reason = fallbackReason(fallback);
        if (row.statusReason !== reason) await this.update(row.id, { statusReason: reason });
        return false;
      }
      let retry: WriterInput['retry'];
      for (let attempt = 1; !fallback; attempt++) {
        const result = await this.attempt(this.ai, row, { ...input, retry });
        if (result.ok) {
          await this.update(row.id, {
            ...stored,
            paragraphs: result.out.paragraphs,
            source: 'ai',
            statusReason: '',
            model: result.out.model,
          });
          return true;
        }
        if (!result.rejected) fallback = result.reason;
        else if (attempt >= 2) fallback = `متن مدل دو بار رد شد: ${result.reason}`;
        else {
          retry = { reason: result.reason, paragraphs: result.paragraphs };
          fallback = await this.aiBlocked();
        }
      }
    }

    const result = await this.attempt(this.template, row, input);
    if (!result.ok) {
      await this.update(row.id, { status: 'failed', statusReason: result.reason.slice(0, 500) });
      return false;
    }
    await this.update(row.id, {
      ...stored,
      paragraphs: result.out.paragraphs,
      source: 'template',
      statusReason: fallback ? fallbackReason(fallback).slice(0, 500) : '',
      model: '',
    });
    return true;
  }

  // One writer call, checked by the guard and logged in analysis_runs
  private async attempt(writer: AnalysisWriter, row: Row, input: WriterInput): Promise<Attempt> {
    const started = Date.now();
    try {
      const out = await writer.write(input);
      if (writer === this.ai) this.authFailures = 0;
      const reason = checkWritten(out.paragraphs, input.available);
      await this.logRun(row, writer.name, {
        ms: Date.now() - started,
        model: out.model,
        inputTokens: out.inputTokens,
        outputTokens: out.outputTokens,
        result: reason ? 'rejected' : 'ok',
        reason: reason ?? '',
      });
      return reason ? { ok: false, rejected: true, reason, paragraphs: out.paragraphs } : { ok: true, out };
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      const usage = error instanceof WriterError ? error.usage : undefined;
      if (error instanceof WriterError && error.auth) this.authRefused(reason);
      // The key worked: the model answered, just not usably
      else if (writer === this.ai && usage) this.authFailures = 0;
      await this.logRun(row, writer.name, {
        ms: Date.now() - started,
        result: 'error',
        reason,
        model: usage?.model ?? (writer === this.ai ? this.ai.model : ''),
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
      });
      return { ok: false, rejected: false, reason };
    }
  }

  private authRefused(reason: string) {
    this.authFailures++;
    if (this.authFailures >= AUTH_FAILURES_TO_STOP && !this.authStopped) {
      // 403 is also what OpenAI answers from an unsupported region
      const fix = reason.includes('(403)')
        ? 'دسترسی رد شد (کلید یا منطقه؛ اگر از ایران وصل می‌شوید OPENAI_BASE_URL را روی پروکسی بگذارید)'
        : 'کلید را درست کنید';
      this.authStopped = `OpenAI چند بار پشت سر هم درخواست را رد کرد و مدل دیگر صدا زده نمی‌شود؛ ${fix} و بک‌اند را دوباره راه بیندازید (${reason.slice(0, 200)})`;
      this.logger.error(`OpenAI refused the key ${this.authFailures} times in a row: model calls stopped until restart`);
    }
  }

  // Why the model can't be called now, or null
  private async aiBlocked(): Promise<string | null> {
    if (this.authStopped) return this.authStopped;
    if ((await this.usedToday()) >= this.dailyLimit) {
      return `سقف روزانه فراخوانی مدل (${this.dailyLimit.toLocaleString('fa-IR')} بار) پر شده است؛ از نیمه‌شب دوباره صدا زده می‌شود`;
    }
    return null;
  }

  // Model calls since Tehran midnight (every call is logged, failed ones too)
  private async usedToday() {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(analysisRuns)
      .where(and(eq(analysisRuns.writer, 'openai'), gte(analysisRuns.startedAt, tehranDayStart())));
    return row?.count ?? 0;
  }

  // Which writer is in use, for the panel
  async writerStatus() {
    return {
      // What writes the texts now
      writer: this.ai ? ('openai' as const) : ('template' as const),
      // ANALYSIS_WRITER as set
      requested: this.requested,
      model: this.ai?.model ?? '',
      // Why the model isn't used (missing or refused key), or null
      problem: this.authStopped ?? this.setupProblem,
      dailyLimit: this.ai ? this.dailyLimit : 0,
      usedToday: this.ai ? await this.usedToday() : 0,
    };
  }

  private update(id: number, values: Partial<typeof pageAnalyses.$inferInsert>) {
    return this.db.update(pageAnalyses).set(values).where(eq(pageAnalyses.id, id));
  }

  private logRun(
    row: Row,
    writer: string,
    run: { ms: number; result: string; reason?: string; model?: string; inputTokens?: number; outputTokens?: number },
  ) {
    return this.db.insert(analysisRuns).values({
      targetType: row.targetType,
      targetId: row.targetId,
      writer,
      ...run,
    });
  }

  // --- Panel -----------------------------------------------------------------

  private async row(type: AnalysisTarget, id: number) {
    const [row] = await this.db
      .select()
      .from(pageAnalyses)
      .where(and(eq(pageAnalyses.targetType, type), eq(pageAnalyses.targetId, id)))
      .limit(1);
    return row ?? null;
  }

  private async existingRow(type: AnalysisTarget, id: number) {
    const row = await this.row(type, id);
    if (!row) throw new NotFoundException('تحلیل خودکار برای این صفحه فعال نشده است');
    return row;
  }

  // Every page that has (or had) automatic analysis, newest text first
  async list() {
    const rows = await this.db.select().from(pageAnalyses).orderBy(desc(pageAnalyses.generatedAt), desc(pageAnalyses.id));
    const ids = (type: AnalysisTarget) => rows.filter((r) => r.targetType === type).map((r) => r.targetId);
    const [productNames, categoryNames] = await Promise.all([
      ids('product').length
        ? this.db
            .select({ id: products.id, name: products.name, slug: products.slug })
            .from(products)
            .where(inArray(products.id, ids('product')))
        : Promise.resolve([]),
      ids('category').length
        ? this.db
            .select({ id: categories.id, name: categories.name, slug: categories.slug })
            .from(categories)
            .where(inArray(categories.id, ids('category')))
        : Promise.resolve([]),
    ]);
    const names = {
      product: new Map(productNames.map((p) => [p.id, p])),
      category: new Map(categoryNames.map((c) => [c.id, c])),
    };
    return rows.map(({ facts: _facts, signature: _signature, ...row }) => ({
      ...row,
      target: names[row.targetType].get(row.targetId) ?? null,
    }));
  }

  // One page's state for the panel: the row (null = never enabled), its target,
  // the placeholders it may use now and every known one
  async detail(type: AnalysisTarget, id: number) {
    const [row, found, writer, [lastModelRun]] = await Promise.all([
      this.row(type, id),
      this.facts(type, id),
      this.writerStatus(),
      this.db
        .select({
          startedAt: analysisRuns.startedAt,
          model: analysisRuns.model,
          inputTokens: analysisRuns.inputTokens,
          outputTokens: analysisRuns.outputTokens,
          result: analysisRuns.result,
        })
        .from(analysisRuns)
        .where(and(eq(analysisRuns.targetType, type), eq(analysisRuns.targetId, id), eq(analysisRuns.writer, 'openai')))
        .orderBy(desc(analysisRuns.startedAt))
        .limit(1),
    ]);
    if (!found) throw new NotFoundException(type === 'product' ? 'کالا صفحه ندارد یا منتشر نشده است' : 'دسته پیدا نشد یا غیرفعال است');
    const target = found.type === 'product' ? found.facts.product : found.facts.category;
    const available =
      found.type === 'product'
        ? found.facts.analysis
          ? availableProduct(found.facts)
          : new Set<string>()
        : availableCategory(found.facts);
    return {
      type,
      target: { id: target.id, name: target.name, slug: target.slug },
      // false = no current price data: nothing can be written now
      hasData: !!found.facts.analysis,
      analysis: row && { ...row, facts: undefined },
      available: [...available],
      placeholders: placeholdersOf(type),
      writer,
      // The page's latest model call in the kept log (null = none)
      lastModelRun: lastModelRun ?? null,
    };
  }

  async setEnabled(type: AnalysisTarget, id: number, enabled: boolean) {
    const found = await this.facts(type, id);
    if (!found) throw new NotFoundException(type === 'product' ? 'کالا صفحه ندارد یا منتشر نشده است' : 'دسته پیدا نشد یا غیرفعال است');
    const [row] = await this.db
      .insert(pageAnalyses)
      .values({ targetType: type, targetId: id, enabled })
      .onConflictDoUpdate({ target: [pageAnalyses.targetType, pageAnalyses.targetId], set: { enabled } })
      .returning();
    // First switch-on writes the text right away
    if (enabled && !row.source) await this.refresh(row, 'enable');
    return this.detail(type, id);
  }

  // "Write again": ignores the triggers, the lock and held data
  async regenerate(type: AnalysisTarget, id: number) {
    await this.refresh(await this.existingRow(type, id), 'force');
    return this.detail(type, id);
  }

  // A text edited in the panel, locked until Tehran midnight or until unlocked
  async saveText(type: AnalysisTarget, id: number, paragraphs: string[], lock: AnalysisLock) {
    const row = await this.existingRow(type, id);
    const clean = paragraphs.map((p) => p.trim()).filter(Boolean);
    const reason = checkManual(clean, new Set(placeholdersOf(type).map((p) => p.key)));
    if (reason) throw new BadRequestException(reason);
    await this.update(row.id, {
      paragraphs: clean,
      source: 'manual',
      status: 'ok',
      statusReason: '',
      model: '',
      locked: lock,
      lockedAt: new Date(),
      generatedAt: new Date(),
    });
    return this.detail(type, id);
  }

  // Back to automatic: written again right away when due
  async unlock(type: AnalysisTarget, id: number) {
    const row = await this.existingRow(type, id);
    await this.update(row.id, { locked: null, lockedAt: null });
    await this.refresh({ ...row, locked: null, lockedAt: null }, 'enable');
    return this.detail(type, id);
  }
}

// What the text was written from, for the panel and debugging
function compactFacts(found: Facts): Record<string, unknown> {
  if (found.type === 'product') {
    const { analysis, peers } = found.facts;
    return { analysis, peers: peers && { ...peers, items: undefined } };
  }
  const { analysis, productCount, pricedCount, minPrice, priceUpdatedAt } = found.facts;
  return { analysis, productCount, pricedCount, minPrice, priceUpdatedAt };
}
