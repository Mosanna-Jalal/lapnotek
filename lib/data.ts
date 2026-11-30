import { cacheLife, cacheTag } from "next/cache";
import { CATALOG, COUPONS } from "./catalog";
import { reportDbError, withDb } from "./mongodb";
import type { Coupon, Product } from "./types";

export type DataSource = "mongodb" | "demo";

interface CatalogResult {
  source: DataSource;
  products: Product[];
}

// Used if the database stops answering, so that a hiccup never swaps the real
// stock and prices for the demo ones.
const globalForCatalog = globalThis as typeof globalThis & { __lapnotekCatalog?: Product[] };

/** Mongo documents can carry BSON types; cached values must be plain JSON. */
function plain<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * The whole catalogue, cached for a minute. It is small enough to filter in
 * memory, which keeps every listing page static and instant.
 */
async function loadCatalog(): Promise<CatalogResult> {
  "use cache";
  cacheLife("minutes");
  cacheTag("products");

  try {
    const docs = await withDb((db) =>
      db.collection("products").find({}, { projection: { _id: 0 } }).sort({ sort: 1 }).toArray(),
    );
    if (docs && docs.length > 0) {
      const products = plain<Product[]>(docs);
      globalForCatalog.__lapnotekCatalog = products;
      return { source: "mongodb", products };
    }
  } catch (error) {
    reportDbError("read products", error);
    const lastRead = globalForCatalog.__lapnotekCatalog;
    if (lastRead) return { source: "mongodb", products: lastRead };
  }
  return { source: "demo", products: CATALOG };
}

export async function getProducts(): Promise<Product[]> {
  return (await loadCatalog()).products;
}

export async function getDataSource(): Promise<DataSource> {
  return (await loadCatalog()).source;
}

export async function getProduct(slug: string): Promise<Product | null> {
  const products = await getProducts();
  return products.find((p) => p.slug === slug) ?? null;
}

export async function getRelatedProducts(product: Product, limit = 4): Promise<Product[]> {
  const products = await getProducts();
  const others = products.filter((p) => p.slug !== product.slug && p.category === product.category);
  const score = (p: Product) =>
    (p.brand === product.brand ? 2 : 0) +
    p.useCases.filter((u) => product.useCases.includes(u)).length;
  return others.sort((a, b) => score(b) - score(a) || a.sort - b.sort).slice(0, limit);
}

/** Coupons are read fresh so a code switched off in the database stops working. */
export async function findCoupon(code: string): Promise<Coupon | null> {
  const wanted = code.trim().toUpperCase();
  if (!wanted) return null;

  try {
    const found = await withDb(async (db) => {
      const coupons = db.collection("coupons");
      const doc = await coupons.findOne(
        { code: wanted, active: { $ne: false } },
        { projection: { _id: 0, active: 0 } },
      );
      return { doc, seeded: doc !== null || (await coupons.estimatedDocumentCount()) > 0 };
    });
    if (found?.doc) return plain<Coupon>(found.doc);
    if (found?.seeded) return null;
  } catch (error) {
    reportDbError("check a coupon", error);
  }
  return COUPONS.find((c) => c.code === wanted) ?? null;
}

/** The lightweight shape used by cards, search, the wishlist and cart cross-sells. */
export interface ProductSummary {
  slug: string;
  name: string;
  brand: string;
  category: Product["category"];
  subcategory?: string;
  image: string;
  hoverImage?: string;
  price: number;
  mrp: number;
  grade?: Product["grade"];
  variantId: string;
  variantLabel: string;
  variantCount: number;
  stock: number;
  rating: number;
  reviews: number;
  tagline: string;
  badge?: string;
  deal: boolean;
  featured: boolean;
  useCases: Product["useCases"];
  highlights: string[];
  sort: number;
}

export function summarize(product: Product): ProductSummary {
  const first = product.variants[0];
  return {
    slug: product.slug,
    name: product.name,
    brand: product.brand,
    category: product.category,
    subcategory: product.subcategory,
    image: product.images[0],
    hoverImage: product.images[1],
    price: first.price,
    mrp: first.mrp,
    grade: product.grade,
    variantId: first.id,
    variantLabel: first.label,
    variantCount: product.variants.length,
    stock: first.stock,
    rating: product.rating,
    reviews: product.reviews,
    tagline: product.tagline,
    badge: product.badge,
    deal: Boolean(product.deal),
    featured: Boolean(product.featured),
    useCases: product.useCases,
    highlights: product.highlights.slice(0, 3),
    sort: product.sort,
  };
}

export async function getSummaries(): Promise<ProductSummary[]> {
  return (await getProducts()).map(summarize);
}

/** Offers shown on the cart page. Validation always happens again on the server. */
export async function getPublicCoupons(): Promise<Coupon[]> {
  "use cache";
  cacheLife("minutes");
  cacheTag("coupons");

  try {
    const docs = await withDb((db) =>
      db
        .collection("coupons")
        .find({ active: { $ne: false } }, { projection: { _id: 0, active: 0 } })
        .toArray(),
    );
    if (docs && docs.length > 0) return plain<Coupon[]>(docs);
  } catch (error) {
    reportDbError("read coupons", error);
  }
  return COUPONS;
}
