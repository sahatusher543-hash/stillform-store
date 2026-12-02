import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  setDoc,
  where,
  writeBatch,
  type DocumentData,
} from "firebase/firestore";
import type { AdminCatalog, OrderDetail, OrderStatus, OrderSummary, Overview, PaymentStatus } from "@/admin/api";
import { localCatalog } from "@/catalog/local";
import type { Catalog, Category, CheckoutMethod, Collection, Colorway, Lookbook, MediaAsset, Product, ProductStatus, StoreSettings, Variant } from "@/catalog/types";
import type { PlacedOrder } from "@/checkout/checkout";
import { auth, BackendError, db } from "./firebase";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Args = Record<string, any>;

interface StoreConfigDoc {
  settings: StoreSettings;
  categories: Category[];
  media: Record<string, MediaAsset>;
  collections: Collection[];
  lookbooks: Lookbook[];
  seededAt?: string;
}

type PrivateSettingsDoc = AdminCatalog["privateSettings"];

const STORE_COLLECTION = "store";
const CONFIG_DOC = "config";
const PRIVATE_DOC = "private";
const PRODUCTS_COLLECTION = "products";
const ORDERS_COLLECTION = "orders";
const ADMINS_COLLECTION = "admins";

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const list = (value: unknown): string[] => (Array.isArray(value) ? value.map((v) => text(v)).filter(Boolean) : []);
const skuFor = (product: string, colorway: string, size: string) =>
  `${product}-${colorway}-${size}`.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toUpperCase();
const key = (productId: string, colorwayId: string) => `${productId}:${colorwayId}`;

function fail(message: string, detail?: string): never {
  throw new BackendError({ message, details: detail });
}

function requireDb() {
  if (!db) fail("backend_not_configured");
  return db;
}

function requireAuthUid(): string {
  const uid = auth?.currentUser?.uid;
  if (!uid) fail("not_authorized");
  return uid;
}

/** Recursively strips undefined object properties because Firestore rejects undefined values. */
function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return value;
}

function wrapFirebaseError(err: unknown): never {
  if (err instanceof BackendError) throw err;
  const code = (err as { code?: string })?.code ?? "";
  const msg = err instanceof Error ? err.message : String(err);
  if (code === "permission-denied" || /permission[- ]denied|insufficient permissions/i.test(msg)) {
    throw new BackendError({ message: "permission denied", code, details: msg });
  }
  throw new BackendError({ message: msg || "firebase_error", code });
}

function assertPublishable(product: Product) {
  if (!(product.price > 0 && product.sizes.length > 0)) fail("not_publishable", "price_or_sizes");
  if (product.colorways.length === 0) fail("not_publishable", "colorways");
  const missing = product.colorways.find((c) => !c.media.front);
  if (missing) fail("not_publishable", `front_image:${missing.name}`);
}

function usedMedia(catalog: Pick<Catalog, "products" | "lookbooks" | "settings">): Set<string> {
  const used = new Set<string>();
  catalog.products.forEach((p) =>
    p.colorways.forEach((c) =>
      [c.media.front, c.media.back, c.media.side, ...c.media.gallery, ...(c.media.lifestyle ?? []), ...(c.media.details ?? [])].forEach((m) => m && used.add(m)),
    ),
  );
  catalog.lookbooks.forEach((b) => b.spreads.forEach((s) => s.looks.forEach((l) => l.mediaId && used.add(l.mediaId))));
  if (catalog.settings.home.statement.mediaId) used.add(catalog.settings.home.statement.mediaId);
  return used;
}

function toStorefrontView(config: StoreConfigDoc, activeProducts: Product[]): Catalog {
  const activeIds = new Set(activeProducts.map((p) => p.id));
  const hasFront = (productId: string, colorwayId: string) =>
    Boolean(activeProducts.find((p) => p.id === productId)?.colorways.find((c) => c.id === colorwayId)?.media.front);
  const lookbooks: Lookbook[] = config.lookbooks
    .filter((b) => b.published !== false)
    .map((b) => ({
      ...b,
      spreads: b.spreads
        .filter((s) => s.published !== false)
        .map((s) => ({
          ...s,
          looks: s.looks
            .filter((l) => l.published !== false)
            .map((l) => ({ ...l, pieces: l.pieces.filter((piece) => activeIds.has(piece.productId)) })),
        })),
    }));

  return {
    settings: {
      ...config.settings,
      rail: {
        ...config.settings.rail,
        placements: config.settings.rail.placements.filter((p) => activeIds.has(p.productId) && hasFront(p.productId, p.colorwayId)),
      },
      home: {
        ...config.settings.home,
        featuredProductIds: config.settings.home.featuredProductIds.filter((id) => activeIds.has(id)),
      },
    },
    categories: config.categories,
    media: config.media,
    products: activeProducts.map((p) => ({
      ...p,
      pairsWith: p.pairsWith?.filter((id) => activeIds.has(id)),
    })),
    collections: config.collections
      .filter((c) => c.published !== false)
      .map((c) => ({ ...c, productIds: c.productIds.filter((id) => activeIds.has(id)) })),
    lookbooks,
  };
}

function toAdminView(config: StoreConfigDoc, products: Product[], privateSettings: PrivateSettingsDoc): AdminCatalog {
  const onRail = new Set(config.settings.rail.placements.map((p) => `${p.productId}:${p.colorwayId}`));
  const featured = new Set(config.settings.home.featuredProductIds);
  return {
    settings: config.settings,
    categories: config.categories,
    media: config.media,
    collections: config.collections,
    lookbooks: config.lookbooks,
    products: products.map((product) => ({
      ...product,
      featured: featured.has(product.id),
      collectionIds: config.collections.filter((c) => c.productIds.includes(product.id)).map((c) => c.id),
      colorways: product.colorways.map((c) => ({ ...c, onRail: onRail.has(`${product.id}:${c.id}`) })),
    })),
    privateSettings,
  };
}

async function readStoreConfig(): Promise<StoreConfigDoc | null> {
  const firestore = requireDb();
  const snap = await getDoc(doc(firestore, STORE_COLLECTION, CONFIG_DOC));
  if (!snap.exists()) return null;
  return snap.data() as StoreConfigDoc;
}

async function readStoreConfigOrFail(): Promise<StoreConfigDoc> {
  const config = await readStoreConfig();
  if (!config) fail("store_not_initialized");
  return config;
}

async function readPrivateSettings(): Promise<PrivateSettingsDoc> {
  const firestore = requireDb();
  const snap = await getDoc(doc(firestore, STORE_COLLECTION, PRIVATE_DOC));
  if (!snap.exists()) return { orderNotificationEmail: null, notes: null };
  const data = snap.data() as Partial<PrivateSettingsDoc>;
  return {
    orderNotificationEmail: data.orderNotificationEmail ?? null,
    notes: data.notes ?? null,
  };
}

async function readAllProducts(): Promise<Product[]> {
  const firestore = requireDb();
  const snap = await getDocs(collection(firestore, PRODUCTS_COLLECTION));
  return snap.docs.map((d) => d.data() as Product).sort((a, b) => a.name.localeCompare(b.name));
}

async function readActiveProducts(): Promise<Product[]> {
  const firestore = requireDb();
  const snap = await getDocs(query(collection(firestore, PRODUCTS_COLLECTION), where("status", "==", "active")));
  return snap.docs.map((d) => d.data() as Product);
}

/** Checks if the signed-in user is in `admins/{uid}`. */
async function isAdmin(): Promise<boolean> {
  const firestore = requireDb();
  const uid = auth?.currentUser?.uid;
  if (!uid) return false;
  try {
    const snap = await getDoc(doc(firestore, ADMINS_COLLECTION, uid));
    return snap.exists();
  } catch {
    return false;
  }
}

/** Returns true if Firestore has not been seeded yet (`store/config` missing). */
export async function storeNeedsSetup(): Promise<boolean> {
  try {
    const config = await readStoreConfig();
    return config === null;
  } catch {
    return false;
  }
}

/**
 * First-time store bootstrap: registers the current signed-in user as an admin
 * in `admins/{uid}` and seeds Firestore with the starter STILLFORM collection.
 * Firestore rules allow creating `admins/{uid}` only while `store/config` does not exist.
 */
export async function initializeStoreWithDemo(): Promise<void> {
  const firestore = requireDb();
  const user = auth?.currentUser;
  if (!user) fail("not_authorized");

  try {
    const existingConfig = await readStoreConfig();
    if (existingConfig) fail("already_initialized");

    const batch = writeBatch(firestore);
    batch.set(doc(firestore, ADMINS_COLLECTION, user.uid), {
      uid: user.uid,
      email: user.email ?? "",
      role: "admin",
      createdAt: new Date().toISOString(),
    });

    const starterConfig: StoreConfigDoc = {
      settings: {
        ...localCatalog.settings,
        checkout: localCatalog.settings.checkout
          ? { ...localCatalog.settings.checkout, enabled: false }
          : undefined,
      },
      categories: localCatalog.categories,
      media: localCatalog.media,
      collections: localCatalog.collections.map((c) => ({ ...c, published: c.published ?? true })),
      lookbooks: localCatalog.lookbooks.map((b) => ({ ...b, published: b.published ?? true })),
      seededAt: new Date().toISOString(),
    };
    batch.set(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(starterConfig) as DocumentData);

    batch.set(doc(firestore, STORE_COLLECTION, PRIVATE_DOC), {
      orderNotificationEmail: localCatalog.settings.contact?.email ?? null,
      notes: "",
    });

    for (const product of localCatalog.products) {
      batch.set(
        doc(firestore, PRODUCTS_COLLECTION, product.id),
        stripUndefined({ ...product, updatedAt: new Date().toISOString() }) as DocumentData,
      );
    }

    await batch.commit();
  } catch (err) {
    wrapFirebaseError(err);
  }
}

async function storefrontCatalog(): Promise<Catalog> {
  const config = await readStoreConfig();
  if (!config) {
    // Firestore is connected but not yet seeded by the owner; keep storefront
    // browsable with checkout closed until the owner initializes the store at /admin.
    return {
      ...localCatalog,
      settings: {
        ...localCatalog.settings,
        checkout: localCatalog.settings.checkout
          ? { ...localCatalog.settings.checkout, enabled: false }
          : undefined,
      },
    };
  }
  const active = await readActiveProducts();
  // Keep local catalog order for seeded items so rail/grid remain predictable.
  const orderIndex = new Map(localCatalog.products.map((p, i) => [p.id, i]));
  active.sort((a, b) => (orderIndex.get(a.id) ?? 999) - (orderIndex.get(b.id) ?? 999) || a.name.localeCompare(b.name));
  return toStorefrontView(config, active);
}

async function adminCatalog(): Promise<AdminCatalog> {
  requireAuthUid();
  const [config, products, privateSettings] = await Promise.all([
    readStoreConfigOrFail(),
    readAllProducts(),
    readPrivateSettings(),
  ]);
  return toAdminView(config, products, privateSettings);
}

async function saveProduct(p: Record<string, unknown>): Promise<{ id: string; slug: string; status: string }> {
  const firestore = requireDb();
  requireAuthUid();

  const slug = text(p.slug).toLowerCase();
  const id = text(p.id) || slug;
  const isNew = p.isNew === true;
  const status = (text(p.status) || "draft") as ProductStatus;
  if (!SLUG.test(slug) || slug.length > 80) fail("invalid_product", "slug");
  if (!["draft", "active", "archived"].includes(status)) fail("invalid_product", "status");
  const name = text(p.name);
  if (name.length < 1 || name.length > 120) fail("invalid_product", "name");
  const price = Number(p.price);
  if (!Number.isInteger(price) || price < 0 || price > 100_000_000) fail("invalid_product", "price");

  const [config, allProducts] = await Promise.all([readStoreConfigOrFail(), readAllProducts()]);
  if (!config.categories.some((c) => c.id === p.category)) fail("invalid_product", "category");

  const sizes = [...new Set(list(p.sizes))];
  if (sizes.length > 12 || sizes.some((s) => s.length > 24)) fail("invalid_product", "sizes");
  const colorways = Array.isArray(p.colorways) ? (p.colorways as Record<string, unknown>[]) : [];
  if (colorways.length < 1 || colorways.length > 12) fail("invalid_product", "colorways");

  const existing = allProducts.find((x) => x.id === id);
  if (isNew) {
    if (existing || allProducts.some((x) => x.slug === slug)) fail("slug_taken");
  } else {
    if (!existing) fail("product_not_found");
    if (allProducts.some((x) => x.slug === slug && x.id !== id)) fail("slug_taken");
  }

  const next: Product = {
    id,
    slug,
    name,
    category: String(p.category),
    status,
    price,
    summary: text(p.summary),
    description: text(p.description),
    details: list(p.details),
    composition: text(p.composition),
    care: list(p.care),
    fit: text(p.fit),
    fabric: text(p.fabric) || undefined,
    pairsWith: list(p.pairsWith)
      .filter((other) => other !== id && allProducts.some((x) => x.id === other))
      .slice(0, 6),
    sizes,
    colorways: [],
    variants: [],
    updatedAt: new Date().toISOString(),
  };

  const others = allProducts.filter((x) => x.id !== id);
  const seen: string[] = [];
  const rail: string[] = [];
  for (const raw of colorways) {
    const cid = text(raw.id).toLowerCase();
    if (!SLUG.test(cid) || cid.length > 60) fail("invalid_product", "colorway_id");
    if (seen.includes(cid)) fail("invalid_product", "colorway_duplicate");
    const cname = text(raw.name);
    if (cname.length < 1 || cname.length > 60) fail("invalid_product", "colorway_name");
    if (!/^#[0-9a-fA-F]{6}$/.test(String(raw.swatch ?? ""))) fail("invalid_product", "colorway_swatch");
    seen.push(cid);
    const m = (raw.media ?? {}) as Record<string, unknown>;
    const one = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    const many = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);
    const colorway: Colorway = {
      id: cid,
      name: cname,
      swatch: String(raw.swatch),
      media: {
        front: one(m.front) as string,
        back: one(m.back) as string,
        side: one(m.side),
        gallery: many(m.gallery),
        lifestyle: many(m.lifestyle),
        details: many(m.details),
      },
    };
    next.colorways.push(colorway);

    const stock = (raw.stock ?? {}) as Record<string, unknown>;
    const base = (raw.stockBase ?? {}) as Record<string, unknown>;
    for (const size of sizes) {
      const sku = skuFor(id, cid, size);
      if (others.some((x) => x.variants.some((v) => v.sku === sku))) fail("sku_conflict", sku);
      let desired = Number(stock[size] ?? 0);
      if (!Number.isInteger(desired) || desired < 0 || desired > 1_000_000) fail("invalid_product", "stock");
      const current = existing?.variants.find((v) => v.sku === sku)?.stock;
      const baseline = base[size] == null ? undefined : Number(base[size]);
      if (current !== undefined && baseline !== undefined && Number.isFinite(baseline)) {
        desired = Math.max(0, current + (desired - baseline));
      }
      next.variants.push({ sku, colorwayId: cid, size, stock: desired } satisfies Variant);
    }
    if (raw.onRail === true) rail.push(cid);
  }

  if (status === "active") assertPublishable(next);

  const placements = config.settings.rail.placements.filter((pl) => pl.productId !== id || seen.includes(pl.colorwayId));
  for (const cid of seen) {
    const has = placements.some((pl) => pl.productId === id && pl.colorwayId === cid);
    if (rail.includes(cid) && !has) placements.push({ productId: id, colorwayId: cid });
    if (!rail.includes(cid) && has) {
      placements.splice(
        placements.findIndex((pl) => pl.productId === id && pl.colorwayId === cid),
        1,
      );
    }
  }
  config.settings.rail.placements = placements;

  const featured = config.settings.home.featuredProductIds.filter((x) => x !== id);
  if (p.featured === true) {
    const at = config.settings.home.featuredProductIds.indexOf(id);
    if (at >= 0) featured.splice(at, 0, id);
    else featured.push(id);
  }
  config.settings.home.featuredProductIds = featured;

  const memberOf = new Set(list(p.collectionIds));
  for (const c of config.collections) {
    if (memberOf.has(c.id) && !c.productIds.includes(id)) c.productIds.push(id);
    if (!memberOf.has(c.id)) c.productIds = c.productIds.filter((x) => x !== id);
  }

  const batch = writeBatch(firestore);
  batch.set(doc(firestore, PRODUCTS_COLLECTION, id), stripUndefined(next) as DocumentData);
  batch.set(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(config) as DocumentData);
  await batch.commit();

  return { id, slug, status };
}

async function setProductStatus(productId: string, status: string) {
  const firestore = requireDb();
  requireAuthUid();
  if (!["draft", "active", "archived"].includes(status)) fail("invalid_product", "status");
  const ref = doc(firestore, PRODUCTS_COLLECTION, productId);
  const snap = await getDoc(ref);
  if (!snap.exists()) fail("product_not_found");
  const product = snap.data() as Product;
  product.status = status as ProductStatus;
  product.updatedAt = new Date().toISOString();
  if (status === "active") assertPublishable(product);
  await setDoc(ref, stripUndefined(product) as DocumentData);
}

async function deleteProduct(productId: string) {
  const firestore = requireDb();
  requireAuthUid();
  const [config, allProducts] = await Promise.all([readStoreConfigOrFail(), readAllProducts()]);
  const target = allProducts.find((p) => p.id === productId);
  if (!target) fail("product_not_found");

  config.settings.rail.placements = config.settings.rail.placements.filter((p) => p.productId !== productId);
  config.settings.home.featuredProductIds = config.settings.home.featuredProductIds.filter((id) => id !== productId);
  config.collections.forEach((c) => {
    c.productIds = c.productIds.filter((id) => id !== productId);
  });
  config.lookbooks.forEach((b) =>
    b.spreads.forEach((s) =>
      s.looks.forEach((l) => {
        l.pieces = l.pieces.filter((piece) => piece.productId !== productId);
      }),
    ),
  );

  const batch = writeBatch(firestore);
  batch.delete(doc(firestore, PRODUCTS_COLLECTION, productId));
  for (const other of allProducts) {
    if (other.id !== productId && other.pairsWith?.includes(productId)) {
      batch.update(doc(firestore, PRODUCTS_COLLECTION, other.id), {
        pairsWith: other.pairsWith.filter((id) => id !== productId),
      });
    }
  }
  batch.set(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(config) as DocumentData);
  await batch.commit();
}

async function setRail(placements: { productId: string; colorwayId: string }[]) {
  const firestore = requireDb();
  requireAuthUid();
  if (!Array.isArray(placements) || placements.length > 24) fail("invalid_rail", "A rail holds up to 24 pieces.");
  const [config, products] = await Promise.all([readStoreConfigOrFail(), readAllProducts()]);
  const seen = new Set<string>();
  const next = placements.filter((pl) => !seen.has(key(pl.productId, pl.colorwayId)) && seen.add(key(pl.productId, pl.colorwayId)));
  for (const pl of next) {
    const colorway = products.find((x) => x.id === pl.productId)?.colorways.find((c) => c.id === pl.colorwayId);
    if (!colorway?.media.front) fail("invalid_rail", `front_image:${pl.productId}/${pl.colorwayId}`);
  }
  config.settings.rail.placements = next.map(({ productId, colorwayId }) => ({ productId, colorwayId }));
  await setDoc(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(config) as DocumentData);
}

async function setFeatured(ids: string[]) {
  const firestore = requireDb();
  requireAuthUid();
  const [config, products] = await Promise.all([readStoreConfigOrFail(), readAllProducts()]);
  config.settings.home.featuredProductIds = [...new Set<string>(ids ?? [])].filter((id) => products.some((x) => x.id === id));
  await setDoc(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(config) as DocumentData);
}

async function saveCollection(p: Record<string, unknown>): Promise<{ id: string }> {
  const firestore = requireDb();
  requireAuthUid();
  const slug = text(p.slug).toLowerCase();
  const id = text(p.id) || slug;
  if (!SLUG.test(slug)) fail("invalid_collection", "slug");
  const title = text(p.title);
  if (title.length < 1 || title.length > 120) fail("invalid_collection", "title");

  const [config, products] = await Promise.all([readStoreConfigOrFail(), readAllProducts()]);
  if (p.isNew === true && config.collections.some((c) => c.id === id || c.slug === slug)) fail("slug_taken");

  const next: Collection = {
    id,
    slug,
    title,
    season: text(p.season),
    summary: text(p.summary),
    published: p.published !== false,
    productIds: [...new Set(list(p.productIds))].filter((pid) => products.some((x) => x.id === pid)),
  };
  const at = config.collections.findIndex((c) => c.id === id);
  if (at >= 0) config.collections[at] = next;
  else config.collections.push(next);

  await setDoc(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(config) as DocumentData);
  return { id };
}

async function deleteCollection(collectionId: string) {
  const firestore = requireDb();
  requireAuthUid();
  const config = await readStoreConfigOrFail();
  config.collections = config.collections.filter((c) => c.id !== collectionId);
  await setDoc(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(config) as DocumentData);
}

async function saveLookbook(p: Record<string, unknown>) {
  const firestore = requireDb();
  requireAuthUid();
  const id = text(p.id);
  if (!SLUG.test(id)) fail("invalid_lookbook", "id");
  const title = text(p.title);
  if (title.length < 1 || title.length > 120) fail("invalid_lookbook", "title");
  const spreads = (Array.isArray(p.spreads) ? p.spreads : []) as Lookbook["spreads"];
  const spreadIds = new Set<string>();
  const lookIds = new Set<string>();
  for (const spread of spreads) {
    const n = spread.looks?.length ?? 0;
    const layout = spread.layout;
    if (!["cinematic", "pair", "pair-flip", "wide", "materials"].includes(layout)) fail("invalid_lookbook", "layout");
    if (
      ((layout === "cinematic" || layout === "wide") && n !== 1) ||
      ((layout === "pair" || layout === "pair-flip") && n !== 2) ||
      (layout === "materials" && (n < 2 || n > 3))
    ) {
      fail("invalid_lookbook", `frames:${layout}`);
    }
    if (!spread.id || spreadIds.has(spread.id)) fail("invalid_lookbook", "spread_id");
    spreadIds.add(spread.id);
    for (const look of spread.looks) {
      if (!look.id || lookIds.has(look.id)) fail("invalid_lookbook", "look_id");
      const lt = text(look.title);
      if (lt.length < 1 || lt.length > 120) fail("invalid_lookbook", "look_title");
      lookIds.add(look.id);
    }
  }

  const next: Lookbook = {
    id,
    title,
    season: text(p.season),
    summary: text(p.summary),
    published: p.published !== false,
    spreads: spreads.map((s) => ({
      ...s,
      note: text(s.note) || undefined,
      looks: s.looks.map((l) => ({
        ...l,
        tone: l.tone ?? "plaster",
        kind: l.kind ?? "campaign",
        mediaId: l.mediaId || undefined,
        pieces: (l.pieces ?? []).map((pc) => ({ ...pc, view: pc.view ?? "front" })),
      })),
    })),
  };

  const config = await readStoreConfigOrFail();
  const at = config.lookbooks.findIndex((b) => b.id === id);
  if (at >= 0) config.lookbooks[at] = next;
  else config.lookbooks.push(next);

  await setDoc(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(config) as DocumentData);
}

async function createMedia(p: Args): Promise<MediaAsset> {
  const firestore = requireDb();
  requireAuthUid();
  if (!/^(https?:\/\/|\/|data:image\/)/.test(String(p.src ?? ""))) fail("invalid_media", "src");
  const asset: MediaAsset = {
    id: `upload-${crypto.randomUUID().replace(/-/g, "")}`,
    src: p.src,
    alt: text(p.alt).slice(0, 500),
    width: Number(p.width),
    height: Number(p.height),
    origin: "uploaded",
    variants: p.variants ?? [],
    focus: p.focus || undefined,
    storagePath: p.storagePath || undefined,
  };
  const config = await readStoreConfigOrFail();
  config.media[asset.id] = asset;
  await setDoc(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(config) as DocumentData);
  return asset;
}

async function updateMedia(id: string, alt: string, focus: string | null) {
  const firestore = requireDb();
  requireAuthUid();
  const config = await readStoreConfigOrFail();
  const asset = config.media[id];
  if (asset) {
    asset.alt = text(alt).slice(0, 500);
    asset.focus = focus || undefined;
    await setDoc(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(config) as DocumentData);
  }
}

async function unusedMedia(): Promise<MediaAsset[]> {
  requireAuthUid();
  const [config, products] = await Promise.all([readStoreConfigOrFail(), readAllProducts()]);
  const used = usedMedia({ products, lookbooks: config.lookbooks, settings: config.settings });
  return Object.values(config.media).filter((m) => !used.has(m.id));
}

async function deleteMedia(ids: string[]) {
  const firestore = requireDb();
  requireAuthUid();
  const [config, products] = await Promise.all([readStoreConfigOrFail(), readAllProducts()]);
  const used = usedMedia({ products, lookbooks: config.lookbooks, settings: config.settings });
  const removed: { id: string; storagePath: string | null; variants: { src: string }[] }[] = [];
  for (const id of ids ?? []) {
    const asset = config.media[id];
    if (!asset || used.has(id)) continue;
    removed.push({ id, storagePath: asset.storagePath ?? null, variants: asset.variants ?? [] });
    delete config.media[id];
  }
  if (removed.length > 0) {
    await setDoc(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(config) as DocumentData);
  }
  return removed;
}

async function saveSettings(pub: Args, priv: Args | null) {
  const firestore = requireDb();
  requireAuthUid();
  const name = text(pub.name);
  if (name.length < 1 || name.length > 60) fail("invalid_settings", "name");
  if (!/^[A-Z]{3}$/.test(String(pub.currency ?? ""))) fail("invalid_settings", "currency");
  const methods = (pub.checkout?.methods ?? []) as CheckoutMethod[];
  if (
    !Array.isArray(methods) ||
    methods.some(
      (m) =>
        !["cod", "bank-transfer", "pickup"].includes(m.id) ||
        text(m.label).length < 1 ||
        text(m.label).length > 60 ||
        (m.instructions ?? "").length > 600,
    )
  ) {
    fail("invalid_settings", "checkout_methods");
  }
  const enabled = pub.checkout?.enabled === true;
  if (enabled && !methods.some((m) => m.enabled)) fail("invalid_settings", "checkout_needs_method");
  const flat = Number(pub.shipping?.flatRate ?? 0);
  const freeOver = pub.shipping?.freeOver == null ? null : Number(pub.shipping.freeOver);
  if (
    !Number.isInteger(flat) ||
    flat < 0 ||
    flat > 10_000_000 ||
    (freeOver !== null && (!Number.isInteger(freeOver) || freeOver < 0 || freeOver > 100_000_000))
  ) {
    fail("invalid_settings", "shipping");
  }

  const config = await readStoreConfigOrFail();
  const { settings } = config;
  config.settings = {
    ...settings,
    name,
    description: text(pub.description).slice(0, 600),
    currency: pub.currency,
    locale: pub.locale || settings.locale,
    lowStockThreshold: pub.lowStockThreshold ?? settings.lowStockThreshold,
    contact: pub.contact ?? {},
    rail: { ...(pub.rail ?? settings.rail), placements: settings.rail.placements },
    home: { ...(pub.home ?? settings.home), featuredProductIds: settings.home.featuredProductIds },
    footer: pub.footer ?? settings.footer,
    checkout: { enabled, methods },
    shipping: { flatRate: flat, freeOver, note: String(pub.shipping?.note ?? "").slice(0, 600) },
    policies: pub.policies ?? {},
  };

  const batch = writeBatch(firestore);
  batch.set(doc(firestore, STORE_COLLECTION, CONFIG_DOC), stripUndefined(config) as DocumentData);
  if (priv) {
    batch.set(doc(firestore, STORE_COLLECTION, PRIVATE_DOC), {
      orderNotificationEmail: text(priv.orderNotificationEmail) || null,
      notes: String(priv.notes ?? "").slice(0, 4000),
    });
  }
  await batch.commit();
}

const summary = (order: OrderDetail): OrderSummary => {
  const { items, events, ...rest } = order;
  void items;
  void events;
  return rest;
};

async function readAllOrders(): Promise<OrderDetail[]> {
  const firestore = requireDb();
  const snap = await getDocs(collection(firestore, ORDERS_COLLECTION));
  return snap.docs.map((d) => d.data() as OrderDetail).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function overview(): Promise<Overview> {
  requireAuthUid();
  const [config, products, orders] = await Promise.all([readStoreConfigOrFail(), readAllProducts(), readAllOrders()]);
  const since = Date.now() - 30 * 24 * 3_600_000;
  const recent30 = orders.filter((o) => Date.parse(o.createdAt) > since);
  return {
    currency: config.settings.currency,
    checkoutEnabled: config.settings.checkout?.enabled ?? false,
    revenue30: recent30.filter((o) => o.status !== "cancelled").reduce((sum, o) => sum + o.total, 0),
    orders30: recent30.length,
    awaiting: orders.filter((o) => o.status === "pending" || o.status === "confirmed").length,
    unpaid: orders.filter((o) => o.paymentStatus === "unpaid" && o.status !== "cancelled").length,
    recent: orders.slice(0, 6).map(summary),
    lowStock: products
      .filter((p) => p.status !== "archived")
      .flatMap((p) =>
        p.variants
          .filter((v) => v.stock <= config.settings.lowStockThreshold)
          .map((v) => ({
            sku: v.sku,
            productId: p.id,
            product: p.name,
            colorway: p.colorways.find((c) => c.id === v.colorwayId)?.name ?? v.colorwayId,
            size: v.size,
            stock: v.stock,
            status: p.status,
          })),
      )
      .sort((a, b) => a.stock - b.stock || a.product.localeCompare(b.product)),
    products: {
      active: products.filter((p) => p.status === "active").length,
      draft: products.filter((p) => p.status === "draft").length,
    },
  };
}

async function listOrders(search: string | null, status: string | null, limit = 50, offset = 0) {
  requireAuthUid();
  const q = text(search).toLowerCase();
  const all = await readAllOrders();
  const matches = all.filter(
    (o) => (!status || o.status === status) && (!q || [o.reference, o.email, o.name].some((v) => v.toLowerCase().includes(q))),
  );
  const cappedLimit = Math.min(Math.max(limit ?? 50, 1), 200);
  const cappedOffset = Math.max(offset ?? 0, 0);
  return { total: matches.length, orders: matches.slice(cappedOffset, cappedOffset + cappedLimit).map(summary) };
}

async function getOrder(reference: string): Promise<OrderDetail> {
  const firestore = requireDb();
  requireAuthUid();
  const snap = await getDoc(doc(firestore, ORDERS_COLLECTION, reference));
  if (!snap.exists()) fail("order_not_found");
  return snap.data() as OrderDetail;
}

const NEXT_STATUS: Record<OrderStatus, OrderStatus[]> = {
  pending: ["confirmed", "cancelled"],
  confirmed: ["shipped", "cancelled"],
  shipped: ["delivered"],
  delivered: [],
  cancelled: [],
};

async function updateOrder(reference: string, status: OrderStatus | null, payment: PaymentStatus | null, note: string | null): Promise<OrderDetail> {
  const firestore = requireDb();
  requireAuthUid();
  return runTransaction(firestore, async (tx) => {
    const orderRef = doc(firestore, ORDERS_COLLECTION, reference);
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists()) fail("order_not_found");
    const order = orderSnap.data() as OrderDetail;

    // Read all affected products before writing if cancelling.
    const touchedProducts = new Map<string, { ref: ReturnType<typeof doc>; product: Product }>();
    if (status && status !== order.status && status === "cancelled") {
      if (!NEXT_STATUS[order.status].includes(status)) fail("invalid_status_transition", `${order.status} -> ${status}`);
      for (const item of order.items) {
        if (!touchedProducts.has(item.productId)) {
          const pRef = doc(firestore, PRODUCTS_COLLECTION, item.productId);
          const pSnap = await tx.get(pRef);
          if (pSnap.exists()) touchedProducts.set(item.productId, { ref: pRef, product: pSnap.data() as Product });
        }
      }
    }

    const now = new Date().toISOString();
    if (status && status !== order.status) {
      if (!NEXT_STATUS[order.status].includes(status)) fail("invalid_status_transition", `${order.status} -> ${status}`);
      order.events.push({ kind: "status", from: order.status, to: status, note: null, createdAt: now });
      order.status = status;
      if (status === "cancelled") {
        for (const item of order.items) {
          const entry = touchedProducts.get(item.productId);
          const variant = entry?.product.variants.find((v) => v.sku === item.sku);
          if (variant) variant.stock += item.quantity;
        }
        order.restockedAt = now;
        for (const { ref, product } of touchedProducts.values()) {
          tx.set(ref, stripUndefined(product) as DocumentData);
        }
      }
    }

    if (payment && payment !== order.paymentStatus) {
      if (!((order.paymentStatus === "unpaid" && payment === "paid") || (order.paymentStatus === "paid" && payment === "refunded"))) {
        fail("invalid_payment_transition", `${order.paymentStatus} -> ${payment}`);
      }
      order.events.push({ kind: "payment", from: order.paymentStatus, to: payment, note: null, createdAt: now });
      order.paymentStatus = payment;
    }

    if (text(note)) {
      order.events.push({ kind: "note", from: null, to: null, note: text(note).slice(0, 1000), createdAt: now });
    }
    order.updatedAt = now;
    tx.set(orderRef, stripUndefined(order) as DocumentData);
    return order;
  });
}

async function placeOrder(body: Args): Promise<PlacedOrder> {
  const firestore = requireDb();
  const orderInput = (body.order ?? {}) as Args;
  const contact = (orderInput.contact ?? {}) as Args;
  const address = (orderInput.address ?? {}) as Args;
  const rawItems = Array.isArray(orderInput.items) ? (orderInput.items as { sku?: unknown; quantity?: unknown }[]) : [];

  if (rawItems.length < 1 || rawItems.length > 25) fail("invalid_items");
  const lines: { sku: string; quantity: number }[] = [];
  const seenSkus = new Set<string>();
  for (const raw of rawItems) {
    const sku = text(raw.sku);
    const qty = Number(raw.quantity);
    if (!sku || seenSkus.has(sku) || !Number.isInteger(qty) || qty < 1 || qty > 10) fail("invalid_items");
    seenSkus.add(sku);
    lines.push({ sku, quantity: qty });
  }

  const email = text(contact.email);
  const name = text(contact.name);
  const phone = text(contact.phone);
  const line1 = text(address.line1);
  const line2 = text(address.line2);
  const city = text(address.city);
  const region = text(address.region);
  const postalCode = text(address.postalCode);
  const country = text(address.country);
  const notes = text(orderInput.notes).slice(0, 1000);
  const paymentMethodId = text(orderInput.paymentMethod);

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) fail("invalid_contact", "email");
  if (name.length < 1 || name.length > 120) fail("invalid_contact", "name");
  if (phone.length < 5 || phone.length > 40 || !/^[0-9+()\-.\s]+$/.test(phone)) fail("invalid_contact", "phone");
  if (line1.length < 1 || line1.length > 200) fail("invalid_contact", "line1");
  if (city.length < 1 || city.length > 100) fail("invalid_contact", "city");
  if (postalCode.length < 1 || postalCode.length > 20) fail("invalid_contact", "postalCode");
  if (country.length < 2 || country.length > 60) fail("invalid_contact", "country");

  // Locate owning product documents for the requested SKUs before entering the transaction.
  const active = await readActiveProducts();
  const productIdBySku = new Map<string, string>();
  for (const product of active) {
    for (const v of product.variants) productIdBySku.set(v.sku, product.id);
  }
  const uniqueProductIds = [...new Set(lines.map((l) => productIdBySku.get(l.sku)).filter((x): x is string => Boolean(x)))];
  if (uniqueProductIds.length === 0) fail("unknown_item");

  return runTransaction(firestore, async (tx) => {
    const configRef = doc(firestore, STORE_COLLECTION, CONFIG_DOC);
    const configSnap = await tx.get(configRef);
    if (!configSnap.exists()) fail("checkout_unavailable");
    const config = configSnap.data() as StoreConfigDoc;

    if (!config.settings.checkout?.enabled) fail("checkout_unavailable");
    const method = (config.settings.checkout.methods ?? []).find((m) => m.id === paymentMethodId && m.enabled);
    if (!method) fail("invalid_payment_method");

    const productDocs = new Map<string, { ref: ReturnType<typeof doc>; product: Product }>();
    for (const pid of uniqueProductIds) {
      const pRef = doc(firestore, PRODUCTS_COLLECTION, pid);
      const pSnap = await tx.get(pRef);
      if (pSnap.exists()) productDocs.set(pid, { ref: pRef, product: pSnap.data() as Product });
    }

    const short: { sku: string; requested: number; available: number }[] = [];
    const orderItems: OrderDetail["items"] = [];

    for (const line of lines) {
      const pid = productIdBySku.get(line.sku);
      const entry = pid ? productDocs.get(pid) : undefined;
      if (!entry) fail("unknown_item");
      const { product } = entry;
      if (product.status !== "active") fail("unavailable_item");
      const variant = product.variants.find((v) => v.sku === line.sku);
      if (!variant) fail("unknown_item");
      if (variant.stock < line.quantity) {
        short.push({ sku: line.sku, requested: line.quantity, available: Math.max(0, variant.stock) });
        continue;
      }
      variant.stock -= line.quantity;
      const colorway = product.colorways.find((c) => c.id === variant.colorwayId);
      const imageSrc = colorway?.media.front ? (config.media[colorway.media.front]?.src ?? null) : null;
      orderItems.push({
        sku: line.sku,
        productId: product.id,
        colorwayId: variant.colorwayId,
        name: product.name,
        colorway: colorway?.name ?? variant.colorwayId,
        size: variant.size,
        unitPrice: product.price,
        quantity: line.quantity,
        lineTotal: product.price * line.quantity,
        imageSrc,
      });
    }

    if (short.length > 0) fail("insufficient_stock", JSON.stringify(short));

    const subtotal = orderItems.reduce((sum, i) => sum + i.lineTotal, 0);
    const flat = config.settings.shipping?.flatRate ?? 0;
    const freeOver = config.settings.shipping?.freeOver ?? null;
    const shipping = freeOver !== null && subtotal >= freeOver ? 0 : flat;
    const total = subtotal + shipping;

    const prefix = (config.settings.orderPrefix || "SF").replace(/[^A-Za-z0-9]/g, "").toUpperCase() || "SF";
    const suffix = Math.floor(100000 + Math.random() * 900000);
    const reference = `${prefix}-${suffix}`;
    const now = new Date().toISOString();

    const orderDoc: OrderDetail = {
      id: reference,
      reference,
      status: "pending",
      paymentStatus: "unpaid",
      paymentMethod: method.id,
      paymentMethodLabel: method.label,
      currency: config.settings.currency,
      subtotal,
      shipping,
      total,
      email,
      name,
      phone,
      address: { line1, line2, city, region, postalCode, country },
      notes,
      createdAt: now,
      updatedAt: now,
      restockedAt: null,
      itemCount: orderItems.reduce((sum, i) => sum + i.quantity, 0),
      items: orderItems,
      events: [{ kind: "status", from: null, to: "pending", note: null, createdAt: now }],
    };

    for (const { ref, product } of productDocs.values()) {
      tx.set(ref, stripUndefined(product) as DocumentData);
    }
    tx.set(doc(firestore, ORDERS_COLLECTION, reference), stripUndefined(orderDoc) as DocumentData);

    return {
      reference: orderDoc.reference,
      status: orderDoc.status,
      paymentStatus: orderDoc.paymentStatus,
      paymentMethod: orderDoc.paymentMethodLabel,
      paymentInstructions: method.instructions,
      currency: orderDoc.currency,
      subtotal: orderDoc.subtotal,
      shipping: orderDoc.shipping,
      total: orderDoc.total,
      email: orderDoc.email,
      createdAt: orderDoc.createdAt,
      items: orderDoc.items.map((item) => ({
        name: item.name,
        colorway: item.colorway,
        size: item.size,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        lineTotal: item.lineTotal,
        imageSrc: item.imageSrc,
      })),
    };
  });
}

const handlers: Record<string, (a: Args) => Promise<unknown>> = {
  storefront_catalog: () => storefrontCatalog(),
  is_admin: () => isAdmin(),
  admin_catalog: () => adminCatalog(),
  admin_overview: () => overview(),
  admin_save_product: (a) => saveProduct(a.p),
  admin_set_product_status: (a) => setProductStatus(a.p_product, a.p_status),
  admin_delete_product: (a) => deleteProduct(a.p_product),
  admin_set_rail: (a) => setRail(a.p_placements),
  admin_set_featured: (a) => setFeatured(a.p_products),
  admin_save_collection: (a) => saveCollection(a.p),
  admin_delete_collection: (a) => deleteCollection(a.p_collection),
  admin_save_lookbook: (a) => saveLookbook(a.p),
  admin_create_media: (a) => createMedia(a.p),
  admin_update_media: (a) => updateMedia(a.p_media, a.p_alt, a.p_focus),
  admin_unused_media: () => unusedMedia(),
  admin_delete_media: (a) => deleteMedia(a.p_ids),
  admin_save_settings: (a) => saveSettings(a.p_public, a.p_private),
  admin_orders: (a) => listOrders(a.p_search, a.p_status, a.p_limit, a.p_offset),
  admin_order: (a) => getOrder(a.p_reference),
  admin_update_order: (a) => updateOrder(a.p_reference, a.p_status, a.p_payment_status, a.p_note),
};

export async function firebaseCall<T>(fn: string, args: Args = {}): Promise<T> {
  const handler = handlers[fn];
  if (!handler) fail("backend_not_configured");
  try {
    return (await handler(args)) as T;
  } catch (err) {
    wrapFirebaseError(err);
  }
}

export async function firebaseInvoke<T>(fn: string, body: Args = {}): Promise<T> {
  if (fn !== "place-order") fail("backend_not_configured");
  try {
    return (await placeOrder(body)) as T;
  } catch (err) {
    wrapFirebaseError(err);
  }
}
