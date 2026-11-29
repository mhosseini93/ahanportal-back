import { and, eq, isNull } from 'drizzle-orm';
import { categories } from '../database/schema.js';

// A category the site shows and links to: active and not redirected elsewhere.
// Every public list (homepage, /prices, links above a price list, the default
// header menu, a product's price lists, product page creation) uses this, so a
// redirected address is never linked or put in the sitemap.
export const publicCategorySql = () =>
  and(eq(categories.isActive, true), isNull(categories.redirectUrl));
