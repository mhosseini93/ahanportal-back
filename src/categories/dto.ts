import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { SLUG_MESSAGE, SLUG_PATTERN, trim } from '../content.js';
import { SECTION_SORTS, type SectionSort } from '../database/schema.js';

export class AttributeValuesQuery {
  @Transform(({ value }: { value: unknown }) => Number(value))
  @IsInt({ message: 'نوع کالا را انتخاب کنید' })
  typeId!: number;

  // "0" = only the type itself; anything else (or missing) includes sub-types
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => value !== '0' && value !== 'false')
  @IsBoolean()
  subtypes?: boolean;
}

// One part of a category's price list; the service checks keys against the type
export class CategorySectionDto {
  @IsInt({ message: 'نوع کالای هر بخش را انتخاب کنید' })
  productTypeId!: number;

  @Transform(trim)
  @IsString()
  @MaxLength(100, { message: 'عنوان بخش حداکثر ۱۰۰ کاراکتر است' })
  title!: string;

  @IsBoolean()
  includeSubtypes!: boolean;

  // Allowed values per attribute key; checked value by value in the service
  @IsObject({ message: 'فیلتر بخش معتبر نیست' })
  filters!: Record<string, string[]>;

  @IsArray()
  @ArrayMaxSize(2000, { message: 'تعداد کالاهای کنارگذاشته زیاد است' })
  @IsInt({ each: true })
  excludedIds!: number[];

  @IsArray()
  @ArrayMaxSize(20, { message: 'هر بخش حداکثر ۲۰ ستون دارد' })
  @IsString({ each: true })
  columns!: string[];

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (value === '' ? null : value))
  @IsString()
  groupBy?: string | null;

  // Missing = by the columns
  @IsOptional()
  @IsIn(SECTION_SORTS, { message: 'ترتیب جدول معتبر نیست' })
  sort?: SectionSort;
}

export class CategoryFaqDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'متن هر سوال متداول را وارد کنید' })
  @MaxLength(200, { message: 'هر سوال متداول حداکثر ۲۰۰ کاراکتر است' })
  q!: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'پاسخ هر سوال متداول را وارد کنید' })
  @MaxLength(2000, { message: 'پاسخ هر سوال متداول حداکثر ۲۰۰۰ کاراکتر است' })
  a!: string;
}

export class CategoryLinkDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'عنوان هر لینک بالای صفحه را وارد کنید' })
  @MaxLength(60, { message: 'عنوان هر لینک بالای صفحه حداکثر ۶۰ کاراکتر است' })
  label!: string;

  // Same addresses as the footer and header menu links
  @Transform(trim)
  @IsString()
  @Matches(/^(\/(?!\/)|#|https?:\/\/|tel:|mailto:)/, {
    message: 'آدرس لینک‌های بالای صفحه باید با / یا # یا https:// یا tel: یا mailto: شروع شود',
  })
  @MaxLength(300, { message: 'آدرس لینک حداکثر ۳۰۰ کاراکتر است' })
  href!: string;
}

// A breadcrumb item before the page; only site paths (the schema needs page URLs)
export class BreadcrumbItemDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'عنوان هر آیتم بردکرامب را وارد کنید' })
  @MaxLength(80, { message: 'عنوان هر آیتم بردکرامب حداکثر ۸۰ کاراکتر است' })
  label!: string;

  @Transform(trim)
  @IsString()
  @Matches(/^\/(?!\/)\S*$/, {
    message: 'آدرس آیتم‌های بردکرامب باید آدرس داخل سایت باشد و با / شروع شود (مثل /prices)',
  })
  @MaxLength(300, { message: 'آدرس آیتم بردکرامب حداکثر ۳۰۰ کاراکتر است' })
  href!: string;
}

export class UpsertCategoryDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'نام دسته را وارد کنید' })
  @MaxLength(60, { message: 'نام دسته حداکثر ۶۰ کاراکتر است' })
  name!: string;

  @Transform(trim)
  @IsString()
  @Matches(SLUG_PATTERN, { message: SLUG_MESSAGE })
  @MaxLength(80, { message: 'نامک حداکثر ۸۰ کاراکتر است' })
  slug!: string;

  @Transform(trim)
  @IsString()
  @MaxLength(300, { message: 'توضیح کوتاه حداکثر ۳۰۰ کاراکتر است' })
  description!: string;

  // Uploaded images are stored as relative /uploads/... paths
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && value.trim() === '' ? null : value,
  )
  @IsString()
  @Matches(/^(\/uploads\/|https:\/\/)/, { message: 'آدرس تصویر معتبر نیست' })
  @MaxLength(500)
  imageUrl?: string | null;

  @IsInt({ message: 'ترتیب باید عدد صحیح باشد' })
  @Min(0)
  @Max(1000)
  position!: number;

  @IsBoolean()
  showOnHome!: boolean;

  @IsBoolean()
  linkProducts!: boolean;

  // Attribute keys of the site's filters, in order; null/missing = automatic.
  // The service checks the keys exist.
  @IsOptional()
  @IsArray({ message: 'فیلترهای لیست قیمت معتبر نیستند' })
  @ArrayMaxSize(20, { message: 'لیست قیمت حداکثر ۲۰ فیلتر دارد' })
  @IsString({ each: true })
  filterKeys?: string[] | null;

  @IsBoolean()
  isActive!: boolean;

  // --- The price list page; empty = the site's default -------------------
  @Transform(trim)
  @IsString()
  @MaxLength(120, { message: 'عنوان H1 حداکثر ۱۲۰ کاراکتر است' })
  h1!: string;

  @Transform(trim)
  @IsString()
  @MaxLength(80, { message: 'عنوان بردکرامب حداکثر ۸۰ کاراکتر است' })
  breadcrumb!: string;

  // Items before the page, in order; null/missing = صفحه اصلی › قیمت روز آهن
  @IsOptional()
  @IsArray({ message: 'مسیر بردکرامب معتبر نیست' })
  @ArrayMaxSize(6, { message: 'بردکرامب حداکثر ۶ آیتم قبل از صفحه دارد' })
  @ValidateNested({ each: true })
  @Type(() => BreadcrumbItemDto)
  breadcrumbTrail?: BreadcrumbItemDto[] | null;

  // HTML from the rich-text editor; sanitized in the service
  @IsString()
  @MaxLength(100_000, { message: 'متن پایین صفحه خیلی طولانی است' })
  content!: string;

  @IsArray()
  @ArrayMaxSize(30, { message: 'هر دسته حداکثر ۳۰ سوال متداول دارد' })
  @ValidateNested({ each: true })
  @Type(() => CategoryFaqDto)
  faqs!: CategoryFaqDto[];

  // null/missing = the other price lists (automatic)
  @IsOptional()
  @IsArray({ message: 'لینک‌های بالای صفحه معتبر نیستند' })
  @ArrayMaxSize(40, { message: 'بالای صفحه حداکثر ۴۰ لینک دارد' })
  @ValidateNested({ each: true })
  @Type(() => CategoryLinkDto)
  topLinks?: CategoryLinkDto[] | null;

  @IsBoolean()
  robotsIndex!: boolean;

  @IsBoolean()
  robotsFollow!: boolean;

  // Empty/null = no redirect; a site path or an http(s) address
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() || null : value,
  )
  @IsString()
  @Matches(/^(\/(?!\/)|https?:\/\/)\S*$/, {
    message: 'آدرس ریدایرکت باید با / (آدرس داخل سایت) یا https:// شروع شود و فاصله نداشته باشد',
  })
  @MaxLength(500, { message: 'آدرس ریدایرکت حداکثر ۵۰۰ کاراکتر است' })
  redirectUrl?: string | null;

  // The category's price list, in order; replaces the saved sections
  @IsArray()
  @ArrayMaxSize(30, { message: 'هر دسته حداکثر ۳۰ بخش دارد' })
  @ValidateNested({ each: true })
  @Type(() => CategorySectionDto)
  sections!: CategorySectionDto[];
}
