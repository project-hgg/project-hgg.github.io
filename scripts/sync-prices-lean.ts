import "dotenv/config";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { d1Client, escapeSqlValue } from "./d1-client";

interface TargetGame {
  id: string;
  slug: string;
  title: string;
  popularity: number | null;
  isTrending: number | boolean;
}

interface PurchaseLinkRow {
  gameId: string;
  storeName: string;
  url: string;
}

interface SnapshotRow {
  id: string;
  gameId: string;
  storeName: string;
  dealPrice: number;
  retailPrice: number;
  discountPercent: number;
  dealUrl: string;
  country: string;
  provider: string;
  updatedAt: number | string | null;
}

interface StoreDeal {
  storeName: string;
  dealPrice: number;
  retailPrice: number;
  discountPercent: number;
  dealUrl: string;
  currency: "USD";
}

const args = process.argv.slice(2);

function getArgValue(name: string, fallback: string): string {
  const eqArg = args.find((a) => a.startsWith(`--${name}=`));
  if (eqArg) return eqArg.slice(name.length + 3);
  const idx = args.indexOf(`--${name}`);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return fallback;
}

const LIMIT = Math.min(Math.max(parseInt(getArgValue("limit", "500"), 10) || 500, 1), 1000);
const ITCH_LIMIT = Math.min(Math.max(parseInt(getArgValue("itch-limit", "20"), 10) || 20, 0), 100);
const STEAM_BATCH_SIZE = Math.min(Math.max(parseInt(getArgValue("steam-batch", "25"), 10) || 25, 1), 40);
const HEARTBEAT_DAYS = 5;
const DRY_RUN = args.includes("--dry-run");
const SKIP_ITCH = args.includes("--no-itch");
const INCLUDE_WAE =
  args.includes("--wae") ||
  (!args.includes("--no-wae") && Boolean(process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID));

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const round2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;
const normTitle = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

function normalizeTimestampSec(raw: unknown): number {
  if (!raw) return 0;
  if (typeof raw === "number") return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  const parsed = Math.floor(new Date(String(raw)).getTime() / 1000);
  return Number.isFinite(parsed) ? parsed : 0;
}

function loadCuratedSlugs(): string[] {
  const slugs: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    const clean = String(raw || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9-_]/g, "");
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      slugs.push(clean);
    }
  };

  for (const relPath of ["docs/public/trendingTop50.json", "trendingTop50.json"]) {
    const p = path.resolve(relPath);
    if (!fs.existsSync(p)) continue;
    try {
      const items = JSON.parse(fs.readFileSync(p, "utf8"));
      if (Array.isArray(items)) {
        for (const it of items) push(it?.slug);
      }
      break;
    } catch {}
  }

  for (const relPath of ["docs/public/homepage-sections.md", "homepage-sections.md"]) {
    const p = path.resolve(relPath);
    if (!fs.existsSync(p)) continue;
    try {
      const md = fs.readFileSync(p, "utf8");
      for (const rawLine of md.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith("- ") && !line.startsWith("* ")) continue;
        let s = line.replace(/^[-*]\s+/, "").trim();
        if (s.includes("|")) s = s.split("|")[0].trim();
        if (s.includes("#")) s = s.split("#")[0].trim();
        push(s);
      }
      break;
    } catch {}
  }

  return slugs;
}

async function fetchWaeTopSlugs(limit = 200): Promise<string[]> {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !accountId) return [];

  const dataset = String(process.env.CF_ANALYTICS_DATASET || "hogamegata_studio").trim();
  if (!/^[a-zA-Z0-9_]{1,64}$/.test(dataset)) return [];

  const sql = `
    SELECT
      blob1 AS slug,
      SUM(_sample_interval) AS total
    FROM ${dataset}
    WHERE timestamp >= NOW() - INTERVAL '30' DAY
      AND blob2 IN ('view', 'store_click')
      AND blob1 != ''
    GROUP BY slug
    ORDER BY total DESC
    LIMIT ${limit}
    FORMAT JSON
  `;

  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "text/plain",
        },
        body: sql,
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!res.ok) return [];
    const data: any = await res.json();
    const rows = Array.isArray(data?.data) ? data.data : [];
    return rows.map((r: any) => String(r?.slug || "").toLowerCase().trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function fetchTargetGames(limit: number): Promise<TargetGame[]> {
  const curated = loadCuratedSlugs();
  const waeSlugs = INCLUDE_WAE ? await fetchWaeTopSlugs(200) : [];
  const prioritySlugs = [...new Set([...curated, ...waeSlugs])];

  const priorityRows: TargetGame[] = [];
  for (let i = 0; i < prioritySlugs.length; i += 80) {
    const chunk = prioritySlugs.slice(i, i + 80);
    const slugIn = chunk.map(escapeSqlValue).join(",");
    const { rows } = await d1Client.execute(
      `SELECT id, slug, title, popularity, isTrending FROM Game WHERE slug IN (${slugIn});`
    );
    priorityRows.push(...(rows as TargetGame[]));
  }

  const { rows: popularRows } = await d1Client.execute(
    `SELECT id, slug, title, popularity, isTrending FROM Game WHERE status != 'upcoming' ORDER BY isTrending DESC, popularity DESC, rating DESC LIMIT ${Math.min(limit * 2, 1800)};`
  );

  const bySlug = new Map<string, TargetGame>();
  for (const row of priorityRows) bySlug.set(row.slug, row);

  const selected: TargetGame[] = [];
  const seenIds = new Set<string>();

  for (const slug of prioritySlugs) {
    const g = bySlug.get(slug);
    if (g && !seenIds.has(g.id)) {
      seenIds.add(g.id);
      selected.push(g);
      if (selected.length >= limit) break;
    }
  }

  for (const g of popularRows as TargetGame[]) {
    if (selected.length >= limit) break;
    if (!seenIds.has(g.id)) {
      seenIds.add(g.id);
      selected.push(g);
    }
  }

  console.log(
    `[Top ${limit}] Selected ${selected.length} games (curated=${curated.length}, wae=${waeSlugs.length}).`
  );
  return selected;
}

async function fetchLinksAndSnapshotsForGames(gameIds: string[]) {
  const linksByGame = new Map<string, PurchaseLinkRow[]>();
  const snapsByGame = new Map<string, SnapshotRow[]>();

  for (let i = 0; i < gameIds.length; i += 100) {
    const chunk = gameIds.slice(i, i + 100);
    const idList = chunk.map(escapeSqlValue).join(",");
    const [linksRes, snapsRes] = await Promise.all([
      d1Client.execute(`SELECT gameId, storeName, url FROM PurchaseLink WHERE gameId IN (${idList});`),
      d1Client.execute(
        `SELECT id, gameId, storeName, dealPrice, retailPrice, discountPercent, dealUrl, country, provider, updatedAt FROM PriceSnapshot WHERE gameId IN (${idList}) AND country = 'US';`
      ),
    ]);

    for (const l of linksRes.rows as PurchaseLinkRow[]) {
      const arr = linksByGame.get(l.gameId) || [];
      arr.push(l);
      linksByGame.set(l.gameId, arr);
    }
    for (const s of snapsRes.rows as SnapshotRow[]) {
      const arr = snapsByGame.get(s.gameId) || [];
      arr.push(s);
      snapsByGame.set(s.gameId, arr);
    }
  }

  return { linksByGame, snapsByGame };
}

function extractSteamAppId(url: string): string | null {
  const m = String(url || "").match(/store\.steampowered\.com\/app\/(\d+)/i);
  return m ? m[1] : null;
}

function extractGogSlug(url: string): string | null {
  const m = String(url || "").match(/gog\.com\/(?:[a-z]{2}\/)?game\/([a-z0-9_-]+)/i);
  return m ? m[1].toLowerCase() : null;
}

function extractXboxBigId(url: string): string | null {
  const m = String(url || "").match(/\/(?:store\/[^/]+|p\/[^/]+)\/([A-Za-z0-9]{12})(?:\/|$|\?)/i);
  return m ? m[1].toUpperCase() : null;
}

async function fetchJsonSafe(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 8000
): Promise<Response | null> {
  try {
    return await fetch(url, {
      headers: { "User-Agent": BROWSER_UA, Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
}

async function fetchSteamPrices(appIdToGames: Map<string, string[]>) {
  const dealsByGame = new Map<string, StoreDeal>();
  const appIds = Array.from(appIdToGames.keys());
  let batchReqs = 0;

  for (let i = 0; i < appIds.length; i += STEAM_BATCH_SIZE) {
    const batch = appIds.slice(i, i + STEAM_BATCH_SIZE);
    const url = `https://store.steampowered.com/api/appdetails?appids=${batch.join(",")}&filters=price_overview&cc=us`;
    let res = await fetchJsonSafe(url);
    batchReqs++;

    if (res && res.status === 429) {
      console.warn("[Steam] 429 hit; backing off 6s...");
      await sleep(6000);
      res = await fetchJsonSafe(url);
      batchReqs++;
    }

    if (res && res.ok) {
      try {
        const json: any = await res.json();
        for (const appId of batch) {
          const entry = json?.[appId];
          const po = entry?.success ? entry?.data?.price_overview : null;
          if (!po || (po.currency && po.currency !== "USD")) continue;
          const deal: StoreDeal = {
            storeName: "Steam",
            dealPrice: round2(po.final / 100),
            retailPrice: round2(po.initial / 100),
            discountPercent: Math.round(Number(po.discount_percent || 0)),
            dealUrl: `https://store.steampowered.com/app/${appId}/`,
            currency: "USD",
          };
          for (const gId of appIdToGames.get(appId) || []) {
            dealsByGame.set(gId, deal);
          }
        }
      } catch {}
    }

    if (i + STEAM_BATCH_SIZE < appIds.length) await sleep(1400);
  }

  console.log(`[Steam] ${dealsByGame.size} priced games across ${batchReqs} batch requests.`);
  return dealsByGame;
}

async function fetchGogPrices(gogTargets: Array<{ gameId: string; title: string; url: string }>) {
  const dealsByGame = new Map<string, StoreDeal>();
  if (gogTargets.length === 0) return dealsByGame;

  const discountedBySlug = new Map<string, StoreDeal>();
  let reqCount = 0;

  for (let page = 1; page <= 10; page++) {
    const url = `https://catalog.gog.com/v1/catalog?limit=48&page=${page}&discounted=eq:true&productType=in:game,pack&countryCode=US&currencyCode=USD&locale=en-US`;
    const res = await fetchJsonSafe(url);
    reqCount++;
    if (!res || !res.ok) break;
    let data: any;
    try {
      data = await res.json();
    } catch {
      break;
    }
    const products = Array.isArray(data?.products) ? data.products : [];
    for (const p of products) {
      const amountFinal = parseFloat(String(p?.price?.finalMoney?.amount ?? ""));
      const amountBase = parseFloat(String(p?.price?.baseMoney?.amount ?? amountFinal));
      if (!Number.isFinite(amountFinal)) continue;
      const slug = String(p?.slug || "").toLowerCase();
      if (!slug) continue;
      const deal: StoreDeal = {
        storeName: "GOG",
        dealPrice: round2(amountFinal),
        retailPrice: round2(Number.isFinite(amountBase) ? amountBase : amountFinal),
        discountPercent: Math.max(0, Math.round(Number(p?.price?.discountPercentage ?? 0))),
        dealUrl: `https://www.gog.com/en/game/${slug}`,
        currency: "USD",
      };
      discountedBySlug.set(slug, deal);
      discountedBySlug.set(slug.replace(/[^a-z0-9]/g, ""), deal);
    }
    if (!data?.pages || page >= data.pages) break;
    await sleep(400);
  }

  for (const target of gogTargets) {
    const gogSlug = extractGogSlug(target.url);
    if (!gogSlug) continue;

    const bulkHit = discountedBySlug.get(gogSlug) || discountedBySlug.get(gogSlug.replace(/[^a-z0-9]/g, ""));
    if (bulkHit) {
      dealsByGame.set(target.gameId, bulkHit);
      continue;
    }

    const cachedIdMatch = target.url.match(/gogId=(\d+)/i);
    let gogId = cachedIdMatch ? cachedIdMatch[1] : null;
    if (!gogId) {
      const searchRes = await fetchJsonSafe(
        `https://catalog.gog.com/v1/catalog?order=desc:popularity&limit=10&query=like:${encodeURIComponent(gogSlug)}`
      );
      reqCount++;
      if (searchRes && searchRes.ok) {
        try {
          const sData: any = await searchRes.json();
          const products = Array.isArray(sData?.products) ? sData.products : [];
          const hit =
            products.find((p: any) => String(p.slug || "").toLowerCase() === gogSlug) ||
            products.find(
              (p: any) =>
                String(p.slug || "")
                  .toLowerCase()
                  .replace(/[^a-z0-9]/g, "") === gogSlug.replace(/[^a-z0-9]/g, "")
            );
          if (hit?.id) gogId = String(hit.id);
        } catch {}
      }
      await sleep(500);
    }

    if (!gogId) continue;

    const priceRes = await fetchJsonSafe(`https://api.gog.com/products/${gogId}/prices?countryCode=US`);
    reqCount++;
    if (priceRes && priceRes.ok) {
      try {
        const pData: any = await priceRes.json();
        const priceObj = pData?._embedded?.prices?.[0];
        if (priceObj && (!priceObj.currency?.code || priceObj.currency.code === "USD")) {
          const finalPrice = round2(parseFloat(String(priceObj.finalPrice || "0").replace(/[^0-9]/g, "")) / 100);
          const basePrice = round2(parseFloat(String(priceObj.basePrice || "0").replace(/[^0-9]/g, "")) / 100);
          const discountPercent =
            basePrice > 0 ? Math.max(0, Math.round(((basePrice - finalPrice) / basePrice) * 100)) : 0;
          dealsByGame.set(target.gameId, {
            storeName: "GOG",
            dealPrice: finalPrice,
            retailPrice: basePrice,
            discountPercent,
            dealUrl: `https://www.gog.com/en/game/${gogSlug}`,
            currency: "USD",
          });
        }
      } catch {}
    }
    await sleep(600);
  }

  console.log(
    `[GOG] ${dealsByGame.size} priced games across ${reqCount} requests (bulk sales cached: ${Math.floor(discountedBySlug.size / 2)}).`
  );
  return dealsByGame;
}

async function fetchEpicFreebies(gamesByNormTitle: Map<string, TargetGame>) {
  const dealsByGame = new Map<string, StoreDeal>();
  let healthy = false;

  const res = await fetchJsonSafe(
    "https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=en-US&country=US&allowCountries=US",
    { Referer: "https://store.epicgames.com/", Origin: "https://store.epicgames.com" }
  );

  if (!res || !res.ok) {
    console.warn(`[Epic] Freebies check skipped gracefully (HTTP ${res?.status ?? "network_error"}).`);
    return { healthy, dealsByGame };
  }

  try {
    const json: any = await res.json();
    const elements = json?.data?.Catalog?.searchStore?.elements || [];
    healthy = Array.isArray(elements);
    const now = Date.now();

    for (const el of elements) {
      const promoGroup = el?.promotions?.promotionalOffers?.[0]?.promotionalOffers?.[0];
      const origCents = Number(el?.price?.totalPrice?.originalPrice ?? 0);
      const discCents = Number(el?.price?.totalPrice?.discountPrice ?? -1);
      if (!promoGroup || discCents !== 0 || origCents <= 0) continue;

      const startMs = new Date(promoGroup.startDate).getTime();
      const endMs = new Date(promoGroup.endDate).getTime();
      if (!(now >= startMs && now <= endMs)) continue;

      const match = gamesByNormTitle.get(normTitle(el.title));
      if (!match) continue;

      const slug = el.productSlug || el.catalogNs?.mappings?.[0]?.pageSlug || el.urlSlug;
      if (!slug) continue;

      dealsByGame.set(match.id, {
        storeName: "Epic Games Store",
        dealPrice: 0,
        retailPrice: round2(origCents / 100),
        discountPercent: 100,
        dealUrl: `https://store.epicgames.com/en-US/p/${String(slug).replace(/^\/+/, "")}`,
        currency: "USD",
      });
    }
  } catch {}

  console.log(`[Epic] Freebies healthy=${healthy}, matched=${dealsByGame.size} active 100% OFF promos.`);
  return { healthy, dealsByGame };
}

async function fetchXboxPrices(bigIdToTargets: Map<string, Array<{ gameId: string; url: string }>>) {
  const dealsByGame = new Map<string, StoreDeal>();
  const bigIds = Array.from(bigIdToTargets.keys());
  if (bigIds.length === 0) return dealsByGame;

  let reqs = 0;
  for (let i = 0; i < bigIds.length; i += 20) {
    const chunk = bigIds.slice(i, i + 20);
    const url = `https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds=${chunk.join(",")}&market=US&languages=en-us&fieldsTemplate=Details`;
    const res = await fetchJsonSafe(url);
    reqs++;
    if (res && res.ok) {
      try {
        const json: any = await res.json();
        const products = Array.isArray(json?.Products) ? json.Products : [];
        for (const p of products) {
          const bigId = String(p?.ProductId || "").toUpperCase();
          if (!bigId) continue;

          // Only accept purchasable full SKUs (ignore Redeem-only editions, trials, or Game Pass license rows)
          let chosenPrice: { listPrice: number; msrp: number } | null = null;
          for (const skuEntry of p?.DisplaySkuAvailabilities || []) {
            if (skuEntry?.Sku?.SkuType === "trial") continue;
            for (const av of skuEntry?.Availabilities || []) {
              const actions = Array.isArray(av?.Actions) ? av.Actions : [];
              if (!actions.includes("Purchase")) continue;
              if (Array.isArray(av?.Remediations) && av.Remediations.length > 0) continue;
              const priceObj = av?.OrderManagementData?.Price;
              if (!priceObj || (priceObj.CurrencyCode && priceObj.CurrencyCode !== "USD")) continue;
              const candidateList = round2(priceObj.ListPrice);
              const candidateMsrp = round2(priceObj.MSRP || candidateList);
              if (candidateList < 0) continue;
              if (!chosenPrice || candidateList < chosenPrice.listPrice) {
                chosenPrice = { listPrice: candidateList, msrp: candidateMsrp };
              }
            }
          }
          if (!chosenPrice) continue;

          const { listPrice, msrp } = chosenPrice;
          const discountPercent = msrp > 0 && msrp > listPrice ? Math.round(((msrp - listPrice) / msrp) * 100) : 0;
          for (const target of bigIdToTargets.get(bigId) || []) {
            dealsByGame.set(target.gameId, {
              storeName: "Microsoft Store",
              dealPrice: listPrice,
              retailPrice: msrp,
              discountPercent,
              dealUrl: target.url,
              currency: "USD",
            });
          }
        }
      } catch {}
    }
    if (i + 20 < bigIds.length) await sleep(500);
  }

  console.log(`[Microsoft Store] ${dealsByGame.size} priced games across ${reqs} batch requests.`);
  return dealsByGame;
}

async function fetchItchPrices(
  itchTargets: Array<{ gameId: string; title: string; url: string }>,
  snapsByGame: Map<string, SnapshotRow[]>
) {
  const dealsByGame = new Map<string, StoreDeal>();
  if (SKIP_ITCH || ITCH_LIMIT === 0 || itchTargets.length === 0) return dealsByGame;

  const sorted = [...itchTargets].sort((a, b) => {
    const snapsA = snapsByGame.get(a.gameId) || [];
    const snapsB = snapsByGame.get(b.gameId) || [];
    const tsA = Math.max(
      0,
      ...snapsA.filter((s) => s.storeName === "itch.io").map((s) => normalizeTimestampSec(s.updatedAt))
    );
    const tsB = Math.max(
      0,
      ...snapsB.filter((s) => s.storeName === "itch.io").map((s) => normalizeTimestampSec(s.updatedAt))
    );
    return tsA - tsB;
  });

  const slice = sorted.slice(0, ITCH_LIMIT);
  let reqs = 0;

  for (const target of slice) {
    const cleanUrl = String(target.url || "").trim().replace(/\/purchase$/, "").replace(/\/+$/, "");
    if (!cleanUrl.startsWith("http")) continue;
    const jsonUrl = cleanUrl.endsWith("/data.json") ? cleanUrl : `${cleanUrl}/data.json`;

    const res = await fetchJsonSafe(jsonUrl, { Referer: "https://itch.io/" }, 5000);
    reqs++;

    if (!res) continue;
    if (res.status === 429 || res.status === 403) {
      console.warn(`[itch.io] Stopped itch loop cleanly after HTTP ${res.status} (requests=${reqs}).`);
      break;
    }
    if (res.ok) {
      try {
        const j: any = await res.json();
        const priceNum = typeof j.price === "string" ? parseFloat(j.price.replace(/[^0-9.]/g, "")) : NaN;
        const origNum =
          typeof j.original_price === "string" ? parseFloat(j.original_price.replace(/[^0-9.]/g, "")) : NaN;
        const dealPrice = Number.isFinite(priceNum) ? round2(priceNum) : 0;
        const retailPrice = Number.isFinite(origNum) ? round2(origNum) : dealPrice;
        let discountPercent = 0;
        if (typeof j?.sale?.rate === "number") {
          discountPercent = Math.round(j.sale.rate);
        } else if (retailPrice > 0 && retailPrice > dealPrice) {
          discountPercent = Math.round(((retailPrice - dealPrice) / retailPrice) * 100);
        }
        dealsByGame.set(target.gameId, {
          storeName: "itch.io",
          dealPrice,
          retailPrice,
          discountPercent: Math.max(0, discountPercent),
          dealUrl: cleanUrl.replace(/\/data\.json$/, ""),
          currency: "USD",
        });
      } catch {}
    }

    if (reqs < slice.length) await sleep(2500);
  }

  console.log(`[itch.io] ${dealsByGame.size}/${slice.length} sliced itch links synced (${reqs} requests).`);
  return dealsByGame;
}

async function main() {
  const start = Date.now();
  console.log(
    `[price-sync] Starting lean diff-sync (limit=${LIMIT}, dryRun=${DRY_RUN}, itchLimit=${SKIP_ITCH ? 0 : ITCH_LIMIT})...`
  );

  const games = await fetchTargetGames(LIMIT);
  if (games.length === 0) {
    console.log("[price-sync] No target games found.");
    return;
  }

  const gameIds = games.map((g) => g.id);
  const { linksByGame, snapsByGame } = await fetchLinksAndSnapshotsForGames(gameIds);

  const appIdToGames = new Map<string, string[]>();
  const gogTargets: Array<{ gameId: string; title: string; url: string }> = [];
  const xboxBigIdToTargets = new Map<string, Array<{ gameId: string; url: string }>>();
  const itchTargets: Array<{ gameId: string; title: string; url: string }> = [];
  const gamesByNormTitle = new Map<string, TargetGame>();

  for (const g of games) {
    gamesByNormTitle.set(normTitle(g.title), g);
    const links = linksByGame.get(g.id) || [];
    let addedGog = false;
    let addedItch = false;

    for (const link of links) {
      const sName = String(link.storeName || "").toLowerCase();
      const url = String(link.url || "");

      const appId = extractSteamAppId(url);
      if (appId) {
        const list = appIdToGames.get(appId) || [];
        if (!list.includes(g.id)) list.push(g.id);
        appIdToGames.set(appId, list);
      }

      if (!addedGog && (sName === "gog" || url.includes("gog.com/")) && extractGogSlug(url)) {
        gogTargets.push({ gameId: g.id, title: g.title, url });
        addedGog = true;
      }

      const bigId =
        sName.includes("xbox") || sName.includes("microsoft") || url.includes("xbox.com")
          ? extractXboxBigId(url)
          : null;
      if (bigId) {
        const list = xboxBigIdToTargets.get(bigId) || [];
        if (!list.some((x) => x.gameId === g.id)) list.push({ gameId: g.id, url });
        xboxBigIdToTargets.set(bigId, list);
      }

      if (!addedItch && (sName.includes("itch") || url.includes("itch.io"))) {
        itchTargets.push({ gameId: g.id, title: g.title, url });
        addedItch = true;
      }
    }
  }

  const [steamDeals, gogDeals, epicRes, xboxDeals, itchDeals] = await Promise.all([
    fetchSteamPrices(appIdToGames),
    fetchGogPrices(gogTargets),
    fetchEpicFreebies(gamesByNormTitle),
    fetchXboxPrices(xboxBigIdToTargets),
    fetchItchPrices(itchTargets, snapsByGame),
  ]);

  const desiredByGame = new Map<string, Map<string, StoreDeal>>();
  const addDeal = (gameId: string, deal: StoreDeal) => {
    const map = desiredByGame.get(gameId) || new Map<string, StoreDeal>();
    map.set(deal.storeName, deal);
    desiredByGame.set(gameId, map);
  };
  for (const [id, deal] of steamDeals) addDeal(id, deal);
  for (const [id, deal] of gogDeals) addDeal(id, deal);
  for (const [id, deal] of epicRes.dealsByGame) addDeal(id, deal);
  for (const [id, deal] of xboxDeals) addDeal(id, deal);
  for (const [id, deal] of itchDeals) addDeal(id, deal);

  const nowSec = Math.floor(Date.now() / 1000);
  const heartbeatCutoffSec = nowSec - HEARTBEAT_DAYS * 86400;

  const statements: string[] = [];
  let inserts = 0;
  let updates = 0;
  let heartbeats = 0;
  let deletes = 0;
  let unchanged = 0;

  for (const g of games) {
    const existingList = snapsByGame.get(g.id) || [];
    const byStore = new Map<string, SnapshotRow[]>();

    for (const row of existingList) {
      if (row.provider !== "direct" && row.provider !== "itch") continue;
      const list = byStore.get(row.storeName) || [];
      list.push(row);
      byStore.set(row.storeName, list);
    }

    const canonicalByStore = new Map<string, SnapshotRow>();
    for (const [storeName, rows] of byStore) {
      rows.sort((a, b) => normalizeTimestampSec(b.updatedAt) - normalizeTimestampSec(a.updatedAt));
      canonicalByStore.set(storeName, rows[0]);
      for (const dup of rows.slice(1)) {
        statements.push(`DELETE FROM PriceSnapshot WHERE id = ${escapeSqlValue(dup.id)};`);
        deletes++;
      }
    }

    if (epicRes.healthy) {
      const epicSnap = canonicalByStore.get("Epic Games Store");
      const activeFreebie = desiredByGame.get(g.id)?.get("Epic Games Store");
      if (epicSnap && !activeFreebie && Number(epicSnap.dealPrice) === 0 && Number(epicSnap.retailPrice) > 0) {
        statements.push(`DELETE FROM PriceSnapshot WHERE id = ${escapeSqlValue(epicSnap.id)};`);
        deletes++;
      }
    }

    const desiredMap = desiredByGame.get(g.id);
    if (!desiredMap) continue;

    for (const [storeName, deal] of desiredMap) {
      const existing = canonicalByStore.get(storeName);
      if (!existing) {
        const id = `ps_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
        statements.push(
          `INSERT INTO PriceSnapshot (id, gameId, storeName, dealPrice, retailPrice, discountPercent, dealUrl, currency, country, provider, updatedAt) VALUES (${escapeSqlValue(id)}, ${escapeSqlValue(g.id)}, ${escapeSqlValue(storeName)}, ${deal.dealPrice}, ${deal.retailPrice}, ${deal.discountPercent}, ${escapeSqlValue(deal.dealUrl)}, 'USD', 'US', 'direct', ${nowSec});`
        );
        inserts++;
        continue;
      }

      const priceChanged =
        round2(existing.dealPrice) !== deal.dealPrice ||
        round2(existing.retailPrice) !== deal.retailPrice ||
        Math.round(Number(existing.discountPercent || 0)) !== deal.discountPercent ||
        String(existing.dealUrl || "") !== deal.dealUrl;

      if (priceChanged) {
        statements.push(
          `UPDATE PriceSnapshot SET dealPrice = ${deal.dealPrice}, retailPrice = ${deal.retailPrice}, discountPercent = ${deal.discountPercent}, dealUrl = ${escapeSqlValue(deal.dealUrl)}, currency = 'USD', provider = 'direct', updatedAt = ${nowSec} WHERE id = ${escapeSqlValue(existing.id)};`
        );
        updates++;
      } else if (normalizeTimestampSec(existing.updatedAt) < heartbeatCutoffSec) {
        statements.push(`UPDATE PriceSnapshot SET updatedAt = ${nowSec} WHERE id = ${escapeSqlValue(existing.id)};`);
        heartbeats++;
      } else {
        unchanged++;
      }
    }
  }

  const estWriteUnits = statements.length * 3;
  console.log(
    `[price-sync] Diff summary: inserts=${inserts}, priceUpdates=${updates}, heartbeats=${heartbeats}, deletes=${deletes}, unchangedSkipped=${unchanged}, totalSql=${statements.length} (~${estWriteUnits} est D1 row writes).`
  );

  if (statements.length === 0) {
    console.log("[price-sync] Zero changes to apply to D1.");
  } else if (DRY_RUN) {
    console.log(`[price-sync] DRY RUN: skipped applying ${statements.length} SQL statements to D1.`);
  } else {
    console.log(`[price-sync] Applying ${statements.length} diff statements via D1 REST API...`);
    await d1Client.batch(statements, "write");
    console.log("[price-sync] Remote D1 diff-sync complete.");
  }

  console.log(`[price-sync] Finished in ${((Date.now() - start) / 1000).toFixed(1)}s.`);
}

main().catch((err) => {
  console.error("[price-sync] Fatal error:", err);
  process.exit(1);
});
