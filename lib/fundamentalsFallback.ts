// Backup sources for /api/stock-analysis, used only when Yahoo Finance fails
// (rate-limited, blocked, or down). Each returns the same shape and units as
// Yahoo: amounts in raw INR (not crores), ratios as fractions (0.12 = 12%).
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { aiConfig } from './ai/config';

export type FallbackFundamentals = Partial<{
  currentPrice: number | null;
  previousClose: number | null;
  dayChangePercent: number | null;
  peRatio: number | null;
  pegRatio: number | null;
  priceToBook: number | null;
  marketCap: number | null;
  enterpriseValue: number | null;
  eps: number | null;
  bookValue: number | null;
  totalRevenue: number | null;
  grossProfit: number | null;
  profitMargin: number | null;
  returnOnEquity: number | null;
  revenueGrowthYOY: number | null;
  dividendYield: number | null;
  beta: number | null;
  fiftyTwoWeekHigh: number | null;
  fiftyTwoWeekLow: number | null;
  fiftyDayAvg: number | null;
  twoHundredDayAvg: number | null;
  recommendationMean: number | null;
  recommendationKey: string | null;
  targetMeanPrice: number | null;
  numberOfAnalysts: number | null;
}>;

const n = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

// ── Crypto: CoinGecko (ticker is a CoinGecko ID, e.g. "bitcoin") ─────────────
export async function fetchCoinGecko(id: string): Promise<FallbackFundamentals> {
  const key = process.env.COINGECKO_API_KEY;
  const url =
    `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(id.toLowerCase())}` +
    `?localization=false&tickers=false&community_data=false&developer_data=false&sparkline=false` +
    (key ? `&x_cg_demo_api_key=${key}` : '');
  const res = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
  const j = (await res.json()) as {
    market_data?: {
      current_price?: Record<string, number>;
      market_cap?: Record<string, number>;
      fully_diluted_valuation?: Record<string, number>;
      price_change_24h_in_currency?: Record<string, number>;
      price_change_percentage_24h?: number;
    };
  };
  const md = j.market_data;
  const price = n(md?.current_price?.inr);
  if (!md || price === null) throw new Error('No data from CoinGecko');
  const change = n(md.price_change_24h_in_currency?.inr);
  return {
    currentPrice:     price,
    previousClose:    change !== null ? price - change : null,
    dayChangePercent: n(md.price_change_percentage_24h),
    marketCap:        n(md.market_cap?.inr),
    enterpriseValue:  n(md.fully_diluted_valuation?.inr),
  };
}

// ── Stocks: AI web-search backups (Gemini, then Groq) ─────────────────────────────────
// Reads public sources (NSE/BSE, Screener, Moneycontrol, etc.) and returns the
// figures as JSON. Less precise than an exchange feed, so it's last in line.
const num = z.number().finite().nullable().optional();
const AIFundamentalsSchema = z.object({
  currentPrice: num, previousClose: num, peRatio: num, pegRatio: num, priceToBook: num,
  marketCap: num, enterpriseValue: num, eps: num, bookValue: num, totalRevenue: num,
  grossProfit: num, profitMargin: num, returnOnEquity: num, revenueGrowthYOY: num,
  dividendYield: num, beta: num, fiftyTwoWeekHigh: num, fiftyTwoWeekLow: num,
  fiftyDayAvg: num, twoHundredDayAvg: num, targetMeanPrice: num, numberOfAnalysts: num,
  recommendationKey: z.string().nullable().optional(),
});

const FIELDS_DOC = `{
  "currentPrice": number,        // latest traded price, INR
  "previousClose": number,       // INR
  "peRatio": number,             // trailing P/E
  "pegRatio": number,
  "priceToBook": number,
  "marketCap": number,           // FULL INR amount (e.g. 3.2 lakh crore = 3200000000000), NOT in crores
  "enterpriseValue": number,     // FULL INR amount
  "eps": number,                 // trailing 12m EPS, INR
  "bookValue": number,           // book value per share, INR
  "totalRevenue": number,        // trailing 12m revenue, FULL INR amount
  "grossProfit": number,         // FULL INR amount
  "profitMargin": number,        // net margin as a FRACTION (12% -> 0.12)
  "returnOnEquity": number,      // FRACTION
  "revenueGrowthYOY": number,    // FRACTION
  "dividendYield": number,       // FRACTION
  "beta": number,
  "fiftyTwoWeekHigh": number,    // INR
  "fiftyTwoWeekLow": number,     // INR
  "fiftyDayAvg": number,         // INR
  "twoHundredDayAvg": number,    // INR
  "targetMeanPrice": number,     // analyst consensus target, INR
  "numberOfAnalysts": number,
  "recommendationKey": string    // one of "strong_buy","buy","hold","sell","strong_sell"
}`;

function stripCodeFences(s: string): string {
  const m = s.match(/\{[\s\S]*\}/);
  return (m ? m[0] : s).trim();
}

function buildPrompt(ticker: string, assetName?: string): string {
  const exchange = ticker.endsWith('.NS') ? 'NSE India' : ticker.endsWith('.BO') ? 'BSE India' : 'its primary exchange';
  return (
    `Look up the latest fundamentals for the stock ${assetName ? `"${assetName}" ` : ''}` +
    `(ticker ${ticker}, listed on ${exchange}) using web search. ` +
    `Reply with ONLY a JSON object, no prose, using exactly these keys:\n${FIELDS_DOC}\n` +
    `Use null for anything you cannot find in a reliable source. Never guess.`
  );
}

function parseFundamentals(text: string, label: string): FallbackFundamentals {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFences(text));
  } catch {
    throw new Error(`${label} response was not valid JSON`);
  }
  const v = AIFundamentalsSchema.safeParse(parsed);
  if (!v.success) throw new Error(`${label} response failed validation`);
  const d = v.data;
  if (!d.currentPrice || d.currentPrice <= 0) throw new Error(`${label} found no price`);

  const prev = d.previousClose ?? null;
  return {
    ...Object.fromEntries(Object.entries(d).map(([k, val]) => [k, val ?? null])),
    dayChangePercent: prev ? ((d.currentPrice - prev) / prev) * 100 : null,
  } as FallbackFundamentals;
}

export async function fetchGeminiFundamentals(
  ticker: string,
  assetName?: string,
): Promise<FallbackFundamentals> {
  const apiKey = (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) throw new Error('GOOGLE_API_KEY not set');
  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.generateContent({
    model: aiConfig.models.gemini.name,
    contents: [{ role: 'user', parts: [{ text: buildPrompt(ticker, assetName) }] }],
    config: { tools: [{ googleSearch: {} }], temperature: 0 },
  });
  return parseFundamentals(response.text ?? '', 'Gemini');
}

// ── Stocks: Groq gpt-oss + built-in browser_search (second AI backup) ────────
export async function fetchGroqFundamentals(
  ticker: string,
  assetName?: string,
): Promise<FallbackFundamentals> {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) throw new Error('GROQ_API_KEY not set');
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: 'openai/gpt-oss-120b',
      messages: [{ role: 'user', content: buildPrompt(ticker, assetName) }],
      tools: [{ type: 'browser_search' }],
      tool_choice: 'required',
      reasoning_effort: 'low',
      temperature: 0,
    }),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`Groq ${res.status}`);
  const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return parseFundamentals(j.choices?.[0]?.message?.content ?? '', 'Groq');
}
