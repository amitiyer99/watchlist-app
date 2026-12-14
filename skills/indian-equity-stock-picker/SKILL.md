---

## name: indian-equity-stock-picker description: Expert Indian equity (NSE/BSE) stock-picking, multi-factor screening, technical breakout confirmation, and quantitative backtesting skill. Use when analyzing Indian stocks, building stock screeners, ranking Nifty 500 equities, running factor/ML models, backtesting NSE/BSE strategies, or optimizing an Indian equity portfolio.

# Indian Equity Stock Picker (NSE / BSE)

An end-to-end quantitative, fundamental, and algorithmic stock-picking framework tailored for Indian equities (NSE/BSE). Combines institutional factor investing, Indian market governance/microstructure filters, technical Stage-2 timing, and open-source GitHub quant tooling.

## When to Use

- Screening or ranking stocks across Nifty 50, Nifty 500, Midcap 150, or Smallcap 250\.  
- Evaluating individual Indian companies (fundamentals, valuation, governance, technicals).  
- Building or backtesting systematic equity strategies using Python and NSE/BSE data.  
- Constructing or rebalancing a risk-adjusted Indian equity portfolio.

---

## Core Stock-Picking Pipeline

Follow this 6-stage funnel sequentially. Never recommend or size a stock without passing it through Stage 1 (Hygiene & Governance) first.

### Stage 1: Universe & Indian Market Hygiene (Hard Gates)

Filter out illiquid, manipulated, or governance-compromised stocks before scoring:

1. **Ticker & Data Normalization**:  
   - NSE symbols use `.NS` in Yahoo Finance (e.g., `RELIANCE.NS`, `TCS.NS`); BSE uses `.BO`. Prefer NSE for higher liquidity.  
2. **Liquidity & Tradability**:  
   - Minimum average daily traded value (ADTV) \>= INR 5 Cr (or \>= INR 10 Cr for institutional sizing).  
   - Exclude stocks under SEBI **ASM** (Additional Surveillance Measure) Stage II+ or **GSM** (Graded Surveillance Measure), and stocks frequently hitting 2%/5% circuit filters.  
3. **Indian Governance & Accounting Red Flags**:  
   - **Promoter Pledge**: Reject if promoter shareholding pledge \> 20% (or rising QoQ), unless backed by explicit deleveraging catalysts.  
   - **Cash Flow Integrity**: Require 3-year cumulative `CFO / EBITDA >= 0.70` (ex-BFSI) to catch paper profits.  
   - **Other Flags**: Check for frequent statutory auditor resignations, high related-party transactions, rising debtor days, or equity dilution without ROIC accretion.  
   - **Institutional & Promoter Flow**: Track 4-quarter Promoter, FII, and DII shareholding trends (flagging sustained promoter stake dilution or pledging); cross-check CRISIL/ICRA credit rating actions and earnings call (concall) commentary for margin or working-capital stress.

### Stage 2: Multi-Factor Quantitative Scoring (Cross-Sectional Z-Score)

Compute sector-neutral (or universe-neutral) Z-scores winsorized at the 1st and 99th percentiles. Weight factors by market regime:

| Factor Pillar | Core Metrics (Ex-BFSI) | Core Metrics (Banks / NBFCs) | Default Weight |
| :---- | :---- | :---- | :---- |
| **Quality** | ROCE (\>= 18%), ROE (\>= 15%), Debt/Equity (\< 0.5), Piotroski F-Score (\>= 7), 3Y Sales & PAT CAGR | RoA (\>= 1.5%), RoE (\>= 14%), NIM stability, PCR (\> 70%), GNPA/NNPA trend | **30%** |
| **Value** | EV/EBITDA vs. 5Y median, P/E vs. sector median, PEG (\< 1.2), FCF Yield | Price/Book (P/B) vs. RoA regression, P/E vs. historical band | **25%** |
| **Momentum** | 12M-1M & 6M-1M Risk-Adjusted Return (Return / Volatility), Earnings Revision Breadth | Same price momentum \+ Credit Growth vs. Deposit Growth spread | **30%** |
| **Low Volatility** | Inverse 252-day realized volatility, Downside Beta vs. Nifty 500 | Inverse 252-day volatility, Capital Adequacy (CRAR) buffer | **15%** |

*Composite Score*: `0.30 * Z_Quality + 0.25 * Z_Value + 0.30 * Z_Momentum + 0.15 * Z_LowVol`.

### Stage 3: Technical Timing & Delivery Volume Confirmation

Use technicals to avoid catching falling knives and to time entries in Stage-2 uptrends:

1. **Minervini Stage-2 Trend Template**:  
   - Current Price \> 50-DMA \> 150-DMA \> 200-DMA.  
   - 200-DMA trending upward for at least 1 month.  
   - Price within 25% of 52-week high and at least 30% above 52-week low.  
   - Relative Strength (RS) line vs. Nifty 500 making new highs or trending up.  
2. **NSE Delivery Volume Anomaly**:  
   - Pull NSE Bhavcopy delivery % (`DELIV_PER`). Flag accumulation when `Delivery % > 1.5x` its 20-day moving average on an up-day with `Volume > 2x` 20-day average volume.  
3. **Breakout & Consolidation**:  
   - Look for Volatility Contraction Patterns (VCP) or tight 15–30 day ranges (\< 10–15% range) breaking above resistance with volume expansion.

### Stage 4: Market Regime Overlay

Adapt gross exposure and factor tilts using Nifty 50 and India VIX:

- **Risk-On (Bull)**: Nifty 50 \> 200-DMA and India VIX \< 16 \-\> Full equity exposure; tilt toward Momentum \+ Quality \+ Mid/Smallcaps.  
- **Choppy / Transitional**: Nifty 50 near 200-DMA or India VIX 16–22 \-\> Tighten stop-losses; favor Quality \+ Value large-caps.  
- **Risk-Off (Bear / Shock)**: Nifty 50 \< 200-DMA and India VIX \> 22 \-\> Cut beta, raise cash/liquidbees, rotate to Low-Vol / Defensive Quality.

### Stage 5: Backtesting & Validation Protocol

Before deploying any systematic screen or ML alpha model:

1. **Strict No-Lookahead Bias**: Align fundamental data to **filing/announcement dates**, not fiscal quarter-end dates (Indian Q4/annual results can lag by 45–60 days).  
2. **Survivorship Bias**: Include delisted/merged NSE stocks in historical universes where possible.  
3. **Indian Transaction Costs**: Model realistic round-trip friction: STT (Securities Transaction Tax), stamp duty, exchange/SEBI fees, GST on brokerage, and 0.10%–0.30% impact slippage for mid/smallcaps.  
4. **Validation Metrics**: Require Out-of-Sample (OOS) Walk-Forward Sharpe \> 1.0, Calmar Ratio \> 0.8, and check Deflated Sharpe Ratio (via `quantstats`) to guard against overfitting.

### Stage 6: Portfolio Construction & Risk Sizing

- **Position Sizing**: Use Inverse-Volatility or ATR-based sizing (`Risk per trade = 1% of capital / (2 * ATR_14)`), or **Hierarchical Risk Parity (HRP)** via `PyPortfolioOpt`.  
- **Concentration Caps**: Max single stock \<= 8–10%; max sector exposure \<= 25%; target 15–25 stocks for multi-factor portfolios.  
- **Exit Rules**: Trailing stop at `2.5x–3.0x ATR` or close below 50-DMA/100-DMA (for momentum), or fundamental thesis break (ROCE/margin deterioration, governance alert).

---

## Key Open-Source GitHub Algorithms & Tooling Stack

Use these verified, publicly available GitHub repositories as the building blocks for data ingestion, screening, ML alpha, backtesting, and portfolio optimization:

### 1\. Indian Market Data & Screeners

| Repository | Purpose | Quick Install / Repo |
| :---- | :---- | :---- |
| **jugaad-data** | Historical & live NSE stock/index/F\&O data, Bhavcopy, RBI rates, AMFI NAVs | `pip install jugaad-data` — [github.com/jugaad-py/jugaad-data](https://github.com/jugaad-py/jugaad-data) |
| **nsepython** | NSEIndia & NIFTY Indices REST APIs (live quotes, option chains, India VIX, index PE/PB) | `pip install nsepython` — [github.com/aeron7/nsepython](https://github.com/aeron7/nsepython) |
| **bsedata** | Real-time BSE India quotes, top gainers/losers, index data | `pip install bsedata` — [github.com/sdabhi23/bsedata](https://github.com/sdabhi23/bsedata) |
| **PKScreener** | Advanced NSE/BSE breakout, consolidation, ATR trailing stop & momentum scanner (CLI/Docker) | [github.com/pkjmesra/PKScreener](https://github.com/pkjmesra/PKScreener) |
| **Screeni-py** | NSE Stage-2 breakout & relative-volume screener with 50/200 MA crossovers | [github.com/pranjal-joshi/Screeni-py](https://github.com/pranjal-joshi/Screeni-py) |
| **NSE-Data** | NSE analytics & screening toolkit with valuation metrics & Streamlit UI | [github.com/kapardhi03/NSE-Data](https://github.com/kapardhi03/NSE-Data) |
| **yfinance** | Global & Indian OHLCV/fundamental data (`.NS` / `.BO` suffixes) | `pip install yfinance` — [github.com/ranaroussi/yfinance](https://github.com/ranaroussi/yfinance) |
| **bfinance** | Drop-in NSE/BSE Python SDK with 10Y financials, 40+ concalls (MP3/PDF), 12Q Promoter/FII/DII shareholding, credit ratings, and Coffee Can / Magic Formula screens | [github.com/esconer/bfinance](https://github.com/esconer/bfinance) |
| **BharatQuant** | MIT-licensed NSE/BSE quantitative screener featuring Relative Strength (RS) Score, Piotroski F-Score health checks, and automated trend detection | [github.com/sreekanthpalagiri/BharatQuant](https://github.com/sreekanthpalagiri/BharatQuant) |

### 2\. Quantitative Alpha, ML, Backtesting & Portfolio Optimization

| Repository | Purpose | Quick Install / Repo |
| :---- | :---- | :---- |
| **Microsoft Qlib** | AI-oriented quant platform (Alpha158/360 factors, LightGBM/LSTM/Transformer, RL, `RD-Agent`) | [github.com/microsoft/qlib](https://github.com/microsoft/qlib) |
| **FinRL-Trading (FinRL-X)** | Weight-centric modular quant & Deep RL trading infrastructure with no-lookahead semantics | [github.com/ai4finance-foundation/finrl-trading](https://github.com/ai4finance-foundation/finrl-trading) |
| **VectorBT** | Ultra-fast NumPy/Numba vectorized backtesting, parameter sweeps & walk-forward optimization | `pip install vectorbt` — [github.com/polakowo/vectorbt](https://github.com/polakowo/vectorbt) |
| **PyPortfolioOpt** | Efficient Frontier, Black-Litterman, Hierarchical Risk Parity (HRP) & covariance shrinkage | `pip install PyPortfolioOpt` — [github.com/PyPortfolio/PyPortfolioOpt](https://github.com/PyPortfolio/PyPortfolioOpt) |
| **QuantStats** | Institutional tearsheets, Sharpe/Sortino, CVaR, Deflated Sharpe & Monte Carlo risk sims | `pip install quantstats` — [github.com/ranaroussi/quantstats](https://github.com/ranaroussi/quantstats) |
| **TA-Lib Python** | C/Cython wrapper for 200+ technical indicators & candlestick pattern recognition | [github.com/ta-lib/ta-lib-python](https://github.com/ta-lib/ta-lib-python) |
| **Pandas TA** | Pure-Python Pandas DataFrame extension with 130+ technical indicators | [github.com/aarigs/pandas-ta](https://github.com/aarigs/pandas-ta) |
| **pyIndiaFactorInvesting** | Fama-French 4/5-factor and Carhart momentum models calibrated on Indian equities using the Invespar Indian Factor Library | [github.com/rraju26/pyIndiaFactorInvesting](https://github.com/rraju26/pyIndiaFactorInvesting) |
| **concall-parser** | Open-source Python library to extract management commentary and analyst Q\&A from Indian BSE/NSE earnings call PDFs (`pip install concall-parser`) | [github.com/JS12540/concall-parser](https://github.com/JS12540/concall-parser) |

---

## Standard Stock-Picking Output Format

When presenting stock picks or running a screen, structure every recommendation cleanly:

1. **Snapshot**: Ticker (`.NS`), Sector, Market Cap (INR Cr), CMP, 52W High/Low.  
2. **Factor Scorecard**: Quality, Value, Momentum, Low-Vol metrics \+ Governance/Pledge check.  
3. **Technical & Delivery Setup**: Stage-2 status, key moving averages, breakout/support levels, NSE delivery % trend.  
4. **Bull Thesis & Key Catalysts**: 2–3 concrete drivers (capacity expansion, margin inflection, order book, sector tailwind).  
5. **Risks, Invalidation & Sizing**: Fundamental/technical invalidation price, ATR stop-loss, and suggested portfolio weight.

---

## Gotchas & Guardrails

- **Corporate Actions**: Always use dividend/split/bonus-adjusted prices (`auto_adjust=True` in `yfinance` or adjusted Bhavcopy) before computing momentum or backtests.  
- **Sector-Specific Valuation**: Never apply EV/EBITDA or Debt/Equity to Banks/NBFCs/Insurance; use P/B vs. RoA/RoE and asset quality metrics instead.  
- **Compliance Disclaimer**: All outputs, screens, and backtests are for quantitative research and educational purposes only—not SEBI-registered investment advice.

---

## Bundled Scripts (`scripts/`)

Run the included multi-factor & Stage-2 screener from your skill directory:

```sh
pip install -r scripts/requirements.txt
python3 scripts/nifty500_screener.py --universe nifty500 --min-adtv-cr 10 --stage2-only --top 20 --out ranked_picks.csv
```

