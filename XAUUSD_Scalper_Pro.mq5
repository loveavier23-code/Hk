//+------------------------------------------------------------------+
//|                                      XAUUSD_Scalper_Pro.mq5      |
//|              Enhanced Scalping EA for Exness 3-digit XAUUSD      |
//|                                                      200-240 pt  |
//+------------------------------------------------------------------+
#property copyright "Kilo"
#property link      ""
#property version   "2.10"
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
input int      InpFastEMA        = 15;    // Fast EMA period (cross mode)
input int      InpSlowEMA        = 45;    // Slow EMA period (cross mode)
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

input group "=== Entry Modes ==="
input enum     InpEntryMode      = 2;     // 0=cross, 1=rsi_extreme, 2=both
input int      InpAggFastEMA     = 5;     // Fast EMA (aggressive mode)
input int      InpAggSlowEMA     = 12;    // Slow EMA (aggressive mode)
input int      InpMaxPositions   = 3;     // Max concurrent positions (0=unlimited)
input bool     InpAllowReverse   = true;  // Close opposite & reverse on signal
input int      InpCooldownBars   = 0;     // Min bars between trades (0=off)

input group "=== Exit ==="
input int      InpTrailingStop   = 400;   // Trailing stop points (0=off)
input int      InpTrailingStep   = 100;   // Trailing step points
input int      InpBreakEven      = 600;   // BreakEven trigger points (0=off)
input int      InpBreakEvenPlus  = 50;    // BreakEven offset points
input int      InpTimeExitBars   = 0;     // Close after N bars (0=off)
input int      InpCloseHour      = 22;    // Hour to close all (server)
input bool     InpCloseAllEOD    = false; // Close all at InpCloseHour

input group "=== Time / Session Filter ==="
input bool     InpUseSession     = true;  // Enable session filter
input bool     InpLondon         = true;  // London 07-16
input bool     InpNY             = true;  // NY 12-21
input bool     InpOverlapOnly    = false; // Only overlap 12-16
input bool     InpNoAsian        = true;  // Block Asian 00-07

input group "=== Daily Circuit Breakers ==="
input bool     InpUseDailyLimits = true;  // Enable daily limits
input double   InpMaxDailyLoss   = 200.0; // Max daily loss ($), 0=off
input double   InpDailyProfit    = 500.0; // Daily profit target ($), 0=off
input int      InpMaxTradesDay   = 20;    // Max trades per day, 0=off

//====================================================================
// GLOBALS
//====================================================================
CTrade            trade;
CPositionInfo     posInfo;

int               hFastEMA;
int               hSlowEMA;
int               hRSI;
int               hATR;
int               hAggFast;
int               hAggSlow;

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

   hFastEMA  = iMA(_Symbol, InpTF, InpFastEMA,  0, MODE_EMA, PRICE_CLOSE);
   hSlowEMA  = iMA(_Symbol, InpTF, InpSlowEMA,  0, MODE_EMA, PRICE_CLOSE);
   hRSI      = iRSI(_Symbol, InpTF, InpRSIPeriod, PRICE_CLOSE);
   hATR      = iATR(_Symbol, InpTF, InrATRPeriod);
   hAggFast  = iMA(_Symbol, InpTF, InpAggFastEMA, 0, MODE_EMA, PRICE_CLOSE);
   hAggSlow  = iMA(_Symbol, InpTF, InpAggSlowEMA, 0, MODE_EMA, PRICE_CLOSE);

   if(hFastEMA == INVALID_HANDLE || hSlowEMA == INVALID_HANDLE ||
      hRSI == INVALID_HANDLE || hATR == INVALID_HANDLE ||
      hAggFast == INVALID_HANDLE || hAggSlow == INVALID_HANDLE)
   {
      Print("XAUUSD_Scalper_Pro: Failed to create indicator handles");
      return(INIT_FAILED);
   }

   gInitialized = true;
   Print("XAUUSD_Scalper_Pro v2.10 initialized | Symbol: ", _Symbol,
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
   IndicatorRelease(hAggFast);
   IndicatorRelease(hAggSlow);
   gInitialized = false;
}

//+------------------------------------------------------------------+
//| Expert tick                                                      |
//+------------------------------------------------------------------+
void OnTick()
{
   if(!gInitialized) return;

   ResetDailyCounters();

   if(!IsTradeTimeAllowed()) return;

   long spread = SymbolInfoInteger(_Symbol, SYMBOL_SPREAD);
   if(spread > InpMaxSpread) return;

   if(InpUseDailyLimits)
   {
      if(InpMaxDailyLoss > 0 && gDailyPnL <= -InpMaxDailyLoss) return;
      if(InpDailyProfit > 0 && gDailyPnL >= InpDailyProfit) return;
      if(InpMaxTradesDay > 0 && gTradesToday >= InpMaxTradesDay) return;
   }

   if(InpCloseAllEOD)
   {
      MqlDateTime dt;
      TimeToStruct(TimeCurrent(), dt);
      if(dt.hour == InpCloseHour && dt.min == 0)
         CloseAllPositions();
   }

   ManagePositions();

   datetime barTime = iTime(_Symbol, InpTF, 0);
   if(barTime == gLastBar) return;
   gLastBar = barTime;

   //--- Position count check
   int posCount = CountPositions(InpMagicNumber);
   if(InpMaxPositions > 0 && posCount >= InpMaxPositions) return;

   //--- Cooldown
   if(InpCooldownBars > 0 && gLastTradeBarIndex >= 0)
   {
      int barsSince = (int)(iBarShift(_Symbol, InpTF, gLastTradeBar) -
                           iBarShift(_Symbol, InpTF, barTime));
      if(barsSince < InpCooldownBars) return;
   }

   int barsNeeded = MathMax(MathMax(InpSlowEMA, InpAggSlowEMA),
                            MathMax(InpRSIPeriod, InrATRPeriod)) + 5;
   if(Bars(_Symbol, InpTF) < barsNeeded) return;

   double fastEMA[], slowEMA[], rsi[], atr[], aggFast[], aggSlow[];
   ArraySetAsSeries(fastEMA, true);
   ArraySetAsSeries(slowEMA, true);
   ArraySetAsSeries(rsi, true);
   ArraySetAsSeries(atr, true);
   ArraySetAsSeries(aggFast, true);
   ArraySetAsSeries(aggSlow, true);

   if(CopyBuffer(hFastEMA,  0, 0, 3, fastEMA)  < 3) return;
   if(CopyBuffer(hSlowEMA,  0, 0, 3, slowEMA)  < 3) return;
   if(CopyBuffer(hRSI,      0, 0, 3, rsi)      < 3) return;
   if(CopyBuffer(hATR,      0, 0, 3, atr)      < 3) return;
   if(CopyBuffer(hAggFast,  0, 0, 3, aggFast)  < 3) return;
   if(CopyBuffer(hAggSlow,  0, 0, 3, aggSlow)  < 3) return;

   //--- Signal detection
   bool crossBuy  = (fastEMA[1] <= slowEMA[1]) && (fastEMA[0] > slowEMA[0]);
   bool crossSell = (fastEMA[1] >= slowEMA[1]) && (fastEMA[0] < slowEMA[0]);

   bool rsiBuy  = (rsi[0] < (double)InpRSIOversold)  && (aggFast[0] > aggSlow[0]);
   bool rsiSell = (rsi[0] > (double)InpRSIOverbought) && (aggFast[0] < aggSlow[0]);

   bool buyOk  = false;
   bool sellOk = false;

   if(InpEntryMode == 0 || InpEntryMode == 2)
   {
      if(crossBuy && rsi[0] < (double)InpRSIOverbought) buyOk = true;
      if(crossSell && rsi[0] > (double)InpRSIOversold) sellOk = true;
   }
   if(InpEntryMode == 1 || InpEntryMode == 2)
   {
      if(rsiBuy)  buyOk = true;
      if(rsiSell) sellOk = true;
   }

   if(!buyOk && !sellOk) return;

   double lot = CalculateLot();
   if(lot <= 0) return;
   lot = NormalizeLot(lot);

   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double atrVal = atr[0];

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

   //--- Spread-adaptive widening
   double spreadPts = (double)spread * _Point;
   double spreadRatio = (atrVal > 0) ? spreadPts / atrVal : 1.0;
   if(spreadRatio > 0.5)
   {
      slDist *= 1.5;
      tpDist *= 1.5;
   }

   //--- Reverse: close opposite positions first
   if(InpAllowReverse)
   {
      if(buyOk)  CloseOpposite(POSITION_TYPE_SELL);
      if(sellOk) CloseOpposite(POSITION_TYPE_BUY);
   }

   double sl, tp;
   if(buyOk)
   {
      sl = NormalizePrice(ask - slDist);
      tp = NormalizePrice(ask + tpDist);
      if(!IsSLValid(POSITION_TYPE_BUY, sl, ask)) return;
      trade.Buy(lot, _Symbol, ask, sl, tp, "XAUUSD Scalper Pro BUY");
   }
   if(sellOk)
   {
      sl = NormalizePrice(bid + slDist);
      tp = NormalizePrice(bid - tpDist);
      if(!IsSLValid(POSITION_TYPE_SELL, sl, bid)) return;
      trade.Sell(lot, _Symbol, bid, sl, tp, "XAUUSD Scalper Pro SELL");
   }

   gLastTradeBar = barTime;
   gLastTradeBarIndex = (int)iBarShift(_Symbol, InpTF, barTime);
   gTradesToday++;
}

//+------------------------------------------------------------------+
//| Close all opposite-type positions                                |
//+------------------------------------------------------------------+
void CloseOpposite(ENUM_POSITION_TYPE keepType)
{
   ENUM_POSITION_TYPE closeType = (keepType == POSITION_TYPE_BUY) ?
                                  POSITION_TYPE_SELL : POSITION_TYPE_BUY;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagicNumber) continue;
      if((ENUM_POSITION_TYPE)PositionGetInteger(POSITION_TYPE) != closeType) continue;
      trade.PositionClose(ticket);
   }
}

//+------------------------------------------------------------------+
//| Reset daily counters                                             |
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
//| Manage open positions                                            |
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

      //--- Time-based exit
      if(InpTimeExitBars > 0)
      {
         int barsElapsed = (int)(iBarShift(_Symbol, InpTF, openTime) -
                                 iBarShift(_Symbol, InpTF, TimeCurrent()));
         if(barsElapsed >= InpTimeExitBars)
         {
            trade.PositionClose(ticket);
            continue;
         }
      }
   }
}

//+------------------------------------------------------------------+
//| Close all positions                                              |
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
   if(InpNoAsian && hour >= 0 && hour < 7) return false;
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
   if(trans.type == TRADE_TRANSACTION_POSITION_CLOSED &&
      trans.order == request.order)
   {
      gDailyPnL += trans.profit;
   }
}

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
