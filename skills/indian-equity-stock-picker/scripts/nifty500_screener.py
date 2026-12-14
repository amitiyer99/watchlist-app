#!/usr/bin/env python3
"""
Indian Equity Multi-Factor & Stage-2 Trend Screener (NSE)
Implements:
  1. Hygiene Gates (Liquidity ADTV in INR Cr, history length)
  2. Multi-Factor Z-Score (Quality 30%, Value 25%, Momentum 30%, Low-Vol 15%)
  3. Minervini Stage-2 Trend Template + ATR(14) Risk Sizing
  4. Optional NSE Bhavcopy Delivery % Spike Check (via jugaad-data)

Usage:
  python3 nifty500_screener.py --universe nifty50 --top 20 --out ranked_picks.csv
  python3 nifty500_screener.py --tickers-file my_universe.csv --top 25
"""

import argparse
import io
import logging
from datetime import date, timedelta
from typing import List, Optional

import numpy as np
import pandas as pd
import yfinance as yf

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("indian_screener")

# Fallback Nifty 50 symbols if NSE CSV endpoint is unreachable
NIFTY50_FALLBACK = [
    "RELIANCE.NS", "TCS.NS", "HDFCBANK.NS", "ICICIBANK.NS", "INFY.NS",
    "BHARTIARTL.NS", "SBIN.NS", "LICI.NS", "ITC.NS", "HINDUNILVR.NS",
    "LT.NS", "BAJFINANCE.NS", "HCLTECH.NS", "MARUTI.NS", "SUNPHARMA.NS",
    "ADANIENT.NS", "KOTAKBANK.NS", "TITAN.NS", "ONGC.NS", "TATAMOTORS.NS",
    "NTPC.NS", "AXISBANK.NS", "DMART.NS", "ULTRACEMCO.NS", "ADANIPORTS.NS",
    "ASIANPAINT.NS", "COALINDIA.NS", "WIPRO.NS", "POWERGRID.NS", "BAJAJFINSV.NS",
    "M&M.NS", "JSWSTEEL.NS", "IOC.NS", "TATASTEEL.NS", "NESTLEIND.NS",
    "SIEMENS.NS", "DLF.NS", "HAL.NS", "BEL.NS", "VBL.NS",
    "TRENT.NS", "ZOMATO.NS", "PIDILITIND.NS", "GRASIM.NS", "TECHM.NS",
    "HINDALCO.NS", "INDIGO.NS", "CIPLA.NS", "DRREDDY.NS", "APOLLOHOSP.NS",
]


def fetch_nse_universe(universe: str) -> List[str]:
    """Fetch Nifty 50 or Nifty 500 symbols from NSE Archives, with fallback."""
    urls = {
        "nifty50": "https://archives.nseindia.com/content/indices/ind_nifty50list.csv",
        "nifty500": "https://archives.nseindia.com/content/indices/ind_nifty500list.csv",
    }
    url = urls.get(universe.lower())
    if not url:
        return NIFTY50_FALLBACK

    try:
        import urllib.request
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            df = pd.read_csv(io.BytesIO(resp.read()))
        symbols = [f"{s.strip()}.NS" for s in df["Symbol"].dropna().unique()]
        logger.info("Loaded %d symbols from NSE %s list.", len(symbols), universe)
        return symbols
    except Exception as exc:
        logger.warning("Could not fetch NSE %s CSV (%s); using Nifty 50 fallback.", universe, exc)
        return NIFTY50_FALLBACK


def winsorized_zscore(series: pd.Series, lower_q: float = 0.01, upper_q: float = 0.99) -> pd.Series:
    """Compute winsorized cross-sectional Z-score, returning 0 for missing values."""
    valid = series.dropna()
    if len(valid) < 3:
        return pd.Series(0.0, index=series.index)
    low, high = valid.quantile([lower_q, upper_q])
    clipped = series.clip(lower=low, upper=high)
    std = clipped.std(ddof=0)
    if std == 0 or np.isnan(std):
        return pd.Series(0.0, index=series.index)
    return ((clipped - clipped.mean()) / std).fillna(0.0)


def compute_atr(df: pd.DataFrame, period: int = 14) -> float:
    """Compute latest 14-day Average True Range."""
    high_low = df["High"] - df["Low"]
    high_close = (df["High"] - df["Close"].shift(1)).abs()
    low_close = (df["Low"] - df["Close"].shift(1)).abs()
    tr = pd.concat([high_low, high_close, low_close], axis=1).max(axis=1)
    atr = tr.rolling(period).mean().iloc[-1]
    return float(atr) if pd.notna(atr) else np.nan


def check_stage2_trend(close: pd.Series) -> bool:
    """Minervini Stage-2 Trend Template."""
    if len(close) < 220:
        return False
    c = close.iloc[-1]
    sma50 = close.rolling(50).mean().iloc[-1]
    sma150 = close.rolling(150).mean().iloc[-1]
    sma200 = close.rolling(200).mean().iloc[-1]
    sma200_prev20 = close.rolling(200).mean().iloc[-21]
    high_52w = close.tail(252).max()
    low_52w = close.tail(252).min()

    return bool(
        c > sma50 > sma150 > sma200
        and sma200 > sma200_prev20
        and c >= 1.30 * low_52w
        and c >= 0.75 * high_52w
    )


def fetch_latest_delivery_map() -> dict:
    """Optional: fetch latest NSE Bhavcopy delivery % using jugaad-data if installed."""
    try:
        from jugaad_data.nse import full_bhavcopy_raw
        for days_back in range(0, 5):
            d = date.today() - timedelta(days=days_back)
            if d.weekday() >= 5:
                continue
            try:
                raw = full_bhavcopy_raw(d)
                df = pd.read_csv(io.StringIO(raw))
                df.columns = [c.strip() for c in df.columns]
                eq = df[df["SERIES"].str.strip() == "EQ"]
                return dict(zip(eq["SYMBOL"].str.strip() + ".NS", pd.to_numeric(eq["DELIV_PER"], errors="coerce")))
            except Exception:
                continue
    except ImportError:
        logger.info("jugaad-data not installed; skipping NSE delivery %% enrichment.")
    return {}


def screen_universe(
    tickers: List[str],
    min_adtv_cr: float = 5.0,
    w_quality: float = 0.30,
    w_value: float = 0.25,
    w_momentum: float = 0.30,
    w_lowvol: float = 0.15,
) -> pd.DataFrame:
    """Download data, apply hygiene gates, score factors, and rank stocks."""
    logger.info("Downloading 1.5Y daily OHLCV for %d tickers...", len(tickers))
    ohlcv = yf.download(tickers, period="18mo", interval="1d", auto_adjust=True, group_by="ticker", progress=False, threads=True)
    delivery_map = fetch_latest_delivery_map()

    rows = []
    for sym in tickers:
        try:
            df = ohlcv[sym].dropna(subset=["Close", "Volume"]) if len(tickers) > 1 else ohlcv.dropna(subset=["Close", "Volume"])
            if len(df) < 252:
                continue

            close = df["Close"]
            cmp = float(close.iloc[-1])
            adtv_cr = float((close * df["Volume"]).tail(20).mean() / 1e7)  # INR Crores
            if adtv_cr < min_adtv_cr:
                continue

            # Momentum (12M-1M and 6M-1M risk-adjusted)
            ret_12_1 = (close.iloc[-21] / close.iloc[-252]) - 1.0
            ret_6_1 = (close.iloc[-21] / close.iloc[-126]) - 1.0
            vol_252 = float(close.pct_change().tail(252).std() * np.sqrt(252))
            mom_risk_adj = (0.5 * ret_12_1 + 0.5 * ret_6_1) / vol_252 if vol_252 > 0 else np.nan

            # Fundamentals via yfinance info
            info = yf.Ticker(sym).info or {}
            roe = info.get("returnOnEquity")
            op_margin = info.get("operatingMargins")
            de = info.get("debtToEquity")
            pe = info.get("trailingPE")
            pb = info.get("priceToBook")
            ev_ebitda = info.get("enterpriseToEbitda")

            rows.append({
                "Ticker": sym,
                "Sector": info.get("sector", "Unknown"),
                "CMP": round(cmp, 2),
                "ADTV_Cr": round(adtv_cr, 2),
                "ROE": roe,
                "OpMargin": op_margin,
                "DebtToEquity": de,
                "PE": pe if (pe and pe > 0) else np.nan,
                "PB": pb if (pb and pb > 0) else np.nan,
                "EV_EBITDA": ev_ebitda if (ev_ebitda and ev_ebitda > 0) else np.nan,
                "Mom_RiskAdj": mom_risk_adj,
                "Vol_252D": vol_252,
                "Stage2_Trend": check_stage2_trend(close),
                "ATR_14": round(compute_atr(df, 14), 2),
                "Delivery_Pct": delivery_map.get(sym, np.nan),
            })
        except Exception as exc:
            logger.debug("Skipping %s: %s", sym, exc)

    if not rows:
        return pd.DataFrame()

    res = pd.DataFrame(rows)

    # Factor Z-Scores
    z_quality = (
        winsorized_zscore(res["ROE"])
        + winsorized_zscore(res["OpMargin"])
        - winsorized_zscore(res["DebtToEquity"])
    ) / 3.0

    # Lower valuation multiples = higher value score
    z_value = (
        -winsorized_zscore(res["PE"])
        - winsorized_zscore(res["PB"])
        - winsorized_zscore(res["EV_EBITDA"])
    ) / 3.0

    z_momentum = winsorized_zscore(res["Mom_RiskAdj"])
    z_lowvol = -winsorized_zscore(res["Vol_252D"])

    res["Z_Quality"] = z_quality.round(3)
    res["Z_Value"] = z_value.round(3)
    res["Z_Momentum"] = z_momentum.round(3)
    res["Z_LowVol"] = z_lowvol.round(3)
    res["Composite_Score"] = (
        w_quality * z_quality
        + w_value * z_value
        + w_momentum * z_momentum
        + w_lowvol * z_lowvol
    ).round(3)

    # Suggested 2.5x ATR trailing stop & inverse-vol raw weight
    res["ATR_Stop_2_5x"] = (res["CMP"] - 2.5 * res["ATR_14"]).round(2)
    res = res.sort_values("Composite_Score", ascending=False).reset_index(drop=True)
    return res


def main():
    parser = argparse.ArgumentParser(description="Indian Equity Multi-Factor & Stage-2 Screener")
    parser.add_argument("--universe", default="nifty50", choices=["nifty50", "nifty500"], help="NSE index universe")
    parser.add_argument("--tickers-file", type=str, default=None, help="Optional CSV with a 'Ticker' column (.NS)")
    parser.add_argument("--min-adtv-cr", type=float, default=5.0, help="Minimum 20D ADTV in INR Crores")
    parser.add_argument("--top", type=int, default=20, help="Number of top picks to display")
    parser.add_argument("--stage2-only", action="store_true", help="Filter only stocks in Minervini Stage-2 uptrend")
    parser.add_argument("--out", type=str, default="indian_equity_ranked.csv", help="Output CSV path")
    args = parser.parse_args()

    if args.tickers_file:
        tickers = pd.read_csv(args.tickers_file)["Ticker"].dropna().tolist()
    else:
        tickers = fetch_nse_universe(args.universe)

    df = screen_universe(tickers, min_adtv_cr=args.min_adtv_cr)
    if df.empty:
        logger.error("No stocks passed the screening filters.")
        return

    if args.stage2_only:
        df = df[df["Stage2_Trend"]].reset_index(drop=True)

    df.to_csv(args.out, index=False)
    logger.info("Saved %d ranked stocks to %s", len(df), args.out)

    cols = ["Ticker", "Sector", "CMP", "Composite_Score", "Z_Quality", "Z_Value", "Z_Momentum", "Stage2_Trend", "ATR_Stop_2_5x", "Delivery_Pct"]
    print("\n=== Top Ranked Indian Equities ===")
    print(df[cols].head(args.top).to_string(index=False))


if __name__ == "__main__":
    main()
