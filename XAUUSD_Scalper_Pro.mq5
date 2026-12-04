//+------------------------------------------------------------------+
//|                                      XAUUSD_Scalper_Pro.mq5      |
//|              Enhanced Scalping EA for Exness 3-digit XAUUSD      |
//|                                                      200-240 pt  |
//+------------------------------------------------------------------+
#property copyright "Kilo"
#property link      ""
#property version   "2.00"
#property strict

#include <Trade\Trade.mqh>
#include <Trade\PositionInfo.mqh>

//====================================================================
// INPUT PARAMETERS
//====================================================================
input group "=== Risk Management ==="
input double   InpRiskPercent    = 1.0;   // Risk per trade (% balance); 0 = fixed lot
input double   InpFixedLot       = 0.01;  // Fixed lot (used when RiskPercent=0)
input int      InpMaxSpread      = 240;   // Max spread in points (200-240 XAUUSD)
input int      InpSlippage       = 10;    // Max slippage in points
input ulong    InpMagicNumber    = 123456;// Magic number

input group "=== Strategy ==="
input int      InpFastEMA        = 25;    // Fast EMA period
input int      InpSlowEMA        = 55;    // Slow EMA period
input int      InpRSIPeriod      = 14;    // RSI period
input int      InpRSIOverbought  = 70;    // RSI overbought
input int      InpRSIOversold    = 30;    // RSI oversold
input ENUM_TIMEFRAMES InpTF      = PERIOD_M5; // Signal timeframe
input bool     InpUseATR         = true;  // Use ATR for dynamic SL/TP
input int      InrATRPeriod      = 14;    // ATR period
input double   InpATRSLMul       = 1.5;   // SL = ATR * multiplier
input double   InpATRTPMul       = 3.0;   // TP = ATR * multiplier
input int      InpFixedSL        = 800;   // Fixed SL points (if ATR off)
input int      InpFixedTP        = 1600;  // Fixed TP points (if ATR off)

input group "=== Exit ==="
input int      InpTrailingStop   = 400;   // Trailing stop points (0=off)
input int      InpTrailingStep   = 100;   // Trailing step points
input int      InpBreakEven      = 600;   // BreakEven trigger points (0=off)
input int      InpBreakEvenPlus  = 50;    // BreakEven offset points
input int      InpTimeExitMin    = 0;     // Close position after N bars (0=off)
input int      InpCloseHour      = 22;    // Hour to close all positions (server)
input bool     InpCloseAllEOD    = false; // Close all at InpCloseHour

input group "=== Time / Session Filter ==="
input bool     InpUseSession     = true;  // Enable session filter
input ENUM_TIMEFRAMES InpSessTF  = PERIOD_H1; // Session chart (not used, informational)
input bool     InpLondon         = true;  // London session 07-16
input bool     InpNY             = true;  // NY session 12-21
input bool     InpOverlapOnly    = false; // Only London/NY overlap 12-16
input bool     InpNoAsian        = true;  // Block Asian 00-07

input group "=== Daily Circuit Breakers ==="
input bool     InpUseDailyLimits = true;  // Enable daily loss/profit limits
input double   InpMaxDailyLoss   = 200.0; // Max daily loss ($), 0=off
input double   InpDailyProfit    = 500.0; // Daily profit target ($), 0=off
input int      InpMaxTradesDay   = 10;    // Max trades per day, 0=off

input group "=== Trade Spacing ==="
input int      InpCooldownBars   = 2;     // Min bars between trades (0=off)
input int      InpMinBarsBetween = 5;     // Min bars since last signal

//====================================================================
// GLOBALS
//====================================================================
CTrade            trade;
CPositionInfo     posInfo;

int               hFastEMA;
int               hSlowEMA;
int               hRSI;
int               hATR;

datetime          gLastBar   = 0;
datetime          gLastTradeBar = 0;
int               gLastTradeBarIndex = -1;
bool              gInitialized = false;

int               gTradesToday = 0;
double            gDailyPnL   = 0.0;
datetime          gLastDay    = 0;

//+------------------------------------------------------------------+
//| Expert initialization                                            |
//+------------------------------------------------------------------+
int OnInit()
{
   trade.SetExpertMagicNumber(InpMagicNumber);
   trade.SetDeviationInPoints(InpSlippage);
   trade.SetTypeFilling(ORDER_FILLING_IOC);
   trade.SetAsyncMode(false);

   posInfo.Select(_Symbol);

   hFastEMA = iMA(_Symbol, InpTF, InpFastEMA, 0, MODE_EMA, PRICE_CLOSE);
   hSlowEMA = iMA(_Symbol, InpTF, InpSlowEMA, 0, MODE_EMA, PRICE_CLOSE);
   hRSI     = iRSI(_Symbol, InpTF, InpRSIPeriod, PRICE_CLOSE);
   hATR     = iATR(_Symbol, InpTF, InrATRPeriod);

   if(hFastEMA == INVALID_HANDLE || hSlowEMA == INVALID_HANDLE ||
      hRSI == INVALID_HANDLE || hATR == INVALID_HANDLE)
   {
      Print("XAUUSD_Scalper_Pro: Failed to create indicator handles");
      return(INIT_FAILED);
   }

   gInitialized = true;
   Print("XAUUSD_Scalper_Pro initialized | Symbol: ", _Symbol,
         " | Digits: ", _Digits, " | Point: ", _Point,
         " | Magic: ", InpMagicNumber);
   return(INIT_SUCCEEDED);
}

//+------------------------------------------------------------------+
//| Expert deinitialization                                          |
//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   IndicatorRelease(hFastEMA);
   IndicatorRelease(hSlowEMA);
   IndicatorRelease(hRSI);
   IndicatorRelease(hATR);
   gInitialized = false;
}

//+------------------------------------------------------------------+
//| Expert tick                                                      |
//+------------------------------------------------------------------+
void OnTick()
{
   if(!gInitialized) return;

   //--- Reset daily counters on new day
   ResetDailyCounters();

   //--- Session / time filter
   if(!IsTradeTimeAllowed()) return;

   //--- Spread filter
   long spread = SymbolInfoInteger(_Symbol, SYMBOL_SPREAD);
   if(spread > InpMaxSpread) return;

   //--- Daily circuit breakers
   if(InpUseDailyLimits)
   {
      if(InpMaxDailyLoss > 0 && gDailyPnL <= -InpMaxDailyLoss) return;
      if(InpDailyProfit > 0 && gDailyPnL >= InpDailyProfit) return;
      if(InpMaxTradesDay > 0 && gTradesToday >= InpMaxTradesDay) return;
   }

   //--- Close all at end-of-day hour
   if(InpCloseAllEOD)
   {
      MqlDateTime dt;
      TimeToStruct(TimeCurrent(), dt);
      if(dt.hour == InpCloseHour && dt.min == 0)
         CloseAllPositions();
   }

   //--- Manage open positions
   ManagePositions();

   //--- New-bar signal detection only
   datetime barTime = iTime(_Symbol, InpTF, 0);
   if(barTime == gLastBar) return;
   gLastBar = barTime;

   //--- One position at a time
   if(CountPositions(InpMagicNumber) > 0) return;

   //--- Cooldown since last trade
   if(InpCooldownBars > 0 && gLastTradeBarIndex >= 0)
   {
      int barsSince = (int)(iBarShift(_Symbol, InpTF, gLastTradeBar) - iBarShift(_Symbol, InpTF, barTime));
      if(barsSince < InpCooldownBars) return;
   }

   //--- Warmup
   int barsNeeded = MathMax(InpSlowEMA, MathMax(InpRSIPeriod, InrATRPeriod)) + 5;
   if(Bars(_Symbol, InpTF) < barsNeeded) return;

   //--- Copy indicator buffers
   double fastEMA[], slowEMA[], rsi[], atr[];
   ArraySetAsSeries(fastEMA, true);
   ArraySetAsSeries(slowEMA, true);
   ArraySetAsSeries(rsi, true);
   ArraySetAsSeries(atr, true);

   if(CopyBuffer(hFastEMA, 0, 0, 3, fastEMA) < 3) return;
   if(CopyBuffer(hSlowEMA, 0, 0, 3, slowEMA) < 3) return;
   if(CopyBuffer(hRSI,     0, 0, 3, rsi)     < 3) return;
   if(CopyBuffer(hATR,     0, 0, 3, atr)     < 3) return;

   //--- Signal: EMA cross + RSI filter
   bool buyCross  = (fastEMA[1] <= slowEMA[1]) && (fastEMA[0] > slowEMA[0]);
   bool sellCross = (fastEMA[1] >= slowEMA[1]) && (fastEMA[0] < slowEMA[0]);

   bool buyOk  = buyCross  && (rsi[0] < (double)InpRSIOverbought);
   bool sellOk = sellCross && (rsi[0] > (double)InpRSIOversold);

   if(!buyOk && !sellOk) return;

   //--- Lot size
   double lot = CalculateLot();
   if(lot <= 0) return;
   lot = NormalizeLot(lot);

   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double atrVal = atr[0];

   //--- Dynamic SL/TP (ATR or fixed, spread-adaptive)
   double slDist, tpDist;
   if(InpUseATR && atrVal > 0)
   {
      slDist = atrVal * InpATRSLMul;
      tpDist = atrVal * InpATRTPMul;
   }
   else
   {
      slDist = InpFixedSL * _Point;
      tpDist = InpFixedTP * _Point;
   }

   //--- Spread-adaptive: widen SL/TP when spread is large relative to ATR
   double spreadPts = (double)spread * _Point;
   double spreadRatio = (atrVal > 0) ? spreadPts / atrVal : 1.0;
   if(spreadRatio > 0.5) // spread more than half of ATR -> widen
   {
      slDist *= 1.5;
      tpDist *= 1.5;
   }

   double sl, tp;
   if(buyOk)
   {
      sl = NormalizePrice(ask - slDist);
      tp = NormalizePrice(ask + tpDist);
      if(!IsSLValid(POSITION_TYPE_BUY, sl, ask)) return;
      Print("XAUUSD_Scalper_Pro: BUY | lot=", lot, " ask=", ask, " sl=", sl, " tp=", tp, " atr=", atrVal);
      trade.Buy(lot, _Symbol, ask, sl, tp, "XAUUSD Scalper Pro BUY");
   }
   else if(sellOk)
   {
      sl = NormalizePrice(bid + slDist);
      tp = NormalizePrice(bid - tpDist);
      if(!IsSLValid(POSITION_TYPE_SELL, sl, bid)) return;
      Print("XAUUSD_Scalper_Pro: SELL | lot=", lot, " bid=", bid, " sl=", sl, " tp=", tp, " atr=", atrVal);
      trade.Sell(lot, _Symbol, bid, sl, tp, "XAUUSD Scalper Pro SELL");
   }

   gLastTradeBar = barTime;
   gLastTradeBarIndex = (int)iBarShift(_Symbol, InpTF, barTime);
   gTradesToday++;
}

//+------------------------------------------------------------------+
//| Reset daily PnL / trade counters                                 |
//+------------------------------------------------------------------+
void ResetDailyCounters()
{
   datetime today = TimeCurrent();
   MqlDateTime dt;
   TimeToStruct(today, dt);
   int dayKey = dt.year * 10000 + dt.mon * 100 + dt.day;
   if(gLastDay != dayKey)
   {
      gLastDay = dayKey;
      gTradesToday = 0;
      gDailyPnL = 0.0;
   }
}

//+------------------------------------------------------------------+
//| Manage open positions: trailing + breakeven + time exit          |
//+------------------------------------------------------------------+
void ManagePositions()
{
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagicNumber) continue;

      ENUM_POSITION_TYPE type = (ENUM_POSITION_TYPE)PositionGetInteger(POSITION_TYPE);
      double openPrice = PositionGetDouble(POSITION_PRICE_OPEN);
      double sl        = PositionGetDouble(POSITION_SL);
      double tp        = PositionGetDouble(POSITION_TP);
      datetime openTime= (datetime)PositionGetInteger(POSITION_TIME);
      double bid       = SymbolInfoDouble(_Symbol, SYMBOL_BID);
      double ask       = SymbolInfoDouble(_Symbol, SYMBOL_ASK);

      double trailDist   = InpTrailingStop * _Point;
      double trailStep   = InpTrailingStep * _Point;
      double beTrigger   = InpBreakEven * _Point;
      double bePlus      = InpBreakEvenPlus * _Point;

      //--- Breakeven
      if(InpBreakEven > 0)
      {
         double newSL = sl;
         if(type == POSITION_TYPE_BUY)
         {
            if(bid - openPrice >= beTrigger)
               newSL = NormalizePrice(openPrice + bePlus);
         }
         else
         {
            if(openPrice - ask >= beTrigger)
               newSL = NormalizePrice(openPrice - bePlus);
         }
         if(newSL != sl && IsSLValid(type, newSL, type==POSITION_TYPE_BUY?ask:bid))
         {
            trade.PositionModify(ticket, newSL, tp);
            continue;
         }
      }

      //--- Trailing stop
      if(InpTrailingStop > 0)
      {
         double newSL = sl;
         if(type == POSITION_TYPE_BUY)
         {
            if(bid - openPrice > trailDist)
            {
               newSL = NormalizePrice(bid - trailDist);
               if(sl == 0 || newSL > sl + trailStep) trade.PositionModify(ticket, newSL, tp);
            }
         }
         else
         {
            if(openPrice - ask > trailDist)
            {
               newSL = NormalizePrice(ask + trailDist);
               if(sl == 0 || newSL < sl - trailStep) trade.PositionModify(ticket, newSL, tp);
            }
         }
      }

      //--- Time-based exit: close after N bars
      if(InpTimeExitMin > 0)
      {
         int barsElapsed = (int)(iBarShift(_Symbol, InpTF, openTime) - iBarShift(_Symbol, InpTF, TimeCurrent()));
         if(barsElapsed >= InpTimeExitMin)
         {
            trade.PositionClose(ticket);
            continue;
         }
      }
   }
}

//+------------------------------------------------------------------+
//| Close all positions for this magic number                        |
//+------------------------------------------------------------------+
void CloseAllPositions()
{
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagicNumber) continue;
      trade.PositionClose(ticket);
   }
}

//+------------------------------------------------------------------+
//| Count positions                                                  |
//+------------------------------------------------------------------+
int CountPositions(ulong magic)
{
   int count = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      if(PositionGetSymbol(i) != _Symbol) continue;
      if(PositionGetInteger(POSITION_MAGIC) != magic) continue;
      count++;
   }
   return count;
}

//+------------------------------------------------------------------+
//| Validate stop loss                                               |
//+------------------------------------------------------------------+
bool IsSLValid(ENUM_POSITION_TYPE type, double sl, double refPrice)
{
   double stopsLevel = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_STOPS_LEVEL) * _Point;
   if(type == POSITION_TYPE_BUY)
   {
      if(sl >= refPrice) return false;
      if(refPrice - sl < stopsLevel) return false;
   }
   else
   {
      if(sl <= refPrice) return false;
      if(sl - refPrice < stopsLevel) return false;
   }
   return true;
}

//+------------------------------------------------------------------+
//| Calculate lot size                                               |
//+------------------------------------------------------------------+
double CalculateLot()
{
   if(InpRiskPercent > 0 && InpFixedSL > 0)
   {
      double balance   = AccountInfoDouble(ACCOUNT_BALANCE);
      double riskMoney = balance * InpRiskPercent / 100.0;
      double tickValue = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE);
      double tickSize  = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
      if(tickValue <= 0 || tickSize <= 0) return InpFixedLot;
      double riskPerLot = InpFixedSL * _Point * tickValue / tickSize;
      if(riskPerLot <= 0) return InpFixedLot;
      return riskMoney / riskPerLot;
   }
   return InpFixedLot;
}

//+------------------------------------------------------------------+
//| Normalize lot                                                    |
//+------------------------------------------------------------------+
double NormalizeLot(double lot)
{
   double minLot = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double maxLot = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
   double step   = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
   if(lot < minLot) lot = minLot;
   if(lot > maxLot) lot = maxLot;
   lot = MathFloor(lot / step) * step;
   if(lot < minLot) lot = minLot;
   return NormalizeDouble(lot, 2);
}

//+------------------------------------------------------------------+
//| Normalize price                                                  |
//+------------------------------------------------------------------+
double NormalizePrice(double price)
{
   return NormalizeDouble(price, _Digits);
}

//+------------------------------------------------------------------+
//| Session / time filter                                            |
//+------------------------------------------------------------------+
bool IsTradeTimeAllowed()
{
   if(!InpUseSession) return true;

   MqlDateTime dt;
   TimeToStruct(TimeCurrent(), dt);
   int hour = dt.hour;

   if(InpOverlapOnly)
      return (hour >= 12 && hour < 16);

   bool londonOk = InpLondon && hour >= 7 && hour < 16;
   bool nyOk     = InpNY    && hour >= 12 && hour < 21;
   bool asianBlocked = InpNoAsian && hour >= 0 && hour < 7;

   if(asianBlocked) return false;
   return (londonOk || nyOk);
}

//+------------------------------------------------------------------+
//| OnTrade transaction                                              |
//+------------------------------------------------------------------+
void OnTradeTransaction(const MqlTradeTransaction& trans,
                        const MqlTradeRequest& request,
                        const MqlTradeResponse& response)
{
   if(trans.type == TRADE_TRANSACTION_ORDER_ADD && trans.retcode == TRADE_RETCODE_DONE)
   {
      Print("XAUUSD_Scalper_Pro: Order placed. Ticket=", trans.order);
   }
   else if(trans.type == TRADE_TRANSACTION_ORDER_ADD && trans.retcode != TRADE_RETCODE_DONE)
   {
      Print("XAUUSD_Scalper_Pro: Order failed. retcode=", trans.retcode);
   }
   // Track daily PnL on position close
   if(trans.type == TRADE_TRANSACTION_POSITION_CLOSED &&
      trans.order == request.order)
   {
      gDailyPnL += trans.profit;
   }
}

//+------------------------------------------------------------------+
//| Helper: trade return description                                 |
//+------------------------------------------------------------------+
string GetLastErrorDescription(int code)
{
   switch(code)
   {
      case TRADE_RETCODE_DONE:            return("Request completed");
      case TRADE_RETCODE_INVALID_VOLUME:  return("Invalid volume");
      case TRADE_RETCODE_INVALID_PRICE:   return("Invalid price");
      case TRADE_RETCODE_INVALID_STOPS:   return("Invalid stops");
      case TRADE_RETCODE_TRADE_DISABLED:  return("Trading disabled");
      case TRADE_RETCODE_NO_MONEY:        return("Not enough money");
      case TRADE_RETCODE_PRICE_CHANGED:   return("Price changed");
      case TRADE_RETCODE_REQUOTE:         return("Requote");
      case TRADE_RETCODE_TOO_MANY_REQUESTS: return("Too many requests");
      case TRADE_RETCODE_TRADE_BUSY:      return("Trade server busy");
      default:                            return("Unknown error");
   }
}
//+------------------------------------------------------------------+
