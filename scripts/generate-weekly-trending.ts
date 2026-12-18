import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

interface CatalogGame {
  i: string;
  t: string;
  s: string;
  c?: string | null;
  dn?: string | null;
  pn?: string | null;
  rd?: number | string | null;
  rt: number | null;
  sr?: number | null;
  mc?: number | null;
  rr?: number | null;
  cat?: number | null;
  pop: number | null;
  tr: boolean;
  gs?: string[];
  ts?: string[];
  st?: string | null;
  hm?: boolean;
}

export interface TrendingItem {
  rank: number;
  slug: string;
  title: string;
  category: "viral-indie" | "blockbuster" | "classic-revival" | "community-favorite";
  score: number;
  reason: string;
  sources: string[];
}

interface ScrapedSignal {
  title: string;
  source: "Steam" | "Itch.io";
  appid?: string;
  expectedSlugs?: string[];
}

function decodeHtmlEntities(str: string): string {
  return (str || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&trade;|™/g, "")
    .replace(/&reg;|®/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

// 1. Fetch Real Steam Top Sellers + Popular New Releases in Horror (tag 1667)
async function fetchSteamHorrorSignals(): Promise<ScrapedSignal[]> {
  console.log("1. Scraping Steam Live Top Sellers & New Releases (Horror tag 1667)...");
  const results: ScrapedSignal[] = [];
  const seenAppIds = new Set<string>();
  const endpoints = [
    "https://store.steampowered.com/search/results/?query=&start=0&count=50&tags=1667&filter=topsellers&infinite=1",
    "https://store.steampowered.com/search/results/?query=&start=0&count=25&tags=1667&filter=popularnewreleases&infinite=1",
  ];

  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36" },
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) continue;
      const data: any = await res.json();
      const html = String(data?.results_html || "");
      const rowRegex = /data-ds-appid="([^"]+)"[\s\S]*?<span class="title">([^<]+)<\/span>/g;
      let match: RegExpExecArray | null;
      while ((match = rowRegex.exec(html)) !== null) {
        const appid = match[1].split(",")[0].trim();
        const title = decodeHtmlEntities(match[2]);
        if (!title || seenAppIds.has(appid)) continue;
        seenAppIds.add(appid);
        results.push({ title, source: "Steam", appid });
      }
    } catch (e: any) {
      console.warn("   ⚠️ Steam scrape warning:", e.message);
    }
  }
  console.log(`   ✓ Found ${results.length} unique Steam horror chart entries.`);
  return results;
}

// 2. Fetch Real Itch.io Popular & Top-Rated Horror Titles (with exact URL slug hints)
async function fetchItchHorrorSignals(): Promise<ScrapedSignal[]> {
  console.log("2. Scraping Itch.io Popular & Top-Rated Horror...");
  const results: ScrapedSignal[] = [];
  const seenSlugs = new Set<string>();
  const urls = [
    "https://itch.io/games/tag-horror",
    "https://itch.io/games/top-rated/tag-horror",
  ];

  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36" },
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) continue;
      const html = await res.text();
      const anchorRegex = /<a\s+([^>]*class="[^"]*game_link[^"]*"[^>]*)>([^<]+)<\/a>/gi;
      let match: RegExpExecArray | null;
      while ((match = anchorRegex.exec(html)) !== null) {
        const attrs = match[1];
        const title = decodeHtmlEntities(match[2]);
        const hrefMatch = attrs.match(/href="(https:\/\/([^./"]+)\.itch\.io\/([^"?#]+))"/i);
        if (!title || !hrefMatch) continue;
        const author = hrefMatch[2].toLowerCase();
        const gamePart = hrefMatch[3].toLowerCase();
        const candidateSlugs = [`itch-${author}-${gamePart}`, `itch-${gamePart}`];
        if (seenSlugs.has(candidateSlugs[0])) continue;
        seenSlugs.add(candidateSlugs[0]);
        results.push({ title, source: "Itch.io", expectedSlugs: candidateSlugs });
      }
    } catch (e: any) {
      console.warn("   ⚠️ Itch scrape warning:", e.message);
    }
  }
  console.log(`   ✓ Found ${results.length} unique Itch.io horror chart entries.`);
  return results;
}

// 3. Query Tavily or Exa for Viral Indie Horror Buzz
async function fetchWebSocialBuzz(): Promise<string[]> {
  console.log("3. Querying Web Intelligence for viral breakout horror games...");
  const apiKey = process.env.TAVILY_API_KEY;
  if (!apiKey) {
    console.log("   (Tavily API key not found, skipping web search)");
    return [];
  }
  try {
    const res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: apiKey,
        query: "best trending viral indie horror games streaming reddit youtube 2026",
        search_depth: "basic",
        max_results: 5
      })
    });
    if (!res.ok) return [];
    const data: any = await res.json();
    const snippets = (data.results || []).map((r: any) => `${r.title}: ${r.content?.slice(0, 300)}`);
    console.log(`   ✓ Retrieved ${snippets.length} web research context snippets.`);
    return snippets;
  } catch (e: any) {
    console.warn("   ⚠️ Tavily search warning:", e.message);
    return [];
  }
}

// Helper to normalize strings for strict title matching
function normalizeText(s: string): string {
  return decodeHtmlEntities(s || "")
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function buildNormalizedAliases(title: string): string[] {
  const base = normalizeText(title);
  if (!base) return [];
  const aliases = new Set<string>([base]);
  const romanToArabic = decodeHtmlEntities(title || "")
    .replace(/\biv\b/gi, "4")
    .replace(/\biii\b/gi, "3")
    .replace(/\bii\b/gi, "2");
  aliases.add(normalizeText(romanToArabic));
  aliases.add(normalizeText(decodeHtmlEntities(title || "").replace(/[\s"\]]+alpha\s*$/i, "")));
  aliases.add(base.replace(/(reloaded|definitive|enhanced|anniversary|remastered|complete|executive|goty|gameoftheyear)edition$/i, ""));
  return Array.from(aliases).filter(Boolean);
}
function getReleaseYear(rd: number | string | null | undefined): number | null {
  if (!rd) return null;
  const num = Number(rd);
  if (!Number.isFinite(num) || num <= 0) return null;
  const ms = num > 100_000_000_000 ? num : num * 1000;
  const yr = new Date(ms).getUTCFullYear();
  return yr >= 1975 && yr <= 2030 ? yr : null;
}

const EXTRA_OR_MOD_RE = /\b(dlc|soundtrack|ost|artbook|season pass|expansion|mod|demake|demo|playtest|prologue|collector'?s edition|deluxe edition|complete edition|ultimate hd edition|infernal edition|steelbook|lenticular|black friday edition|gamestop special edition|zeebo edition|bundle|upgrade pack)\b|\[demo\]|\(demo\)/i;

function isExtraOrMod(g: CatalogGame): boolean {
  if (g.cat === 1 || g.cat === 2 || g.cat === 5) return true;
  if (EXTRA_OR_MOD_RE.test(g.t || "")) return true;
  if (/-demo$|-dlc$|-soundtrack$|-bundle$/i.test(g.s || "")) return true;
  return false;
}

function hasHorrorSignal(g: CatalogGame): boolean {
  const gs = (g.gs || []).map(x => x.toLowerCase());
  const ts = (g.ts || []).map(x => x.toLowerCase());
  if (gs.includes("horror")) return true;
  return ts.some(t =>
    /(horror|psychological|supernatural|slasher|zombi|backroom|creepy|gothic|occult|vhs|liminal|ghost|haunt|monst)/i.test(t)
  );
}

function hasCredibilitySignal(g: CatalogGame, liveChartSlugs: Set<string>): boolean {
  if (liveChartSlugs.has(g.s)) return true;
  if (g.sr != null && g.sr > 0) return true;
  if (g.mc != null && g.mc > 0) return true;
  if (g.rt != null && g.rt >= 45 && (g.dn !== "Independent Creator" || g.rd != null)) return true;
  return false;
}

function isEligibleBaseGame(g: CatalogGame, liveChartSlugs: Set<string>): boolean {
  if (!g.c) return false;
  if (g.st === "hidden" || g.st === "upcoming") return false;
  if (isExtraOrMod(g)) return false;
  if ((g.ts || []).some(t => t === "ai-generated")) return false;
  if (!hasHorrorSignal(g)) return false;
  if (!hasCredibilitySignal(g, liveChartSlugs)) return false;
  return true;
}

function scoreCatalogCandidate(
  g: CatalogGame,
  hint: { year?: number; expectedSlugs?: string[]; isExactMatch: boolean }
): number {
  let score = hint.isExactMatch ? 1000 : 250;
  const relYear = getReleaseYear(g.rd);

  if (hint.expectedSlugs?.includes(g.s)) score += 350;
  if (hint.year && relYear) {
    const diff = Math.abs(relYear - hint.year);
    if (diff <= 1) score += 160;
    else if (diff >= 4) score -= 90;
  }

  if (g.dn && g.dn !== "Independent Creator") score += 55;
  if (g.dn === "Independent Creator") score -= 60;
  if (g.sr != null && g.sr > 0) score += 45 + g.sr * 2;
  if (g.mc != null && g.mc > 0) score += 25 + g.mc * 0.2;
  if (g.rt != null && g.rt > 0) score += 15 + g.rt * 0.15;
  if (!/--\d+$/.test(g.s)) score += 35;
  if (relYear && relYear >= 2022) score += 42;
  else if (relYear && relYear >= 2018) score += 15;
  if (/\[(free|windows|macos|linux|android)\]/i.test(g.t || "")) score -= 45;

  return score;
}

function syncHomepageSectionsTrending(mdPath: string, items: TrendingItem[]): boolean {
  if (!fs.existsSync(mdPath) || items.length === 0) return false;
  const content = fs.readFileSync(mdPath, "utf-8");
  const lines = content.split(/\r?\n/);
  const headingIdx = lines.findIndex((l) => l.trim().toLowerCase() === "## trending now");
  if (headingIdx === -1) return false;

  let endIdx = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---" || t.startsWith("## ")) {
      endIdx = i;
      break;
    }
  }

  const headerLines: string[] = [];
  for (let i = headingIdx; i < endIdx; i++) {
    const t = lines[i].trim();
    if (t.startsWith("- ") || t.startsWith("* ")) break;
    if (t !== "") headerLines.push(lines[i]);
  }

  const bullets = items.slice(0, 8).map((g, idx) =>
    idx === 0 ? `- ${g.slug} | ${g.title} (Spotlight)` : `- ${g.slug} | ${g.title}`
  );

  const nextSection = [...headerLines, "", ...bullets, ""];
  const updated = [
    ...lines.slice(0, headingIdx),
    ...nextSection,
    ...lines.slice(endIdx),
  ].join("\n");

  if (updated !== content) {
    fs.writeFileSync(mdPath, updated, "utf-8");
    return true;
  }
  return false;
}

async function run() {
  const startTime = performance.now();
  console.log("==================================================");
  console.log("🔥 GENERATING CURATED WEEKLY TOP 50 TRENDING GAMES");
  console.log("==================================================\n");

  // Load catalog dump into memory for grounding & slug matching
  let catalogPath = path.resolve("docs/public/catalog-dump.json.gz");
  if (!fs.existsSync(catalogPath)) {
    catalogPath = path.resolve("public/catalog/catalog-dump.json.gz");
  }
  if (!fs.existsSync(catalogPath)) {
    throw new Error(`Catalog dump not found at ${catalogPath}. Run generate-catalog-dump.ts first.`);
  }

  console.log("📦 Loading catalog dump for ground-truth matching...");
  const rawBuf = fs.readFileSync(catalogPath);
  const catalogData = JSON.parse(zlib.gunzipSync(rawBuf).toString("utf-8"));
  const allGames: CatalogGame[] = Array.isArray(catalogData) ? catalogData : catalogData.games;
  console.log(`   ✓ Loaded ${allGames.length.toLocaleString()} games into catalog index.`);

  // Fetch all external signals in parallel
  const [steamSignals, itchSignals, webSnippets] = await Promise.all([
    fetchSteamHorrorSignals(),
    fetchItchHorrorSignals(),
    fetchWebSocialBuzz()
  ]);

  const slugToGame = new Map<string, CatalogGame>();
  for (const g of allGames) slugToGame.set(g.s, g);

  const liveItchSlugSet = new Set<string>();
  const itchTitleToSlugs = new Map<string, string[]>();
  for (const sig of itchSignals) {
    const matchedSlugs: string[] = [];
    for (const candSlug of sig.expectedSlugs || []) {
      if (slugToGame.has(candSlug)) {
        liveItchSlugSet.add(candSlug);
        matchedSlugs.push(candSlug);
      }
    }
    if (matchedSlugs.length > 0) {
      itchTitleToSlugs.set(normalizeText(sig.title), matchedSlugs);
    }
  }

  // Group ALL eligible candidates per normalized title & Roman/edition aliases
  const normalizedTitleToGames = new Map<string, CatalogGame[]>();
  for (const g of allGames) {
    if (!isEligibleBaseGame(g, liveItchSlugSet)) continue;
    const aliases = buildNormalizedAliases(g.t);
    for (const alias of aliases) {
      const list = normalizedTitleToGames.get(alias);
      if (list) {
        if (!list.includes(g)) list.push(g);
      } else {
        normalizedTitleToGames.set(alias, [g]);
      }
    }
  }
  console.log(`   ✓ Indexed ${normalizedTitleToGames.size.toLocaleString()} eligible base horror titles.`);

  console.log("\n4. Synthesizing Top 50 with Gemini 2.5 Flash Grounding...");
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) {
    throw new Error("GEMINI_API_KEY is required in .env");
  }

  const prompt = `You are an expert horror gaming curator.
Analyze these real-world weekly trending signals:

[STEAM TOP SELLERS & NEW RELEASES (HORROR TAG)]:
${steamSignals.slice(0, 45).map((s, idx) => `${idx + 1}. ${s.title}`).join("\n")}

[ITCH.IO POPULAR & TOP-RATED HORROR]:
${itchSignals.slice(0, 30).map((s, idx) => `${idx + 1}. ${s.title}`).join("\n")}

[WEB & COMMUNITY SIGNALS]:
${webSnippets.slice(0, 5).join("\n---\n")}

TASK:
Produce a curated JSON array of 55 genuine trending horror games for this week (ranks 1..55, so the top 50 verified base games remain after matching).
Strict rules:
1. Rank genuine, currently played or widely discussed HORROR games. Put top-selling/most-played horror heavyweights and major viral horror hits in ranks 1-20 (e.g. Resident Evil Requiem, Silent Hill 2, Resident Evil 4, SILENT HILL f, Dead by Daylight, The Outlast Trials, Sons of the Forest, Dying Light: The Beast, R.E.P.O., Phasmophobia, Lethal Company, Buckshot Roulette, Mouthwashing, MiSide, Voices of the Void, Signalis, Crow Country, Look Outside, The Freak Circus, The Mortuary Assistant, Escape the Backrooms). Niche single-video indie titles may appear lower (ranks 21-50), NOT #1 ahead of chart-topping hits.
2. STRICTLY EXCLUDE non-horror or tangential action/dungeon/roguelike titles (e.g. Wallpaper Engine, Path of Exile 2, Cyberpunk 2077, Ready or Not, Atomic Heart, Halo, Fallout 76, Outer Wilds, Grounded, Terraria, PEAK, The Binding of Isaac, Doom, Diablo, Death Stranding 2, Mina the Hollower), EXCLUDE unreleased/upcoming titles, EXCLUDE DLCs, mods, demos, soundtracks, and bundle/collector editions (use the base game title).
3. Include accurate "year" (4-digit release year of the trending version, e.g., 2024 for Silent Hill 2 remake, 2023 for Resident Evil 4 remake) so remakes resolve accurately.
4. Every "title" MUST be the clean official base game title without store tags like [Free], Roman numeral mismatch, or trademarks (e.g. write "Alan Wake II" or "Alan Wake 2").
5. Output STRICT JSON only:
[
  {
    "rank": 1,
    "title": "Exact Base Game Title",
    "year": 2025,
    "category": "viral-indie" | "blockbuster" | "classic-revival" | "community-favorite",
    "score": 98,
    "reason": "Short 1-sentence explanation of why it's trending this week",
    "sources": ["Steam", "Itch.io", "Community Buzz"]
  }
]`;

  const models = ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-3.8-flash"];
  let rawText: string | undefined;
  let lastErr = "";

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    if (i > 0) {
      await new Promise(r => setTimeout(r, 800));
    }
    try {
      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(20000),
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.15,
              responseMimeType: "application/json",
              thinkingConfig: { thinkingBudget: 0 }
            }
          })
        }
      );

      if (geminiRes.ok) {
        const geminiData: any = await geminiRes.json();
        rawText = geminiData.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText) {
          if (i > 0) console.log(`   ✓ Fallback Gemini attempt (${model}) succeeded.`);
          break;
        }
      } else {
        lastErr = `Gemini API (${model}) returned ${geminiRes.status}: ${await geminiRes.text()}`;
        console.warn(`   ⚠️ Attempt ${i + 1} (${model}) failed (${geminiRes.status}), trying next model...`);
      }
    } catch (err: any) {
      lastErr = `Gemini API (${model}) error: ${err?.message || err}`;
      console.warn(`   ⚠️ Attempt ${i + 1} (${model}) timed out/errored, trying next model...`);
    }
  }

  let parsedItems: any[] = [];
  if (rawText) {
    try {
      parsedItems = JSON.parse(rawText);
      console.log(`   ✓ Gemini synthesized ${parsedItems.length} candidate games.`);
    } catch {
      console.warn("   ⚠️ Failed to parse Gemini JSON, falling back to deterministic chart ranking.");
    }
  } else {
    console.warn(`   ⚠️ All Gemini models unavailable (${lastErr.slice(0, 120)}), using deterministic Steam + Itch ranking fallback.`);
  }

  if (parsedItems.length === 0) {
    const combined: Array<{ title: string; source: string; year?: number }> = [];
    for (const s of steamSignals.slice(0, 35)) {
      combined.push({ title: s.title, source: "Steam", year: 2024 });
    }
    for (const it of itchSignals.slice(0, 12)) {
      combined.push({ title: it.title, source: "Itch.io" });
    }
    parsedItems = combined.map((c, idx) => ({
      rank: idx + 1,
      title: c.title,
      year: c.year,
      category: c.source === "Itch.io" ? "viral-indie" : "blockbuster",
      score: Math.max(60, 99 - idx),
      reason: `Featured in live ${c.source} horror charts.`,
      sources: [c.source]
    }));
  }

  // 5. Ground Truth Slug Resolution (ZERO HALLUCINATIONS, NO SHORT-SUBSTRING FALSE POSITIVES)
  console.log("5. Resolving & strictly verifying every game against catalog database...");
  const validatedTop50: TrendingItem[] = [];
  const usedSlugs = new Set<string>();
  const usedNormTitles = new Set<string>();

  for (const item of parsedItems) {
    if (validatedTop50.length >= 50) break;

    const rawTitle = item.title?.trim();
    if (!rawTitle) continue;

    const norm = normalizeText(rawTitle);
    const searchKeys = buildNormalizedAliases(rawTitle);
    if (!norm || usedNormTitles.has(norm)) continue;
    const hintYear = typeof item.year === "number" ? item.year : undefined;
    const expectedSlugs = itchTitleToSlugs.get(norm);

    let candidates: Array<{ game: CatalogGame; isExact: boolean }> = [];

    for (const key of searchKeys) {
      const exactMatches = normalizedTitleToGames.get(key) || [];
      for (const g of exactMatches) {
        if (!candidates.some(c => c.game.s === g.s)) {
          candidates.push({ game: g, isExact: true });
        }
      }
    }

    if (expectedSlugs) {
      for (const s of expectedSlugs) {
        const g = slugToGame.get(s);
        if (g && isEligibleBaseGame(g, liveItchSlugSet) && !candidates.some(c => c.game.s === g.s)) {
          candidates.push({ game: g, isExact: true });
        }
      }
    }

    candidates = candidates.filter(c => !usedSlugs.has(c.game.s) && !usedNormTitles.has(normalizeText(c.game.t)));
    if (candidates.length === 0) {
      console.log(`   - Skipped unresolved/ineligible: "${rawTitle}"`);
      continue;
    }

    candidates.sort((a, b) =>
      scoreCatalogCandidate(b.game, { year: hintYear, expectedSlugs, isExactMatch: b.isExact }) -
      scoreCatalogCandidate(a.game, { year: hintYear, expectedSlugs, isExactMatch: a.isExact })
    );

    const matchedGame = candidates[0].game;
    const cleanOutTitle = decodeHtmlEntities(matchedGame.t).replace(/\s*\[[^\]]*\]/g, "").trim() || matchedGame.t;
    usedSlugs.add(matchedGame.s);
    usedNormTitles.add(normalizeText(matchedGame.t));
    validatedTop50.push({
      rank: validatedTop50.length + 1,
      slug: matchedGame.s,
      title: cleanOutTitle,
      category: item.category || "community-favorite",
      score: typeof item.score === "number" ? item.score : 85,
      reason: item.reason || "Trending in horror gaming community discussions.",
      sources: Array.isArray(item.sources) ? item.sources : ["Steam", "Web"]
    });
  }

  // Quality-sorted backfill ONLY if fewer than 50 verified titles matched
  if (validatedTop50.length < 50) {
    console.log(`   ⚠️ Backfilling ${50 - validatedTop50.length} slots from acclaimed horror classics/recent hits...`);
    const fallbackPool = allGames
      .filter(g => {
        if (!isEligibleBaseGame(g, liveItchSlugSet)) return false;
        if (usedSlugs.has(g.s) || usedNormTitles.has(normalizeText(g.t))) return false;
        if (!g.dn || g.dn === "Independent Creator") return false;
        if (/\b(doom|diablo|binding of isaac|half-life|metal: hellsinger)\b/i.test(g.t || "")) return false;
        const isPureHorror =
          (g.gs || []).some(x => x.toLowerCase() === "horror") ||
          (g.ts || []).some(t => /(survival-horror|psychological|body-horror|cosmic-horror|narrative-horror|folk-horror)/i.test(t));
        if (!isPureHorror) return false;
        return (g.sr != null && g.sr >= 8.5) || (g.mc != null && g.mc >= 75);
      })
      .map(g => {
        const yr = getReleaseYear(g.rd) || 0;
        const recentBoost = yr >= 2023 ? 28 : yr >= 2020 ? 18 : yr >= 2015 ? 8 : 0;
        const quality = (g.sr || 0) * 10 + (g.mc || 0) * 0.4 + (g.rt || 0) * 0.25 + recentBoost;
        return { g, quality };
      })
      .sort((a, b) => b.quality - a.quality);

    for (const { g } of fallbackPool) {
      if (validatedTop50.length >= 50) break;
      const gNorm = normalizeText(g.t);
      if (usedNormTitles.has(gNorm)) continue;
      usedSlugs.add(g.s);
      usedNormTitles.add(gNorm);
      validatedTop50.push({
        rank: validatedTop50.length + 1,
        slug: g.s,
        title: g.t,
        category: "community-favorite",
        score: 80,
        reason: "Acclaimed horror title with strong community & critic consensus.",
        sources: ["Catalog Community Index"]
      });
    }
  }

  // 6. Write output
  const targetOutputs = [
    path.resolve("docs/public/trendingTop50.json"),
    path.resolve("src/data/trendingTop50.json"),
    path.resolve("../gamegata-astro/src/data/trendingTop50.json"),
  ];
  for (const outPath of targetOutputs) {
    if (fs.existsSync(path.dirname(outPath))) {
      fs.writeFileSync(outPath, JSON.stringify(validatedTop50, null, 2), "utf-8");
      console.log(`Saved curated trending games to ${outPath}`);
    }
  }

  for (const mdPath of [
    path.resolve("docs/public/homepage-sections.md"),
    path.resolve("../gamegata-astro/src/data/homepage-sections.md"),
  ]) {
    if (syncHomepageSectionsTrending(mdPath, validatedTop50)) {
      console.log(`Synced 'Trending Now' section in ${mdPath}`);
    }
  }
  const elapsed = ((performance.now() - startTime) / 1000).toFixed(2);

  console.log(`\n==================================================`);
  console.log(`🎉 SUCCESS! Saved ${validatedTop50.length} curated trending games to ${targetOutputs.join(", ")}`);
  console.log(`⏱️ Total Execution Time: ${elapsed}s`);
  console.log(`==================================================\n`);

  console.log("Top 10 Spotlight:");
  validatedTop50.slice(0, 10).forEach(g => {
    console.log(` #${g.rank} [${g.category.toUpperCase()}] ${g.title} (${g.slug}) - ${g.reason}`);
  });
}

run().catch(err => {
  console.error("❌ Trending generation failed:", err);
  process.exit(1);
});
